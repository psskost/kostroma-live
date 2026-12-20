// Проверки подписи Telegram WebApp initData для мини-приложения «Компьютер».
// Подпись считается ключом HMAC-SHA256 на токен бота; без неё и без user id
// владельца сервер не должен ни включать, ни выключать ПК.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  verifyInitData, signInitData, parseInitData, buildDataCheckString, describeInitFailure,
  pcMenuButton, installPcMenuButtons,
} from '../lib/pc-app.mjs';
import { BOT_MENU, groupMenuCommands, installGroupMenu } from '../lib/commands.mjs';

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

const TOKEN = '1234567890:TEST_TOKEN_abcdefghijklmnopqrstuv';
const NOW = 1797765000000; // фиксированное время, чтобы тест не зависел от часов
const USER = { id: 7074094077, first_name: 'Владелец', username: 'owner' };
const OWNERS = [7074094077, 5777205844];

function makeData(over = {}) {
  const authDate = Math.floor(NOW / 1000) - 60;
  return {
    query_id: 'AAHdF6IQAAAAAN0XohDhrOrc',
    user: JSON.stringify(USER),
    auth_date: String(authDate),
    ...over,
  };
}

await test('корректная подпись Telegram принимается, пользователь распознан', () => {
  const initData = signInitData(makeData(), TOKEN);
  const r = verifyInitData(initData, TOKEN, { now: NOW, allowedUserIds: OWNERS });
  assert.equal(r.ok, true);
  assert.equal(r.user.id, 7074094077);
  assert.equal(r.user.username, 'owner');
  assert.equal(r.queryId, 'AAHdF6IQAAAAAN0XohDhrOrc');
});

await test('подмена user в подписанных данных отклоняется', () => {
  const initData = signInitData(makeData(), TOKEN);
  const p = new URLSearchParams(initData);
  p.set('user', JSON.stringify({ id: 123456789, first_name: 'Чужой' }));
  const r = verifyInitData(p.toString(), TOKEN, { now: NOW, allowedUserIds: OWNERS });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'bad_signature');
});

await test('подпись другим токеном (другой бот) не принимается', () => {
  const initData = signInitData(makeData(), '9999999999:OTHER_BOT_TOKEN_abcdefghijklmnop');
  const r = verifyInitData(initData, TOKEN, { now: NOW, allowedUserIds: OWNERS });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'bad_signature');
});

await test('просроченная подпись (старше суток) отклоняется', () => {
  const oldAuth = Math.floor(NOW / 1000) - 24 * 60 * 60 - 1;
  const initData = signInitData(makeData({ auth_date: String(oldAuth) }), TOKEN);
  const r = verifyInitData(initData, TOKEN, { now: NOW, allowedUserIds: OWNERS });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'expired');
});

await test('пользователь не из списка владельцев получает forbidden', () => {
  const initData = signInitData(makeData({ user: JSON.stringify({ id: 123456789, first_name: 'Чужой' }) }), TOKEN);
  const r = verifyInitData(initData, TOKEN, { now: NOW, allowedUserIds: OWNERS });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'forbidden');
});

await test('пустые данные и мусор отклоняются без исключений', () => {
  for (const bad of ['', null, undefined, 'не query-string', 'user=1&hash=zz']) {
    const r = verifyInitData(bad, TOKEN, { now: NOW, allowedUserIds: OWNERS });
    assert.equal(r.ok, false);
    assert.ok(['missing', 'bad_signature'].includes(r.reason), 'reason=' + r.reason);
  }
});

await test('дата из будущего (более 5 минут) отклоняется', () => {
  const future = Math.floor(NOW / 1000) + 3600;
  const initData = signInitData(makeData({ auth_date: String(future) }), TOKEN);
  const r = verifyInitData(initData, TOKEN, { now: NOW, allowedUserIds: OWNERS });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'bad_auth_date');
});

await test('без токена бота проверка невозможна', () => {
  const initData = signInitData(makeData(), TOKEN);
  const r = verifyInitData(initData, '', { now: NOW, allowedUserIds: OWNERS });
  assert.equal(r.ok, false);
});

await test('data_check_string: поля кроме hash, по алфавиту, через перевод строки', () => {
  const entries = parseInitData('user=%7B%22id%22%3A1%7D&auth_date=100&query_id=q&hash=aa');
  const s = buildDataCheckString(entries);
  assert.equal(s, 'auth_date=100\nquery_id=q\nuser={"id":1}');
});

await test('подпись совпадает с формулой Telegram: HMAC(WebAppData, token) → HMAC(data_check_string)', () => {
  const fields = { auth_date: '1797764940', query_id: 'q1', user: '{"id":7074094077}' };
  const secret = createHmac('sha256', 'WebAppData').update(TOKEN).digest();
  const dcs = 'auth_date=1797764940\nquery_id=q1\nuser={"id":7074094077}';
  const want = createHmac('sha256', secret).update(dcs).digest('hex');
  const initData = signInitData(fields, TOKEN);
  assert.equal(new URLSearchParams(initData).get('hash'), want);
  const r = verifyInitData(initData, TOKEN, { now: NOW, allowedUserIds: [] });
  assert.equal(r.ok, true);
});

await test('человекочитаемые причины отказа не пустые', () => {
  for (const reason of ['missing', 'bad_signature', 'bad_auth_date', 'expired', 'no_user', 'forbidden', 'not_configured']) {
    assert.ok(describeInitFailure(reason).length > 3);
  }
});

await test('кнопка меню — web_app со ссылкой на /pc', () => {
  const b = pcMenuButton('https://example.test/pc');
  assert.equal(b.type, 'web_app');
  assert.equal(b.web_app.url, 'https://example.test/pc');
  assert.ok(b.text.length > 0);
});

await test('установка кнопки меню: setChatMenuButton каждому владельцу один раз', async () => {
  const calls = [];
  const client = { call: async (method, params) => { calls.push({ method, params }); return true; } };
  const r = await installPcMenuButtons(client, { chatIds: [7074094077, 5777205844, 7074094077], url: 'https://example.test/pc' });
  assert.equal(r.ok, true);
  assert.equal(r.installed, 2);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.method === 'setChatMenuButton'));
  assert.equal(calls[0].params.menu_button.web_app.url, 'https://example.test/pc');
  assert.equal(calls[0].params.chat_id, 7074094077);
});

await test('сбой установки одному владельцу не мешает второму', async () => {
  const calls = [];
  const client = { call: async (method, params) => {
    calls.push(params.chat_id);
    if (params.chat_id === 7074094077) throw new Error('сеть недоступна');
    return true;
  } };
  const logs = [];
  const r = await installPcMenuButtons(client, { chatIds: [7074094077, 5777205844], url: 'https://example.test/pc', log: m => logs.push(m) });
  assert.equal(r.ok, false);
  assert.equal(r.installed, 1);
  assert.equal(r.failed, 1);
  assert.deepEqual(calls, [7074094077, 5777205844]);
  assert.ok(logs.some(m => /не установлено/.test(m)));
  assert.ok(logs.some(m => /меню установлено/.test(m)));
});

await test('меню группы: все команды закупок из BOT_MENU, включая «Компьютер» (/pc)', () => {
  const cmds = groupMenuCommands();
  assert.deepEqual(cmds, BOT_MENU);
  assert.ok(cmds.length > 1);
  const names = cmds.map(c => c.command);
  for (const name of ['start', 'list', 'today', 'week', 'region', 'status', 'refresh', 'key', 'topics', 'on', 'off', 'pc', 'wake', 'shutdown', 'help']) {
    assert.ok(names.includes(name), 'в меню группы нет команды ' + name);
  }
  assert.ok(/компьютер/i.test(cmds.find(c => c.command === 'pc').description));
});

await test('установка меню группы: setMyCommands для all_group_chats и этого чата, владельцев не трогает', async () => {
  const calls = [];
  const client = { call: async (method, params) => { calls.push({ method, params }); return true; } };
  const r = await installGroupMenu(client, { chatId: -1005688913268 });
  assert.equal(r.ok, true);
  assert.equal(r.installed, 2);
  assert.equal(r.failed, 0);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.method === 'setMyCommands'));
  assert.deepEqual(calls[0].params.scope, { type: 'all_group_chats' });
  assert.deepEqual(calls[1].params.scope, { type: 'chat', chat_id: -1005688913268 });
  assert.deepEqual(calls[0].params.commands, BOT_MENU);
  assert.deepEqual(calls[1].params.commands, BOT_MENU);
  // Никаких setChatMenuButton с отрицательным chat_id: Bot API их не принимает.
  assert.ok(calls.every(c => c.method !== 'setChatMenuButton'));
});

await test('меню группы: без chat_id вызова нет, ошибка Telegram не роняет сервер', async () => {
  const calls = [];
  const client = { call: async (method, params) => { calls.push({ method, params }); throw new Error('Bad Request: chat not found'); } };
  const logs = [];
  const noChat = await installGroupMenu(client, { chatId: 0 });
  assert.equal(noChat.ok, false);
  assert.equal(calls.length, 0);
  const bad = await installGroupMenu(client, { chatId: -1005688913268, log: m => logs.push(m) });
  assert.equal(bad.ok, false);
  assert.equal(calls.length, 2);
  assert.equal(bad.failed, 2);
  assert.ok(logs.some(m => /команды не установлены/.test(m)));
});

await test('меню группы: если один scope не принят, второй всё равно ставится', async () => {
  const calls = [];
  const logs = [];
  const client = { call: async (method, params) => {
    calls.push(params.scope);
    if (params.scope.type === 'all_group_chats') throw new Error('Bad Request: scope rejected');
    return true;
  } };
  const r = await installGroupMenu(client, { chatId: -1005688913268, log: m => logs.push(m) });
  assert.equal(r.ok, false);
  assert.equal(r.installed, 1);
  assert.equal(r.failed, 1);
  assert.equal(calls.length, 2);
  assert.ok(logs.some(m => /команды не установлены/.test(m)));
});

if (failed) {
  console.log(`\nПРОВАЛЕНО: ${failed} из ${passed + failed}`);
  process.exit(1);
}
console.log(`\nOK: ${passed} проверок подписи мини-приложения «Компьютер»`);
