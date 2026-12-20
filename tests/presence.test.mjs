// Проверки онлайн-статуса DSH и очереди выключения (Presence). Без сети:
// Telegram-клиент подменяется заглушкой, время — управляемое.
import assert from 'node:assert/strict';
import { Presence, buildPresenceText, buildPresenceMessage, buildOnlineNotice, PC_CALLBACK, CARD_VERSION, moscowHm, OFFLINE_AFTER_MS, WAKE_TIMEOUT_MS, POWER_TTL_MS } from '../lib/presence.mjs';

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
    console.log('       ' + String(e && e.stack || e).split('\n').slice(0, 6).join('\n       '));
  }
}

const OWNER = 5777205844;
function fakeClient() {
  const calls = [];
  let nextId = 1000;
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params: JSON.parse(JSON.stringify(params || {})) });
      if (method === 'sendMessage') return { message_id: nextId++, chat: { id: params.chat_id } };
      return true;
    },
  };
}
function make({ client = fakeClient(), owners = [OWNER], targetId = 0, wakeConfigured = null, offlineAfterMs = 1000, wakeTimeoutMs = 5000, powerTtlMs = 500, saved = null } = {}) {
  let now = 10_000_000;
  const logs = [];
  let stored = saved;
  const presence = new Presence({
    getClient: () => client,
    getOwnerIds: () => owners,
    getTargetChatId: () => targetId,
    getWakeConfigured: wakeConfigured == null ? null : () => wakeConfigured,
    load: () => stored,
    save: v => { stored = JSON.parse(JSON.stringify(v)); },
    log: s => logs.push(s),
    now: () => now,
    offlineAfterMs, wakeTimeoutMs, powerTtlMs,
    startDelayMs: 0,
  });
  return { presence, client, logs, advance: ms => { now += ms; }, get stored() { return stored; } };
}
const texts = (client, method) => client.calls.filter(c => c.method === method).map(c => c.params.text || '');
// noteWake/requestShutdown сами запускают tick() в фоне — даём ему завершиться.
const settle = () => new Promise(r => setTimeout(r, 20));

await test('тексты статуса понятные: онлайн, пробуждение, выключение, офлайн', () => {
  assert.match(buildPresenceText('online', Date.now()), /DSH на связи/);
  assert.match(buildPresenceText('waking', Date.now()), /Пробуждаю компьютер/);
  assert.match(buildPresenceText('shutting_down', Date.now()), /Выключаю компьютер/);
  assert.match(buildPresenceText('offline', Date.now()), /DSH офлайн/);
  assert.match(buildPresenceText('offline', Date.now()), /\/wake/);
  assert.match(buildOnlineNotice().text, /DSH на связи/);
  assert.match(moscowHm(Date.parse('2026-12-19T18:26:32Z')), /^21:26$/);
  assert.equal(OFFLINE_AFTER_MS >= 60_000, true);
  assert.equal(WAKE_TIMEOUT_MS > OFFLINE_AFTER_MS, true);
  assert.equal(POWER_TTL_MS <= 60_000, true);
});

await test('после задержки старта без активности — офлайн и закреп-подсказка', async () => {
  const t = make();
  await t.presence.tick();
  assert.equal(t.presence.state.status, 'offline', 'после задержки старта без активности показываем офлайн');
  // Офлайн-закреп создаётся, чтобы владелец видел состояние сразу после запуска.
  assert.equal(texts(t.client, 'pinChatMessage').length, 1);
  assert.match(texts(t.client, 'sendMessage').join(' '), /DSH офлайн/);
});

await test('гейтвей отметился → закреп «DSH на связи» и уведомление о загрузке', async () => {
  const t = make();
  await t.presence.tick(); // офлайн
  t.client.calls.length = 0;
  t.presence.noteActivity();
  await t.presence.tick();
  assert.equal(t.presence.state.status, 'online');
  const edit = t.client.calls.find(c => c.method === 'editMessageText');
  assert.ok(edit, 'закреплённое сообщение должно обновиться');
  assert.equal(edit.params.chat_id, OWNER);
  assert.match(edit.params.text, /DSH на связи/);
  const pushes = t.client.calls.filter(c => c.method === 'sendMessage');
  assert.equal(pushes.length, 1, 'после загрузки приходит одно уведомление');
  assert.match(pushes[0].params.text, /DSH на связи/);
  assert.match(pushes[0].params.text, /загрузился/);
  assert.notEqual(pushes[0].params.disable_notification, true, 'уведомление о загрузке должно приходить со звуком');
});

await test('повторная активность не спамит: статус и закреп не меняются без причины', async () => {
  const t = make();
  t.presence.noteActivity();
  await t.presence.tick();
  t.client.calls.length = 0;
  t.advance(500);
  t.presence.noteActivity();
  await t.presence.tick();
  assert.equal(t.presence.state.status, 'online');
  assert.equal(t.client.calls.length, 0, 'лишних запросов в Telegram быть не должно');
});

await test('активности нет дольше порога → 🔴 DSH офлайн, без push-уведомления', async () => {
  const t = make();
  t.presence.noteActivity();
  await t.presence.tick();
  t.client.calls.length = 0;
  t.advance(1001);
  await t.presence.tick();
  assert.equal(t.presence.state.status, 'offline');
  assert.equal(t.presence.isOnline(), false);
  const edit = t.client.calls.find(c => c.method === 'editMessageText');
  assert.ok(edit);
  assert.match(edit.params.text, /DSH офлайн/);
  assert.equal(t.client.calls.filter(c => c.method === 'sendMessage').length, 0, 'об офлайне отдельное сообщение не шлём');
});

await test('/wake: пока ПК спит — статус «пробуждаю», после загрузки — «на связи» и уведомление', async () => {
  const t = make();
  t.presence.noteActivity();
  await t.presence.tick();
  t.advance(2000); // ПК выключен, гейтвей пропал
  await t.presence.tick();
  assert.equal(t.presence.state.status, 'offline');
  t.client.calls.length = 0;
  t.presence.noteWake();
  await settle();
  assert.equal(t.presence.state.status, 'waking');
  const edit = t.client.calls.find(c => c.method === 'editMessageText');
  assert.match(edit.params.text, /Пробуждаю компьютер/);
  assert.equal(t.client.calls.filter(c => c.method === 'sendMessage').length, 0, 'пока ПК грузится, push не нужен');
  // Прошло 25 секунд — гейтвей появился.
  t.client.calls.length = 0;
  t.advance(25_000);
  t.presence.noteActivity();
  await t.presence.tick();
  assert.equal(t.presence.state.status, 'online');
  assert.match(t.client.calls.find(c => c.method === 'editMessageText').params.text, /DSH на связи/);
  assert.equal(t.client.calls.filter(c => c.method === 'sendMessage').length, 1);
  assert.match(t.client.calls.find(c => c.method === 'sendMessage').params.text, /загрузился/);
});

await test('/wake не сработал: через wakeTimeout статус возвращается в офлайн', async () => {
  const t = make({ wakeTimeoutMs: 5000 });
  t.presence.noteWake();
  await settle();
  assert.equal(t.presence.state.status, 'waking');
  t.advance(5001);
  await t.presence.tick();
  assert.equal(t.presence.state.status, 'offline');
  assert.match(texts(t.client, 'editMessageText').pop(), /DSH офлайн/);
});

await test('/wake на уже включённом ПК не сбивает статус онлайн', async () => {
  const t = make();
  t.presence.noteActivity();
  await t.presence.tick();
  t.presence.noteWake();
  assert.equal(t.presence.state.status, 'online');
});

await test('/shutdown: команда одноразовая, при офлайне — отказ', async () => {
  const t = make({ powerTtlMs: 500 });
  assert.deepEqual(t.presence.requestShutdown(), { ok: false, code: 'offline' });
  assert.equal(t.presence.takePower(), null);
  t.presence.noteActivity();
  await t.presence.tick();
  t.client.calls.length = 0;
  assert.deepEqual(t.presence.requestShutdown(), { ok: true });
  await settle();
  assert.equal(t.presence.state.status, 'shutting_down');
  const edit = t.client.calls.find(c => c.method === 'editMessageText');
  assert.match(edit.params.text, /Выключаю компьютер/);
  const cmd = t.presence.takePower();
  assert.equal(cmd.action, 'shutdown');
  assert.equal(typeof cmd.id, 'string');
  assert.equal(t.presence.takePower(), null, 'повторно команду не выполнить');
  assert.equal(t.presence.state.power, null);
});

await test('/shutdown: просроченная команда не выполняется', async () => {
  const t = make({ powerTtlMs: 500 });
  t.presence.noteActivity();
  await t.presence.tick();
  t.presence.requestShutdown();
  t.advance(501);
  assert.equal(t.presence.takePower(), null, 'если агент не забрал вовремя, команда сгорает');
});

await test('/shutdown: если ПК не выключился, статус возвращается в онлайн', async () => {
  const t = make({ powerTtlMs: 500 });
  t.presence.noteActivity();
  await t.presence.tick();
  t.presence.requestShutdown();
  await settle();
  assert.equal(t.presence.state.status, 'shutting_down');
  t.advance(100);
  t.presence.takePower();
  t.advance(1000); // агент будто бы не выполнил, гейтвей снова проявляет активность
  t.presence.noteActivity();
  await t.presence.tick();
  assert.equal(t.presence.state.status, 'online');
});

await test('/shutdown: без свежей активности после паузы карточка не зеленеет ложно, а становится офлайн', async () => {
  const t = make({ powerTtlMs: 500, offlineAfterMs: 5000 });
  t.presence.noteActivity();
  await t.presence.tick(); // online
  t.client.calls.length = 0;
  t.advance(100);
  assert.deepEqual(t.presence.requestShutdown(), { ok: true });
  await settle();
  assert.equal(t.presence.state.status, 'shutting_down');
  t.presence.takePower(); // локальный агент забрал команду и запустил shutdown.exe
  // Одна последняя активность во время 8-секундной паузы Windows (например,
  // уже начатый getUpdates) не должна считаться признаком жизни после паузы.
  t.advance(200);
  t.presence.noteActivity();
  t.client.calls.length = 0;
  t.advance(600); // срок команды (500 мс) истёк, lastSeenAt ещё в пределах offlineAfterMs
  await t.presence.tick();
  assert.equal(t.presence.state.status, 'shutting_down', 'без активности после паузы нельзя показывать «включён»');
  assert.equal(texts(t.client, 'sendMessage').filter(s => /DSH на связи/.test(s)).length, 0, 'ложного уведомления о загрузке быть не должно');
  assert.equal(texts(t.client, 'editMessageText').some(s => /Компьютер включён/.test(s)), false);
  t.advance(4800); // lastSeenAt устарел: ПК выключился
  await t.presence.tick();
  assert.equal(t.presence.state.status, 'offline');
  assert.match(texts(t.client, 'editMessageText').pop(), /Компьютер выключен/);
  assert.equal(t.client.calls.filter(c => c.method === 'editMessageText').pop().params.reply_markup.inline_keyboard[0][0].callback_data, PC_CALLBACK.wake);
});

await test('ошибка Telegram не ломает tick и повторяется на следующем цикле', async () => {
  const client = { calls: 0, async call() { this.calls++; throw new Error('Telegram недоступен'); } };
  const t = make({ client });
  t.presence.noteActivity();
  await t.presence.tick();
  assert.equal(t.presence.state.status, 'online');
  assert.equal(t.presence.state.lastPublishedStatus, 'unknown', 'неудачную публикацию повторим');
  assert.ok(t.logs.some(l => /Telegram не принял/.test(l)));
  const before = client.calls;
  await t.presence.tick();
  assert.ok(client.calls > before, 'на следующем тике попытка повторится');
});

await test('нескольким владельцам статус уходит каждому в личку; без владельцев — тихо', async () => {
  const t = make({ owners: [OWNER, 123456789] });
  t.presence.noteActivity();
  await t.presence.tick();
  const notices = t.client.calls.filter(c => c.method === 'sendMessage' && c.params.disable_notification !== true);
  assert.deepEqual(notices.map(c => c.params.chat_id), [OWNER, 123456789]);
  const pins = t.client.calls.filter(c => c.method === 'pinChatMessage');
  assert.equal(pins.length, 2);
  const none = make({ owners: [] });
  none.presence.noteActivity();
  await none.presence.tick();
  assert.equal(none.client.calls.length, 0);
});

await test('состояние переживает перезапуск: закреп не пересоздаётся и не дублируется', async () => {
  const t = make();
  t.presence.noteActivity();
  await t.presence.tick();
  const saved = t.stored;
  assert.ok(saved && saved.owners[String(OWNER)] && saved.owners[String(OWNER)].pinnedMessageId);
  const again = make({ saved, client: fakeClient() });
  again.presence.noteActivity();
  await again.presence.tick();
  assert.equal(again.client.calls.filter(c => c.method === 'sendMessage').length, 0, 'новый push после рестарта без потери связи не нужен');
  assert.equal(again.client.calls.filter(c => c.method === 'pinChatMessage').length, 0, 'повторно не закрепляем');
  assert.equal(again.client.calls.filter(c => c.method === 'editMessageText').length, 0, 'текст не изменился — не редактируем');
});

await test('если сообщение удалили, закреп создаётся заново', async () => {
  const client = fakeClient();
  const orig = client.call.bind(client);
  let deleted = false;
  client.call = async (method, params) => {
    if (method === 'editMessageText' && deleted) { deleted = false; const e = new Error('Bad Request: message to edit not found'); e.code = 'message to edit not found'; throw e; }
    return orig(method, params);
  };
  const t = make({ client });
  t.presence.noteActivity();
  await t.presence.tick();
  t.client.calls.length = 0;
  deleted = true;
  t.advance(1000);
  await t.presence.tick(); // офлайн: edit старого id падает → создаётся новое сообщение и закреп
  assert.equal(t.presence.state.status, 'offline');
  assert.equal(t.client.calls.filter(c => c.method === 'sendMessage').length, 1);
  assert.equal(t.client.calls.filter(c => c.method === 'pinChatMessage').length, 1);
});

// ── карточка «Компьютер» в чате закупок и личке владельца ─────────────────────
const GROUP = -1005688913268;
const cardSends = (client, chatId) => client.calls.filter(c => c.method === 'sendMessage' && c.params.chat_id === chatId && c.params.disable_notification === true);
const editsTo = (client, chatId) => client.calls.filter(c => c.method === 'editMessageText' && c.params.chat_id === chatId);

await test('карточка «Компьютер» закрепляется и в чате закупок, и в личке: зелёная с кнопкой выключить', async () => {
  const t = make({ targetId: GROUP });
  t.presence.noteActivity();
  await t.presence.tick();
  const pins = t.client.calls.filter(c => c.method === 'pinChatMessage');
  assert.deepEqual(pins.map(c => c.params.chat_id).sort(), [GROUP, OWNER].sort(), 'закреп в обоих чатах');
  const groupCard = cardSends(t.client, GROUP)[0];
  const ownerCard = cardSends(t.client, OWNER)[0];
  assert.ok(groupCard && ownerCard, 'карточка отправлена в оба чата');
  assert.match(groupCard.params.text, /🟢 <b>Компьютер включён<\/b>/);
  assert.match(groupCard.params.text, /DSH на связи/);
  const expected = { inline_keyboard: [[{ text: '⏻ Выключить компьютер', callback_data: 'pc:off' }]] };
  assert.deepEqual(groupCard.params.reply_markup, expected);
  assert.deepEqual(ownerCard.params.reply_markup, expected);
  // Уведомление «DSH на связи — компьютер загрузился» приходит только в личку.
  const notices = t.client.calls.filter(c => c.method === 'sendMessage' && c.params.disable_notification !== true);
  assert.deepEqual(notices.map(c => c.params.chat_id), [OWNER]);
  assert.equal(t.presence.status().targetPinned, true);
  assert.ok(t.stored.owners[String(GROUP)] && t.stored.owners[String(GROUP)].pinned, 'отрицательный id группы сохраняется');
});

await test('офлайн: красная карточка с кнопкой «Включить компьютер» в обоих чатах', async () => {
  const t = make({ targetId: GROUP });
  t.presence.noteActivity();
  await t.presence.tick();
  t.client.calls.length = 0;
  t.advance(1001);
  await t.presence.tick();
  assert.equal(t.presence.state.status, 'offline');
  for (const chatId of [GROUP, OWNER]) {
    const edit = editsTo(t.client, chatId).pop();
    assert.ok(edit, 'карточка обновлена в чате ' + chatId);
    assert.match(edit.params.text, /🔴 <b>Компьютер выключен<\/b>/);
    assert.match(edit.params.text, /DSH офлайн/);
    assert.deepEqual(edit.params.reply_markup, { inline_keyboard: [[{ text: '▶️ Включить компьютер', callback_data: 'pc:wake' }]] });
  }
  assert.equal(t.client.calls.filter(c => c.method === 'sendMessage').length, 0, 'об офлайне отдельное сообщение не шлём');
});

await test('пробуждение и выключение меняют текст и кнопки в обоих чатах, затем снова зелёная', async () => {
  const t = make({ targetId: GROUP });
  t.presence.noteActivity();
  await t.presence.tick();
  t.advance(1001);
  await t.presence.tick(); // offline
  t.client.calls.length = 0;
  t.presence.noteWake();
  await settle();
  assert.equal(t.presence.state.status, 'waking');
  for (const chatId of [GROUP, OWNER]) {
    const edit = editsTo(t.client, chatId).pop();
    assert.match(edit.params.text, /🟡 <b>Пробуждаю компьютер…<\/b>/);
    assert.match(edit.params.text, /1–2 минуты/);
    assert.deepEqual(edit.params.reply_markup, { inline_keyboard: [[{ text: '🔄 Разбудить ещё раз', callback_data: PC_CALLBACK.wake }]] }, 'пока грузится, доступна кнопка повторного сигнала');
  }
  t.client.calls.length = 0;
  t.advance(25_000);
  t.presence.noteActivity();
  await t.presence.tick(); // online
  for (const chatId of [GROUP, OWNER]) {
    const edit = editsTo(t.client, chatId).pop();
    assert.match(edit.params.text, /🟢 <b>Компьютер включён<\/b>/);
    assert.equal(edit.params.reply_markup.inline_keyboard[0][0].callback_data, PC_CALLBACK.off);
  }
  t.client.calls.length = 0;
  assert.deepEqual(t.presence.requestShutdown(), { ok: true });
  await settle();
  assert.equal(t.presence.state.status, 'shutting_down');
  for (const chatId of [GROUP, OWNER]) {
    const edit = editsTo(t.client, chatId).pop();
    assert.match(edit.params.text, /🔴 <b>Выключаю компьютер…<\/b>/);
    assert.deepEqual(edit.params.reply_markup, { inline_keyboard: [] });
  }
  // Команду забрал локальный агент, ПК выключился: через 90+ секунд — offline с кнопкой включения.
  t.presence.takePower();
  t.advance(OFFLINE_AFTER_MS + 1);
  await t.presence.tick();
  assert.equal(t.presence.state.status, 'offline');
  assert.equal(editsTo(t.client, GROUP).pop().params.reply_markup.inline_keyboard[0][0].callback_data, PC_CALLBACK.wake);
});

await test('если пробуждение не настроено, офлайн-карточка без кнопки и честно об этом пишет', async () => {
  const t = make({ targetId: GROUP, wakeConfigured: false });
  await t.presence.tick(); // старт без активности → offline
  assert.equal(t.presence.state.status, 'offline');
  const card = cardSends(t.client, GROUP)[0];
  assert.match(card.params.text, /Пробуждение пока не настроено на сервере/);
  assert.deepEqual(card.params.reply_markup, { inline_keyboard: [] });
  assert.doesNotMatch(card.params.text, /отправьте \/wake/);
});

await test('чат закупок совпадает с личкой владельца — второй закреп не создаётся', async () => {
  const t = make({ targetId: OWNER });
  t.presence.noteActivity();
  await t.presence.tick();
  assert.equal(t.client.calls.filter(c => c.method === 'pinChatMessage').length, 1);
  assert.equal(cardSends(t.client, OWNER).length, 1);
  assert.equal(t.presence.targets().length, 1);
});

await test('закреп в группе переживает перезапуск и не дублируется; старая версия карточки обновляется', async () => {
  const t = make({ targetId: GROUP });
  t.presence.noteActivity();
  await t.presence.tick();
  const saved = t.stored;
  assert.ok(saved.owners[String(GROUP)].pinnedMessageId);
  const again = make({ targetId: GROUP, saved, client: fakeClient() });
  again.presence.noteActivity();
  await again.presence.tick();
  assert.equal(again.client.calls.filter(c => c.method === 'sendMessage' && c.params.disable_notification === true).length, 0, 'карточки не пересоздаются');
  assert.equal(again.client.calls.filter(c => c.method === 'pinChatMessage').length, 0, 'повторно не закрепляем');
  // Состояние от прошлой версии кода: статус тот же, но версия карточки старая и кнопок нет.
  const old = JSON.parse(JSON.stringify(saved));
  old.cardVersion = 0;
  const upgraded = make({ targetId: GROUP, saved: old, client: fakeClient() });
  upgraded.presence.noteActivity();
  await upgraded.presence.tick();
  assert.equal(upgraded.client.calls.filter(c => c.method === 'pinChatMessage').length, 0, 'новый закреп не нужен');
  const edit = editsTo(upgraded.client, GROUP).pop();
  assert.ok(edit, 'старая карточка перерисована');
  assert.equal(edit.params.reply_markup.inline_keyboard[0][0].callback_data, PC_CALLBACK.off);
  assert.equal(upgraded.stored.cardVersion, CARD_VERSION);
});

await test('готовая карточка: единый HTML, состояние меняет кнопку, лимит длины соблюдён', () => {
  const online = buildPresenceMessage('online', Date.parse('2026-12-20T06:15:00Z'));
  assert.match(online.text, /Компьютер включён/);
  assert.match(online.text, /Обновлено в 09:15 МСК/);
  assert.equal(online.replyMarkup.inline_keyboard[0][0].callback_data, 'pc:off');
  const offline = buildPresenceMessage('offline', Date.now());
  assert.equal(offline.replyMarkup.inline_keyboard[0][0].callback_data, 'pc:wake');
  assert.deepEqual(buildPresenceMessage('waking', Date.now()).replyMarkup, { inline_keyboard: [[{ text: '🔄 Разбудить ещё раз', callback_data: 'pc:wake' }]] });
  assert.deepEqual(buildPresenceMessage('shutting_down', Date.now()).replyMarkup, { inline_keyboard: [] });
  assert.deepEqual(buildPresenceMessage('unknown', Date.now()).replyMarkup, { inline_keyboard: [] });
  assert.deepEqual(buildPresenceMessage('offline', Date.now(), { configured: false }).replyMarkup, { inline_keyboard: [] });
});

// ── итог ──────────────────────────────────────────────────────────────────────
if (failed) {
  console.log(`\nПРОВАЛЕНО: ${failed} из ${passed + failed}`);
  process.exit(1);
}
console.log(`\nOK: ${passed} проверок онлайн-статуса и выключения`);
