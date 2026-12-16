// Локальный сервер «Закупки Костромы — онлайн».
// Отдаёт страницу и JSON-данные, сам периодически пересканирует ЕИС.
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
import { aiConfig } from './lib/ai.mjs';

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
const REFRESH_EVERY_MS = Number(process.env.REFRESH_MIN) * 60_000 || 15 * 60 * 1000;
const RETRY_MS = 3 * 60 * 1000;
// Паузы после блокировки ЕИС: каждая следующая попытка реже предыдущей.
const BLOCK_COOLDOWN_MIN = [30, 60, 120, 240];
let blockStreak = 0;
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
  }),
  // Команды, которые меняют приложение: /refresh, /key, /on, /off.
  refresh: () => trigger('команда /refresh'),
  setKeyword: kw => applyKeyword(kw),
  setTopics: () => applyTopics(),
  setEnabled: enabled => alerts.setEnabled(enabled),
  load: name => loadJson(name, null),
  save: (name, value) => saveJson(name, value),
  log,
});

function log(...args) {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  const ts = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  console.log('[' + ts + ']', ...args);
}

function broadcast(type, data) {
  const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try { res.write(payload); } catch { clients.delete(res); }
  }
}

function view() {
  const search = currentSearch();
  return { ok: true, snapshot, state, keyword: search.label, search, alerts: alerts.status(), commands: commands.status() };
}

async function trigger(reason) {
  if (state.refreshing) return { ok: false, error: 'Обновление уже идёт' };
  const plan = currentSearch();
  state.refreshing = true;
  state.error = null;
  state.lastStartedAt = Date.now();
  state.progress = null;
  state.nextRefreshAt = null;
  broadcast('refresh-start', { keyword: plan.label, search: plan, reason });
  log('старт обновления:', reason, '| поиск:',
    plan.mode === 'topics' ? 'темы — ' + plan.label : '«' + plan.customQuery + '»');
  try {
    const snap = await runRefresh({
      search: plan,
      session,
      orgCache,
      log,
      onProgress: p => {
        state.progress = p;
        broadcast('progress', p);
      },
    });
    snapshot = snap;
    blockStreak = 0;
    state.lastFinishedAt = Date.now();
    state.nextRefreshAt = Date.now() + REFRESH_EVERY_MS;
    // Сначала снимаем признак сканирования, потом шлём снимок: иначе страница
    // получит snapshot с refreshing=true и до следующего запроса данных будет
    // показывать «сканирую ЕИС…» и полосу прогресса, хотя всё уже готово.
    state.refreshing = false;
    state.progress = null;
    broadcast('snapshot', { snapshot, state, alerts: alerts.status() });
    log(`снимок обновлён: ${snapshot.matched} из ${snapshot.scanned} (${Math.round(snapshot.durationMs / 1000)} с)`);
    // Новые закупки — в Telegram. Не ждём отправку: страница не должна зависать из-за мессенджера.
    alerts.runCycle(snapshot).catch(e => log('Telegram: ошибка отправки — ' + ((e && e.message) || e)));
  } catch (e) {
    const blocked = e && e.code === 'BLOCKED';
    state.error = String((e && e.message) || e);
    let retryMs = RETRY_MS;
    if (blocked) {
      const min = BLOCK_COOLDOWN_MIN[Math.min(blockStreak, BLOCK_COOLDOWN_MIN.length - 1)];
      blockStreak++;
      retryMs = min * 60 * 1000;
      log(`ЕИС временно блокирует запросы (попытка ${blockStreak}) — следующая через ${min} мин.`);
      log('подсказка: если это повторяется на чужом сервере, адрес площадки попал под фильтр ЕИС — нужен российский IP или прокси (README, «Работа на сервере»).');
    } else {
      // «fetch failed» на хостинге почти всегда значит не сбой приложения,
      // а то, что площадка не пускает к ЕИС. Говорим об этом в /status прямо.
      if (isNetworkError(state.error)) state.error += NETWORK_HINT;
      log('ОШИБКА обновления:', state.error);
    }
    state.nextRefreshAt = Date.now() + retryMs;
    state.refreshing = false;
    state.progress = null;
    broadcast('refresh-error', { message: state.error, nextRefreshAt: state.nextRefreshAt, blocked });
    // сессия могла «протухнуть» — начнём следующую с чистого листа
    session = createSession();
  } finally {
    state.refreshing = false;
    state.progress = null;
    schedule(state.nextRefreshAt ? state.nextRefreshAt - Date.now() : REFRESH_EVERY_MS);
  }
  return { ok: true };
}

function schedule(ms) {
  clearTimeout(timer);
  const delay = Math.max(5_000, ms);
  timer = setTimeout(() => trigger('таймер'), delay);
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

// Настройки уведомлений меняются только со страницы этого же приложения:
// сторонний сайт, открытый в браузере, не должен получить доступ к боту.
// Проверяем и Origin, и Host — иначе чужая локальная страница сможет дёргать бота.
function localRequest(req) {
  const host = String(req.headers.host || '');
  if (activePort) {
    const allowed = new Set([
      '127.0.0.1:' + activePort,
      'localhost:' + activePort,
      '[::1]:' + activePort,
    ]);
    if (!allowed.has(host)) return false;
  }
  const origin = req.headers.origin;
  if (!origin) return true; // curl/скрипты с этого же компьютера
  try {
    const u = new URL(origin);
    const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
    return local && (!activePort || u.port === String(activePort));
  } catch {
    return false;
  }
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

  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    try {
      const html = readFileSync(path.join(ROOT, 'index.html'), 'utf8');
      return send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8' });
    } catch (e) {
      return send(res, 500, 'index.html не найден: ' + e.message, { 'Content-Type': 'text/plain; charset=utf-8' });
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
    res.write(`event: snapshot\ndata: ${JSON.stringify({ snapshot, state, alerts: alerts.status() })}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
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
    console.log(`  обновление данных ЕИС: каждые ${Math.round(REFRESH_EVERY_MS / 60000)} мин. Ctrl+C — остановить`);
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
    if (ast.configured && ast.target) console.log('  команды бота: /list, /today, /week, /status, /refresh, /key, /topics, /on, /off, /help');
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
    setTimeout(() => trigger('запуск'), 1200);
  });
}

function shutdown(signal) {
  commands.stop();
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
