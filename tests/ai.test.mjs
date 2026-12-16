// Проверки ИИ-проверки закупок (DeepSeek) без выхода в сеть.
// Запуск: node tests/ai.test.mjs
import assert from 'node:assert/strict';
import {
  aiConfig, suggestedFrom, parseAiResults, buildAiMessages, runAiRecommendations,
  AI_PROMPT_VERSION, AI_CACHE_FILE,
} from '../lib/ai.mjs';
import { buildPurchaseMessage, buildListMessages, buildStatusMessage } from '../lib/notify.mjs';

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

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
const KEY = 'sk-test-key-123456';
const API_KEY = aiConfig({ DEEPSEEK_API_KEY: KEY });

function cfg(extra = {}) {
  return aiConfig({ DEEPSEEK_API_KEY: KEY, ...extra });
}

function cfgRecommend(extra = {}) {
  return cfg({ AI_FILTER: 'recommend', ...extra });
}

function cacheStore(initial = null) {
  let value = initial ? JSON.parse(JSON.stringify(initial)) : null;
  return {
    load: () => (value ? JSON.parse(JSON.stringify(value)) : null),
    save: v => { value = JSON.parse(JSON.stringify(v)); },
    get value() { return value ? JSON.parse(JSON.stringify(value)) : null; },
  };
}

function extractItems(bodyString) {
  const body = JSON.parse(bodyString);
  const user = body.messages.find(m => m.role === 'user').content;
  const line = user.split('\n').find(l => l.startsWith('['));
  if (!line) throw new Error('в запросе нет строки с закупками');
  return { body, items: JSON.parse(line) };
}

function fakeFetch(responder) {
  const fn = async (url, opts) => {
    const { body, items } = extractItems(opts.body);
    fn.calls.push({ url, headers: opts.headers, body, items });
    return responder({ body, items, callIndex: fn.calls.length - 1, calls: fn.calls });
  };
  fn.calls = [];
  return fn;
}

function contentResponse(content, usage = {}) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      model: 'deepseek-flash',
      choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage,
    }),
  };
}

function okResults(results, usage = {}) {
  return contentResponse(JSON.stringify({ results }), usage);
}

function httpError(status, body = '') {
  return { ok: false, status, text: async () => body };
}

function resultsFor(items) {
  return items.map(it => {
    if (/Уборка помещений/.test(it.object)) {
      return { id: it.id, relevant: false, confidence: 0.9, reason: 'уборка помещений — не благоустройство' };
    }
    if (/Спорн/.test(it.object)) {
      return { id: it.id, relevant: true, confidence: 0.6, reason: 'смешанный случай — проверить' };
    }
    return { id: it.id, relevant: true, confidence: 0.95, reason: 'прямо по теме' };
  });
}

const ITEMS = [
  { num: 'A1', object: 'Ремонт дороги', customer: 'Заказчик 1', topics: ['roads'] },
  { num: 'A2', object: 'Уборка помещений', customer: 'Заказчик 2', topics: ['improvement'] },
];
const REVIEW = [
  { num: 'A3', object: 'Спорный объект', customer: 'Заказчик 3', topics: ['roads'] },
];

await test('конфигурация: ключ, запасное имя, режим, выключатель и ограничения', () => {
  const off = aiConfig({});
  assert.equal(off.enabled, false);
  assert.match(off.reason, /DEEPSEEK_API_KEY/);
  assert.equal(off.mode, 'hide');
  assert.equal(off.modeLabel, 'фильтр');

  const fallback = aiConfig({ deepseek_API: ' ' + KEY + ' ' });
  assert.equal(fallback.enabled, true);
  assert.equal(fallback.apiKey, KEY);
  assert.equal(fallback.keyName, 'deepseek_API');
  assert.equal(fallback.mode, 'hide');
  assert.equal(fallback.modeLabel, 'фильтр');
  assert.equal(fallback.model, 'deepseek-flash');
  assert.equal(fallback.baseUrl, 'https://api.deepseek.com');

  // Явный старый режим остаётся доступен для отката.
  const recommend = cfgRecommend();
  assert.equal(recommend.enabled, true);
  assert.equal(recommend.mode, 'recommend');
  assert.equal(recommend.modeLabel, 'рекомендации');

  assert.equal(cfg({ AI_FILTER: 'hide' }).mode, 'hide');
  assert.equal(cfg({ AI_FILTER: 'filter' }).mode, 'hide');
  assert.equal(cfg({ AI_FILTER: 'on' }).mode, 'hide');
  assert.equal(cfg({ AI_FILTER: 'recommend' }).mode, 'recommend');

  const disabled = aiConfig({ DEEPSEEK_API_KEY: KEY, AI_FILTER: 'off' });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.mode, 'off');
  assert.match(disabled.reason, /AI_FILTER/);

  const custom = aiConfig({
    DEEPSEEK_API_KEY: KEY,
    DEEPSEEK_MODEL: 'deepseek-v4-pro',
    DEEPSEEK_BASE_URL: 'https://example.test/v1///',
    AI_BATCH_SIZE: '99',
    AI_MAX_PER_CYCLE: '2',
    AI_TIMEOUT_MS: '1',
  });
  assert.equal(custom.model, 'deepseek-v4-pro');
  assert.equal(custom.baseUrl, 'https://example.test/v1');
  assert.equal(custom.batchSize, 12);
  assert.equal(custom.maxPerCycle, 2);
  assert.equal(custom.timeoutMs, 5000);
  assert.equal(custom.keyName, 'DEEPSEEK_API_KEY');

  // приоритет у правильного имени; запасное не должно перебивать
  const both = aiConfig({ DEEPSEEK_API_KEY: KEY, deepseek_API: 'sk-old-old-old' });
  assert.equal(both.apiKey, KEY);
  assert.equal(both.keyName, 'DEEPSEEK_API_KEY');
});

await test('порог рекомендаций: наша / проверить / не наша', () => {
  assert.equal(suggestedFrom(true, 0.95), 'keep');
  assert.equal(suggestedFrom(true, 0.85), 'keep');
  assert.equal(suggestedFrom(true, 0.84), 'check');
  assert.equal(suggestedFrom(false, 0.95), 'drop');
  assert.equal(suggestedFrom(false, 0.85), 'drop');
  assert.equal(suggestedFrom(false, 0.6), 'check');
  assert.equal(suggestedFrom(true, 95), 'keep');
  assert.equal(suggestedFrom(false, 0.9), 'drop');
  assert.equal(suggestedFrom(true, undefined), 'check');
});

await test('разбор JSON ИИ: id, уверенность, причина, лишние и неполные результаты', () => {
  const content = JSON.stringify({
    results: [
      { id: '1', relevant: true, confidence: '0.95', reason: '  Прямо   по теме  ' },
      { id: '2', relevant: 'false', confidence: 90, reason: 'не наша' },
      { id: '2', relevant: false, confidence: 0.9, reason: 'дубль' },
      { id: '3', relevant: false, confidence: 0.4, reason: '' },
      { id: '99', relevant: true, confidence: 0.9, reason: 'лишний' },
      { id: '1', relevant: 'maybe', confidence: 0.9, reason: 'невалидный дубль' },
    ],
  });
  const m = parseAiResults(content, ['1', '2', '3', '4']);
  assert.equal(m.size, 3);
  assert.deepEqual(m.get('1'), { relevant: true, confidence: 0.95, reason: 'Прямо по теме' });
  assert.deepEqual(m.get('2'), { relevant: false, confidence: 0.9, reason: 'дубль' });
  assert.equal(m.get('3').relevant, false);
  assert.equal(m.get('3').confidence, 0.4);
  assert.ok(m.get('3').reason.length > 0, 'пустая причина заменяется понятной');
  assert.equal(m.has('4'), false, 'отсутствующий id не придумывается');
  assert.equal(m.has('99'), false, 'лишний id игнорируется');

  assert.throws(() => parseAiResults('не json', ['1']));
  assert.throws(() => parseAiResults(JSON.stringify({ foo: [] }), ['1']));
  assert.equal(parseAiResults(JSON.stringify({ results: [] }), ['1']).size, 0);
});

await test('сообщения для модели: без ключа и без лишних полей', () => {
  const msgs = buildAiMessages([{ id: '1', object: 'Ремонт дороги', customer: 'Заказчик', topics: ['roads'], price: 123, link: 'https://x' }]);
  assert.equal(msgs.length, 2);
  assert.match(msgs[0].content, /json/i);
  const input = JSON.parse(msgs[1].content.split('\n').find(l => l.startsWith('[')));
  assert.deepEqual(input, [{ id: '1', object: 'Ремонт дороги', customer: 'Заказчик', topics: ['roads'] }]);
  assert.ok(!JSON.stringify(msgs).includes('price'));
  assert.ok(!JSON.stringify(msgs).includes('link'));
  assert.ok(!JSON.stringify(msgs).includes(KEY));
});

await test('без ключа ИИ не вызывается, правила и списки остаются как есть', async () => {
  const items = JSON.parse(JSON.stringify(ITEMS));
  const cache = cacheStore();
  let called = 0;
  const r = await runAiRecommendations({
    items,
    config: aiConfig({}),
    fetchImpl: async () => { called++; throw new Error('не должен вызываться'); },
    loadCache: cache.load,
    saveCache: cache.save,
    now: () => NOW,
  });
  assert.equal(called, 0);
  assert.equal(r.summary.enabled, false);
  assert.equal(r.summary.checked, 0);
  assert.match(r.summary.reason, /DEEPSEEK_API_KEY/);
  assert.deepEqual(r.summary.counts.items, { keep: 0, check: 0, drop: 0, unchecked: 2 });
  assert.equal(r.hiddenItems.length, 0, 'без ключа скрывать нечего');
  assert.equal(r.items.length, 2);
  assert.equal(items[0].ai, undefined);
  assert.equal(cache.value, null);
});

await test('свой запрос (/key) не оценивается тремя темами', async () => {
  const items = JSON.parse(JSON.stringify(ITEMS));
  let called = 0;
  const r = await runAiRecommendations({
    items,
    config: cfg(),
    context: { mode: 'custom' },
    fetchImpl: async () => { called++; throw new Error('не должен вызываться'); },
    loadCache: () => null,
    saveCache: () => {},
    now: () => NOW,
  });
  assert.equal(called, 0);
  assert.equal(r.summary.enabled, false);
  assert.match(r.summary.reason, /своему поисковому запросу/);
  assert.equal(r.hiddenItems.length, 0);
  assert.equal(r.items.length, 2);
  assert.equal(items[0].ai, undefined);
});

await test('проверка пачками: основной список и «на проверку», кэш и сводка', async () => {
  const items = JSON.parse(JSON.stringify(ITEMS));
  const review = JSON.parse(JSON.stringify(REVIEW));
  const cache = cacheStore();
  const fetchImpl = fakeFetch(({ items: batch }) => okResults(resultsFor(batch), { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }));
  const r = await runAiRecommendations({
    items,
    reviewItems: review,
    config: cfgRecommend({ AI_BATCH_SIZE: '2' }),
    fetchImpl,
    loadCache: cache.load,
    saveCache: cache.save,
    now: () => NOW,
  });

  assert.equal(fetchImpl.calls.length, 2, '3 закупки при пачке 2 — два запроса');
  assert.equal(fetchImpl.calls[0].url, 'https://api.deepseek.com/chat/completions');
  assert.equal(fetchImpl.calls[0].body.model, 'deepseek-flash');
  assert.deepEqual(fetchImpl.calls[0].body.thinking, { type: 'disabled' });
  assert.deepEqual(fetchImpl.calls[0].body.response_format, { type: 'json_object' });
  assert.equal(fetchImpl.calls[0].body.temperature, 0);
  assert.ok(!JSON.stringify(fetchImpl.calls[0].body).includes(KEY), 'ключ не уходит в тело запроса');
  assert.equal(fetchImpl.calls[0].headers.Authorization, 'Bearer ' + KEY);

  assert.equal(r.summary.enabled, true);
  assert.equal(r.summary.mode, 'recommend');
  assert.equal(r.summary.hidden, 0);
  assert.equal(r.hiddenItems.length, 0, 'в режиме рекомендаций ничего не скрывается');
  assert.deepEqual(r.items.map(x => x.num), ['A1', 'A2']);
  assert.deepEqual(r.reviewItems.map(x => x.num), ['A3']);
  assert.equal(r.summary.checked, 3);
  assert.equal(r.summary.newChecked, 3);
  assert.equal(r.summary.fromCache, 0);
  assert.equal(r.summary.apiCalls, 2);
  assert.equal(r.summary.usage.prompt_tokens, 200);
  assert.equal(r.summary.usage.completion_tokens, 40);
  assert.equal(r.summary.usage.total_tokens, 240);
  assert.deepEqual(r.summary.counts.items, { keep: 1, check: 0, drop: 1, unchecked: 0 });
  assert.deepEqual(r.summary.counts.review, { keep: 0, check: 1, drop: 0, unchecked: 0 });
  assert.deepEqual(r.summary.visibleCounts.items, { keep: 1, check: 0, drop: 1, unchecked: 0 });
  assert.deepEqual(r.summary.hiddenCounts, { items: 0, review: 0 });
  assert.equal(items[0].ai.suggested, 'keep');
  assert.equal(items[0].ai.source, 'api');
  assert.equal(items[0].ai.checkedAt, new Date(NOW).toISOString());
  assert.equal(items[0].ai.model, 'deepseek-flash');
  assert.equal(items[1].ai.suggested, 'drop');
  assert.equal(review[0].ai.suggested, 'check');
  assert.equal(r.summary.errors.length, 0);
  assert.equal(cache.value.entries.A1.relevant, true);
  assert.equal(cache.value.entries.A2.suggested, undefined, 'в кэше нет вычисляемого поля');
  assert.equal(cache.value.entries.A2.relevant, false);
  assert.equal(cache.value.entries.A3.relevant, true);
});

await test('повторный цикл берёт готовые решения из кэша и не зовёт API', async () => {
  const items = JSON.parse(JSON.stringify(ITEMS));
  // Сначала наполним кэш настоящим прогоном, чтобы отпечатки совпали.
  const seedFetch = fakeFetch(({ items: batch }) => okResults(resultsFor(batch)));
  const firstCache = cacheStore();
  const first = await runAiRecommendations({
    items: JSON.parse(JSON.stringify(ITEMS)),
    config: cfgRecommend(),
    fetchImpl: seedFetch,
    loadCache: firstCache.load,
    saveCache: firstCache.save,
    now: () => NOW,
  });
  assert.equal(first.summary.newChecked, 2);

  let called = 0;
  const r = await runAiRecommendations({
    items,
    config: cfgRecommend(),
    fetchImpl: async () => { called++; throw new Error('кэш должен был сработать'); },
    loadCache: firstCache.load,
    saveCache: firstCache.save,
    now: () => NOW + 60_000,
  });
  assert.equal(called, 0);
  assert.equal(r.summary.fromCache, 2);
  assert.equal(r.summary.newChecked, 0);
  assert.equal(r.summary.apiCalls, 0);
  assert.equal(r.summary.checked, 2);
  assert.equal(r.summary.hidden, 0);
  assert.deepEqual(r.items.map(x => x.num), ['A1', 'A2']);
  assert.equal(r.summary.checkedAt, new Date(NOW + 60_000).toISOString());
  assert.equal(items[0].ai.suggested, 'keep');
  assert.equal(items[0].ai.source, 'cache');
  assert.equal(items[1].ai.suggested, 'drop');
  assert.equal(items[1].ai.source, 'cache');
});

await test('изменилось название — перепроверяется только изменённая закупка', async () => {
  const cache = cacheStore();
  const seedFetch = fakeFetch(({ items: batch }) => okResults(resultsFor(batch)));
  await runAiRecommendations({
    items: JSON.parse(JSON.stringify(ITEMS)),
    config: cfgRecommend(),
    fetchImpl: seedFetch,
    loadCache: cache.load,
    saveCache: cache.save,
    now: () => NOW,
  });

  const changed = JSON.parse(JSON.stringify(ITEMS));
  changed[0].object = 'Ремонт дороги (изменено)';
  const fetchImpl = fakeFetch(({ items: batch }) => okResults(batch.map(it => ({
    id: it.id, relevant: false, confidence: 0.9, reason: 'новая оценка',
  }))));
  const r = await runAiRecommendations({
    items: changed,
    config: cfgRecommend(),
    fetchImpl,
    loadCache: cache.load,
    saveCache: cache.save,
    now: () => NOW + 1000,
  });
  assert.equal(fetchImpl.calls.length, 1);
  assert.deepEqual(fetchImpl.calls[0].items.map(x => x.object), ['Ремонт дороги (изменено)']);
  assert.equal(r.summary.fromCache, 1);
  assert.equal(r.summary.newChecked, 1);
  assert.equal(changed[0].ai.suggested, 'drop');
  assert.equal(changed[0].ai.reason, 'новая оценка');
  assert.equal(changed[1].ai.source, 'cache');
  assert.equal(cache.value.entries.A1.reason, 'новая оценка');
});

await test('лимит новых проверок за цикл; остальные остаются без вердикта', async () => {
  const items = [
    { num: 'L1', object: 'Ремонт дороги 1', customer: 'З1', topics: ['roads'] },
    { num: 'L2', object: 'Ремонт дороги 2', customer: 'З2', topics: ['roads'] },
    { num: 'L3', object: 'Ремонт дороги 3', customer: 'З3', topics: ['roads'] },
  ];
  const cache = cacheStore();
  const fetchImpl = fakeFetch(({ items: batch }) => okResults(resultsFor(batch)));
  const r = await runAiRecommendations({
    items,
    config: cfg({ AI_MAX_PER_CYCLE: '1' }),
    fetchImpl,
    loadCache: cache.load,
    saveCache: cache.save,
    now: () => NOW,
  });
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].items.length, 1);
  assert.equal(r.summary.newChecked, 1);
  assert.equal(r.summary.skippedByLimit, 2);
  assert.deepEqual(r.summary.counts.items, { keep: 1, check: 0, drop: 0, unchecked: 2 });
  assert.deepEqual(r.summary.visibleCounts.items, { keep: 1, check: 0, drop: 0, unchecked: 2 });
  assert.deepEqual(r.items.map(x => x.num), ['L1', 'L2', 'L3'], 'без оценки закупки не скрываются');
  assert.equal(r.hiddenItems.length, 0);
  assert.ok(items[0].ai);
  assert.equal(items[1].ai, undefined);
  assert.equal(items[2].ai, undefined);
});

await test('режим hide: «не наша» скрывается из списков, но остаётся для сверки и в кэше', async () => {
  const items = JSON.parse(JSON.stringify(ITEMS));
  const review = [
    ...JSON.parse(JSON.stringify(REVIEW)),
    { num: 'A4', object: 'Уборка помещений (спорная)', customer: 'Заказчик 4', topics: ['improvement'] },
  ];
  const cache = cacheStore();
  const logs = [];
  const fetchImpl = fakeFetch(({ items: batch }) => okResults(resultsFor(batch), { total_tokens: 50 }));
  const r = await runAiRecommendations({
    items,
    reviewItems: review,
    config: cfg({ AI_BATCH_SIZE: '2' }),
    fetchImpl,
    loadCache: cache.load,
    saveCache: cache.save,
    now: () => NOW,
    log: m => logs.push(m),
  });

  assert.equal(r.summary.mode, 'hide');
  assert.equal(r.summary.modeLabel, 'фильтр');
  assert.deepEqual(r.items.map(x => x.num), ['A1']);
  assert.deepEqual(r.reviewItems.map(x => x.num), ['A3']);
  assert.deepEqual(r.hiddenItems.map(x => x.num), ['A2', 'A4'], 'скрыты и из основного списка, и с проверки');
  assert.deepEqual(r.hiddenItems.map(x => x.aiHiddenFrom), ['items', 'review']);
  assert.equal(r.hiddenItems[0].ai.suggested, 'drop');
  assert.equal(r.hiddenItems[0].ai.reason, 'уборка помещений — не благоустройство');
  assert.equal(r.hiddenItems[1].ai.suggested, 'drop');
  assert.equal(r.items[0].ai.suggested, 'keep');
  assert.equal(r.reviewItems[0].ai.suggested, 'check');
  assert.deepEqual(r.summary.counts.items, { keep: 1, check: 0, drop: 1, unchecked: 0 });
  assert.deepEqual(r.summary.counts.review, { keep: 0, check: 1, drop: 1, unchecked: 0 });
  assert.deepEqual(r.summary.visibleCounts.items, { keep: 1, check: 0, drop: 0, unchecked: 0 });
  assert.deepEqual(r.summary.visibleCounts.review, { keep: 0, check: 1, drop: 0, unchecked: 0 });
  assert.deepEqual(r.summary.hiddenCounts, { items: 1, review: 1 });
  assert.equal(r.summary.hidden, 2);
  assert.equal(r.summary.checked, 4);
  assert.ok(cache.value.entries.A2 && cache.value.entries.A4, 'решения по скрытым остаются в кэше');

  const joined = logs.join('\n');
  assert.match(joined, /скрыто «не наша» 2 \(на проверке 1\)/);
  assert.match(joined, /основной список: наша 1, проверить 0; скрыто/);
  assert.match(joined, /на проверке: наша 0, проверить 1, не наша 0/);

  // Повторный цикл берёт и вердикты, и скрытие из кэша.
  const freshItems = JSON.parse(JSON.stringify(ITEMS));
  const freshReview = [
    ...JSON.parse(JSON.stringify(REVIEW)),
    { num: 'A4', object: 'Уборка помещений (спорная)', customer: 'Заказчик 4', topics: ['improvement'] },
  ];
  let called = 0;
  const again = await runAiRecommendations({
    items: freshItems,
    reviewItems: freshReview,
    config: cfg(),
    fetchImpl: async () => { called++; throw new Error('кэш должен был сработать'); },
    loadCache: cache.load,
    saveCache: cache.save,
    now: () => NOW + 60_000,
  });
  assert.equal(called, 0);
  assert.equal(again.summary.fromCache, 4);
  assert.deepEqual(again.items.map(x => x.num), ['A1']);
  assert.deepEqual(again.reviewItems.map(x => x.num), ['A3']);
  assert.deepEqual(again.hiddenItems.map(x => x.num), ['A2', 'A4']);
  assert.equal(again.summary.hidden, 2);
});

await test('ошибка ключа (401) останавливает ИИ, не раскрывает секрет и не ломает правила', async () => {
  const items = [{ num: 'E1', object: 'Ремонт дороги', customer: 'З', topics: ['roads'] }];
  const cache = cacheStore();
  const fetchImpl = fakeFetch(() => httpError(401, '{"error":"invalid key sk-super-secret-123456"}'));
  const r = await runAiRecommendations({
    items,
    config: cfg(),
    fetchImpl,
    loadCache: cache.load,
    saveCache: cache.save,
    now: () => NOW,
    retryDelayMs: 0,
  });
  assert.equal(fetchImpl.calls.length, 1, '401 не повторяется');
  assert.equal(r.summary.enabled, true);
  assert.equal(r.summary.checked, 0);
  assert.equal(r.summary.apiCalls, 0);
  assert.equal(r.summary.errors.length, 1);
  assert.match(r.summary.errors[0].message, /401/);
  assert.ok(!r.summary.errors[0].message.includes('sk-super-secret-123456'), 'секрет замаскирован');
  assert.ok(!r.summary.errors[0].message.includes(KEY), 'ключ замаскирован');
  assert.equal(r.hiddenItems.length, 0, 'при ошибке ключа ничего не скрывается');
  assert.deepEqual(r.items.map(x => x.num), ['E1']);
  assert.equal(items[0].ai, undefined);
  assert.equal(cache.value, null);
});

await test('временная ошибка 500 повторяется один раз; после неё ИИ останавливается', async () => {
  const items = [{ num: 'E2', object: 'Ремонт дороги', customer: 'З', topics: ['roads'] }];
  const fetchImpl = fakeFetch(() => httpError(500, 'upstream error'));
  const r = await runAiRecommendations({
    items,
    config: cfg(),
    fetchImpl,
    loadCache: () => null,
    saveCache: () => {},
    now: () => NOW,
    retryDelayMs: 0,
  });
  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(r.summary.checked, 0);
  assert.equal(r.summary.errors.length, 1);
  assert.equal(r.hiddenItems.length, 0);
  assert.deepEqual(r.items.map(x => x.num), ['E2']);
  assert.equal(items[0].ai, undefined);
});

await test('битый ответ одной пачки не мешает остальным', async () => {
  const items = [
    { num: 'B1', object: 'Плохая закупка', customer: 'З1', topics: ['roads'] },
    { num: 'B2', object: 'Хорошая закупка', customer: 'З2', topics: ['roads'] },
  ];
  const fetchImpl = fakeFetch(({ items: batch }) => {
    if (/Плохая/.test(batch[0].object)) return contentResponse('это не json');
    return okResults([{ id: batch[0].id, relevant: true, confidence: 0.9, reason: 'в порядке' }]);
  });
  const r = await runAiRecommendations({
    items,
    config: cfg({ AI_BATCH_SIZE: '1' }),
    fetchImpl,
    loadCache: () => null,
    saveCache: () => {},
    now: () => NOW,
    retryDelayMs: 0,
  });
  assert.equal(fetchImpl.calls.length, 3, 'две попытки для плохой пачки и одна для хорошей');
  assert.equal(r.summary.errors.length, 1);
  assert.equal(r.summary.newChecked, 1);
  assert.equal(r.hiddenItems.length, 0);
  assert.deepEqual(r.items.map(x => x.num), ['B1', 'B2'], 'закупка без оценки остаётся в списке');
  assert.equal(items[0].ai, undefined);
  assert.equal(items[1].ai.suggested, 'keep');
});

await test('Telegram: предупреждения ИИ в сообщениях, но не для «наша»', () => {
  const now = new Date(2026, 11, 16, 10, 0, 0).getTime();
  const base = {
    num: 'T1', object: 'Ремонт автомобильной дороги', customer: 'Заказчик',
    price: 1_000_000, deadline: '20.12.2026', link: 'https://x/t1',
    region: 'kostroma', regionTitle: 'Костромская область', topics: ['roads'], topicTitles: ['Дороги'],
  };
  const drop = { ...base, ai: { relevant: false, confidence: 0.9, reason: 'реставрация <b>', suggested: 'drop' } };
  const msg = buildPurchaseMessage(drop, { now });
  assert.match(msg.text, /ИИ: не наша \(90%\) — реставрация/);
  assert.match(msg.text, /&lt;b&gt;/, 'причина ИИ экранируется');
  assert.ok(!msg.text.includes('<b>реставрация'), 'HTML из ответа модели не попадает в разметку');
  assert.ok(msg.text.length <= 4096);

  const keep = { ...base, ai: { relevant: true, confidence: 0.95, reason: 'по теме', suggested: 'keep' } };
  assert.doesNotMatch(buildPurchaseMessage(keep, { now }).text, /ИИ:/);

  const check = { ...base, ai: { relevant: true, confidence: 0.6, reason: 'нужно проверить', suggested: 'check' } };
  const list = buildListMessages([check], { search: { mode: 'topics', topics: ['roads'] }, now })[0].text;
  assert.match(list, /ИИ: проверить \(60%\) — нужно проверить/);
});

await test('Telegram: /status показывает сводку ИИ и ошибку, не ломая старые сообщения', () => {
  const now = new Date(2026, 11, 16, 10, 0, 0).getTime();
  const search = { mode: 'topics', topics: ['roads', 'improvement', 'winter'] };
  const snapshot = {
    keyword: 'Дороги, Благоустройство, Зимнее содержание',
    search,
    items: [{ num: 'S1', object: 'Ремонт дороги', deadline: '20.12.2026' }],
    matched: 1,
    scanned: 10,
    counts: { regions: { kostroma: 1, yaroslavl: 0, ivanovo: 0 } },
    updatedAtLocal: '16.12.2026 09:59',
    ai: {
      enabled: true,
      counts: { items: { keep: 1, check: 2, drop: 3 }, review: { keep: 0, check: 0, drop: 0 } },
      errors: [{ message: 'ошибка API' }],
    },
  };
  const text = buildStatusMessage({
    keyword: snapshot.keyword,
    snapshot,
    runtime: { refreshing: false, nextRefreshAt: now + 600_000, startedAt: now - 600_000, error: null, search },
    now,
  }).text;
  assert.match(text, /В списке: 1 закупка/);
  assert.match(text, /ИИ-проверка \(рекомендации\): в основном списке наша 1 · проверить 2 · не наша 3\./);
  assert.match(text, /ИИ: ошибка — ошибка API/);

  const offText = buildStatusMessage({
    keyword: 'запрос',
    snapshot: { ...snapshot, ai: { enabled: false, reason: 'не задан ключ DEEPSEEK_API_KEY' } },
    runtime: { refreshing: false, error: null, search: { mode: 'custom', customQuery: 'запрос', detectedTopic: null, topics: ['custom'] } },
    now,
  }).text;
  assert.match(offText, /ИИ-проверка: не задан ключ DEEPSEEK_API_KEY/);
});

await test('Telegram: /status в режиме фильтра показывает скрытые и оставшиеся закупки', () => {
  const now = new Date(2026, 11, 16, 10, 0, 0).getTime();
  const search = { mode: 'topics', topics: ['roads', 'improvement', 'winter'] };
  const snapshot = {
    keyword: 'Дороги, Благоустройство, Зимнее содержание',
    search,
    items: [
      { num: 'H1', object: 'Ремонт дороги', deadline: '20.12.2026' },
      { num: 'H2', object: 'Ремонт моста', deadline: '21.12.2026' },
      { num: 'H3', object: 'Уборка территории', deadline: '22.12.2026' },
      { num: 'H4', object: 'Ремонт тротуара', deadline: '23.12.2026' },
    ],
    matched: 4,
    scanned: 10,
    counts: { regions: { kostroma: 4, yaroslavl: 0, ivanovo: 0 } },
    updatedAtLocal: '16.12.2026 09:59',
    ai: {
      enabled: true,
      mode: 'hide',
      counts: {
        items: { keep: 1, check: 2, drop: 3, unchecked: 1 },
        review: { keep: 0, check: 1, drop: 1, unchecked: 0 },
      },
      visibleCounts: {
        items: { keep: 1, check: 2, drop: 0, unchecked: 1 },
        review: { keep: 0, check: 1, drop: 0, unchecked: 0 },
      },
      hiddenCounts: { items: 3, review: 1 },
      hidden: 4,
      errors: [{ message: 'ошибка API' }],
    },
  };
  const text = buildStatusMessage({
    keyword: snapshot.keyword,
    snapshot,
    runtime: { refreshing: false, nextRefreshAt: now + 600_000, startedAt: now - 600_000, error: null, search },
    now,
  }).text;
  assert.match(text, /В списке: 4 закупки/);
  assert.match(text, /ИИ-проверка \(фильтр\): скрыто «не наша» — 3 \(на проверке ещё 1\); в основном списке 4: наша 1 · проверить 2 · без оценки 1\./);
  assert.doesNotMatch(text, /ИИ-проверка \(рекомендации\)/);
  assert.match(text, /ИИ: ошибка — ошибка API/);
});

await test('версия промпта и имя файла кэша заданы', () => {
  assert.match(AI_PROMPT_VERSION, /^recommend-[0-9a-f]{10}$/);
  assert.equal(AI_CACHE_FILE, 'ai-cache.json');
  assert.equal(API_KEY.enabled, true);
});

if (failed) {
  console.log(`\nПРОВАЛЕНО: ${failed} из ${passed + failed}`);
  process.exit(1);
}
console.log(`\nOK: ${passed} проверок ИИ-проверки (ключ, режимы, кэш, Telegram)`);
