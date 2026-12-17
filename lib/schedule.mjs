// Расписание автоматической проверки ЕИС: каждые 30 минут, окно [08:00, 22:00) МСК.
//
// Здесь только чистая логика: время, планирование следующего запуска и переходы
// состояния после успеха/ошибки. Ни сети, ни таймеров, ни чтения файлов — сервер
// передаёт текущее время и состояние, а сохраняет результат сам. Поэтому все
// сценарии (до окна, слоты :00/:30, догон, повторы, границы 08:00/22:00, смена
// даты, рестарт) проверяются в tests/schedule.test.mjs без ожидания и без сети.
//
// Время считается строго по Москве: UTC+3 круглый год (с 2014 года перехода на
// летнее время в Москве нет). Часовой пояс компьютера/сервера на расчёт не влияет.
//
// Слоты идут с 08:00 до 21:30 включительно (28 запусков в сутки): ровно в 22:00
// окно закрывается, последний запуск был в 21:30. Ручные проверки работают всегда.

export const TIME_ZONE = 'Europe/Moscow';
export const INTERVAL_MIN = 30;
export const INTERVAL_MS = INTERVAL_MIN * 60 * 1000;
export const WINDOW_START = '08:00';
export const WINDOW_END = '22:00';
export const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;

// Пауза после обычной ошибки и паузы после блокировки ЕИС (как было раньше:
// каждая следующая попытка реже предыдущей).
export const RETRY_MS = 3 * 60 * 1000;
export const BLOCK_COOLDOWN_MIN = [30, 60, 120, 240];

// Файл в data/ (имя относительно DATA_DIR — его читает/пишет сервер через store).
export const SCHEDULE_STATE_FILE = 'schedule-state.json';

// Строка для журнала при старте сервера.
export const SCHEDULE_SUMMARY = 'обновление ЕИС: каждые 30 минут, 08:00–22:00 МСК';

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
const SLOTS_PER_DAY = Math.round((WINDOW_END_MINUTES - WINDOW_START_MINUTES) / INTERVAL_MIN);
const LAST_SLOT_MINUTES = WINDOW_END_MINUTES - INTERVAL_MIN;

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
export function moscowAt(dayKey, timeStr = WINDOW_START) {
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

// Окно автозапуска/повторов: [08:00, 22:00) МСК. Ровно 22:00 — уже вне окна.
export function isInWindow(ts = Date.now()) {
  const n = finiteNumber(ts, NaN);
  if (!Number.isFinite(n)) return false;
  const p = moscowParts(n);
  const minutes = p.hour * 60 + p.minute;
  return minutes >= WINDOW_START_MINUTES && minutes < WINDOW_END_MINUTES;
}

// Начало последнего слота, который уже наступил в московских сутках ts.
// В окне 08:00–22:00 это один из слотов :00/:30; после 22:00 — последний слот
// дня (21:30); до 08:00 — null (сегодня слотов ещё не было).
export function slotAtOrBefore(ts = Date.now()) {
  const n = finiteNumber(ts, NaN);
  if (!Number.isFinite(n)) return null;
  const day = moscowDayKey(n);
  const start = moscowAt(day, WINDOW_START);
  const last = moscowAt(day, WINDOW_END) - INTERVAL_MS;
  if (n < start) return null;
  if (n >= last) return last;
  return start + Math.floor((n - start) / INTERVAL_MS) * INTERVAL_MS;
}

// Следующий слот строго после ts. До 08:00 — сегодняшние 08:00; в окне — ближайшие
// :00/:30; после последнего слота (21:30) или после 22:00 — завтрашние 08:00.
export function nextScheduledSlot(ts = Date.now()) {
  const n = finiteNumber(ts, NaN);
  if (!Number.isFinite(n)) return null;
  const day = moscowDayKey(n);
  const start = moscowAt(day, WINDOW_START);
  const last = moscowAt(day, WINDOW_END) - INTERVAL_MS;
  if (n < start) return start;
  if (n >= last) return moscowAt(nextDayKey(day), WINDOW_START);
  const next = start + (Math.floor((n - start) / INTERVAL_MS) + 1) * INTERVAL_MS;
  return next <= last ? next : moscowAt(nextDayKey(day), WINDOW_START);
}

// Индекс слота в окне (0 = 08:00, 27 = 21:30) или null вне окна.
export function slotIndexAt(ts = Date.now()) {
  if (!isInWindow(ts)) return null;
  const slot = slotAtOrBefore(ts);
  if (slot === null) return null;
  return Math.round((slot - moscowAt(moscowDayKey(slot), WINDOW_START)) / INTERVAL_MS);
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

// ── Какой слот покрывает проверка ──────────────────────────────────────────────

// Слот (его начало, epoch ms), который обслуживает попытка, начатая/завершённая
// в окне. Берём ПОСЛЕДНИЙ слот, наступивший к моменту завершения: обычный скан
// 08:00 → 08:01:44 закрывает слот 08:00; скан 08:29 → 08:31 закрывает уже 08:30
// (незачем сразу после него запускать ещё один); скан, начатый в 21:59 и
// закончившийся после 22:00, закрывает последний слот 21:30.
// Вне окна (целиком до 08:00 или после 22:00) возвращает null.
export function coveredSlotAt({ startedAt, finishedAt } = {}) {
  const start = finiteNumber(startedAt, NaN);
  const fin = finiteNumber(finishedAt, NaN);
  if (!Number.isFinite(start) || !Number.isFinite(fin)) return null;
  if (isInWindow(fin)) return slotAtOrBefore(fin);
  if (isInWindow(start)) return moscowAt(moscowDayKey(start), WINDOW_END) - INTERVAL_MS;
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

// Время повтора: только внутри окна [08:00, 22:00) МСК. Если пауза уводит за
// 22:00 (или попытка была вне окна), повтора сегодня не будет — вернётся null.
// При серии блокировок пауза важнее получасовых слотов (см. planNextRun).
export function nextRetryAt({ finishedAt, blocked = false, retryStreak = 0 } = {}) {
  const fin = finiteNumber(finishedAt, NaN);
  if (!Number.isFinite(fin)) return null;
  const at = fin + retryDelayMs({ blocked, retryStreak });
  return isInWindow(at) ? at : null;
}

// ── Состояние расписания (data/schedule-state.json) ──────────────────────────

export function emptyScheduleState() {
  return {
    // Начало слота (ISO), который уже обслужен попыткой в окне (успешной или
    // неудачной). Именно по нему планировщик понимает, что догонять не надо.
    lastSlotAt: null,
    // Последняя успешная проверка (в том числе ручная вне окна) и её источник.
    lastScanAt: null,
    lastScanSource: null,
    // Последняя успешная автопроверка/повтор (вручную сюда не пишем).
    lastAutoScanAt: null,
    lastError: null,
    lastErrorAt: null,
    retryAt: null,
    retryStreak: 0,
    updatedAt: null,
  };
}

function isoOrNull(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function normalizeSource(value) {
  return value === 'auto' || value === 'retry' || value === 'manual' ? value : null;
}

function slotTimestampOrNull(value) {
  const iso = isoOrNull(value);
  if (!iso) return null;
  const t = Date.parse(iso);
  return slotAtOrBefore(t) === t ? iso : null;
}

// Приводит прочитанный с диска JSON к известному виду и отбрасывает то, что уже
// неактуально (например, повтор, который остался вчера). Ничего не бросает:
// испорченный файл состояния не должен мешать серверу запуститься.
// Старые поля дневного расписания (lastDailyScanAt и т.п.) читаются только для
// переноса последней успешной проверки в /status; расписание на них не опирается.
export function normalizeScheduleState(raw, now = Date.now()) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const nowMs = finiteNumber(now, Date.now());
  const base = emptyScheduleState();

  const lastSlotAt = slotTimestampOrNull(src.lastSlotAt);
  const lastAutoScanAt = isoOrNull(src.lastAutoScanAt);
  let lastScanAt = isoOrNull(src.lastScanAt);
  let lastScanSource = normalizeSource(src.lastScanSource);
  if (!lastScanAt) {
    // Мягкая миграция со старого состояния (до перехода на получасовые слоты).
    const legacyDaily = isoOrNull(src.lastDailyScanAt);
    if (legacyDaily) {
      lastScanAt = legacyDaily;
      lastScanSource = normalizeSource(src.lastDailyScanSource);
    } else if (lastAutoScanAt) {
      lastScanAt = lastAutoScanAt;
      lastScanSource = 'auto';
    }
  }
  if (!lastScanAt) lastScanSource = null;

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

  // Без текста ошибки нет и серии повторов — не даём «сиротским» полям влиять на
  // следующую проверку.
  if (!lastError) {
    retryAt = null;
    retryStreak = 0;
  }

  return {
    ...base,
    lastSlotAt,
    lastScanAt,
    lastScanSource,
    lastAutoScanAt,
    lastError,
    lastErrorAt,
    retryAt,
    retryStreak,
    updatedAt: isoOrNull(src.updatedAt),
  };
}

// Загрузка состояния: load — функция без аргументов, возвращающая разобранный JSON
// (или null). Ошибки загрузки не роняют сервер: считаем, что состояние пустое.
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
//   nextKind 'auto'  — плановая проверка в :00/:30 или догон пропущенного слота;
//   nextKind 'retry' — повтор после неудачной попытки (пауза ещё не вышла);
//   nextAt === now   — запускать нужно прямо сейчас (догон или пауза истекла).
// Правила:
//   • окно закрыто (до 08:00 или с 22:00) → ближайшие 08:00;
//   • серия блокировок ЕИС: пауза 30→60→120→240 мин важнее плановых слотов;
//     если она уходит за 22:00 — до утра ничего не запускаем;
//   • в окне текущий слот (последний наступивший :00/:30) ещё не обслужен →
//     догон сейчас;
//   • слот обслужен → ближайший будущий слот; обычный повтор (3 мин) успевает
//     раньше него — повтор; если повтор совпал/позже слота — плановый слот;
//   • в 21:30 обслужен последний слот, дальше — только завтра в 08:00.
export function planNextRun({ now = Date.now(), state = null } = {}) {
  const nowMs = finiteNumber(now, Date.now());
  const s = normalizeScheduleState(state, nowMs);
  const today = moscowDayKey(nowMs);
  const inWindow = isInWindow(nowMs);
  const slotAt = slotAtOrBefore(nowMs);
  const lastSlotMs = s.lastSlotAt ? Date.parse(s.lastSlotAt) : null;
  const slotHandled = slotAt !== null && lastSlotMs !== null && lastSlotMs >= slotAt;
  let nextAt;
  let nextKind;

  // Серия блокировок ЕИС: пауза важнее плановых слотов, пока она идёт (иначе
  // получасовые запуски обходили бы бэкофф 30→60→120→240 и продлевали блок).
  const blockCooldown = s.retryStreak > 0;
  const blockEndsToday = blockCooldown && s.retryAt === null
    && s.lastErrorAt !== null && moscowDayKey(Date.parse(s.lastErrorAt)) === today;

  if (!inWindow) {
    nextAt = nextScheduledSlot(nowMs);
    nextKind = 'auto';
  } else if (blockCooldown && s.retryAt !== null) {
    nextAt = s.retryAt > nowMs ? s.retryAt : nowMs;
    nextKind = 'retry';
  } else if (blockEndsToday) {
    // Пауза после блокировки уходит за 22:00 — сегодня больше не проверяем.
    nextAt = moscowAt(nextDayKey(today), WINDOW_START);
    nextKind = 'auto';
  } else if (!slotHandled) {
    // Текущий слот ещё никто не обслуживал — догоняем его сейчас (старт сервера,
    // пробуждение после сна, пропущенный таймер).
    nextAt = nowMs;
    nextKind = 'auto';
  } else {
    const nextSlot = nextScheduledSlot(nowMs);
    if (s.retryAt !== null && s.retryAt <= nowMs) {
      nextAt = nowMs;
      nextKind = 'retry';
    } else if (s.retryAt !== null && s.retryAt < nextSlot) {
      nextAt = s.retryAt;
      nextKind = 'retry';
    } else {
      // Обычный повтор не успевает раньше следующего слота (или совпал с ним):
      // плановый слот важнее — одна проверка в :00/:30, а не две подряд.
      nextAt = nextSlot;
      nextKind = 'auto';
    }
  }

  return {
    now: nowMs,
    today,
    inWindow,
    slotAt,
    slotHandled,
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

  // Любой успешный скан — в том числе ручной вне окна — снимает ошибку и повторы.
  next.lastScanAt = iso(fin);
  next.lastScanSource = k;
  next.lastError = null;
  next.lastErrorAt = null;
  next.retryAt = null;
  next.retryStreak = 0;
  if (automatic) next.lastAutoScanAt = iso(fin);

  const covered = coveredSlotAt({ startedAt: start, finishedAt: fin });
  if (covered !== null) {
    const prev = base.lastSlotAt ? Date.parse(base.lastSlotAt) : null;
    if (prev === null || covered > prev) next.lastSlotAt = iso(covered);
  }

  return next;
}

// Неудачное сканирование. kind: 'auto' | 'retry' | 'manual'.
//
// Повторы назначаются только внутри окна [08:00, 22:00). Каждая попытка в окне
// закрывает последний наступивший слот: неудачный автозапуск не вызывает
// немедленного «догона» того же слота — вместо этого работает пауза повтора.
// Ручная ошибка после уже обслуженного слота расписание не ломает (как и раньше).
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
  const k = normalizeKind(kind);
  const automatic = k !== 'manual';
  const base = normalizeScheduleState(state, nowMs);
  const next = { ...base, updatedAt: iso(nowMs) };

  const attemptInWindow = isInWindow(start) || isInWindow(fin);
  if (!attemptInWindow) return next;
  const covered = coveredSlotAt({ startedAt: start, finishedAt: fin });
  if (covered === null) return next;

  const prevSlotMs = base.lastSlotAt ? Date.parse(base.lastSlotAt) : null;
  const wasHandled = prevSlotMs !== null && prevSlotMs >= covered;
  if (!automatic && wasHandled) {
    // Ручная ошибка после уже обслуженного слота: не ставим повтор и не
    // перетираем последнюю ошибку расписания. Следующий слот всё равно придёт.
    return next;
  }

  if (prevSlotMs === null || covered > prevSlotMs) next.lastSlotAt = iso(covered);

  const streak = base.retryStreak || 0;
  const retryAt = nextRetryAt({ finishedAt: fin, blocked, retryStreak: streak });
  const text = error === null || error === undefined ? '' : String(error).trim();
  next.lastError = text ? text.slice(0, 500) : 'Ошибка обновления';
  next.lastErrorAt = iso(fin);
  next.retryAt = retryAt;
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
  const source = normalizeSource(s.lastScanSource);
  return {
    timeZone: TIME_ZONE,
    intervalMinutes: INTERVAL_MIN,
    windowStart: WINDOW_START,
    windowEnd: WINDOW_END,
    lastSlotAt: s.lastSlotAt || null,
    lastScanAt: s.lastScanAt || null,
    lastScanSource: source,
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
    if (plan.nextKind === 'retry') return 'сейчас — повтор проверки после ошибки';
    const slot = finiteNumber(plan.slotAt, NaN);
    if (Number.isFinite(slot) && nowMs - slot <= 60_000) return 'сейчас — проверка по расписанию';
    return 'сейчас — догоняющая проверка';
  }
  return formatMoscow(at) + ' МСК' + (plan.nextKind === 'retry' ? ' (повтор после ошибки)' : '');
}

// Экспорт для проверок/документации: сколько всего слотов в сутках.
export const SLOTS = SLOTS_PER_DAY;
export const LAST_SLOT = '21:30';
