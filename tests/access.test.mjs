// Проверки доступа к управляющим запросам (POST) со страницы приложения.
// Раньше они разрешались только с localhost; на Bothost и в локальной сети
// страница открывалась, но кнопки «Обновить» и настройки получали 403.
import assert from 'node:assert/strict';
import { samePageRequest } from '../lib/access.mjs';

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

const BOTHOST = 'bot-1797255139-1742-brandford1985.bothost.tech';
const ENV = {};

await test('локальная страница на 127.0.0.1 может управлять сервером', () => {
  assert.equal(samePageRequest({ host: '127.0.0.1:8777', origin: 'http://127.0.0.1:8777', env: ENV }), true);
});

await test('локальная страница на localhost может управлять сервером', () => {
  assert.equal(samePageRequest({ host: 'localhost:8777', origin: 'http://localhost:8777', env: ENV }), true);
});

await test('сторонний сайт не может дёргать API локального сервера', () => {
  assert.equal(samePageRequest({ host: '127.0.0.1:8777', origin: 'https://evil.example', env: ENV }), false);
  assert.equal(samePageRequest({ host: 'localhost:8777', origin: 'http://localhost:9999', env: ENV }), false);
});

await test('curl и скрипты с localhost работают, с публичного адреса — нет', () => {
  assert.equal(samePageRequest({ host: '127.0.0.1:8777', origin: '', env: ENV }), true);
  assert.equal(samePageRequest({ host: BOTHOST, origin: '', env: ENV }), false);
});

await test('публичная страница Bothost может управлять своим сервером', () => {
  assert.equal(samePageRequest({ host: BOTHOST, origin: 'https://' + BOTHOST, env: ENV }), true);
});

await test('публичная страница Bothost не даёт управлять собой чужому сайту', () => {
  assert.equal(samePageRequest({ host: BOTHOST, origin: 'https://evil.example', env: ENV }), false);
  assert.equal(samePageRequest({ host: BOTHOST, origin: 'https://evil.example/' + BOTHOST, env: ENV }), false);
});

await test('если прокси Bothost переписал Host на внутренний адрес, управление всё равно работает', () => {
  assert.equal(samePageRequest({ host: '127.0.0.1:3000', origin: 'https://' + BOTHOST, env: ENV }), true);
  assert.equal(samePageRequest({ host: '127.0.0.1:3000', origin: 'https://evil.example', env: ENV }), false);
});

await test('страница на другом компьютере локальной сети может управлять сервером', () => {
  assert.equal(samePageRequest({ host: '192.168.1.41:8777', origin: 'http://192.168.1.41:8777', env: ENV }), true);
  assert.equal(samePageRequest({ host: '10.0.0.5:8777', origin: 'http://10.0.0.5:8777', env: ENV }), true);
  assert.equal(samePageRequest({ host: '172.20.1.2:8777', origin: 'http://172.20.1.2:8777', env: ENV }), true);
  assert.equal(samePageRequest({ host: '192.168.1.41:8777', origin: 'https://evil.example', env: ENV }), false);
});

await test('подделка имени под Bothost не считается своим доменом', () => {
  for (const host of ['mybothost.tech', 'bot.bothost.tech.evil.example', 'bothost.tech.evil.example', 'notbothost.ru']) {
    assert.equal(samePageRequest({ host, origin: 'https://' + host, env: ENV }), false, host);
  }
});

await test('свой домен из DOMAIN / PUBLIC_HOSTS разрешается явно', () => {
  const env = { DOMAIN: 'zakupki.example.ru', PUBLIC_HOSTS: 'https://second.example.ru, third.example.ru' };
  assert.equal(samePageRequest({ host: 'zakupki.example.ru', origin: 'https://zakupki.example.ru', env }), true);
  assert.equal(samePageRequest({ host: 'second.example.ru', origin: 'https://second.example.ru', env }), true);
  assert.equal(samePageRequest({ host: 'third.example.ru', origin: 'https://third.example.ru', env }), true);
  assert.equal(samePageRequest({ host: 'evil.example.ru', origin: 'https://evil.example.ru', env }), false);
});

await test('Origin «null» и мусор отклоняются', () => {
  assert.equal(samePageRequest({ host: '127.0.0.1:8777', origin: 'null', env: ENV }), false);
  assert.equal(samePageRequest({ host: BOTHOST, origin: 'not a url', env: ENV }), false);
  assert.equal(samePageRequest({ host: '', origin: 'https://' + BOTHOST, env: ENV }), false);
});

if (failed) {
  console.log(`\nПРОВАЛЕНО: ${failed} из ${passed + failed}`);
  process.exit(1);
}
console.log(`\nOK: ${passed} проверок доступа к управлению (localhost, локальная сеть, Bothost, свой домен)`);
