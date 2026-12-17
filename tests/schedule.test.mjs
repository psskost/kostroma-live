// Проверки расписания автопроверки ЕИС: 1 раз в сутки, 08:00–20:00 МСК.
// Без сети и без ожидания таймеров: время передаётся параметром now, поэтому все
// сценарии (до окна, догон, повторы, границы 08:00/20:00, полночь, рестарт)
// проверяются мгновенно. Часовой пояс хоста проверяется отдельными процессами.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  TIME_ZONE, DAILY_AT, WINDOW_START, WINDOW_END, MSK_OFFSET_MS, DAY_MS,
  RETRY_MS, BLOCK_COOLDOWN_MIN, SCHEDULE_STATE_FILE, SCHEDULE_SUMMARY,
  moscowParts, moscowDayKey, moscowAt, nextDayKey, moscowDayBounds, windowBounds,
  isInWindow, nextDailyAt, formatMoscow, moscowClock,
  countsAsDailyCheck, dailyCheckDay, retryDelayMs, nextRetryAt,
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
  assert.equal(moscowAt('2026-12-17', '20:00'), Date.UTC(2026, 11, 17, 17, 0, 0));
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
  assert.equal(windowBounds(msk(17, 10)).end, msk(17, 20));
  assert.equal(moscowDayBounds(msk(17, 10)).start, msk(17, 0));
  assert.equal(moscowDayBounds(msk(17, 10)).end, msk(18, 0));
  assert.throws(() => moscowAt('17.12.2026', '08:00'), /дата/);
  assert.throws(() => nextDayKey('2026-13-40'), /дата/);
});

await test('Окно автозапуска — [08:00, 20:00) МСК: 08:00 уже внутри, 20:00 уже снаружи', () => {
  assert.equal(isInWindow(msk(17, 7, 59, 59, 999)), false);
  assert.equal(isInWindow(msk(17, 8, 0, 0, 0)), true);
  assert.equal(isInWindow(msk(17, 10, 0, 0, 0)), true);
  assert.equal(isInWindow(msk(17, 19, 59, 59, 999)), true);
  assert.equal(isInWindow(msk(17, 20, 0, 0, 0)), false);
  assert.equal(isInWindow(msk(17, 23, 59, 59, 999)), false);
  assert.equal(isInWindow(msk(18, 0, 0, 0, 0)), false);
  assert.equal(isInWindow(undefined), false);
  assert.equal(isInWindow(null), false);
});

await test('nextDailyAt: до 08:00 — сегодняшние 08:00, с 08:00 — завтрашние', () => {
  assert.equal(nextDailyAt(msk(17, 7, 59, 59, 999)), msk(17, 8));
  assert.equal(nextDailyAt(msk(17, 8, 0, 0, 0)), msk(18, 8));
  assert.equal(nextDailyAt(msk(17, 19, 0)), msk(18, 8));
  assert.equal(nextDailyAt(msk(18, 0, 30)), msk(18, 8));
});

await test('Дневная проверка засчитывается, если начата ИЛИ завершена в окне', () => {
  assert.equal(countsAsDailyCheck({ startedAt: msk(17, 7, 50), finishedAt: msk(17, 8, 10) }), true);
  assert.equal(dailyCheckDay({ startedAt: msk(17, 7, 50), finishedAt: msk(17, 8, 10) }), '2026-12-17');
  assert.equal(countsAsDailyCheck({ startedAt: msk(17, 19, 59), finishedAt: msk(17, 20, 10) }), true);
  assert.equal(dailyCheckDay({ startedAt: msk(17, 19, 59), finishedAt: msk(17, 20, 10) }), '2026-12-17');
  assert.equal(countsAsDailyCheck({ startedAt: msk(17, 10), finishedAt: msk(17, 10, 5) }), true);
  assert.equal(countsAsDailyCheck({ startedAt: msk(17, 7, 50), finishedAt: msk(17, 7, 55) }), false);
  assert.equal(dailyCheckDay({ startedAt: msk(17, 7, 50), finishedAt: msk(17, 7, 55) }), null);
  assert.equal(countsAsDailyCheck({ startedAt: msk(17, 20, 10), finishedAt: msk(17, 20, 15) }), false);
  assert.equal(countsAsDailyCheck({ startedAt: msk(17, 7, 50), finishedAt: msk(17, 20, 5) }), false);
  assert.equal(countsAsDailyCheck({}), false);
  assert.equal(dailyCheckDay({}), null);
  // Начатое в окне 17-го и законченное после полуночи 18-го — день 17-й.
  assert.equal(dailyCheckDay({ startedAt: msk(17, 19, 59), finishedAt: msk(18, 0, 10) }), '2026-12-17');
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
  assert.equal(nextRetryAt({ finishedAt: msk(17, 19, 57), retryStreak: 0 }), null, 'ровно 20:00 — уже вне окна');
  assert.equal(nextRetryAt({ finishedAt: msk(17, 19, 56, 59, 999), retryStreak: 0 }), msk(17, 19, 59, 59, 999));
  assert.equal(nextRetryAt({ finishedAt: msk(17, 19, 30), blocked: true, retryStreak: 0 }), null);
  assert.equal(nextRetryAt({ finishedAt: msk(17, 19, 29, 59, 999), blocked: true, retryStreak: 0 }), msk(17, 19, 59, 59, 999));
});

// ── План следующего запуска ──────────────────────────────────────────────────

await test('Первый запуск в 07:xx МСК назначает 08:00, а не сканирует сразу', () => {
  const now = msk(17, 7, 5);
  const plan = planNextRun({ now, state: emptyScheduleState() });
  assert.equal(plan.nextAt, msk(17, 8));
  assert.equal(plan.nextKind, 'auto');
  assert.equal(plan.due, false);
  assert.equal(plan.retrying, false);
  assert.equal(plan.inWindow, false);
  assert.equal(plan.dailyDone, false);
  assert.equal(describeNextRun(plan, { now }), '17.12.2026 08:00 МСК');
  // Ровно это значение уходит в state.nextRefreshAt и в runtime.schedule.nextAt.
  const view = scheduleView({ state: emptyScheduleState(), nextAt: plan.nextAt, nextKind: plan.nextKind });
  assert.equal(view.nextAt, plan.nextAt);
  assert.equal(view.nextKind, 'auto');
  assert.equal(view.retrying, false);
});

await test('В окне без дневной проверки — догон сейчас (в 08:00, днём и в 19:59)', () => {
  for (const now of [msk(17, 8), msk(17, 10, 15), msk(17, 19, 59, 59, 999)]) {
    const plan = planNextRun({ now, state: emptyScheduleState() });
    assert.equal(plan.inWindow, true, formatMoscow(now));
    assert.equal(plan.due, true, 'должен запускаться сейчас: ' + formatMoscow(now));
    assert.equal(plan.nextAt, now);
    assert.equal(plan.nextKind, 'auto');
    assert.equal(plan.retrying, false);
    assert.equal(plan.dailyDone, false);
    assert.equal(describeNextRun(plan, { now }), 'сейчас — догоняющая проверка за сегодня');
  }
});

await test('После 20:00 МСК — только завтра в 08:00', () => {
  for (const now of [msk(17, 20), msk(17, 21, 30), msk(17, 23, 59, 59, 999)]) {
    const plan = planNextRun({ now, state: emptyScheduleState() });
    assert.equal(plan.nextAt, msk(18, 8), formatMoscow(now));
    assert.equal(plan.nextKind, 'auto');
    assert.equal(plan.due, false);
    assert.equal(plan.inWindow, false);
  }
  const now = msk(17, 21);
  assert.equal(describeNextRun(planNextRun({ now, state: emptyScheduleState() }), { now }), '18.12.2026 08:00 МСК');
});

await test('Полночь и смена даты: план не «съезжает» на вчера и на следующий год', () => {
  assert.equal(moscowDayKey(msk(17, 23, 59, 59, 999)), '2026-12-17');
  assert.equal(moscowDayKey(msk(18, 0, 0, 0, 0)), '2026-12-18');
  const late = planNextRun({ now: msk(17, 23, 59, 59, 999), state: emptyScheduleState() });
  const early = planNextRun({ now: msk(18, 0, 0, 1), state: emptyScheduleState() });
  assert.equal(late.nextAt, msk(18, 8));
  assert.equal(early.nextAt, msk(18, 8));
  assert.equal(early.nextAt, late.nextAt);

  // Вчерашняя дневная проверка не закрывает сегодняшний день.
  const yesterday = {
    ...emptyScheduleState(),
    lastDailyScanAt: ISO(msk(16, 8, 10)), lastDailyScanSource: 'auto', lastDailyScanDay: '2026-12-16',
    lastAutoScanAt: ISO(msk(16, 8, 10)),
  };
  const before = planNextRun({ now: msk(17, 7, 30), state: yesterday });
  assert.equal(before.dailyDone, false);
  assert.equal(before.nextAt, msk(17, 8));
  const morning = planNextRun({ now: msk(17, 8, 30), state: yesterday });
  assert.equal(morning.due, true);
  assert.equal(morning.nextAt, msk(17, 8, 30));

  // Новый год: 31 декабря после окна → 1 января 08:00.
  const nye = planNextRun({ now: moscowAt('2026-12-31', '23:00'), state: emptyScheduleState() });
  assert.equal(nye.nextAt, moscowAt('2027-01-01', '08:00'));
});

await test('Проверка ежедневная, включая выходные', () => {
  // 19.12.2026 — суббота, 20.12.2026 — воскресенье.
  assert.equal(planNextRun({ now: msk(19, 7), state: emptyScheduleState() }).nextAt, msk(19, 8));
  assert.equal(planNextRun({ now: msk(19, 21), state: emptyScheduleState() }).nextAt, msk(20, 8));
  const sat = succeeded(emptyScheduleState(), { startedAt: msk(19, 8), finishedAt: msk(19, 8, 5), kind: 'auto' });
  assert.equal(planNextRun({ now: msk(19, 9), state: sat }).nextAt, msk(20, 8));
});

await test('После успешной дневной проверки следующий автозапуск — завтра в 08:00', () => {
  const done = succeeded(emptyScheduleState(), { startedAt: msk(17, 8), finishedAt: msk(17, 8, 10), kind: 'auto' });
  for (const now of [msk(17, 8, 11), msk(17, 10), msk(17, 19, 59, 59, 999), msk(17, 20), msk(17, 23, 30)]) {
    const plan = planNextRun({ now, state: done });
    assert.equal(plan.dailyDone, true, formatMoscow(now));
    assert.equal(plan.nextAt, msk(18, 8), formatMoscow(now));
    assert.equal(plan.nextKind, 'auto');
    assert.equal(plan.due, false);
    assert.equal(plan.retrying, false);
  }
  // Даже если часы «вернули» на утро того же дня, после успеха ждём завтра.
  assert.equal(planNextRun({ now: msk(17, 7), state: done }).nextAt, msk(18, 8));
});

// ── Успешные проверки ────────────────────────────────────────────────────────

await test('Успешный автозапуск закрывает день и сохраняет время и источник', () => {
  const startedAt = msk(17, 8);
  const finishedAt = msk(17, 8, 7);
  const st = succeeded(emptyScheduleState(), { startedAt, finishedAt, kind: 'auto' });
  assert.equal(st.lastDailyScanAt, ISO(finishedAt));
  assert.equal(st.lastDailyScanSource, 'auto');
  assert.equal(st.lastDailyScanDay, '2026-12-17');
  assert.equal(st.lastAutoScanAt, ISO(finishedAt));
  assert.equal(st.lastError, null);
  assert.equal(st.lastErrorAt, null);
  assert.equal(st.retryAt, null);
  assert.equal(st.retryStreak, 0);
  assert.equal(st.exhaustedDay, null);
  assert.equal(st.updatedAt, ISO(finishedAt));
  const plan = planNextRun({ now: msk(17, 9), state: st });
  assert.equal(plan.nextAt, msk(18, 8));
  assert.equal(plan.dailyDone, true);
});

await test('Ручное обновление в окне засчитывается как дневная проверка', () => {
  const prevAuto = ISO(msk(16, 8, 10));
  const before = {
    ...emptyScheduleState(),
    lastDailyScanAt: ISO(msk(16, 8, 5)), lastDailyScanSource: 'auto', lastDailyScanDay: '2026-12-16',
    lastAutoScanAt: prevAuto,
  };
  const startedAt = msk(17, 10, 0);
  const finishedAt = msk(17, 10, 5);
  const st = succeeded(before, { startedAt, finishedAt, kind: 'manual' });
  assert.equal(st.lastDailyScanAt, ISO(finishedAt));
  assert.equal(st.lastDailyScanSource, 'manual');
  assert.equal(st.lastDailyScanDay, '2026-12-17');
  assert.equal(st.lastAutoScanAt, prevAuto, 'ручной запуск не меняет время последнего автозапуска');
  const plan = planNextRun({ now: msk(17, 10, 10), state: st });
  assert.equal(plan.nextAt, msk(18, 8));
  assert.equal(plan.dailyDone, true);
});

await test('Ручное обновление вне окна расписание не сдвигает и день не закрывает', () => {
  const before = { ...emptyScheduleState(), lastAutoScanAt: ISO(msk(16, 8, 10)) };
  const early = succeeded(before, { startedAt: msk(17, 7, 0), finishedAt: msk(17, 7, 5), kind: 'manual' });
  assert.equal(early.lastDailyScanAt, null);
  assert.equal(early.lastDailyScanSource, null);
  assert.equal(early.lastDailyScanDay, null);
  assert.equal(early.lastAutoScanAt, before.lastAutoScanAt);
  const earlyPlan = planNextRun({ now: msk(17, 7, 10), state: early });
  assert.equal(earlyPlan.nextAt, msk(17, 8));
  assert.equal(earlyPlan.due, false);

  const late = succeeded(before, { startedAt: msk(17, 21, 0), finishedAt: msk(17, 21, 5), kind: 'manual' });
  assert.equal(late.lastDailyScanAt, null);
  assert.equal(late.lastDailyScanSource, null);
  assert.equal(late.lastDailyScanDay, null);
  assert.equal(late.lastAutoScanAt, before.lastAutoScanAt);
  const latePlan = planNextRun({ now: msk(17, 21, 10), state: late });
  assert.equal(latePlan.nextAt, msk(18, 8));
  assert.equal(latePlan.due, false);
});

await test('Удачный ручной скан вне окна снимает старую ошибку, но день не закрывает', () => {
  const failedState = failScan(emptyScheduleState(), { startedAt: msk(17, 19, 30), finishedAt: msk(17, 19, 30), kind: 'auto', blocked: true, error: 'ЕИС временно блокирует запросы' });
  assert.equal(failedState.exhaustedDay, '2026-12-17');
  assert.equal(failedState.retryAt, null);
  const fixed = succeeded(failedState, { startedAt: msk(17, 21, 0), finishedAt: msk(17, 21, 5), kind: 'manual' });
  assert.equal(fixed.lastError, null, 'успешный скан снимает старую ошибку');
  assert.equal(fixed.lastErrorAt, null);
  assert.equal(fixed.retryAt, null);
  assert.equal(fixed.retryStreak, 0);
  assert.equal(fixed.exhaustedDay, null);
  assert.equal(fixed.lastDailyScanAt, null, 'вне окна день не закрыт');
  assert.equal(fixed.lastDailyScanSource, null);
  assert.equal(fixed.lastAutoScanAt, null, 'ручной запуск не считается автозапуском');
  assert.equal(planNextRun({ now: msk(17, 21, 5), state: fixed }).nextAt, msk(18, 8));
  assert.equal(planNextRun({ now: msk(18, 7, 0), state: fixed }).nextAt, msk(18, 8), 'наутро догон в 08:00 не отменён');
});

await test('Проверка на границе окна засчитывается по той стороне, что попала в окно', () => {
  // Начата до 08:00, закончена после 08:00 — день закрыт.
  const crossedIn = succeeded(emptyScheduleState(), { startedAt: msk(17, 7, 50), finishedAt: msk(17, 8, 10), kind: 'manual' });
  assert.equal(crossedIn.lastDailyScanSource, 'manual');
  assert.equal(crossedIn.lastDailyScanDay, '2026-12-17');
  assert.equal(crossedIn.lastDailyScanAt, ISO(msk(17, 8, 10)));
  assert.equal(planNextRun({ now: msk(17, 8, 11), state: crossedIn }).nextAt, msk(18, 8));

  // Начата в окне, закончена после 20:00 — тоже день закрыт.
  const crossedOut = succeeded(emptyScheduleState(), { startedAt: msk(17, 19, 59), finishedAt: msk(17, 20, 10), kind: 'manual' });
  assert.equal(crossedOut.lastDailyScanDay, '2026-12-17');
  assert.equal(crossedOut.lastDailyScanAt, ISO(msk(17, 20, 10)));
  assert.equal(planNextRun({ now: msk(17, 20, 11), state: crossedOut }).nextAt, msk(18, 8));

  // Автозапуск 19:59 → 20:10 тоже засчитывается и обновляет lastAutoScanAt.
  const autoCross = succeeded(emptyScheduleState(), { startedAt: msk(17, 19, 59), finishedAt: msk(17, 20, 10), kind: 'auto' });
  assert.equal(autoCross.lastDailyScanSource, 'auto');
  assert.equal(autoCross.lastDailyScanDay, '2026-12-17');
  assert.equal(autoCross.lastAutoScanAt, ISO(msk(17, 20, 10)));
});

await test('Проверка целиком до окна не засчитывается', () => {
  const st = succeeded(emptyScheduleState(), { startedAt: msk(17, 7, 50), finishedAt: msk(17, 7, 55), kind: 'manual' });
  assert.equal(st.lastDailyScanDay, null);
  assert.equal(st.lastAutoScanAt, null);
  assert.equal(planNextRun({ now: msk(17, 7, 56), state: st }).nextAt, msk(17, 8));
});

// ── Ошибки и повторы ─────────────────────────────────────────────────────────

await test('Ошибка автозапуска — повтор через 3 минуты внутри окна', () => {
  const startedAt = msk(17, 8);
  const finishedAt = msk(17, 8, 5);
  const st = failScan(emptyScheduleState(), { startedAt, finishedAt, kind: 'auto', blocked: false, error: 'fetch failed' });
  assert.equal(st.lastError, 'fetch failed');
  assert.equal(st.lastErrorAt, ISO(finishedAt));
  assert.equal(st.retryAt, msk(17, 8, 8));
  assert.equal(st.exhaustedDay, null);
  assert.equal(st.retryStreak, 0);
  assert.equal(st.lastDailyScanDay, null);
  assert.equal(st.lastAutoScanAt, null);
  const waiting = planNextRun({ now: msk(17, 8, 5), state: st });
  assert.equal(waiting.nextAt, msk(17, 8, 8));
  assert.equal(waiting.nextKind, 'retry');
  assert.equal(waiting.retrying, true);
  assert.equal(waiting.due, false);
  assert.equal(describeNextRun(waiting, { now: msk(17, 8, 5) }), '17.12.2026 08:08 МСК (повтор после ошибки)');
  const due = planNextRun({ now: msk(17, 8, 8), state: st });
  assert.equal(due.nextAt, msk(17, 8, 8));
  assert.equal(due.nextKind, 'retry');
  assert.equal(due.due, true);
  assert.equal(describeNextRun(due, { now: msk(17, 8, 8) }), 'сейчас — повтор проверки после ошибки');
});

await test('Успешный повтор прекращает серию ошибок и закрывает день', () => {
  let st = failScan(emptyScheduleState(), { startedAt: msk(17, 8), finishedAt: msk(17, 8, 5), kind: 'auto', blocked: false, error: 'timeout' });
  st = failScan(st, { startedAt: msk(17, 8, 8), finishedAt: msk(17, 8, 8), kind: 'retry', blocked: false, error: 'timeout' });
  assert.equal(st.retryAt, msk(17, 8, 11));
  const ok = succeeded(st, { startedAt: msk(17, 8, 11), finishedAt: msk(17, 8, 12), kind: 'retry' });
  assert.equal(ok.lastDailyScanSource, 'auto');
  assert.equal(ok.lastDailyScanDay, '2026-12-17');
  assert.equal(ok.lastDailyScanAt, ISO(msk(17, 8, 12)));
  assert.equal(ok.lastAutoScanAt, ISO(msk(17, 8, 12)));
  assert.equal(ok.lastError, null);
  assert.equal(ok.lastErrorAt, null);
  assert.equal(ok.retryAt, null);
  assert.equal(ok.retryStreak, 0);
  assert.equal(ok.exhaustedDay, null);
  assert.equal(planNextRun({ now: msk(17, 8, 13), state: ok }).nextAt, msk(18, 8));
});

await test('Ошибка под конец окна: повтор только если пауза помещается до 20:00', () => {
  // 19:57 + 3 мин = ровно 20:00 — уже вне окна: сегодня повторов нет.
  const exhausted = failScan(emptyScheduleState(), { startedAt: msk(17, 19, 54), finishedAt: msk(17, 19, 57), kind: 'auto', blocked: false, error: 'fetch failed' });
  assert.equal(exhausted.retryAt, null);
  assert.equal(exhausted.exhaustedDay, '2026-12-17');
  assert.equal(exhausted.lastError, 'fetch failed');
  const plan = planNextRun({ now: msk(17, 19, 57), state: exhausted });
  assert.equal(plan.nextAt, msk(18, 8), 'не догон сразу, а завтра 08:00');
  assert.equal(plan.nextKind, 'auto');
  assert.equal(plan.retrying, false);
  assert.equal(plan.due, false);

  // 19:56:59.999 + 3 мин = 19:59:59.999 — ещё в окне, повтор назначается.
  const lastChance = failScan(emptyScheduleState(), { startedAt: msk(17, 19, 54), finishedAt: msk(17, 19, 56, 59, 999), kind: 'auto', blocked: false, error: 'fetch failed' });
  assert.equal(lastChance.retryAt, msk(17, 19, 59, 59, 999));
  assert.equal(lastChance.exhaustedDay, null);
  const waiting = planNextRun({ now: msk(17, 19, 56, 59, 999), state: lastChance });
  assert.equal(waiting.nextKind, 'retry');
  assert.equal(waiting.nextAt, msk(17, 19, 59, 59, 999));
  const due = planNextRun({ now: msk(17, 19, 59, 59, 999), state: lastChance });
  assert.equal(due.due, true);
  assert.equal(due.nextKind, 'retry');
  assert.equal(due.retrying, true);
});

await test('Блокировка ЕИС: паузы 30→60→120→240 мин, затем до завтра', () => {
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
  assert.equal(st.exhaustedDay, '2026-12-17');
  const plan = planNextRun({ now: msk(17, 19, 30), state: st });
  assert.equal(plan.nextAt, msk(18, 8));
  assert.equal(plan.nextKind, 'auto');
  assert.equal(plan.retrying, false);
  assert.equal(plan.due, false);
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

await test('Ручная ошибка в окне ставит повтор, а ручной успех его отменяет', () => {
  const st = failScan(emptyScheduleState(), { startedAt: msk(17, 10), finishedAt: msk(17, 10, 2), kind: 'manual', blocked: false, error: 'timeout' });
  assert.equal(st.retryAt, msk(17, 10, 5));
  assert.equal(st.lastError, 'timeout');
  assert.equal(st.lastDailyScanDay, null);
  const waiting = planNextRun({ now: msk(17, 10, 2), state: st });
  assert.equal(waiting.nextKind, 'retry');
  assert.equal(waiting.nextAt, msk(17, 10, 5));

  // Ручной успех в окне снимает ошибку и повтор.
  const fixed = succeeded(st, { startedAt: msk(17, 10, 3), finishedAt: msk(17, 10, 4), kind: 'manual' });
  assert.equal(fixed.lastError, null);
  assert.equal(fixed.retryAt, null);
  assert.equal(fixed.exhaustedDay, null);
  assert.equal(fixed.lastDailyScanSource, 'manual');
  assert.equal(planNextRun({ now: msk(17, 10, 4), state: fixed }).nextAt, msk(18, 8));
});

await test('Ручная ошибка после успешной дневной проверки расписание не ломает', () => {
  const done = succeeded(emptyScheduleState(), { startedAt: msk(17, 8), finishedAt: msk(17, 8, 10), kind: 'auto' });
  const st = failScan(done, { startedAt: msk(17, 10), finishedAt: msk(17, 10, 2), kind: 'manual', blocked: false, error: 'timeout' });
  assert.equal(st.lastError, null, 'дневная проверка сделана — серию ошибок не начинаем');
  assert.equal(st.retryAt, null);
  assert.equal(st.exhaustedDay, null);
  assert.equal(st.retryStreak, 0);
  assert.equal(st.lastDailyScanAt, done.lastDailyScanAt);
  assert.equal(st.lastDailyScanSource, 'auto');
  assert.equal(st.lastAutoScanAt, done.lastAutoScanAt);
  assert.equal(planNextRun({ now: msk(17, 10, 3), state: st }).nextAt, msk(18, 8));
});

await test('Ручная ошибка вне окна не создаёт повторов и не сдвигает план', () => {
  const early = failScan(emptyScheduleState(), { startedAt: msk(17, 7), finishedAt: msk(17, 7, 2), kind: 'manual', blocked: false, error: 'timeout' });
  assert.equal(early.lastError, null, 'ошибка остаётся в state.error, расписание не трогаем');
  assert.equal(early.retryAt, null);
  assert.equal(early.exhaustedDay, null);
  assert.equal(early.retryStreak, 0);
  const earlyPlan = planNextRun({ now: msk(17, 7, 2), state: early });
  assert.equal(earlyPlan.nextAt, msk(17, 8));
  assert.equal(earlyPlan.due, false);

  const late = failScan(emptyScheduleState(), { startedAt: msk(17, 21), finishedAt: msk(17, 21, 2), kind: 'manual', blocked: true, error: 'blocked' });
  assert.equal(late.lastError, null);
  assert.equal(late.retryAt, null);
  assert.equal(late.retryStreak, 0);
  const latePlan = planNextRun({ now: msk(17, 21, 2), state: late });
  assert.equal(latePlan.nextAt, msk(18, 8));
  assert.equal(latePlan.due, false);
});

await test('Автозапуск, завершившийся с ошибкой после 20:00, ждёт завтра 08:00', () => {
  const st = failScan(emptyScheduleState(), { startedAt: msk(17, 19, 55), finishedAt: msk(17, 20, 5), kind: 'auto', blocked: false, error: 'fetch failed' });
  assert.equal(st.retryAt, null);
  assert.equal(st.exhaustedDay, '2026-12-17');
  assert.equal(st.lastError, 'fetch failed');
  const plan = planNextRun({ now: msk(17, 20, 5), state: st });
  assert.equal(plan.nextAt, msk(18, 8));
  assert.equal(plan.nextKind, 'auto');
  assert.equal(plan.due, false);
});

await test('Ошибка скана, перешедшего за полночь, не отменяет автозапуск следующего утра', () => {
  // Старт 17.12 19:58 (в окне), падение 18.12 00:03 (уже не в окне): повторов
  // сегодня нет, но exhaustedDay должен относиться к 17-му, а не к 18-му.
  const st = failScan(emptyScheduleState(), {
    startedAt: msk(17, 19, 58), finishedAt: msk(18, 0, 3), kind: 'auto', blocked: false, error: 'fetch failed',
  });
  assert.equal(st.retryAt, null);
  assert.equal(st.exhaustedDay, '2026-12-17');
  assert.equal(st.lastError, 'fetch failed');
  assert.equal(planNextRun({ now: msk(18, 0, 3), state: st }).nextAt, msk(18, 8));
  const restarted = loadScheduleState(() => st, msk(18, 8, 5));
  const plan = planNextRun({ now: msk(18, 8, 5), state: restarted });
  assert.equal(plan.nextAt, msk(18, 8, 5), 'утром 18-го должен быть догон, а не 19-е');
  assert.equal(plan.nextKind, 'auto');
  assert.equal(plan.due, true);
});

await test('Ручная ошибка, пересекающая 08:00, получает повтор в окне', () => {
  const st = failScan(emptyScheduleState(), { startedAt: msk(17, 7, 50), finishedAt: msk(17, 8, 10), kind: 'manual', blocked: false, error: 'timeout' });
  assert.equal(st.retryAt, msk(17, 8, 13));
  assert.equal(st.exhaustedDay, null);
  assert.equal(planNextRun({ now: msk(17, 8, 10), state: st }).nextKind, 'retry');
});

// ── Сохранение состояния и рестарт ───────────────────────────────────────────

await test('Сохранение состояния: рестарт в тот же день не запускает повторное сканирование', () => {
  const store = fakeStore();
  const finishedAt = msk(17, 8, 10);
  store.save(succeeded(emptyScheduleState(), { startedAt: msk(17, 8), finishedAt, kind: 'auto' }));
  assert.equal(store.value.lastDailyScanSource, 'auto');
  assert.equal(store.value.lastDailyScanDay, '2026-12-17');

  // Рестарт в 10:30: дневная проверка уже была — догона нет, ждём завтра 08:00.
  const restarted = loadScheduleState(store.load, msk(17, 10, 30));
  assert.equal(restarted.lastDailyScanAt, ISO(finishedAt));
  assert.equal(restarted.lastDailyScanSource, 'auto');
  assert.equal(restarted.lastAutoScanAt, ISO(finishedAt));
  const plan = planNextRun({ now: msk(17, 10, 30), state: restarted });
  assert.equal(plan.dailyDone, true);
  assert.equal(plan.nextAt, msk(18, 8));
  assert.equal(plan.due, false, 'после рестарта сканирование не запускается повторно');

  // Рестарт на следующий день в окне: вчерашняя проверка день не закрывает — догон.
  const nextDay = loadScheduleState(store.load, msk(18, 9, 15));
  const nextPlan = planNextRun({ now: msk(18, 9, 15), state: nextDay });
  assert.equal(nextPlan.dailyDone, false);
  assert.equal(nextPlan.due, true);
  assert.equal(nextPlan.nextKind, 'auto');
});

await test('Файл schedule-state.json переживает перезапись (JSON-круговорот)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kostroma-schedule-'));
  try {
    assert.equal(SCHEDULE_STATE_FILE, 'schedule-state.json');
    const st = succeeded(emptyScheduleState(), { startedAt: msk(17, 8), finishedAt: msk(17, 8, 10), kind: 'auto' });
    const file = path.join(dir, SCHEDULE_STATE_FILE);
    writeFileSync(file, JSON.stringify(st, null, 1), 'utf8');
    const loaded = loadScheduleState(() => JSON.parse(readFileSync(file, 'utf8')), msk(17, 10, 30));
    assert.deepEqual(loaded, st);
    assert.equal(planNextRun({ now: msk(17, 10, 30), state: loaded }).nextAt, msk(18, 8));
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
  assert.equal(p1.nextKind, 'retry');
  assert.equal(p1.due, false);

  // Рестарт в 08:40 — пауза вышла, повтор запускается сейчас.
  const at0840 = loadScheduleState(store.load, msk(17, 8, 40));
  const p2 = planNextRun({ now: msk(17, 8, 40), state: at0840 });
  assert.equal(p2.nextAt, msk(17, 8, 40));
  assert.equal(p2.nextKind, 'retry');
  assert.equal(p2.due, true);

  // Рестарт после 20:00 — вчерашний повтор неактуален, ждём завтра 08:00.
  const at2100 = loadScheduleState(store.load, msk(17, 21, 0));
  assert.equal(at2100.retryAt, null);
  assert.equal(at2100.lastError, 'ЕИС временно блокирует запросы');
  const p3 = planNextRun({ now: msk(17, 21, 0), state: at2100 });
  assert.equal(p3.nextAt, msk(18, 8));
  assert.equal(p3.nextKind, 'auto');

  // Рестарт на следующий день в окне: старый повтор не мешает догону.
  const nextDay = loadScheduleState(store.load, msk(18, 9, 0));
  assert.equal(nextDay.retryAt, null);
  const p4 = planNextRun({ now: msk(18, 9, 0), state: nextDay });
  assert.equal(p4.due, true);
  assert.equal(p4.nextKind, 'auto');
});

await test('Ошибка с паузой за 20:00: рестарт в том же окне ждёт завтра, а не догоняет', () => {
  const store = fakeStore();
  const blocked = failScan(emptyScheduleState(), { startedAt: msk(17, 19, 30), finishedAt: msk(17, 19, 30), kind: 'auto', blocked: true, error: 'ЕИС временно блокирует запросы' });
  assert.equal(blocked.retryAt, null);
  assert.equal(blocked.exhaustedDay, '2026-12-17');
  store.save(blocked);

  const sameDay = loadScheduleState(store.load, msk(17, 19, 45));
  assert.equal(sameDay.exhaustedDay, '2026-12-17');
  const p1 = planNextRun({ now: msk(17, 19, 45), state: sameDay });
  assert.equal(p1.nextAt, msk(18, 8), 'повтор не помещается в окно — до завтра');
  assert.equal(p1.due, false);
  assert.equal(p1.nextKind, 'auto');

  // На следующий день ограничение снимается — в окне снова возможен догон.
  const nextDay = loadScheduleState(store.load, msk(18, 9, 0));
  assert.equal(nextDay.exhaustedDay, null);
  const p2 = planNextRun({ now: msk(18, 9, 0), state: nextDay });
  assert.equal(p2.due, true);
  assert.equal(p2.nextKind, 'auto');
});

// ── Нормализация состояния ───────────────────────────────────────────────────

await test('Испорченный или неполный schedule-state.json не ломает расписание', () => {
  assert.deepEqual(normalizeScheduleState(null, msk(17, 7)), emptyScheduleState());
  assert.deepEqual(normalizeScheduleState('мусор', msk(17, 7)), emptyScheduleState());
  assert.deepEqual(normalizeScheduleState([1, 2, 3], msk(17, 7)), emptyScheduleState());

  const badSource = normalizeScheduleState({ lastDailyScanAt: ISO(msk(16, 8, 10)), lastDailyScanSource: 'robot' }, msk(17, 7));
  assert.equal(badSource.lastDailyScanSource, null);
  assert.equal(badSource.lastDailyScanDay, '2026-12-16', 'день выводится из московского времени');
  assert.equal(planNextRun({ now: msk(17, 7), state: badSource }).nextAt, msk(17, 8));
  assert.equal(planNextRun({ now: msk(17, 9), state: badSource }).due, true, 'неизвестный источник день не закрывает');

  const utcLate = normalizeScheduleState({ lastDailyScanAt: '2026-12-16T22:30:00.000Z' }, msk(17, 7));
  assert.equal(utcLate.lastDailyScanDay, '2026-12-17', '22:30 UTC 16-го = 01:30 МСК 17-го');

  const brokenAt = normalizeScheduleState({ lastDailyScanAt: 'не дата', lastDailyScanDay: '2026-12-17' }, msk(17, 7));
  assert.equal(brokenAt.lastDailyScanAt, null);
  assert.equal(brokenAt.lastDailyScanDay, null);

  const staleRetry = normalizeScheduleState({ lastError: 'timeout', retryAt: msk(17, 19, 30), retryStreak: 2 }, msk(17, 21));
  assert.equal(staleRetry.retryAt, null, 'после 20:00 повтор неактуален');
  assert.equal(staleRetry.lastError, 'timeout');
  assert.equal(staleRetry.retryStreak, 2);

  const orphanRetry = normalizeScheduleState({ retryAt: msk(17, 8, 30), retryStreak: 3 }, msk(17, 8, 10));
  assert.equal(orphanRetry.retryAt, null, 'без ошибки повтор не нужен');
  assert.equal(orphanRetry.retryStreak, 0);

  assert.equal(normalizeScheduleState({ lastError: 'x'.repeat(900) }, msk(17, 8)).lastError.length, 500);
  assert.equal(normalizeScheduleState({ lastError: '   ' }, msk(17, 8)).lastError, null);

  const futureRetry = normalizeScheduleState({
    lastError: 'timeout', retryAt: msk(17, 8, 30), retryStreak: 1, lastErrorAt: ISO(msk(17, 8, 0)),
    exhaustedDay: '2026-12-17',
  }, msk(17, 8, 10));
  assert.equal(futureRetry.retryAt, msk(17, 8, 30));
  assert.equal(futureRetry.retryStreak, 1);
  assert.equal(futureRetry.exhaustedDay, null, 'одновременно и повтор, и «повторов нет» — быть не может');
});

// ── Объект schedule для /status, /health и страницы ──────────────────────────

await test('scheduleView: строго согласованные поля для /status и /health', () => {
  const st = succeeded(emptyScheduleState(), { startedAt: msk(17, 8), finishedAt: msk(17, 8, 10), kind: 'auto' });
  const plan = planNextRun({ now: msk(17, 8, 11), state: st });
  const view = scheduleView({ state: st, nextAt: plan.nextAt, nextKind: plan.nextKind });
  assert.deepEqual(view, {
    timeZone: 'Europe/Moscow',
    dailyAt: '08:00',
    windowStart: '08:00',
    windowEnd: '20:00',
    lastDailyScanAt: ISO(msk(17, 8, 10)),
    lastDailyScanSource: 'auto',
    lastAutoScanAt: ISO(msk(17, 8, 10)),
    nextAt: msk(18, 8),
    nextKind: 'auto',
    retrying: false,
    lastError: null,
  });
  assert.deepEqual(
    Object.keys(view),
    ['timeZone', 'dailyAt', 'windowStart', 'windowEnd', 'lastDailyScanAt', 'lastDailyScanSource', 'lastAutoScanAt', 'nextAt', 'nextKind', 'retrying', 'lastError'],
  );

  const retryState = failScan(emptyScheduleState(), { startedAt: msk(17, 8), finishedAt: msk(17, 8, 5), kind: 'auto', blocked: false, error: 'fetch failed' });
  const retryPlan = planNextRun({ now: msk(17, 8, 5), state: retryState });
  const retryView = scheduleView({ state: retryState, nextAt: retryPlan.nextAt, nextKind: retryPlan.nextKind });
  assert.equal(retryView.nextAt, msk(17, 8, 8));
  assert.equal(retryView.nextKind, 'retry');
  assert.equal(retryView.retrying, true);
  assert.equal(retryView.lastError, 'fetch failed');
  assert.equal(retryView.lastDailyScanAt, null);

  // Во время сканирования nextAt/nextKind обнуляются, «повтор» не висит.
  const scanning = scheduleView({ state: retryState, nextAt: retryPlan.nextAt, nextKind: retryPlan.nextKind, refreshing: true });
  assert.equal(scanning.nextAt, null);
  assert.equal(scanning.nextKind, null);
  assert.equal(scanning.retrying, false);
  assert.equal(scanning.lastError, 'fetch failed');

  // nextAt всегда совпадает с тем, что сервер положил в state.nextRefreshAt.
  const cases = [
    [msk(17, 7), msk(17, 8), 'auto'],
    [msk(17, 10), msk(17, 10), 'auto'],
    [msk(17, 21), msk(18, 8), 'auto'],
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
  assert.equal(DAILY_AT, '08:00');
  assert.equal(WINDOW_START, '08:00');
  assert.equal(WINDOW_END, '20:00');
  assert.equal(DAY_MS, 24 * 3600 * 1000);
  assert.equal(SCHEDULE_SUMMARY, 'обновление ЕИС: 1 раз в сутки, 08:00–20:00 МСК (автозапуск в 08:00)');
});

// ── Независимость от часового пояса хоста ────────────────────────────────────

await test('Расчёт не зависит от TZ хоста (UTC, Нью-Йорк, Владивосток, Москва)', () => {
  const moduleUrl = pathToFileURL(path.join(ROOT, 'lib', 'schedule.mjs')).href;
  const script = `
    const m = await import(${JSON.stringify(moduleUrl)});
    const times = [Date.UTC(2026, 11, 17, 4, 0, 0), Date.UTC(2026, 11, 17, 7, 0, 0), Date.UTC(2026, 11, 17, 17, 0, 0)];
    const out = times.map(now => {
      const p = m.planNextRun({ now, state: m.emptyScheduleState() });
      return { now, localHour: new Date(now).getHours(), day: m.moscowDayKey(now), clock: m.moscowClock(now), nextAt: p.nextAt, nextKind: p.nextKind, due: p.due, formatted: m.formatMoscow(p.nextAt) };
    });
    console.log(JSON.stringify(out));
  `;
  const expected = [
    { now: Date.UTC(2026, 11, 17, 4, 0, 0), day: '2026-12-17', clock: '07:00:00', nextAt: Date.UTC(2026, 11, 17, 5, 0, 0), nextKind: 'auto', due: false, formatted: '17.12.2026 08:00' },
    { now: Date.UTC(2026, 11, 17, 7, 0, 0), day: '2026-12-17', clock: '10:00:00', nextAt: Date.UTC(2026, 11, 17, 7, 0, 0), nextKind: 'auto', due: true, formatted: '17.12.2026 10:00' },
    { now: Date.UTC(2026, 11, 17, 17, 0, 0), day: '2026-12-17', clock: '20:00:00', nextAt: Date.UTC(2026, 11, 18, 5, 0, 0), nextKind: 'auto', due: false, formatted: '18.12.2026 08:00' },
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
console.log(`\nOK: ${passed} проверок расписания (08:00–20:00 МСК, догон, повторы, рестарт, TZ хоста)`);
