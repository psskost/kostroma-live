// Узкий HTTPS-релей Telegram Bot API для локального DSH Messenger Gateway.
//
// Зачем: на домашнем ПК api.telegram.org напрямую недоступен, а включать Happ
// нельзя — он одновременно ломает связь DSH с DeepSeek. Этот же процесс уже
// работает на Bothost (там Telegram доступен) и обслуживает собственного бота.
//
// Как устроена защита:
//   • снаружи доступен только путь /dsh-tg-relay/<случайный секрет>/...;
//   • секрет и настоящий токен бота DSH берутся из переменных окружения
//     DSH_TG_RELAY_SECRET и DSH_TG_RELAY_BOT_TOKEN, в git их нет;
//   • локальный шлюз ходит с фиктивным токеном-заглушкой relay, а сервер
//     подставляет настоящий токен только в исходящий запрос к Telegram;
//   • наружу проксируются лишь пути Bot API /botrelay/<метод> и
//     /file/botrelay/<путь>, без произвольных адресов и заголовков;
//   • TLS к Telegram проверяется явно, несмотря на общий для ЕИС
//     NODE_TLS_REJECT_UNAUTHORIZED=0 в server.mjs.
import http from 'node:http';
import https from 'node:https';
import { createHash, timingSafeEqual } from 'node:crypto';

export const RELAY_PATH = '/dsh-tg-relay';
export const RELAY_PLACEHOLDER_TOKEN = 'relay';
const DEFAULT_API_ORIGIN = 'https://api.telegram.org';
const DEFAULT_MAX_BODY_BYTES = 25 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;

function relaySettings(env) {
  const secret = String(env?.DSH_TG_RELAY_SECRET || '').trim();
  const botToken = String(env?.DSH_TG_RELAY_BOT_TOKEN || '').trim();
  const ok = /^[A-Za-z0-9_-]{32,256}$/.test(secret)
    && /^\d{5,20}:[A-Za-z0-9_-]{20,128}$/.test(botToken);
  return { ok, secret, botToken };
}

// Для /health и проверки прода: только факт настройки, без URL и секретов.
export function telegramRelayStatus(env = process.env) {
  return { configured: relaySettings(env).ok };
}

export function isTelegramRelayPath(pathname) {
  return pathname === RELAY_PATH || pathname.startsWith(RELAY_PATH + '/');
}

function sameSecret(given, expected) {
  // Сравниваем SHA-256: одинаковая длина буферов независимо от длины входа.
  const a = createHash('sha256').update(String(given || '')).digest();
  const b = createHash('sha256').update(String(expected || '')).digest();
  return timingSafeEqual(a, b);
}

// Возвращает только разрешённую цель. Секрет и токен сюда не попадают.
function parseTarget(pathname, settings) {
  if (!isTelegramRelayPath(pathname) || !settings.ok) return null;
  const tail = pathname.slice(RELAY_PATH.length);
  const auth = /^\/([A-Za-z0-9_-]+)(\/.*)$/.exec(tail);
  if (!auth || !sameSecret(auth[1], settings.secret)) return null;
  const route = auth[2];
  const api = /^\/bot([^/]+)\/([A-Za-z][A-Za-z0-9_]{0,63})$/.exec(route);
  if (api) {
    if (api[1] !== RELAY_PLACEHOLDER_TOKEN) return null;
    return { kind: 'api', method: api[2] };
  }
  const file = /^\/file\/bot([^/]+)\/([A-Za-z0-9_][A-Za-z0-9_./-]{0,500})$/.exec(route);
  if (file) {
    if (file[1] !== RELAY_PLACEHOLDER_TOKEN) return null;
    const filePath = file[2];
    if (filePath.split('/').some(part => !part || part === '.' || part === '..')) return null;
    return { kind: 'file', filePath };
  }
  return null;
}

function readRequest(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      reject(Object.assign(new Error('telegram relay request too large'), { code: 'TOO_LARGE' }));
      return;
    }
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', chunk => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        req.resume();
        reject(Object.assign(new Error('telegram relay request too large'), { code: 'TOO_LARGE' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', err => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

function sendJson(res, status, data, headers = {}) {
  if (res.headersSent || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': body.length,
    ...headers,
  });
  res.end(body);
}

// context = { env, apiOrigin, timeoutMs, maxBodyBytes, log }.
// apiOrigin — только для офлайн-тестов; боевой сервер всегда ходит в Telegram.
export function createTelegramRelay(context = {}) {
  const env = context.env || process.env;
  const apiOrigin = String(context.apiOrigin || DEFAULT_API_ORIGIN).replace(/\/+$/, '');
  const timeoutMs = Number(context.timeoutMs) > 0 ? Number(context.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const maxBodyBytes = Number(context.maxBodyBytes) > 0 ? Number(context.maxBodyBytes) : DEFAULT_MAX_BODY_BYTES;
  const log = typeof context.log === 'function' ? context.log : () => {};

  let base;
  try {
    base = new URL(apiOrigin);
  } catch {
    throw new Error('Telegram relay: некорректный apiOrigin');
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') {
    throw new Error('Telegram relay: apiOrigin должен быть http(s)');
  }
  if (base.username || base.password) throw new Error('Telegram relay: учётные данные в apiOrigin запрещены');
  const isHttps = base.protocol === 'https:';
  const transport = isHttps ? https : http;
  // Отдельный агент с обязательной проверкой сертификата: глобальная настройка
  // ЕИС (NODE_TLS_REJECT_UNAUTHORIZED=0) не должна ослаблять канал к Telegram.
  const agent = isHttps
    ? new https.Agent({ keepAlive: true, rejectUnauthorized: true })
    : new http.Agent({ keepAlive: true });

  async function handle(req, res, url) {
    if (!isTelegramRelayPath(url.pathname)) return false;
    const settings = relaySettings(env);
    const target = parseTarget(url.pathname, settings);
    // Неотличимый 404 и для неверного секрета, и для выключенного релея.
    if (!target) {
      sendJson(res, 404, { ok: false, error: 'not found' });
      return true;
    }
    if (req.method !== 'GET' && req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' }, { Allow: 'GET, POST' });
      return true;
    }
    if (target.kind === 'file' && req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' }, { Allow: 'GET' });
      return true;
    }

    let body = Buffer.alloc(0);
    if (req.method === 'POST') {
      try {
        body = await readRequest(req, maxBodyBytes);
      } catch (err) {
        if (err?.code === 'TOO_LARGE') sendJson(res, 413, { ok: false, error: 'payload too large' });
        else sendJson(res, 400, { ok: false, error: 'bad request' });
        return true;
      }
    }

    // Плейсхолдер relay из URL заменяется настоящим токеном только здесь.
    // В логи, ответы и сообщения об ошибках настоящий токен не попадает.
    const upstreamPath = target.kind === 'api'
      ? `/bot${settings.botToken}/${target.method}`
      : `/file/bot${settings.botToken}/${target.filePath}`;
    const headers = { 'accept-encoding': 'identity' };
    if (req.headers['content-type']) headers['content-type'] = String(req.headers['content-type']);
    if (req.method === 'POST') headers['content-length'] = String(body.length);

    const options = {
      protocol: base.protocol,
      hostname: base.hostname,
      port: base.port || (isHttps ? 443 : 80),
      method: req.method,
      path: upstreamPath,
      headers,
      agent,
    };
    if (isHttps) {
      options.rejectUnauthorized = true;
      options.servername = base.hostname;
    }

    await new Promise(resolve => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        resolve();
      };
      let upstream;
      try {
        upstream = transport.request(options, up => {
          if (res.destroyed) {
            up.resume();
            finish();
            return;
          }
          const outHeaders = { 'Cache-Control': 'no-store' };
          for (const name of ['content-type', 'content-length', 'content-disposition']) {
            if (up.headers[name] !== undefined) outHeaders[name] = up.headers[name];
          }
          res.writeHead(up.statusCode || 502, outHeaders);
          up.on('error', () => {
            if (!res.writableEnded) res.destroy();
            finish();
          });
          up.on('end', finish);
          res.on('close', finish);
          up.pipe(res);
        });
      } catch (err) {
        sendJson(res, 502, { ok: false, error: 'telegram relay upstream error' });
        log('Telegram-релей: запрос к Telegram не удался (' + (err?.code || 'request_error') + ')');
        finish();
        return;
      }
      upstream.on('error', err => {
        if (res.destroyed) {
          finish();
          return;
        }
        if (!res.headersSent) {
          const timedOut = err?.code === 'ETIMEDOUT';
          sendJson(res, timedOut ? 504 : 502, { ok: false, error: timedOut ? 'telegram relay timeout' : 'telegram relay upstream error' });
        } else if (!res.writableEnded) {
          res.destroy();
        }
        // Только код ошибки: в тексте ошибок Node может оказаться URL с токеном.
        log('Telegram-релей: запрос к Telegram не удался (' + (err?.code || 'network_error') + ')');
        finish();
      });
      upstream.setTimeout(timeoutMs, () => {
        upstream.destroy(Object.assign(new Error('telegram relay timeout'), { code: 'ETIMEDOUT' }));
      });
      // Клиент оборвал ожидание (например, long polling перезапущен) — не держим
      // исходящее соединение к Telegram лишнее время.
      res.on('close', () => {
        if (!res.writableEnded) upstream.destroy();
      });
      if (req.method === 'POST') upstream.end(body);
      else upstream.end();
    });
    return true;
  }

  return { handle, status: () => telegramRelayStatus(env) };
}
