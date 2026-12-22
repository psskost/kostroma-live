// Проверки уведомлений в Telegram: тексты сообщений, клиент API, прокси и логика очереди.
// Сеть не используется: транспорт подменяется, поэтому тест быстрый и стабильный.
import assert from 'node:assert/strict';
import {
  TelegramClient,
  TelegramError,
  cleanToken,
  looksLikeToken,
  maskToken,
  describeNetworkError,
  describeTelegramError,
} from '../lib/telegram.mjs';
import { parseProxy, describeProxy, ProxyError } from '../lib/proxy.mjs';
import {
  askCallbackData,
  buildAskPrompt,
  buildDeadlineMessages,
  buildHelloMessage,
  buildListMessages,
  buildPurchaseMessage,
  buildTestMessage,
  clipText,
  daysLeft,
  escapeHtml,
  formatPrice,
  isAskPromptMessage,
  isNotifiable,
  markSent,
  parseAskCallbackData,
  pickNew,
  pruneSent,
  validateTelegramHtml,
} from '../lib/notify.mjs';
import { Alerts, candidateFromUpdate } from '../lib/alerts.mjs';

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      return r.then(
        () => { passed++; console.log('  ok   ' + name); },
        e => { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e)); },
      );
    }
    passed++;
    console.log('  ok   ' + name);
    return Promise.resolve();
  } catch (e) {
    failed++;
    console.log('  FAIL ' + name + '\n       ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e));
    return Promise.resolve();
  }
}

// Проверки скрытия ИИ не должны зависеть от ключа DeepSeek в окружении
// разработчика: иначе режим по умолчанию (hide) меняет поведение очереди.
async function withNoAiEnv(fn) {
  const keys = ['DEEPSEEK_API_KEY', 'deepseek_API', 'AI_FILTER'];
  const saved = {};
  for (const k of keys) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

// Включает режим фильтра на время проверки перехода со старого снимка.
async function withAiHideEnv(fn) {
  const keys = ['DEEPSEEK_API_KEY', 'deepseek_API', 'AI_FILTER'];
  const saved = {};
  for (const k of keys) saved[k] = process.env[k];
  process.env.DEEPSEEK_API_KEY = 'sk-test-hide-123456';
  delete process.env.deepseek_API;
  process.env.AI_FILTER = 'hide';
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

// Реалистичный токен: <номер бота>:<секрет>
const TOKEN = '123456789:' + 'AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'.slice(0, 35);

// ── тексты ────────────────────────────────────────────────────────────────────
await test('цена показывается по-русски и без мусора', () => {
  assert.match(formatPrice(1_234_567.89), /1,2 млн ₽/);
  assert.match(formatPrice(162_600_000), /162,6 млн ₽/);
  assert.match(formatPrice(1_500_000_000), /1,5 млрд ₽/);
  assert.equal(formatPrice(0), '0 ₽');
  assert.equal(formatPrice(null), 'не указана');
});

await test('опасные символы в названии закупки экранируются', () => {
  assert.equal(escapeHtml('<b>&"\'</b>'), '&lt;b&gt;&amp;&quot;&#39;&lt;/b&gt;');
});

await test('сообщение о закупке содержит деньги, срок и кнопку-ссылку', () => {
  const item = {
    num: '0123456789',
    law: '44-ФЗ',
    object: 'Капитальный ремонт автомобильной дороги <Степаново — Буй>',
    customer: 'ОГКУ «Костромаавтодор»',
    price: 162_600_000,
    deadline: '25.12.2026',
    link: 'https://zakupki.gov.ru/notice/0123456789',
  };
  const now = new Date(2026, 11, 13, 10, 0, 0).getTime();
  const msg = buildPurchaseMessage(item, { now, keyword: 'ремонт автомобильных дорог' });
  assert.match(msg.text, /Новая закупка · Кострома/);
  assert.match(msg.text, /162,6 млн ₽/);
  assert.match(msg.text, /25\.12\.2026/);
  assert.match(msg.text, /&lt;Степаново — Буй&gt;/);
  assert.match(msg.text, /44-ФЗ/);
  assert.match(msg.text, /\n№ закупки: <code>0123456789<\/code>\n/, 'номер закупки — отдельной строкой');
  assert.equal(msg.replyMarkup.inline_keyboard[0][0].url, item.link);
  assert.deepEqual(msg.replyMarkup.inline_keyboard[1][0].copy_text, { text: '0123456789' }, 'кнопка копирования номера');
  assert.deepEqual(msg.replyMarkup.inline_keyboard[2][0], { text: '💬 Задать вопрос по закупке', callback_data: 'ask:0123456789' }, 'кнопка вопроса по закупке');
  assert.equal(msg.replyMarkup.inline_keyboard.length, 3);
  assert.ok(msg.text.length <= 4096);
});

await test('без ссылки остаются кнопки копирования номера и вопроса', () => {
  const msg = buildPurchaseMessage({ num: '1', object: 'дорога', deadline: '01.01.2027' });
  assert.equal(msg.replyMarkup.inline_keyboard.length, 2);
  assert.equal(msg.replyMarkup.inline_keyboard[0][0].url, undefined);
  assert.deepEqual(msg.replyMarkup.inline_keyboard[0][0].copy_text, { text: '1' });
  assert.deepEqual(msg.replyMarkup.inline_keyboard[1][0], { text: '💬 Задать вопрос по закупке', callback_data: 'ask:1' });
});

await test('без ссылки и без номера клавиатуры нет', () => {
  const msg = buildPurchaseMessage({ object: 'дорога', deadline: '01.01.2027' });
  assert.equal(msg.replyMarkup, null);
});

await test('сообщение о закупке показывает область в заголовке и тему отдельной строкой', () => {
  const item = {
    num: 'R1',
    object: 'Благоустройство дворовой территории',
    region: 'yaroslavl',
    regionTitle: 'Ярославская область',
    topics: ['improvement'],
    topicTitles: ['Благоустройство'],
    deadline: '25.12.2026',
    link: 'https://x/r1',
  };
  const msg = buildPurchaseMessage(item, { now: new Date(2026, 11, 13, 10, 0, 0).getTime() });
  assert.match(msg.text, /Новая закупка · Ярославская область/);
  assert.match(msg.text, /Тема: Благоустройство/);
});

await test('список и сроки показывают область и тему каждой закупки', () => {
  const item = {
    num: 'R2', object: 'Расчистка снега', regionTitle: 'Ивановская область',
    topicTitles: ['Зимнее содержание'], deadline: '19.12.2026', link: 'https://x/r2',
  };
  const search = { mode: 'topics', topics: ['roads', 'improvement', 'winter'] };
  const now = new Date(2026, 11, 13, 10, 0, 0).getTime();
  const listMsgs = buildListMessages([item], { search, now });
  assert.match(listMsgs[0].text, /Темы: Дороги, Благоустройство, Зимнее содержание/);
  assert.match(listMsgs[1].text, /Тема: Зимнее содержание · Регион: Ивановская область/);
  const deadlineMsgs = buildDeadlineMessages([item], { search, now, days: 6, kind: 'week' });
  assert.match(deadlineMsgs[0].text, /Темы: Дороги, Благоустройство, Зимнее содержание/);
  assert.match(deadlineMsgs[1].text, /Тема: Зимнее содержание · Регион: Ивановская область/);
});

await test('зимняя закупка города Костромы показывает город и пояснение', () => {
  const item = {
    num: 'K1', object: 'Расчистка от снега автомобильных дорог города Костромы',
    region: 'kostroma', regionTitle: 'Костромская область', cityTitle: 'г. Кострома',
    topics: ['winter'], topicTitles: ['Зимнее содержание'], deadline: '20.12.2026', link: 'https://x/k1',
  };
  const search = { mode: 'topics', topics: ['roads', 'improvement', 'winter'] };
  const now = new Date(2026, 11, 13, 10, 0, 0).getTime();
  const msg = buildPurchaseMessage(item, { search, now });
  assert.match(msg.text, /Новая закупка · г\. Кострома/);
  const listMsgs = buildListMessages([item], { search, now });
  assert.match(listMsgs[0].text, /Зимнее содержание — только г\. Кострома/);
  assert.match(listMsgs[1].text, /Тема: Зимнее содержание · Регион: г\. Кострома/);
});

await test('в списке номер закупки — отдельной строкой, а не в подписи', () => {
  const item = {
    num: 'D1', law: '44-ФЗ', object: 'Ремонт дороги', regionTitle: 'Костромская область',
    topicTitles: ['Дороги'], price: 1000, deadline: '20.12.2026', link: 'https://x/d1',
  };
  const msgs = buildListMessages([item], { now: new Date(2026, 11, 13, 10, 0, 0).getTime() });
  const text = msgs[1].text; // [0] — шапка списка, [1] — карточка закупки
  assert.match(text, /\n№ закупки: <code>D1<\/code>\n/);
  assert.ok(!text.includes('· № D1'), 'номер не в строке темы/закона');
});

await test('очень длинное название не выходит за лимит Telegram (4096)', () => {
  const msg = buildPurchaseMessage({
    num: '1',
    object: 'дорога '.repeat(2000),
    deadline: '01.01.2027',
    link: 'https://zakupki.gov.ru/x',
  });
  assert.ok(msg.text.length <= 4096, 'текст ' + msg.text.length);
});

await test('сообщение о закупке оформлено блоками: подписи, разделитель, цитата ИИ, поиск', () => {
  const now = new Date(2026, 11, 13, 10, 0, 0).getTime();
  const item = {
    num: '0123456789', law: '44-ФЗ',
    object: 'Капитальный ремонт автомобильной дороги <Степаново — Буй>',
    customer: 'ОГКУ «Костромаавтодор»', price: 162_600_000, deadline: '25.12.2026',
    link: 'https://zakupki.gov.ru/notice/0123456789',
    region: 'kostroma', regionTitle: 'Костромская область',
    topics: ['roads'], topicTitles: ['Дороги'],
    ai: { relevant: false, confidence: 0.9, reason: 'реставрация', suggested: 'drop' },
  };
  const msg = buildPurchaseMessage(item, { now, keyword: 'ремонт автомобильных дорог' });
  // Заголовок с эмодзи и жирным, подзаголовок курсивом, разделитель.
  assert.match(msg.text, /^<b>🆕 Новая закупка · Костромская область<\/b>\n<i>Тема: Дороги · 44-ФЗ<\/i>\n№ закупки: <code>0123456789<\/code>\n/);
  assert.match(msg.text, /\n━━━━━━━━━━━━━━━\n\n/);
  // У каждого блока — своя жирная подпись, значение с новой строки.
  assert.match(msg.text, /\n<b>Объект<\/b>\nКапитальный ремонт/);
  assert.match(msg.text, /\n<b>Заказчик<\/b>\nОГКУ «Костромаавтодор»/);
  assert.match(msg.text, /\n<b>НМЦК<\/b>\n162,6 млн ₽/);
  assert.match(msg.text, /\n<b>Подача заявок<\/b>\nдо 25\.12\.2026 \(осталось 12 дн\.\)/);
  // Вердикт ИИ — отдельной цитатой, поиск — отдельным блоком курсивом.
  assert.match(msg.text, /\n<blockquote>🤖 <i>ИИ: не наша \(90%\) — реставрация<\/i><\/blockquote>\n/);
  assert.match(msg.text, /\n<b>Поиск<\/b>\n<i>Запрос: «ремонт автомобильных дорог»<\/i>$/);
  const v = validateTelegramHtml(msg.text);
  assert.ok(v.ok, 'HTML должен быть валидным: ' + v.errors.join('; '));
  assert.ok(msg.text.length <= 4096);
});

await test('все основные сообщения — валидный Telegram HTML со структурой', () => {
  const now = new Date(2026, 11, 13, 10, 0, 0).getTime();
  const search = { mode: 'topics', topics: ['roads', 'improvement', 'winter'] };
  const dirty = 'Ремонт <script>alert("x")</script> & "кавычки" \'апостроф\'';
  const item = {
    num: 'D1', law: '44-ФЗ', object: dirty, customer: 'ООО <Ромашка> & Ко',
    price: 1_500_000, deadline: '20.12.2026', link: 'https://x/d1?a=1&b="2"',
    region: 'kostroma', regionTitle: 'Костромская область', topics: ['roads'], topicTitles: ['Дороги'],
  };
  const listMsgs = buildListMessages([item], { search, now });
  const deadlineMsgs = buildDeadlineMessages([item], { search, now, days: 6, kind: 'week' });
  const messages = [
    ['закупка', buildPurchaseMessage(item, { now, search })],
    ['приветствие', buildHelloMessage({ botName: '@bot', keyword: 'ремонт дорог', count: 4 })],
    ['тест', buildTestMessage({ count: 4, keyword: 'ремонт дорог' })],
    ...listMsgs.map((m, i) => ['список ' + i, m]),
    ...deadlineMsgs.map((m, i) => ['сроки ' + i, m]),
  ];
  for (const [name, msg] of messages) {
    const v = validateTelegramHtml(msg.text);
    assert.ok(v.ok, name + ': невалидный HTML — ' + v.errors.join('; '));
    assert.ok(msg.text.length <= 4096, name + ': длиннее лимита');
    assert.match(msg.text, /<b>/, name + ': нет жирного заголовка');
    assert.match(msg.text, /<i>|<blockquote>|━━━━━━━━━━━━━━━/, name + ': нет структуры (курсив/цитата/разделитель)');
    assert.ok(!msg.text.includes('<script>'), name + ': HTML из данных не экранирован');
  }
  // Динамические данные экранированы, включая кавычки и амперсанд в ссылке.
  const purchase = messages[0][1].text;
  assert.match(purchase, /&lt;script&gt;/);
  assert.match(purchase, /&lt;Ромашка&gt; &amp; Ко/);
  // В кнопке ссылка передаётся как URL (без HTML-экранирования); в тексте
  // карточек ссылки нет — она вынесена в кнопку «Открыть в ЕИС».
  assert.equal(messages[0][1].replyMarkup.inline_keyboard[0][0].url, item.link);
  const list = listMsgs[1].text;
  assert.ok(!list.includes('href='), 'ссылка на ЕИС — кнопкой, а не текстом');
  assert.deepEqual(listMsgs[1].replyMarkup.inline_keyboard[1], [{ text: '🔗 Открыть в ЕИС', url: item.link }]);
  // Проверка валидатора: висячий тег и неподдерживаемый тег ловятся.
  assert.equal(validateTelegramHtml('<b>без закрытия').ok, false);
  assert.equal(validateTelegramHtml('<b>ok</b> <script>x</script>').ok, false);
  assert.equal(validateTelegramHtml('<b>ok</b> & плохо').ok, false);
});

await test('обрезка длинного текста не оставляет висячих тегов и не рвёт сущности', () => {
  const cases = [
    '<b>' + 'x'.repeat(5000) + '</b>',
    '<b><i>' + 'я'.repeat(5000) + '</i></b>',
    '<blockquote>' + '😀'.repeat(3000) + '</blockquote>',
    '<b>a &amp; b ' + '&lt;'.repeat(2000) + '</b>',
    '<a href="https://x/' + 'q'.repeat(5000) + '">ссылка</a>',
    '<b>' + '&amp;'.repeat(2000) + '</b>',
  ];
  for (const raw of cases) {
    const out = clipText(raw);
    assert.ok(out.length <= 4096, 'длина ' + out.length);
    const v = validateTelegramHtml(out);
    assert.ok(v.ok, 'после обрезки HTML сломан: ' + v.errors.join('; '));
    assert.ok(out.endsWith('…') || out.includes('…'), 'обрезка должна быть видна');
    // Суррогатная пара эмодзи не разрезана пополам.
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out), false, 'разрезанный эмодзи');
  }
  // Короткий текст возвращается как есть.
  assert.equal(clipText('<b>коротко</b>'), '<b>коротко</b>');
});

await test('срок подачи считается днями от сегодня', () => {
  const now = new Date(2026, 11, 13, 10, 0, 0).getTime();
  assert.equal(daysLeft('13.12.2026', now), 0);
  assert.equal(daysLeft('14.12.2026', now), 1);
  assert.equal(daysLeft('25.12.2026', now), 12);
  assert.ok(daysLeft('01.12.2026', now) < 0);
  assert.equal(daysLeft('нет даты', now), null);
});

await test('закупка с истёкшим сроком не отправляется', () => {
  const now = new Date(2026, 11, 13, 10, 0, 0).getTime();
  assert.equal(isNotifiable({ deadline: '01.12.2026' }, now), false);
  assert.equal(isNotifiable({ deadline: '20.12.2026' }, now), true);
  assert.equal(isNotifiable({}, now), true);
});

await test('приветствие и тест объясняют, что произойдёт', () => {
  const hello = buildHelloMessage({ botName: '@kostroma_bot', keyword: 'ремонт дорог', count: 4 });
  assert.match(hello.text, /подключены/);
  assert.match(hello.text, /4 закупки/);
  assert.match(hello.text, /<b>Что отслеживаю<\/b>\nЗакупки по запросу «ремонт дорог»/);
  assert.match(hello.text, /━━━━━━━━━━━━━━━\n\n<b>Что отслеживаю<\/b>/);
  assert.equal(validateTelegramHtml(hello.text).ok, true);
  const test = buildTestMessage({ count: 4, keyword: 'ремонт дорог' });
  assert.match(test.text, /Проверка связи/);
  assert.match(test.text, /Telegram/);
  assert.match(test.text, /<b>Поиск<\/b>\nЗапрос: «ремонт дорог»\./);
  assert.equal(validateTelegramHtml(test.text).ok, true);
});

await test('приветствие в режиме тем напоминает про три темы и зимнее ограничение', () => {
  const search = { mode: 'topics', topics: ['roads', 'improvement', 'winter'] };
  const hello = buildHelloMessage({ botName: '@kostroma_bot', search, count: 2 });
  assert.match(hello.text, /Три темы — Дороги, Благоустройство, Зимнее содержание/);
  assert.match(hello.text, /Зимнее содержание ищу только по г\. Кострома/);
  assert.match(hello.text, /2 закупки/);
  assert.equal(validateTelegramHtml(hello.text).ok, true);
});

// ── список текущих закупок («Прислать список») ────────────────────────────────
await test('список закупок: шапка, затем отдельная карточка на закупку с кнопкой вопроса под сроком', () => {
  const now = new Date(2026, 11, 13, 10, 0, 0).getTime();
  const msgs = buildListMessages([
    { num: 'A1', object: 'Ремонт дороги', deadline: '20.12.2026', link: 'https://x/1', price: 1_234_567, region: 'kostroma', regionTitle: 'Костромская область' },
    { num: 'A2', object: 'Ремонт моста', deadline: '21.12.2026', link: 'https://x/2', price: 2000, region: 'yaroslavl', regionTitle: 'Ярославская область' },
  ], { keyword: 'ремонт автомобильных дорог', now });
  // Одна шапка с фильтром и счётчиком + по одному сообщению на закупку.
  assert.equal(msgs.length, 3);
  const [head, first, second] = msgs;
  assert.match(head.text, /Закупки сейчас · 3 области/);
  assert.match(head.text, /ремонт автомобильных дорог/);
  assert.match(head.text, /В списке 2 закупки/);
  assert.match(head.text, /Каждая закупка — отдельным сообщением/);
  assert.equal(head.replyMarkup, undefined, 'в шапке нет кнопок закупок и переключателей');
  assert.ok(head.text.length <= 4096);

  // Каждая карточка содержит только свою закупку; строка со сроком — последняя.
  for (const [card, n, num, object, price, end] of [
    [first, 1, 'A1', 'Ремонт дороги', /1,2 млн ₽/, /подача до 20\.12\.2026 \(осталось 7 дн\.\)$/],
    [second, 2, 'A2', 'Ремонт моста', /2 тыс\. ₽/, /подача до 21\.12\.2026 \(осталось 8 дн\.\)$/],
  ]) {
    assert.match(card.text, new RegExp('^' + n + '\\. <b>' + object + '<\\/b>'));
    assert.match(card.text, price);
    assert.match(card.text, end, 'срок подачи — последняя строка перед кнопками');
    assert.match(card.text, new RegExp('№ закупки: <code>' + num + '<\\/code>'));
    assert.ok(card.text.length <= 4096);
    assert.equal(validateTelegramHtml(card.text).ok, true);
  }
  // Под первой закупкой — своя кнопка вопроса и своя ссылка, без чужих кнопок.
  assert.deepEqual(first.replyMarkup.inline_keyboard, [
    [{ text: '💬 Задать вопрос', callback_data: 'ask:A1' }],
    [{ text: '🔗 Открыть в ЕИС', url: 'https://x/1' }],
  ]);
  // У последней карточки первая строка — тоже вопрос, ниже ссылка, затем режим и области.
  const kb = second.replyMarkup.inline_keyboard;
  assert.deepEqual(kb.slice(0, 2), [
    [{ text: '💬 Задать вопрос', callback_data: 'ask:A2' }],
    [{ text: '🔗 Открыть в ЕИС', url: 'https://x/2' }],
  ]);
  assert.deepEqual(kb.slice(2).flat().map(b => b.callback_data), [
    'nav:list:all', 'nav:today:all', 'nav:week:all',
    'reg:list:all', 'reg:list:kostroma', 'reg:list:yaroslavl', 'reg:list:ivanovo',
  ]);
  assert.equal(kb[2][0].text, '✓ 📋 Сейчас');
  assert.equal(kb[2][1].text, '⏳ Сегодня');
  assert.equal(kb[2][2].text, '📅 7 дней');
  assert.equal(kb[3][0].text, '✓ Все (2)');
  assert.equal(kb[3][1].text, 'Кострома (1)');
  assert.equal(kb[4][0].text, 'Ярославль (1)');
  assert.equal(kb[4][1].text, 'Иваново (0)');
});

await test('пустой список — одно сообщение с объяснением', () => {
  const msgs = buildListMessages([], { keyword: 'ремонт дорог' });
  assert.equal(msgs.length, 1);
  assert.match(msgs[0].text, /нет закупок/);
  assert.match(msgs[0].text, /о каждой новой пришлю отдельное сообщение/i);
});

await test('длинный список: шапка и по карточке на каждую из 50 закупок, ничего не теряется', () => {
  const now = new Date(2026, 11, 13, 10, 0, 0).getTime();
  const items = Array.from({ length: 50 }, (_, i) => ({
    num: 'N' + i,
    object: 'Ремонт автомобильной дороги общего пользования местного значения в Костромской области, участок ' + i,
    deadline: '20.12.2026',
    link: 'https://zakupki.gov.ru/epz/order/notice/ok20/view/common-info.html?regNumber=' + i,
    price: 1_000_000 + i,
  }));
  const msgs = buildListMessages(items, { keyword: 'ремонт автомобильных дорог', now });
  assert.equal(msgs.length, 51, 'шапка + 50 отдельных карточек');
  const [head, ...cards] = msgs;
  assert.match(head.text, /В списке 50 закупок/);
  assert.match(head.text, /Каждая закупка — отдельным сообщением/);
  assert.equal(head.replyMarkup, undefined);
  assert.ok(head.text.length <= 4096);
  assert.equal(validateTelegramHtml(head.text).ok, true);
  const seen = [];
  cards.forEach((m, i) => {
    assert.ok(m.text.length <= 4096, 'карточка длиннее лимита: ' + m.text.length);
    const v = validateTelegramHtml(m.text);
    assert.ok(v.ok, 'карточка сломана: ' + v.errors.join('; '));
    // В карточке ровно один пункт — её собственный, с тем же номером.
    const nums = [...m.text.matchAll(/(?:^|\n)(\d+)\. <b>/g)].map(x => Number(x[1]));
    assert.deepEqual(nums, [i + 1], 'в карточке один пункт со своим номером');
    assert.match(m.text, new RegExp('№ закупки: <code>N' + i + '<\\/code>'));
    assert.match(m.text, /\(осталось 7 дн\.\)$/, 'срок — последняя строка карточки');
    const rows = m.replyMarkup && m.replyMarkup.inline_keyboard;
    assert.ok(Array.isArray(rows) && rows.length >= 2);
    assert.deepEqual(rows[0], [{ text: '💬 Задать вопрос', callback_data: 'ask:N' + i }], 'первая кнопка — вопрос по этой закупке');
    assert.ok(Buffer.byteLength(rows[0][0].callback_data) <= 64, 'callback_data влезает в лимит Telegram 64 байта');
    assert.deepEqual(rows[1], [{ text: '🔗 Открыть в ЕИС', url: items[i].link }]);
    assert.deepEqual(rows[1][0].url, items[i].link);
    const extra = rows.slice(2).flat();
    if (i === cards.length - 1) {
      assert.ok(extra.length >= 7, 'под последней карточкой — кнопки областей и режимов');
      assert.equal(extra[0].callback_data, 'nav:list:all');
    } else {
      assert.equal(extra.length, 0, 'кнопки режимов и областей — только под последней карточкой');
    }
    assert.deepEqual(rows.flat().map(b => b.callback_data).filter(x => x && x.startsWith('ask:')), ['ask:N' + i]);
    seen.push(rows[0][0].callback_data);
  });
  assert.equal(seen.length, 50, 'по кнопке вопроса на каждую закупку');
  assert.equal(new Set(seen).size, 50, 'дублей кнопок нет');
  // Все закупки на месте: каждая ровно в своей карточке, порядок сохранён.
  for (let i = 0; i < 50; i++) assert.match(cards[i].text, new RegExp('участок ' + i + '</b>'));
});

await test('сроки «сегодня», «7 дней» и фильтр по области: у каждой закупки своя карточка и своя кнопка вопроса', () => {
  const now = new Date(2026, 11, 13, 10, 0, 0).getTime();
  const items = [
    { num: 'A1', object: 'Ремонт дороги', deadline: '13.12.2026', link: 'https://x/1', price: 1000, region: 'kostroma', regionTitle: 'Костромская область' },
    { num: 'A2', object: 'Ремонт моста', deadline: '14.12.2026', link: 'https://x/2', price: 2000, region: 'yaroslavl', regionTitle: 'Ярославская область' },
    { num: 'A3', object: 'Ремонт тротуара', deadline: '19.12.2026', link: 'https://x/3', price: 3000, region: 'ivanovo', regionTitle: 'Ивановская область' },
    { num: 'A4', object: 'Ремонт забора', deadline: '20.12.2026', link: 'https://x/4', price: 4000, region: 'kostroma', regionTitle: 'Костромская область' },
  ];
  const askOf = m => m.replyMarkup.inline_keyboard[0];
  // Сегодня и завтра: срок сегодня (0 дней) или завтра (1 день) — A1 и A2.
  const today = buildDeadlineMessages(items, { now, days: 1, kind: 'today' });
  assert.equal(today.length, 3, 'шапка + две карточки');
  assert.match(today[0].text, /Закрывается сегодня или завтра: 2 закупки/);
  assert.equal(today[0].replyMarkup, undefined);
  const todayCards = today.slice(1);
  assert.deepEqual(todayCards.map(m => m.text.match(/^(\d+)\. <b>([^<]+)<\/b>/).slice(1)), [['1', 'Ремонт дороги'], ['2', 'Ремонт моста']]);
  assert.deepEqual(todayCards[0].replyMarkup.inline_keyboard[0], [{ text: '💬 Задать вопрос', callback_data: 'ask:A1' }]);
  assert.deepEqual(todayCards[1].replyMarkup.inline_keyboard[0], [{ text: '💬 Задать вопрос', callback_data: 'ask:A2' }]);
  assert.deepEqual(todayCards[0].replyMarkup.inline_keyboard[1], [{ text: '🔗 Открыть в ЕИС', url: 'https://x/1' }]);
  // Следом за кнопкой вопроса и ссылкой последней карточки — кнопки режимов и областей.
  const kbToday = todayCards[1].replyMarkup.inline_keyboard;
  assert.equal(kbToday[2][1].callback_data, 'nav:today:all');
  assert.equal(kbToday[2][1].text, '✓ ⏳ Сегодня');
  assert.equal(kbToday[3][1].text, 'Кострома (1)');
  assert.equal(kbToday[4][0].text, 'Ярославль (1)');

  // Ближайшие 7 дней: дни 0–6, то есть A1, A2 и A3, но не A4.
  const week = buildDeadlineMessages(items, { now, days: 6, kind: 'week' });
  assert.equal(week.length, 4, 'шапка + три карточки');
  assert.match(week[0].text, /Закрывается в ближайшие 7 дней: 3 закупки/);
  const weekCards = week.slice(1);
  assert.deepEqual(weekCards.map(askOf), [
    [{ text: '💬 Задать вопрос', callback_data: 'ask:A1' }],
    [{ text: '💬 Задать вопрос', callback_data: 'ask:A2' }],
    [{ text: '💬 Задать вопрос', callback_data: 'ask:A3' }],
  ]);
  assert.doesNotMatch(week.map(m => m.text).join('\n'), /Ремонт забора/, 'A4 не входит в семь дней');
  const kbWeek = weekCards[2].replyMarkup.inline_keyboard;
  assert.equal(kbWeek[0][0].callback_data, 'ask:A3');
  assert.equal(kbWeek[2][2].callback_data, 'nav:week:all');
  assert.equal(kbWeek[2][2].text, '✓ 📅 7 дней');
  assert.equal(kbWeek[3][1].text, 'Кострома (1)');
  assert.equal(kbWeek[4][0].text, 'Ярославль (1)');
  assert.equal(kbWeek[4][1].text, 'Иваново (1)');

  // Список с фильтром по области: в каждой карточке — только закупка этой
  // области, её кнопка вопроса и её ссылка; счётчики областей — прежние.
  const filtered = buildListMessages(items, { now, region: 'kostroma' });
  assert.equal(filtered.length, 3, 'шапка + две карточки Костромской области');
  assert.match(filtered[0].text, /Закупки · Костромская область/);
  assert.match(filtered[0].text, /В Костромской области: 2 закупки/);
  assert.equal(filtered[0].replyMarkup, undefined);
  const filteredCards = filtered.slice(1);
  assert.deepEqual(filteredCards.map(m => m.text.match(/^(\d+)\. <b>([^<]+)<\/b>/).slice(1)), [['1', 'Ремонт дороги'], ['2', 'Ремонт забора']]);
  assert.deepEqual(filteredCards.map(askOf), [
    [{ text: '💬 Задать вопрос', callback_data: 'ask:A1' }],
    [{ text: '💬 Задать вопрос', callback_data: 'ask:A4' }],
  ]);
  assert.deepEqual(filteredCards.map(m => m.replyMarkup.inline_keyboard[1]), [
    [{ text: '🔗 Открыть в ЕИС', url: 'https://x/1' }],
    [{ text: '🔗 Открыть в ЕИС', url: 'https://x/4' }],
  ]);
  assert.doesNotMatch(filtered.map(m => m.text).join('\n'), /Ремонт моста|Ремонт тротуара/);
  const kbFiltered = filteredCards[1].replyMarkup.inline_keyboard;
  assert.equal(kbFiltered[2][0].callback_data, 'nav:list:kostroma');
  assert.equal(kbFiltered[3][0].text, 'Все (4)');
  assert.equal(kbFiltered[3][1].text, '✓ Кострома (2)');

  // /list по области: одна закупка — шапка и одна карточка с её кнопкой.
  const single = buildListMessages(items, { now, region: 'ivanovo' });
  assert.equal(single.length, 2);
  assert.match(single[1].text, /Ремонт тротуара/);
  assert.deepEqual(single[1].replyMarkup.inline_keyboard[0], [{ text: '💬 Задать вопрос', callback_data: 'ask:A3' }]);

  // Пустой список: кнопок вопросов нет, остаются только режимы и области.
  const empty = buildListMessages([], { now });
  assert.equal(empty.length, 1);
  const kbEmpty = empty[0].replyMarkup.inline_keyboard;
  assert.equal(kbEmpty.flat().some(b => String(b.callback_data || '').startsWith('ask:')), false);
  assert.equal(kbEmpty[0][0].callback_data, 'nav:list:all');
});

await test('кнопка «Прислать список» не меняет журнал отправленного', async () => {
  const h = makeHarness();
  const own = {
    keyword: 'ремонт автомобильных дорог',
    matched: 2,
    items: [
      { num: 'A1', object: 'Ремонт дороги', deadline: '20.12.2026', link: 'https://x/1', price: 1000 },
      { num: 'A2', object: 'Ремонт моста', deadline: '21.12.2026', link: 'https://x/2', price: 2000 },
    ],
  };
  await h.alerts.connect(TOKEN);
  h.setSnapshot(own);
  await h.alerts.bind({ kind: 'user', id: 555, title: 'Я' });
  const before = h.alerts.status().sentTotal;
  const r = await h.alerts.sendList(own.items, { keyword: own.keyword });
  assert.equal(r.ok, true);
  assert.equal(r.count, 2);
  assert.equal(r.messages, 3, 'шапка + две отдельные карточки');
  assert.equal(h.sends.length, 4, 'приветствие + шапка + две карточки');
  assert.match(h.sends[1].text, /В списке 2 закупки/);
  assert.match(h.sends[2].text, /^1\. <b>Ремонт дороги<\/b>/);
  assert.match(h.sends[3].text, /^2\. <b>Ремонт моста<\/b>/);
  assert.deepEqual(h.sends[2].replyMarkup.inline_keyboard[0], [{ text: '💬 Задать вопрос', callback_data: 'ask:A1' }]);
  assert.deepEqual(h.sends[3].replyMarkup.inline_keyboard[0], [{ text: '💬 Задать вопрос', callback_data: 'ask:A2' }]);
  assert.equal(h.alerts.status().sentTotal, before, 'перечень не должен помечать закупки известными');
});

await test('без привязанного чата список отправить некуда — понятная ошибка', async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  await assert.rejects(() => h.alerts.sendList([{ num: 'A1', object: 'Ремонт дороги' }]), /выберите чат|Найти мой чат/);
  assert.equal(h.sends.length, 0);
});

// ── дедупликация ──────────────────────────────────────────────────────────────
await test('новыми считаются только те закупки, о которых не писали', () => {
  const items = [{ num: '1' }, { num: '2' }, { num: '3' }];
  const sent = { 2: new Date().toISOString() };
  assert.deepEqual(pickNew(items, sent).map(i => i.num), ['1', '3']);
});

await test('журнал отправленного не растёт бесконечно', () => {
  const old = '2020-01-01T00:00:00.000Z';
  const fresh = new Date().toISOString();
  const pruned = pruneSent({ a: old, b: fresh }, Date.now(), { maxAgeDays: 30 });
  assert.equal(pruned.a, undefined);
  assert.ok(pruned.b);
});

// ── клиент API ────────────────────────────────────────────────────────────────
function capturingRequester(response) {
  const calls = [];
  const requester = async opts => {
    calls.push(opts);
    return typeof response === 'function' ? response(opts) : response;
  };
  return { calls, requester };
}

await test('клиент Telegram передаёт токен в пути и не дублирует его в заголовках', async () => {
  const { calls, requester } = capturingRequester({
    status: 200,
    body: JSON.stringify({ ok: true, result: { id: 1, first_name: 'Бот', username: 'kostroma_bot' } }),
  });
  const client = new TelegramClient({ token: TOKEN, requester });
  const me = await client.getMe();
  assert.equal(me.username, 'kostroma_bot');
  assert.equal(calls[0].url, 'https://api.telegram.org/bot' + TOKEN + '/getMe');
  assert.equal(calls[0].method, 'POST');
  assert.ok(!JSON.stringify(calls[0].headers).includes(TOKEN), 'токен попал в заголовки');
});

await test('отправка сообщения: chat_id, HTML, отключённый предпросмотр, кнопка', async () => {
  const { calls, requester } = capturingRequester({ status: 200, body: JSON.stringify({ ok: true, result: { message_id: 7 } }) });
  const client = new TelegramClient({ token: TOKEN, requester });
  await client.sendMessage({
    chatId: -1001234567890,
    text: '<b>привет</b>',
    replyMarkup: { inline_keyboard: [[{ text: 'открыть', url: 'https://x/1' }]] },
  });
  assert.match(calls[0].url, /\/sendMessage$/);
  const body = typeof calls[0].body === 'string' ? JSON.parse(calls[0].body) : calls[0].body;
  assert.equal(body.chat_id, -1001234567890);
  assert.equal(body.text, '<b>привет</b>');
  assert.equal(body.parse_mode, 'HTML');
  assert.equal(body.disable_web_page_preview, true);
  assert.equal(body.reply_markup.inline_keyboard[0][0].url, 'https://x/1');
});

await test('неверный токен объясняется по-человечески', async () => {
  const { requester } = capturingRequester({ status: 401, body: JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }) });
  const client = new TelegramClient({ token: TOKEN, requester });
  await assert.rejects(() => client.getMe(), e => {
    assert.ok(e instanceof TelegramError);
    assert.equal(e.retryable, false);
    assert.match(e.message, /Токен бота недействителен/);
    assert.match(e.message, /BotFather/);
    return true;
  });
  assert.equal(describeTelegramError(403, { description: 'Forbidden: bot was blocked by the user' }).retryable, false);
  assert.match(describeTelegramError(403, { description: 'Forbidden: bot was blocked by the user' }).text, /Разблокировать/);
  assert.equal(describeTelegramError(400, { description: 'Bad Request: chat not found' }).retryable, false);
  assert.equal(describeTelegramError(429, { parameters: { retry_after: 30 } }).retryAfter, 30);
  assert.equal(describeTelegramError(500, {}).retryable, true);
  assert.match(describeTelegramError(409, { description: 'Conflict: can\'t use getUpdates method while webhook is active' }).text, /webhook/);
});

await test('токен вырезается из текста ошибки', async () => {
  const { requester } = capturingRequester({
    status: 400,
    body: JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: weird ' + TOKEN }),
  });
  const client = new TelegramClient({ token: TOKEN, requester });
  await assert.rejects(() => client.getMe(), e => {
    assert.ok(!e.message.includes(TOKEN), 'токен утёк в текст ошибки: ' + e.message);
    assert.match(e.message, /\*\*\*/);
    return true;
  });
});

await test('сетевые ошибки переводятся в понятные слова', () => {
  assert.match(describeNetworkError({ code: 'ETIMEDOUT' }), /провайдер закрывает доступ|VPN/);
  assert.match(describeNetworkError({ code: 'ECONNREFUSED' }), /прокси|VPN/i);
  assert.match(describeNetworkError({ code: 'ENOTFOUND' }), /DNS/);
  assert.match(describeNetworkError({ code: 'ECONNRESET' }), /оборвалось/);
  assert.match(describeNetworkError({ code: 'SELF_SIGNED_CERT_IN_CHAIN' }), /подменяют/);
  assert.match(describeNetworkError(new ProxyError('Прокси не ответил')), /Прокси не ответил/);
});

await test('getUpdates запрашивает последние события без подтверждения', async () => {
  const { calls, requester } = capturingRequester({ status: 200, body: JSON.stringify({ ok: true, result: [] }) });
  const client = new TelegramClient({ token: TOKEN, requester });
  await client.getUpdates({ limit: 100, timeout: 0 });
  const body = typeof calls[0].body === 'string' ? JSON.parse(calls[0].body) : calls[0].body;
  assert.equal(body.limit, 100);
  assert.equal(body.timeout, 0);
  assert.equal(body.offset, undefined);
});

await test('клиент отказывается отправлять токен по открытому http не на localhost', () => {
  assert.throws(() => new TelegramClient({ token: TOKEN, baseUrl: 'http://api.telegram.org' }), /только по https/);
  assert.doesNotThrow(() => new TelegramClient({ token: TOKEN, baseUrl: 'http://127.0.0.1:1234' }));
});

await test('токен чистится и проверяется на формат', () => {
  assert.equal(cleanToken('  123456789:abc\n'), '123456789:abc');
  assert.equal(looksLikeToken(TOKEN), true);
  assert.equal(looksLikeToken('AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'), false, 'без номера бота — не токен');
  assert.equal(looksLikeToken('короткий'), false);
  assert.equal(maskToken(TOKEN), '…Dsaw');
});

// ── прокси ────────────────────────────────────────────────────────────────────
await test('адрес прокси разбирается в понятную структуру', () => {
  assert.deepEqual(parseProxy('127.0.0.1:10809'), { protocol: 'http', host: '127.0.0.1', port: 10809, auth: null });
  assert.deepEqual(parseProxy('http://10.0.0.5:3128'), { protocol: 'http', host: '10.0.0.5', port: 3128, auth: null });
  const s = parseProxy('socks5://user:pa%40ss@127.0.0.1:10808');
  assert.deepEqual({ protocol: s.protocol, port: s.port, user: s.auth.user, pass: s.auth.pass }, {
    protocol: 'socks5', port: 10808, user: 'user', pass: 'pa@ss',
  });
  assert.equal(parseProxy(''), null);
  assert.equal(parseProxy(null), null);
  assert.throws(() => parseProxy('https://127.0.0.1:10809'), /Поддерживаются прокси http/);
  assert.equal(describeProxy(parseProxy('socks5://127.0.0.1:10808')), 'socks5://127.0.0.1:10808');
  assert.equal(describeProxy(parseProxy('http://user:secret@127.0.0.1:10809')), 'http://user@127.0.0.1:10809');
});

// ── разбор обновлений Telegram ────────────────────────────────────────────────
await test('из сообщения боту достаётся личный чат', () => {
  const c = candidateFromUpdate({
    update_id: 1,
    message: {
      message_id: 5,
      date: 100,
      chat: { id: 555, type: 'private', first_name: 'Иван', last_name: 'Петров', username: 'ivan' },
      text: 'привет',
    },
  });
  assert.deepEqual({ kind: c.kind, id: c.id, title: c.title, username: c.username }, {
    kind: 'user', id: 555, title: 'Иван Петров', username: 'ivan',
  });
});

await test('групповой чат отличается от личного и сохраняет отрицательный id', () => {
  const c = candidateFromUpdate({
    message: { date: 7, chat: { id: -1009876543210, type: 'supergroup', title: 'Дорожники' } },
  });
  assert.equal(c.kind, 'chat');
  assert.equal(c.id, -1009876543210);
  assert.equal(c.title, 'Дорожники');
});

await test('пост в канале и добавление бота в чат тоже дают кандидата', () => {
  const post = candidateFromUpdate({ channel_post: { date: 3, chat: { id: -100777, type: 'channel', title: 'Новости' } } });
  assert.equal(post.kind, 'chat');
  assert.equal(post.title, 'Новости');
  const added = candidateFromUpdate({ my_chat_member: { date: 4, chat: { id: -100555, type: 'group', title: 'Отдел' } } });
  assert.equal(added.id, -100555);
  assert.equal(candidateFromUpdate({ update_id: 9 }), null);
  assert.equal(candidateFromUpdate(null), null);
});

// ── сценарии уведомлений ──────────────────────────────────────────────────────
function makeHarness({ meError, sendError, updates, proxyError } = {}) {
  const files = {};
  const cycles = [];
  let clock = new Date(2026, 11, 13, 10, 0, 0).getTime();
  let snapshot = null;
  let pendingError = sendError || null;
  const sends = [];
  const created = [];
  const clientFactory = (token, proxy) => {
    const client = {
      token,
      proxy,
      async getMe() {
        if (meError) throw meError;
        return { id: 424242, first_name: 'Тест-бот', username: 'test_bot' };
      },
      async getUpdates() {
        if (proxyError) throw proxyError;
        return updates || [];
      },
      async sendMessage(params) {
        sends.push(params);
        if (pendingError) {
          const e = pendingError;
          pendingError = null;
          throw e;
        }
        return { ok: true, result: { message_id: sends.length } };
      },
    };
    created.push(client);
    return client;
  };
  const alerts = new Alerts({
    load: name => (name in files ? JSON.parse(JSON.stringify(files[name])) : null),
    save: (name, value) => { files[name] = JSON.parse(JSON.stringify(value)); },
    clientFactory,
    log: () => {},
    onEvent: st => cycles.push(st),
    now: () => clock,
    sleep: async ms => { clock += Math.max(1, ms); },
    getSnapshot: () => snapshot,
  });
  return {
    alerts,
    files,
    sends,
    created,
    cycles,
    get clock() { return clock; },
    advance(ms) { clock += ms; },
    setSnapshot(s) { snapshot = s; },
    failNext(e) { pendingError = e; },
  };
}

const SNAP = {
  keyword: 'ремонт автомобильных дорог',
  matched: 2,
  items: [
    { num: 'A1', object: 'Ремонт дороги', deadline: '20.12.2026', link: 'https://x/1', price: 1000 },
    { num: 'A2', object: 'Ремонт моста', deadline: '21.12.2026', link: 'https://x/2', price: 2000 },
  ],
};

await test('подключение бота сохраняет имя и не показывает токен наружу', async () => {
  const h = makeHarness();
  const r = await h.alerts.connect(TOKEN);
  assert.equal(r.status.hasToken, true);
  assert.equal(r.status.bot.username, 'test_bot');
  const text = JSON.stringify(r.status);
  assert.ok(!text.includes(TOKEN), 'токен утёк в статус');
  assert.equal(h.alerts.config.token, TOKEN);
});

await test('плохой токен не сохраняется и объясняет причину', async () => {
  const h = makeHarness({ meError: new TelegramError('Токен бота недействителен.', { status: 401 }) });
  await assert.rejects(() => h.alerts.connect(TOKEN), /недействителен/);
  assert.equal(h.alerts.config.token, '');
});

await test('мусор вместо токена отсекается до обращения к сети', async () => {
  const h = makeHarness();
  await assert.rejects(() => h.alerts.connect('https://t.me/kostroma_bot'), /не похоже на токен/);
  assert.equal(h.created.length, 0, 'в сеть ходить не должны');
});

await test('привязка чата ставит базовую линию — старые закупки не заваливают Telegram', async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  h.setSnapshot(SNAP);
  const r = await h.alerts.bind({ kind: 'user', id: 555, title: 'Иван' });
  assert.equal(r.ok, true);
  assert.equal(r.hello, true);
  assert.equal(h.sends.length, 1, 'должно уйти только приветствие');
  assert.equal(h.sends[0].chatId, 555);
  assert.equal(h.alerts.status().sentTotal, 2, 'обе текущие закупки помечены известными');
  assert.equal(h.alerts.status().enabled, true);
});

await test('новая закупка уходит в Telegram один раз', async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  h.setSnapshot(SNAP);
  await h.alerts.bind({ kind: 'user', id: 555, title: 'Иван' });
  h.sends.length = 0;

  const next = {
    ...SNAP,
    matched: 3,
    items: [...SNAP.items, { num: 'A3', object: 'Ремонт тротуара', deadline: '22.12.2026', link: 'https://x/3', price: 3000 }],
  };
  h.setSnapshot(next);
  const r = await h.alerts.runCycle(next);
  assert.equal(r.sent, 1);
  assert.equal(h.sends.length, 1);
  assert.match(h.sends[0].text, /Ремонт тротуара/);
  assert.equal(h.sends[0].replyMarkup.inline_keyboard[0][0].url, 'https://x/3');

  const again = await h.alerts.runCycle(next);
  assert.equal(again.sent, 0, 'повторно то же сообщение уходить не должно');
  assert.equal(h.sends.length, 1);
});

await test('выключенные уведомления ничего не отправляют', async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  h.setSnapshot(SNAP);
  await h.alerts.bind({ kind: 'chat', id: -100500, title: 'Группа' });
  await h.alerts.setEnabled(false);
  h.sends.length = 0;
  const r = await h.alerts.runCycle({ ...SNAP, items: [...SNAP.items, { num: 'A9', object: 'x', deadline: '25.12.2026' }] });
  assert.equal(r.sent, 0);
  assert.equal(h.sends.length, 0);
});

await test('сетевой сбой кладёт закупку в очередь и повторяет позже', async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  h.setSnapshot(SNAP);
  await h.alerts.bind({ kind: 'user', id: 555, title: 'Иван' });
  h.sends.length = 0;
  h.failNext(new TelegramError('Telegram не ответил', { retryable: true }));

  const next = { ...SNAP, items: [...SNAP.items, { num: 'B1', object: 'Новая дорога', deadline: '24.12.2026', link: 'https://x/4' }] };
  h.setSnapshot(next);
  const r1 = await h.alerts.runCycle(next);
  assert.equal(r1.sent, 0);
  assert.equal(r1.failed, 1);
  assert.equal(h.alerts.status().queued, 1);
  assert.ok(h.alerts.status().lastError);

  h.advance(31_000); // прошло время повтора
  const r2 = await h.alerts.runCycle(next);
  assert.equal(r2.sent, 1, 'повтор должен пройти');
  assert.equal(h.alerts.status().queued, 0);
  assert.match(h.sends[h.sends.length - 1].text, /Новая дорога/);
});

await test('Telegram просит подождать — ждём ровно retry_after', async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  h.setSnapshot(SNAP);
  await h.alerts.bind({ kind: 'user', id: 555, title: 'Иван' });
  h.sends.length = 0;
  h.failNext(new TelegramError('Telegram ограничил частоту сообщений', { status: 429, retryable: true, retryAfter: 40 }));

  const next = { ...SNAP, items: [...SNAP.items, { num: 'R1', object: 'Лимит', deadline: '24.12.2026' }] };
  h.setSnapshot(next);
  await h.alerts.runCycle(next);
  assert.equal(h.alerts.status().queued, 1);

  h.advance(30_000); // прошло 30 с — ещё рано, назадок рассчитан на 40 с
  await h.alerts.runCycle(next);
  assert.equal(h.alerts.status().queued, 1, 'до retry_after повторять нельзя');

  h.advance(15_000);
  const r = await h.alerts.runCycle(next);
  assert.equal(r.sent, 1, 'после retry_after повтор должен пройти');
  assert.equal(h.alerts.status().queued, 0);
});

await test('очередь и свежая отправка не дублируют одну закупку', async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  h.setSnapshot(SNAP);
  await h.alerts.bind({ kind: 'user', id: 555, title: 'Иван' });
  h.sends.length = 0;
  // первая попытка не удалась — закупка в очереди
  h.failNext(new TelegramError('нет сети', { retryable: true }));
  const next = { ...SNAP, items: [...SNAP.items, { num: 'Q1', object: 'Очередь', deadline: '24.12.2026' }] };
  h.setSnapshot(next);
  await h.alerts.runCycle(next);
  assert.equal(h.alerts.status().queued, 1);
  h.sends.length = 0; // первая (неудачная) попытка уже зафиксирована
  // сеть починилась: повтор из очереди и «свежий» проход не должны дать два сообщения
  h.advance(31_000);
  const r = await h.alerts.runCycle(next);
  assert.equal(r.sent, 1);
  assert.equal(h.sends.length, 1);
  assert.equal(h.alerts.status().queued, 0);
});

await test('просроченная закупка не отправляется из очереди', async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  h.setSnapshot(SNAP);
  await h.alerts.bind({ kind: 'user', id: 555, title: 'Иван' });
  h.sends.length = 0;
  h.failNext(new TelegramError('нет сети', { retryable: true }));
  const soon = { ...SNAP, items: [...SNAP.items, { num: 'E1', object: 'Скоро закроется', deadline: '20.12.2026' }] };
  await h.alerts.runCycle(soon);
  assert.equal(h.alerts.status().queued, 1);
  h.advance(10 * 86_400_000); // прошло 10 дней, срок подачи истёк
  const r = await h.alerts.flushOnly();
  assert.equal(r.sent, 0);
  assert.equal(h.alerts.status().queued, 0);
});

await test('скрытая ИИ закупка не уходит из старой очереди и не шлётся из снимка', () => withNoAiEnv(async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  h.setSnapshot(SNAP);
  await h.alerts.bind({ kind: 'user', id: 555, title: 'Иван' });
  h.sends.length = 0;

  // Сначала режим рекомендаций: «не наша» уходит в очередь из-за сбоя сети.
  h.failNext(new TelegramError('нет сети', { retryable: true }));
  const drop = {
    num: 'D1', object: 'Не наша закупка', deadline: '24.12.2026', link: 'https://x/d1',
    ai: { relevant: false, confidence: 0.95, reason: 'не по теме', suggested: 'drop' },
  };
  const recommendSnap = { ...SNAP, ai: { enabled: true, mode: 'recommend' }, items: [...SNAP.items, drop] };
  h.setSnapshot(recommendSnap);
  const r1 = await h.alerts.runCycle(recommendSnap);
  assert.equal(r1.failed, 1);
  assert.equal(h.alerts.status().queued, 1);
  assert.match(h.sends[h.sends.length - 1].text, /ИИ: не наша/);

  // Перешли на фильтр: снимок уже без скрытой закупки, но очередь осталась.
  h.sends.length = 0;
  h.advance(31_000);
  const drop2 = {
    num: 'D2', object: 'Скрытая из снимка', deadline: '25.12.2026', link: 'https://x/d2',
    ai: { relevant: false, confidence: 0.95, reason: 'не по теме', suggested: 'drop' },
  };
  const hideSnap = {
    ...SNAP,
    matched: 2,
    ai: { enabled: true, mode: 'hide' },
    items: [...SNAP.items, drop2],
    hiddenByAi: [drop, drop2],
  };
  h.setSnapshot(hideSnap);
  const r2 = await h.alerts.runCycle(hideSnap);
  assert.equal(r2.sent, 0, 'скрытая из очереди не должна отправиться');
  assert.equal(h.sends.length, 0, 'скрытая в снимке тоже не должна попасть в Telegram');
  assert.equal(h.alerts.status().queued, 0);
  assert.equal(h.alerts.state.sent.D1, undefined, 'не помечаем отправленной: если ИИ вернёт закупку, она сможет прийти');
}));

await test('полный ИИ-отбор: скрытые не уходят в Telegram, а «наша» приходит с причиной ИИ', () => withNoAiEnv(async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  h.setSnapshot(SNAP);
  await h.alerts.bind({ kind: 'user', id: 555, title: 'Иван' });
  h.sends.length = 0;

  const keep = {
    num: 'N1', object: 'Новая автомобильная дорога', deadline: '24.12.2026', link: 'https://x/n1',
    ai: { relevant: true, confidence: 0.95, reason: 'ремонт дороги', suggested: 'keep', mode: 'full' },
  };
  const drop = {
    num: 'D9', object: 'Не наша закупка', deadline: '24.12.2026', link: 'https://x/d9',
    ai: { relevant: false, confidence: 0.95, reason: 'не наш профиль', suggested: 'drop', mode: 'full' },
    aiHiddenFrom: 'items',
  };
  const fullSnap = {
    ...SNAP, matched: 1, ai: { enabled: true, mode: 'full' },
    items: [keep], hiddenByAi: [drop],
  };
  h.setSnapshot(fullSnap);
  assert.deepEqual(h.alerts.visibleForTelegram([keep, drop], fullSnap).map(x => x.num), ['N1']);

  const r = await h.alerts.runCycle(fullSnap);
  assert.equal(r.sent, 1);
  assert.equal(h.sends.length, 1);
  assert.match(h.sends[0].text, /Новая автомобильная дорога/);
  assert.match(h.sends[0].text, /ИИ: наша \(95%\) — ремонт дороги/);
  assert.doesNotMatch(h.sends[0].text, /Не наша закупка/);
}));

await test('очередь чистится по hiddenByAi, даже если у закупки в очереди ещё нет метки ИИ', () => withNoAiEnv(async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  h.setSnapshot(SNAP);
  await h.alerts.bind({ kind: 'user', id: 555, title: 'Иван' });
  h.sends.length = 0;

  // Закупка попала в очередь, когда ИИ её ещё не оценил (лимит или ошибка API).
  h.failNext(new TelegramError('нет сети', { retryable: true }));
  const queued = { num: 'Q1', object: 'Без метки ИИ', deadline: '24.12.2026', link: 'https://x/q1' };
  const recommendSnap = { ...SNAP, ai: { enabled: true, mode: 'recommend' }, items: [...SNAP.items, queued] };
  h.setSnapshot(recommendSnap);
  const r1 = await h.alerts.runCycle(recommendSnap);
  assert.equal(r1.failed, 1);
  assert.equal(h.alerts.status().queued, 1);
  assert.equal(h.alerts.state.queue[0].item.ai, undefined);

  // Новый снимок уже скрыл её: в hiddenByAi она есть, а в items — нет.
  h.sends.length = 0;
  h.advance(31_000);
  const hidden = {
    ...queued,
    ai: { relevant: false, confidence: 0.95, reason: 'не по теме', suggested: 'drop' },
    aiHiddenFrom: 'items',
  };
  const hideSnap = {
    ...SNAP,
    matched: 2,
    ai: { enabled: true, mode: 'hide' },
    items: [...SNAP.items],
    hiddenByAi: [hidden],
  };
  h.setSnapshot(hideSnap);
  const r2 = await h.alerts.runCycle(hideSnap);
  assert.equal(r2.sent, 0, 'закупка из старой очереди не должна отправиться');
  assert.equal(h.sends.length, 0);
  assert.equal(h.alerts.status().queued, 0);
  assert.equal(h.alerts.state.sent.Q1, undefined);
}));

await test('старый рекомендательный снимок: при включённом фильтре Telegram-список скрывает «не наша»', () => withAiHideEnv(async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  h.setSnapshot(SNAP);
  await h.alerts.bind({ kind: 'user', id: 555, title: 'Иван' });
  h.sends.length = 0;

  const keep = { ...SNAP.items[0], ai: { relevant: true, confidence: 0.95, reason: 'по теме', suggested: 'keep' } };
  const drop = {
    num: 'X1', object: 'Не наша закупка', deadline: '24.12.2026', link: 'https://x/x1',
    ai: { relevant: false, confidence: 0.95, reason: 'не по теме', suggested: 'drop' },
  };
  // Снимок ещё в старом режиме рекомендаций; настройки уже hide.
  const oldSnap = { ...SNAP, ai: { enabled: true, mode: 'recommend' }, items: [keep, drop] };
  h.setSnapshot(oldSnap);
  assert.deepEqual(h.alerts.visibleForTelegram(oldSnap.items, oldSnap).map(x => x.num), ['A1']);

  const r = await h.alerts.sendList(oldSnap.items, { keyword: oldSnap.keyword });
  assert.equal(r.count, 1);
  assert.equal(h.sends.length, 2, 'шапка + одна карточка');
  assert.match(h.sends[0].text, /В списке 1 закупка/);
  assert.match(h.sends[1].text, /Ремонт дороги/);
  assert.doesNotMatch(h.sends[0].text + h.sends[1].text, /Не наша закупка/);
  assert.doesNotMatch(h.sends[0].text + h.sends[1].text, /ИИ: не наша/);
  assert.deepEqual(h.sends[1].replyMarkup.inline_keyboard[0], [{ text: '💬 Задать вопрос', callback_data: 'ask:A1' }]);
}));

await test('сообщения не уходят пачкой: между отправками держится пауза', async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  h.setSnapshot(SNAP);
  await h.alerts.bind({ kind: 'user', id: 555, title: 'Иван' });
  const t0 = h.clock;
  await h.alerts.test();
  await h.alerts.test();
  await h.alerts.test();
  const spent = h.clock - t0;
  assert.ok(spent >= 2 * 1100, 'три сообщения подряд должны занять минимум 2,2 с, а заняли ' + spent + ' мс');
});

await test('смена поиска не тащит очередь и не заваливает чат старыми закупками', async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  h.setSnapshot(SNAP);
  await h.alerts.bind({ kind: 'user', id: 555, title: 'Иван' });
  h.failNext(new TelegramError('нет сети', { retryable: true }));
  await h.alerts.runCycle({ ...SNAP, items: [...SNAP.items, { num: 'K1', object: 'Старая тема', deadline: '24.12.2026' }] });
  assert.equal(h.alerts.status().queued, 1);

  const other = { keyword: 'щебень', matched: 1, items: [{ num: 'K2', object: 'Щебень', deadline: '25.12.2026' }] };
  h.setSnapshot(other);
  h.sends.length = 0;
  const r = await h.alerts.runCycle(other);
  assert.equal(r.baseline, true, 'новый поиск принимается за базовую линию');
  assert.equal(r.sent, 0, 'старые закупки нового поиска не шлём пачкой');
  assert.equal(h.alerts.status().queued, 0, 'очередь прошлой темы должна очищаться');
  assert.equal(h.sends.length, 0);
  assert.equal(h.alerts.status().sentTotal, 3, 'все текущие закупки нового поиска помечены известными');

  // а следующая новая закупка уже приходит
  const next = { ...other, items: [...other.items, { num: 'K3', object: 'Новый щебень', deadline: '26.12.2026' }] };
  h.setSnapshot(next);
  const r2 = await h.alerts.runCycle(next);
  assert.equal(r2.sent, 1);
  assert.match(h.sends[0].text, /Новый щебень/);
});

await test('первый цикл после перехода на три темы — базовая линия, без пачки сообщений', async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  h.setSnapshot(SNAP);
  await h.alerts.bind({ kind: 'user', id: 555, title: 'Иван' });
  h.sends.length = 0;
  // так выглядело состояние до обновления: lastSearchKey ещё не было
  delete h.alerts.state.lastSearchKey;
  const topics = {
    keyword: 'Дороги, Благоустройство, Зимнее содержание',
    searchKey: 'topics',
    search: { mode: 'topics', topics: ['roads', 'improvement', 'winter'] },
    matched: 2,
    items: [
      { num: 'T1', object: 'Благоустройство парка', regionTitle: 'Ярославская область', topicTitles: ['Благоустройство'], deadline: '23.12.2026' },
      { num: 'T2', object: 'Расчистка снега', regionTitle: 'Ивановская область', topicTitles: ['Зимнее содержание'], deadline: '24.12.2026' },
    ],
  };
  h.setSnapshot(topics);
  const r = await h.alerts.runCycle(topics);
  assert.equal(r.baseline, true);
  assert.equal(r.sent, 0);
  assert.equal(h.sends.length, 0, 'старые закупки трёх тем не должны прийти пачкой');
  assert.equal(h.alerts.status().lastSearchKey, 'topics');
  // следующая новая — приходит
  const next = { ...topics, items: [...topics.items, { num: 'T3', object: 'Новый тротуар', regionTitle: 'Костромская область', topicTitles: ['Благоустройство'], deadline: '25.12.2026' }] };
  h.setSnapshot(next);
  const r2 = await h.alerts.runCycle(next);
  assert.equal(r2.sent, 1);
  assert.match(h.sends[0].text, /Новый тротуар/);
});

await test('ошибка «бот заблокирован» не съедает уведомление и видна на странице', async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  h.setSnapshot(SNAP);
  await h.alerts.bind({ kind: 'user', id: 555, title: 'Иван' });
  h.sends.length = 0;
  h.failNext(new TelegramError('Вы заблокировали бота, поэтому он не может писать.', { status: 403, retryable: false }));

  const next = { ...SNAP, items: [...SNAP.items, { num: 'C1', object: 'Мост', deadline: '24.12.2026' }] };
  h.setSnapshot(next);
  const r = await h.alerts.runCycle(next);
  assert.equal(r.failed, 1);
  assert.ok(r.error, 'ошибка должна быть видна на странице');
  assert.equal(h.alerts.status().queued, 0);
  assert.match(h.alerts.status().lastError, /заблокировали/);
  assert.equal(h.alerts.status().sentTotal, 2, 'закупка не должна считаться отправленной');
});

await test('закупка с истёкшим сроком не уходит в Telegram', async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  h.setSnapshot(SNAP);
  await h.alerts.bind({ kind: 'user', id: 555, title: 'Иван' });
  h.sends.length = 0;
  const stale = { ...SNAP, items: [{ num: 'D1', object: 'Старая дорога', deadline: '01.01.2026' }] };
  h.setSnapshot(stale);
  const r = await h.alerts.runCycle(stale);
  assert.equal(r.sent, 0);
  assert.equal(h.sends.length, 0);
});

await test('смена токена сбрасывает привязку к чату (другой бот — другие чаты)', async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  h.setSnapshot(SNAP);
  await h.alerts.bind({ kind: 'user', id: 555, title: 'Иван' });
  assert.ok(h.alerts.config.target);
  await h.alerts.connect('987654321:' + 'B'.repeat(35));
  assert.equal(h.alerts.config.target, null);
  assert.equal(h.alerts.status().configured, false);
});

await test('«найти чат» разбирает сообщения боту и не выдумывает чаты', async () => {
  const h = makeHarness({
    updates: [{
      update_id: 1,
      message: { message_id: 1, date: 1000, chat: { id: 42, type: 'private', first_name: 'Пётр' }, text: 'привет' },
    }],
  });
  await h.alerts.connect(TOKEN);
  const list = await h.alerts.discover();
  assert.equal(list.length, 1);
  assert.equal(list[0].kind, 'user');
  assert.equal(list[0].id, 42);
});

await test('если Telegram недоступен, «найти чат» объясняет причину', async () => {
  const h = makeHarness({ proxyError: new TelegramError('Не удалось соединиться с api.telegram.org (соединение не устанавливается). Включите VPN и укажите прокси.') });
  await h.alerts.connect(TOKEN);
  await assert.rejects(() => h.alerts.discover(), /api\.telegram\.org/);
});

await test('привязка до первого сканирования не заваливает Telegram старыми закупками', async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  h.setSnapshot(null); // сервер ещё не закончил первое сканирование
  await h.alerts.bind({ kind: 'user', id: 555, title: 'Иван' });
  h.sends.length = 0;
  // первое сканирование: в списке сразу две «старые» закупки
  const r = await h.alerts.runCycle(SNAP);
  assert.equal(r.sent, 0, 'по уже существующим закупкам писать не должны');
  assert.equal(h.sends.length, 0);
  assert.equal(h.alerts.status().baselineAt != null, true);
  // а следующая новая — уже уходит
  const next = { ...SNAP, items: [...SNAP.items, { num: 'N1', object: 'Новый мост', deadline: '26.12.2026' }] };
  const r2 = await h.alerts.runCycle(next);
  assert.equal(r2.sent, 1);
  assert.match(h.sends[0].text, /Новый мост/);
});

await test('статус всегда отдаёт «выключено» вместо ошибок при пустой настройке', () => {
  const h = makeHarness();
  const st = h.alerts.status();
  assert.equal(st.configured, false);
  assert.equal(st.hasToken, false);
  assert.equal(st.enabled, false);
  assert.equal(st.sentTotal, 0);
  assert.equal(st.proxy.configured, false);
  assert.equal(st.proxy.label, 'напрямую');
});

await test('тест-сообщение не помечает закупки отправленными', async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  h.setSnapshot(SNAP);
  await h.alerts.bind({ kind: 'user', id: 555, title: 'Иван' });
  h.sends.length = 0;
  const before = h.alerts.status().sentTotal;
  await h.alerts.test();
  assert.equal(h.sends.length, 1);
  assert.match(h.sends[0].text, /Проверка связи/);
  assert.equal(h.alerts.status().sentTotal, before);
});

await test('прокси из настроек сохраняется, проверяется и попадает в клиент', async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN, 'socks5://127.0.0.1:10808');
  assert.equal(h.alerts.status().proxy.configured, true);
  assert.equal(h.alerts.status().proxy.label, 'socks5://127.0.0.1:10808');
  assert.equal(h.alerts.status().proxy.source, 'config');
  // клиент получает уже разобранный прокси, а не строку
  assert.equal(h.created[h.created.length - 1].proxy.protocol, 'socks5');
  assert.equal(h.created[h.created.length - 1].proxy.port, 10808);

  await assert.rejects(() => h.alerts.setProxy('https://127.0.0.1:10809'), /Поддерживаются прокси http/);

  const cleared = await h.alerts.setProxy('');
  assert.equal(cleared.status.proxy.configured, false);
  assert.equal(cleared.status.proxy.label, 'напрямую');
});

await test('прокси можно задать переменной окружения', async () => {
  const h = makeHarness();
  process.env.TELEGRAM_PROXY = 'http://127.0.0.1:10809';
  try {
    const st = h.alerts.status();
    assert.equal(st.proxy.configured, true);
    assert.equal(st.proxy.source, 'env');
    assert.equal(st.proxy.value, '', 'в поле страницы остаётся пусто — прокси из окружения');
  } finally {
    delete process.env.TELEGRAM_PROXY;
  }
});

await test('фабрика по умолчанию действительно передаёт прокси в клиент', () => {
  // именно эту связку ломал прошлый баг: прокси сохранялся, но клиент ходил напрямую
  const files = {
    'telegram.json': { token: TOKEN, proxy: 'socks5://127.0.0.1:10808', enabled: false },
  };
  const alerts = new Alerts({
    load: name => (name in files ? JSON.parse(JSON.stringify(files[name])) : null),
    save: () => {},
    log: () => {},
  });
  const client = alerts.client;
  assert.equal(client.proxy.protocol, 'socks5');
  assert.equal(client.proxy.host, '127.0.0.1');
  assert.equal(client.proxy.port, 10808);
});

await test('«забыть бота» стирает токен, чат и прокси', async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN, 'http://127.0.0.1:10809');
  await h.alerts.bind({ kind: 'user', id: 555, title: 'Иван' });
  const r = await h.alerts.forget();
  assert.equal(r.status.hasToken, false);
  assert.equal(r.status.target, null);
  assert.equal(r.status.proxy.configured, false);
  assert.equal(h.files['telegram.json'].token, '');
});

await test('ответ на команду уходит туда, откуда спросили, и не трогает журнал отправленного', async () => {
  const h = makeHarness();
  await h.alerts.connect(TOKEN);
  h.setSnapshot(SNAP);
  await h.alerts.bind({ kind: 'user', id: 555, title: 'Иван' });
  h.sends.length = 0;
  const before = h.alerts.status().sentTotal;

  await h.alerts.sendTo(555, { text: 'список закупок' });
  assert.equal(h.sends.length, 1);
  assert.equal(h.sends[0].chatId, 555);
  assert.equal(h.sends[0].text, 'список закупок');
  assert.equal(h.alerts.status().sentTotal, before, 'ответ на команду не помечает закупки отправленными');

  await assert.rejects(() => h.alerts.sendTo(0, { text: 'некуда' }), /чат/i);
});

// ── вопрос по закупке: кнопка, приглашение, распознавание ответа ───────────────
await test('кнопка вопроса несёт номер закупки в callback_data и разбирается обратно', () => {
  assert.equal(askCallbackData('0171200001926006195'), 'ask:0171200001926006195');
  assert.deepEqual(parseAskCallbackData('ask:0171200001926006195'), { num: '0171200001926006195' });
  assert.equal(parseAskCallbackData('reg:list:all'), null);
  assert.equal(parseAskCallbackData('ask:'), null);
  assert.equal(parseAskCallbackData('ask:../../etc'), null);
  assert.equal(askCallbackData(''), '');
  assert.ok(Buffer.byteLength(askCallbackData('0'.repeat(60))) <= 64, 'callback_data влезает в лимит Telegram 64 байта');
});

await test('приглашение написать вопрос: номер, объект, заказчик и force_reply с упоминанием', () => {
  const item = { num: '0171200001926006195', object: 'Ремонт <дороги>', customer: 'ОГКУ «Костромаавтодор»' };
  const msg = buildAskPrompt({ item, user: { id: 5777205844, username: 'owner' } });
  assert.ok(msg.text.startsWith('<b>Вопрос по закупке № 0171200001926006195</b>\n<b>Объект</b>'), 'заголовок и номер — одной полной строкой, без эмодзи и сокращений');
  assert.doesNotMatch(msg.text, /💬 Вопрос по закупке/);
  assert.doesNotMatch(msg.text, /№ закупки:/, 'номер уже в заголовке и не дублируется ниже');
  assert.match(msg.text, /Ремонт &lt;дороги&gt;/);
  assert.match(msg.text, /ОГКУ «Костромаавтодор»/);
  assert.match(msg.text, /@owner, напишите/);
  assert.match(msg.text, /ответом на это сообщение/);
  assert.deepEqual(msg.replyMarkup, { force_reply: true, selective: true, input_field_placeholder: 'Ваш вопрос по закупке…' });
  assert.ok(validateTelegramHtml(msg.text).ok, validateTelegramHtml(msg.text).errors.join('; '));
  // без username упоминаем ссылкой tg://user — selective тоже сработает
  const noUser = buildAskPrompt({ num: '1', user: { id: 5777205844, first_name: 'Павел' } });
  assert.match(noUser.text, /<a href="tg:\/\/user\?id=5777205844">Павел<\/a>, напишите/);
  assert.ok(validateTelegramHtml(noUser.text).ok);
  // без снимка приглашение всё равно содержит номер
  const onlyNum = buildAskPrompt({ num: '0171200001926006195' });
  assert.ok(onlyNum.text.startsWith('<b>Вопрос по закупке № 0171200001926006195</b>\nНапишите'), 'без снимка заголовок всё равно полный, с номером');
  assert.match(onlyNum.text, /\nНапишите, что хотите узнать по этой закупке/);
  assert.doesNotMatch(onlyNum.text, /<b>Объект<\/b>/, 'без снимка нет выдуманных полей');
});

await test('ответом на приглашение считается только сообщение бота с маркером вопроса', () => {
  const prompt = { from: { id: 555, is_bot: true }, text: '💬 Вопрос по закупке\n№ закупки: 0171200001926006195\n@owner, напишите, что хотите узнать по этой закупке, ответом на это сообщение — я разберу её и отвечу здесь же.' };
  assert.equal(isAskPromptMessage(prompt), true, 'прежнее приглашение с 💬 тоже распознаётся');
  assert.equal(isAskPromptMessage({ ...prompt, text: prompt.text.replace('💬 ', '') }), true, 'приглашение без 💬 распознаётся');
  const fresh = { ...prompt, text: 'Вопрос по закупке № 0171200001926006195\n@owner, напишите, что хотите узнать по этой закупке, ответом на это сообщение — я разберу её и отвечу здесь же.' };
  assert.equal(isAskPromptMessage(fresh), true, 'новое приглашение с номером в первой строке распознаётся');
  assert.equal(isAskPromptMessage({ ...prompt, from: { id: 5777205844, is_bot: false } }), false, 'сообщение человека не приглашение');
  assert.equal(isAskPromptMessage({ from: { id: 555, is_bot: true }, text: 'Новая закупка' }), false);
  assert.equal(isAskPromptMessage(undefined), false);
  assert.equal(isAskPromptMessage(null), false);
});

// ── расстояние от Костромы в карточках закупок ────────────────────────────────
const distanceItem = {
  num: 'D1', region: 'yaroslavl', regionTitle: 'Ярославская область',
  object: 'Ремонт дороги', customer: 'Заказчик', price: 1000, deadline: '31.12.2026',
  distanceKm: 120, distancePlace: 'Поречье-Рыбное', distanceBasis: 'locality',
};

await test('карточка новой закупки показывает расстояние от Костромы', () => {
  const now = new Date(2026, 11, 13, 10, 0, 0).getTime();
  const msg = buildPurchaseMessage(distanceItem, { now });
  assert.match(msg.text, /<b>Расстояние от Костромы<\/b>\n≈ 120 км по прямой · Поречье-Рыбное/);
  assert.ok(validateTelegramHtml(msg.text).ok, validateTelegramHtml(msg.text).errors.join('; '));
  // Без distanceKm (место не опознано) блока расстояния нет.
  const noDist = buildPurchaseMessage({ ...distanceItem, distanceKm: undefined }, { now });
  assert.doesNotMatch(noDist.text, /Расстояние от Костромы/);
});

await test('расстояние до района и центра области подписано ориентиром', () => {
  const now = new Date(2026, 11, 13, 10, 0, 0).getTime();
  const district = buildPurchaseMessage({ ...distanceItem, distanceKm: 170, distancePlace: 'Новый Некоуз', distanceBasis: 'district' }, { now });
  assert.match(district.text, /≈ 170 км по прямой · ориентир — центр района \(Новый Некоуз\)/);
  const region = buildPurchaseMessage({ ...distanceItem, distanceKm: 65, distancePlace: 'Ярославль', distanceBasis: 'region' }, { now });
  assert.match(region.text, /≈ 65 км по прямой · ориентир — центр области \(Ярославль\)/);
});

await test('расстояние показывается в карточке списка и в приглашении вопроса', () => {
  const now = new Date(2026, 11, 13, 10, 0, 0).getTime();
  const list = buildListMessages([distanceItem], { now });
  assert.ok(list.length >= 2, 'шапка и карточка закупки');
  assert.match(list[1].text, /≈ 120 км от Костромы по прямой · Поречье-Рыбное/);
  const prompt = buildAskPrompt({ item: distanceItem, user: { id: 1, username: 'owner' } });
  assert.match(prompt.text, /≈ 120 км от Костромы по прямой · Поречье-Рыбное/);
  assert.ok(validateTelegramHtml(prompt.text).ok, validateTelegramHtml(prompt.text).errors.join('; '));
  // Без координат в приглашении расстояния нет.
  const plain = buildAskPrompt({ item: { ...distanceItem, distanceKm: undefined }, user: { id: 1, username: 'owner' } });
  assert.doesNotMatch(plain.text, /от Костромы/);
});

// ── итог ──────────────────────────────────────────────────────────────────────
if (failed) {
  console.log(`\nПРОВАЛЕНО: ${failed} из ${passed + failed}`);
  process.exit(1);
}
console.log(`\nOK: ${passed} проверок уведомлений в Telegram`);
