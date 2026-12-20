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
import { parseCommand, parseRegionCallbackData, parseAskCallbackData, parsePcCallbackData } from './commands.mjs';
import { isAskPromptMessage } from './notify.mjs';

export const RELAY_PATH = '/dsh-tg-relay';
export const RELAY_PLACEHOLDER_TOKEN = 'relay';
const DEFAULT_API_ORIGIN = 'https://api.telegram.org';
const DEFAULT_MAX_BODY_BYTES = 25 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;

function relaySettings(env, tokenOverride) {
  const secret = String(env?.DSH_TG_RELAY_SECRET || '').trim();
  // В объединённом режиме токен даёт уже работающий облачный бот «Закупки
  // Костромы» (getBotToken). Старая переменная DSH_TG_RELAY_BOT_TOKEN остаётся
  // только запасным вариантом для отдельных установок и офлайн-тестов.
  const botToken = String(tokenOverride === undefined || tokenOverride === null
    ? (env?.DSH_TG_RELAY_BOT_TOKEN || '')
    : tokenOverride).trim();
  const ok = /^[A-Za-z0-9_-]{32,256}$/.test(secret)
    && /^\d{5,20}:[A-Za-z0-9_-]{20,128}$/.test(botToken);
  return { ok, secret, botToken };
}

// Для /health и проверки прода: только факт настройки, без URL и секретов.
export function telegramRelayStatus(env = process.env, tokenOverride) {
  return { configured: relaySettings(env, tokenOverride).ok };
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
  // Очередь команд питания для локального агента на домашнем ПК.
  // Путь: /dsh-tg-relay/<секрет>/power/poll (секрет проверен выше).
  if (route === '/power/poll') return { kind: 'power', action: 'poll' };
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

// context = {
//   env, apiOrigin, timeoutMs, maxBodyBytes, log,
//   getBotToken, getAllowedUserIds, getBotUsername,
// }.
// apiOrigin — только для офлайн-тестов; боевой сервер всегда ходит в Telegram.
export function createTelegramRelay(context = {}) {
  const env = context.env || process.env;
  const apiOrigin = String(context.apiOrigin || DEFAULT_API_ORIGIN).replace(/\/+$/, '');
  const timeoutMs = Number(context.timeoutMs) > 0 ? Number(context.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const maxBodyBytes = Number(context.maxBodyBytes) > 0 ? Number(context.maxBodyBytes) : DEFAULT_MAX_BODY_BYTES;
  const log = typeof context.log === 'function' ? context.log : () => {};
  // Токен настоящего бота. Сервер передаёт сюда токен уже работающих
  // «Закупок Костромы», поэтому шлюз пишет и читает от имени того же бота.
  const getBotToken = typeof context.getBotToken === 'function'
    ? context.getBotToken
    : () => env.DSH_TG_RELAY_BOT_TOKEN;
  const getAllowedUserIds = typeof context.getAllowedUserIds === 'function'
    ? context.getAllowedUserIds
    : () => (Array.isArray(context.allowedUserIds) ? context.allowedUserIds : []);
  const getBotUsername = typeof context.getBotUsername === 'function'
    ? context.getBotUsername
    : () => context.botUsername || '';
  // Чат, в котором облачный бот принимает команды закупок (обычно группа
  // уведомлений с отрицательным id). Личные сообщения владельца боту —
  // территория личного помощника, даже если команда совпадает по названию.
  const getBotChatId = typeof context.getBotChatId === 'function'
    ? context.getBotChatId
    : () => context.botChatId || 0;
  const maxPendingUpdates = Number(context.maxPendingUpdates) > 0
    ? Math.max(1, Math.trunc(Number(context.maxPendingUpdates)))
    : 500;
  // Хук «гейтвей DSH жив»: сервер по нему понимает, что домашний ПК загрузился.
  const onGatewayActivity = typeof context.onGatewayActivity === 'function' ? context.onGatewayActivity : null;
  // Очередь команд питания (Presence): забирает одноразовую команду выключения.
  const power = context.power && typeof context.power.takePower === 'function' ? context.power : null;
  function noteGatewayActivity() {
    if (!onGatewayActivity) return;
    try { onGatewayActivity(); } catch { /* учёт активности не должен ломать релей */ }
  }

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

  // ── Виртуальный getUpdates для локального шлюза ───────────────────────────
  // Настоящий getUpdates у Telegram вызывает только облачный BotCommands.
  // Он передаёт сюда каждое свежее событие (publish), а шлюз получает их из
  // очереди с собственными монотонными update_id. Так два потребителя не
  // конфликтуют (409) и не отбирают сообщения друг у друга.
  let pendingUpdates = [];
  const waiters = new Set();
  // Заведомо больше прежних update_id отдельного бота и меньше 2^53.
  let nextSyntheticUpdateId = Math.floor(Date.now()) * 1000;

  // Пустой список означает «фильтра на релее нет»: шлюз DSH всё равно применяет
  // свой allowedUserIds. Заданный список (из окружения Bothost) отсекает чужих
  // ещё до очереди, чтобы они не могли запустить даже мастер привязки.
  function allowedOwnerIds() {
    let ids;
    try { ids = getAllowedUserIds(); } catch { return []; }
    if (!Array.isArray(ids)) return [];
    return ids.map(Number).filter(n => Number.isSafeInteger(n) && n > 0);
  }

  function senderAllowed(id) {
    const allow = allowedOwnerIds();
    if (!allow.length) return true;
    return allow.includes(Number(id));
  }

  // Личное /wake (и его русские фразы) — единственное исключение из правила
  // «личка владельца принадлежит DSH». Когда ПК спит, шлюз DSH на нём не работает,
  // поэтому такую команду должен принять облачный бот. Разрешаем её только
  // владельцу из явного списка DSH_TG_RELAY_ALLOWED_USER_IDS и только в его
  // личном чате с ботом; без списка личный /wake остаётся у DSH.
  function isOwnerPrivateWake(msg) {
    if (!msg || !msg.from || msg.from.is_bot === true) return false;
    let cloudChat = 0;
    try { cloudChat = Number(getBotChatId()) || 0; } catch { cloudChat = 0; }
    if (!Number.isSafeInteger(cloudChat) || cloudChat >= 0) return false;
    const sender = Number(msg.from.id);
    const chatId = Number(msg.chat && msg.chat.id);
    const chatType = String((msg.chat && msg.chat.type) || '');
    if (!Number.isSafeInteger(sender) || sender <= 0) return false;
    if (chatType !== 'private' || chatId !== sender) return false;
    const allow = allowedOwnerIds();
    if (!allow.length || !allow.includes(sender)) return false;
    const text = String(msg.text != null ? msg.text : (msg.caption != null ? msg.caption : ''));
    let parsed = null;
    try { parsed = parseCommand(text, { botUsername: String(getBotUsername() || '') }); } catch { parsed = null; }
    // /shutdown тоже обрабатывает облако: команда должна сработать, даже если
    // шлюз DSH занят или ещё не успел получить событие.
    // /pc (и точные фразы «компьютер», «мой компьютер», «состояние компьютера»,
    // «статус компьютера») тоже облачная: карточку с кнопками «Включить» /
    // «Выключить» умеет присылать только BotCommands. Без 'pc' здесь личная
    // команда уходила DSH, и карточка с кнопками не приходила.
    return !!(parsed && (parsed.name === 'wake' || parsed.name === 'shutdown' || parsed.name === 'pc'));
  }

  // Кому принадлежит входящее событие:
  //   cloud  — только команды и кнопки закупочного бота;
  //   dsh    — только личный помощник (незнакомые /команды и его кнопки);
  //   shared — обычная переписка: облачный бот её игнорирует, отвечает DSH.
  function classifyUpdate(update) {
    if (!update || typeof update !== 'object') return 'cloud';
    let cloudChat = 0;
    try { cloudChat = Number(getBotChatId()) || 0; } catch { cloudChat = 0; }
    const msg = update.message;
    if (msg) {
      if (!msg.from || msg.from.is_bot === true) return 'cloud';
      const sender = Number(msg.from.id != null ? msg.from.id : (msg.chat && msg.chat.id));
      if (!Number.isSafeInteger(sender) || !senderAllowed(sender)) return 'cloud';
      const chatId = Number(msg.chat && msg.chat.id);
      // Личка с владельцем: обычно её обслуживает DSH. Исключение — /wake:
      // спящий домашний ПК не может принять сообщение, поэтому пробуждение
      // обрабатывает облачный бот (только для владельца из списка).
      if (cloudChat !== 0 && chatId !== cloudChat) return isOwnerPrivateWake(msg) ? 'cloud' : 'dsh';
      // Ответ на приглашение «Вопрос по закупке» — всегда разговор с DSH,
      // даже если вопрос начинается со слова-команды («сегодня…», «список…»).
      if (isAskPromptMessage(msg.reply_to_message)) return 'dsh';
      const text = String(msg.text != null ? msg.text : (msg.caption != null ? msg.caption : ''));
      const trimmed = text.trim();
      const reply = msg.reply_to_message;
      const replyToBot = !!(reply && reply.from && reply.from.is_bot === true);
      // Явные команды со слэшем остаются за закупочным ботом (кроме незнакомых
      // DSH-команд вроде /new). Всё остальное в группе закупок — разговор с DSH.
      if (trimmed.startsWith('/')) {
        let parsed = null;
        try { parsed = parseCommand(text, { botUsername: String(getBotUsername() || '') }); } catch { parsed = null; }
        return parsed && parsed.name !== 'unknown' ? 'cloud' : 'dsh';
      }
      // Ответ (reply) на сообщение бота — приглашение или ответ ассистента —
      // всегда продолжение разговора с DSH, даже если это одно слово-команда
      // («сегодня», «статус») или фраза начинается с него.
      if (replyToBot) return 'dsh';
      // Без слэша и без reply облако принимает только короткую точную команду
      // («список», «статус», «разбуди компьютер»). Фразы с продолжением
      // («Сегодня какие сроки поставки?») — вопросы к DSH, а не /today.
      let parsed = null;
      try { parsed = parseCommand(text, { botUsername: String(getBotUsername() || '') }); } catch { parsed = null; }
      if (parsed && parsed.name !== 'unknown' && !parsed.args) return 'cloud';
      return 'dsh';
    }
    const cb = update.callback_query;
    if (cb) {
      const sender = Number(cb.from && cb.from.id);
      if (!Number.isSafeInteger(sender) || !senderAllowed(sender)) return 'cloud';
      const chatId = Number(cb.message && cb.message.chat && cb.message.chat.id);
      // Кнопки карточки «Компьютер» (pc:show / pc:wake / pc:off) — всегда
      // облачные. Карточка закреплена и в чате закупок, и в личке владельца, а
      // права и допустимые чаты проверяет BotCommands._handlePcCallback. Если
      // не признать их здесь, нажатие «Выключить компьютер» уходит DSH как
      // чужая кнопка и теряется: облачный бот его даже не рассматривает.
      let pcButton = false;
      try { pcButton = !!parsePcCallbackData(cb.data); } catch { pcButton = false; }
      if (pcButton) return 'cloud';
      if (cloudChat !== 0 && chatId !== cloudChat) return 'dsh';
      let ours = false;
      try { ours = !!parseRegionCallbackData(cb.data) || !!parseAskCallbackData(cb.data); } catch { ours = false; }
      return ours ? 'cloud' : 'dsh';
    }
    return 'cloud';
  }

  // Вызывается облачным BotCommands для каждого настоящего обновления.
  // Возвращает число событий, поставленных в очередь шлюза.
  function publish(updates) {
    const list = Array.isArray(updates) ? updates : [updates];
    let added = 0;
    for (const update of list) {
      const owner = classifyUpdate(update);
      if (owner !== 'dsh' && owner !== 'shared') continue;
      const syntheticId = nextSyntheticUpdateId++;
      pendingUpdates.push({ ...update, update_id: syntheticId });
      added++;
    }
    if (added) {
      if (pendingUpdates.length > maxPendingUpdates) {
        pendingUpdates.splice(0, pendingUpdates.length - maxPendingUpdates);
      }
      for (const check of [...waiters]) {
        try { check(); } catch { /* обработчик ожидания сам уберётся */ }
      }
    }
    return added;
  }

  // Облачный BotCommands спрашивает разрешение обработать событие сам.
  // Незнакомые /команды и кнопки DSH он пропускает молча, без «устарела».
  function shouldBotCommandsHandle(update) {
    return classifyUpdate(update) !== 'dsh';
  }

  function virtualGetUpdates(req, res, rawBody) {
    return new Promise(resolve => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' }, { Allow: 'POST' });
        resolve();
        return;
      }
      let params;
      try {
        params = JSON.parse(rawBody.toString('utf8') || '{}');
      } catch {
        sendJson(res, 400, { ok: false, error_code: 400, description: 'Bad Request: getUpdates payload must be JSON' });
        resolve();
        return;
      }
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        sendJson(res, 400, { ok: false, error_code: 400, description: 'Bad Request: invalid getUpdates payload' });
        resolve();
        return;
      }
      const rawOffset = Number(params.offset);
      const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.trunc(rawOffset) : 0;
      const rawLimit = Number(params.limit);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.trunc(rawLimit)) : 100;
      const rawTimeout = Number(params.timeout);
      const timeoutS = Number.isFinite(rawTimeout) ? Math.min(60, Math.max(0, rawTimeout)) : 0;
      // Всё, что меньше offset, клиент уже подтвердил (семантика Telegram).
      if (offset > 0) pendingUpdates = pendingUpdates.filter(u => Number(u.update_id) >= offset);
      const take = () => pendingUpdates.filter(u => Number(u.update_id) >= offset).slice(0, limit);
      const initial = take();
      if (initial.length) {
        sendJson(res, 200, { ok: true, result: initial });
        resolve();
        return;
      }
      if (timeoutS === 0) {
        sendJson(res, 200, { ok: true, result: [] });
        resolve();
        return;
      }
      let done = false;
      let timer = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) { clearTimeout(timer); timer = null; }
        waiters.delete(check);
        resolve();
      };
      function check() {
        if (done) return;
        if (res.destroyed || res.writableEnded) { finish(); return; }
        const batch = take();
        if (!batch.length) return;
        sendJson(res, 200, { ok: true, result: batch });
        finish();
      }
      waiters.add(check);
      timer = setTimeout(() => {
        if (done) return;
        sendJson(res, 200, { ok: true, result: [] });
        finish();
      }, Math.round(timeoutS * 1000));
      timer.unref?.();
      // Шлюз перезапустился или отменил long polling — ожидание снимаем.
      res.on('close', () => { if (!done) finish(); });
    });
  }

  // Эти методы меняют глобальный профиль бота. В объединённом режиме меню и
  // описание принадлежат «Закупкам Костромы», поэтому запросы шлюза не
  // пересылаем, а отвечаем успехом: адаптеру достаточно, что команды приняты.
  const LOCAL_ONLY_METHODS = new Set([
    'setMyCommands', 'deleteWebhook', 'setChatMenuButton', 'setMyShortDescription',
  ]);

  async function handle(req, res, url) {
    if (!isTelegramRelayPath(url.pathname)) return false;
    const settings = relaySettings(env, getBotToken());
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
    // Локальный агент на домашнем ПК забирает одноразовую команду выключения.
    // Это не активность DSH: агент работает, даже когда DSH ещё не запустился.
    if (target.kind === 'power') {
      if (target.action !== 'poll') {
        sendJson(res, 404, { ok: false, error: 'not found' });
        return true;
      }
      if (!power) {
        sendJson(res, 503, { ok: false, error: 'power queue unavailable' });
        return true;
      }
      let command = null;
      try { command = power.takePower(); } catch { command = null; }
      sendJson(res, 200, { ok: true, command: command || null });
      return true;
    }
    // Любой запрос локального шлюза (getUpdates, sendMessage, файлы) — признак
    // того, что DSH на домашнем ПК запущен и на связи.
    noteGatewayActivity();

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

    if (target.kind === 'api') {
      if (target.method === 'getUpdates') {
        await virtualGetUpdates(req, res, body);
        return true;
      }
      if (LOCAL_ONLY_METHODS.has(target.method)) {
        sendJson(res, 200, { ok: true, result: true });
        return true;
      }
    }

    // Плейсхолдер relay из URL заменяется настоящим токеном только здесь.
    // В логи, ответы и сообщения об ошибках настоящий токен не попадает.
    const upstreamPath = target.kind === 'api'
      ? '/bot' + settings.botToken + '/' + target.method
      : '/file/bot' + settings.botToken + '/' + target.filePath;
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

  return {
    handle,
    status: () => telegramRelayStatus(env, getBotToken()),
    publish,
    shouldBotCommandsHandle,
    isOwnerPrivateWake,
  };
}
