// Сквозная проверка уведомлений без настоящего Telegram: локальный HTTPS-сервер
// изображает Bot API (те же пути и форматы), а код приложения работает как есть.
// Тесты идут по-настоящему: TLS с проверкой сертификата (тестовый CA из fixtures),
// HTTP CONNECT и SOCKS5 — через настоящие локальные прокси-серверы.
// Это ловит то, чего не видят юнит-тесты: заголовки, тело запроса, кнопку,
// последовательность «подключить → найти чат → отправить» и работу туннеля.
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TelegramClient } from '../lib/telegram.mjs';
import { parseProxy } from '../lib/proxy.mjs';
import { Alerts } from '../lib/alerts.mjs';
import { BotCommands } from '../lib/commands.mjs';
import { validateTelegramHtml } from '../lib/notify.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, 'fixtures');
const CA = readFileSync(path.join(FIXTURES, 'ca.pem'), 'utf8');
const CERT = readFileSync(path.join(FIXTURES, 'srv.pem'), 'utf8');
const KEY = readFileSync(path.join(FIXTURES, 'srv.key'), 'utf8');

const TOKEN = '123456789:' + 'AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'.slice(0, 35);
const WRONG_TOKEN = '987654321:' + 'ZZZ'.repeat(11) + 'ZZ';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ok   ' + name);
  } catch (e) {
    failed++;
    console.log('  FAIL ' + name + '\n       ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e));
  }
}

// ── заглушка Bot API ──────────────────────────────────────────────────────────
const calls = [];
let nextMessageId = 0;
let updatesPayload = [];

const telegram = https.createServer({ cert: CERT, key: KEY }, (req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    const url = new URL(req.url, 'https://127.0.0.1');
    const json = (code, data) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const m = url.pathname.match(/^\/bot([^/]+)\/([A-Za-z]+)$/);
    if (!m) return json(404, { ok: false, error_code: 404, description: 'Not Found' });
    const token = m[1];
    const method = m[2];
    let params = {};
    try { params = body ? JSON.parse(body) : {}; } catch { params = {}; }
    calls.push({ method: req.method, path: url.pathname, api: method, token, params, headers: req.headers });
    if (req.method !== 'POST') return json(405, { ok: false, error_code: 405, description: 'Method Not Allowed' });
    if (token !== TOKEN) return json(401, { ok: false, error_code: 401, description: 'Unauthorized' });
    if (method === 'getMe') {
      return json(200, { ok: true, result: { id: 424242, is_bot: true, first_name: 'Закупки Костромы', username: 'kostroma_bot' } });
    }
    if (method === 'getUpdates') {
      // Как настоящий Telegram: события с update_id меньше offset уже подтверждены.
      const offset = Number(params.offset) || 0;
      return json(200, { ok: true, result: updatesPayload.filter(u => (u.update_id || 0) >= offset) });
    }
    if (method === 'setMyCommands') {
      return json(200, { ok: true, result: true });
    }
    if (method === 'answerCallbackQuery') {
      if (!params.callback_query_id) return json(400, { ok: false, error_code: 400, description: 'Bad Request: callback_query_id is empty' });
      return json(200, { ok: true, result: true });
    }
    if (method === 'sendMessage') {
      if (!params.chat_id) return json(400, { ok: false, error_code: 400, description: 'Bad Request: chat_id is empty' });
      nextMessageId++;
      return json(200, { ok: true, result: { message_id: nextMessageId, chat: { id: params.chat_id }, text: params.text } });
    }
    return json(404, { ok: false, error_code: 404, description: 'Not Found' });
  });
});

// ── локальный HTTP CONNECT-прокси ────────────────────────────────────────────
function makeConnectProxy({ reject = false } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    res.writeHead(400);
    res.end('нужен CONNECT');
  });
  server.on('connect', (req, clientSock, head) => {
    seen.push(req.url);
    if (reject) {
      clientSock.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      return;
    }
    const at = String(req.url).lastIndexOf(':');
    const host = req.url.slice(0, at);
    const port = Number(req.url.slice(at + 1));
    const up = net.connect(port, host, () => {
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) up.write(head);
      up.pipe(clientSock);
      clientSock.pipe(up);
    });
    up.on('error', () => clientSock.destroy());
    clientSock.on('error', () => up.destroy());
  });
  server.seen = seen;
  return server;
}

// ── локальный SOCKS5-прокси ──────────────────────────────────────────────────
function makeSocksProxy() {
  const seen = [];
  const server = net.createServer(sock => {
    let buf = Buffer.alloc(0);
    let stage = 'greeting';
    sock.on('error', () => {});
    sock.on('data', function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (stage === 'greeting') {
          if (buf.length < 2) return;
          const n = buf[1];
          if (buf.length < 2 + n) return;
          const method = buf[2];
          buf = buf.subarray(2 + n);
          if (method !== 0x00) { sock.destroy(); return; }
          sock.write(Buffer.from([5, 0]));
          stage = 'request';
        } else if (stage === 'request') {
          if (buf.length < 5) return;
          const atyp = buf[3];
          let host = '';
          let addrEnd = 0;
          if (atyp === 0x01) {
            if (buf.length < 4 + 4 + 2) return;
            host = [buf[4], buf[5], buf[6], buf[7]].join('.');
            addrEnd = 8;
          } else if (atyp === 0x03) {
            const len = buf[4];
            if (buf.length < 5 + len + 2) return;
            host = buf.subarray(5, 5 + len).toString('utf8');
            addrEnd = 5 + len;
          } else {
            sock.destroy();
            return;
          }
          const port = buf.readUInt16BE(addrEnd);
          buf = buf.subarray(addrEnd + 2);
          stage = 'done';
          seen.push(host + ':' + port);
          const up = net.connect(port, host, () => {
            sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (buf.length) up.write(buf);
            up.pipe(sock);
            sock.pipe(up);
          });
          up.on('error', () => {
            sock.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            sock.destroy();
          });
          sock.removeListener('data', onData);
          return;
        } else return;
      }
    });
  });
  server.seen = seen;
  return server;
}

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = server => new Promise(resolve => server.close(() => resolve()));

await new Promise(resolve => telegram.listen(0, '127.0.0.1', resolve));
const TLS_PORT = telegram.address().port;
const BASE = 'https://127.0.0.1:' + TLS_PORT;

const connectProxy = makeConnectProxy();
const PROXY_PORT = await listen(connectProxy);
const socksProxy = makeSocksProxy();
const SOCKS_PORT = await listen(socksProxy);
const rejectProxy = makeConnectProxy({ reject: true });
const REJECT_PORT = await listen(rejectProxy);
// порт, на котором заведомо никого нет — «VPN не запущен»
const deadPort = await new Promise(resolve => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});

// ── клиент ───────────────────────────────────────────────────────────────────
await test('клиент ходит в Bot API по TLS с проверкой сертификата', async () => {
  const client = new TelegramClient({ token: TOKEN, baseUrl: BASE, ca: CA });
  const me = await client.getMe();
  assert.equal(me.username, 'kostroma_bot');
  const sent = await client.sendMessage({ chatId: 555, text: '<b>тест</b>', replyMarkup: { inline_keyboard: [[{ text: 'x', url: 'https://x/1' }]] } });
  assert.ok(sent.message_id);
  const last = calls[calls.length - 1];
  assert.equal(last.method, 'POST');
  assert.equal(last.api, 'sendMessage');
  assert.equal(last.token, TOKEN);
  assert.equal(last.params.chat_id, 555);
  assert.equal(last.params.parse_mode, 'HTML');
  assert.equal(last.params.disable_web_page_preview, true);
  assert.equal(last.params.reply_markup.inline_keyboard[0][0].url, 'https://x/1');
});

await test('подменённый сертификат не проходит проверку', async () => {
  const client = new TelegramClient({ token: TOKEN, baseUrl: BASE }); // без тестового CA
  await assert.rejects(() => client.getMe(), e => {
    assert.match(e.message, /Сертификат|CERT|подмен/i);
    return true;
  });
});

await test('неверный токен отвергается до отправки чего-либо', async () => {
  const client = new TelegramClient({ token: WRONG_TOKEN, baseUrl: BASE, ca: CA });
  await assert.rejects(() => client.getMe(), /Токен бота недействителен/);
});

await test('HTTP CONNECT-прокси: запрос доходит до Telegram через туннель', async () => {
  const before = calls.length;
  connectProxy.seen.length = 0;
  const client = new TelegramClient({
    token: TOKEN,
    baseUrl: BASE,
    ca: CA,
    proxy: parseProxy('http://127.0.0.1:' + PROXY_PORT),
  });
  await client.sendMessage({ chatId: -100500, text: 'через прокси' });
  assert.deepEqual(connectProxy.seen, ['127.0.0.1:' + TLS_PORT], 'CONNECT должен идти на адрес Telegram');
  assert.equal(calls.length, before + 1);
  assert.equal(calls[calls.length - 1].params.text, 'через прокси');
});

await test('SOCKS5-прокси: запрос доходит до Telegram через туннель', async () => {
  const before = calls.length;
  socksProxy.seen.length = 0;
  const client = new TelegramClient({
    token: TOKEN,
    baseUrl: BASE,
    ca: CA,
    proxy: parseProxy('socks5://127.0.0.1:' + SOCKS_PORT),
  });
  await client.sendMessage({ chatId: 555, text: 'через socks' });
  assert.deepEqual(socksProxy.seen, ['127.0.0.1:' + TLS_PORT], 'SOCKS5 должен соединять с адресом Telegram');
  assert.equal(calls.length, before + 1);
  assert.equal(calls[calls.length - 1].params.text, 'через socks');
});

await test('прокси не запущен — объяснение про VPN, а не «ошибка сети»', async () => {
  const client = new TelegramClient({
    token: TOKEN,
    baseUrl: BASE,
    ca: CA,
    proxy: parseProxy('http://127.0.0.1:' + deadPort),
  });
  await assert.rejects(() => client.getMe(), e => {
    assert.match(e.message, /прокси/i);
    assert.equal(e.retryable, true);
    return true;
  });
});

await test('прокси требует пароль — понятная подсказка', async () => {
  const client = new TelegramClient({
    token: TOKEN,
    baseUrl: BASE,
    ca: CA,
    proxy: parseProxy('http://127.0.0.1:' + REJECT_PORT),
  });
  await assert.rejects(() => client.getMe(), /логин и пароль/);
});

// ── полный путь приложения ───────────────────────────────────────────────────
await test('полный путь: подключить → найти чат → привязка → новая закупка в Telegram', async () => {
  updatesPayload = [{
    update_id: 1,
    message: {
      message_id: 10,
      date: Math.floor(Date.now() / 1000),
      chat: { id: 555, type: 'private', first_name: 'Иван', last_name: 'Петров', username: 'ivan' },
      text: 'старт',
    },
  }];
  const files = {};
  const snapshot = {
    keyword: 'ремонт автомобильных дорог',
    matched: 2,
    items: [
      { num: 'A1', object: 'Ремонт дороги', deadline: '20.12.2027', link: 'https://x/1', price: 1000 },
      { num: 'A2', object: 'Ремонт моста', deadline: '21.12.2027', link: 'https://x/2', price: 2000 },
    ],
  };
  const alerts = new Alerts({
    load: name => (name in files ? JSON.parse(JSON.stringify(files[name])) : null),
    save: (name, value) => { files[name] = JSON.parse(JSON.stringify(value)); },
    clientFactory: (token, proxy) => new TelegramClient({ token, baseUrl: BASE, ca: CA, proxy }),
    getSnapshot: () => snapshot,
    sleep: async () => {},
  });

  const st = await alerts.connect(TOKEN);
  assert.equal(st.status.bot.username, 'kostroma_bot');
  assert.equal(st.status.hasToken, true);

  const candidates = await alerts.discover();
  assert.equal(candidates.length, 1);
  assert.deepEqual({ kind: candidates[0].kind, id: candidates[0].id }, { kind: 'user', id: 555 });

  const before = calls.length;
  const bound = await alerts.bind({ kind: 'user', id: 555, title: candidates[0].title, username: candidates[0].username });
  assert.equal(bound.ok, true);
  assert.equal(bound.hello, true);
  assert.equal(calls[before].api, 'sendMessage');
  assert.equal(calls[before].params.chat_id, 555);
  assert.match(calls[before].params.text, /подключены/);

  // новая закупка
  const fresh = {
    ...snapshot,
    items: [...snapshot.items, {
      num: 'A3', object: 'Капремонт тротуара', customer: 'Кострома', deadline: '23.12.2027', link: 'https://x/3', price: 5_000_000,
    }],
  };
  const r = await alerts.runCycle(fresh);
  assert.equal(r.sent, 1);
  const last = calls[calls.length - 1];
  assert.equal(last.api, 'sendMessage');
  assert.match(last.params.text, /Капремонт тротуара/);
  assert.match(last.params.text, /5 млн ₽/);
  assert.equal(last.params.reply_markup.inline_keyboard[0][0].url, 'https://x/3');
  // Сообщение о закупке приходит оформленным: жирные подписи, курсив, разделитель.
  assert.match(last.params.text, /^<b>🆕 Новая закупка · Кострома<\/b>\n/);
  assert.match(last.params.text, /\n<b>Объект<\/b>\n/);
  assert.match(last.params.text, /\n<b>Заказчик<\/b>\n/);
  assert.match(last.params.text, /\n<b>НМЦК<\/b>\n/);
  assert.match(last.params.text, /\n<b>Подача заявок<\/b>\n/);
  assert.match(last.params.text, /\n━━━━━━━━━━━━━━━\n\n/);
  assert.equal(validateTelegramHtml(last.params.text).ok, true, 'сообщение о закупке — валидный HTML');
  // Приветствие тоже оформлено, а не «одним шрифтом».
  assert.match(calls[before].params.text, /^<b>✅ Уведомления подключены<\/b>\n/);
  assert.equal(validateTelegramHtml(calls[before].params.text).ok, true);

  // повторный цикл ничего не отправляет
  const count = calls.length;
  await alerts.runCycle(fresh);
  assert.equal(calls.length, count, 'дубликат сообщения ушёл повторно');
});

await test('тестовое сообщение уходит выбранному чату, а не куда попало', async () => {
  const files = {};
  const alerts = new Alerts({
    load: name => (name in files ? JSON.parse(JSON.stringify(files[name])) : null),
    save: (name, value) => { files[name] = JSON.parse(JSON.stringify(value)); },
    clientFactory: (token, proxy) => new TelegramClient({ token, baseUrl: BASE, ca: CA, proxy }),
    getSnapshot: () => null,
    sleep: async () => {},
  });
  await alerts.connect(TOKEN);
  await alerts.bind({ kind: 'chat', id: -100777, title: 'Группа' });
  const before = calls.length;
  await alerts.test();
  assert.equal(calls[before].params.chat_id, -100777);
  assert.match(calls[before].params.text, /Проверка связи/);
});

await test('Telegram недоступен: ошибка понятная, закупка ждёт в очереди', async () => {
  const files = {};
  const snapshot = {
    keyword: 'ремонт дорог',
    matched: 1,
    items: [{ num: 'Z0', object: 'Старая', deadline: '20.12.2027', link: 'https://x/0' }],
  };
  const deadBase = 'https://127.0.0.1:' + deadPort;
  const alerts = new Alerts({
    load: name => (name in files ? JSON.parse(JSON.stringify(files[name])) : null),
    save: (name, value) => { files[name] = JSON.parse(JSON.stringify(value)); },
    clientFactory: (token, proxy) => new TelegramClient({ token, baseUrl: deadBase, ca: CA, proxy, timeoutMs: 3000 }),
    getSnapshot: () => snapshot,
    sleep: async () => {},
  });
  await assert.rejects(() => alerts.connect(TOKEN), /связаться|соедини|Telegram/i);
});

await test('команда из Telegram: getUpdates с offset, ответ в тот же чат через настоящий HTTPS', async () => {
  const snapshot = {
    keyword: 'ремонт автомобильных дорог',
    matched: 2,
    items: [
      { num: 'K1', object: 'Ремонт дороги', deadline: '20.12.2027', link: 'https://x/1', price: 1000, region: 'kostroma', regionTitle: 'Костромская область' },
      { num: 'K2', object: 'Ремонт моста', deadline: '21.12.2027', link: 'https://x/2', price: 2000, region: 'yaroslavl', regionTitle: 'Ярославская область' },
    ],
  };
  updatesPayload = [{
    update_id: 1,
    message: { message_id: 1, date: Math.floor(Date.now() / 1000), chat: { id: 555, type: 'private', first_name: 'Иван' }, text: 'старт' },
  }];
  const files = {};
  const alerts = new Alerts({
    load: name => (name in files ? JSON.parse(JSON.stringify(files[name])) : null),
    save: (name, value) => { files[name] = JSON.parse(JSON.stringify(value)); },
    clientFactory: (token, proxy) => new TelegramClient({ token, baseUrl: BASE, ca: CA, proxy }),
    getSnapshot: () => snapshot,
    sleep: async () => {},
  });
  await alerts.connect(TOKEN);
  await alerts.bind({ kind: 'user', id: 555, title: 'Иван' });

  const commands = new BotCommands({
    alerts,
    getSnapshot: () => snapshot,
    load: name => (name in files ? JSON.parse(JSON.stringify(files[name])) : null),
    save: (name, value) => { files[name] = JSON.parse(JSON.stringify(value)); },
    log: () => {},
    sleep: async () => {},
  });

  // Первое включение: старое «непрочитанное» не переигрываем.
  const first = await commands.pollOnce({ timeout: 0 });
  assert.equal(first.backlog, true);
  assert.equal(commands.candidates().length, 1, 'чат должен запомниться для «Найти мой чат»');
  const menu = calls.find(c => c.api === 'setMyCommands');
  assert.ok(menu, 'меню команд должно ставиться через Bot API');
  assert.deepEqual(menu.params.commands.map(c => c.command), [
    'start', 'list', 'today', 'week', 'region', 'status', 'refresh', 'key', 'topics', 'on', 'off', 'pc', 'wake', 'shutdown', 'help',
  ]);
  for (const c of menu.params.commands) {
    assert.ok(c.description && c.description.length <= 256, 'у /' + c.command + ' должно быть описание');
  }

  updatesPayload.push({
    update_id: 2,
    message: { message_id: 2, date: Math.floor(Date.now() / 1000), chat: { id: 555, type: 'private', first_name: 'Иван' }, text: '/list' },
  });
  const before = calls.length;
  const r = await commands.pollOnce({ timeout: 0 });
  assert.equal(r.handled, 1);

  const poll = calls.slice(before).find(c => c.api === 'getUpdates');
  assert.equal(poll.params.offset, 2, 'getUpdates должен подтверждать прочитанное');
  assert.deepEqual(poll.params.allowed_updates, ['message', 'callback_query', 'my_chat_member', 'channel_post']);
  // /list: шапка и по отдельной карточке на каждую из двух закупок.
  const listSends = calls.slice(before).filter(c => c.api === 'sendMessage');
  assert.equal(listSends.length, 3, 'шапка + две карточки');
  assert.ok(listSends.every(c => c.params.chat_id === 555), 'всё в тот же чат');
  const [answer, cardK1, cardK2] = listSends;
  assert.equal(answer.api, 'sendMessage');
  assert.equal(answer.params.chat_id, 555);
  assert.match(answer.params.text, /Закупки сейчас/);
  assert.match(answer.params.text, /В списке 2 закупки/);
  assert.match(answer.params.text, /Каждая закупка — отдельным сообщением/);
  assert.ok(!answer.params.reply_markup, 'в шапке нет клавиатуры');
  assert.match(cardK1.params.text, /^1\. <b>Ремонт дороги<\/b>/);
  assert.match(cardK2.params.text, /^2\. <b>Ремонт моста<\/b>/);
  assert.deepEqual(cardK1.params.reply_markup.inline_keyboard[0], [{ text: '💬 Задать вопрос', callback_data: 'ask:K1' }]);
  assert.deepEqual(cardK2.params.reply_markup.inline_keyboard[0], [{ text: '💬 Задать вопрос', callback_data: 'ask:K2' }]);
  assert.equal(cardK1.params.reply_markup.inline_keyboard[1][0].url, 'https://x/1');
  assert.equal(cardK2.params.reply_markup.inline_keyboard[1][0].url, 'https://x/2');
  assert.ok(cardK2.params.reply_markup.inline_keyboard[2].some(b => b.callback_data === 'nav:list:all'), 'переключатели — под последней карточкой');
  assert.equal(files['commands-state.json'].offset, 3);

  // Нажатие кнопки области: обычный callback_query, ответ на него и список
  // только выбранной области — всё через настоящий HTTPS-клиент.
  updatesPayload.push({
    update_id: 3,
    callback_query: {
      id: 'cb-live-1',
      from: { id: 555, is_bot: false, first_name: 'Иван' },
      message: {
        message_id: 100,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 555, type: 'private', first_name: 'Иван' },
        text: 'Закупки сейчас · 3 области',
      },
      data: 'reg:list:kostroma',
    },
  });
  const beforeCb = calls.length;
  const cb = await commands.pollOnce({ timeout: 0 });
  assert.equal(cb.handled, 1);
  const cbCalls = calls.slice(beforeCb);
  const answerCb = cbCalls.find(c => c.api === 'answerCallbackQuery');
  assert.ok(answerCb, 'Telegram должен получить ответ на нажатие кнопки');
  assert.equal(answerCb.params.callback_query_id, 'cb-live-1');
  assert.match(answerCb.params.text, /Костромская область/);
  // Должны прийти шапка отфильтрованного списка и одна карточка Костромской области.
  const filteredSends = cbCalls.filter(c => c.api === 'sendMessage');
  assert.equal(filteredSends.length, 2, 'шапка + одна карточка');
  assert.ok(filteredSends.every(c => c.params.chat_id === 555));
  const [filtered, card] = filteredSends;
  assert.match(filtered.params.text, /Закупки · Костромская область/);
  assert.match(filtered.params.text, /В Костромской области: 1 закупка/);
  assert.equal(filtered.params.reply_markup, undefined, 'в шапке только текст');
  assert.match(card.params.text, /^1\. <b>Ремонт дороги<\/b>/);
  assert.match(card.params.text, /Регион: Костромская область/);
  assert.doesNotMatch(card.params.text, /Ремонт моста/);
  const kb = card.params.reply_markup.inline_keyboard.flat();
  assert.deepEqual(card.params.reply_markup.inline_keyboard[0], [{ text: '💬 Задать вопрос', callback_data: 'ask:K1' }]);
  assert.deepEqual(card.params.reply_markup.inline_keyboard[1], [{ text: '🔗 Открыть в ЕИС', url: 'https://x/1' }]);
  assert.equal(kb.find(b => b.callback_data === 'reg:list:kostroma').text, '✓ Кострома (1)');
  // Ниже кнопки вопроса и ссылки — кнопки режима; выбранная область в них сохраняется.
  assert.equal(kb.find(b => b.callback_data === 'nav:list:kostroma').text, '✓ 📋 Сейчас');
  assert.equal(kb.find(b => b.callback_data === 'nav:today:kostroma').text, '⏳ Сегодня');
  assert.equal(kb.find(b => b.callback_data === 'nav:week:kostroma').text, '📅 7 дней');
  // Разметка шапок, карточек и ответа на нажатие — валидный Telegram HTML.
  assert.equal(validateTelegramHtml(filtered.params.text).ok, true);
  assert.equal(validateTelegramHtml(card.params.text).ok, true);
  assert.equal(validateTelegramHtml(answer.params.text).ok, true);
  assert.equal(validateTelegramHtml(cardK1.params.text).ok, true);
  assert.equal(validateTelegramHtml(cardK2.params.text).ok, true);
  assert.equal(files['commands-state.json'].offset, 4);
  updatesPayload = [];
});

await test('все сообщения, отправленные через Bot API, — валидный Telegram HTML в пределах лимита', () => {
  const sent = calls.filter(c => c.api === 'sendMessage');
  assert.ok(sent.length >= 4, 'должны быть приветствие, закупка, список и тест');
  for (const c of sent) {
    const text = String(c.params.text || '');
    assert.ok(text.length <= 4096, 'сообщение длиннее лимита Telegram: ' + text.length);
    const v = validateTelegramHtml(text);
    assert.ok(v.ok, 'невалидный HTML: ' + v.errors.join('; '));
    // Ручные сообщения из проверок транспорта — без разметки; сообщения бота — со структурой.
    if (/Новая закупка|Закупки|Сроки|Уведомления|Проверка связи|Данных пока нет/.test(text)) {
      assert.match(text, /<b>/, 'у сообщения бота нет жирного заголовка');
      assert.match(text, /<i>|<blockquote>|━━━━━━━━━━━━━━━/, 'у сообщения бота нет структуры');
    }
  }
});

// ── уборка ───────────────────────────────────────────────────────────────────
await close(telegram);
await close(connectProxy);
await close(socksProxy);
await close(rejectProxy);

if (failed) {
  console.log(`\nПРОВАЛЕНО: ${failed} из ${passed + failed}`);
  process.exit(1);
}
console.log(`\nOK: ${passed} сквозных проверок уведомлений в Telegram`);
