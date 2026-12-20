// Команды бота в Telegram: /start, /list, /today, /week, /region, /status, /refresh, /key,
// /topics, /on, /off, /pc, /wake, /shutdown, /help.
//
// Зачем опрос: у приложения нет своего сервера в интернете, поэтому оно само
// спрашивает Telegram «кто мне написал?» методом getUpdates. Это long polling:
// соединение висит до 25 секунд и возвращается сразу, как только пришло
// сообщение, — ответ приходит без заметной задержки и без лишних запросов.
//
// Правила (по важности):
//  • отвечаем только в привязанный чат: бот личный, список закупок — не для всех;
//  • при первом включении не переигрываем старое «непрочитанное» (Telegram держит
//    его сутки): ставим закладку и молчим, иначе бот отвечал бы вчерашним днём;
//  • полученные события подтверждаем (offset) — иначе Telegram отдаёт их заново;
//  • при ошибке (нет сети, 429, включён webhook) — пауза с ростом, а не поток
//    запросов; одна и та же ошибка не пишется в журнал каждые полминуты;
//  • состояние (закладка, счётчики, виденные чаты) — в data/commands-state.json.
//
// Команды, которые меняют приложение (/refresh, /key, /on, /off), не лезут в его
// внутренности напрямую: сервер передаёт сюда три функции — refresh, setKeyword,
// setEnabled, — а команды только показывают результат. Поэтому команды остаются
// проверяемыми без сети и без запущенного сервера.
import { botIdFromToken } from './telegram.mjs';
import { candidateFromUpdate, candidateFromChat, formatError } from './alerts.mjs';
import { REGION_IDS, regionTitle } from './region.mjs';
import { PC_CALLBACK, buildPresenceMessage, WAKE_RETRY_AFTER_MS } from './presence.mjs';
import {
  buildAskPrompt,
  buildDeadlineMessages,
  buildErrorReply,
  buildHelpMessage,
  buildKeyHelpMessage,
  buildKeywordChangedMessage,
  buildListMessages,
  buildNoDataMessage,
  buildNotificationsMessage,
  buildRefreshAcceptedMessage,
  buildRefreshBusyMessage,
  buildRefreshErrorMessage,
  buildRegionMenuMessage,
  buildStatusMessage,
  buildTopicsChangedMessage,
  buildUnboundMessage,
  buildUnknownCommandMessage,
  buildWakeErrorMessage,
  isAskPromptMessage,
  parseAskCallbackData,
  buildWakeSentMessage,
  buildWakeAlreadyOnlineMessage,
  buildWakeAlreadyWakingMessage,
  buildOwnerOnlyPowerMessage,
  buildShutdownErrorMessage,
  buildShutdownSentMessage,
  regionFilterFromText,
} from './notify.mjs';

// Разбор кнопки «Задать вопрос по закупке» — тот же, что использует релей.
export { parseAskCallbackData };

export const COMMANDS_FILE = 'commands-state.json';
export const POLL_TIMEOUT_S = 25;
// Такой же предел, как у поискового поля на странице.
export const MAX_KEYWORD = 200;
const KEYWORD_MIN = 2;
// Telegram запоминает allowed_updates между запросами, поэтому список должен быть
// полным: сообщения и нажатия кнопок для команд, а «добавили в группу» — чтобы
// «Найти мой чат» видел новые чаты (опрос их запоминает, даже если молча их
// пропускает). Без callback_query нажатия на кнопки областей не доходят.
export const ALLOWED_UPDATES = ['message', 'callback_query', 'my_chat_member', 'channel_post'];
// Меню команд в Telegram (кнопка слева от поля ввода) — чтобы не набирать руками.
// Порядок логичный: старт и списки → поиск → управление → справка.
export const BOT_MENU = [
  { command: 'start', description: 'начать: привязать чат и открыть справку' },
  { command: 'list', description: 'закупки, которые есть в списке сейчас' },
  { command: 'today', description: 'что закрывается сегодня и завтра' },
  { command: 'week', description: 'что закрывается в ближайшие 7 дней' },
  { command: 'region', description: 'выбрать область: Кострома, Ярославль или Иваново' },
  { command: 'status', description: 'состояние: расписание, сканирование, уведомления' },
  { command: 'refresh', description: 'сканировать ЕИС сейчас' },
  { command: 'key', description: 'искать только по своему запросу: /key ремонт дорог' },
  { command: 'topics', description: 'вернуться к трём темам: дороги, благоустройство, зимнее содержание' },
  { command: 'on', description: 'включить уведомления о новых закупках' },
  { command: 'off', description: 'выключить уведомления о новых закупках' },
  { command: 'pc', description: 'компьютер: состояние и кнопки включения и выключения' },
  { command: 'wake', description: 'разбудить домашний компьютер' },
  { command: 'shutdown', description: 'выключить домашний компьютер' },
  { command: 'help', description: 'подсказка по командам' },
];
// Меню команд для групп (кнопка «/» слева внизу чата). В личке владельца внизу
// — мини-приложение «Компьютер» (lib/pc-app.mjs), а в группе Telegram такое
// меню не показывает (setChatMenuButton — только личные чаты). Команды для
// групп берутся из scope all_group_chats / chat; если там задан свой набор, он
// перекрывает default. Поэтому для групп ставим полный BOT_MENU закупок — в нём
// есть и «Компьютер» (/pc), а не один только пункт pc.
export function groupMenuCommands() {
  return BOT_MENU;
}

export async function installGroupMenu(client, { chatId, log = () => {} } = {}) {
  const id = Number(chatId);
  if (!client || typeof client.call !== 'function' || !Number.isSafeInteger(id) || id === 0) {
    return { ok: false, installed: 0, failed: 0 };
  }
  const commands = groupMenuCommands();
  const scopes = [{ type: 'all_group_chats' }, { type: 'chat', chat_id: id }];
  let installed = 0;
  let failed = 0;
  for (const scope of scopes) {
    try {
      await client.call('setMyCommands', { commands, scope });
      installed++;
    } catch (e) {
      failed++;
      log('Меню группы: команды не установлены (' + String((e && e.message) || e).slice(0, 140) + ')');
    }
  }
  if (installed) log('Меню группы: команды закупок установлены (' + installed + '/' + scopes.length + ', команд: ' + commands.length + ').');
  return { ok: failed === 0, installed, failed };
}
// Сколько ждать, если бот подключён, но чат ещё не выбран: команды некуда отвечать.
const IDLE_MS = 3000;
const BACKOFF_MIN_MS = 20_000;
const BACKOFF_MAX_MS = 15 * 60_000;
const KEEP_CANDIDATES = 50;
// Сколько хранить «виденные чаты»: этого хватает, чтобы «Найти мой чат» работало
// и после перезапуска сервера.
const CANDIDATE_TTL_MS = 7 * 86_400_000;

// Счётчики по командам. Новые ключи появляются здесь, чтобы состояние, сохранённое
// старой версией, читалось без «undefined» и не теряло старые цифры.
const STAT_KEYS = ['list', 'today', 'week', 'region', 'status', 'refresh', 'key', 'topics', 'on', 'off', 'pc', 'wake', 'shutdown', 'question', 'help', 'unknown', 'foreign'];

function emptyStats() {
  const out = {};
  for (const k of STAT_KEYS) out[k] = 0;
  return out;
}

const iso = ts => new Date(ts).toISOString();

// Поисковый запрос приходит из чата как обычный текст: чистим управляющие
// символы, лишние пробелы и ограничиваем длину — так же, как на странице.
export function cleanKeyword(raw) {
  return String(raw || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_KEYWORD);
}

// Одни и те же команды можно набрать по-русски: в спешке с телефона удобнее.
const ALIASES = new Map([
  ['list', 'list'], ['список', 'list'], ['закупки', 'list'],
  ['today', 'today'], ['сегодня', 'today'], ['сроки', 'today'], ['дедлайны', 'today'],
  ['week', 'week'], ['неделя', 'week'], ['неделю', 'week'],
  ['region', 'region'], ['регион', 'region'], ['область', 'region'], ['области', 'region'],
  ['по областям', 'region'], ['выбрать область', 'region'], ['выбор области', 'region'],
  ['status', 'status'], ['статус', 'status'], ['состояние', 'status'],
  ['refresh', 'refresh'], ['обновить', 'refresh'], ['обнови', 'refresh'], ['обновление', 'refresh'],
  ['key', 'key'], ['запрос', 'key'], ['ключ', 'key'],
  ['topics', 'topics'], ['темы', 'topics'], ['тема', 'topics'], ['все темы', 'topics'],
  ['on', 'on'], ['включить', 'on'], ['включи', 'on'], ['вкл', 'on'],
  ['off', 'off'], ['выключить', 'off'], ['выключи', 'off'], ['выкл', 'off'],
  // Пробуждение ПК: короткая команда и привычные фразы целиком. Одно слово
  // «включи» по-прежнему управляет уведомлениями, поэтому фразы только точные.
  ['wake', 'wake'], ['разбуди', 'wake'], ['проснись', 'wake'],
  ['разбуди компьютер', 'wake'], ['разбуди комп', 'wake'], ['разбуди пк', 'wake'],
  ['подними компьютер', 'wake'], ['подними комп', 'wake'], ['подними пк', 'wake'],
  ['включи компьютер', 'wake'], ['включи комп', 'wake'], ['включи пк', 'wake'],
  // Карточка «Компьютер»: /pc или точные фразы, чтобы не ловить слово «компьютер»
  // из обычной переписки в группе закупок.
  ['pc', 'pc'], ['компьютер', 'pc'], ['мой компьютер', 'pc'],
  ['состояние компьютера', 'pc'], ['статус компьютера', 'pc'],
  // Выключение ПК: короткая команда и только точные фразы с «компьютер/комп/пк».
  // Однословное «выключи» по-прежнему управляет уведомлениями (/off).
  ['shutdown', 'shutdown'], ['offpc', 'shutdown'], ['poweroff', 'shutdown'],
  ['выключи компьютер', 'shutdown'], ['выключи комп', 'shutdown'], ['выключи пк', 'shutdown'],
  ['выключить компьютер', 'shutdown'], ['выключить комп', 'shutdown'], ['выключить пк', 'shutdown'],
  ['отключи компьютер', 'shutdown'], ['отключи комп', 'shutdown'], ['отключи пк', 'shutdown'],
  ['help', 'help'], ['start', 'help'], ['помощь', 'help'], ['команды', 'help'],
  ['чтоумеешь', 'help'], ['что умеешь', 'help'], ['что ты умеешь', 'help'], ['справка', 'help'],
]);

function normalizeText(text) {
  return String(text == null ? '' : text).trim().toLowerCase().replace(/\s+/g, ' ');
}

// Разбор сообщения в команду. null — это не команда (обычная переписка): молчим.
// { name: 'unknown' } — похоже на команду, но такой нет: подсказываем, что есть.
// args — всё, что написано после команды: /key ремонт дорог → «ремонт дорог».
export function parseCommand(text, { botUsername = '' } = {}) {
  const raw = normalizeText(text);
  if (!raw) return null;
  if (raw.startsWith('/')) {
    const m = raw.match(/^\/([a-zа-яё0-9_]+)(?:@([a-z0-9_]+))?(?:\s+([\s\S]*))?$/);
    if (!m) return null;
    const mention = m[2] || '';
    // «/list@ДругойБот» в общем чате — команда не нам.
    if (mention && botUsername && mention !== String(botUsername).toLowerCase()) return null;
    return { name: ALIASES.get(m[1]) || 'unknown', command: m[1], mention, args: (m[3] || '').trim() };
  }
  const word = raw.replace(/[.!?…,;:]+$/g, '').trim();
  const direct = ALIASES.get(word);
  if (direct) return { name: direct, command: word, mention: '', args: '' };
  // «запрос ремонт дорог» без слэша — тоже команда, остаток уходит в аргументы.
  const space = raw.indexOf(' ');
  if (space > 0) {
    const head = raw.slice(0, space).replace(/[.!?…,;:]+$/g, '').trim();
    const name = ALIASES.get(head);
    if (name) return { name, command: head, mention: '', args: raw.slice(space + 1).trim() };
  }
  return null;
}

function normalizeStats(raw) {
  const stats = raw && typeof raw === 'object' ? raw : {};
  const out = emptyStats();
  for (const k of STAT_KEYS) out[k] = Number(stats[k]) || 0;
  return out;
}

function normalizeState(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const chats = Array.isArray(s.chats)
    ? s.chats
      .filter(c => c && Number(c.id))
      .map(c => ({
        kind: c.kind === 'chat' ? 'chat' : 'user',
        id: Number(c.id),
        title: String(c.title || '').slice(0, 120),
        username: String(c.username || ''),
        type: String(c.type || (c.kind === 'chat' ? 'group' : 'private')),
        at: Number(c.at) || 0,
      }))
      .slice(0, 10)
    : [];
  return {
    botId: String(s.botId || ''),
    offset: Number(s.offset) > 0 ? Number(s.offset) : null,
    initialized: s.initialized === true,
    chats,
    lastUpdateAt: typeof s.lastUpdateAt === 'string' ? s.lastUpdateAt : null,
    lastCommandAt: typeof s.lastCommandAt === 'string' ? s.lastCommandAt : null,
    stats: normalizeStats(s.stats),
  };
}

// Разбор callback-кнопок выбора области/режима: один и тот же для облачного
// бота и для маршрутизации в объединённом режиме с DSH.
export function parseRegionCallbackData(data) {
  const m = String(data || '').match(/^(?:reg|nav):(list|today|week):([a-z]+)$/);
  if (!m) return null;
  if (m[2] === 'all') return { mode: m[1], region: '' };
  if (!REGION_IDS.includes(m[2])) return null;
  return { mode: m[1], region: m[2] };
}

// Закупка по номеру из нажатой кнопки: ищем во всех списках снимка — среди
// видимых, скрытых ИИ, на проверке и уже снятых. Нужна только для того, чтобы
// в приглашении были объект и заказчик; без неё вопрос всё равно принимается.
// Разбор кнопок карточки «Компьютер» и кнопки «🖥 Компьютер» под списком закупок:
//   pc:show — открыть свежую карточку состояния в этом чате;
//   pc:wake — включить (разбудить) домашний ПК через роутер;
//   pc:off  — выключить домашний ПК одноразовой командой локальному агенту.
// Нажатие управления принимается только от владельца бота (проверяет BotCommands).
export function parsePcCallbackData(data) {
  const m = /^pc:(show|wake|off)$/.exec(String(data || ''));
  if (!m) return null;
  return m[1] === 'off' ? 'shutdown' : m[1];
}

export function findItemByNum(snap, num) {
  const want = String(num == null ? '' : num).trim();
  if (!snap || typeof snap !== 'object' || !want) return null;
  for (const key of ['items', 'hiddenByAi', 'reviewItems', 'offItems']) {
    const list = snap[key];
    if (!Array.isArray(list)) continue;
    const hit = list.find(it => it && String(it.num) === want);
    if (hit) return hit;
  }
  return null;
}

export class BotCommands {
  constructor({
    alerts,
    getSnapshot = () => null,
    runtime = () => ({}),
    refresh = null,
    setKeyword = null,
    setTopics = null,
    setEnabled = null,
    wake = null,
    // Просит домашний ПК выключиться (см. _doShutdown). null — не настроено.
    shutdown = null,
    // Свежее состояние ПК для карточки «Компьютер» и кнопки под списками:
    // { status, online, configured, ... } (см. lib/pc-control.mjs). null — не настроено.
    getPcStatus = null,
    // Кто владелец бота (Telegram user id). Нужно кнопке «Задать вопрос»:
    // вопрос обрабатывает DSH, который слушает только разрешённых людей.
    getOwnerIds = null,
    // Проверка «это /wake владельца в его личке?». Нужна, когда бот привязан к
    // группе: остальные личные команды обрабатывает DSH, но /wake должен
    // сработать и тогда, когда домашний ПК спит. Функцию даёт Telegram-релей.
    isPrivateWakeOwner = null,
    load = () => null,
    save = () => {},
    log = () => {},
    now = () => Date.now(),
    sleep = ms => new Promise(r => setTimeout(r, ms)),
    pollTimeoutS = POLL_TIMEOUT_S,
    clientFactory = null,
    // Объединённый режим с DSH: каждое свежее событие отдаём в релей, а он
    // говорит, нужно ли облачному боту обрабатывать это событие самому.
    onUpdates = null,
    shouldHandleUpdate = null,
  } = {}) {
    if (!alerts) throw new Error('BotCommands: нужен экземпляр Alerts');
    this.alerts = alerts;
    this._getSnapshot = getSnapshot;
    this._runtimeFn = runtime;
    this._refresh = refresh;
    this._setKeyword = setKeyword;
    this._setTopics = setTopics;
    this._setEnabled = setEnabled;
    this._wake = wake; // асинхронная функция без аргументов: отправляет магический пакет
    this._shutdown = shutdown; // асинхронная функция без аргументов: ставит команду выключения
    this._getPcStatus = typeof getPcStatus === 'function' ? getPcStatus : null;
    this._getOwnerIds = typeof getOwnerIds === 'function' ? getOwnerIds : null;
    this._isPrivateWakeOwner = typeof isPrivateWakeOwner === 'function' ? isPrivateWakeOwner : null;
    this._load = load;
    this._save = save;
    this._log = log;
    this._now = now;
    this._sleep = sleep;
    this._pollTimeout = Math.max(0, Number(pollTimeoutS) || 0);
    this._clientFactory = clientFactory;
    this._onUpdates = typeof onUpdates === 'function' ? onUpdates : null;
    this._shouldHandleUpdate = typeof shouldHandleUpdate === 'function' ? shouldHandleUpdate : null;
    this.state = normalizeState(this._load(COMMANDS_FILE));
    this._running = false;
    this._loop = null;
    this._candidates = [];
    this._failures = 0;
    this._lastProblem = '';
    this._menuFor = '';
  }

  get running() {
    return this._running;
  }

  // Опрос идёт, как только есть токен. Чат может быть ещё не выбран: на
  // бесплатном хостинге страницы нет, и первую привязку делает команда /start
  // (см. _bindFirstChat). Без токена опрашивать некого.
  get canRun() {
    const cfg = this.alerts && this.alerts.config;
    return !!(cfg && cfg.token);
  }

  start() {
    if (this._running) return this;
    this._running = true;
    this._loop = this._run().catch(e => {
      this._log('Telegram-команды: опрос остановлен — ' + formatError(e));
    });
    return this;
  }

  stop() {
    this._running = false;
    return this;
  }

  status() {
    return {
      running: this._running,
      initialized: this.state.initialized,
      offset: this.state.offset,
      chatsKnown: this.state.chats.length,
      lastUpdateAt: this.state.lastUpdateAt,
      lastCommandAt: this.state.lastCommandAt,
      stats: { ...this.state.stats },
    };
  }

  // Чаты, которые бот видел в последние дни. Нужны кнопке «Найти мой чат»:
  // getUpdates с offset подтверждает события, и второй раз Telegram их не отдаст.
  candidates() {
    const ttl = this._now() - CANDIDATE_TTL_MS;
    const fresh = c => !c.at || c.at * 1000 >= ttl;
    const seen = new Map();
    for (const c of [...this._candidates, ...this.state.chats]) {
      if (!c || !c.id || !fresh(c)) continue;
      const prev = seen.get(c.id);
      if (!prev || (c.at || 0) >= (prev.at || 0)) seen.set(c.id, c);
    }
    return [...seen.values()].sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 10);
  }

  save() {
    try {
      this._save(COMMANDS_FILE, this.state);
    } catch (e) {
      this._log('Telegram-команды: не удалось сохранить состояние — ' + formatError(e));
    }
  }

  _client() {
    if (this._clientFactory) return this._clientFactory();
    return this.alerts.client; // null, если токена нет; бросает, если прокси задан неверно
  }

  // Состояние сервера: идёт ли сканирование, когда следующее, последняя ошибка.
  // Сервер отдаёт это функцией, поэтому команды не знают, как он устроен внутри.
  _runtime() {
    try {
      return this._runtimeFn() || {};
    } catch {
      return {};
    }
  }

  _alertsStatus() {
    try {
      return this.alerts && typeof this.alerts.status === 'function' ? this.alerts.status() : null;
    } catch {
      return null;
    }
  }

  _keyword() {
    const rt = this._runtime();
    const snap = this._getSnapshot();
    return String((rt && rt.keyword)
      || (snap && snap.keyword)
      || (this.alerts && this.alerts.state && this.alerts.state.lastKeyword)
      || '');
  }

  // Текущий режим поиска: темы или свой запрос (для текстов команд).
  _search() {
    const rt = this._runtime();
    const snap = this._getSnapshot();
    return (rt && rt.search) || (snap && snap.search) || null;
  }

  _targetTitle() {
    const cfg = this.alerts && this.alerts.config;
    return String((cfg && cfg.target && cfg.target.title) || '');
  }

  _count(name) {
    this.state.stats[name] = (this.state.stats[name] || 0) + 1;
  }

  // Один цикл: забрать новые события и ответить на команды.
  // Вынесено отдельно от start(), чтобы это можно было проверять без таймеров.
  async pollOnce({ timeout = this._pollTimeout } = {}) {
    if (!this.canRun) return { skipped: true, updates: 0, handled: 0 };
    this._syncBot();
    const client = this._client();
    if (!client) return { skipped: true, updates: 0, handled: 0 };
    await this._ensureMenu(client);

    if (!this.state.initialized) {
      const backlog = await client.getUpdates({ limit: 100, timeout: 0, allowedUpdates: ALLOWED_UPDATES });
      this._remember(backlog);
      const last = backlog.reduce((m, u) => Math.max(m, Number(u.update_id) || 0), 0);
      if (last) this.state.offset = last + 1;
      this.state.initialized = true;
      this.save();
      return { skipped: false, backlog: true, updates: backlog.length, handled: 0 };
    }

    const updates = await client.getUpdates({
      limit: 100,
      timeout,
      offset: this.state.offset != null ? this.state.offset : 0,
      // транспортный таймаут должен быть больше, чем держит Telegram
      timeoutMs: (Math.max(0, timeout) + 15) * 1000,
      allowedUpdates: ALLOWED_UPDATES,
    });
    if (!updates.length) return { skipped: false, updates: 0, handled: 0 };

    // Сначала отдаём пачку в объединённый релей: даже если облачная команда
    // сейчас упадёт, личный помощник получит свои события. Ошибка хука не
    // должна ломать опрос закупочного бота.
    if (this._onUpdates) {
      try { await this._onUpdates(updates); } catch (e) {
        this._log('Telegram-команды: не удалось передать события в релей — ' + formatError(e));
      }
    }
    this._remember(updates);
    let handled = 0;
    let next = this.state.offset || 0;
    for (const u of updates) {
      const id = Number(u.update_id) || 0;
      if (id >= next) next = id + 1;
      // Незнакомые /команды и кнопки DSH обрабатывает шлюз, не облачный бот.
      if (this._shouldHandleUpdate) {
        let take = true;
        try { take = this._shouldHandleUpdate(u) !== false; } catch (e) {
          this._log('Telegram-команды: ошибка маршрутизации события — ' + formatError(e));
        }
        if (!take) continue;
      }
      try {
        if (await this._handleUpdate(u)) handled += 1;
      } catch (e) {
        // одна неудачная отправка не должна съесть остальные команды
        this._log('Telegram-команды: не удалось ответить — ' + formatError(e));
      }
    }
    this.state.offset = next;
    this.state.lastUpdateAt = iso(this._now());
    this.save();
    return { skipped: false, updates: updates.length, handled };
  }

  // Меню команд ставим один раз на бота: это удобство, а не необходимость,
  // поэтому ошибка (например, старый Bot API) опрос не останавливает.
  async _ensureMenu(client) {
    const token = (this.alerts.config && this.alerts.config.token) || '';
    const botId = botIdFromToken(token);
    if (!botId || this._menuFor === botId) return;
    this._menuFor = botId;
    if (typeof client.setMyCommands !== 'function') return;
    try {
      await client.setMyCommands(BOT_MENU);
    } catch (e) {
      this._log('Telegram-команды: меню команд не установилось — ' + formatError(e));
    }
  }

  // ── обработка одного события ────────────────────────────────────────────────
  async _handleUpdate(update) {
    // Нажатие кнопки области приходит отдельным событием callback_query, без
    // message на верхнем уровне. Проверяем его до обычных сообщений.
    if (update && update.callback_query) return await this._handleCallback(update.callback_query);
    const msg = update && (update.message || update.channel_post);
    if (!msg || !msg.chat) return false;
    // Ответ на приглашение «Вопрос по закупке» — не команда, даже если текст
    // начинается со слова вроде «сегодня» или «список»: это вопрос для DSH,
    // он разберёт закупку и ответит в тот же чат.
    if (isAskPromptMessage(msg.reply_to_message)) return false;
    const chatId = Number(msg.chat.id) || 0;
    const target = this.alerts.config && this.alerts.config.target;
    // Бот личный: посторонним не отвечаем вообще — иначе список закупок
    // уйдёт тому, кто случайно нашёл бота.
    if (!target) return await this._bindFirstChat(msg, chatId);
    const parsed = parseCommand(msg.text != null ? msg.text : msg.caption, { botUsername: this._botUsername() });
    if (chatId !== Number(target.id)) {
      // Бот привязан к группе закупок, а владелец пишет /wake в личку. Это
      // единственная команда, которую в личке обрабатывает облако, а не DSH:
      // иначе разбудить спящий ПК было бы некому. isPrivateWakeOwner проверяет
      // владельца по явному списку и только личный чат; посторонним отказ.
      // В личке владельца облако обрабатывает только управление компьютером: /pc
      // (карточка), /wake (когда ПК спит) и /shutdown (выключить). Остальное — DSH.
      let ownerControl = false;
      if (parsed && (parsed.name === 'wake' || parsed.name === 'shutdown' || parsed.name === 'pc') && this._isPrivateWakeOwner) {
        try { ownerControl = this._isPrivateWakeOwner(msg) === true; } catch { ownerControl = false; }
      }
      if (ownerControl) {
        const handledControl = await this._dispatch(chatId, parsed, msg);
        if (handledControl) {
          this._count(parsed.name);
          this._afterCommand(chatId, parsed.name);
        }
        return handledControl;
      }
      this.state.stats.foreign += 1;
      return false;
    }
    if (!parsed) return false; // обычная переписка — молчим

    const handled = await this._dispatch(chatId, parsed, msg);
    if (handled) {
      this._count(parsed.name);
      this._afterCommand(chatId, parsed.name);
    }
    return handled;
  }

  // ── нажатие кнопки области / режима ─────────────────────────────────────────
  // callback_data:
  //   reg:<list|today|week>:<all|kostroma|yaroslavl|ivanovo> — выбрать область;
  //   nav:<list|today|week>:<all|kostroma|yaroslavl|ivanovo> — переключить режим
  //   (сейчас / сегодня и завтра / 7 дней), сохранив выбранную область.
  // Кнопки есть только под нашими сообщениями, но чат всё равно сверяем с
  // привязанным: список закупок не должен уйти в чужой чат.
  _parseRegionCallback(data) {
    return parseRegionCallbackData(data);
  }

  async _answerCallback(cb, text) {
    if (!cb || cb.id == null) return;
    try {
      const client = this._client();
      if (client && typeof client.answerCallbackQuery === 'function') {
        await client.answerCallbackQuery({ callbackQueryId: cb.id, text });
      }
    } catch (e) {
      // Нажатие уже обработано; неотвеченный callback только оставит часики.
      this._log('Telegram-команды: не удалось ответить на нажатие кнопки — ' + formatError(e));
    }
  }

  async _handleCallback(cb) {
    const chatId = Number(cb && cb.message && cb.message.chat && cb.message.chat.id) || 0;
    if (!chatId) return false;
    const target = this.alerts.config && this.alerts.config.target;
    if (!target) {
      this.state.stats.foreign += 1;
      await this._answerCallback(cb, 'Сначала отправьте /start');
      return false;
    }
    // Кнопки карточки «Компьютер» обрабатываем до общей проверки чата: карточка
    // закреплена и в чате закупок, и в личке владельца.
    const pcAction = parsePcCallbackData(cb && cb.data);
    if (pcAction) return await this._handlePcCallback(cb, pcAction, chatId);
    if (chatId !== Number(target.id)) {
      this.state.stats.foreign += 1;
      await this._answerCallback(cb, 'Это личный бот');
      return false;
    }
    const ask = parseAskCallbackData(cb && cb.data);
    if (ask) return await this._handleAskCallback(cb, ask);
    const parsed = this._parseRegionCallback(cb && cb.data);
    if (!parsed) {
      await this._answerCallback(cb, 'Кнопка устарела — откройте список заново');
      return false;
    }
    const label = parsed.region ? regionTitle(parsed.region) : 'Все области';
    const modeLabel = parsed.mode === 'today' ? 'сегодня и завтра' : parsed.mode === 'week' ? '7 дней' : 'сейчас';
    await this._answerCallback(cb, 'Показываю: ' + label + ' · ' + modeLabel);
    await this._sendView(chatId, parsed.mode, parsed.region);
    this._count('region');
    this._afterCommand(chatId, 'region');
    return true;
  }

  // ── карточка «Компьютер»: состояние ПК и кнопки питания ─────────────────────
  // Функцию состояния даёт server.mjs (pcControl.status). Без неё (тесты без
  // getPcStatus) показываем «состояние неизвестно» и не обещаем кнопок.
  _pcStatus() {
    let pc = null;
    try { pc = this._getPcStatus ? this._getPcStatus() : null; } catch { pc = null; }
    if (!pc || typeof pc !== 'object') return null;
    const known = ['online', 'offline', 'waking', 'shutting_down', 'unknown'];
    const wakeMs = Date.parse(typeof pc.lastWakeAt === 'string' ? pc.lastWakeAt : '');
    return {
      status: known.includes(pc.status) ? pc.status : 'unknown',
      configured: pc.configured !== false,
      online: pc.online === true,
      lastWakeAt: Number.isFinite(wakeMs) ? wakeMs : 0,
    };
  }

  _pcCard() {
    const pc = this._pcStatus() || { status: 'unknown', configured: false, online: false };
    return buildPresenceMessage(pc.status, this._now(), { configured: pc.configured });
  }

  async _sendPcCard(chatId) {
    await this._send(chatId, this._pcCard());
  }

  // Нажатия кнопок карточки (а также кнопки «🖥 Компьютер» под списком закупок).
  // Показ карточки разрешён в привязанном чате и в личке владельца. Управление
  // (pc:wake, pc:off) — только владельцу по списку DSH_TG_RELAY_ALLOWED_USER_IDS;
  // в группе закупок посторонний получит лишь всплывающую подсказку-отказ.
  async _handlePcCallback(cb, action, chatId) {
    const targetId = Number(this.alerts.config && this.alerts.config.target && this.alerts.config.target.id) || 0;
    const userId = Number(cb && cb.from && cb.from.id) || 0;
    const chat = (cb && cb.message && cb.message.chat) || {};
    const owner = this._isOwnerUserId(userId);
    const inTarget = chatId === targetId;
    const inOwnerPrivate = owner && chat.type === 'private' && chatId === userId;
    if (!inTarget && !inOwnerPrivate) {
      this.state.stats.foreign += 1;
      await this._answerCallback(cb, 'Это личный бот');
      return false;
    }
    if (action === 'show') {
      await this._answerCallback(cb, 'Показываю состояние компьютера');
      await this._sendPcCard(chatId);
      this._count('pc');
      this._afterCommand(chatId, 'pc');
      return true;
    }
    if (!owner) {
      await this._answerCallback(cb, 'Управлять компьютером может только владелец бота');
      return true;
    }
    if (action === 'wake') {
      if (typeof this._wake !== 'function') {
        await this._answerCallback(cb, 'Пробуждение пока не настроено');
        return true;
      }
      const pc = this._pcStatus();
      if (pc && pc.online) {
        await this._answerCallback(cb, 'Компьютер уже включён и на связи');
        return true;
      }
      if (pc && pc.status === 'waking' && pc.lastWakeAt
        && this._now() - pc.lastWakeAt < WAKE_RETRY_AFTER_MS) {
        await this._answerCallback(cb, 'Компьютер уже пробуждается — обычно это 1–2 минуты');
        return true;
      }
      // Сначала всплывающая подсказка, чтобы часики на кнопке не висели, пока
      // роутер отвечает. При ошибке причину пришлём отдельным сообщением в чат.
      const again = !!(pc && pc.status === 'waking');
      await this._answerCallback(cb, again
        ? 'Бужу компьютер ещё раз… Обычно загрузка занимает 1–2 минуты'
        : 'Бужу компьютер… Обычно загрузка занимает 1–2 минуты');
      let result = null;
      try { result = await this._wake(); }
      catch (e) {
        this._log('Пробуждение ПК кнопкой: неожиданная ошибка — ' + formatError(e));
        result = { ok: false, code: 'unavailable' };
      }
      if (!result || !result.ok) await this._send(chatId, buildWakeErrorMessage(result && result.code));
      this._count('wake');
      this._afterCommand(chatId, 'wake');
      return true;
    }
    // action === 'shutdown' (callback_data pc:off)
    if (typeof this._shutdown !== 'function') {
      await this._answerCallback(cb, 'Выключение пока не подключено');
      return true;
    }
    let result = null;
    try { result = await this._shutdown(); }
    catch (e) {
      this._log('Выключение ПК кнопкой: неожиданная ошибка — ' + formatError(e));
      result = { ok: false, code: 'unavailable' };
    }
    if (result && result.ok) await this._answerCallback(cb, 'Выключаю компьютер… Команда передана на ПК');
    else {
      await this._answerCallback(cb, 'Не удалось выключить компьютер');
      await this._send(chatId, buildShutdownErrorMessage(result && result.code));
    }
    this._count('shutdown');
    this._afterCommand(chatId, 'shutdown');
    return true;
  }

  // ── кнопка «Задать вопрос по закупке» ────────────────────────────────────────
  // Нажатие приходит из чата уведомлений (обычно группа). Отвечаем на callback
  // и присылаем в тот же чат приглашение написать вопрос ответом на сообщение.
  // Сам вопрос облако не обрабатывает: обычный текст из группы передаётся DSH,
  // он разбирает закупку и отвечает туда же, в чат.
  async _handleAskCallback(cb, ask) {
    const chatId = Number(cb && cb.message && cb.message.chat && cb.message.chat.id) || 0;
    const userId = Number(cb && cb.from && cb.from.id) || 0;
    // Спрашивать может только владелец бота: вопрос обрабатывает личный
    // помощник DSH, а он слушает лишь разрешённых пользователей.
    let owners = [];
    try { owners = typeof this._getOwnerIds === 'function' ? this._getOwnerIds() : []; } catch { owners = []; }
    const allowed = Array.isArray(owners) ? owners.map(Number).filter(n => Number.isSafeInteger(n) && n > 0) : [];
    if (allowed.length && !allowed.includes(userId)) {
      await this._answerCallback(cb, 'Задать вопрос по закупке может только владелец бота');
      return true;
    }
    const item = findItemByNum(this._getSnapshot(), ask.num);
    await this._answerCallback(cb, 'Напишите вопрос ответом на сообщение ниже');
    try {
      await this._send(chatId, buildAskPrompt({ item, num: ask.num, user: (cb && cb.from) || null }));
    } catch (e) {
      this._log('Вопрос по закупке: не удалось отправить приглашение — ' + formatError(e));
      return true;
    }
    this._count('question');
    this.state.lastCommandAt = iso(this._now());
    this.save();
    try { this.alerts.record('ask', { num: ask.num, chat: String(chatId) }); } catch { /* журнал не критичен */ }
    this._log('Вопрос по закупке ' + ask.num + ': приглашение отправлено в чат ' + chatId);
    return true;
  }

  // Чат ещё не привязан. Так бывает на бесплатном хостинге, где папка data
  // приходит пустой, а страницы, чтобы нажать «Найти мой чат», нет. Тогда первый
  // /start из личного чата и привязывает его — иначе боту некуда отвечать и он
  // молчит, хотя работает. Бот новый, токен нигде не публикуется, поэтому
  // случайного чужого в личке быть не должно.
  async _bindFirstChat(msg, chatId) {
    const parsed = parseCommand(msg.text != null ? msg.text : msg.caption, { botUsername: this._botUsername() });
    if (!parsed || chatId <= 0) {
      this.state.stats.foreign += 1;
      return false;
    }
    if (parsed.name !== 'help') {
      // Не /start: чужой чат молча не привязываем, но и не молчим — иначе
      // кажется, что бот не работает. Подсказываем, что нужно сделать.
      try {
        await this._send(chatId, buildUnboundMessage());
      } catch {
        this.state.stats.foreign += 1;
      }
      return true;
    }
    if (typeof this.alerts.bind !== 'function') {
      this.state.stats.foreign += 1;
      return false;
    }
    try {
      await this.alerts.bind(candidateFromChat(msg.chat, msg.date) || { kind: 'user', id: chatId, title: '' });
    } catch (e) {
      this._log('Telegram-команды: первую привязку сделать не удалось — ' + formatError(e));
      this.state.stats.foreign += 1;
      return false;
    }
    this._log('Telegram-команды: чат привязан первой командой /start');
    this._count('help');
    this._afterCommand(chatId, 'help');
    this.save();
    return true;
  }

  async _dispatch(chatId, parsed, msg = null) {
    switch (parsed.name) {
      case 'unknown':
        await this._send(chatId, buildUnknownCommandMessage());
        return true;
      case 'status':
        await this._send(chatId, this._statusMessage());
        return true;
      case 'refresh':
        await this._doRefresh(chatId);
        return true;
      case 'key':
        await this._doKey(chatId, parsed.args);
        return true;
      case 'topics':
        await this._doTopics(chatId);
        return true;
      case 'region':
        await this._doRegion(chatId, parsed.args);
        return true;
      case 'on':
      case 'off':
        await this._doEnabled(chatId, parsed.name === 'on');
        return true;
      case 'wake':
        // /wake и /shutdown — команды питания. В личке владельца их принимает
        // облако (проверка isPrivateWakeOwner), а в группе уведомлений — тоже
        // облако, но только от владельца: посторонний ПК не разбудит и не выключит.
        if (!this._isOwnerSender(msg)) {
          await this._send(chatId, buildOwnerOnlyPowerMessage());
          return false; // команда не выполнена: счётчик не растёт
        }
        await this._doWake(chatId);
        return true;
      case 'shutdown':
        if (!this._isOwnerSender(msg)) {
          await this._send(chatId, buildOwnerOnlyPowerMessage());
          return false; // команда не выполнена: счётчик не растёт
        }
        await this._doShutdown(chatId);
        return true;
      case 'pc':
        // Карточка «Компьютер»: состояние ПК и кнопки «Включить»/«Выключить».
        // Показать состояние можно в привязанном чате закупок и в личке
        // владельца; сами кнопки управления проверяют владельца в _handlePcCallback.
        await this._sendPcCard(chatId);
        return true;
      default: {
        // /list Кострома, /today Ярославль, /week Иваново — тот же фильтр, что и
        // кнопками. Без аргумента показываем все три области.
        if (parsed.name === 'list' || parsed.name === 'today' || parsed.name === 'week') {
          const region = this._regionFromArgs(parsed.args);
          if (region === null) {
            await this._sendRegionHint(chatId, parsed.args);
            return true;
          }
          await this._sendView(chatId, parsed.name, region);
          return true;
        }
        const messages = this._messagesFor(parsed.name);
        for (const msgOut of messages) await this._send(chatId, msgOut);
        return true;
      }
    }
  }

  // ── списки с фильтром по области ────────────────────────────────────────────
  _regionFromArgs(raw) {
    const text = String(raw || '').trim();
    if (!text) return '';
    return regionFilterFromText(text); // '' — все области, id — область, null — не понял
  }

  // Списки в Telegram берём через тот же фильтр скрытых ИИ, что и уведомления:
  // это важно и для старого снимка, который ещё не пересканирован после
  // включения режима hide. Если уведомления не настроены (в тестах), работаем
  // с исходным снимком.
  _visibleItems(snap) {
    if (!snap || !Array.isArray(snap.items)) return null;
    if (this.alerts && typeof this.alerts.visibleForTelegram === 'function') {
      try { return this.alerts.visibleForTelegram(snap.items, snap); } catch { return snap.items; }
    }
    return snap.items;
  }

  async _sendRegionHint(chatId, rawArgs) {
    const snap = this._getSnapshot();
    const items = this._visibleItems(snap);
    const notice = rawArgs
      ? 'Не понял область «' + String(rawArgs).slice(0, 80) + '». Выберите кнопкой ниже.'
      : '';
    await this._send(chatId, buildRegionMenuMessage({
      items,
      keyword: (snap && snap.keyword) || this._keyword(),
      search: (snap && snap.search) || this._search(),
      notice,
      pc: this._pcStatus(),
    }));
  }

  // Общая отправка /list, /today, /week и ответа на кнопку области. Один и тот
  // же отбор: по области, сроку и текущему поиску.
  async _sendView(chatId, mode, region = '') {
    const snap = this._getSnapshot();
    const items = this._visibleItems(snap);
    if (!items) {
      await this._send(chatId, buildNoDataMessage());
      return;
    }
    const keyword = (snap && snap.keyword) || this._keyword();
    const search = (snap && snap.search) || this._search();
    const now = this._now();
    let messages;
    const pc = this._pcStatus();
    if (mode === 'today') messages = buildDeadlineMessages(items, { keyword, search, now, days: 1, kind: 'today', region, pc });
    else if (mode === 'week') messages = buildDeadlineMessages(items, { keyword, search, now, days: 6, kind: 'week', region, pc });
    else messages = buildListMessages(items, { keyword, search, now, region, pc });
    for (const msgOut of messages) await this._send(chatId, msgOut);
  }

  async _doRegion(chatId, rawArgs) {
    const raw = String(rawArgs || '').trim();
    if (!raw) {
      await this._sendRegionHint(chatId, '');
      return;
    }
    const region = regionFilterFromText(raw);
    if (region === null) {
      await this._sendRegionHint(chatId, raw);
      return;
    }
    await this._sendView(chatId, 'list', region);
  }

  // Просим сервер просканировать ЕИС и присылаем свежий список. Сканирование
  // занимает 30–90 секунд: сначала говорим «работаю», потом отвечаем списком,
  // чтобы человек не смотрел на молчащий чат.
  async _doRefresh(chatId) {
    if (typeof this._refresh !== 'function') {
      await this._send(chatId, buildErrorReply('Обновление сейчас недоступно.'));
      return;
    }
    if (this._runtime().refreshing) {
      await this._send(chatId, buildRefreshBusyMessage());
      return;
    }
    await this._send(chatId, buildRefreshAcceptedMessage({ keyword: this._keyword(), search: this._search() }));
    await this._finishRefresh(chatId);
  }

  async _finishRefresh(chatId) {
    let r;
    try {
      r = await this._refresh();
    } catch (e) {
      await this._send(chatId, buildRefreshErrorMessage(formatError(e)));
      return;
    }
    if (r && r.ok === false) {
      await this._send(chatId, buildRefreshErrorMessage(r.error || 'обновление не запустилось'));
      return;
    }
    const err = this._runtime().error;
    if (err) {
      await this._send(chatId, buildRefreshErrorMessage(err));
      return;
    }
    await this._sendResults(chatId);
  }

  async _sendResults(chatId) {
    const snap = this._getSnapshot();
    const items = this._visibleItems(snap);
    if (!items) {
      await this._send(chatId, buildNoDataMessage());
      return;
    }
    const keyword = (snap && snap.keyword) || this._keyword();
    const messages = buildListMessages(items, { keyword, search: (snap && snap.search) || this._search(), now: this._now(), pc: this._pcStatus() });
    for (const msgOut of messages) await this._send(chatId, msgOut);
  }

  // /key <фраза>: меняем запрос и сразу сканируем — иначе новый запрос
  // пришлось бы ждать до следующего планового обновления.
  async _doKey(chatId, rawArgs) {
    const raw = String(rawArgs || '').trim();
    if (!raw) {
      await this._send(chatId, buildKeyHelpMessage({ keyword: this._keyword(), search: this._search() }));
      return;
    }
    const keyword = cleanKeyword(raw);
    if (keyword.length < KEYWORD_MIN) {
      await this._send(chatId, buildErrorReply('Слишком короткий запрос — нужно хотя бы два символа. Например: /key ремонт дорог'));
      return;
    }
    if (typeof this._setKeyword !== 'function') {
      await this._send(chatId, buildErrorReply('Смена запроса сейчас недоступна.'));
      return;
    }
    if (this._runtime().refreshing) {
      await this._send(chatId, buildRefreshBusyMessage());
      return;
    }
    try {
      await this._setKeyword(keyword);
    } catch (e) {
      await this._send(chatId, buildErrorReply(formatError(e)));
      return;
    }
    await this._send(chatId, buildKeywordChangedMessage({ keyword, search: this._search() }));
    await this._finishRefresh(chatId);
  }

  // /topics: вернуть три встроенные темы и сразу пересканировать ЕИС.
  async _doTopics(chatId) {
    if (typeof this._setTopics !== 'function') {
      await this._send(chatId, buildErrorReply('Возврат к темам сейчас недоступен.'));
      return;
    }
    if (this._runtime().refreshing) {
      await this._send(chatId, buildRefreshBusyMessage());
      return;
    }
    try {
      await this._setTopics();
    } catch (e) {
      await this._send(chatId, buildErrorReply(formatError(e)));
      return;
    }
    await this._send(chatId, buildTopicsChangedMessage({ search: this._search() }));
    await this._finishRefresh(chatId);
  }

  async _doEnabled(chatId, enabled) {
    if (typeof this._setEnabled !== 'function') {
      await this._send(chatId, buildErrorReply('Настройка уведомлений сейчас недоступна.'));
      return;
    }
    try {
      await this._setEnabled(enabled);
    } catch (e) {
      await this._send(chatId, buildErrorReply(formatError(e)));
      return;
    }
    await this._send(chatId, buildNotificationsMessage({ enabled, targetTitle: this._targetTitle() }));
  }

  // /wake: просим роутер разбудить ПК. Действие доступно в привязанном чате и
  // владельцу в его личке (это уже проверено в _handleUpdate), а сам секрет
  // роутера живёт в окружении хостинга и сюда не передаётся.
  // Отправитель — владелец бота? Список тот же, что у релея (Telegram user id
  // из окружения Bothost). Если список не задан (локальный запуск, тесты),
  // не ограничиваем: поведение остаётся прежним.
  _isOwnerUserId(userId) {
    let owners = [];
    try { owners = typeof this._getOwnerIds === 'function' ? this._getOwnerIds() : []; } catch { owners = []; }
    const allowed = Array.isArray(owners) ? owners.map(Number).filter(n => Number.isSafeInteger(n) && n > 0) : [];
    if (!allowed.length) return true;
    return allowed.includes(Number(userId) || 0);
  }

  _isOwnerSender(msg) {
    return this._isOwnerUserId(msg && msg.from && msg.from.id);
  }

  async _doWake(chatId) {
    if (typeof this._wake !== 'function') {
      await this._send(chatId, buildWakeErrorMessage('not_configured'));
      return;
    }
    let result = null;
    try {
      result = await this._wake();
    } catch (e) {
      this._log('Пробуждение ПК: неожиданная ошибка — ' + formatError(e));
      result = { ok: false, code: 'unavailable' };
    }
    if (result && result.ok) {
      // pcControl.wake() не дёргает роутер, если ПК уже на связи или уже
      // пробуждается (как зелёная пиктограмма на странице закупок).
      if (result.alreadyOnline) await this._send(chatId, buildWakeAlreadyOnlineMessage());
      else if (result.alreadyWaking) await this._send(chatId, buildWakeAlreadyWakingMessage());
      else await this._send(chatId, buildWakeSentMessage());
    } else await this._send(chatId, buildWakeErrorMessage(result && result.code));
  }

  // /shutdown: просим домашний ПК выключиться. Облако не может выключить ПК
  // само — оно кладёт одноразовую команду в очередь, а локальный агент на ПК
  // забирает её через релей. Работает и в личке владельца, и в группе
  // уведомлений («Закупки кострома»); кто отправитель — уже проверил
  // _isOwnerSender в _dispatch.
  async _doShutdown(chatId) {
    if (typeof this._shutdown !== 'function') {
      await this._send(chatId, buildShutdownErrorMessage('not_configured'));
      return;
    }
    let result = null;
    try {
      result = await this._shutdown();
    } catch (e) {
      this._log('Выключение ПК: неожиданная ошибка — ' + formatError(e));
      result = { ok: false, code: 'unavailable' };
    }
    if (result && result.ok) await this._send(chatId, buildShutdownSentMessage());
    else await this._send(chatId, buildShutdownErrorMessage(result && result.code));
  }

  _statusMessage() {
    return buildStatusMessage({
      keyword: this._keyword(),
      search: this._search(),
      snapshot: this._getSnapshot(),
      runtime: this._runtime(),
      alerts: this._alertsStatus(),
      commands: this.status(),
      now: this._now(),
    });
  }

  _messagesFor(name) {
    const snap = this._getSnapshot();
    const items = this._visibleItems(snap);
    const keyword = this._keyword();
    const search = (snap && snap.search) || this._search();
    const now = this._now();
    if (name === 'help') return [buildHelpMessage({ keyword, count: items ? items.length : 0, search })];
    if (!snap || !items) return [buildNoDataMessage()]; // первое сканирование ещё идёт
    const pc = this._pcStatus();
    if (name === 'list') return buildListMessages(items, { keyword, search, now, pc });
    if (name === 'today') return buildDeadlineMessages(items, { keyword, search, now, days: 1, kind: 'today', pc });
    if (name === 'week') return buildDeadlineMessages(items, { keyword, search, now, days: 6, kind: 'week', pc });
    return [buildHelpMessage({ keyword, count: items.length, search })];
  }

  _botUsername() {
    return (this.alerts.bot && this.alerts.bot.username) || '';
  }

  async _send(chatId, msg) {
    const opts = this._clientFactory ? { client: this._client() } : {};
    return this.alerts.sendTo(chatId, msg, opts);
  }

  _afterCommand(chatId, name) {
    this.state.lastCommandAt = iso(this._now());
    this.save();
    try {
      this.alerts.record('command', { name, chat: String(chatId) });
    } catch { /* журнал не критичен */ }
    this._log(`Telegram-команда /${name} → ответ в чат ${chatId}`);
  }

  // ── служебное ───────────────────────────────────────────────────────────────
  _remember(updates) {
    for (const u of Array.isArray(updates) ? updates : []) {
      const c = candidateFromUpdate(u);
      if (!c) continue;
      const i = this._candidates.findIndex(x => x.id === c.id);
      if (i >= 0) this._candidates.splice(i, 1);
      this._candidates.unshift(c);
    }
    if (this._candidates.length > KEEP_CANDIDATES) this._candidates.length = KEEP_CANDIDATES;
    this.state.chats = this._candidates.slice(0, 10);
  }

  // Сменили бота (вставили другой токен) — его update_id не связаны с прежними.
  _syncBot() {
    const token = (this.alerts.config && this.alerts.config.token) || '';
    const botId = botIdFromToken(token);
    if (!botId || botId === this.state.botId) return;
    if (this.state.botId) {
      this.state.offset = null;
      this.state.initialized = false;
      this.state.chats = [];
      this.state.stats = emptyStats();
      this._candidates = [];
    }
    this.state.botId = botId;
    this.save();
  }

  async _nap(ms) {
    let left = Math.max(0, Number(ms) || 0);
    while (left > 0 && this._running) {
      const step = Math.min(left, 500);
      await this._sleep(step);
      left -= step;
    }
  }

  _backoffDelay(e) {
    const after = Number(e && e.retryAfter) || 0;
    if (after > 0) return Math.min(BACKOFF_MAX_MS, Math.max(BACKOFF_MIN_MS, after * 1000));
    const step = BACKOFF_MIN_MS * 2 ** Math.min(Math.max(this._failures - 1, 0), 6);
    return Math.min(BACKOFF_MAX_MS, step);
  }

  // 409 у getUpdates — либо включён webhook, либо сервер запущен дважды.
  // Второе встречается чаще (два окна start.bat), и совет «deletewebhook» тут
  // только запутал бы, поэтому объясняем оба случая.
  _describeProblem(e) {
    if (e && e.status === 409) {
      return 'Telegram не даёт опрашивать бота (409): включён webhook или запущена вторая копия приложения.'
        + ' Закройте лишнее окно сервера; если это webhook — отправьте боту /deletewebhook.';
    }
    return formatError(e);
  }

  async _run() {
    while (this._running) {
      if (!this.canRun) {
        await this._nap(IDLE_MS);
        continue;
      }
      try {
        await this.pollOnce({ timeout: this._pollTimeout });
        this._failures = 0;
        this._lastProblem = '';
      } catch (e) {
        this._failures += 1;
        const wait = this._backoffDelay(e);
        const text = this._describeProblem(e);
        if (text !== this._lastProblem) {
          this._lastProblem = text;
          this._log('Telegram-команды: ' + text + ` — следующая попытка через ${Math.round(wait / 1000)} с`);
        }
        await this._nap(wait);
      }
    }
  }
}
