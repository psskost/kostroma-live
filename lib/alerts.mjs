// Уведомления в Telegram: привязка бота, отправка новых закупок, очередь и повторы.
//
// Идея: приложение уже знает список закупок после каждого сканирования ЕИС.
// Здесь сравниваем его с тем, о чём уже сообщали, и шлём в Telegram только новое.
// Всё состояние хранится в data/ рядом с приложением, токен на страницу не отдаётся.
//
// Правила надёжности (важнее «отправить быстро»):
//  • закупка помечается отправленной ТОЛЬКО после успешного ответа Telegram;
//  • ошибка токена/прав не съедает уведомление: оно остаётся и уйдёт после починки;
//  • одна закупка — максимум одно сообщение, даже если и очередь, и свежая отправка
//    столкнулись в одном цикле;
//  • отправка сериализована и держит паузу (Telegram: не чаще ~1 сообщения в секунду
//    в один чат);
//  • просроченные закупки из очереди выбрасываются, а не отправляются «вчера»;
//  • если Telegram присылает retry_after, ждём именно столько.
import {
  TelegramClient,
  TelegramError,
  MIN_SEND_GAP_MS,
  cleanToken,
  looksLikeToken,
  maskToken,
  botIdFromToken,
} from './telegram.mjs';
import { parseProxy, describeProxy } from './proxy.mjs';
import { aiConfig, isAiDrop } from './ai.mjs';
import {
  buildHelloMessage,
  buildListMessages,
  buildPurchaseMessage,
  buildTestMessage,
  isNotifiable,
  markSent,
  pickNew,
  pruneSent,
} from './notify.mjs';

export const CONFIG_FILE = 'telegram.json';
export const STATE_FILE = 'alerts-state.json';
export const LOG_FILE = 'alerts-log.json';

const MAX_ATTEMPTS = 12;
// Паузы между повторами: от 30 секунд до получаса. Если Telegram недоступен часами,
// закупка не теряется молча — ошибка видна на странице, а повторы продолжаются.
const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000, 600_000, 1_200_000, 1_800_000];
const MAX_QUEUE = 50;
// Если прокси задан не в приложении, а переменной окружения — это тоже годится.
const ENV_PROXY_KEYS = ['TELEGRAM_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'];

const iso = ts => new Date(ts).toISOString();

function envProxy() {
  for (const k of ENV_PROXY_KEYS) {
    const v = String(process.env[k] || '').trim();
    if (v) return v;
  }
  return '';
}

function normalizeConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  return {
    token: typeof c.token === 'string' ? c.token : '',
    bot: c.bot && typeof c.bot === 'object'
      ? { id: Number(c.bot.id) || 0, name: String(c.bot.name || ''), username: String(c.bot.username || '') }
      : null,
    // В Telegram чат всегда задаётся chat_id: у личного диалога он положительный,
    // у группы и канала — отрицательный. Поэтому 0 — «не выбран», а не «> 0».
    target: c.target && typeof c.target === 'object' && Number(c.target.id)
      ? {
        kind: c.target.kind === 'chat' ? 'chat' : 'user',
        id: Number(c.target.id),
        title: String(c.target.title || ''),
        username: String(c.target.username || ''),
      }
      : null,
    proxy: typeof c.proxy === 'string' ? c.proxy : '',
    enabled: c.enabled === true,
    updatedAt: typeof c.updatedAt === 'string' ? c.updatedAt : null,
  };
}

function normalizeState(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const sent = {};
  if (s.sent && typeof s.sent === 'object') {
    for (const [k, v] of Object.entries(s.sent)) {
      if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) sent[k] = v;
    }
  }
  const queue = Array.isArray(s.queue)
    ? s.queue
      .filter(q => q && q.item && q.item.num)
      .map(q => ({
        num: String(q.num || q.item.num),
        item: q.item,
        attempts: Number(q.attempts) || 0,
        nextAt: Number(q.nextAt) || 0,
        lastError: q.lastError ? String(q.lastError) : null,
      }))
      .slice(-MAX_QUEUE)
    : [];
  return {
    baselineAt: typeof s.baselineAt === 'string' ? s.baselineAt : null,
    lastKeyword: typeof s.lastKeyword === 'string' ? s.lastKeyword : null,
    // Устойчивый ключ поиска: 'topics' или 'custom:<запрос>'. По нему видно,
    // что поиск сменился (например, после обновления приложения на три темы),
    // и старые закупки не надо присылать пачкой.
    lastSearchKey: typeof s.lastSearchKey === 'string' ? s.lastSearchKey : null,
    sent,
    queue,
    lastSentAt: typeof s.lastSentAt === 'string' ? s.lastSentAt : null,
    lastError: s.lastError ? String(s.lastError) : null,
    lastErrorAt: typeof s.lastErrorAt === 'string' ? s.lastErrorAt : null,
    stats: {
      sent: Number(s.stats && s.stats.sent) || 0,
      failed: Number(s.stats && s.stats.failed) || 0,
    },
  };
}

function personTitle(person = {}) {
  const name = [person.first_name, person.last_name].filter(Boolean).join(' ').trim();
  if (name) return name;
  if (person.username) return '@' + person.username;
  return '';
}

function chatTitle(chat = {}) {
  const type = chat.type || 'private';
  if (type === 'private') return personTitle(chat) || 'личный диалог';
  if (chat.title) return String(chat.title);
  return type === 'channel' ? 'канал' : 'групповой чат';
}

// Достаём из события getUpdates чат, куда можно писать. Telegram присылает
// сообщение (message), пост в канале (channel_post), изменение участников
// (my_chat_member) или нажатие кнопки (callback_query).
export function candidateFromUpdate(update) {
  if (!update || typeof update !== 'object') return null;
  const m = update.message || update.edited_message || update.channel_post || update.edited_channel_post;
  if (m && m.chat) return candidateFromChat(m.chat, m.date);
  const member = update.my_chat_member;
  if (member && member.chat) return candidateFromChat(member.chat, member.date);
  const cb = update.callback_query;
  if (cb && cb.message && cb.message.chat) return candidateFromChat(cb.message.chat, cb.message.date);
  return null;
}

export function candidateFromChat(chat, at = 0) {
  const id = Number(chat && chat.id);
  if (!Number.isFinite(id) || id === 0) return null;
  const type = chat.type || 'private';
  return {
    kind: type === 'private' ? 'user' : 'chat',
    id,
    title: chatTitle(chat).slice(0, 120),
    username: String(chat.username || ''),
    type,
    at: Number(at) || 0,
  };
}

// «Найти мой чат» должен видеть и те сообщения, которые уже забрал опрос команд:
// getUpdates с offset подтверждает события, и второй раз Telegram их не отдаст.
// Поэтому кандидатов, увиденных опросом, объединяем с тем, что пришло сейчас.
export function mergeCandidates(...lists) {
  const seen = new Map();
  for (const list of lists) {
    for (const c of Array.isArray(list) ? list : []) {
      if (!c || !c.id) continue;
      const prev = seen.get(c.id);
      if (!prev || (c.at || 0) >= (prev.at || 0)) seen.set(c.id, c);
    }
  }
  return [...seen.values()].sort((a, b) => (b.at || 0) - (a.at || 0));
}

export function formatError(e) {
  if (!e) return 'неизвестная ошибка';
  return String(e.message || e);
}

// Ключ поиска для сравнения «тот же поиск или новый». У старых снимков
// searchKey нет — тогда годится keyword (как раньше).
function searchKeyOf(snapshot, fallback = '') {
  return String((snapshot && (snapshot.searchKey || snapshot.keyword)) || fallback || '');
}

// Ошибка для страницы: сохраняем свойства ошибки Telegram (код, статус, retryable),
// чтобы сервер мог отдать осмысленный HTTP-код, а не всегда 400.
function userError(e) {
  const err = new Error(formatError(e));
  if (e instanceof TelegramError) {
    err.status = e.status;
    err.code = e.code;
    err.retryable = e.retryable;
    err.retryAfter = e.retryAfter;
  }
  return err;
}

// Ошибка, которую можно починить только настройками, а не повтором.
function isConfigProblem(e) {
  if (!(e instanceof TelegramError)) return false;
  if (e.status === 401 || e.status === 403) return true;
  return e.status === 400 && /чат|chat not found/i.test(formatError(e));
}

export class Alerts {
  constructor({
    load = () => null,
    save = () => {},
    clientFactory = (token, proxy) => new TelegramClient({ token, proxy }),
    log = () => {},
    onEvent = () => {},
    now = () => Date.now(),
    sleep = ms => new Promise(r => setTimeout(r, ms)),
    getSnapshot = () => null,
  } = {}) {
    this._load = load;
    this._save = save;
    this._clientFactory = clientFactory;
    this._log = log;
    this._onEvent = onEvent;
    this._now = now;
    this._sleep = sleep;
    this._getSnapshot = getSnapshot;

    this.config = normalizeConfig(this._load(CONFIG_FILE));
    this.state = normalizeState(this._load(STATE_FILE));
    this.history = (() => {
      try {
        const h = this._load(LOG_FILE);
        return Array.isArray(h) ? h.slice(-200) : [];
      } catch { return []; }
    })();
    this.bot = this.config.bot;
    this.busy = false;
    this.lastSendAt = 0;
    this._sendChain = Promise.resolve();
    this._client = null;
    this._clientKey = '';
  }

  // ── прокси ─────────────────────────────────────────────────────────────────
  // Адрес прокси из настроек главнее переменной окружения.
  get proxyRaw() {
    return this.config.proxy || envProxy();
  }

  get proxySource() {
    if (this.config.proxy) return 'config';
    return envProxy() ? 'env' : '';
  }

  parsedProxy() {
    const raw = this.proxyRaw;
    if (!raw) return null;
    return parseProxy(raw);
  }

  // ── служебное ──────────────────────────────────────────────────────────────
  get client() {
    const token = this.config.token;
    if (!token) return null;
    const key = token + '\u0000' + this.proxyRaw;
    if (this._client && this._clientKey === key) return this._client;
    let proxy = null;
    try { proxy = this.parsedProxy(); } catch (e) { throw userError(e); }
    this._client = this._clientFactory(token, proxy);
    this._clientKey = key;
    return this._client;
  }

  requireClient() {
    if (!this.config.token) throw new Error('Сначала подключите бота: вставьте токен и нажмите «Подключить».');
    return this.client;
  }

  get botLabel() {
    if (!this.bot) return '';
    if (this.bot.username) return '@' + this.bot.username;
    return this.bot.name || '';
  }

  get canSend() {
    return !!(this.config.token && this.config.target && this.config.target.id);
  }

  // Токен не должен попадать в тексты ошибок, журнал и статус.
  cleanText(text) {
    let s = String(text == null ? '' : text);
    const token = this.config.token;
    if (token && token.length >= 8) s = s.split(token).join('***');
    return s;
  }

  proxyStatus() {
    const raw = this.proxyRaw;
    if (!raw) return { configured: false, label: 'напрямую', source: '' };
    try {
      return { configured: true, label: describeProxy(parseProxy(raw)), source: this.proxySource };
    } catch (e) {
      return { configured: true, label: formatError(e), source: this.proxySource, invalid: true };
    }
  }

  status() {
    const cfg = this.config;
    const sent = Object.keys(this.state.sent).length;
    return {
      configured: !!(cfg.token && cfg.target),
      hasToken: !!cfg.token,
      enabled: !!cfg.enabled,
      bot: this.bot ? { id: this.bot.id || 0, name: this.bot.name || '', username: this.bot.username || '' } : null,
      target: cfg.target
        ? { kind: cfg.target.kind, id: cfg.target.id, title: cfg.target.title || '', username: cfg.target.username || '' }
        : null,
      tokenMask: maskToken(cfg.token),
      proxy: { ...this.proxyStatus(), value: cfg.proxy || '' },
      baselineAt: this.state.baselineAt,
      lastKeyword: this.state.lastKeyword,
      lastSearchKey: this.state.lastSearchKey,
      sentTotal: sent,
      queued: this.state.queue.length,
      lastSentAt: this.state.lastSentAt,
      lastError: this.state.lastError,
      lastErrorAt: this.state.lastErrorAt,
      stats: { ...this.state.stats },
      busy: this.busy,
    };
  }

  emit() {
    try { this._onEvent(this.status()); } catch { /* подписчик не должен ломать приложение */ }
  }

  saveConfig() {
    this.config.updatedAt = iso(this._now());
    try { this._save(CONFIG_FILE, this.config); } catch (e) { this._log('Telegram: не удалось сохранить настройки — ' + formatError(e)); }
  }

  saveState() {
    this.state.sent = pruneSent(this.state.sent, this._now());
    try { this._save(STATE_FILE, this.state); } catch (e) { this._log('Telegram: не удалось сохранить состояние — ' + formatError(e)); }
  }

  record(kind, data = {}) {
    const entry = { at: iso(this._now()), kind };
    for (const [k, v] of Object.entries(data)) entry[k] = typeof v === 'string' ? this.cleanText(v) : v;
    this.history.push(entry);
    this.history = this.history.slice(-200);
    try { this._save(LOG_FILE, this.history); } catch { /* журнал не критичен */ }
  }

  noteError(e, { count = true } = {}) {
    this.state.lastError = this.cleanText(formatError(e));
    this.state.lastErrorAt = iso(this._now());
    if (count) this.state.stats.failed += 1;
  }

  clearError() {
    this.state.lastError = null;
    this.state.lastErrorAt = null;
  }

  // ── настройка ──────────────────────────────────────────────────────────────
  // rawProxy: undefined — не трогать, '' — выключить прокси, строка — задать.
  async connect(rawToken, rawProxy = undefined) {
    if (rawProxy !== undefined) {
      const value = String(rawProxy == null ? '' : rawProxy).trim();
      if (value) {
        try { parseProxy(value); } catch (e) { throw userError(e); }
      }
      this.config.proxy = value;
      this._client = null;
      this._clientKey = '';
      this.saveConfig();
    }
    const token = cleanToken(rawToken);
    if (!token) throw new Error('Вставьте токен бота — без него Telegram не пустит.');
    if (!looksLikeToken(token)) {
      throw new Error('Это не похоже на токен бота. Токен Telegram выглядит так: 123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw — скопируйте его целиком у @BotFather.');
    }
    let me;
    try {
      me = await this._clientFactory(token, this.parsedProxy()).getMe();
    } catch (e) {
      this.noteError(e, { count: false });
      this.saveState();
      this.emit();
      throw userError(e);
    }
    const changed = token !== this.config.token;
    this.config.token = token;
    this.bot = {
      id: Number(me.id) || Number(botIdFromToken(token)) || 0,
      name: String(me.first_name || ''),
      username: String(me.username || ''),
    };
    this.config.bot = this.bot;
    if (changed) {
      // у нового бота другая история чатов — прежнюю привязку придётся повторить
      this.config.target = null;
      this.state.queue = [];
      this.clearError();
    }
    this._client = null;
    this._clientKey = '';
    this.saveConfig();
    this.saveState();
    this.record('connect', { ok: true, bot: this.bot.username || this.bot.name });
    this.emit();
    return { ok: true, status: this.status() };
  }

  // Обновлять прокси без переподключения бота.
  async setProxy(rawProxy) {
    const value = String(rawProxy == null ? '' : rawProxy).trim();
    if (value) {
      try { parseProxy(value); } catch (e) { throw userError(e); }
    }
    this.config.proxy = value;
    this._client = null;
    this._clientKey = '';
    this.saveConfig();
    this.clearError();
    this.record('proxy', { value: value ? this.proxyStatus().label : 'напрямую' });
    this.emit();
    return { ok: true, status: this.status() };
  }

  async discover() {
    const client = this.requireClient();
    let updates;
    try {
      updates = await client.getUpdates({ limit: 100, timeout: 0 });
    } catch (e) {
      this.noteError(e, { count: false });
      this.saveState();
      this.emit();
      throw userError(e);
    }
    const seen = new Map();
    for (const u of updates) {
      const c = candidateFromUpdate(u);
      if (!c) continue;
      const prev = seen.get(c.id);
      if (!prev || (c.at || 0) > (prev.at || 0)) seen.set(c.id, c);
    }
    const list = [...seen.values()].sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 10);
    if (!list.length) {
      throw new Error('Telegram пока не показал ни одного чата. Откройте бота в Telegram, нажмите «Запустить» (Start) или напишите ему любое сообщение — и нажмите «Найти мой чат» ещё раз.');
    }
    return list;
  }

  async bind({ kind, id, title, username } = {}) {
    this.requireClient();
    const chatId = Number(id);
    if (!Number.isFinite(chatId) || chatId === 0) {
      throw new Error('Не удалось понять, в какой чат присылать. Нажмите «Найти мой чат» заново.');
    }
    const k = kind === 'chat' ? 'chat' : 'user';
    this.config.target = {
      kind: k,
      id: chatId,
      title: String(title || '').slice(0, 120),
      username: String(username || '').slice(0, 64),
    };
    this.config.enabled = true;

    // Базовая линия: всё, что уже есть в списке, считаем известным.
    // Иначе в первый же момент прилетело бы полсотни старых сообщений.
    // Если данных ещё нет (первое сканирование не закончилось), базовую линию
    // поставит первый цикл runCycle — тоже без отправки.
    const snap = this._getSnapshot();
    if (snap && Array.isArray(snap.items)) this.markBaseline(snap);
    else this.state.baselineAt = null;
    this.state.queue = [];
    this.saveConfig();
    this.saveState();

    let helloOk = true;
    let helloError = null;
    try {
      await this.sendHello();
    } catch (e) {
      helloOk = false;
      helloError = this.cleanText(formatError(e));
      this.noteError(e);
      // нет прав или бот заблокирован — не включаем отправку, иначе каждая новая
      // закупка будет молча падать
      if (e instanceof TelegramError && !e.retryable) this.config.enabled = false;
      this.saveConfig();
      this.saveState();
    }
    this.record('bind', { ok: helloOk, target: k + ':' + chatId, title: this.config.target.title, error: helloError });
    this.emit();
    return {
      ok: true,
      hello: helloOk,
      warning: helloError ? 'Чат сохранён, но приветствие не ушло: ' + helloError : null,
      status: this.status(),
    };
  }

  markBaseline(snapshot = this._getSnapshot()) {
    const items = this.visibleForTelegram((snapshot && snapshot.items) || [], snapshot);
    const now = this._now();
    for (const it of items) markSent(this.state.sent, it.num, now);
    this.state.baselineAt = iso(now);
    if (snapshot && snapshot.keyword) this.state.lastKeyword = String(snapshot.keyword);
    const key = searchKeyOf(snapshot, this.state.lastKeyword);
    if (key) this.state.lastSearchKey = key;
  }

  // В режимах, где ИИ скрывает «не наша» (старый hide и полный отбор full),
  // такие закупки не должны попасть в Telegram даже из старой очереди (она
  // могла быть поставлена до перехода на режим или до перепроверки ИИ).
  // Снимок и текущие настройки считаем вместе: так очередь чистится сразу
  // после обновления, не дожидаясь нового сканирования.
  hideDropsActive(snapshot = this._getSnapshot()) {
    if (snapshot && snapshot.ai && snapshot.ai.enabled === true
      && (snapshot.ai.mode === 'hide' || snapshot.ai.mode === 'full')) return true;
    const cfg = aiConfig();
    return !!(cfg.enabled && (cfg.mode === 'hide' || cfg.mode === 'full'));
  }

  hiddenNumsFrom(snapshot) {
    // В снимке hiddenByAi лежит полный список скрытых, включая старые закупки,
    // у которых в очереди ещё может не быть вердикта ИИ.
    return new Set(((snapshot && snapshot.hiddenByAi) || [])
      .map(x => (x && x.num != null ? String(x.num) : ''))
      .filter(Boolean));
  }

  purgeHiddenDrops(snapshot = this._getSnapshot()) {
    if (!this.hideDropsActive(snapshot)) return 0;
    const hiddenNums = this.hiddenNumsFrom(snapshot);
    const queue = Array.isArray(this.state.queue) ? this.state.queue : [];
    const isHidden = q => {
      if (!q) return false;
      if (isAiDrop(q.item)) return true;
      const num = q.num != null ? String(q.num) : (q.item && q.item.num != null ? String(q.item.num) : '');
      return !!num && hiddenNums.has(num);
    };
    const kept = queue.filter(q => !isHidden(q));
    const removed = queue.length - kept.length;
    if (!removed) return 0;
    this.state.queue = kept;
    for (const q of queue) {
      if (isHidden(q)) this.record('queue-drop', { num: q.num, reason: 'ai-hidden' });
    }
    this.saveState();
    return removed;
  }

  // Список в Telegram: скрытые ИИ закупки не показываем, даже если их передали
  // напрямую или снимок ещё старый (до перехода на фильтр). Учитываем и вердикт
  // в item.ai, и hiddenByAi — на случай, если в старой очереди нет метки ИИ.
  visibleForTelegram(items, snapshot = this._getSnapshot()) {
    const list = (Array.isArray(items) ? items : []).filter(it => it && it.num);
    if (!this.hideDropsActive(snapshot)) return list;
    const hiddenNums = this.hiddenNumsFrom(snapshot);
    return list.filter(it => !isAiDrop(it) && !hiddenNums.has(String(it.num)));
  }

  async sendHello() {
    const client = this.requireClient();
    const snap = this._getSnapshot();
    const msg = buildHelloMessage({
      botName: this.botLabel,
      keyword: (snap && snap.keyword) || '',
      search: (snap && snap.search) || null,
      count: (snap && (snap.matched ?? (snap.items || []).length)) || 0,
    });
    await this.deliver(msg, { client });
    this.state.lastSentAt = iso(this._now());
    this.saveState();
  }

  async setEnabled(enabled) {
    if (enabled && !this.config.target) throw new Error('Сначала выберите чат: нажмите «Найти мой чат» и щёлкните по найденному варианту.');
    if (enabled && !this.config.token) throw new Error('Сначала подключите бота по токену.');
    this.config.enabled = !!enabled;
    if (enabled && !this.state.baselineAt) this.markBaseline();
    this.saveConfig();
    this.saveState();
    this.record('enabled', { value: !!enabled });
    this.emit();
    return { ok: true, status: this.status() };
  }

  async unbind() {
    this.config.target = null;
    this.config.enabled = false;
    this.state.queue = [];
    this.saveConfig();
    this.saveState();
    this.record('unbind');
    this.emit();
    return { ok: true, status: this.status() };
  }

  async forget() {
    this.config = { token: '', bot: null, target: null, proxy: '', enabled: false, updatedAt: iso(this._now()) };
    this.bot = null;
    this.state = normalizeState({});
    this._client = null;
    this._clientKey = '';
    this.saveConfig();
    this.saveState();
    this.record('forget');
    this.emit();
    return { ok: true, status: this.status() };
  }

  async test() {
    if (!this.config.target) throw new Error('Сначала выберите чат: нажмите «Найти мой чат».');
    const snapshot = this._getSnapshot();
    const msg = buildTestMessage({
      count: (snapshot && (snapshot.matched ?? (snapshot.items || []).length)) || 0,
      keyword: (snapshot && snapshot.keyword) || '',
      search: (snapshot && snapshot.search) || null,
    });
    try {
      await this.deliver(msg);
      this.state.lastSentAt = iso(this._now());
      this.saveState();
    } catch (e) {
      this.noteError(e);
      this.saveState();
      this.emit();
      throw userError(e);
    }
    this.record('test', { ok: true });
    this.emit();
    return { ok: true, status: this.status() };
  }

  // «Прислать список»: по кнопке на странице отправить в чат закупки, которые есть
  // в главном списке сейчас. Это не уведомление о новых: журнал отправленного
  // не меняется, поэтому будущие закупки всё равно придут как обычно.
  // Отправляем и при выключенных уведомлениях — это ручное действие человека.
  async sendList(items, { keyword = '', search = null } = {}) {
    if (!this.config.token) throw new Error('Сначала подключите бота: вставьте токен и нажмите «Подключить».');
    if (!this.config.target) throw new Error('Сначала выберите чат: нажмите «Найти мой чат» и щёлкните по нужному.');
    const list = this.visibleForTelegram(items);
    const messages = buildListMessages(list, { keyword, search, now: this._now() });
    let sent = 0;
    try {
      for (const msg of messages) {
        await this.deliver(msg);
        sent += 1;
      }
    } catch (e) {
      this.noteError(e);
      this.saveState();
      this.emit();
      throw userError(e);
    }
    this.state.lastSentAt = iso(this._now());
    this.clearError();
    this.saveState();
    this.record('list', { count: list.length, messages: sent });
    this.emit();
    return { ok: true, count: list.length, messages: sent, status: this.status() };
  }

  // ── отправка ───────────────────────────────────────────────────────────────
  // Все отправки идут строго по одной: Telegram не любит частые сообщения
  // в один чат, поэтому пауза резервируется до запроса, а не после него.
  async withSendSlot(fn) {
    const prev = this._sendChain;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    this._sendChain = prev.then(() => gate);
    await prev;
    try {
      return await fn();
    } finally {
      this.lastSendAt = this._now();
      release();
    }
  }

  // Отправка в конкретный чат: нужна командам бота — отвечаем туда, откуда
  // пришло сообщение, а не обязательно в чат уведомлений (хотя обычно это он).
  async sendTo(chatId, msg, { client = null } = {}) {
    const id = Number(chatId);
    if (!Number.isFinite(id) || id === 0) throw new Error('Не понял, в какой чат отвечать.');
    return this.withSendSlot(async () => {
      const wait = Math.max(0, this.lastSendAt + MIN_SEND_GAP_MS - this._now());
      if (wait > 0) await this._sleep(wait);
      const c = client || this.requireClient();
      return c.sendMessage({ chatId: id, text: msg.text, replyMarkup: msg.replyMarkup || null });
    });
  }

  async deliver(msg) {
    const target = this.config.target;
    if (!target || !target.id) throw new Error('Чат для отправки не выбран.');
    return this.sendTo(target.id, msg);
  }

  // Когда Telegram просит подождать (retry_after), спорить бесполезно.
  retryDelay(e, attempt) {
    const after = Number(e && e.retryAfter) || 0;
    const byBackoff = BACKOFF_MS[Math.min(Math.max(attempt - 1, 0), BACKOFF_MS.length - 1)];
    const base = Math.max(after * 1000, byBackoff);
    return Math.min(base, BACKOFF_MS[BACKOFF_MS.length - 1]);
  }

  enqueue(item, e) {
    const existing = this.state.queue.find(q => q.num === item.num);
    if (existing) {
      // повтором займётся flushQueue — здесь только обновляем причину
      existing.lastError = this.cleanText(formatError(e));
      return;
    }
    this.state.queue.push({
      num: item.num,
      item,
      attempts: 0,
      // если Telegram сразу сказал «подожди N секунд» — ждём именно столько
      nextAt: this._now() + this.retryDelay(e, 1),
      lastError: this.cleanText(formatError(e)),
    });
    if (this.state.queue.length > MAX_QUEUE) {
      const dropped = this.state.queue.splice(0, this.state.queue.length - MAX_QUEUE);
      for (const d of dropped) this.record('queue-drop', { num: d.num });
    }
  }

  // Повторы того, что не ушло в прошлые разы (сеть, 429, 5xx).
  async flushQueue() {
    if (!this.state.queue.length) return { sent: 0, left: 0, expired: 0 };
    const now = this._now();
    const keep = [];
    let sent = 0;
    let expired = 0;
    for (const q of this.state.queue) {
      if (this.state.sent[q.num]) continue; // уже отправили в другом месте
      if (!isNotifiable(q.item, now)) {
        expired += 1;
        this.record('expired', { num: q.num });
        continue;
      }
      if (q.nextAt > now) { keep.push(q); continue; }
      try {
        await this.deliver(buildPurchaseMessage(q.item, { now }));
        markSent(this.state.sent, q.num, this._now());
        this.state.lastSentAt = iso(this._now());
        this.state.stats.sent += 1;
        sent += 1;
        this.clearError();
        this.saveState();
        this.record('sent', { num: q.num, retry: true });
      } catch (e) {
        q.attempts += 1;
        q.lastError = this.cleanText(formatError(e));
        if (e && e.retryable && q.attempts < MAX_ATTEMPTS) {
          q.nextAt = this._now() + this.retryDelay(e, q.attempts);
          keep.push(q);
        } else {
          // 401/403 — не повод терять уведомление: оставляем в очереди,
          // оно уйдёт, когда настройки починят
          const configProblem = isConfigProblem(e);
          this.noteError(e);
          this.record('giveup', { num: q.num, attempts: q.attempts, error: q.lastError, configProblem });
          if (!configProblem) markSent(this.state.sent, q.num, this._now());
          else { q.attempts = 0; q.nextAt = this._now() + BACKOFF_MS[BACKOFF_MS.length - 1]; keep.push(q); }
        }
      }
    }
    this.state.queue = keep.slice(-MAX_QUEUE);
    this.saveState();
    return { sent, left: this.state.queue.length, expired };
  }

  // Повторы по таймеру, без привязки к сканированию ЕИС (ЕИС может быть заблокирован часами).
  async flushOnly() {
    if (!this.canSend || this.busy) return { sent: 0 };
    this.busy = true;
    try {
      const purged = this.purgeHiddenDrops();
      if (purged) this._log(`Telegram: убрано из очереди скрытых ИИ — ${purged}`);
      const r = await this.flushQueue();
      return r;
    } catch (e) {
      this.noteError(e);
      this.saveState();
      return { sent: 0, error: formatError(e) };
    } finally {
      this.busy = false;
      this.emit();
    }
  }

  // Один цикл после успешного сканирования ЕИС.
  async runCycle(snapshot) {
    if (!this.config.token || !this.config.target) return { sent: 0, reason: 'не настроено' };
    if (!this.config.enabled) return { sent: 0, reason: 'выключено' };
    if (this.busy) return { sent: 0, reason: 'уже отправляю' };
    this.busy = true;
    let sentNow = 0;
    let failed = 0;
    let configError = null;
    try {
      const keyword = (snapshot && snapshot.keyword) || '';
      const searchKey = searchKeyOf(snapshot, keyword);
      // Новый поиск (первый запуск после обновления на три темы, /key или
      // /topics): не присылаем пачкой все текущие закупки, а принимаем их за
      // базовую линию. Иначе после расширения поиска в чат ушло бы сразу
      // несколько десятков сообщений. О новых закупках сообщим со следующего
      // сканирования.
      if (searchKey && this.state.lastSearchKey !== searchKey) {
        const previous = this.state.lastSearchKey || this.state.lastKeyword || '';
        const had = !!previous || !!this.state.baselineAt;
        this.state.queue = [];
        if (had) {
          this.markBaseline(snapshot);
          this.record('search-change', { from: previous, to: searchKey, baseline: true });
          this.saveState();
          return { sent: 0, failed: 0, queued: 0, baseline: true, reason: 'смена поиска' };
        }
        this.state.lastSearchKey = searchKey;
        if (keyword) this.state.lastKeyword = String(keyword);
      }
      if (!this.state.baselineAt) {
        this.markBaseline(snapshot);
        this.saveState();
      }
      if (keyword && this.state.lastKeyword !== keyword) this.state.lastKeyword = String(keyword);

      const purged = this.purgeHiddenDrops(snapshot);
      if (purged) this._log(`Telegram: убрано из очереди скрытых ИИ — ${purged}`);
      const flushed = await this.flushQueue();
      sentNow = flushed.sent || 0;

      const items = this.visibleForTelegram((snapshot && snapshot.items) || [], snapshot);
      const queued = new Set(this.state.queue.map(q => q.num));
      const fresh = pickNew(items, this.state.sent).filter(it => !queued.has(it.num) && isNotifiable(it, this._now()));

      for (const item of fresh) {
        try {
          await this.deliver(buildPurchaseMessage(item, {
            now: this._now(),
            keyword,
            search: (snapshot && snapshot.search) || null,
          }));
          markSent(this.state.sent, item.num, this._now());
          // если та же закупка ждала в очереди — она уже отправлена, убираем
          this.state.queue = this.state.queue.filter(q => q.num !== item.num);
          this.state.lastSentAt = iso(this._now());
          this.state.stats.sent += 1;
          this.clearError();
          sentNow += 1;
          this.saveState();
          this.record('sent', { num: item.num });
        } catch (e) {
          failed += 1;
          this.noteError(e);
          if (isConfigProblem(e)) {
            // не помечаем отправленной: уйдёт после исправления настроек
            configError = formatError(e);
            this.record('send-blocked', { num: item.num, error: configError });
            this.saveState();
            break;
          }
          if (e && e.retryable) {
            this.enqueue(item, e);
          } else {
            // такое сообщение не уйдёт никогда
            markSent(this.state.sent, item.num, this._now());
            this.record('send-failed', { num: item.num, error: this.cleanText(formatError(e)) });
          }
          this.saveState();
        }
      }
    } catch (e) {
      failed += 1;
      this.noteError(e);
      this.record('cycle-failed', { error: this.cleanText(formatError(e)) });
    } finally {
      this.busy = false;
      this.saveState();
      this.emit();
    }
    if (sentNow || failed) {
      this._log(`Telegram: новых закупок отправлено ${sentNow}` + (failed ? `, ошибок ${failed}` : '') + (configError ? ` (${configError})` : ''));
    }
    return { sent: sentNow, failed, queued: this.state.queue.length, error: configError };
  }
}
