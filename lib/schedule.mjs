// Расписание автоматической проверки ЕИС: 1 раз в сутки, окно [08:00, 20:00) МСК.
//
// Здесь только чистая логика: время, планирование следующего запуска и переходы
// состояния после успеха/ошибки. Ни сети, ни таймеров, ни чтения файлов — сервер
// передаёт текущее время и состояние, а сохраняет результат сам. Поэтому все
// сценарии (до окна, догон, повторы, границы 08:00/20:00, смена даты, рестарт)
// проверяются в tests/schedule.test.mjs без ожидания и без выхода в сеть.
//
// Время считается строго по Москве: UTC+3 круглый год (с 2014 года перехода на
// летнее время в Москве нет). Часовой пояс компьютера/сервера на расчёт не влияет.

export const TIME_ZONE = 'Europe/Moscow';
export const DAILY_AT = '08:00';
export const WINDOW_START = '08:00';
export const WINDOW_END = '20:00';
export const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;

// Пауза после обычной ошибки и паузы после блокировки ЕИС (как было раньше:
// каждая следующая попытка реже предыдущей).
export const RETRY_MS = 3 * 60 * 1000;
export const BLOCK_COOLDOWN_MIN = [30, 60, 120, 240];

// Файл в data/ (имя относительно DATA_DIR — его читает/пишет сервер через store).
export const SCHEDULE_STATE_FILE = 'schedule-state.json';

// Строка для журнала при старте сервера.
export const SCHEDULE_SUMMARY = 'обновление ЕИС: 1 раз в сутки, 08:00–20:00 МСК (автозапуск в 08:00)';

const HHMM_RE = /^(\d{1,2}):(\d{2})$/;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function parseTimeOfDay(hhmm) {
  const m = HHMM_RE.exec(String(hhmm));
  if (!m) throw new Error('некорректное время: ' + hhmm);
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) throw new Error('некорректное время: ' + hhmm);
  return { hour, minute, minutes: hour * 60 + minute };
}

const WINDOW_START_MINUTES = parseTimeOfDay(WINDOW_START).minutes;
const WINDOW_END_MINUTES = parseTimeOfDay(WINDOW_END).minutes;

function finiteNumber(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// ── Время по Москве ───────────────────────────────────────────────────────────

// Календарные части московского времени. Сдвиг фиксированный (UTC+3), поэтому
// результат одинаков на любом хосте, в каком бы поясе он ни работал.
export function moscowParts(ts = Date.now()) {
  const n = finiteNumber(ts, Date.now());
  const d = new Date(n + MSK_OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    ms: d.getUTCMilliseconds(),
  };
}

// Ключ московского дня 'ГГГГ-ММ-ДД' — им сравниваем «сегодня» и «вчера».
export function moscowDayKey(ts = Date.now()) {
  const p = moscowParts(ts);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

export function isDayKey(value) {
  if (typeof value !== 'string') return false;
  const m = DAY_RE.exec(value);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const check = new Date(Date.UTC(y, mo - 1, d));
  return check.getUTCFullYear() === y && check.getUTCMonth() === mo - 1 && check.getUTCDate() === d;
}

// Московские дата+время → epoch ms. Например, moscowAt('2026-12-17', '08:00')
// даёт 2026-12-17T05:00:00.000Z. Дата и время задаются по московскому календарю.
export function moscowAt(dayKey, timeStr = DAILY_AT) {
  if (!isDayKey(dayKey)) throw new Error('некорректная дата: ' + dayKey);
  const t = parseTimeOfDay(timeStr);
  const [y, mo, d] = dayKey.split('-').map(Number);
  return Date.UTC(y, mo - 1, d, t.hour, t.minute, 0, 0) - MSK_OFFSET_MS;
}

// Следующий календарный день по московскому календарю.
export function nextDayKey(dayKey) {
  if (!isDayKey(dayKey)) throw new Error('некорректная дата: ' + dayKey);
  const [y, mo, d] = dayKey.split('-').map(Number);
  const next = new Date(Date.UTC(y, mo - 1, d + 1));
  return `${next.getUTCFullYear()}-${pad2(next.getUTCMonth() + 1)}-${pad2(next.getUTCDate())}`;
}

// Начало и конец московских суток (00:00 и 00:00 следующего дня).
export function moscowDayBounds(ts = Date.now()) {
  const day = moscowDayKey(ts);
  const start = moscowAt(day, '00:00');
  return { day, start, end: start + DAY_MS };
}

// Границы окна автозапуска для московских суток, в которые попадает ts.
export function windowBounds(ts = Date.now()) {
  const day = moscowDayKey(ts);
  return {
    day,
    start: moscowAt(day, WINDOW_START),
    end: moscowAt(day, WINDOW_END),
  };
}

// Окно автозапуска/повторов: [08:00, 20:00) МСК. Ровно 20:00 — уже вне окна.
export function isInWindow(ts = Date.now()) {
  const n = finiteNumber(ts, NaN);
  if (!Number.isFinite(n)) return false;
  const p = moscowParts(n);
  const minutes = p.hour * 60 + p.minute;
  return minutes >= WINDOW_START_MINUTES && minutes < WINDOW_END_MINUTES;
}

// Ближайшие 08:00 строго после now: сегодня, если 08:00 ещё не наступило, иначе
// завтра. Для «догона» в окне этот помощник не используется — там запуск сейчас.
export function nextDailyAt(now = Date.now()) {
  const n = finiteNumber(now, Date.now());
  const today = moscowDayKey(n);
  const at = moscowAt(today, DAILY_AT);
  return n < at ? at : moscowAt(nextDayKey(today), DAILY_AT);
}

// '17.12.2026 08:00' — для журнала и /health (читается человеком).
export function formatMoscow(ts = Date.now()) {
  const p = moscowParts(ts);
  return `${pad2(p.day)}.${pad2(p.month)}.${p.year} ${pad2(p.hour)}:${pad2(p.minute)}`;
}

// '08:00:05' — время для строк журнала сервера (всегда по Москве).
export function moscowClock(ts = Date.now()) {
  const p = moscowParts(ts);
  return `${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
}

// ── Засчитывается ли проверка как дневная ─────────────────────────────────────

// Успешное сканирование (в том числе ручное) засчитывается, если оно начато или
// завершено в окне [08:00, 20:00) МСК. Сканирование вне окна (например, ручное в
// 07:00 или в 21:00) расписание не сдвигает.
export function countsAsDailyCheck({ startedAt, finishedAt } = {}) {
  return isInWindow(startedAt) || isInWindow(finishedAt);
}

// Московский день, за который засчитывается проверка (или null).
export function dailyCheckDay({ startedAt, finishedAt } = {}) {
  if (isInWindow(startedAt)) return moscowDayKey(startedAt);
  if (isInWindow(finishedAt)) return moscowDayKey(finishedAt);
  return null;
}

// ── Паузы и повторы ───────────────────────────────────────────────────────────

// Пауза до следующей попытки: 3 мин после обычной ошибки; после блокировки ЕИС —
// 30, 60, 120, 240 мин по счётчику подряд идущих блокировок (как было раньше).
export function retryDelayMs({ blocked = false, retryStreak = 0 } = {}) {
  if (!blocked) return RETRY_MS;
  const streak = Math.max(0, Math.floor(finiteNumber(retryStreak, 0)));
  const idx = Math.min(streak, BLOCK_COOLDOWN_MIN.length - 1);
  return BLOCK_COOLDOWN_MIN[idx] * 60_000;
}

// Время повтора: только внутри окна [08:00, 20:00) МСК. Если пауза уводит за
// 20:00 (или попытка была вне окна), повтора сегодня не будет — вернётся null.
export function nextRetryAt({ finishedAt, blocked = false, retryStreak = 0 } = {}) {
  const fin = finiteNumber(finishedAt, NaN);
  if (!Number.isFinite(fin)) return null;
  const at = fin + retryDelayMs({ blocked, retryStreak });
  return isInWindow(at) ? at : null;
}

// ── Состояние расписания (data/schedule-state.json) ──────────────────────────

export function emptyScheduleState() {
  return {
    lastDailyScanAt: null,
    lastDailyScanSource: null,
    lastDailyScanDay: null,
    lastAutoScanAt: null,
    lastError: null,
    lastErrorAt: null,
    retryAt: null,
    retryStreak: 0,
    // Московский день, на который повторы уже исчерпаны (пауза уводит за 20:00
    // или попытка закончилась после окна): до конца дня автозапусков больше нет,
    // следующий — завтра в 08:00. Не даёт «догону» сработать сразу после ошибки.
    exhaustedDay: null,
    updatedAt: null,
  };
}

function isoOrNull(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// Приводит прочитанный с диска JSON к известному виду и отбрасывает то, что уже
// неактуально (например, повтор, который остался вчера). Ничего не бросает:
// испорченный файл состояния не должен мешать серверу запуститься.
export function normalizeScheduleState(raw, now = Date.now()) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const nowMs = finiteNumber(now, Date.now());
  const base = emptyScheduleState();

  const lastDailyScanAt = isoOrNull(src.lastDailyScanAt);
  let lastDailyScanDay = isDayKey(src.lastDailyScanDay) ? src.lastDailyScanDay : null;
  if (!lastDailyScanAt) {
    lastDailyScanDay = null;
  } else if (!lastDailyScanDay) {
    // Старый/урезанный файл без ключа дня: выводим день из московского времени.
    lastDailyScanDay = moscowDayKey(Date.parse(lastDailyScanAt));
  }
  const sourceOk = src.lastDailyScanSource === 'auto' || src.lastDailyScanSource === 'manual';
  const lastDailyScanSource = lastDailyScanAt && sourceOk ? src.lastDailyScanSource : null;

  const lastAutoScanAt = isoOrNull(src.lastAutoScanAt);
  const rawError = typeof src.lastError === 'string' ? src.lastError.trim() : '';
  const lastError = rawError ? rawError.slice(0, 500) : null;
  const lastErrorAt = isoOrNull(src.lastErrorAt);

  let retryStreak = Math.max(0, Math.floor(finiteNumber(src.retryStreak, 0)));
  retryStreak = Math.min(retryStreak, 100);

  let retryAt = finiteNumber(src.retryAt, null);
  if (retryAt !== null && retryAt > 0) {
    // Повтор имеет смысл только в тот же московский день и пока открыто окно:
    // иначе после рестарта он бы «догонял» вчерашнюю ошибку.
    const valid = isInWindow(nowMs) && isInWindow(retryAt) && moscowDayKey(retryAt) === moscowDayKey(nowMs);
    if (!valid) retryAt = null;
  } else {
    retryAt = null;
  }

  // День «повторов больше нет» актуален только в тот же день, пока открыто окно,
  // и только вместе с ошибкой; на следующий день догон снова разрешён.
  let exhaustedDay = isDayKey(src.exhaustedDay) ? src.exhaustedDay : null;
  if (exhaustedDay !== null) {
    const valid = !!lastError && retryAt === null && isInWindow(nowMs) && exhaustedDay === moscowDayKey(nowMs);
    if (!valid) exhaustedDay = null;
  }

  // Без текста ошибки нет и серии повторов — не даём «сиротским» полям влиять на
  // следующую дневную проверку.
  if (!lastError) {
    retryAt = null;
    retryStreak = 0;
    exhaustedDay = null;
  }

  return {
    ...base,
    lastDailyScanAt,
    lastDailyScanSource,
    lastDailyScanDay,
    lastAutoScanAt,
    lastError,
    lastErrorAt,
    retryAt,
    retryStreak,
    exhaustedDay,
    updatedAt: isoOrNull(src.updatedAt),
  };
}

// Загрузка состояния: load — функция без аргументов, возвращающая разобранный JSON
// (или null). Ошибки загрузки не роняют сервер: считаем, что дневной проверки не было.
export function loadScheduleState(load, now = Date.now()) {
  let raw = null;
  try {
    raw = typeof load === 'function' ? load() : null;
  } catch {
    raw = null;
  }
  return normalizeScheduleState(raw, now);
}

// ── План следующего автозапуска ──────────────────────────────────────────────

// Чистый расчёт: когда и какого вида должен быть следующий автозапуск/повтор.
//   nextKind 'auto'  — плановый запуск в 08:00 или догон в окне;
//   nextKind 'retry' — повтор после неудачной попытки (пауза ещё не вышла);
//   nextAt === now   — запускать нужно прямо сейчас (догон или пауза истекла).
// Правила:
//   • сегодняшняя дневная проверка уже засчитана → завтра 08:00;
//   • до 08:00 → сегодня 08:00; после 20:00 → завтра 08:00;
//   • в окне и проверки не было → догон сейчас (или ожидание назначенного повтора).
export function planNextRun({ now = Date.now(), state = null } = {}) {
  const nowMs = finiteNumber(now, Date.now());
  const s = normalizeScheduleState(state, nowMs);
  const today = moscowDayKey(nowMs);
  const inWindow = isInWindow(nowMs);
  const dailyDone = !!s.lastDailyScanDay && s.lastDailyScanDay === today;
  let nextAt;
  let nextKind;

  if (dailyDone) {
    // Успешная проверка уже была — следующий автозапуск завтра в 08:00.
    nextAt = moscowAt(nextDayKey(today), DAILY_AT);
    nextKind = 'auto';
  } else if (!inWindow) {
    const beforeDaily = nowMs < moscowAt(today, DAILY_AT);
    nextAt = beforeDaily ? moscowAt(today, DAILY_AT) : moscowAt(nextDayKey(today), DAILY_AT);
    nextKind = 'auto';
  } else if (s.retryAt !== null) {
    nextKind = 'retry';
    nextAt = s.retryAt > nowMs ? s.retryAt : nowMs;
  } else if (s.exhaustedDay === today) {
    // Пауза после ошибки уводит за 20:00 (или попытка закончилась после окна):
    // сегодня повторов больше нет, даже если сервер перезапустили в окне.
    nextAt = moscowAt(nextDayKey(today), DAILY_AT);
    nextKind = 'auto';
  } else {
    // Окно открыто, дневной проверки ещё не было — догоняющий автозапуск сейчас.
    nextKind = 'auto';
    nextAt = nowMs;
  }

  return {
    now: nowMs,
    today,
    inWindow,
    dailyDone,
    nextAt,
    nextKind,
    retrying: nextKind === 'retry',
    due: nextAt <= nowMs,
    lastError: s.lastError,
  };
}

// ── Переходы после сканирования ──────────────────────────────────────────────

function iso(ts) {
  return new Date(ts).toISOString();
}

function normalizeKind(kind) {
  return kind === 'auto' || kind === 'retry' ? kind : 'manual';
}

// Успешное сканирование. kind: 'auto' | 'retry' (автоматические) | 'manual'.
// Возвращает новое состояние; исходное не меняется.
export function applyScheduleSuccess(state, { now = Date.now(), startedAt, finishedAt, kind = 'manual' } = {}) {
  const nowMs = finiteNumber(now, Date.now());
  const fin = finiteNumber(finishedAt, nowMs);
  const start = finiteNumber(startedAt, fin);
  const k = normalizeKind(kind);
  const automatic = k !== 'manual';
  const base = normalizeScheduleState(state, nowMs);
  const next = { ...base, updatedAt: iso(nowMs) };

  if (automatic) next.lastAutoScanAt = iso(fin);

  // Любой успешный скан — в том числе ручной вне окна — прекращает серию ошибок
  // и снимает повторы: в /status не должна висеть ошибка после удачной проверки.
  next.lastError = null;
  next.lastErrorAt = null;
  next.retryAt = null;
  next.retryStreak = 0;
  next.exhaustedDay = null;

  // Дневной факт обновляем, только если проверка начата или завершена в окне.
  if (countsAsDailyCheck({ startedAt: start, finishedAt: fin })) {
    next.lastDailyScanAt = iso(fin);
    next.lastDailyScanSource = automatic ? 'auto' : 'manual';
    next.lastDailyScanDay = dailyCheckDay({ startedAt: start, finishedAt: fin });
  }

  return next;
}

// Неудачное сканирование. kind: 'auto' | 'retry' | 'manual'.
//
// Повторы назначаются, только если сегодняшняя дневная проверка ещё не сделана и
// сама попытка шла в окне (начата или завершена в [08:00, 20:00)). Вне окна
// расписание не трогаем: следующий запуск и так будет в 08:00.
export function applyScheduleFailure(state, {
  now = Date.now(),
  startedAt,
  finishedAt,
  kind = 'manual',
  blocked = false,
  error = null,
} = {}) {
  const nowMs = finiteNumber(now, Date.now());
  const fin = finiteNumber(finishedAt, nowMs);
  const start = finiteNumber(startedAt, fin);
  const base = normalizeScheduleState(state, nowMs);
  const next = { ...base, updatedAt: iso(nowMs) };

  const failureDay = moscowDayKey(fin);
  const dailyDone = !!base.lastDailyScanDay && base.lastDailyScanDay === failureDay;
  const attemptInWindow = isInWindow(start) || isInWindow(fin);
  if (dailyDone || !attemptInWindow) {
    // Дневная проверка уже есть (ручная ошибка после неё расписание не ломает)
    // либо попытка целиком вне окна — повтор не нужен.
    return next;
  }

  const streak = base.retryStreak || 0;
  const retryAt = nextRetryAt({ finishedAt: fin, blocked, retryStreak: streak });
  const text = error === null || error === undefined ? '' : String(error).trim();

  // День, за который попытка шла в окне: если скан начался до полуночи, а упал
  // уже после (например, 19:58 → 00:03), «повторов сегодня нет» должно относиться
  // к дню начала, а не к следующему дню — иначе утром 18-го догон был бы пропущен.
  const windowDay = isInWindow(start) ? moscowDayKey(start) : failureDay;
  next.lastError = text ? text.slice(0, 500) : 'Ошибка обновления';
  next.lastErrorAt = iso(fin);
  next.retryAt = retryAt;
  // Если пауза уже не помещается в сегодняшнее окно — на сегодня повторов нет.
  next.exhaustedDay = retryAt === null ? windowDay : null;
  // Счётчик подряд идущих блокировок растёт только на BLOCKED и сбрасывается
  // успехом — как в прежней логике blockStreak.
  next.retryStreak = blocked ? Math.min(streak + 1, 100) : streak;
  return next;
}

// ── Объект schedule для /status, /health и страницы ──────────────────────────

// Строго согласованный набор полей. nextAt — то же значение, что state.nextRefreshAt
// (сервер передаёт его сюда же и обнуляет на время сканирования).
export function scheduleView({
  state = null,
  nextAt = null,
  nextKind = null,
  refreshing = false,
} = {}) {
  const s = state && typeof state === 'object' ? state : {};
  const atRaw = finiteNumber(nextAt, null);
  const at = refreshing || atRaw === null || atRaw <= 0 ? null : atRaw;
  let kind = null;
  if (at !== null && (nextKind === 'auto' || nextKind === 'retry')) kind = nextKind;
  const source = s.lastDailyScanSource === 'auto' || s.lastDailyScanSource === 'manual'
    ? s.lastDailyScanSource
    : null;
  return {
    timeZone: TIME_ZONE,
    dailyAt: DAILY_AT,
    windowStart: WINDOW_START,
    windowEnd: WINDOW_END,
    lastDailyScanAt: s.lastDailyScanAt || null,
    lastDailyScanSource: source,
    lastAutoScanAt: s.lastAutoScanAt || null,
    nextAt: at,
    nextKind: kind,
    retrying: kind === 'retry',
    lastError: s.lastError || null,
  };
}

// Человеческая подпись следующего запуска для журнала.
export function describeNextRun(plan, { now = Date.now() } = {}) {
  if (!plan || !Number.isFinite(Number(plan.nextAt))) return 'не запланировано';
  const nowMs = finiteNumber(now, Date.now());
  const at = Number(plan.nextAt);
  if (at <= nowMs) {
    return plan.nextKind === 'retry'
      ? 'сейчас — повтор проверки после ошибки'
      : 'сейчас — догоняющая проверка за сегодня';
  }
  return formatMoscow(at) + ' МСК' + (plan.nextKind === 'retry' ? ' (повтор после ошибки)' : '');
}
