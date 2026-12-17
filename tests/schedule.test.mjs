// Проверки расписания автопроверки ЕИС: каждые 30 минут, 08:00–22:00 МСК.
// Без сети и без ожидания таймеров: время передаётся параметром now, поэтому все
// сценарии (до окна, слоты :00/:30, догон, повторы, границы 08:00/22:00, полночь,
// рестарт) проверяются мгновенно. Часовой пояс хоста проверяется отдельными процессами.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  TIME_ZONE, INTERVAL_MIN, INTERVAL_MS, WINDOW_START, WINDOW_END, MSK_OFFSET_MS, DAY_MS,
  RETRY_MS, BLOCK_COOLDOWN_MIN, SCHEDULE_STATE_FILE, SCHEDULE_SUMMARY, SLOTS, LAST_SLOT,
  moscowParts, moscowDayKey, moscowAt, nextDayKey, moscowDayBounds, windowBounds,
  isInWindow, slotAtOrBefore, nextScheduledSlot, slotIndexAt, formatMoscow, moscowClock,
  coveredSlotAt, retryDelayMs, nextRetryAt,
  emptyScheduleState, normalizeScheduleState, loadScheduleState,
  planNextRun, applyScheduleSuccess, applyScheduleFailure, scheduleView, describeNextRun,
} from '../lib/schedule.mjs';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') await r;
    passed++;
    console.log('  ok   ' + name);
  } catch (e) {
    failed++;
    console.log('  FAIL ' + name + '\n       ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e));
  }
}

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ISO = ts => new Date(ts).toISOString();

// 17 декабря 2026 года по Москве (UTC+3): msk(17, 8) = 2026-12-17T05:00:00Z.
// Отрицательные часы в Date.UTC допустимы, поэтому msk(18, 0) — это ещё 17-е по UTC.
function msk(day, hour, minute = 0, second = 0, ms = 0) {
  return Date.UTC(2026, 11, day, hour - 3, minute, second, ms);
}
const STEP = INTERVAL_MS;
const slot = (day, hour, minute = 0) => msk(day, hour, minute);

function fakeStore(initial = null) {
  let value = initial ? JSON.parse(JSON.stringify(initial)) : null;
  return {
    load: () => (value ? JSON.parse(JSON.stringify(value)) : null),
    save: v => { value = JSON.parse(JSON.stringify(v)); },
    get value() { return value ? JSON.parse(JSON.stringify(value)) : null; },
  };
}

function succeeded(state, { startedAt, finishedAt, kind = 'auto' }) {
  return applyScheduleSuccess(state, { now: finishedAt, startedAt, finishedAt, kind });
}

function failScan(state, { startedAt, finishedAt, kind = 'auto', blocked = false, error = 'Ошибка сети' }) {
  return applyScheduleFailure(state, { now: finishedAt, startedAt, finishedAt, kind, blocked, error });
}

// ── Время по Москве ──────────────────────────────────────────────────────────

await test('Москва — фиксированный UTC+3: время считается без оглядки на пояс хоста', () => {
  assert.equal(TIME_ZONE, 'Europe/Moscow');
  assert.equal(MSK_OFFSET_MS, 3 * 60 * 60 * 1000);
  assert.equal(moscowAt('2026-12-17', '08:00'), Date.UTC(2026, 11, 17, 5, 0, 0));
  assert.equal(moscowAt('2026-12-17', '22:00'), Date.UTC(2026, 11, 17, 19, 0, 0));
  assert.equal(moscowAt('2026-12-17', '00:00'), Date.UTC(2026, 11, 16, 21, 0, 0));
  assert.equal(moscowDayKey(Date.UTC(2026, 11, 16, 21, 30)), '2026-12-17', '00:30 МСК 17-го — ещё 16-е по UTC');
  const p = moscowParts(msk(17, 7, 5, 3, 250));
  assert.deepEqual(
    { y: p.year, mo: p.month, d: p.day, h: p.hour, mi: p.minute, s: p.second, ms: p.ms },
    { y: 2026, mo: 12, d: 17, h: 7, mi: 5, s: 3, ms: 250 },
  );
  assert.equal(formatMoscow(msk(17, 8, 5)), '17.12.2026 08:05');
  assert.equal(moscowClock(msk(17, 8, 5, 9)), '08:05:09');
  assert.equal(nextDayKey('2026-12-17'), '2026-12-18');
  assert.equal(nextDayKey('2026-12-31'), '2027-01-01');
  assert.equal(nextDayKey('2028-02-28'), '2028-02-29');
  assert.equal(windowBounds(msk(17, 10)).start, msk(17, 8));
  assert.equal(windowBounds(msk(17, 10)).end, msk(17, 22));
  assert.equal(moscowDayBounds(msk(17, 10)).start, msk(17, 0));
  assert.equal(moscowDayBounds(msk(17, 10)).end, msk(18, 0));
  assert.throws(() => moscowAt('17.12.2026', '08:00'), /дата/);
  assert.throws(() => nextDayKey('2026-13-40'), /дата/);
});

await test('Окно автозапуска — [08:00, 22:00) МСК: 08:00 уже внутри, 22:00 уже снаружи', () => {
  assert.equal(isInWindow(msk(17, 7, 59, 59, 999)), false);
  assert.equal(isInWindow(msk(17, 8, 0, 0, 0)), true);
  assert.equal(isInWindow(msk(17, 10, 0, 0, 0)), true);
  assert.equal(isInWindow(msk(17, 21, 59, 59, 999)), true);
  assert.equal(isInWindow(msk(17, 22, 0, 0, 0)), false);
  assert.equal(isInWindow(msk(17, 23, 59, 59, 999)), false);
  assert.equal(isInWindow(msk(18, 0, 0, 0, 0)), false);
  assert.equal(isInWindow(Number.NaN), false);
  assert.equal(isInWindow(null), false);
});

await test('Слоты — каждые 30 минут: 08:00, 08:30, …, 21:30 (28 запусков)', () => {
  assert.equal(INTERVAL_MIN, 30);
  assert.equal(INTERVAL_MS, 30 * 60_000);
  assert.equal(SLOTS, 28);
  assert.equal(LAST_SLOT, '21:30');
  const start = msk(17, 8);
  for (let i = 0; i < SLOTS; i++) {
    const t = start + i * STEP;
    assert.equal(slotAtOrBefore(t), t, 'слот ' + i);
    assert.equal(slotAtOrBefore(t + STEP - 1), t, 'середина слота ' + i);
    assert.equal(nextScheduledSlot(t), i === SLOTS - 1 ? msk(18, 8) : t + STEP, 'следующий после ' + i);
    assert.equal(slotIndexAt(t), i);
    assert.equal(isInWindow(t), true);
  }
  assert.equal(slotAtOrBefore(msk(17, 7, 59, 59, 999)), null);
  assert.equal(slotAtOrBefore(msk(17, 21, 59, 59, 999)), msk(17, 21, 30));
  assert.equal(slotAtOrBefore(msk(17, 22, 0, 0, 0)), msk(17, 21, 30));
  assert.equal(nextScheduledSlot(msk(17, 7, 59, 59, 999)), msk(17, 8));
  assert.equal(nextScheduledSlot(msk(17, 21, 30, 0, 0)), msk(18, 8));
  assert.equal(nextScheduledSlot(msk(17, 21, 59, 59, 999)), msk(18, 8));
  assert.equal(nextScheduledSlot(msk(17, 22, 0, 0, 0)), msk(18, 8));
  assert.equal(slotIndexAt(msk(17, 21, 30)), 27);
  assert.equal(slotIndexAt(msk(17, 22, 0)), null, '22:00 уже не даёт сегодняшнего индекса');
  assert.equal(msk(17, 21, 30) + 30 * 60_000, msk(17, 22));
});

await test('coveredSlotAt: проверка закрывает последний наступивший слот', () => {
  assert.equal(coveredSlotAt({ startedAt: msk(17, 8), finishedAt: msk(17, 8, 1, 44) }), msk(17, 8));
  assert.equal(coveredSlotAt({ startedAt: msk(17, 8, 29), finishedAt: msk(17, 8, 31) }), msk(17, 8, 30), 'скан через :30 закрывает уже 08:30');
  assert.equal(coveredSlotAt({ startedAt: msk(17, 8), finishedAt: msk(17, 8, 31) }), msk(17, 8, 30));
  assert.equal(coveredSlotAt({ startedAt: msk(17, 7, 50), finishedAt: msk(17, 8, 10) }), msk(17, 8), 'начат до окна, закончен в окне');
  assert.equal(coveredSlotAt({ startedAt: msk(17, 21, 59), finishedAt: msk(17, 22, 5) }), msk(17, 21, 30), 'начат в 21:59, закончен после 22:00');
  assert.equal(coveredSlotAt({ startedAt: msk(17, 21, 59), finishedAt: msk(18, 0, 5) }), msk(17, 21, 30), 'переход через полночь');
  assert.equal(coveredSlotAt({ startedAt: msk(17, 7), finishedAt: msk(17, 7, 30) }), null, 'целиком до окна');
  assert.equal(coveredSlotAt({ startedAt: msk(17, 22, 5), finishedAt: msk(17, 22, 10) }), null, 'целиком после окна');
  assert.equal(coveredSlotAt({}), null);
});

// ── Паузы ────────────────────────────────────────────────────────────────────

await test('Паузы повторов: 3 мин; при блокировке ЕИС — 30/60/120/240 мин', () => {
  assert.equal(RETRY_MS, 3 * 60_000);
  assert.deepEqual(BLOCK_COOLDOWN_MIN, [30, 60, 120, 240]);
  assert.equal(retryDelayMs({}), 3 * 60_000);
  assert.equal(retryDelayMs({ blocked: true, retryStreak: 0 }), 30 * 60_000);
  assert.equal(retryDelayMs({ blocked: true, retryStreak: 1 }), 60 * 60_000);
  assert.equal(retryDelayMs({ blocked: true, retryStreak: 2 }), 120 * 60_000);
  assert.equal(retryDelayMs({ blocked: true, retryStreak: 3 }), 240 * 60_000);
  assert.equal(retryDelayMs({ blocked: true, retryStreak: 9 }), 240 * 60_000);
  assert.equal(nextRetryAt({ finishedAt: msk(17, 8), retryStreak: 0 }), msk(17, 8, 3));
  assert.equal(nextRetryAt({ finishedAt: msk(17, 21, 57), retryStreak: 0 }), null, 'ровно 22:00 — уже вне окна');
  assert.equal(nextRetryAt({ finishedAt: msk(17, 21, 56, 59, 999), retryStreak: 0 }), msk(17, 21, 59, 59, 999));
  assert.equal(nextRetryAt({ finishedAt: msk(17, 21, 30), blocked: true, retryStreak: 0 }), null);
  assert.equal(nextRetryAt({ finishedAt: msk(17, 21, 29, 59, 999), blocked: true, retryStreak: 0 }), msk(17, 21, 59, 59, 999));
});

// ── План следующего запуска ──────────────────────────────────────────────────

await test('До 08:00 МСК — ждём 08:00, а не сканируем сразу', () => {
  const now = msk(17, 7, 5);
  const plan = planNextRun({ now, state: emptyScheduleState() });
  assert.equal(plan.nextAt, msk(17, 8));
  assert.equal(plan.nextKind, 'auto');
  assert.equal(plan.due, false);
  assert.equal(plan.retrying, false);
  assert.equal(plan.inWindow, false);
  assert.equal(plan.slotAt, null);
  assert.equal(plan.slotHandled, false);
  assert.equal(describeNextRun(plan, { now }), '17.12.2026 08:00 МСК');
  const view = scheduleView({ state: emptyScheduleState(), nextAt: plan.nextAt, nextKind: plan.nextKind });
  assert.equal(view.nextAt, plan.nextAt);
  assert.equal(view.nextKind, 'auto');
  assert.equal(view.retrying, false);
  assert.equal(planNextRun({ now: msk(17, 7, 59, 59, 999), state: emptyScheduleState() }).nextAt, msk(17, 8));
});

await test('В окне необслуженный слот — догон сейчас: 08:00, днём и в 21:59', () => {
  for (const now of [msk(17, 8), msk(17, 10, 15), msk(17, 21, 59, 59, 999)]) {
    const plan = planNextRun({ now, state: emptyScheduleState() });
    assert.equal(plan.inWindow, true, formatMoscow(now));
    assert.equal(plan.due, true, 'должен запускаться сейчас: ' + formatMoscow(now));
    assert.equal(plan.nextAt, now);
    assert.equal(plan.nextKind, 'auto');
    assert.equal(plan.retrying, false);
    assert.equal(plan.slotHandled, false);
    assert.equal(plan.slotAt, slotAtOrBefore(now));
  }
  assert.equal(describeNextRun(planNextRun({ now: msk(17, 8), state: emptyScheduleState() }), { now: msk(17, 8) }), 'сейчас — проверка по расписанию');
  assert.equal(describeNextRun(planNextRun({ now: msk(17, 8, 0, 30), state: emptyScheduleState() }), { now: msk(17, 8, 0, 30) }), 'сейчас — проверка по расписанию');
  assert.equal(describeNextRun(planNextRun({ now: msk(17, 8, 2), state: emptyScheduleState() }), { now: msk(17, 8, 2) }), 'сейчас — догоняющая проверка');
  assert.equal(describeNextRun(planNextRun({ now: msk(17, 10, 15), state: emptyScheduleState() }), { now: msk(17, 10, 15) }), 'сейчас — догоняющая проверка');
});

await test('После 22:00 МСК — только завтра в 08:00; ночного догона нет', () => {
  for (const now of [msk(17, 22), msk(17, 22, 0, 1), msk(17, 23, 59, 59, 999)]) {
    const plan = planNextRun({ now, state: emptyScheduleState() });
    assert.equal(plan.nextAt, msk(18, 8), formatMoscow(now));
    assert.equal(plan.nextKind, 'auto');
    assert.equal(plan.due, false);
    assert.equal(plan.inWindow, false);
  }
  assert.equal(describeNextRun(planNextRun({ now: msk(17, 22), state: emptyScheduleState() }), { now: msk(17, 22) }), '18.12.2026 08:00 МСК');
  // Пропущенный слот 21:30 после закрытия окна уже не догоняется.
  const missed = planNextRun({ now: msk(17, 22, 5), state: emptyScheduleState() });
  assert.equal(missed.nextAt, msk(18, 8));
  assert.equal(missed.due, false);
  // 00:30 — уже следующие сутки, до открытия ещё ждём 08:00.
  assert.equal(planNextRun({ now: msk(18, 0, 30), state: emptyScheduleState() }).nextAt, msk(18, 8));
});

await test('Полночь, выходные и Новый год: план не съезжает на вчера', () => {
  assert.equal(moscowDayKey(msk(17, 23, 59, 59, 999)), '2026-12-17');
  assert.equal(moscowDayKey(msk(18, 0, 0, 0, 0)), '2026-12-18');
  const late = planNextRun({ now: msk(17, 23, 59, 59, 999), state: emptyScheduleState() });
  const early = planNextRun({ now: msk(18, 0, 0, 1), state: emptyScheduleState() });
  assert.equal(late.nextAt, msk(18, 8));
  assert.equal(early.nextAt, msk(18, 8));
  assert.equal(early.nextAt, late.nextAt);
  // Вчерашний успех (слот 21:30) не закрывает сегодняшний 08:00.
  const yesterday = succeeded(emptyScheduleState(), { startedAt: msk(16, 21, 30), finishedAt: msk(16, 21, 31), kind: 'auto' });
  assert.equal(planNextRun({ now: msk(17, 7, 30), state: yesterday }).nextAt, msk(17, 8));
  assert.equal(planNextRun({ now: msk(17, 8), state: yesterday }).due, true);
  // Суббота и воскресенье — обычные рабочие дни расписания.
  assert.equal(planNextRun({ now: msk(19, 7), state: emptyScheduleState() }).nextAt, msk(19, 8));
  const sat = succeeded(emptyScheduleState(), { startedAt: msk(19, 8), finishedAt: msk(19, 8, 2), kind: 'auto' });
  assert.equal(planNextRun({ now: msk(19, 8, 29, 59, 999), state: sat }).nextAt, msk(19, 8, 30));
  assert.equal(planNextRun({ now: msk(19, 8, 30), state: sat }).due, true);
  const satLate = succeeded(emptyScheduleState(), { startedAt: msk(19, 21, 30), finishedAt: msk(19, 21, 31), kind: 'auto' });
  assert.equal(planNextRun({ now: msk(19, 21, 35), state: satLate }).nextAt, msk(20, 8));
  assert.equal(planNextRun({ now: msk(20, 7), state: satLate }).nextAt, msk(20, 8));
  // Новый год: 31 декабря после окна → 1 января 08:00.
  const nye = planNextRun({ now: moscowAt('2026-12-31', '23:00'), state: emptyScheduleState() });
  assert.equal(nye.nextAt, moscowAt('2027-01-01', '08:00'));
});

await test('Вечер: слот 21:30 — последний, после него до утра', () => {
  const at2100 = succeeded(emptyScheduleState(), { startedAt: msk(17, 21), finishedAt: msk(17, 21, 2), kind: 'auto' });
  assert.equal(planNextRun({ now: msk(17, 21, 29, 59, 999), state: at2100 }).nextAt, msk(17, 21, 30));
  const now2130 = planNextRun({ now: msk(17, 21, 30), state: at2100 });
  assert.equal(now2130.due, true);
  assert.equal(now2130.nextAt, msk(17, 21, 30));
  assert.equal(now2130.slotAt, msk(17, 21, 30));
  const at2131 = succeeded(at2100, { startedAt: msk(17, 21, 30), finishedAt: msk(17, 21, 31, 44), kind: 'auto' });
  assert.equal(at2131.lastSlotAt, ISO(msk(17, 21, 30)));
  for (const now of [msk(17, 21, 31, 45), msk(17, 21, 59, 59, 999), msk(17, 22)]) {
    const plan = planNextRun({ now, state: at2131 });
    assert.equal(plan.nextAt, msk(18, 8), formatMoscow(now));
    assert.equal(plan.due, false);
  }
  // Если 21:30 пропущен, до 22:00 его ещё можно догнать; в 22:00 — уже нет.
  assert.equal(planNextRun({ now: msk(17, 21, 45), state: at2100 }).due, true);
  assert.equal(planNextRun({ now: msk(17, 22), state: at2100 }).nextAt, msk(18, 8));
});

// ── Успешные проверки ────────────────────────────────────────────────────────

await test('Успешный автозапуск в 08:00 закрывает слот, следующий — 08:30', () => {
  const startedAt = msk(17, 8);
  const finishedAt = msk(17, 8, 1, 44);
  const st = succeeded(emptyScheduleState(), { startedAt, finishedAt, kind: 'auto' });
  assert.equal(st.lastSlotAt, ISO(msk(17, 8)));
  assert.equal(st.lastScanAt, ISO(finishedAt));
  assert.equal(st.lastScanSource, 'auto');
  assert.equal(st.lastAutoScanAt, ISO(finishedAt));
  assert.equal(st.lastError, null);
  assert.equal(st.lastErrorAt, null);
  assert.equal(st.retryAt, null);
  assert.equal(st.retryStreak, 0);
  assert.equal(st.updatedAt, ISO(finishedAt));
  const waiting = planNextRun({ now: msk(17, 8, 2), state: st });
  assert.equal(waiting.nextAt, msk(17, 8, 30));
  assert.equal(waiting.nextKind, 'auto');
  assert.equal(waiting.due, false);
  assert.equal(waiting.slotAt, msk(17, 8));
  assert.equal(waiting.slotHandled, true);
  const due = planNextRun({ now: msk(17, 8, 30), state: st });
  assert.equal(due.due, true);
  assert.equal(due.nextAt, msk(17, 8, 30));
  assert.equal(due.slotAt, msk(17, 8, 30));
  assert.equal(due.slotHandled, false);
});

await test('Ручная проверка в окне закрывает текущий слот и не вызывает дубль-догон', () => {
  const manual = succeeded(emptyScheduleState(), { startedAt: msk(17, 10, 5), finishedAt: msk(17, 10, 7), kind: 'manual' });
  assert.equal(manual.lastSlotAt, ISO(msk(17, 10)));
  assert.equal(manual.lastScanAt, ISO(msk(17, 10, 7)));
  assert.equal(manual.lastScanSource, 'manual');
  assert.equal(manual.lastAutoScanAt, null, 'ручной запуск не меняет время последнего автозапуска');
  const plan = planNextRun({ now: msk(17, 10, 7, 10), state: manual });
  assert.equal(plan.nextAt, msk(17, 10, 30));
  assert.equal(plan.due, false);
  assert.equal(plan.slotHandled, true);
  // Ручной скан 08:29 → 08:31 через границу слота закрывает уже 08:30.
  const crossing = succeeded(emptyScheduleState(), { startedAt: msk(17, 8, 29), finishedAt: msk(17, 8, 31), kind: 'manual' });
  assert.equal(crossing.lastSlotAt, ISO(msk(17, 8, 30)));
  assert.equal(planNextRun({ now: msk(17, 8, 31, 30), state: crossing }).nextAt, msk(17, 9));
  // Ручной скан, начатый до окна и законченный в окне, закрывает 08:00.
  const before = succeeded(emptyScheduleState(), { startedAt: msk(17, 7, 50), finishedAt: msk(17, 8, 10), kind: 'manual' });
  assert.equal(before.lastSlotAt, ISO(msk(17, 8)));
  assert.equal(planNextRun({ now: msk(17, 8, 11), state: before }).nextAt, msk(17, 8, 30));
});

await test('Ручной успех вне окна обновляет последнюю проверку, но слоты не закрывает', () => {
  const early = succeeded(emptyScheduleState(), { startedAt: msk(17, 7), finishedAt: msk(17, 7, 5), kind: 'manual' });
  assert.equal(early.lastScanAt, ISO(msk(17, 7, 5)));
  assert.equal(early.lastScanSource, 'manual');
  assert.equal(early.lastSlotAt, null);
  assert.equal(early.lastAutoScanAt, null);
  assert.equal(planNextRun({ now: msk(17, 7, 10), state: early }).nextAt, msk(17, 8));
  assert.equal(planNextRun({ now: msk(17, 8), state: early }).due, true);
  const late = succeeded(emptyScheduleState(), { startedAt: msk(17, 22, 5), finishedAt: msk(17, 22, 10), kind: 'manual' });
  assert.equal(late.lastSlotAt, null);
  assert.equal(late.lastScanAt, ISO(msk(17, 22, 10)));
  assert.equal(planNextRun({ now: msk(17, 22, 11), state: late }).nextAt, msk(18, 8));
});

await test('Проверка через границы окна засчитывается за слот, но не открывает ночной догон', () => {
  const crossedIn = succeeded(emptyScheduleState(), { startedAt: msk(17, 7, 50), finishedAt: msk(17, 8, 10), kind: 'manual' });
  assert.equal(crossedIn.lastSlotAt, ISO(msk(17, 8)));
  assert.equal(planNextRun({ now: msk(17, 8, 11), state: crossedIn }).nextAt, msk(17, 8, 30));
  const crossedOut = succeeded(emptyScheduleState(), { startedAt: msk(17, 21, 59), finishedAt: msk(17, 22, 5), kind: 'manual' });
  assert.equal(crossedOut.lastSlotAt, ISO(msk(17, 21, 30)));
  assert.equal(planNextRun({ now: msk(17, 22, 5), state: crossedOut }).nextAt, msk(18, 8));
  const autoCross = succeeded(emptyScheduleState(), { startedAt: msk(17, 21, 59), finishedAt: msk(17, 22, 5), kind: 'auto' });
  assert.equal(autoCross.lastSlotAt, ISO(msk(17, 21, 30)));
  assert.equal(autoCross.lastAutoScanAt, ISO(msk(17, 22, 5)));
});

await test('Полный день: 28 автозапусков по слотам, затем до утра тишина', () => {
  let st = emptyScheduleState();
  let runs = 0;
  for (let i = 0; i < SLOTS; i++) {
    const at = msk(17, 8) + i * STEP;
    assert.equal(isInWindow(at), true, 'слот ' + i);
    const due = planNextRun({ now: at, state: st });
    assert.equal(due.due, true, 'слот ' + i + ' должен запуститься');
    assert.equal(due.nextAt, at, 'слот ' + i);
    assert.equal(due.nextKind, 'auto');
    assert.equal(due.slotHandled, false, 'слот ' + i + ' ещё не обслужен');
    runs++;
    const finishedAt = at + 104_000; // как живой скан 17.12: 104 с
    st = succeeded(st, { startedAt: at, finishedAt, kind: 'auto' });
    assert.equal(st.lastSlotAt, ISO(at), 'закрылся слот ' + i);
    const after = planNextRun({ now: finishedAt, state: st });
    assert.equal(after.nextAt, i === SLOTS - 1 ? msk(18, 8) : at + STEP, 'после слота ' + i);
    assert.equal(after.due, false, 'после слота ' + i + ' догона нет');
  }
  assert.equal(runs, 28);
  assert.equal(st.lastSlotAt, ISO(msk(17, 21, 30)));
  assert.equal(planNextRun({ now: msk(17, 21, 35), state: st }).nextAt, msk(18, 8));
  assert.equal(planNextRun({ now: msk(18, 7, 59, 59, 999), state: st }).nextAt, msk(18, 8));
  assert.equal(planNextRun({ now: msk(18, 8), state: st }).due, true);
});

await test('Пропущенные слоты не проигрываются пачкой: один догон, потом ближайший :00/:30', () => {
  let st = succeeded(emptyScheduleState(), { startedAt: msk(17, 8), finishedAt: msk(17, 8, 2), kind: 'auto' });
  const now = msk(17, 10, 20);
  const catchUp = planNextRun({ now, state: st });
  assert.equal(catchUp.due, true);
  assert.equal(catchUp.nextAt, now);
  assert.equal(catchUp.slotAt, msk(17, 10));
  assert.equal(catchUp.slotHandled, false);
  st = succeeded(st, { startedAt: now, finishedAt: msk(17, 10, 22), kind: 'auto' });
  assert.equal(st.lastSlotAt, ISO(msk(17, 10)));
  assert.equal(planNextRun({ now: msk(17, 10, 22, 5), state: st }).nextAt, msk(17, 10, 30));
  // Таймер опоздал: 10:29:50 → догон 10:00 закрывает уже 10:30, следующий — 11:00.
  const late = succeeded(emptyScheduleState(), { startedAt: msk(17, 10, 29, 50), finishedAt: msk(17, 10, 31), kind: 'auto' });
  assert.equal(late.lastSlotAt, ISO(msk(17, 10, 30)));
  assert.equal(planNextRun({ now: msk(17, 10, 31, 5), state: late }).nextAt, msk(17, 11));
  // После 22:00 пропущенный 21:30 не догоняется.
  const beforeNight = succeeded(emptyScheduleState(), { startedAt: msk(17, 21), finishedAt: msk(17, 21, 2), kind: 'auto' });
  assert.equal(planNextRun({ now: msk(17, 22, 5), state: beforeNight }).nextAt, msk(18, 8));
});

// ── Ошибки и повторы ─────────────────────────────────────────────────────────

await test('Ошибка автозапуска в 08:00: слот закрыт, повтор через 3 минуты', () => {
  const startedAt = msk(17, 8);
  const finishedAt = msk(17, 8, 1, 44);
  const st = failScan(emptyScheduleState(), { startedAt, finishedAt, kind: 'auto', blocked: false, error: 'fetch failed' });
  assert.equal(st.lastSlotAt, ISO(msk(17, 8)));
  assert.equal(st.lastScanAt, null);
  assert.equal(st.lastAutoScanAt, null);
  assert.equal(st.lastError, 'fetch failed');
  assert.equal(st.lastErrorAt, ISO(finishedAt));
  assert.equal(st.retryAt, msk(17, 8, 4, 44));
  assert.equal(st.retryStreak, 0);
  const waiting = planNextRun({ now: msk(17, 8, 2), state: st });
  assert.equal(waiting.nextAt, msk(17, 8, 4, 44));
  assert.equal(waiting.nextKind, 'retry');
  assert.equal(waiting.retrying, true);
  assert.equal(waiting.due, false);
  assert.equal(describeNextRun(waiting, { now: msk(17, 8, 2) }), '17.12.2026 08:04 МСК (повтор после ошибки)');
  const due = planNextRun({ now: msk(17, 8, 4, 44), state: st });
  assert.equal(due.due, true);
  assert.equal(due.nextAt, msk(17, 8, 4, 44));
  assert.equal(due.nextKind, 'retry');
  assert.equal(describeNextRun(due, { now: msk(17, 8, 4, 44) }), 'сейчас — повтор проверки после ошибки');
});

await test('Успешный повтор прекращает серию ошибок и закрывает тот же слот', () => {
  let st = failScan(emptyScheduleState(), { startedAt: msk(17, 8), finishedAt: msk(17, 8, 1, 44), kind: 'auto', error: 'timeout' });
  st = failScan(st, { startedAt: msk(17, 8, 4, 44), finishedAt: msk(17, 8, 5, 30), kind: 'retry', error: 'timeout' });
  assert.equal(st.lastSlotAt, ISO(msk(17, 8)));
  assert.equal(st.retryAt, msk(17, 8, 8, 30));
  const ok = succeeded(st, { startedAt: msk(17, 8, 8, 30), finishedAt: msk(17, 8, 9, 20), kind: 'retry' });
  assert.equal(ok.lastSlotAt, ISO(msk(17, 8)));
  assert.equal(ok.lastScanAt, ISO(msk(17, 8, 9, 20)));
  assert.equal(ok.lastScanSource, 'retry');
  assert.equal(ok.lastAutoScanAt, ISO(msk(17, 8, 9, 20)));
  assert.equal(ok.lastError, null);
  assert.equal(ok.lastErrorAt, null);
  assert.equal(ok.retryAt, null);
  assert.equal(ok.retryStreak, 0);
  assert.equal(planNextRun({ now: msk(17, 8, 9, 21), state: ok }).nextAt, msk(17, 8, 30));
});

await test('Ошибка под конец окна: повтор только если пауза помещается до 22:00', () => {
  // 21:57 + 3 мин = ровно 22:00 — уже вне окна: повторов до утра нет.
  const exhausted = failScan(emptyScheduleState(), { startedAt: msk(17, 21, 54), finishedAt: msk(17, 21, 57), kind: 'auto', error: 'fetch failed' });
  assert.equal(exhausted.retryAt, null);
  assert.equal(exhausted.lastSlotAt, ISO(msk(17, 21, 30)));
  assert.equal(exhausted.lastError, 'fetch failed');
  const plan = planNextRun({ now: msk(17, 21, 57), state: exhausted });
  assert.equal(plan.nextAt, msk(18, 8));
  assert.equal(plan.nextKind, 'auto');
  assert.equal(plan.retrying, false);
  assert.equal(plan.due, false);
  // 21:56:59.999 + 3 мин = 21:59:59.999 — ещё в окне, повтор назначается.
  const lastChance = failScan(emptyScheduleState(), { startedAt: msk(17, 21, 54), finishedAt: msk(17, 21, 56, 59, 999), kind: 'auto', error: 'fetch failed' });
  assert.equal(lastChance.retryAt, msk(17, 21, 59, 59, 999));
  const waiting = planNextRun({ now: msk(17, 21, 57), state: lastChance });
  assert.equal(waiting.nextKind, 'retry');
  assert.equal(waiting.nextAt, msk(17, 21, 59, 59, 999));
  assert.equal(planNextRun({ now: msk(17, 21, 59, 59, 999), state: lastChance }).due, true);
  // Скан, начатый в 21:59 и упавший после 22:00: слот 21:30 закрыт, повтора нет.
  const crossed = failScan(emptyScheduleState(), { startedAt: msk(17, 21, 59), finishedAt: msk(17, 22, 5), kind: 'auto', error: 'fetch failed' });
  assert.equal(crossed.retryAt, null);
  assert.equal(crossed.lastSlotAt, ISO(msk(17, 21, 30)));
  assert.equal(planNextRun({ now: msk(17, 22, 5), state: crossed }).nextAt, msk(18, 8));
});

await test('Блокировка ЕИС: паузы 30→60→120→240 мин, затем до утра', () => {
  let st = emptyScheduleState();
  const times = [msk(17, 8), msk(17, 8, 30), msk(17, 9, 30), msk(17, 11, 30), msk(17, 15, 30), msk(17, 19, 30)];
  const expectedRetry = [msk(17, 8, 30), msk(17, 9, 30), msk(17, 11, 30), msk(17, 15, 30), msk(17, 19, 30), null];
  times.forEach((t, i) => {
    st = failScan(st, { startedAt: t, finishedAt: t, kind: i === 0 ? 'auto' : 'retry', blocked: true, error: 'ЕИС временно блокирует запросы' });
    assert.equal(st.retryAt, expectedRetry[i], `шаг ${i + 1}: ${formatMoscow(t)}`);
    assert.equal(st.retryStreak, i + 1);
    assert.equal(st.lastError, 'ЕИС временно блокирует запросы');
    if (expectedRetry[i] !== null) {
      const plan = planNextRun({ now: t, state: st });
      assert.equal(plan.nextKind, 'retry');
      assert.equal(plan.nextAt, expectedRetry[i]);
      assert.equal(plan.retrying, true);
    }
  });
  assert.equal(st.retryAt, null);
  assert.equal(planNextRun({ now: msk(17, 19, 30), state: st }).nextAt, msk(18, 8));
});

await test('Обычная ошибка не сбрасывает счётчик блокировок, успех — сбрасывает', () => {
  let st = failScan(emptyScheduleState(), { startedAt: msk(17, 8), finishedAt: msk(17, 8), kind: 'auto', blocked: true, error: 'blocked' });
  assert.equal(st.retryStreak, 1);
  st = failScan(st, { startedAt: msk(17, 8, 30), finishedAt: msk(17, 8, 30), kind: 'retry', blocked: false, error: 'timeout' });
  assert.equal(st.retryAt, msk(17, 8, 33));
  assert.equal(st.retryStreak, 1, 'неблокирующая ошибка счётчик не меняет');
  st = failScan(st, { startedAt: msk(17, 8, 33), finishedAt: msk(17, 8, 33), kind: 'retry', blocked: true, error: 'blocked' });
  assert.equal(st.retryAt, msk(17, 9, 33), 'после одной блокировки следующая пауза 60 мин');
  assert.equal(st.retryStreak, 2);
  const ok = succeeded(st, { startedAt: msk(17, 9, 33), finishedAt: msk(17, 9, 40), kind: 'retry' });
  assert.equal(ok.retryStreak, 0);
  const again = failScan(emptyScheduleState(), { startedAt: msk(18, 8), finishedAt: msk(18, 8), kind: 'auto', blocked: true, error: 'blocked' });
  assert.equal(again.retryAt, msk(18, 8, 30), 'после успеха счётчик снова с нуля');
});

await test('Обычный повтор не отменяет следующий слот: в 08:30 запускается плановый догон', () => {
  // Ошибка в 08:29:59 → повтор через 3 минуты (08:32:59), но в 08:30 уже наступил
  // новый слот. Он важнее: одна проверка в 08:30, повтор снимается успехом.
  let st = failScan(emptyScheduleState(), { startedAt: msk(17, 8, 29, 59), finishedAt: msk(17, 8, 29, 59), kind: 'auto', error: 'timeout' });
  assert.equal(st.retryAt, msk(17, 8, 32, 59));
  assert.equal(st.retryStreak, 0);
  assert.equal(st.lastSlotAt, ISO(msk(17, 8)));
  const due = planNextRun({ now: msk(17, 8, 30), state: st });
  assert.equal(due.nextAt, msk(17, 8, 30));
  assert.equal(due.due, true);
  assert.equal(due.nextKind, 'auto');
  assert.equal(due.slotAt, msk(17, 8, 30));
  const after = succeeded(st, { startedAt: msk(17, 8, 30), finishedAt: msk(17, 8, 31, 44), kind: 'auto' });
  assert.equal(after.retryAt, null);
  assert.equal(after.lastSlotAt, ISO(msk(17, 8, 30)));
  assert.equal(planNextRun({ now: msk(17, 8, 31, 50), state: after }).nextAt, msk(17, 9));
});

await test('Блокировка ЕИС: пауза 30→60→… важнее получасовых слотов', () => {
  // Блокировка в 08:00 → повтор через 30 мин (08:31:44). Слот 08:30 пропускаем:
  // получасовые запуски не должны обходить бэкофф и продлевать блокировку.
  let st = failScan(emptyScheduleState(), { startedAt: msk(17, 8), finishedAt: msk(17, 8, 1, 44), kind: 'auto', blocked: true, error: 'blocked' });
  assert.equal(st.retryAt, msk(17, 8, 31, 44));
  assert.equal(st.retryStreak, 1);
  assert.equal(st.lastSlotAt, ISO(msk(17, 8)));
  for (const now of [msk(17, 8, 10), msk(17, 8, 30), msk(17, 8, 31, 43, 999)]) {
    const p = planNextRun({ now, state: st });
    assert.equal(p.nextAt, msk(17, 8, 31, 44), formatMoscow(now));
    assert.equal(p.nextKind, 'retry');
    assert.equal(p.due, false);
  }
  assert.equal(planNextRun({ now: msk(17, 8, 31, 44), state: st }).due, true);
  // Повтор тоже заблокирован → следующая пауза уже 60 мин; слоты 09:00 и 09:30 ждут.
  st = failScan(st, { startedAt: msk(17, 8, 31, 44), finishedAt: msk(17, 8, 32, 30), kind: 'retry', blocked: true, error: 'blocked' });
  assert.equal(st.retryAt, msk(17, 9, 32, 30));
  assert.equal(st.retryStreak, 2);
  assert.equal(st.lastSlotAt, ISO(msk(17, 8, 30)), 'повтор закрыл наступивший слот 08:30');
  for (const now of [msk(17, 8, 40), msk(17, 9), msk(17, 9, 30)]) {
    const p = planNextRun({ now, state: st });
    assert.equal(p.nextAt, msk(17, 9, 32, 30), formatMoscow(now));
    assert.equal(p.nextKind, 'retry');
  }
  // Успех в 09:32:30 закрывает слот 09:30 и возвращает обычные :00/:30.
  const ok = succeeded(st, { startedAt: msk(17, 9, 32, 30), finishedAt: msk(17, 9, 33, 20), kind: 'retry' });
  assert.equal(ok.lastSlotAt, ISO(msk(17, 9, 30)));
  assert.equal(ok.retryStreak, 0);
  assert.equal(planNextRun({ now: msk(17, 9, 35), state: ok }).nextAt, msk(17, 10));
});

await test('Пауза после блокировки за 22:00: до утра не проверяем, утром — обычный догон', () => {
  // Серия блокировок подряд (перед этим уже 3) → пауза 240 мин уходит за 22:00.
  const base = {
    ...emptyScheduleState(),
    lastSlotAt: ISO(msk(17, 18)),
    lastError: 'blocked',
    lastErrorAt: ISO(msk(17, 18)),
    retryStreak: 3,
  };
  const st = failScan(base, { startedAt: msk(17, 18, 30), finishedAt: msk(17, 18, 30), kind: 'retry', blocked: true, error: 'blocked' });
  assert.equal(st.retryStreak, 4);
  assert.equal(st.retryAt, null, '18:30 + 240 мин = 22:30 — вне окна');
  assert.equal(st.lastSlotAt, ISO(msk(17, 18, 30)));
  // Без этой паузы в 19:00/19:30/… был бы обычный автозапуск. В 19:00 — нельзя.
  assert.equal(planNextRun({ now: msk(17, 19), state: st }).nextAt, msk(18, 8));
  assert.equal(planNextRun({ now: msk(17, 21, 45), state: st }).nextAt, msk(18, 8));
  // На следующий день блокировочный «до утра» не переносится: 08:00 — обычный слот.
  const nextMorning = planNextRun({ now: msk(18, 8), state: st });
  assert.equal(nextMorning.due, true);
  assert.equal(nextMorning.nextAt, msk(18, 8));
  assert.equal(nextMorning.nextKind, 'auto');
});

await test('Некоторый повтор раньше следующего слота: успеваем повторить до 08:30', () => {
  let st = failScan(emptyScheduleState(), { startedAt: msk(17, 8), finishedAt: msk(17, 8, 1, 44), kind: 'auto', error: 'timeout' });
  const plan = planNextRun({ now: msk(17, 8, 2), state: st });
  assert.equal(plan.nextAt, msk(17, 8, 4, 44));
  assert.equal(plan.nextKind, 'retry');
  assert.equal(plan.retrying, true);
  st = failScan(st, { startedAt: msk(17, 8, 4, 44), finishedAt: msk(17, 8, 5, 30), kind: 'retry', error: 'timeout' });
  assert.equal(planNextRun({ now: msk(17, 8, 6), state: st }).nextAt, msk(17, 8, 8, 30));
  st = succeeded(st, { startedAt: msk(17, 8, 8, 30), finishedAt: msk(17, 8, 9, 20), kind: 'retry' });
  assert.equal(planNextRun({ now: msk(17, 8, 9, 30), state: st }).nextAt, msk(17, 8, 30));
});

await test('Ручная ошибка в окне: закрывает слот и ставит повтор; ручной успех его отменяет', () => {
  const st = failScan(emptyScheduleState(), { startedAt: msk(17, 10, 5), finishedAt: msk(17, 10, 7), kind: 'manual', error: 'timeout' });
  assert.equal(st.lastSlotAt, ISO(msk(17, 10)));
  assert.equal(st.retryAt, msk(17, 10, 10));
  assert.equal(st.lastError, 'timeout');
  assert.equal(st.lastScanAt, null);
  const waiting = planNextRun({ now: msk(17, 10, 8), state: st });
  assert.equal(waiting.nextKind, 'retry');
  assert.equal(waiting.nextAt, msk(17, 10, 10));
  const fixed = succeeded(st, { startedAt: msk(17, 10, 9), finishedAt: msk(17, 10, 10), kind: 'manual' });
  assert.equal(fixed.lastError, null);
  assert.equal(fixed.retryAt, null);
  assert.equal(fixed.lastSlotAt, ISO(msk(17, 10)));
  assert.equal(planNextRun({ now: msk(17, 10, 10, 30), state: fixed }).nextAt, msk(17, 10, 30));
});

await test('Ручная ошибка после обслуженного слота расписание не ломает', () => {
  const done = succeeded(emptyScheduleState(), { startedAt: msk(17, 10), finishedAt: msk(17, 10, 1), kind: 'auto' });
  const st = failScan(done, { startedAt: msk(17, 10, 5), finishedAt: msk(17, 10, 7), kind: 'manual', blocked: true, error: 'timeout' });
  assert.equal(st.lastError, null, 'слот уже обслужен — серию ошибок не начинаем');
  assert.equal(st.retryAt, null);
  assert.equal(st.retryStreak, 0);
  assert.equal(st.lastSlotAt, done.lastSlotAt);
  assert.equal(st.lastScanAt, done.lastScanAt);
  assert.equal(st.lastScanSource, 'auto');
  assert.equal(st.lastAutoScanAt, done.lastAutoScanAt);
  assert.equal(planNextRun({ now: msk(17, 10, 7, 30), state: st }).nextAt, msk(17, 10, 30));
});

await test('Ручная ошибка вне окна не создаёт повторов и не сдвигает план', () => {
  const early = failScan(emptyScheduleState(), { startedAt: msk(17, 7), finishedAt: msk(17, 7, 2), kind: 'manual', error: 'timeout' });
  assert.equal(early.lastError, null, 'ошибка остаётся в state.error, расписание не трогаем');
  assert.equal(early.retryAt, null);
  assert.equal(early.retryStreak, 0);
  assert.equal(early.lastSlotAt, null);
  assert.equal(planNextRun({ now: msk(17, 7, 2), state: early }).nextAt, msk(17, 8));
  const late = failScan(emptyScheduleState(), { startedAt: msk(17, 22, 5), finishedAt: msk(17, 22, 7), kind: 'manual', blocked: true, error: 'blocked' });
  assert.equal(late.lastError, null);
  assert.equal(late.retryAt, null);
  assert.equal(late.retryStreak, 0);
  assert.equal(planNextRun({ now: msk(17, 22, 7), state: late }).nextAt, msk(18, 8));
});

await test('Удачный ручной скан вне окна снимает старую ошибку, но слоты не закрывает', () => {
  const failedState = failScan(emptyScheduleState(), { startedAt: msk(17, 19, 30), finishedAt: msk(17, 19, 30), kind: 'auto', blocked: true, error: 'ЕИС временно блокирует запросы' });
  assert.equal(failedState.lastSlotAt, ISO(msk(17, 19, 30)));
  assert.equal(failedState.lastError, 'ЕИС временно блокирует запросы');
  const fixed = succeeded(failedState, { startedAt: msk(17, 22, 5), finishedAt: msk(17, 22, 10), kind: 'manual' });
  assert.equal(fixed.lastError, null);
  assert.equal(fixed.lastErrorAt, null);
  assert.equal(fixed.retryAt, null);
  assert.equal(fixed.retryStreak, 0);
  assert.equal(fixed.lastSlotAt, ISO(msk(17, 19, 30)), 'вне окна новые слоты не закрываются');
  assert.equal(fixed.lastScanAt, ISO(msk(17, 22, 10)));
  assert.equal(fixed.lastScanSource, 'manual');
  assert.equal(fixed.lastAutoScanAt, null);
  assert.equal(planNextRun({ now: msk(17, 22, 10), state: fixed }).nextAt, msk(18, 8));
});

await test('Ручная ошибка, пересекающая 08:00, получает повтор в окне', () => {
  const st = failScan(emptyScheduleState(), { startedAt: msk(17, 7, 50), finishedAt: msk(17, 8, 5), kind: 'manual', error: 'timeout' });
  assert.equal(st.retryAt, msk(17, 8, 8));
  assert.equal(st.lastSlotAt, ISO(msk(17, 8)));
  assert.equal(st.lastError, 'timeout');
  assert.equal(planNextRun({ now: msk(17, 8, 5), state: st }).nextKind, 'retry');
  assert.equal(planNextRun({ now: msk(17, 8, 8), state: st }).due, true);
});

// ── Сохранение состояния и рестарт ───────────────────────────────────────────

await test('Сохранение состояния: рестарт внутри обслуженного получаса не запускает повторный скан', () => {
  const store = fakeStore();
  const finishedAt = msk(17, 8, 1, 44);
  store.save(succeeded(emptyScheduleState(), { startedAt: msk(17, 8), finishedAt, kind: 'auto' }));
  assert.equal(store.value.lastScanSource, 'auto');
  assert.equal(store.value.lastSlotAt, ISO(msk(17, 8)));
  const restarted = loadScheduleState(store.load, msk(17, 8, 10));
  assert.equal(restarted.lastScanAt, ISO(finishedAt));
  assert.equal(restarted.lastScanSource, 'auto');
  assert.equal(restarted.lastAutoScanAt, ISO(finishedAt));
  const plan = planNextRun({ now: msk(17, 8, 10), state: restarted });
  assert.equal(plan.nextAt, msk(17, 8, 30));
  assert.equal(plan.due, false, 'после рестарта скан не запускается повторно');
  // Рестарт в 08:34, когда 08:30 уже наступил и не обслужен: догон 08:30.
  const late = loadScheduleState(store.load, msk(17, 8, 34));
  const p2 = planNextRun({ now: msk(17, 8, 34), state: late });
  assert.equal(p2.due, true);
  assert.equal(p2.slotAt, msk(17, 8, 30));
  // Рестарт на следующий день: вчерашний слот не закрывает сегодняшний 08:00.
  const nextDay = loadScheduleState(store.load, msk(18, 9, 15));
  const nextPlan = planNextRun({ now: msk(18, 9, 15), state: nextDay });
  assert.equal(nextPlan.due, true);
  assert.equal(nextPlan.slotAt, msk(18, 9));
});

await test('Рестарт после успешного 21:30: до утра не сканирует; без 21:30 — до 22:00 догоняет', () => {
  const store = fakeStore();
  const st = succeeded(emptyScheduleState(), { startedAt: msk(17, 21, 30), finishedAt: msk(17, 21, 31, 44), kind: 'auto' });
  const restarted = loadScheduleState(() => st, msk(17, 21, 45));
  assert.equal(planNextRun({ now: msk(17, 21, 45), state: restarted }).nextAt, msk(18, 8));
  const at2205 = loadScheduleState(() => st, msk(17, 22, 5));
  assert.equal(planNextRun({ now: msk(17, 22, 5), state: at2205 }).nextAt, msk(18, 8));
  const missed = loadScheduleState(() => emptyScheduleState(), msk(17, 21, 45));
  assert.equal(planNextRun({ now: msk(17, 21, 45), state: missed }).due, true);
  assert.equal(planNextRun({ now: msk(17, 22, 5), state: missed }).nextAt, msk(18, 8));
});

await test('Файл schedule-state.json переживает перезапись (JSON-круговорот)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kostroma-schedule-'));
  try {
    assert.equal(SCHEDULE_STATE_FILE, 'schedule-state.json');
    const st = succeeded(emptyScheduleState(), { startedAt: msk(17, 10), finishedAt: msk(17, 10, 1, 44), kind: 'auto' });
    const file = path.join(dir, SCHEDULE_STATE_FILE);
    writeFileSync(file, JSON.stringify(st, null, 1), 'utf8');
    const loaded = loadScheduleState(() => JSON.parse(readFileSync(file, 'utf8')), msk(17, 10, 10));
    assert.deepEqual(loaded, st);
    assert.equal(planNextRun({ now: msk(17, 10, 10), state: loaded }).nextAt, msk(17, 10, 30));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test('Рестарт во время паузы после ошибки: повтор не раньше назначенного времени', () => {
  const store = fakeStore();
  const blocked = failScan(emptyScheduleState(), { startedAt: msk(17, 8), finishedAt: msk(17, 8), kind: 'auto', blocked: true, error: 'ЕИС временно блокирует запросы' });
  assert.equal(blocked.retryAt, msk(17, 8, 30));
  store.save(blocked);

  // Рестарт в 08:10 — ждём 08:30, догон не запускается сразу.
  const at0810 = loadScheduleState(store.load, msk(17, 8, 10));
  assert.equal(at0810.retryAt, msk(17, 8, 30));
  const p1 = planNextRun({ now: msk(17, 8, 10), state: at0810 });
  assert.equal(p1.nextAt, msk(17, 8, 30));
  assert.equal(p1.nextKind, 'retry', 'после блокировки пауза важнее планового слота');
  assert.equal(p1.due, false);

  // Рестарт в 08:40: пауза уже вышла, 08:30 пропущен — повтор/догон сейчас.
  const at0840 = loadScheduleState(store.load, msk(17, 8, 40));
  const p2 = planNextRun({ now: msk(17, 8, 40), state: at0840 });
  assert.equal(p2.nextAt, msk(17, 8, 40));
  assert.equal(p2.nextKind, 'retry');
  assert.equal(p2.due, true);

  // Рестарт после 22:00 — вчерашний повтор неактуален, ждём завтра 08:00.
  const at2201 = loadScheduleState(store.load, msk(17, 22, 1));
  assert.equal(at2201.retryAt, null);
  assert.equal(at2201.lastError, 'ЕИС временно блокирует запросы');
  const p3 = planNextRun({ now: msk(17, 22, 1), state: at2201 });
  assert.equal(p3.nextAt, msk(18, 8));
  assert.equal(p3.nextKind, 'auto');

  // Рестарт на следующий день в окне: старый повтор не мешает догону.
  const nextDay = loadScheduleState(store.load, msk(18, 9, 0));
  assert.equal(nextDay.retryAt, null);
  const p4 = planNextRun({ now: msk(18, 9, 0), state: nextDay });
  assert.equal(p4.due, true);
  assert.equal(p4.nextKind, 'auto');
  assert.equal(p4.slotAt, msk(18, 9));
});

// ── Нормализация состояния ───────────────────────────────────────────────────

await test('Испорченный или неполный schedule-state.json не ломает расписание', () => {
  assert.deepEqual(normalizeScheduleState(null, msk(17, 7)), emptyScheduleState());
  assert.deepEqual(normalizeScheduleState('мусор', msk(17, 7)), emptyScheduleState());
  assert.deepEqual(normalizeScheduleState([1, 2, 3], msk(17, 7)), emptyScheduleState());

  const badSource = normalizeScheduleState({ lastScanAt: ISO(msk(16, 8, 10)), lastScanSource: 'robot' }, msk(17, 7));
  assert.equal(badSource.lastScanSource, null);
  assert.equal(badSource.lastScanAt, ISO(msk(16, 8, 10)));
  assert.equal(badSource.lastSlotAt, null);

  const brokenAt = normalizeScheduleState({ lastScanAt: 'не дата', lastSlotAt: 'не слот' }, msk(17, 7));
  assert.equal(brokenAt.lastScanAt, null);
  assert.equal(brokenAt.lastSlotAt, null);

  const badSlot = normalizeScheduleState({ lastSlotAt: ISO(msk(17, 8, 15)) }, msk(17, 10));
  assert.equal(badSlot.lastSlotAt, null, '08:15 — не начало слота');
  const validSlot = normalizeScheduleState({ lastSlotAt: ISO(msk(17, 8, 30)) }, msk(17, 10));
  assert.equal(validSlot.lastSlotAt, ISO(msk(17, 8, 30)));

  const staleRetry = normalizeScheduleState({ lastError: 'timeout', retryAt: msk(17, 21, 30), retryStreak: 2 }, msk(17, 22));
  assert.equal(staleRetry.retryAt, null, 'после 22:00 повтор неактуален');
  assert.equal(staleRetry.lastError, 'timeout');
  assert.equal(staleRetry.retryStreak, 2);

  const orphanRetry = normalizeScheduleState({ retryAt: msk(17, 8, 30), retryStreak: 3 }, msk(17, 8, 10));
  assert.equal(orphanRetry.retryAt, null, 'без ошибки повтор не нужен');
  assert.equal(orphanRetry.retryStreak, 0);

  const prevDayRetry = normalizeScheduleState({ lastError: 'timeout', retryAt: msk(16, 21), retryStreak: 1 }, msk(17, 9));
  assert.equal(prevDayRetry.retryAt, null, 'вчерашний повтор не переносится');
  assert.equal(prevDayRetry.lastError, 'timeout');

  assert.equal(normalizeScheduleState({ lastError: 'x'.repeat(900) }, msk(17, 8)).lastError.length, 500);
  assert.equal(normalizeScheduleState({ lastError: '   ' }, msk(17, 8)).lastError, null);
  assert.equal(normalizeScheduleState({ retryStreak: 500 }, msk(17, 8)).retryStreak, 0, 'без ошибки серия сбрасывается');
  assert.equal(normalizeScheduleState({ lastError: 'x', retryStreak: 500 }, msk(17, 8)).retryStreak, 100);

  const futureRetry = normalizeScheduleState({
    lastError: 'timeout', retryAt: msk(17, 8, 30), retryStreak: 1, lastErrorAt: ISO(msk(17, 8, 0)),
  }, msk(17, 8, 10));
  assert.equal(futureRetry.retryAt, msk(17, 8, 30));
  assert.equal(futureRetry.retryStreak, 1);
});

await test('Старое состояние дневного расписания читается, но не блокирует получасовые слоты', () => {
  const old = {
    lastDailyScanAt: ISO(msk(17, 8, 1, 44)),
    lastDailyScanSource: 'auto',
    lastDailyScanDay: '2026-12-17',
    lastAutoScanAt: ISO(msk(17, 8, 1, 44)),
    lastError: null,
    retryAt: null,
    retryStreak: 0,
    exhaustedDay: null,
    updatedAt: ISO(msk(17, 8, 1, 44)),
  };
  const st = normalizeScheduleState(old, msk(17, 10, 15));
  assert.equal(st.lastScanAt, ISO(msk(17, 8, 1, 44)), 'последняя проверка переносится для /status');
  assert.equal(st.lastScanSource, 'auto');
  assert.equal(st.lastAutoScanAt, ISO(msk(17, 8, 1, 44)));
  assert.equal(st.lastSlotAt, null, 'старый дневной факт не считается обслуженным слотом');
  const plan = planNextRun({ now: msk(17, 10, 15), state: st });
  assert.equal(plan.due, true, 'после обновления кода догоняется текущий слот 10:00');
  assert.equal(plan.slotAt, msk(17, 10));
});

// ── Объект schedule для /status, /health и страницы ──────────────────────────

await test('scheduleView: строго согласованные поля для /status и /health', () => {
  const st = succeeded(emptyScheduleState(), { startedAt: msk(17, 8), finishedAt: msk(17, 8, 1, 44), kind: 'auto' });
  const plan = planNextRun({ now: msk(17, 8, 2), state: st });
  const view = scheduleView({ state: st, nextAt: plan.nextAt, nextKind: plan.nextKind });
  assert.deepEqual(view, {
    timeZone: 'Europe/Moscow',
    intervalMinutes: 30,
    windowStart: '08:00',
    windowEnd: '22:00',
    lastSlotAt: ISO(msk(17, 8)),
    lastScanAt: ISO(msk(17, 8, 1, 44)),
    lastScanSource: 'auto',
    lastAutoScanAt: ISO(msk(17, 8, 1, 44)),
    nextAt: msk(17, 8, 30),
    nextKind: 'auto',
    retrying: false,
    lastError: null,
  });
  assert.deepEqual(
    Object.keys(view),
    ['timeZone', 'intervalMinutes', 'windowStart', 'windowEnd', 'lastSlotAt', 'lastScanAt', 'lastScanSource', 'lastAutoScanAt', 'nextAt', 'nextKind', 'retrying', 'lastError'],
  );

  const retryState = failScan(emptyScheduleState(), { startedAt: msk(17, 8), finishedAt: msk(17, 8, 1, 44), kind: 'auto', error: 'fetch failed' });
  const retryPlan = planNextRun({ now: msk(17, 8, 2), state: retryState });
  const retryView = scheduleView({ state: retryState, nextAt: retryPlan.nextAt, nextKind: retryPlan.nextKind });
  assert.equal(retryView.nextAt, msk(17, 8, 4, 44));
  assert.equal(retryView.nextKind, 'retry');
  assert.equal(retryView.retrying, true);
  assert.equal(retryView.lastError, 'fetch failed');
  assert.equal(retryView.lastScanAt, null);
  assert.equal(retryView.lastSlotAt, ISO(msk(17, 8)));

  // Во время сканирования nextAt/nextKind обнуляются, «повтор» не висит.
  const scanning = scheduleView({ state: retryState, nextAt: retryPlan.nextAt, nextKind: retryPlan.nextKind, refreshing: true });
  assert.equal(scanning.nextAt, null);
  assert.equal(scanning.nextKind, null);
  assert.equal(scanning.retrying, false);
  assert.equal(scanning.lastError, 'fetch failed');

  // nextAt всегда совпадает с тем, что сервер положил в state.nextRefreshAt.
  const cases = [
    [msk(17, 7), msk(17, 8), 'auto'],
    [msk(17, 10, 15), msk(17, 10, 15), 'auto'],
    [msk(17, 22), msk(18, 8), 'auto'],
  ];
  for (const [now, expectedNext, expectedKind] of cases) {
    const p = planNextRun({ now, state: emptyScheduleState() });
    const v = scheduleView({ state: emptyScheduleState(), nextAt: p.nextAt, nextKind: p.nextKind });
    assert.equal(v.nextAt, p.nextAt);
    assert.equal(v.nextAt, expectedNext);
    assert.equal(v.nextKind, expectedKind);
  }
});

await test('Константы расписания и строка для журнала при старте', () => {
  assert.equal(WINDOW_START, '08:00');
  assert.equal(WINDOW_END, '22:00');
  assert.equal(DAY_MS, 24 * 3600 * 1000);
  assert.equal(SCHEDULE_SUMMARY, 'обновление ЕИС: каждые 30 минут, 08:00–22:00 МСК');
});

// ── Независимость от часового пояса хоста ────────────────────────────────────

await test('Расчёт не зависит от TZ хоста (UTC, Нью-Йорк, Владивосток, Москва)', () => {
  const moduleUrl = pathToFileURL(path.join(ROOT, 'lib', 'schedule.mjs')).href;
  const script = `
    const m = await import(${JSON.stringify(moduleUrl)});
    const times = [Date.UTC(2026, 11, 17, 4, 0, 0), Date.UTC(2026, 11, 17, 7, 0, 0), Date.UTC(2026, 11, 17, 19, 0, 0)];
    const out = times.map(now => {
      const p = m.planNextRun({ now, state: m.emptyScheduleState() });
      return { now, localHour: new Date(now).getHours(), day: m.moscowDayKey(now), clock: m.moscowClock(now), nextAt: p.nextAt, nextKind: p.nextKind, due: p.due, formatted: m.formatMoscow(p.nextAt) };
    });
    console.log(JSON.stringify(out));
  `;
  const expected = [
    { now: Date.UTC(2026, 11, 17, 4, 0, 0), day: '2026-12-17', clock: '07:00:00', nextAt: Date.UTC(2026, 11, 17, 5, 0, 0), nextKind: 'auto', due: false, formatted: '17.12.2026 08:00' },
    { now: Date.UTC(2026, 11, 17, 7, 0, 0), day: '2026-12-17', clock: '10:00:00', nextAt: Date.UTC(2026, 11, 17, 7, 0, 0), nextKind: 'auto', due: true, formatted: '17.12.2026 10:00' },
    { now: Date.UTC(2026, 11, 17, 19, 0, 0), day: '2026-12-17', clock: '22:00:00', nextAt: Date.UTC(2026, 11, 18, 5, 0, 0), nextKind: 'auto', due: false, formatted: '18.12.2026 08:00' },
  ];
  for (const tz of ['UTC', 'America/New_York', 'Asia/Vladivostok', 'Europe/Moscow']) {
    const res = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      env: { ...process.env, TZ: tz },
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(res.status, 0, `${tz}: ${res.stderr || res.error}`);
    const rows = JSON.parse(String(res.stdout).trim().split(/\r?\n/).pop());
    assert.equal(rows.length, expected.length);
    rows.forEach((row, i) => {
      const { localHour, ...rest } = row;
      assert.deepEqual(rest, expected[i], `${tz}: сценарий ${i + 1}`);
    });
  }
});

if (failed) {
  console.log(`\nПРОВАЛЕНО: ${failed} из ${passed + failed}`);
  process.exit(1);
}
console.log(`\nOK: ${passed} проверок расписания (каждые 30 минут, 08:00–22:00 МСК, слоты, догон, повторы, рестарт, TZ хоста)`);
