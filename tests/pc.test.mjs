// Проверки пиктограммы «Компьютер» на странице закупок: состояние для цвета
// и пробуждение через тот же wakeService, что у /wake. Без сети: роутер и
// время подменяются заглушками.
import assert from 'node:assert/strict';
import { Presence, WAKE_TIMEOUT_MS, WAKE_RETRY_AFTER_MS } from '../lib/presence.mjs';
import { createPcControl, pcStatus, wakeErrorMessage, PC_WAKE_ERRORS, WAKE_COOLDOWN_MS } from '../lib/pc-control.mjs';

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
    console.log('  FAIL ' + name);
    console.log('       ' + String((e && e.stack) || e).split('\n').slice(0, 6).join('\n       '));
  }
}
const settle = () => new Promise(r => setTimeout(r, 20));

function make({ configured = true, wakeImpl = null } = {}) {
  let now = 10_000_000;
  let stored = null;
  const logs = [];
  const presence = new Presence({
    getClient: () => null,
    getOwnerIds: () => [],
    load: () => stored,
    save: v => { stored = JSON.parse(JSON.stringify(v)); },
    log: s => logs.push(s),
    now: () => now,
    offlineAfterMs: 1000,
    wakeTimeoutMs: 5000,
    powerTtlMs: 500,
    startDelayMs: 0,
  });
  const calls = [];
  const wakeService = {
    status: () => ({ configured, reason: configured ? '' : 'Не заданы переменные: WAKE_MAC' }),
    async wake() { calls.push(now); return wakeImpl ? wakeImpl(now) : { ok: true, detail: 'WoL sent to host: aa:bb:cc:dd:ee:ff.' }; },
  };
  const control = createPcControl({ presence, wakeService, log: s => logs.push(s), now: () => now, wakeCooldownMs: 15000 });
  return { presence, control, calls, logs, advance: ms => { now += ms; }, now: () => now };
}

await test('без активности ПК выключен: серый до проверки, затем красный (offline)', async () => {
  const t = make();
  assert.equal(pcStatus(t.presence, { now: t.now() }).status, 'unknown');
  await t.presence.tick();
  const st = pcStatus(t.presence, { now: t.now() });
  assert.equal(st.status, 'offline');
  assert.equal(st.online, false);
  assert.equal(st.lastSeenAt, null);
});

await test('шлюз DSH отметился — ПК включён (online, зелёный)', async () => {
  const t = make();
  await t.presence.tick();
  t.presence.noteActivity();
  await t.presence.tick();
  const st = pcStatus(t.presence, { now: t.now() });
  assert.equal(st.status, 'online');
  assert.equal(st.online, true);
  assert.match(st.lastSeenAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(t.control.status().configured, true);
});

await test('активность пропала — пиктограмма краснеет, даже пока Presence.tick не успел', async () => {
  const t = make();
  t.presence.noteActivity();
  await t.presence.tick();
  assert.equal(t.control.status().status, 'online');
  t.advance(1001);
  assert.equal(pcStatus(t.presence, { now: t.now() }).status, 'offline', 'через OFFLINE_AFTER_MS без активности — уже offline');
  await t.presence.tick();
  assert.equal(t.presence.state.status, 'offline');
  assert.equal(t.control.status().status, 'offline');
});

await test('после noteWake — жёлтый (waking); когда ПК загрузился — зелёный (online)', async () => {
  const t = make();
  await t.presence.tick();
  t.presence.noteWake();
  assert.equal(t.control.status().status, 'waking');
  await settle();
  assert.equal(t.control.status().status, 'waking', 'таймер ещё не истёк, ПК грузится');
  t.advance(2000);
  t.presence.noteActivity();
  assert.equal(t.control.status().status, 'online', 'активность шлюза сразу делает пиктограмму зелёной');
  await t.presence.tick();
  assert.equal(t.presence.state.status, 'online');
});

await test('если ПК так и не загрузился, через WAKE_TIMEOUT_MS снова красный', async () => {
  const t = make();
  await t.presence.tick();
  t.presence.noteWake();
  await settle();
  t.advance(WAKE_TIMEOUT_MS + 1);
  assert.equal(t.control.status().status, 'offline');
  await t.presence.tick();
  assert.equal(t.presence.state.status, 'offline');
});

await test('выключение через /shutdown: пока ПК на связи — «выключается», потом красный', async () => {
  const t = make();
  t.presence.noteActivity();
  await t.presence.tick();
  assert.equal(t.presence.requestShutdown().ok, true);
  await settle();
  assert.equal(t.control.status().status, 'shutting_down');
  t.advance(1001);
  assert.equal(t.control.status().status, 'offline');
});

await test('нажатие на зелёную пиктограмму (ПК уже включён) не дёргает роутер', async () => {
  const t = make();
  t.presence.noteActivity();
  await t.presence.tick();
  const r = await t.control.wake();
  assert.equal(r.ok, true);
  assert.equal(r.alreadyOnline, true);
  assert.equal(t.calls.length, 0, 'wakeService.wake не вызывался');
  assert.equal(t.control.status().status, 'online');
});

await test('нажатие на красную: роутер вызывается один раз, пиктограмма становится «пробуждаю…»', async () => {
  const t = make();
  await t.presence.tick();
  assert.equal(t.control.status().status, 'offline');
  const r = await t.control.wake();
  await settle();
  assert.equal(r.ok, true);
  assert.equal(t.calls.length, 1, 'ровно один запрос к роутеру');
  assert.equal(t.presence.state.status, 'waking');
  assert.equal(t.control.status().status, 'waking');
  assert.ok(t.presence.state.lastWakeAt > 0, 'Presence помнит время пробуждения');
  const again = await t.control.wake();
  assert.equal(again.ok, true);
  assert.equal(again.alreadyWaking, true);
  assert.equal(t.calls.length, 1, 'повторное нажатие во время загрузки пакет не дублирует');
});

await test('два одновременных нажатия дают один запрос к роутеру', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const t = make({ wakeImpl: async () => { await gate; return { ok: true }; } });
  await t.presence.tick();
  const p1 = t.control.wake();
  const p2 = t.control.wake();
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  await settle();
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(t.calls.length, 1);
});

await test('повторный сигнал: первые 20 секунд не дублируется, после паузы пакет отправляется ещё раз', async () => {
  const t = make();
  await t.presence.tick();
  const first = await t.control.wake();
  await settle();
  assert.equal(first.ok, true);
  assert.equal(t.calls.length, 1);
  t.advance(WAKE_RETRY_AFTER_MS - 1);
  const early = await t.control.wake();
  assert.equal(early.alreadyWaking, true);
  assert.equal(t.calls.length, 1, 'ранний повтор не отправляет второй пакет');
  t.advance(1);
  const retry = await t.control.wake();
  await settle();
  assert.equal(retry.ok, true);
  assert.equal(t.calls.length, 2, 'после паузы разрешён повторный магический пакет');
  assert.equal(t.presence.state.status, 'waking');
  assert.equal(t.presence.state.lastWakeAt, t.now(), 'таймер ожидания начинается заново');
  t.advance(WAKE_RETRY_AFTER_MS + 1);
  t.presence.noteActivity();
  await t.presence.tick();
  assert.equal(t.control.status().status, 'online', 'после повтора ПК всё равно становится зелёным по активности DSH');
});

await test('ошибка роутера: ok:false, понятный текст, статус остаётся offline; частый повтор — too_often', async () => {
  const t = make({ wakeImpl: async () => ({ ok: false, code: 'unavailable' }) });
  await t.presence.tick();
  const r = await t.control.wake();
  await settle();
  assert.equal(r.ok, false);
  assert.equal(r.code, 'unavailable');
  assert.equal(t.control.status().status, 'offline', 'неудачная попытка не рисует «пробуждается»');
  assert.equal(t.presence.state.lastWakeAt, 0);
  assert.equal(t.calls.length, 1);
  const again = await t.control.wake();
  assert.equal(again.ok, false);
  assert.equal(again.code, 'too_often');
  assert.equal(t.calls.length, 1, 'в период охлаждения роутер не вызывается');
  assert.equal(wakeErrorMessage('too_often'), PC_WAKE_ERRORS.too_often);
  assert.equal(WAKE_COOLDOWN_MS <= WAKE_TIMEOUT_MS, true);
  t.advance(15001);
  const third = await t.control.wake();
  assert.equal(third.ok, false);
  assert.equal(third.code, 'unavailable');
  assert.equal(t.calls.length, 2, 'после охлаждения можно попробовать снова');
});

await test('неверный доступ к роутеру не маскируется под сетевую ошибку', async () => {
  const t = make({ wakeImpl: async () => ({ ok: false, code: 'auth_failed' }) });
  await t.presence.tick();
  const r = await t.control.wake();
  assert.equal(r.ok, false);
  assert.equal(r.code, 'auth_failed');
  assert.match(wakeErrorMessage('auth_failed'), /не принял служебный доступ/);
});

await test('неизвестный код ошибки превращается в unavailable с общим текстом', async () => {
  const t = make({ wakeImpl: async () => ({ ok: false, code: 'boom' }) });
  await t.presence.tick();
  const r = await t.control.wake();
  assert.deepEqual(r, { ok: false, code: 'unavailable' });
  assert.equal(wakeErrorMessage('boom'), PC_WAKE_ERRORS.bad_response);
  assert.equal(wakeErrorMessage('toString'), PC_WAKE_ERRORS.bad_response);
});

await test('если пробуждение не настроено, роутер не вызывается и configured:false', async () => {
  const t = make({ configured: false });
  await t.presence.tick();
  assert.equal(t.control.status().configured, false);
  const r = await t.control.wake();
  assert.equal(r.ok, false);
  assert.equal(r.code, 'not_configured');
  assert.equal(t.calls.length, 0);
  assert.match(wakeErrorMessage('not_configured'), /пока не настроено/);
});

await test('исключение в wakeService не роняет сервер и не выдаёт секреты', async () => {
  const t = make({ wakeImpl: async () => { throw new Error('connect ECONNREFUSED https://secret-router.keenetic.link/auth'); } });
  await t.presence.tick();
  const r = await t.control.wake();
  assert.deepEqual(r, { ok: false, code: 'unavailable' });
  assert.equal(t.control.status().status, 'offline');
});

await test('ответ API содержит только состояние пиктограммы, без личных id и секретов', async () => {
  const t = make();
  t.presence.noteActivity();
  await t.presence.tick();
  const view = { ok: true, ...t.control.status() };
  assert.deepEqual(Object.keys(view).sort(), ['configured', 'lastSeenAt', 'lastWakeAt', 'ok', 'online', 'status', 'updatedAt']);
  const json = JSON.stringify(view);
  assert.equal(/router|keenetic|password|mac|login|token|owner/i.test(json.replace(/"updatedAt":"[^"]+"/g, '')), false);
});

// ── итог ──────────────────────────────────────────────────────────────────────
if (failed) {
  console.log(`\nПРОВАЛЕНО: ${failed} из ${passed + failed}`);
  process.exit(1);
}
console.log(`\nOK: ${passed} проверок пиктограммы компьютера`);
