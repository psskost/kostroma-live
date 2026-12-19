// Пробуждение ПК через Keenetic: проверяем на локальном HTTP-сервере, который
// изображает роутер (challenge, авторизация RCI, команда WoL). Настоящая сеть и
// учётные данные роутера для тестов не нужны.
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { createWakeService, wakeConfig, normalizeMac, validateWakeResponse, describeAuthReply } from '../lib/wake.mjs';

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

const LOGIN = 'wolbot';
const PASSWORD = 'test-only-long-random-password';
const MAC = '40:16:7e:00:d7:20';
const REALM = 'Zyxel Keenetic Air';

await test('MAC приводится к каноническому виду, мусор и broadcast отклоняются', () => {
  assert.equal(normalizeMac('40-16-7E-00-D7-20'), MAC);
  assert.equal(normalizeMac('40167e00d720'), MAC);
  assert.equal(normalizeMac('40:16:7e:00:d7:20'), MAC);
  assert.equal(normalizeMac('ff:ff:ff:ff:ff:ff'), '');
  assert.equal(normalizeMac('40:16:7e:00:d7'), '');
  assert.equal(normalizeMac('не адрес'), '');
});

await test('без полного набора переменных /wake выключена и не ходит в сеть', async () => {
  let calls = 0;
  const service = createWakeService({ env: { WAKE_ROUTER_URL: 'http://127.0.0.1:1' }, transport: async () => { calls++; throw new Error('не должен вызываться'); } });
  assert.equal(service.status().configured, false);
  assert.match(service.status().reason, /WAKE_ROUTER_LOGIN/);
  assert.match(service.status().reason, /WAKE_ROUTER_PASSWORD/);
  assert.match(service.status().reason, /WAKE_MAC/);
  assert.deepEqual(await service.wake(), { ok: false, code: 'not_configured' });
  assert.equal(calls, 0);
  assert.equal(JSON.stringify(service.status()).includes('секрет'), false);
});

await test('wakeConfig не принимает чужой протокол и логин в URL', () => {
  const env = { WAKE_ROUTER_URL: 'ftp://192.168.1.1', WAKE_ROUTER_LOGIN: LOGIN, WAKE_ROUTER_PASSWORD: PASSWORD, WAKE_MAC: MAC };
  assert.equal(wakeConfig(env).configured, false);
  env.WAKE_ROUTER_URL = 'https://user:pass@example.test';
  assert.equal(wakeConfig(env).configured, false);
});

// ── локальный «роутер» ────────────────────────────────────────────────────────
const router = { requests: [], challenges: new Set(), reply: null, reject: false, failChallenges: 0 };
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    router.requests.push({ method: req.method, path: req.url, body, cookie: req.headers.cookie || '', headers: req.headers });
    const send = (status, data, headers = {}) => {
      const text = typeof data === 'string' ? data : JSON.stringify(data);
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(text);
    };
    if (req.url === '/auth' && req.method === 'GET') {
      if (router.failChallenges > 0) {
        router.failChallenges--;
        return send(502, { error: 'temporary tunnel failure' });
      }
      const challenge = crypto.randomBytes(16).toString('hex');
      router.challenges.add(challenge);
      return send(401, { error: 'auth required' }, {
        'X-NDM-Challenge': challenge, 'X-NDM-Realm': REALM,
        'Set-Cookie': 'ndm-session=first; Path=/; HttpOnly',
      });
    }
    if (req.url === '/auth' && req.method === 'POST') {
      if (router.reject) return send(401, { error: 'denied' });
      let data = null;
      try { data = JSON.parse(body); } catch {}
      // Проверяем ровно тот алгоритм Keenetic, который использует сервис.
      const md5 = crypto.createHash('md5').update(LOGIN + ':' + REALM + ':' + PASSWORD).digest('hex');
      const expected = [...router.challenges].map(ch => crypto.createHash('sha256').update(ch + md5).digest('hex'));
      if (!data || data.login !== LOGIN || !expected.includes(data.password) || !req.headers.cookie.includes('ndm-session=first')) return send(401, { error: 'denied' });
      return send(200, { ok: true }, { 'Set-Cookie': 'ndm-session=second; Path=/; HttpOnly' });
    }
    if (req.url === '/rci/ip/hotspot/wake' && req.method === 'POST') {
      if (!req.headers.cookie.includes('ndm-session=second')) return send(401, { error: 'no session' });
      let data = null;
      try { data = JSON.parse(body); } catch {}
      if (router.reply) return send(200, router.reply);
      if (!data || data.mac !== MAC) return send(200, { status: [{ status: 'error', message: 'Host not found' }] });
      return send(200, { status: [{ status: 'message', code: '19008440', ident: 'Hotspot::Manager', warning: 'no', message: 'WoL sent to host: ' + MAC + '.' }] });
    }
    return send(404, { error: 'not found' });
  });
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const port = server.address().port;
const env = { WAKE_ROUTER_URL: 'http://127.0.0.1:' + port + '/', WAKE_ROUTER_LOGIN: LOGIN, WAKE_ROUTER_PASSWORD: PASSWORD, WAKE_MAC: '40-16-7E-00-D7-20' };

try {
  await test('успешный /wake: challenge → RCI-авторизация → WoL только на MAC ПК', async () => {
    router.requests.length = 0;
    const logs = [];
    const service = createWakeService({ env, log: s => logs.push(s), timeoutMs: 3000 });
    assert.equal(service.status().configured, true);
    const result = await service.wake();
    assert.equal(result.ok, true);
    assert.equal(result.mac, MAC);
    assert.match(result.detail, /^WoL sent to host: 40:16:7e:00:d7:20\.$/);
    assert.deepEqual(router.requests.map(r => r.method + ' ' + r.path), ['GET /auth', 'POST /auth', 'POST /rci/ip/hotspot/wake']);
    assert.equal(router.requests[1].body.includes(PASSWORD), false, 'пароль не передаётся открыто');
    assert.equal(JSON.parse(router.requests[2].body).mac, MAC);
    assert.match(router.requests[2].cookie, /ndm-session=second/);
    assert.equal(JSON.stringify(result).includes(PASSWORD), false);
    assert.equal(logs.join('\n').includes(PASSWORD), false);
    assert.match(logs.join('\n'), /роутер подтвердил отправку/);
  });

  await test('неверный пароль: auth_failed, магический пакет не отправляется', async () => {
    router.requests.length = 0;
    const logs = [];
    const service = createWakeService({ env: { ...env, WAKE_ROUTER_PASSWORD: 'wrong-password' }, log: s => logs.push(s), timeoutMs: 3000 });
    const result = await service.wake();
    assert.deepEqual(result, { ok: false, code: 'auth_failed' });
    assert.deepEqual(router.requests.map(r => r.method + ' ' + r.path), ['GET /auth', 'POST /auth']);
    assert.equal(logs.join('\n').includes('wrong-password'), false);
    assert.equal(logs.join('\n').includes(PASSWORD), false);
  });

  await test('роутер не подтвердил WoL — успехом не считаем', async () => {
    router.requests.length = 0;
    router.reply = { status: [{ status: 'error', message: 'Host not found' }] };
    try {
      const result = await createWakeService({ env, timeoutMs: 3000 }).wake();
      assert.deepEqual(result, { ok: false, code: 'not_confirmed' });
    } finally { router.reply = null; }
  });

  await test('устаревшая/неожиданная схема ответа роутера не даёт ложного успеха', () => {
    assert.equal(validateWakeResponse(200, 'not json', MAC).ok, false);
    assert.equal(validateWakeResponse(200, '{}', MAC).ok, false);
    assert.equal(validateWakeResponse(500, '{}', MAC).code, 'bad_response');
    assert.equal(validateWakeResponse(200, '{"status":[{"status":"message","message":"WoL sent to host: 00:11:22:33:44:55."}]}', MAC).code, 'not_confirmed');
  });

  await test('роутер выключен или сеть недоступна — unavailable без падения бота', async () => {
    const dead = http.createServer();
    await new Promise(resolve => dead.listen(0, '127.0.0.1', resolve));
    const deadPort = dead.address().port;
    await new Promise(resolve => dead.close(resolve));
    const logs = [];
    const result = await createWakeService({ env: { ...env, WAKE_ROUTER_URL: 'http://127.0.0.1:' + deadPort }, log: s => logs.push(s), timeoutMs: 500 }).wake();
    assert.deepEqual(result, { ok: false, code: 'unavailable' });
    assert.match(logs.join('\n'), /auth, unavailable/);
    assert.equal(logs.join('\n').includes(PASSWORD), false);
  });

  await test('временный сбой KeenDNS: /wake повторяет попытку и всё-таки будит ПК', async () => {
    router.requests.length = 0;
    router.failChallenges = 1;
    const logs = [];
    try {
      const service = createWakeService({ env, log: s => logs.push(s), timeoutMs: 3000, retryDelayMs: 1 });
      const result = await service.wake();
      assert.equal(result.ok, true);
      assert.deepEqual(router.requests.map(r => r.method + ' ' + r.path), [
        'GET /auth', 'GET /auth', 'POST /auth', 'POST /rci/ip/hotspot/wake',
      ]);
      assert.match(logs.join('\n'), /временная ошибка bad_response, повтор 2\/3/);
      assert.match(logs.join('\n'), /роутер подтвердил отправку/);
      assert.equal(logs.join('\n').includes(PASSWORD), false);
    } finally { router.failChallenges = 0; }
  });

  await test('постоянный сбой KeenDNS: число попыток ограничено, ошибка честная', async () => {
    router.requests.length = 0;
    router.failChallenges = 10;
    const logs = [];
    try {
      const service = createWakeService({ env, log: s => logs.push(s), timeoutMs: 3000, attempts: 3, retryDelayMs: 1 });
      const result = await service.wake();
      assert.deepEqual(result, { ok: false, code: 'bad_response' });
      assert.equal(router.requests.length, 3);
      assert.match(logs.join('\n'), /повтор 3\/3/);
      assert.match(logs.join('\n'), /не удалось \(auth, bad_response\)/);
    } finally { router.failChallenges = 0; }
  });

  await test('диагностика отличает HTTP-ошибку шлюза и не печатает cookie/challenge', async () => {
    const info = describeAuthReply({
      status: 403, headers: { 'content-type': 'text/html; charset=utf-8', server: 'gateway', 'set-cookie': 'session=secret' },
      body: '<html><title>Доступ ограничен</title><script>secret()</script><body>Проверьте браузер</body></html>',
    });
    assert.equal(info.status, 403);
    assert.equal(info.challenge, false);
    assert.equal(info.realm, false);
    assert.match(info.contentType, /text\/html/);
    assert.match(info.body, /Доступ ограничен/);
    assert.equal(JSON.stringify(info).includes('secret'), false);
    assert.equal(JSON.stringify(info).includes('session='), false);
  });

  await test('разовый diagnose делает только GET /auth и не отправляет WoL', async () => {
    router.requests.length = 0;
    const logs = [];
    const service = createWakeService({ env, log: s => logs.push(s), timeoutMs: 3000 });
    const info = await service.diagnose();
    assert.equal(info.status, 401);
    assert.equal(info.challenge, true);
    assert.deepEqual(router.requests.map(r => r.method + ' ' + r.path), ['GET /auth']);
    assert.match(logs.join('\n'), /проверка входа/);
    assert.equal(logs.join('\n').includes(PASSWORD), false);
  });
} finally {
  await new Promise(resolve => server.close(resolve));
}

if (failed) {
  console.log('\nПРОВАЛЕНО: ' + failed + ' из ' + (passed + failed));
  process.exit(1);
}
console.log('\nOK: ' + passed + ' проверок пробуждения ПК');
