// Локальный сервер «Закупки Костромы — онлайн».
// Отдаёт страницу и JSON-данные, сам проверяет ЕИС по расписанию:
// каждые 30 минут, 08:00–22:00 МСК (подробности — в lib/schedule.mjs).
import http from 'node:http';
import os from 'node:os';
import { readFileSync, writeFileSync, unlinkSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runRefresh, createSession, loadSeedOrgs } from './lib/refresh.mjs';
import { loadSnapshot, loadOrgCache, loadJson, saveJson, DATA_DIR } from './lib/store.mjs';
import { Alerts, mergeCandidates } from './lib/alerts.mjs';
import { BotCommands, cleanKeyword } from './lib/commands.mjs';
import { resolveSearch } from './lib/topics.mjs';
import { applyEnvToken, applyBindingSeed, bindHost } from './lib/bootstrap.mjs';
import { samePageRequest } from './lib/access.mjs';
import { aiConfig } from './lib/ai.mjs';
import { createWakeService } from './lib/wake.mjs';
import { createTelegramRelay } from './lib/tg-relay.mjs';
import { Presence } from './lib/presence.mjs';
import { createPcControl, wakeErrorMessage } from './lib/pc-control.mjs';
import { PC_APP_PATH, verifyInitData, describeInitFailure, installPcMenuButtons, installPcGroupMenu } from './lib/pc-app.mjs';
import {
  SCHEDULE_STATE_FILE, SCHEDULE_SUMMARY, WINDOW_START, WINDOW_END,
  loadScheduleState, planNextRun, applyScheduleSuccess, applyScheduleFailure,
  scheduleView, describeNextRun, isInWindow, slotAtOrBefore, formatMoscow, moscowClock,
} from './lib/schedule.mjs';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; // сертификат ЕИС (Минцифры) не входит в доверенные Node

// Часовой пояс: «сегодня/завтра», срок подачи и время в сообщениях считаются по
// календарю Костромской области. На Linux (в том числе на бесплатном бот-хостинге)
// контейнеры часто стартуют в UTC — там без этой строки к 00:00–03:00 по Москве
// даты в боте отставали бы на сутки. На Windows на Date() это не влияет: там
// часовой пояс уже системный.
if (!process.env.TZ) process.env.TZ = 'Europe/Moscow';
const TZ_NAME = process.env.TZ;
const STARTED_AT = Date.now();

const ROOT = path.dirname(fileURLToPath(import.meta.url));
// Подсказка для /status и журнала, когда сеть площадки не пускает к ЕИС.
const NETWORK_HINT = ' — похоже, с этого адреса нет доступа к zakupki.gov.ru: нужен российский IP или прокси (README, «Работа на сервере»).';

function isNetworkError(message) {
  return /fetch failed|timed out|timeout|aborted|ENOTFOUND|ECONNRESET|EAI_AGAIN|ECONNREFUSED|UND_ERR|network/i.test(String(message || ''));
}
const PROXY = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
const BASE_PORT = Number(process.env.PORT) || 8777;
// Слушаем только этот компьютер: страница не должна торчать в интернет без пароля.
// Для своего VPS менять не нужно — страница открывается через SSH-туннель.
//
// Исключение — Docker-площадки (Bothost и подобные): там приложение открывают не
// напрямую, а через обратный прокси площадки, и он стучится в контейнер снаружи.
// Документация Bothost прямо требует 0.0.0.0: с 127.0.0.1 прокси получает отказ
// (ошибка 502), и в панели видно «бот не отвечает», хотя процесс жив.
const IN_CONTAINER = (() => {
  try { return existsSync('/.dockerenv') || existsSync('/run/.containerenv'); } catch { return false; }
})();
const BIND_HOST = bindHost({ env: process.env, inContainer: IN_CONTAINER });
let activePort = null; // настоящий порт после listen — нужен для проверки Host

let snapshot = loadSnapshot();
const seed = loadSeedOrgs();
let orgCache = { ...seed, ...loadOrgCache() };
let session = createSession();

// Что ищем: по умолчанию три темы (дороги, благоустройство, зимнее содержание)
// в трёх областях. Команда /key включает поиск только по своему запросу,
// /topics возвращает три темы. Выбор хранится в settings.json.
//
// Старый settings.json (до расширения) содержал только keyword. При первом
// запуске новой версии переводим его на три темы: иначе бот продолжал бы
// искать по одному прежнему запросу и новые темы не появились бы.
let settings = loadJson('settings.json', {}) || {};
let settingsMigrated = false;
if (settings.mode !== 'topics' && settings.mode !== 'custom') {
  const legacy = cleanKeyword(settings.keyword);
  settings = { mode: 'topics', keyword: '', legacyKeyword: legacy || '' };
  saveJson('settings.json', settings);
  settingsMigrated = true;
}

function currentSearch() {
  return resolveSearch(settings);
}

// Меняет запрос и сохраняет его на диск: после перезапуска сервера он останется.
function applyKeyword(raw) {
  const kw = cleanKeyword(raw);
  if (kw.length < 2) throw new Error('Слишком короткий запрос — нужно хотя бы два символа.');
  settings = { mode: 'custom', keyword: kw };
  saveJson('settings.json', settings);
  return { ok: true, keyword: kw, search: currentSearch() };
}

// Вернуть встроенные темы (после /key или со страницы).
function applyTopics() {
  settings = { mode: 'topics', keyword: '' };
  saveJson('settings.json', settings);
  return { ok: true, search: currentSearch() };
}

const state = {
  refreshing: false,
  error: null,
  lastStartedAt: null,
  lastFinishedAt: null,
  nextRefreshAt: null,
  progress: null,
};

// Расписание автопроверки ЕИС: каждые 30 минут, окно [08:00, 22:00) МСК.
// Обслуженный слот (lastSlotAt), последняя проверка и серия повторов лежат в
// data/schedule-state.json и переживают перезапуск: рестарт внутри уже
// обслуженного получаса не запускает сканирование повторно.
let scheduleState = loadScheduleState(() => loadJson(SCHEDULE_STATE_FILE, null));
// Что именно сейчас стоит в state.nextRefreshAt: { at, kind: 'auto'|'retry' }.
let schedulePlan = null;

const clients = new Set();
let timer = null;
let heartbeat = null;
let alertsTimer = null;

// Уведомления в Telegram: настройки и очередь лежат в data/, токен на страницу не отдаётся.
// Токен может прийти переменной окружения (BOT_TOKEN на бесплатных площадках) —
// тогда в файле остаётся только привязка чата.
// Привязка может прийти и из binding.json (комплект для деплоя из Git): на
// бесплатном тарифе Bothost папка data у контейнера пустая, и без этого файла
// бот не знал бы, кому отвечать. Сначала seed, потом токен: applyEnvToken
// дописывает токен в готовый файл и привязку не сбрасывает.
const seedBinding = applyBindingSeed({
  load: () => loadJson('telegram.json', null),
  save: value => saveJson('telegram.json', value),
  seed: readBindingSeed(),
});
const envToken = applyEnvToken({
  load: () => loadJson('telegram.json', null),
  save: value => saveJson('telegram.json', value),
});

const alerts = new Alerts({
  load: name => loadJson(name, null),
  save: (name, value) => saveJson(name, value),
  log,
  onEvent: status => broadcast('alerts', status),
  getSnapshot: () => snapshot,
});

// Пробуждение ПК из Telegram: /wake просит роутер отправить Wake-on-LAN.
// Адрес, логин, пароль и MAC берутся из переменных окружения Bothost.
const wakeService = createWakeService({ log });

// Личные Telegram id владельцев (через запятую). Ими пользуются и релей, и
// онлайн-статус: закреп «DSH на связи» и уведомление о загрузке ПК уходят
// только владельцам, в их личный чат с ботом.
function relayOwnerIds() {
  return String(process.env.DSH_TG_RELAY_ALLOWED_USER_IDS || process.env.DSH_TG_RELAY_ALLOWED_IDS || '')
    .split(/[^0-9]+/).map(Number)
    .filter(n => Number.isSafeInteger(n) && n > 0 && n < 10000000000);
}

// Онлайн-статус домашнего DSH. Облако видит его по активности шлюза через
// релей, держит закреплённую карточку «Компьютер» вверху чата закупок и лички
// владельца и очередь одноразовых команд выключения для локального агента на ПК.
const presence = new Presence({
  getClient: () => alerts.client,
  getOwnerIds: relayOwnerIds,
  // Чат «Закупки кострома», куда приходят уведомления: там тоже закреплена
  // карточка «Компьютер» с кнопками «Включить» / «Выключить».
  getTargetChatId: () => Number(alerts.config && alerts.config.target && alerts.config.target.id) || 0,
  // Кнопка «Включить компьютер» показывается, только если роутер настроен.
  getWakeConfigured: () => {
    try { return !!(wakeService.status && wakeService.status().configured); } catch { return false; }
  },
  load: () => loadJson('presence.json', null),
  save: value => saveJson('presence.json', value),
  log,
});

// Пиктограмма «Компьютер» на странице закупок: состояние домашнего ПК и
// кнопка пробуждения (тот же роутер и Wake-on-LAN, что у /wake в Telegram).
const pcControl = createPcControl({ presence, wakeService, log });

// Единый Telegram-контур «Закупок Костромы»: облачный бот сам опрашивает
// Telegram, а локальный DSH-шлюз получает входящие события из его очереди и
// отвечает токеном этого же бота. Так вся переписка идёт через @kostroma_zakupki_bot:
// без второго бота, без Happ и без изменения маршрута DeepSeek.
const tgRelay = createTelegramRelay({
  env: process.env,
  getBotToken: () => (alerts.config && alerts.config.token) || '',
  // Владелец задаётся списком положительных Telegram user id через запятую.
  // В репозитории и коде личные id не храним. Если переменная не задана,
  // релей пропускает события к шлюзу, где работает собственный allowedUserIds.
  getAllowedUserIds: relayOwnerIds,
  // id чата, который облачный BotCommands обслуживает (группа уведомлений).
  getBotChatId: () => Number(alerts.config && alerts.config.target && alerts.config.target.id) || 0,
  getBotUsername: () => (alerts.bot && alerts.bot.username) || '',
  // Любой запрос шлюза DSH через релей — признак, что домашний ПК загружен.
  onGatewayActivity: () => presence.noteActivity(),
  // Очередь команд питания для локального агента: GET .../power/poll.
  power: presence,
});

// Команды бота (/list, /today, /week, /help): сервер сам спрашивает Telegram,
// что ему написали, и отвечает. Работает, пока запущен сервер.
const commands = new BotCommands({
  alerts,
  getSnapshot: () => snapshot,
  // Состояние сервера для /status: команды не знают, как он устроен внутри.
  runtime: () => ({
    refreshing: state.refreshing,
    error: state.error,
    lastStartedAt: state.lastStartedAt,
    lastFinishedAt: state.lastFinishedAt,
    nextRefreshAt: state.nextRefreshAt,
    search: currentSearch(),
    keyword: currentSearch().label,
    // Где и как работает приложение. Нужно, чтобы /status показал, ответил уже
    // сервер на хостинге (другой хост, счётчик «работает» с нуля) или ещё
    // домашний компьютер, на котором забыли закрыть start.bat.
    host: os.hostname(),
    tz: TZ_NAME,
    startedAt: STARTED_AT,
    // Расписание для /status: те же поля и значения, что в /health и на странице.
    schedule: currentScheduleView(),
  }),
  // Команды, которые меняют приложение: /refresh, /key, /on, /off.
  refresh: () => trigger('команда /refresh'),
  setKeyword: kw => applyKeyword(kw),
  setTopics: () => applyTopics(),
  setEnabled: enabled => alerts.setEnabled(enabled),
  // /wake и кнопка «Включить компьютер» используют одну и ту же защиту, что
  // пиктограмма на странице: если ПК уже на связи или уже пробуждается, роутер
  // не вызывается. После успешной отправки presence.noteWake() сам переводит
  // закреплённую карточку в жёлтое «Пробуждаю…».
  wake: async () => pcControl.wake(),
  // Свежее состояние ПК для карточки «Компьютер» (/pc и кнопка под списками).
  getPcStatus: () => pcControl.status(),
  // /shutdown: одноразовая команда локальному агенту на ПК.
  shutdown: () => presence.requestShutdown(),
  // Кнопка «Задать вопрос по закупке» под уведомлением: приглашение пишем
  // только владельцу — вопрос обрабатывает DSH, который слушает своих.
  getOwnerIds: relayOwnerIds,
  // /wake из личного чата владельца обрабатывает облако, даже когда DSH
  // на домашнем ПК спит. Список владельцев и проверку даёт тот же релей.
  isPrivateWakeOwner: msg => tgRelay.isOwnerPrivateWake(msg),
  load: name => loadJson(name, null),
  save: (name, value) => saveJson(name, value),
  log,
  // Объединённый режим: облачный опрос — единственный потребитель Telegram,
  // а DSH получает свою копию событий и не конфликтует с ним за getUpdates.
  onUpdates: updates => tgRelay.publish(updates),
  shouldHandleUpdate: update => tgRelay.shouldBotCommandsHandle(update),
});

function log(...args) {
  // Время в журнале — всегда по Москве, даже если хост работает в другом поясе:
  // так строки про 08:00 и 22:00 нельзя перепутать с местным временем.
  console.log('[' + moscowClock(Date.now()) + ']', ...args);
}

function broadcast(type, data) {
  const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try { res.write(payload); } catch { clients.delete(res); }
  }
}

function view() {
  const search = currentSearch();
  return {
    ok: true, snapshot, state, keyword: search.label, search,
    alerts: alerts.status(), commands: commands.status(), schedule: currentScheduleView(),
    pc: pcControl.status(),
  };
}

// Объект schedule для /status, /health и страницы. nextAt здесь — ровно то же
// значение, что state.nextRefreshAt (во время сканирования оба null).
function currentScheduleView() {
  return scheduleView({
    state: scheduleState,
    nextAt: state.nextRefreshAt,
    nextKind: schedulePlan && state.nextRefreshAt !== null ? schedulePlan.kind : null,
    refreshing: state.refreshing,
  });
}

function saveScheduleState() {
  saveJson(SCHEDULE_STATE_FILE, scheduleState);
}

// Запуск по расписанию: слот :00/:30, догон в окне или повтор после ошибки.
// Вне окна 08:00–22:00 МСК не запускаем ничего: если таймер «проснулся» после
// 22:00 (сон/нагрузка), просто планируем завтрашние 08:00.
function runScheduled(kind) {
  const now = Date.now();
  if (!isInWindow(now)) {
    scheduleNext();
    return;
  }
  let reason;
  if (kind === 'retry') {
    reason = 'повтор после ошибки';
  } else {
    const slotAt = slotAtOrBefore(now);
    // Плановый запуск в :00/:30 или догон, если слот наступил уже давно.
    reason = slotAt !== null && now - slotAt <= 5 * 60 * 1000
      ? 'автозапуск ' + moscowClock(slotAt).slice(0, 5)
      : 'догон в окне ' + WINDOW_START + '–' + WINDOW_END;
  }
  trigger(reason, { kind: kind === 'retry' ? 'retry' : 'auto' })
    .catch(e => log('планировщик: ошибка запуска — ' + ((e && e.message) || e)));
}

// Пересчитать план по текущему времени и поставить таймер. allowImmediate —
// для старта сервера: если окно открыто и текущий слот ещё не обслужен, догон
// запускается сразу (а до 08:00 таймер просто ждёт 08:00).
function scheduleNext({ allowImmediate = false } = {}) {
  clearTimeout(timer);
  timer = null;
  if (state.refreshing) {
    schedulePlan = null;
    state.nextRefreshAt = null;
    return null;
  }
  const now = Date.now();
  const plan = planNextRun({ now, state: scheduleState });
  if (plan.nextAt <= now && allowImmediate) {
    schedulePlan = null;
    state.nextRefreshAt = null;
    runScheduled(plan.nextKind);
    return plan;
  }
  schedulePlan = { at: plan.nextAt, kind: plan.nextKind };
  state.nextRefreshAt = plan.nextAt;
  timer = setTimeout(onTimer, Math.max(0, plan.nextAt - now));
  return plan;
}

// Таймер мог сработать позже назначенного (сон компьютера, нагрузка), поэтому
// план каждый раз пересчитывается по фактическому времени, а не берётся готовым.
function onTimer() {
  timer = null;
  if (state.refreshing) {
    // Ручное обновление началось раньше таймера; после его завершения план
    // пересчитает сам trigger().
    schedulePlan = null;
    state.nextRefreshAt = null;
    return;
  }
  const now = Date.now();
  const plan = planNextRun({ now, state: scheduleState });
  if (plan.nextAt <= now) {
    schedulePlan = null;
    state.nextRefreshAt = null;
    runScheduled(plan.nextKind);
    return;
  }
  schedulePlan = { at: plan.nextAt, kind: plan.nextKind };
  state.nextRefreshAt = plan.nextAt;
  timer = setTimeout(onTimer, Math.max(0, plan.nextAt - now));
}

// kind: 'manual' (кнопка, /refresh), 'auto' (слот :00/:30 или догон), 'retry' (повтор).
async function trigger(reason, { kind = 'manual' } = {}) {
  if (state.refreshing) return { ok: false, error: 'Обновление уже идёт' };
  const startedAt = Date.now();
  const automatic = kind === 'auto' || kind === 'retry';
  if (automatic && !isInWindow(startedAt)) {
    // Страховка: вне окна 08:00–22:00 МСК автозапуск не начинаем.
    log('автозапуск отложен: вне окна ' + WINDOW_START + '–' + WINDOW_END + ' МСК');
    scheduleNext();
    return { ok: false, error: 'Автозапуск возможен только в окне ' + WINDOW_START + '–' + WINDOW_END + ' МСК' };
  }
  const plan = currentSearch();
  // Ручной запуск тоже отменяет стоящий таймер: после сканирования план
  // пересчитается по новому состоянию (слот и повторы уже обновлены).
  clearTimeout(timer);
  timer = null;
  schedulePlan = null;
  state.refreshing = true;
  state.error = null;
  state.lastStartedAt = startedAt;
  state.progress = null;
  state.nextRefreshAt = null;
  broadcast('refresh-start', { keyword: plan.label, search: plan, reason, schedule: currentScheduleView() });
  log('старт обновления:', reason, '| поиск:',
    plan.mode === 'topics' ? 'темы — ' + plan.label : '«' + plan.customQuery + '»');
  let snap = null;
  let failure = null;
  try {
    snap = await runRefresh({
      search: plan,
      session,
      orgCache,
      log,
      onProgress: p => {
        state.progress = p;
        broadcast('progress', p);
      },
    });
  } catch (e) {
    failure = e;
  }
  const finishedAt = Date.now();

  if (!failure) {
    snapshot = snap;
    state.lastFinishedAt = finishedAt;
    scheduleState = applyScheduleSuccess(scheduleState, { now: finishedAt, startedAt, finishedAt, kind });
    saveScheduleState();
    // Сначала снимаем признак сканирования, потом считаем следующий запуск и шлём
    // снимок: иначе страница получит snapshot с refreshing=true и до следующего
    // запроса данных будет показывать «сканирую ЕИС…» и полосу прогресса, хотя
    // всё уже готово. state.nextRefreshAt и schedule.nextAt уже согласованы.
    state.refreshing = false;
    state.progress = null;
    scheduleNext();
    broadcast('snapshot', { snapshot, state, alerts: alerts.status(), schedule: currentScheduleView() });
    log(`снимок обновлён: ${snapshot.matched} из ${snapshot.scanned} (${Math.round(snapshot.durationMs / 1000)} с)`);
    // Новые закупки — в Telegram. Не ждём отправку: страница не должна зависать из-за мессенджера.
    alerts.runCycle(snapshot).catch(e => log('Telegram: ошибка отправки — ' + ((e && e.message) || e)));
    return { ok: true };
  }

  const blocked = failure && failure.code === 'BLOCKED';
  state.error = String((failure && failure.message) || failure);
  if (!blocked && isNetworkError(state.error)) state.error += NETWORK_HINT;
  scheduleState = applyScheduleFailure(scheduleState, {
    now: finishedAt, startedAt, finishedAt, kind, blocked, error: state.error,
  });
  saveScheduleState();
  state.refreshing = false;
  state.progress = null;
  scheduleNext();
  if (blocked) {
    const mins = scheduleState.retryAt ? Math.max(1, Math.round((scheduleState.retryAt - finishedAt) / 60000)) : null;
    const attempt = scheduleState.retryStreak > 0 ? ` (попытка ${scheduleState.retryStreak})` : '';
    log(`ЕИС временно блокирует запросы${attempt} — `
      + (mins
        ? `следующая через ${mins} мин (${formatMoscow(scheduleState.retryAt)} МСК).`
        : `следующая проверка: ${formatMoscow(state.nextRefreshAt)} МСК.`));
    log('подсказка: если это повторяется на чужом сервере, адрес площадки попал под фильтр ЕИС — нужен российский IP или прокси (README, «Работа на сервере»).');
  } else {
    // «fetch failed» на хостинге почти всегда значит не сбой приложения,
    // а то, что площадка не пускает к ЕИС. Говорим об этом в /status прямо.
    log('ОШИБКА обновления:', state.error);
    if (scheduleState.retryAt) log(`повтор проверки: ${formatMoscow(scheduleState.retryAt)} МСК`);
    else log(`автоповторов нет — следующая проверка: ${formatMoscow(state.nextRefreshAt)} МСК`);
  }
  broadcast('refresh-error', { message: state.error, nextRefreshAt: state.nextRefreshAt, blocked, schedule: currentScheduleView() });
  // сессия могла «протухнуть» — начнём следующую с чистого листа
  session = createSession();
  return { ok: true };
}

function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('слишком большой запрос')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res, code, body, headers = {}) {
  res.writeHead(code, { 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

// ── уведомления в Telegram ────────────────────────────────────────────────────
function json(res, code, data) {
  return send(res, code, JSON.stringify(data), { 'Content-Type': 'application/json; charset=utf-8' });
}

// Настройки уведомлений и запуск сканирования меняются только со страницы этого
// же приложения: сторонний сайт, открытый в браузере, не должен получить доступ
// к боту. Проверяем Origin и Host (а для Bothost — публичный домен из настроек);
// подробности и разрешённые адреса — в lib/access.mjs.
function localRequest(req) {
  return samePageRequest({
    host: req.headers.host || '',
    origin: req.headers.origin || '',
    env: process.env,
  });
}

async function readJson(req, limit = 8192) {
  const body = await readBody(req, limit);
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    throw new Error('некорректный JSON в запросе');
  }
}

async function handler(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const pathname = url.pathname;

  if (pathname === '/dsh-tg-relay' || pathname.startsWith('/dsh-tg-relay/')) {
    await tgRelay.handle(req, res, url);
    return;
  }

  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    try {
      const html = readFileSync(path.join(ROOT, 'index.html'), 'utf8');
      return send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8' });
    } catch (e) {
      return send(res, 500, 'index.html не найден: ' + e.message, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
  }

  // Мини-приложение «Компьютер» — открывается кнопкой внизу слева в чате с
  // ботом (menu button Telegram). Страница сама опрашивает /api/pc/status,
  // а действия шлёт на /api/pc/action с подписью Telegram WebApp initData.
  if (req.method === 'GET' && pathname === PC_APP_PATH) {
    try {
      const html = readFileSync(path.join(ROOT, 'pc.html'), 'utf8');
      return send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8' });
    } catch (e) {
      return send(res, 500, 'pc.html не найден: ' + e.message, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
  }

  if (req.method === 'GET' && pathname === '/api/data') {
    return send(res, 200, JSON.stringify(view()), { 'Content-Type': 'application/json; charset=utf-8' });
  }

  // Проверка «жив ли»: по такому адресу площадки проверяют, что контейнер
  // поднялся, и человек может убедиться, что сервер отвечает, не открывая бота.
  // Секретов здесь нет: ни токена, ни адресата уведомлений.
  if (req.method === 'GET' && (pathname === '/health' || pathname === '/healthz')) {
    return json(res, 200, {
      ok: true,
      app: 'kostroma-live',
      uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
      node: process.version,
      tz: TZ_NAME,
      refreshing: !!state.refreshing,
      lastFinishedAt: state.lastFinishedAt || null,
      // Ближайшее автосканирование/повтор и сведения о расписании. Секретов
      // здесь нет: только время, вид запуска, ошибка и последняя проверка.
      nextRefreshAt: state.nextRefreshAt,
      schedule: currentScheduleView(),
      // Только «настроено/не настроено»: URL, логин, пароль и MAC в /health не отдаём.
      wake: wakeService.status(),
      tgRelay: tgRelay.status(),
      presence: presence.status(),
    });
  }

  if (req.method === 'POST' && pathname === '/api/refresh') {
    if (!localRequest(req)) {
      return send(res, 403, JSON.stringify({ ok: false, error: 'запрос с чужого сайта отклонён' }), { 'Content-Type': 'application/json; charset=utf-8' });
    }
    let body = {};
    try {
      const raw = await readBody(req);
      if (raw) body = JSON.parse(raw);
    } catch { /* без тела — обновляем с текущим поиском */ }
    if (state.refreshing) {
      return send(res, 409, JSON.stringify({ ok: false, error: 'Обновление уже идёт' }), { 'Content-Type': 'application/json; charset=utf-8' });
    }
    try {
      if (body.mode === 'topics') applyTopics();
      else {
        const kw = cleanKeyword(body.keyword || '');
        if (kw) applyKeyword(kw);
      }
    } catch (e) {
      return send(res, 400, JSON.stringify({ ok: false, error: String((e && e.message) || e) }), { 'Content-Type': 'application/json; charset=utf-8' });
    }
    const r = await trigger('вручную');
    return send(res, r.ok ? 200 : 409, JSON.stringify({ ...r, search: currentSearch() }), { 'Content-Type': 'application/json; charset=utf-8' });
  }

  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': подключено\n\n');
    res.write(`event: snapshot\ndata: ${JSON.stringify({ snapshot, state, alerts: alerts.status(), schedule: currentScheduleView(), pc: pcControl.status() })}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  // Пиктограмма «Компьютер» на странице закупок. GET — только состояние
  // (включён / выключен / пробуждается), без логинов, адреса роутера и MAC.
  if (req.method === 'GET' && pathname === '/api/pc/status') {
    return json(res, 200, { ok: true, ...pcControl.status() });
  }
  // POST — попросить роутер разбудить ПК. Только со страницы закупок
  // (same-origin): запрос с чужого сайта отклоняется и роутер не вызывается.
  if (pathname === '/api/pc/wake') {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'метод не поддерживается' });
    if (!localRequest(req)) return json(res, 403, { ok: false, error: 'запрос с чужого сайта отклонён' });
    let result;
    try { result = await pcControl.wake(); }
    catch (e) {
      log('Пиктограмма ПК: неожиданная ошибка — ' + String((e && e.message) || e).slice(0, 160));
      result = { ok: false, code: 'unavailable' };
    }
    const current = pcControl.status();
    if (result && result.ok) {
      if (!result.alreadyOnline && !result.alreadyWaking) log('Пиктограмма ПК: роутер подтвердил отправку сигнала пробуждения.');
      return json(res, 200, { ok: true, ...current, alreadyOnline: !!result.alreadyOnline, alreadyWaking: !!result.alreadyWaking });
    }
    const code = (result && result.code) || 'unavailable';
    if (code !== 'too_often') log('Пиктограмма ПК: пробуждение не выполнено (' + code + ').');
    return json(res, code === 'too_often' ? 429 : code === 'not_configured' ? 503 : 502, { ok: false, ...current, code, error: wakeErrorMessage(code) });
  }

  // Действия из мини-приложения «Компьютер». Подпись Telegram WebApp initData
  // подтверждает, что окно открыто в Telegram владельцем (список владельцев —
  // тот же, что у релея); без неё не сработает даже запрос с той же страницы.
  if (pathname === '/api/pc/action') {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'метод не поддерживается' });
    let body;
    try { body = await readJson(req, 32768); }
    catch { return json(res, 400, { ok: false, error: 'некорректный JSON в запросе' }); }
    const token = (alerts.config && alerts.config.token) || '';
    const verified = verifyInitData(body && body.initData, token, { allowedUserIds: relayOwnerIds() });
    if (!verified.ok) {
      log('Приложение «Компьютер»: запрос отклонён — ' + describeInitFailure(verified.reason) + '.');
      return json(res, verified.reason === 'forbidden' ? 403 : 401, { ok: false, error: 'Действие доступно только владельцу из Telegram.' });
    }
    const action = String((body && body.action) || '');
    if (action === 'wake') {
      let result;
      try { result = await pcControl.wake(); }
      catch (e) {
        log('Приложение «Компьютер»: пробуждение — неожиданная ошибка — ' + String((e && e.message) || e).slice(0, 160));
        result = { ok: false, code: 'unavailable' };
      }
      const current = pcControl.status();
      if (result && result.ok) {
        if (!result.alreadyOnline && !result.alreadyWaking) log('Приложение «Компьютер»: роутер подтвердил отправку сигнала пробуждения.');
        return json(res, 200, { ok: true, ...current, alreadyOnline: !!result.alreadyOnline, alreadyWaking: !!result.alreadyWaking });
      }
      const code = (result && result.code) || 'unavailable';
      return json(res, code === 'too_often' ? 429 : code === 'not_configured' ? 503 : 502, { ok: false, ...current, code, error: wakeErrorMessage(code) });
    }
    if (action === 'off') {
      const result = presence.requestShutdown();
      const current = pcControl.status();
      if (result && result.ok) {
        log('Приложение «Компьютер»: владелец попросил выключить ПК.');
        return json(res, 200, { ok: true, ...current });
      }
      return json(res, 409, { ok: false, ...current, code: (result && result.code) || 'offline', error: 'Компьютер сейчас не на связи — выключать нечего.' });
    }
    return json(res, 400, { ok: false, error: 'неизвестное действие' });
  }

  if (pathname.startsWith('/api/alerts')) {
    try {
      if (req.method === 'GET' && pathname === '/api/alerts') {
        return json(res, 200, { ok: true, alerts: alerts.status(), commands: commands.status(), log: alerts.history.slice(-40) });
      }
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'метод не поддерживается' });
      if (!localRequest(req)) return json(res, 403, { ok: false, error: 'запрос с чужого сайта отклонён' });
      const body = await readJson(req);
      if (pathname === '/api/alerts/token') {
        const r = await alerts.connect(body.token, body.proxy);
        log('Telegram: бот подключён', (r.status.bot && (r.status.bot.username || r.status.bot.name)) || '');
        return json(res, 200, r);
      }
      if (pathname === '/api/alerts/proxy') {
        const r = await alerts.setProxy(body.proxy);
        log('Telegram: прокси —', r.status.proxy.label);
        return json(res, 200, r);
      }
      if (pathname === '/api/alerts/discover') {
        // Опрос команд подтверждает события привязки (offset), поэтому часть чатов
        // Telegram уже не отдаст — их берём из памяти опроса и объединяем с найденным.
        const seenByPolling = commands.candidates();
        let found = [];
        let discoverError = null;
        try {
          found = await alerts.discover();
        } catch (e) {
          discoverError = e;
        }
        const candidates = mergeCandidates(found, seenByPolling).slice(0, 10);
        if (!candidates.length) throw discoverError || new Error('Telegram пока не показал ни одного чата. Откройте бота в Telegram, нажмите «Запустить» (Start) или напишите ему любое сообщение — и нажмите «Найти мой чат» ещё раз.');
        return json(res, 200, { ok: true, candidates, status: alerts.status() });
      }
      if (pathname === '/api/alerts/bind') {
        const r = await alerts.bind(body);
        log('Telegram: уведомления привязаны к', (r.status.target && r.status.target.title) || (r.status.target && r.status.target.kind));
        return json(res, 200, r);
      }
      if (pathname === '/api/alerts/test') return json(res, 200, await alerts.test());
      if (pathname === '/api/alerts/list') {
        // Список для отправки берём из последнего успешного сканирования ЕИС.
        if (!snapshot || !Array.isArray(snapshot.items)) {
          return json(res, 409, { ok: false, error: 'Данных ещё нет: дождитесь первого сканирования ЕИС или нажмите «Обновить».' });
        }
        const r = await alerts.sendList(snapshot.items, { keyword: snapshot.keyword });
        log('Telegram: отправлен список текущих закупок —', r.count + ' шт., сообщений ' + r.messages);
        return json(res, 200, r);
      }
      if (pathname === '/api/alerts/enabled') return json(res, 200, await alerts.setEnabled(!!body.enabled));
      if (pathname === '/api/alerts/unbind') return json(res, 200, await alerts.unbind());
      if (pathname === '/api/alerts/forget') return json(res, 200, await alerts.forget());
      return json(res, 404, { ok: false, error: 'неизвестный метод' });
    } catch (e) {
      // 400 — «неверный запрос», 401/403 — токен или права, 502/503 — проблемы Telegram.
      const st = e && typeof e.status === 'number'
        ? (e.status === 401 ? 401 : e.status === 403 ? 403 : e.status === 429 ? 503 : e.status >= 500 ? 502 : 400)
        : 400;
      return json(res, st, { ok: false, error: String((e && e.message) || e) });
    }
  }

  if (pathname === '/favicon.ico') return send(res, 204, '');
  return send(res, 404, 'not found', { 'Content-Type': 'text/plain; charset=utf-8' });
}

// binding.json лежит в корне проекта (его готовит deploy/prepare-git.ps1 для
// деплоя из Git). Локально и в архиве файла может не быть — это нормально.
function readBindingSeed() {
  try {
    return JSON.parse(readFileSync(path.join(ROOT, 'binding.json'), 'utf8'));
  } catch {
    return null;
  }
}

// Готов ли каталог данных к записи: на бесплатных площадках он бывает только
// для чтения — тогда состояние живёт до перезапуска, и об этом надо сказать.
function canWriteData() {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const probe = path.join(DATA_DIR, '.write-test');
    writeFileSync(probe, 'ok', 'utf8');
    unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

// Проверка Telegram при старте: на бесплатном хостинге бывает, что площадка не
// пускает к api.telegram.org. Бот тогда молчит, и по журналу видно почему.
function telegramSelfCheck() {
  let client = null;
  try {
    client = alerts.client;
  } catch (e) {
    console.log('  Telegram: прокси настроен с ошибкой — ' + String((e && e.message) || e));
    return;
  }
  if (!client || typeof client.getMe !== 'function') return;
  client.getMe()
    .then(me => {
      const name = me && me.username ? '@' + me.username : (me && me.first_name) || 'бот';
      console.log(`  Telegram: ${name} на связи`);
    })
    .catch(e => {
      console.log('  Telegram НЕДОСТУПЕН: ' + String((e && e.message) || e));
      // status=0 — это сетевая ошибка; 401/403/409 — проблема токена или второй
      // копии, и подсказка про площадку тут только запутает.
      if (!e || !e.status) {
        console.log('  Если это бесплатный хостинг — площадка не пускает к api.telegram.org: нужен прокси или другой хостинг.');
      }
    });
}

function start(port, attempt = 0) {
  const server = http.createServer(handler);
  server.on('error', e => {
    if (e.code === 'EADDRINUSE' && attempt < 30) {
      start(port + 1, attempt + 1);
    } else {
      console.error('Не удалось запустить сервер:', e.message);
      process.exit(1);
    }
  });
  server.listen(port, BIND_HOST, () => {
    activePort = port;
    const url = `http://127.0.0.1:${port}`;
    console.log('');
    console.log('  Закупки трёх областей — онлайн');
    console.log('  Кострома · Ярославль · Иваново · темы: дороги, благоустройство, зимнее содержание');
    console.log('  ' + url);
    if (BIND_HOST !== '127.0.0.1') {
      console.log(`  слушает ${BIND_HOST}:${port} — так страницу видит прокси площадки`);
      console.log('  настройки (токен, привязка чата) по-прежнему меняются только командами бота');
    }
    console.log('  ' + SCHEDULE_SUMMARY + '. Ctrl+C — остановить');
    // Что планировщик сделает при старте: до 08:00 назначит 08:00, в окне —
    // догон текущего слота (если он ещё не обслужен), после 22:00 — завтра 08:00.
    {
      const startupNow = Date.now();
      const startupPlan = planNextRun({ now: startupNow, state: scheduleState });
      console.log('  следующее автосканирование: ' + describeNextRun(startupPlan, { now: startupNow }));
    }
    if (scheduleState.lastScanAt) {
      const lastAt = Date.parse(scheduleState.lastScanAt);
      const lastSrc = scheduleState.lastScanSource === 'manual'
        ? ' (вручную)'
        : (scheduleState.lastScanSource === 'auto' || scheduleState.lastScanSource === 'retry'
          ? ' (авто)' : '');
      console.log('  последняя успешная проверка: ' + formatMoscow(lastAt) + ' МСК' + lastSrc);
    }
    if (settingsMigrated) console.log('  прежний поисковый запрос заменён тремя темами (вернуть свой запрос — /key, темы — /topics)');
    const ast = alerts.status();
    console.log(ast.configured
      ? `  уведомления в Telegram: ${ast.enabled ? 'включены' : 'выключены'}` + (ast.target && ast.target.title ? `, чат «${ast.target.title}»` : '')
      : '  уведомления в Telegram: не настроены (откройте страницу и вставьте токен бота)');
    if (ast.proxy && ast.proxy.configured) console.log(`  Telegram идёт через прокси: ${ast.proxy.label}`);
    if (envToken.applied) console.log('  токен бота взят из переменной окружения');
    if (envToken.applied && envToken.resetTarget) console.log('  бот сменился — чат нужно привязать заново');
    if (seedBinding.applied) {
      const t = seedBinding.target || {};
      console.log(`  привязка чата восстановлена из binding.json: «${t.title || t.id}»`);
    }
    if (ast.configured && ast.target) console.log('  команды бота: /list, /today, /week, /status, /refresh, /key, /topics, /on, /off, /wake, /shutdown, /help');
    const wake = wakeService.status();
    console.log(wake.configured ? '  пробуждение ПК (/wake): настроено, роутер Keenetic' : '  пробуждение ПК (/wake): выключено — ' + wake.reason);
    // Один безопасный GET при старте: в журнале Bothost сразу видно, что
    // именно отвечает KeenDNS облачному боту (HTTP-код и тип ответа).
    if (wake.configured) wakeService.diagnose().catch(() => {});
    console.log(tgRelay.status().configured ? '  Telegram-релей для DSH: включён' : '  Telegram-релей для DSH: выключен');
    if (PROXY) console.log(`  запросы к ЕИС идут через прокси: ${PROXY}`);
    console.log(`  node ${process.version} · ${process.platform}/${process.arch} · часовой пояс ${TZ_NAME}`);
    const aiCfg = aiConfig();
    const aiLabel = aiCfg.mode === 'full' ? 'ИИ-отбор' : 'ИИ-проверка';
    if (aiCfg.enabled) {
      const modeText = aiCfg.mode === 'full'
        ? 'все кандидаты, правила не решают'
        : (aiCfg.mode === 'hide' ? 'фильтр «не наша»' : 'рекомендации');
      console.log(`  ${aiLabel}: ${modeText}, модель ${aiCfg.model} — ключ найден`
        + (aiCfg.keyName === 'deepseek_API' ? ' (переменная deepseek_API)' : ''));
    } else {
      console.log(`  ${aiLabel}: выключен — ${aiCfg.reason}`);
    }
    const dataOk = canWriteData();
    console.log(`  данные: ${DATA_DIR}` + (dataOk ? '' : ' — каталог только для чтения: состояние не сохранится'));
    console.log('');
    try { writeFileSync(path.join(ROOT, '.server-url.txt'), url + '\r\n', 'utf8'); } catch { /* не критично */ }
    telegramSelfCheck();
    heartbeat = setInterval(() => {
      for (const res of clients) {
        try { res.write(': ping\n\n'); } catch { clients.delete(res); }
      }
    }, 20_000);
    // Повторы в Telegram идут своим таймером: даже если ЕИС заблокирован на часы,
    // недоставленное уведомление должно уйти, как только Telegram станет доступен.
    alertsTimer = setInterval(() => {
      alerts.flushOnly().catch(e => log('Telegram: ошибка повторов — ' + ((e && e.message) || e)));
    }, 60_000);
    // Команды бота: long polling getUpdates. Отдельный цикл, чтобы ЕИС и Telegram
    // не мешали друг другу.
    commands.start();
    // Онлайн-статус DSH: закреп в личке владельца и уведомление после загрузки ПК.
    presence.start();
    // Кнопка «Компьютер» внизу слева в чате владельца (menu button Telegram):
    // вместо списка команд — мини-приложение со статусом ПК и кнопкой вкл/выкл.
    installPcMenuButtons(alerts.client, { chatIds: relayOwnerIds(), log }).catch(() => {});
    // В группе «Закупки кострома» мини-приложение в меню недоступно (Telegram
    // разрешает его только в личке). Оставляем в меню этой группы один пункт
    // «Компьютер»: он отправляет /pc и присылает карточку со статусом и кнопкой.
    installPcGroupMenu(alerts.client, {
      chatId: Number(alerts.config && alerts.config.target && alerts.config.target.id) || 0,
      log,
    }).catch(() => {});
    console.log('  онлайн-статус DSH: закреп «DSH на связи / офлайн» в личке владельца');
    // Планировщик: до 08:00 назначит 08:00; в окне догонит текущий слот, если
    // он ещё не обслужен; после 22:00 — завтра 08:00. Ручные запуски работают всегда.
    scheduleNext({ allowImmediate: true });
  });
}

function shutdown(signal) {
  commands.stop();
  presence.stop();
  clearTimeout(timer);
  clearInterval(heartbeat);
  clearInterval(alertsTimer);
  console.log(`\nостановлено (${signal})`);
  process.exit(0);
}

// SIGTERM присылает systemd при перезапуске службы, SIGINT — Ctrl+C в консоли.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => shutdown(signal));
}

start(BASE_PORT);
