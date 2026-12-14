// Клиент Bot API Telegram без сторонних библиотек.
// Документация: https://core.telegram.org/bots/api
//
// Особенности:
//  • токен передаётся в пути запроса (/bot<token>/<method>) — так устроен Telegram;
//    поэтому он никогда не попадает ни в журнал, ни в текст ошибки, ни на страницу;
//  • TLS проверяется честно. В server.mjs глобально отключена проверка сертификатов
//    ради ЕИС (там сертификат Минцифры), но для отдельного соединения Node уважает
//    rejectUnauthorized: true — проверено на живом запросе;
//  • если api.telegram.org недоступен (бывает у провайдеров), можно ходить через
//    http- или socks5-прокси — см. lib/proxy.mjs.
import http from 'node:http';
import https from 'node:https';
import { parseProxy, openTunnel, tlsOverTunnel, describeProxy, ProxyError } from './proxy.mjs';

export const TELEGRAM_API_BASE = process.env.TELEGRAM_API_BASE || 'https://api.telegram.org';
// Telegram: сообщение не длиннее 4096 символов, в один чат — не чаще ~1 сообщения в секунду.
export const TG_TEXT_LIMIT = 4096;
export const MIN_SEND_GAP_MS = 1100;

export class TelegramError extends Error {
  constructor(message, { code = '', status = 0, retryable = false, retryAfter = 0 } = {}) {
    super(message);
    this.name = 'TelegramError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.retryAfter = retryAfter;
  }
}

// ── транспорт ─────────────────────────────────────────────────────────────────
function rawRequest({ method = 'POST', url, headers = {}, body = null, timeoutMs = 25_000, ca = null, agent = undefined }) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      return reject(new TelegramError('Некорректный адрес Telegram Bot API'));
    }
    const isHttps = u.protocol === 'https:';
    const lib = isHttps ? https : http;
    const payload = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const opts = {
      method,
      hostname: u.hostname,
      port: u.port || (isHttps ? 443 : 80),
      path: u.pathname + u.search,
      headers: { ...headers },
      timeout: timeoutMs,
      agent: agent === undefined ? false : agent,
    };
    if (isHttps) {
      opts.rejectUnauthorized = true; // проверка включена всегда, даже если глобально отключена
      if (ca) opts.ca = ca;
    }
    if (payload) {
      opts.headers['Content-Type'] = 'application/json; charset=utf-8';
      opts.headers['Content-Length'] = String(payload.length);
    }
    const req = lib.request(opts, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('timeout', () => {
      req.destroy(new TelegramError(`Telegram не ответил за ${Math.round(timeoutMs / 1000)} с`, { code: 'ETIMEDOUT', retryable: true }));
    });
    req.on('error', e => {
      if (e instanceof TelegramError) return reject(e);
      reject(new TelegramError(describeNetworkError(e), { code: e.code || '', retryable: true }));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

// Тот же запрос, но через прокси: туннель → TLS поверх него → обычный http-клиент.
export async function requestViaProxy(opts) {
  const u = new URL(opts.url);
  const isHttps = u.protocol === 'https:';
  const port = Number(u.port) || (isHttps ? 443 : 80);
  const timeoutMs = opts.timeoutMs || 25_000;
  const sock = await openTunnel(opts.proxy, u.hostname, port, { timeoutMs });
  let conn = sock;
  if (isHttps) {
    try {
      conn = await tlsOverTunnel(sock, u.hostname, { ca: opts.ca || null, timeoutMs });
    } catch (e) {
      sock.destroy();
      throw e;
    }
  }
  const Agent = isHttps ? https.Agent : http.Agent;
  // Соединение одноразовое: агент отдаёт http-клиенту уже готовый сокет.
  const agent = new Agent({ keepAlive: false, maxSockets: 1, createConnection: () => conn });
  try {
    return await rawRequest({ ...opts, agent });
  } finally {
    agent.destroy();
    conn.destroy();
  }
}

// Понятное объяснение сетевой ошибки: чаще всего это блокировка провайдера.
export function describeNetworkError(e, proxy = null) {
  const code = (e && e.code) || '';
  if (e instanceof ProxyError) return e.message;
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return 'Не удалось соединиться с api.telegram.org (соединение не устанавливается).'
      + ' Обычно это значит, что провайдер закрывает доступ к Telegram — включите VPN'
      + ' и укажите его прокси, например http://127.0.0.1:10809.';
  }
  if (code === 'ECONNREFUSED') {
    return proxy
      ? 'Прокси ' + describeProxy(proxy) + ' отказывает в соединении — запущен ли VPN?'
      : 'api.telegram.org отказал в соединении. Возможно, доступ закрыт — нужен VPN/прокси.';
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_NODATA') {
    return 'Не удалось определить адрес api.telegram.org (DNS). Проверьте подключение к интернету'
      + ' или укажите прокси — через SOCKS5 имя разрешит сам прокси.';
  }
  if (code === 'ECONNRESET' || code === 'EPIPE') {
    return 'Соединение с api.telegram.org оборвалось. Повторю попытку позже.';
  }
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|HOSTNAME_MISMATCH/.test(code)) {
    return 'Сертификат api.telegram.org не прошёл проверку (' + code + '). Его подменяют — отправлять токен нельзя.';
  }
  return 'Не удалось связаться с Telegram: ' + (code || (e && e.message) || 'неизвестная ошибка');
}

// Человеческое объяснение ответа Telegram + пометка «можно повторить».
export function describeTelegramError(status, data) {
  const desc = String((data && data.description) || '');
  const low = desc.toLowerCase();
  const retryAfter = Number(data && data.parameters && data.parameters.retry_after) || 0;
  if (status === 401 || low === 'unauthorized') {
    return { text: 'Токен бота недействителен. Возьмите новый у @BotFather (команда /token) и вставьте его целиком.', retryable: false };
  }
  if (status === 403) {
    if (low.includes('blocked')) {
      return { text: 'Вы заблокировали бота, поэтому он не может писать. Откройте чат с ботом и нажмите «Разблокировать».', retryable: false };
    }
    return { text: 'Telegram не даёт боту писать в этот чат: бота нет в чате или ему не хватает прав.', retryable: false };
  }
  if (status === 400) {
    if (low.includes('chat not found')) {
      return { text: 'Telegram не нашёл этот чат. Откройте бота, нажмите «Запустить» и нажмите «Найти мой чат» заново.', retryable: false };
    }
    if (low.includes('too long')) return { text: 'Сообщение длиннее допустимых Telegram 4096 символов.', retryable: false };
    if (low.includes('parse') || low.includes('entities')) {
      return { text: 'Telegram не разобрал оформление сообщения: ' + (desc || 'ошибка разметки'), retryable: false };
    }
    return { text: 'Telegram отклонил запрос: ' + (desc || 'без пояснения'), retryable: false };
  }
  if (status === 429) {
    return {
      text: 'Telegram ограничил частоту сообщений' + (retryAfter ? ` — повторю через ${retryAfter} с` : ' — повторю позже') + '.',
      retryable: true,
      retryAfter,
    };
  }
  if (status === 409) {
    return {
      text: 'У бота включён webhook (его ставило другое приложение), поэтому список чатов недоступен.'
        + ' Отправьте боту в Telegram команду /deletewebhook или подключите другого бота.',
      retryable: false,
    };
  }
  if (status === 404) return { text: 'Telegram не знает такого метода API.', retryable: false };
  if (status >= 500 || status === 0) {
    return { text: `Сервер Telegram временно недоступен (HTTP ${status || '—'}). Повторю позже.`, retryable: true };
  }
  return { text: 'Telegram вернул ошибку HTTP ' + status + (desc ? ' (' + desc + ')' : ''), retryable: status >= 500 };
}

// ── клиент ────────────────────────────────────────────────────────────────────
export class TelegramClient {
  constructor({ token, baseUrl = TELEGRAM_API_BASE, proxy = null, ca = null, requester = null, timeoutMs = 25_000 } = {}) {
    this.token = cleanToken(token);
    this.baseUrl = String(baseUrl || TELEGRAM_API_BASE).replace(/\/+$/, '');
    let u;
    try {
      u = new URL(this.baseUrl);
    } catch {
      throw new TelegramError('Некорректный адрес Telegram Bot API');
    }
    const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname);
    if (u.protocol !== 'https:' && !loopback) {
      throw new TelegramError('Telegram Bot API доступен только по https — иначе токен ушёл бы открытым текстом.');
    }
    this.proxy = proxy || null;
    this.ca = ca;
    this.timeoutMs = timeoutMs;
    this.requester = requester || (opts => (opts.proxy ? requestViaProxy(opts) : rawRequest(opts)));
  }

  // Токен — секрет: вырезаем его из любого текста, который уйдёт наружу.
  redact(text) {
    const s = String(text == null ? '' : text);
    const t = this.token;
    return t && t.length >= 8 ? s.split(t).join('***') : s;
  }

  async call(method, params = {}, { timeoutMs = 0 } = {}) {
    const url = this.baseUrl + '/bot' + this.token + '/' + method;
    let res;
    try {
      res = await this.requester({
        method: 'POST',
        url,
        headers: { Accept: 'application/json' },
        body: params,
        timeoutMs: timeoutMs || this.timeoutMs,
        proxy: this.proxy,
        ca: this.ca,
      });
    } catch (e) {
      if (e instanceof TelegramError) throw e;
      throw new TelegramError(
        this.redact(e instanceof ProxyError ? e.message : describeNetworkError(e, this.proxy)),
        { code: (e && e.code) || '', retryable: e instanceof ProxyError ? e.retryable : true },
      );
    }
    let data = null;
    try {
      data = res.body ? JSON.parse(res.body) : null;
    } catch {
      data = null;
    }
    if (data && data.ok === true) return data.result;
    const status = (data && Number(data.error_code)) || res.status;
    const d = describeTelegramError(status, data);
    throw new TelegramError(this.redact(d.text), {
      status,
      code: (data && data.description) || '',
      retryable: d.retryable,
      retryAfter: d.retryAfter || 0,
    });
  }

  getMe() {
    return this.call('getMe');
  }

  // Меню команд: Telegram показывает его в кнопке слева от поля ввода,
  // чтобы команды не набирать руками.
  setMyCommands(commands) {
    return this.call('setMyCommands', { commands });
  }

  // Без offset: неподтверждённые события Telegram держит сутки — этого хватает,
  // чтобы «Найти мой чат» сработало и через пять минут после сообщения боту.
  //
  // С offset — для команд бота (/list, /today): это long polling, Telegram держит
  // запрос до `timeout` секунд и отвечает сразу, как только написали боту.
  // Транспортный таймаут должен быть больше: иначе Node оборвёт ожидание раньше.
  getUpdates({ limit = 100, timeout = 0, offset = null, timeoutMs = 0, allowedUpdates = null } = {}) {
    const params = { limit, timeout };
    if (offset != null) params.offset = offset;
    if (Array.isArray(allowedUpdates) && allowedUpdates.length) params.allowed_updates = allowedUpdates;
    return this.call('getUpdates', params, { timeoutMs }).then(r => (Array.isArray(r) ? r : []));
  }

  // Ответ на нажатие inline-кнопки. Telegram ждёт его в пределах 10 секунд:
  // иначе на телефоне «крутится» часики, а при повторных нажатиях кнопка может
  // считаться нерабочей. Текст — короткая всплывающая подсказка, не сообщение.
  answerCallbackQuery({ callbackQueryId, text = '', showAlert = false } = {}) {
    if (!callbackQueryId) throw new TelegramError('Не указан callback_query для ответа.');
    const params = { callback_query_id: String(callbackQueryId) };
    if (text) params.text = String(text).slice(0, 200);
    if (showAlert) params.show_alert = true;
    return this.call('answerCallbackQuery', params);
  }

  sendMessage({ chatId, text, replyMarkup = null, parseMode = 'HTML', disablePreview = true }) {
    if (chatId == null) throw new TelegramError('Не указан чат для отправки.');
    const params = {
      chat_id: chatId,
      text: String(text || '').slice(0, TG_TEXT_LIMIT),
      parse_mode: parseMode,
      disable_web_page_preview: disablePreview,
    };
    if (replyMarkup) params.reply_markup = replyMarkup;
    return this.call('sendMessage', params);
  }
}

// ── вспомогательное ───────────────────────────────────────────────────────────
export function maskToken(token) {
  const t = String(token || '');
  if (!t) return null;
  if (t.length <= 6) return '…';
  return '…' + t.slice(-4);
}

export function cleanToken(raw) {
  return String(raw || '')
    .replace(/[\u0000-\u0020\u007f]/g, '')
    .trim()
    .slice(0, 512);
}

// Токен Telegram — это «<номер бота>:<секрет>», например 123456789:AAHdqTcvCH1v...
export function looksLikeToken(token) {
  return /^\d{5,15}:[A-Za-z0-9_-]{20,80}$/.test(String(token || ''));
}

export function botIdFromToken(token) {
  const m = String(token || '').match(/^(\d{5,15}):/);
  return m ? m[1] : '';
}
