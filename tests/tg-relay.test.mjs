// Telegram-релей для DSH: проверяем на локальной заглушке Bot API.
// Настоящие Telegram, Bothost, Happ и DeepSeek в тестах не используются.
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import {
  createTelegramRelay, telegramRelayStatus, RELAY_PATH, RELAY_PLACEHOLDER_TOKEN,
} from '../lib/tg-relay.mjs';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ok   ' + name);
  } catch (e) {
    failed++;
    console.log('  FAIL ' + name + '\n       ' + (e && e.stack ? e.stack.split('\n').slice(0, 5).join('\n       ') : e));
  }
}

const SECRET = crypto.randomBytes(48).toString('base64url');
const TOKEN = '123456789:AAFakeTokenForOfflineRelayTestsOnly_0123456789';
// Отдельный «облачный» токен: в объединённом режиме релей обязан брать его из
// getBotToken(), а не старую переменную отдельного DSH-бота.
const CLOUD_TOKEN = '987654321:AAFakeCloudBotTokenForOfflineRelayTests_0123456789';
const ENV = { DSH_TG_RELAY_SECRET: SECRET, DSH_TG_RELAY_BOT_TOKEN: TOKEN };
const IMAGE = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x0d, 0x0a, ...crypto.randomBytes(1800)]);
const logs = [];
const calls = [];

function listen(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve(server.address().port));
  });
}

function collect(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const upstream = http.createServer(async (req, res) => {
  const body = await collect(req);
  calls.push({ method: req.method, path: req.url, headers: { ...req.headers }, body });
  const json = (status, data, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(data));
  };
  if (req.url === `/bot${TOKEN}/getMe` && req.method === 'POST') {
    return json(200, { ok: true, result: { id: 777777777, is_bot: true, first_name: 'Relay Test', username: 'relay_test_bot' } });
  }
  if (req.url === `/bot${CLOUD_TOKEN}/getMe` && req.method === 'POST') {
    return json(200, { ok: true, result: { id: 987654321, is_bot: true, first_name: 'Закупки Костромы', username: 'kostroma_zakupki_bot' } });
  }
  if (req.url === `/bot${TOKEN}/getUpdates` && req.method === 'POST') {
    return json(409, { ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' });
  }
  if (req.url === `/bot${TOKEN}/sendPhoto` && req.method === 'POST') {
    return json(200, { ok: true, result: { uploadedBytes: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex'), contentType: req.headers['content-type'] || '' } });
  }
  if (req.url === `/file/bot${TOKEN}/photos/file_1.jpg` && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': IMAGE.length });
    return res.end(IMAGE);
  }
  return json(404, { ok: false, error_code: 404, description: 'Not Found' });
});

const upstreamPort = await listen(upstream);
const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;
const relay = createTelegramRelay({ env: ENV, apiOrigin: upstreamOrigin, maxBodyBytes: 4096, timeoutMs: 2500, log: s => logs.push(s) });
let handledTrue = 0;
const relayServer = http.createServer(async (req, res) => {
  try {
    const handled = await relay.handle(req, res, new URL(req.url, 'http://127.0.0.1'));
    if (handled) handledTrue++;
    if (!handled) { res.writeHead(418); res.end('not relay'); }
  } catch (e) {
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
    if (!res.writableEnded) res.end('test handler failure');
  }
});
const relayPort = await listen(relayServer);

function request(path, { port = relayPort, method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
    const req = http.request({
      host: '127.0.0.1', port, path, method, headers: {
        ...(payload ? { 'Content-Length': payload.length } : {}),
        ...headers,
      },
    }, res => {
      collect(res).then(buffer => resolve({ status: res.statusCode, headers: res.headers, body: buffer }));
    });
    req.on('error', reject);
    req.end(payload || undefined);
  });
}

const publicPath = `${RELAY_PATH}/${SECRET}`;

try {
  await test('статус показывает только факт настройки, невалидные/пустые значения включают релей', () => {
    assert.deepEqual(telegramRelayStatus({}), { configured: false });
    assert.equal(telegramRelayStatus({ DSH_TG_RELAY_SECRET: 'short', DSH_TG_RELAY_BOT_TOKEN: TOKEN }).configured, false);
    assert.equal(telegramRelayStatus({ DSH_TG_RELAY_SECRET: SECRET, DSH_TG_RELAY_BOT_TOKEN: 'not-a-token' }).configured, false);
    assert.deepEqual(telegramRelayStatus(ENV), { configured: true });
    assert.equal(JSON.stringify(telegramRelayStatus(ENV)).includes(SECRET), false);
    assert.equal(JSON.stringify(telegramRelayStatus(ENV)).includes(TOKEN), false);
  });

  await test('getMe через HTTPS-релей: плейсхолдер relay заменён настоящим токеном только у Telegram', async () => {
    calls.length = 0;
    const r = await request(`${publicPath}/bot${RELAY_PLACEHOLDER_TOKEN}/getMe`, {
      method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body.toString()).result.username, 'relay_test_bot');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].path, `/bot${TOKEN}/getMe`);
    assert.equal(calls[0].body.toString(), '{}');
    assert.equal(r.body.toString().includes(TOKEN), false);
  });

  await test('multipart и бинарное тело доходят до Telegram без изменений', async () => {
    calls.length = 0;
    const contentType = 'multipart/form-data; boundary=----relay_test_boundary';
    const r = await request(`${publicPath}/bot${RELAY_PLACEHOLDER_TOKEN}/sendPhoto`, {
      method: 'POST', body: IMAGE, headers: { 'Content-Type': contentType },
    });
    assert.equal(r.status, 200);
    const out = JSON.parse(r.body.toString()).result;
    assert.equal(out.uploadedBytes, IMAGE.length);
    assert.equal(out.sha256, crypto.createHash('sha256').update(IMAGE).digest('hex'));
    assert.equal(out.contentType, contentType);
    assert.equal(calls[0].headers['content-type'], contentType);
    assert.equal(calls[0].path, `/bot${TOKEN}/sendPhoto`);
  });

  await test('скачивание файла: /file/botrelay/... → /file/bot<настоящий>/..., байты и Content-Type целы', async () => {
    calls.length = 0;
    const r = await request(`${publicPath}/file/bot${RELAY_PLACEHOLDER_TOKEN}/photos/file_1.jpg`);
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'image/jpeg');
    assert.equal(Buffer.compare(r.body, IMAGE), 0);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].path, `/file/bot${TOKEN}/photos/file_1.jpg`);
  });

  await test('getUpdates обслуживается виртуальной очередью: Telegram не опрашивается вторым клиентом', async () => {
    calls.length = 0;
    const r = await request(publicPath + '/bot' + RELAY_PLACEHOLDER_TOKEN + '/getUpdates', {
      method: 'POST', body: '{"timeout":0,"offset":0}', headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.body.toString()), { ok: true, result: [] });
    assert.equal(calls.length, 0);
    const bad = await request(publicPath + '/bot' + RELAY_PLACEHOLDER_TOKEN + '/getUpdates', {
      method: 'POST', body: 'not-json', headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(bad.status, 400);
    assert.equal(JSON.parse(bad.body.toString()).ok, false);
    assert.equal(calls.length, 0);
  });

  await test('объединённый режим: релей использует токен облачного бота из getBotToken, а не отдельного DSH-бота', async () => {
    calls.length = 0;
    const cloudLogs = [];
    const cloudRelay = createTelegramRelay({ env: ENV, apiOrigin: upstreamOrigin, getBotToken: () => CLOUD_TOKEN, log: s => cloudLogs.push(s) });
    const cloudServer = http.createServer(async (req, res) => {
      if (!(await cloudRelay.handle(req, res, new URL(req.url, 'http://127.0.0.1')))) { res.writeHead(418); res.end(); }
    });
    const cloudPort = await listen(cloudServer);
    try {
      assert.equal(cloudRelay.status().configured, true);
      const r = await request(publicPath + '/bot' + RELAY_PLACEHOLDER_TOKEN + '/getMe', {
        port: cloudPort, method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' },
      });
      assert.equal(r.status, 200);
      assert.equal(JSON.parse(r.body.toString()).result.username, 'kostroma_zakupki_bot');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].path, '/bot' + CLOUD_TOKEN + '/getMe');
      assert.equal(calls.some(c => c.path.includes(TOKEN)), false);
      assert.equal((r.body.toString() + cloudLogs.join('\n')).includes(CLOUD_TOKEN), false);
      assert.equal(cloudRelay.status().configured, true);
      fs_check: {
        const off = createTelegramRelay({ env: { DSH_TG_RELAY_SECRET: SECRET }, apiOrigin: upstreamOrigin, getBotToken: () => '' });
        assert.equal(off.status().configured, false);
      }
    } finally {
      await new Promise(resolve => cloudServer.close(resolve));
    }
  });

  await test('служебные методы шлюза setMyCommands/deleteWebhook не перезаписывают профиль облачного бота', async () => {
    calls.length = 0;
    for (const method of ['setMyCommands', 'deleteWebhook', 'setChatMenuButton', 'setMyShortDescription']) {
      const r = await request(publicPath + '/bot' + RELAY_PLACEHOLDER_TOKEN + '/' + method, {
        method: 'POST', body: method === 'setMyCommands' ? '{"commands":[{"command":"new","description":"New"}]}' : '{}', headers: { 'Content-Type': 'application/json' },
      });
      assert.equal(r.status, 200, method);
      assert.deepEqual(JSON.parse(r.body.toString()), { ok: true, result: true }, method);
    }
    assert.equal(calls.length, 0);
  });

  await test('без секрета, с неверным секретом или с токеном вместо relay — одинаковый 404, Telegram не вызывается', async () => {
    calls.length = 0;
    const paths = [
      `${RELAY_PATH}/bot${RELAY_PLACEHOLDER_TOKEN}/getMe`,
      `${RELAY_PATH}/${'A'.repeat(SECRET.length)}/bot${RELAY_PLACEHOLDER_TOKEN}/getMe`,
      `${RELAY_PATH}/${SECRET}/bot${encodeURIComponent(TOKEN)}/getMe`,
      `${RELAY_PATH}/${SECRET}/bot${RELAY_PLACEHOLDER_TOKEN}/getMe/extra`,
      `${RELAY_PATH}/${SECRET}/file/bot${RELAY_PLACEHOLDER_TOKEN}/../secret`,
      `${RELAY_PATH}/${SECRET}/botrelay/../secret`,
      `${RELAY_PATH}/${SECRET}/proxy?url=https://example.test`,
    ];
    for (const path of paths) {
      const r = await request(path);
      assert.equal(r.status, 404, path);
      assert.equal(r.body.toString().includes(SECRET), false);
    }
    assert.equal(calls.length, 0);
  });

  await test('неподдерживаемый метод и слишком большое тело отклоняются до обращения к Telegram', async () => {
    calls.length = 0;
    const del = await request(`${publicPath}/bot${RELAY_PLACEHOLDER_TOKEN}/getMe`, { method: 'DELETE' });
    assert.equal(del.status, 405);
    const filePost = await request(`${publicPath}/file/bot${RELAY_PLACEHOLDER_TOKEN}/photos/file_1.jpg`, {
      method: 'POST', body: 'x', headers: { 'Content-Type': 'application/octet-stream' },
    });
    assert.equal(filePost.status, 405);
    const huge = await request(`${publicPath}/bot${RELAY_PLACEHOLDER_TOKEN}/sendPhoto`, {
      method: 'POST', body: Buffer.alloc(5000, 1), headers: { 'Content-Type': 'application/octet-stream' },
    });
    assert.equal(huge.status, 413);
    assert.equal(calls.length, 0);
  });

  await test('выключенный релей не обслуживает маршрут и не ходит в сеть', async () => {
    calls.length = 0;
    const off = createTelegramRelay({ env: {}, apiOrigin: upstreamOrigin, log: s => logs.push(s) });
    let handledOff = 0;
    const offServer = http.createServer(async (req, res) => {
      if (await off.handle(req, res, new URL(req.url, 'http://127.0.0.1'))) handledOff++;
    });
    const offPort = await listen(offServer);
    try {
      const r = await request(`${publicPath}/bot${RELAY_PLACEHOLDER_TOKEN}/getMe`, { port: offPort });
      assert.equal(r.status, 404);
      assert.equal(handledOff, 1);
      assert.equal(off.status().configured, false);
      assert.equal(calls.length, 0);
    } finally {
      await new Promise(resolve => offServer.close(resolve));
    }
  });

  await test('недоступный Telegram → 502 без утечки токена/секрета в ответе и логах', async () => {
    const dead = http.createServer();
    const deadPort = await listen(dead);
    await new Promise(resolve => dead.close(resolve));
    const localLogs = [];
    const broken = createTelegramRelay({ env: ENV, apiOrigin: `http://127.0.0.1:${deadPort}`, timeoutMs: 500, log: s => localLogs.push(s) });
    const s = http.createServer(async (req, res) => { await broken.handle(req, res, new URL(req.url, 'http://127.0.0.1')); });
    const p = await listen(s);
    try {
      const r = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: p, path: `${publicPath}/botrelay/getMe`, method: 'POST', headers: { 'Content-Type': 'application/json' } }, res => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
        });
        req.on('error', reject);
        req.end('{}');
      });
      assert.equal(r.status, 502);
      const all = r.body + '\n' + localLogs.join('\n');
      assert.equal(all.includes(TOKEN), false);
      assert.equal(all.includes(SECRET), false);
      assert.match(localLogs.join('\n'), /Telegram-релей: запрос к Telegram не удался/);
    } finally {
      await new Promise(resolve => s.close(resolve));
    }
  });
await test('power/poll: локальный агент получает одноразовую команду выключения, чужой секрет — 404', async () => {
  let command = { id: 'cmd-1', action: 'shutdown', at: 123 };
  let activity = 0;
  const relayPower = createTelegramRelay({ env: ENV, apiOrigin: upstreamOrigin, timeoutMs: 2500, power: { takePower: () => { const c = command; command = null; return c; } }, onGatewayActivity: () => { activity++; } });
  const srv = http.createServer(async (req, res) => {
    try { const handled = await relayPower.handle(req, res, new URL(req.url, 'http://127.0.0.1')); if (!handled) { res.writeHead(418); res.end('not relay'); } }
    catch { if (!res.headersSent) res.writeHead(500); if (!res.writableEnded) res.end(); }
  });
  const port = await listen(srv);
  try {
    const bad = await request(`${RELAY_PATH}/wrong-secret/power/poll`, { port });
    assert.equal(bad.status, 404);
    const ok = await request(`${RELAY_PATH}/${SECRET}/power/poll`, { port });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.body.toString('utf8')), { ok: true, command: { id: 'cmd-1', action: 'shutdown', at: 123 } });
    const again = await request(`${RELAY_PATH}/${SECRET}/power/poll`, { port });
    assert.deepEqual(JSON.parse(again.body.toString('utf8')), { ok: true, command: null }, 'команда одноразовая');
    assert.equal(activity, 0, 'опрос локальным агентом — не активность DSH');
    const api = await request(`${RELAY_PATH}/${SECRET}/bot${RELAY_PLACEHOLDER_TOKEN}/getMe`, { port, method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
    assert.equal(api.status, 200);
    assert.equal(activity, 1, 'обращение шлюза к Bot API — активность DSH');
  } finally { await new Promise(resolve => srv.close(resolve)); }
  // Без очереди команд релей отвечает 503, а не падает.
  const noPower = createTelegramRelay({ env: ENV, apiOrigin: upstreamOrigin });
  const srv2 = http.createServer(async (req, res) => { const h = await noPower.handle(req, res, new URL(req.url, 'http://127.0.0.1')); if (!h) { res.writeHead(418); res.end(); } });
  const port2 = await listen(srv2);
  try { const r = await request(`${RELAY_PATH}/${SECRET}/power/poll`, { port: port2 }); assert.equal(r.status, 503); } finally { await new Promise(resolve => srv2.close(resolve)); }
});

await test('/shutdown и /wake в личке владельца — облачные команды; прочие личные — нет', () => {
  const OWNER = 5777205844;
  const relayOwner = createTelegramRelay({ env: ENV, apiOrigin: upstreamOrigin, getBotChatId: () => -5516571693, getAllowedUserIds: () => [OWNER], getBotUsername: () => 'kostroma_zakupki_bot' });
  const msg = text => ({ from: { id: OWNER, is_bot: false }, chat: { id: OWNER, type: 'private' }, text });
  assert.equal(relayOwner.isOwnerPrivateWake(msg('/wake')), true);
  assert.equal(relayOwner.isOwnerPrivateWake(msg('/shutdown')), true);
  assert.equal(relayOwner.isOwnerPrivateWake(msg('выключи компьютер')), true);
  // Карточка «Компьютер» с кнопками — тоже облачная команда, в том числе в личке.
  assert.equal(relayOwner.isOwnerPrivateWake(msg('/pc')), true);
  assert.equal(relayOwner.isOwnerPrivateWake(msg('/pc@kostroma_zakupki_bot')), true);
  assert.equal(relayOwner.isOwnerPrivateWake(msg('компьютер')), true);
  assert.equal(relayOwner.isOwnerPrivateWake(msg('мой компьютер')), true);
  assert.equal(relayOwner.isOwnerPrivateWake(msg('состояние компьютера')), true);
  assert.equal(relayOwner.isOwnerPrivateWake(msg('статус компьютера')), true);
  assert.equal(relayOwner.isOwnerPrivateWake(msg('/list')), false);
  assert.equal(relayOwner.isOwnerPrivateWake(msg('/help')), false);
  assert.equal(relayOwner.isOwnerPrivateWake(msg('просто текст про компьютер')), false, 'обычная переписка остаётся DSH');
  const stranger = { from: { id: 999, is_bot: false }, chat: { id: 999, type: 'private' }, text: '/shutdown' };
  assert.equal(relayOwner.isOwnerPrivateWake(stranger), false, 'посторонний выключить ПК не может');
  const strangerPc = { from: { id: 999, is_bot: false }, chat: { id: 999, type: 'private' }, text: '/pc' };
  assert.equal(relayOwner.isOwnerPrivateWake(strangerPc), false, 'посторонний карточку ПК в личке не получит');
});

} finally {
  await new Promise(resolve => relayServer.close(resolve));
  await new Promise(resolve => upstream.close(resolve));
}

if (failed) {
  console.log('\nПРОВАЛЕНО: ' + failed + ' из ' + (passed + failed));
  process.exit(1);
}
console.log('\nOK: ' + passed + ' проверок Telegram-релея');
