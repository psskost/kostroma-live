// Пробуждение домашнего компьютера через роутер Keenetic (Wake-on-LAN).
//
// Облачный бот живёт не в домашней сети, поэтому магический пакет отправляет
// роутер: он всегда включён и знает MAC-адрес ПК. Связь с ним — по HTTPS через
// KeenDNS (облачный домен), авторизация — служебной учётной записью Keenetic.
//
// Логин, пароль, адрес роутера и MAC-адрес в код не вшиваются: они приходят из
// переменных окружения хостинга. Пароль никогда не попадает в ответы и журнал.
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';

const DEFAULT_TIMEOUT_MS = 9000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

export const WAKE_ENV = Object.freeze({
  url: 'WAKE_ROUTER_URL',
  login: 'WAKE_ROUTER_LOGIN',
  password: 'WAKE_ROUTER_PASSWORD',
  mac: 'WAKE_MAC',
});

export class WakeError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'WakeError';
    this.code = code;
  }
}

// MAC храним в каноническом виде aa:bb:cc:dd:ee:ff. Разрешаем ввести с двоеточиями,
// дефисами или подряд — как удобнее в панели хостинга.
export function normalizeMac(raw) {
  const hex = String(raw == null ? '' : raw).trim().replace(/[:-]/g, '').toLowerCase();
  if (!/^[0-9a-f]{12}$/.test(hex)) return '';
  const octets = hex.match(/../g) || [];
  if (parseInt(octets[0], 16) & 1) return ''; // широковещательный/групповой MAC не адрес ПК
  return octets.join(':');
}

function header(headers, name) {
  const value = headers && headers[String(name).toLowerCase()];
  return Array.isArray(value) ? value.join('; ') : String(value == null ? '' : value);
}

function cookiesFrom(headers) {
  const sc = headers && headers['set-cookie'];
  if (Array.isArray(sc)) return sc;
  return sc ? [sc] : [];
}

// Безопасная сводка первого ответа KeenDNS для журнала: без cookie, challenge
// и прочих заголовков сессии. Нужна, чтобы отличить сбой шлюза от страницы
// блокировки/прокси и не гадать по общему «не выдал challenge».
export function describeAuthReply(r, maxBody = 200) {
  const status = Number(r && r.status) || 0;
  const contentType = header(r && r.headers, 'content-type').slice(0, 100);
  const server = header(r && r.headers, 'server').slice(0, 60);
  const body = String((r && r.body) || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxBody);
  return {
    status, contentType, server, body,
    challenge: !!header(r && r.headers, 'x-ndm-challenge'),
    realm: !!header(r && r.headers, 'x-ndm-realm'),
  };
}

// Настройки читаются из окружения процесса. Возвращаем только имена недостающих
// переменных, а не их значения: так status() можно показывать и писать в журнал.
export function wakeConfig(env = process.env) {
  const rawUrl = String(env[WAKE_ENV.url] || '').trim();
  const login = String(env[WAKE_ENV.login] || '').trim();
  const password = String(env[WAKE_ENV.password] || '');
  const mac = normalizeMac(env[WAKE_ENV.mac]);
  const missing = [];
  if (!rawUrl) missing.push(WAKE_ENV.url);
  if (!login) missing.push(WAKE_ENV.login);
  if (!password) missing.push(WAKE_ENV.password);
  if (!mac) missing.push(WAKE_ENV.mac);

  let baseUrl = '';
  let reason = '';
  if (rawUrl) {
    try {
      const u = new URL(rawUrl);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('protocol');
      if (u.username || u.password) throw new Error('userinfo');
      baseUrl = u.origin + u.pathname.replace(/\/+$/, '');
    } catch {
      reason = 'Некорректный адрес роутера в ' + WAKE_ENV.url;
    }
  }
  if (env[WAKE_ENV.mac] && !mac) reason = 'Некорректный MAC-адрес в ' + WAKE_ENV.mac;
  if (missing.length && !reason) reason = 'Не заданы переменные: ' + missing.join(', ');
  return { configured: !missing.length && !reason, reason, missing, baseUrl, login, password, mac };
}

// Минимальный HTTP(S)-запрос без внешних зависимостей. Возвращает статус, заголовки
// и тело строкой; ответы больше мегабайта не читаем.
export function rawRequest({ url, method = 'GET', headers = {}, body = null, agent, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (e) {
      reject(new WakeError('bad_response', 'некорректный адрес запроса'));
      return;
    }
    const mod = target.protocol === 'https:' ? https : http;
    // В приложении для ЕИС выставлен NODE_TLS_REJECT_UNAUTHORIZED=0; для пароля
    // роутера явно требуем проверенный сертификат, иначе HTTPS теряет защиту от MITM.
    const opts = { method, headers, agent };
    if (target.protocol === 'https:') opts.rejectUnauthorized = true;
    const req = mod.request(target, opts, res => {
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          req.destroy(new WakeError('bad_response', 'слишком большой ответ роутера'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers || {}, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => {
      const e = new Error('router request timeout');
      e.code = 'ETIMEDOUT';
      req.destroy(e);
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

// Проверяем ответ RCI. Роутер подтверждает отправку строкой
// "WoL sent to host: <mac>." в массиве status. Пустой ответ или чужое сообщение
// успехом не считаем.
export function validateWakeResponse(status, body, expectedMac = '') {
  if (status !== 200) return { ok: false, code: 'bad_response' };
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    return { ok: false, code: 'bad_response' };
  }
  const items = data && Array.isArray(data.status) ? data.status : [];
  const sent = items.find(x => x && x.status === 'message' && /^WoL sent to host:/i.test(String(x.message || '')));
  if (!sent) {
    const why = items.map(x => (x && (x.message || x.status)) || '').filter(Boolean).join('; ');
    return { ok: false, code: 'not_confirmed', error: why.slice(0, 200) || 'роутер не подтвердил отправку WoL' };
  }
  const detail = String(sent.message || 'WoL sent');
  if (expectedMac && !detail.toLowerCase().includes(expectedMac.toLowerCase())) {
    return { ok: false, code: 'not_confirmed', error: 'роутер сообщил о другом MAC-адресе' };
  }
  return { ok: true, detail };
}

// transport и timeoutMs можно подменить в тестах; по умолчанию — настоящий HTTP(S).
export function createWakeService({
  env = process.env, log = () => {}, transport = rawRequest, timeoutMs = DEFAULT_TIMEOUT_MS,
  attempts = 3, retryDelayMs = 1200, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  const config = wakeConfig(env);
  const maxAttempts = Number.isInteger(attempts) && attempts > 0 ? attempts : 3;
  const pauseMs = Number.isFinite(retryDelayMs) && retryDelayMs >= 0 ? retryDelayMs : 1200;

  function status() {
    return { configured: config.configured, reason: config.reason || '' };
  }

  async function wakeOnce() {
    if (!config.configured) return { ok: false, code: 'not_configured' };
    const isHttps = config.baseUrl.startsWith('https:');
    const Agent = isHttps ? https.Agent : http.Agent;
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const phase = { name: 'auth' };
    try {
      // 1. Получаем одноразовый challenge и сессионную cookie.
      const r0 = await transport({ url: config.baseUrl + '/auth', method: 'GET', headers: { Accept: 'application/json' }, agent, timeoutMs });
      const challenge = header(r0.headers, 'x-ndm-challenge');
      const realm = header(r0.headers, 'x-ndm-realm');
      if (r0.status !== 401 || !challenge || !realm) {
        const info = describeAuthReply(r0);
        const details = [
          'HTTP ' + info.status,
          info.contentType || 'без Content-Type',
          info.server ? 'сервер ' + info.server : 'сервер не указан',
          info.body ? 'ответ: ' + info.body : 'пустой ответ',
        ].join(', ');
        throw new WakeError('bad_response', 'роутер не выдал challenge авторизации (' + details + ')');
      }
      const cookies0 = cookiesFrom(r0.headers).map(x => String(x).split(';')[0]).filter(Boolean);

      // 2. Keenetic RCI: md5(login:realm:password), затем sha256(challenge + md5).
      const md5 = crypto.createHash('md5').update(config.login + ':' + realm + ':' + config.password).digest('hex');
      const sha = crypto.createHash('sha256').update(challenge + md5).digest('hex');
      const payload = JSON.stringify({ login: config.login, password: sha });
      phase.name = 'auth-check';
      const r1 = await transport({
        url: config.baseUrl + '/auth', method: 'POST', agent, timeoutMs,
        headers: {
          'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
          'Accept': 'application/json, text/plain, */*', 'Cookie': cookies0.join('; '), 'X-Requested-With': 'XMLHttpRequest',
        },
        body: payload,
      });
      if (r1.status === 401 || r1.status === 403) throw new WakeError('auth_failed', 'роутер отклонил логин или пароль');
      if (r1.status !== 200) throw new WakeError('bad_response', 'авторизация вернула HTTP ' + r1.status);
      const cookies = [...cookies0, ...cookiesFrom(r1.headers).map(x => String(x).split(';')[0]).filter(Boolean)];

      // 3. Просим роутер отправить магический пакет только на MAC нашего ПК.
      phase.name = 'wake';
      const wakeBody = JSON.stringify({ mac: config.mac });
      const r2 = await transport({
        url: config.baseUrl + '/rci/ip/hotspot/wake', method: 'POST', agent, timeoutMs,
        headers: {
          'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(wakeBody),
          'Accept': 'application/json', 'Cookie': cookies.join('; '),
        },
        body: wakeBody,
      });
      if (r2.status === 401 || r2.status === 403) throw new WakeError('auth_failed', 'роутер не принял сессию');
      if (r2.status !== 200) throw new WakeError('bad_response', 'команда пробуждения вернула HTTP ' + r2.status);
      const result = validateWakeResponse(r2.status, r2.body, config.mac);
      if (!result.ok) {
        const e = new WakeError(result.code, result.error || 'роутер не подтвердил отправку');
        e.userMessage = result.error || '';
        throw e;
      }
      log('Пробуждение ПК: роутер подтвердил отправку магического пакета на ' + config.mac + '.');
      return { ok: true, detail: result.detail, mac: config.mac };
    } catch (e) {
      let code = e && e.code;
      if (!['not_configured', 'auth_failed', 'bad_response', 'not_confirmed'].includes(code)) code = 'unavailable';
      const why = e && e.message ? String(e.message).slice(0, 180) : 'нет связи';
      // В журнал — только этап и безопасная причина; логин, пароль и cookie не пишем.
      log('Пробуждение ПК: не удалось (' + phase.name + ', ' + code + (e && e.code && code === 'unavailable' ? ', ' + e.code : '') + '): ' + why + '.');
      return { ok: false, code };
    } finally {
      agent.destroy();
    }
  }

  // KeenDNS иногда на секунды отвечает вместо роутера страницей/ошибкой шлюза.
  // Для таких временных сбоев повторяем весь цикл с новой сессией, но не бесконечно.
  // Неверные учётные данные не повторяем: это постоянная ошибка конфигурации.
  async function wake() {
    if (!config.configured) return { ok: false, code: 'not_configured' };
    let result;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      result = await wakeOnce();
      if (result.ok || attempt === maxAttempts) return result;
      if (!['bad_response', 'unavailable', 'not_confirmed'].includes(result.code)) return result;
      const wait = pauseMs * attempt;
      log(`Пробуждение ПК: временная ошибка ${result.code}, повтор ${attempt + 1}/${maxAttempts} через ${wait} мс.`);
      await sleep(wait);
    }
    return result;
  }

  // Разовая проверка входа для журнала при старте бота: только GET /auth,
  // без авторизации и без магического пакета. Секреты и cookie не пишем.
  async function diagnose() {
    if (!config.configured) return null;
    const isHttps = config.baseUrl.startsWith('https:');
    const Agent = isHttps ? https.Agent : http.Agent;
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const r = await transport({ url: config.baseUrl + '/auth', method: 'GET', headers: { Accept: 'application/json' }, agent, timeoutMs });
      const info = describeAuthReply(r);
      log('Пробуждение ПК: проверка входа — ' + JSON.stringify(info) + '.');
      return info;
    } catch (e) {
      const code = (e && e.code) || 'ошибка сети';
      const why = e && e.message ? String(e.message).slice(0, 160) : '';
      log('Пробуждение ПК: проверка входа не удалась (' + code + '): ' + why + '.');
      return null;
    } finally {
      agent.destroy();
    }
  }

  return { status, wake, diagnose };
}
