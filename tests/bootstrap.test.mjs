// Проверки подстановки токена из переменной окружения (BOT_TOKEN на площадках).
import assert from 'node:assert/strict';
import { ENV_TOKEN_KEYS, tokenFromEnv, applyEnvToken, bindingTarget, applyBindingSeed, bindHost } from '../lib/bootstrap.mjs';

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

const TOKEN = '123456789:' + 'AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'.slice(0, 35);
const NOW = Date.UTC(2026, 11, 14, 10, 0, 0);

function store(initial = null) {
  let value = initial ? JSON.parse(JSON.stringify(initial)) : null;
  return {
    load: () => (value ? JSON.parse(JSON.stringify(value)) : null),
    save: v => { value = JSON.parse(JSON.stringify(v)); },
    get value() { return value ? JSON.parse(JSON.stringify(value)) : null; },
  };
}

await test('токен берётся из BOT_TOKEN и чистится от переводов строк', () => {
  assert.deepEqual(ENV_TOKEN_KEYS, ['BOT_TOKEN', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_TOKEN']);
  assert.equal(tokenFromEnv({ BOT_TOKEN: '  ' + TOKEN + ' \n' }), TOKEN);
  assert.equal(tokenFromEnv({ TELEGRAM_TOKEN: TOKEN }), TOKEN);
  assert.equal(tokenFromEnv({}), '');
  assert.equal(tokenFromEnv({ BOT_TOKEN: '   ' }), '');
});

await test('пустой файл заполняется токеном, чат остаётся невыбранным', () => {
  const s = store(null);
  const r = applyEnvToken({ load: s.load, save: s.save, env: { BOT_TOKEN: TOKEN }, now: () => NOW });
  assert.equal(r.applied, true);
  assert.equal(r.resetTarget, false);
  assert.equal(s.value.token, TOKEN);
  assert.equal(s.value.target, null);
  assert.equal(s.value.enabled, true);
  assert.equal(s.value.updatedAt, new Date(NOW).toISOString());
});

await test('привязка чата сохраняется, когда токен только добавляется', () => {
  const s = store({ token: '', bot: { id: 1, username: 'old_bot' }, target: { kind: 'user', id: 555, title: 'Павел' }, enabled: true });
  const r = applyEnvToken({ load: s.load, save: s.save, env: { BOT_TOKEN: TOKEN }, now: () => NOW });
  assert.equal(r.applied, true);
  assert.equal(r.resetTarget, false, 'первый токен — это не смена бота');
  assert.equal(s.value.token, TOKEN);
  assert.equal(s.value.target.id, 555);
  assert.equal(s.value.enabled, true);
});

await test('тот же токен ничего не переписывает', () => {
  const s = store({ token: TOKEN, target: { kind: 'user', id: 555, title: 'Павел' }, enabled: true });
  const before = JSON.stringify(s.value);
  const r = applyEnvToken({ load: s.load, save: s.save, env: { BOT_TOKEN: TOKEN }, now: () => NOW });
  assert.equal(r.applied, false);
  assert.equal(JSON.stringify(s.value), before);
});

await test('другой токен = другой бот: привязка сбрасывается', () => {
  const s = store({ token: '987654321:' + 'BBHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'.slice(0, 35), target: { kind: 'user', id: 555, title: 'Павел' }, enabled: true });
  const r = applyEnvToken({ load: s.load, save: s.save, env: { BOT_TOKEN: TOKEN }, now: () => NOW });
  assert.equal(r.applied, true);
  assert.equal(r.resetTarget, true);
  assert.equal(s.value.token, TOKEN);
  assert.equal(s.value.target, null);
  assert.equal(s.value.enabled, false, 'нового бота нужно привязать заново');
});

await test('без переменных окружения файл не трогаем', () => {
  const s = store({ token: '', target: { kind: 'user', id: 555 }, enabled: true });
  const before = JSON.stringify(s.value);
  const r = applyEnvToken({ load: s.load, save: s.save, env: {}, now: () => NOW });
  assert.equal(r.applied, false);
  assert.equal(JSON.stringify(s.value), before);
});

// ── binding.json: привязка чата для деплоя из Git ─────────────────────────────
await test('binding.json: чат берётся из поля target или из корня файла', () => {
  assert.deepEqual(bindingTarget({ target: { kind: 'chat', id: -100123, title: 'Команда' } }), {
    kind: 'chat', id: -100123, title: 'Команда', username: '',
  });
  assert.equal(bindingTarget({ id: 555, title: 'Павел' }).id, 555);
  assert.equal(bindingTarget({ title: 'без id' }), null);
  assert.equal(bindingTarget(null), null);
});

await test('binding.json создаёт настройки, если папка data пустая (Git-деплой)', () => {
  const s = store(null);
  const r = applyBindingSeed({ load: s.load, save: s.save, seed: { target: { kind: 'user', id: 555, title: 'Павел' } }, now: () => NOW });
  assert.equal(r.applied, true);
  assert.equal(s.value.target.id, 555);
  assert.equal(s.value.enabled, true);
  assert.equal(s.value.token, '', 'токена в binding.json нет — его подставит площадка');
});

await test('binding.json не перебивает уже сохранённые настройки (и «Отвязать»)', () => {
  const s = store({ token: '', target: null, enabled: false, updatedAt: null });
  const r = applyBindingSeed({ load: s.load, save: s.save, seed: { target: { id: 555 } }, now: () => NOW });
  assert.equal(r.applied, false);
  assert.equal(s.value.target, null);
});

await test('порядок «сначала binding.json, потом BOT_TOKEN» даёт и токен, и чат', () => {
  const s = store(null);
  const seed = { target: { kind: 'user', id: 555, title: 'Павел' } };
  assert.equal(applyBindingSeed({ load: s.load, save: s.save, seed, now: () => NOW }).applied, true);
  const r = applyEnvToken({ load: s.load, save: s.save, env: { BOT_TOKEN: TOKEN }, now: () => NOW });
  assert.equal(r.applied, true);
  assert.equal(r.resetTarget, false, 'первый токен — это не смена бота');
  assert.equal(s.value.token, TOKEN);
  assert.equal(s.value.target.id, 555);
  assert.equal(s.value.enabled, true);
});

await test('дома страница слушается только на 127.0.0.1', () => {
  assert.equal(bindHost({ env: {} }), '127.0.0.1');
  assert.equal(bindHost({ env: { TZ: 'Europe/Moscow', DATA_DIR: '/tmp/x' } }), '127.0.0.1');
});

await test('в контейнере площадки — 0.0.0.0, иначе её прокси получает 502', () => {
  assert.equal(bindHost({ env: {}, inContainer: true }), '0.0.0.0');
});

await test('площадка сама задала PORT — тоже 0.0.0.0', () => {
  assert.equal(bindHost({ env: { PORT: '3000' } }), '0.0.0.0');
});

await test('BIND в переменных окружения главнее автоопределения', () => {
  assert.equal(bindHost({ env: { BIND: '127.0.0.1' }, inContainer: true }), '127.0.0.1');
  assert.equal(bindHost({ env: { BIND: ' 0.0.0.0 ' } }), '0.0.0.0');
  assert.equal(bindHost({ env: { BIND: '   ' } }), '127.0.0.1');
});

if (failed) {
  console.log(`\nПРОВАЛЕНО: ${failed} из ${passed + failed}`);
  process.exit(1);
}
console.log(`\nOK: ${passed} проверок хостинга (токен, привязка чата, адрес прослушивания)`);
