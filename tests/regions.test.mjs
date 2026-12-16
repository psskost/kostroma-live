// Проверки определения региона заказчика и выбора тем поиска (без сети).
// Запуск: node tests/regions.test.mjs   (входит в check.bat)
//
// Здесь зафиксированы реальные ловушки, найденные в выдаче ЕИС:
//  • «Ивановский» муниципальный округ Санкт-Петербурга — не Ивановская область;
//  • село Иваново во Владимирской области (ИНН 33…) — не Ивановская область;
//  • улица Ярославского в Якутии — не Ярославская область;
//  • Ростов, Борисоглебск, Родники, Шуя, Островское, Мантурово — тёзки в других регионах.
import assert from 'node:assert/strict';
import {
  REGION_IDS, REGIONS, regionByOrgCode, regionTitle, nameVerdict, cardVerdict,
  classifyRecord, seedCacheFromCards,
  mentionsKostromaCity, mentionsKostromaCityPhrase, mentionsOtherKostromaPlace, objectMentionsOtherKostromaPlace,
  cityScopeVerdict, kostromaCityVerdict,
} from '../lib/region.mjs';
import { resolveSearch, topicForQuery, TOPIC_IDS, TOPICS, topicCityScope } from '../lib/topics.mjs';

let passed = 0;
const checks = [];
function check(fn, msg) {
  try { fn(); passed++; } catch (e) { checks.push(msg + '\n     ' + (e.message || e).split('\n')[0]); }
}
async function checkAsync(fn, msg) {
  try { await fn(); passed++; } catch (e) { checks.push(msg + '\n     ' + (e.message || e).split('\n')[0]); }
}

function cardHtml({ address, inn, name }) {
  return '<html><body>' + 'x'.repeat(5200)
    + '\nМестонахождение ' + address + ' ОГРН 1234567890123'
    + '\nИНН ' + inn
    + '\nПолное наименование ' + name + ' Сокращенное наименование ' + name + ' ОГРН 1234567890123'
    + '</body></html>';
}

// ── код организации ───────────────────────────────────────────────────────────
check(() => assert.equal(REGIONS.length, 3), 'три области');
check(() => assert.deepEqual(REGION_IDS, ['kostroma', 'yaroslavl', 'ivanovo']), 'порядок областей');
check(() => assert.equal(regionByOrgCode('08412000007'), 'kostroma'), 'код 41 — Кострома');
check(() => assert.equal(regionByOrgCode('01713000039'), 'yaroslavl'), 'код 71 — Ярославль');
check(() => assert.equal(regionByOrgCode('01333000066'), 'ivanovo'), 'код 33 — Иваново');
check(() => assert.equal(regionByOrgCode('03732000188'), null), 'код 73 (Москва) — не наш');
check(() => assert.equal(regionByOrgCode('32616664049'), null), 'номер 223-ФЗ — не код региона');
check(() => assert.equal(regionByOrgCode(''), null), 'пустой код');
check(() => assert.equal(regionTitle('yaroslavl'), 'Ярославская область'), 'название области');
check(() => assert.equal(regionTitle('unknown'), ''), 'неизвестная область');

// ── название заказчика ────────────────────────────────────────────────────────
const strong = [
  ['ОБЛАСТНОЕ ГОСУДАРСТВЕННОЕ КАЗЕННОЕ УЧРЕЖДЕНИЕ "АГЕНТСТВО ГОСУДАРСТВЕННЫХ ЗАКУПОК КОСТРОМСКОЙ ОБЛАСТИ"', 'kostroma'],
  ['АДМИНИСТРАЦИЯ ГОРОДА КОСТРОМЫ', 'kostroma'],
  ['МИНИСТЕРСТВО КОНКУРЕНТНОЙ ПОЛИТИКИ ЯРОСЛАВСКОЙ ОБЛАСТИ', 'yaroslavl'],
  ['АДМИНИСТРАЦИЯ ГОРОДА РЫБИНСКА', 'yaroslavl'],
  ['УПРАВЛЕНИЕ СУДЕБНОГО ДЕПАРТАМЕНТА В ИВАНОВСКОЙ ОБЛАСТИ', 'ivanovo'],
  ['АДМИНИСТРАЦИЯ ГОРОДА ИВАНОВА', 'ivanovo'],
];
for (const [name, id] of strong) {
  check(() => {
    const v = nameVerdict(name);
    assert.equal(v.kind, 'strong', 'должно быть однозначным: ' + name);
    assert.equal(v.region, id, 'регион: ' + name);
  }, 'сильное название: ' + name.slice(0, 60));
}

const ambiguousTwin = [
  'МЕСТНАЯ АДМИНИСТРАЦИЯ ВНУТРИГОРОДСКОГО МУНИЦИПАЛЬНОГО ОБРАЗОВАНИЯ ГОРОДА ФЕДЕРАЛЬНОГО ЗНАЧЕНИЯ САНКТ-ПЕТЕРБУРГА МУНИЦИПАЛЬНОГО ОКРУГА ИВАНОВСКИЙ',
  'МУНИЦИПАЛЬНОЕ БЮДЖЕТНОЕ УЧРЕЖДЕНИЕ ИВАНОВСКОГО СЕЛЬСКОГО ПОСЕЛЕНИЯ КОВРОВСКОГО РАЙОНА "ИВАНОВСКОЕ"',
  'АДМИНИСТРАЦИЯ РОСТОВСКОГО МУНИЦИПАЛЬНОГО РАЙОНА',
  'АДМИНИСТРАЦИЯ ОСТРОВСКОГО МУНИЦИПАЛЬНОГО РАЙОНА',
  'АДМИНИСТРАЦИЯ ГОРОДСКОГО ОКРУГА ШУЯ',
];
for (const name of ambiguousTwin) {
  check(() => {
    const v = nameVerdict(name);
    assert.equal(v.kind, 'district', 'должно требовать проверки: ' + name);
    assert.equal(v.ambiguous, true, 'тёзка должен быть помечен: ' + name);
  }, 'тёзка помечен: ' + name.slice(0, 60));
}

const uniqueDistrict = [
  ['АДМИНИСТРАЦИЯ ГАЛИЧСКОГО МУНИЦИПАЛЬНОГО ОКРУГА', 'kostroma'],
  ['АДМИНИСТРАЦИЯ ВОХОМСКОГО МУНИЦИПАЛЬНОГО ОКРУГА', 'kostroma'],
  ['АДМИНИСТРАЦИЯ УГЛИЧСКОГО МУНИЦИПАЛЬНОГО РАЙОНА', 'yaroslavl'],
  ['АДМИНИСТРАЦИЯ КИНЕШЕМСКОГО МУНИЦИПАЛЬНОГО РАЙОНА', 'ivanovo'],
];
for (const [name, id] of uniqueDistrict) {
  check(() => {
    const v = nameVerdict(name);
    assert.equal(v.kind, 'district', 'район: ' + name);
    assert.equal(v.ambiguous, false, 'однозначный район: ' + name);
    assert.equal(v.region, id, 'регион района: ' + name);
  }, 'район: ' + name.slice(0, 60));
}

const noRegion = [
  'МУНИЦИПАЛЬНОЕ КАЗЕННОЕ УЧРЕЖДЕНИЕ "ЦЕНТР ЗАКУПОК"',
  'ФЕДЕРАЛЬНОЕ КАЗЕННОЕ УЧРЕЖДЕНИЕ "ФЕДЕРАЛЬНОЕ УПРАВЛЕНИЕ АВТОМОБИЛЬНЫХ ДОРОГ "УРАЛ""',
  'АДМИНИСТРАЦИЯ МУНИЦИПАЛЬНОГО РАЙОНА "СРЕДНЕКОЛЫМСКИЙ УЛУС (РАЙОН)"',
];
for (const name of noRegion) {
  check(() => assert.equal(nameVerdict(name).kind, 'none', 'без региона: ' + name), 'без региона: ' + name.slice(0, 60));
}

// ── учётная карточка ──────────────────────────────────────────────────────────
check(() => assert.equal(cardVerdict({ inn: '4401147992', address: '' }), 'kostroma'), 'ИНН 44 — Кострома');
check(() => assert.equal(cardVerdict({ inn: '7604084334', address: '' }), 'yaroslavl'), 'ИНН 76 — Ярославль');
check(() => assert.equal(cardVerdict({ inn: '3702086910', address: '' }), 'ivanovo'), 'ИНН 37 — Иваново');
check(() => assert.equal(
  cardVerdict({ inn: '1423002219', address: '678790, РЕСПУБЛИКА САХА (ЯКУТИЯ), У. СРЕДНЕКОЛЫМСКИЙ, Г.. СРЕДНЕКОЛЫМСК, УЛ. ЯРОСЛАВСКОГО, ЗД. 11' }),
  'other',
), 'улица Ярославского в Якутии — не Ярославская область');
check(() => assert.equal(
  cardVerdict({ inn: '3317016372', address: '601972, ВЛАДИМИРСКАЯ ОБЛАСТЬ, м.р-н. КОВРОВСКИЙ, ИВАНОВСКОЕ, С ИВАНОВО, УЛ СОВЕТСКАЯ, Д. 52' }),
  'other',
), 'село Иваново во Владимирской области — не Ивановская область');
check(() => assert.equal(cardVerdict({ address: '150000, ЯРОСЛАВСКАЯ ОБЛ, Г. ЯРОСЛАВЛЬ' }), 'yaroslavl'), 'адрес: Ярославская обл');
check(() => assert.equal(cardVerdict({ address: '156000, КОСТРОМСКАЯ ОБЛАСТЬ, Г. КОСТРОМА' }), 'kostroma'), 'адрес: Костромская область');
check(() => assert.equal(cardVerdict({ address: '153000, ИВАНОВСКАЯ ОБЛАСТЬ, Г. ИВАНОВО' }), 'ivanovo'), 'адрес: Ивановская область');
check(() => assert.equal(cardVerdict({ address: 'МОСКВА, УЛ. ЯРОСЛАВСКАЯ, Д. 1' }), 'other'), 'улица Ярославская в Москве — не область');
check(() => assert.equal(cardVerdict({}), 'other'), 'пустая карточка');
check(() => assert.equal(cardVerdict(null), null), 'нет карточки');

// ── классификация записи ──────────────────────────────────────────────────────
await checkAsync(async () => {
  const r = await classifyRecord({ orgCode: '08412000007', customer: '' }, {});
  assert.deepEqual(r, { verdict: 'kostroma', verified: true, via: 'orgcode' });
}, 'код региона важнее пустого названия');

await checkAsync(async () => {
  const r = await classifyRecord({ orgCode: '03732000188', customer: 'АДМИНИСТРАЦИЯ ГОРОДА КОСТРОМЫ' }, {
    session: { async get() { return { status: 200, body: cardHtml({ address: '125009, Г.МОСКВА, УЛ. ТВЕРСКАЯ, Д. 1', inn: '7701234567', name: 'ГОРОДСКОЕ УЧРЕЖДЕНИЕ' }) }; } },
    cache: {},
    budget: { left: 5 },
  });
  assert.equal(r.verdict, 'other', 'чужой код + карточка в Москве: не верим названию');
  assert.equal(r.via, 'card');
}, 'название «Кострома» не перебивает карточку в Москве');

await checkAsync(async () => {
  const r = await classifyRecord({ orgCode: '03732000188', customer: 'АДМИНИСТРАЦИЯ ГОРОДА КОСТРОМЫ' }, {
    session: { async get() { return { status: 200, body: cardHtml({ address: '156000, КОСТРОМСКАЯ ОБЛАСТЬ, Г. КОСТРОМА, УЛ. ДЗЕРЖИНСКОГО, Д. 15', inn: '4401147992', name: 'АГЕНТСТВО' }) }; } },
    cache: {},
    budget: { left: 5 },
  });
  assert.equal(r.verdict, 'kostroma', 'необычный код, но карточка подтвердила Кострому');
  assert.equal(r.via, 'card');
}, 'карточка может подтвердить регион при необычном коде');

await checkAsync(async () => {
  const r = await classifyRecord({ orgCode: '', customer: 'АДМИНИСТРАЦИЯ ГОРОДА КОСТРОМЫ' }, {});
  assert.equal(r.verdict, 'kostroma');
  assert.equal(r.verified, false);
  assert.equal(r.via, 'token');
}, 'без кода — сильное название');

await checkAsync(async () => {
  const r = await classifyRecord({ orgCode: '', customer: 'АДМИНИСТРАЦИЯ ГАЛИЧСКОГО МУНИЦИПАЛЬНОГО ОКРУГА' }, {});
  assert.equal(r.verdict, 'kostroma');
  assert.equal(r.verified, false);
}, 'без кода — однозначный район');

await checkAsync(async () => {
  const r = await classifyRecord({ orgCode: '', customer: 'МЕСТНАЯ АДМИНИСТРАЦИЯ ВНУТРИГОРОДСКОГО МУНИЦИПАЛЬНОГО ОБРАЗОВАНИЯ ГОРОДА ФЕДЕРАЛЬНОГО ЗНАЧЕНИЯ САНКТ-ПЕТЕРБУРГА МУНИЦИПАЛЬНОГО ОКРУГА ИВАНОВСКИЙ' }, {});
  assert.equal(r.verdict, 'unknown', 'без кода тёзку не принимаем');
}, 'Санкт-Петербургский «Ивановский» без кода не становится Ивановской областью');

await checkAsync(async () => {
  const r = await classifyRecord({ orgCode: '', customer: 'АДМИНИСТРАЦИЯ ГОРОДА ШУЯ' }, {});
  assert.equal(r.verdict, 'unknown', 'без кода Шую не угадываем');
}, 'Шуя без кода — не гадаем');

await checkAsync(async () => {
  const r = await classifyRecord({ orgCode: '03732000188', customer: 'МУНИЦИПАЛЬНОЕ КАЗЕННОЕ УЧРЕЖДЕНИЕ "ЦЕНТР ЗАКУПОК"' }, {});
  assert.equal(r.verdict, 'other');
}, 'чужой код и никакого названия — сразу мимо, без карточки');

await checkAsync(async () => {
  // старый кэш до расширения: verdict «kot» должен читаться как Кострома
  const r = await classifyRecord({ orgCode: '00000000001', customer: '' }, {
    cache: { '00000000001': { verdict: 'kot', verified: true, checkSource: 'card' } },
  });
  assert.equal(r.verdict, 'kostroma');
  assert.equal(r.via, 'card');
}, 'старый кэш «kot» читается как Костромская область');

await checkAsync(async () => {
  const r = await classifyRecord({ orgCode: '03732000188', customer: 'АДМИНИСТРАЦИЯ ГОРОДА КОСТРОМЫ' }, {
    session: { async get() { throw new Error('сеть недоступна'); } },
    cache: {},
    budget: { left: 5 },
  });
  assert.equal(r.verdict, 'kostroma', 'карточка не открылась — сильное название остаётся');
  assert.equal(r.verified, false);
}, 'если карточка недоступна, сильное название не теряется');

// ── город Кострома: зимняя тема идёт только по городу ────────────────────────
check(() => assert.equal(mentionsKostromaCity('г. Кострома'), true), 'город: г. Кострома');
check(() => assert.equal(mentionsKostromaCity('на территории города Костромы'), true), 'город: города Костромы');
check(() => assert.equal(mentionsKostromaCity('Костромской области'), false), 'область — не город: Костромской области');
check(() => assert.equal(mentionsKostromaCity('Костромского района'), false), 'район — не город: Костромского района');
check(() => assert.equal(mentionsKostromaCity('город Шарья'), false), 'Шарья — не Кострома');
check(() => assert.equal(mentionsKostromaCityPhrase('в городе Костроме'), true), 'фраза: в городе Костроме');
check(() => assert.equal(mentionsKostromaCityPhrase('Зимнее содержание автомобильной дороги «Кострома — Буй»'), false), 'дорога «Кострома — Буй» — не город');

check(() => assert.equal(mentionsOtherKostromaPlace('АДМИНИСТРАЦИЯ ГОРОДСКОГО ОКРУГА ГОРОД ШАРЬЯ КОСТРОМСКОЙ ОБЛАСТИ'), true), 'другой город: Шарья');
check(() => assert.equal(mentionsOtherKostromaPlace('АДМИНИСТРАЦИЯ КОСТРОМСКОГО МУНИЦИПАЛЬНОГО РАЙОНА'), true), 'другой район: Костромской');
check(() => assert.equal(mentionsOtherKostromaPlace('АДМИНИСТРАЦИЯ ГОРОДА КОСТРОМЫ'), false), 'город Кострома — не другой муниципалитет');

check(() => assert.equal(objectMentionsOtherKostromaPlace('улица Островского'), false), 'улица Островского — не Островский район');
check(() => assert.equal(objectMentionsOtherKostromaPlace('в Галичском районе'), true), 'в Галичском районе — другой муниципалитет');
check(() => assert.equal(objectMentionsOtherKostromaPlace('городского округа город Шарья'), true), 'город Шарья — другой муниципалитет');
check(() => assert.equal(objectMentionsOtherKostromaPlace('в городе Костроме'), false), 'город Кострома — не другой муниципалитет');
check(() => assert.equal(objectMentionsOtherKostromaPlace('Костромской район'), true), 'Костромской район — другой муниципалитет');

const cityCases = [
  ['Администрация города Костромы', 'Зимнее содержание автомобильных дорог города Костромы', { city: true, via: 'object' }, 'город назван в объекте'],
  ['МКУ ГОРОДА КОСТРОМЫ "ДИРЕКЦИЯ ПРОГРАММ"', 'Выполнение работ по расчистке снега', { city: true, via: 'name' }, 'город назван в заказчике'],
  ['МКУ ГОРОДА КОСТРОМЫ "ДИРЕКЦИЯ ПРОГРАММ"', 'Расчистка снега на улице Островского', { city: true, via: 'name' }, 'улица Островского не делает заказчика другим городом'],
  ['АДМИНИСТРАЦИЯ ГОРОДСКОГО ОКРУГА ГОРОД ШАРЬЯ КОСТРОМСКОЙ ОБЛАСТИ', 'Выполнение работ по зимнему содержанию общественных территорий городского округа город Шарья', { city: false, via: 'other' }, 'Шарья — не город Кострома'],
  ['АДМИНИСТРАЦИЯ КОСТРОМСКОГО МУНИЦИПАЛЬНОГО РАЙОНА', 'Зимнее содержание автомобильных дорог Костромского района', { city: false, via: 'other' }, 'Костромской район — не город Кострома'],
  ['ОБЛАСТНОЕ ГОСУДАРСТВЕННОЕ КАЗЕННОЕ УЧРЕЖДЕНИЕ "АГЕНТСТВО ГОСУДАРСТВЕННЫХ ЗАКУПОК КОСТРОМСКОЙ ОБЛАСТИ"', 'Зимнее содержание автомобильных дорог в Галичском районе', { city: false, via: 'other' }, 'областное агентство закупает для района — не город'],
  ['ОБЛАСТНОЕ ГОСУДАРСТВЕННОЕ КАЗЕННОЕ УЧРЕЖДЕНИЕ "АГЕНТСТВО ГОСУДАРСТВЕННЫХ ЗАКУПОК КОСТРОМСКОЙ ОБЛАСТИ"', 'Зимнее содержание автомобильных дорог в городе Костроме', { city: true, via: 'object' }, 'областное агентство закупает для города — город'],
  ['ОБЛАСТНОЕ ГОСУДАРСТВЕННОЕ КАЗЕННОЕ УЧРЕЖДЕНИЕ "АГЕНТСТВО ГОСУДАРСТВЕННЫХ ЗАКУПОК КОСТРОМСКОЙ ОБЛАСТИ"', 'Зимнее содержание автомобильных дорог Костромской области', { city: false, via: 'agency' }, 'областное агентство без указания города — не город'],
  ['ОБЛАСТНОЕ ГОСУДАРСТВЕННОЕ КАЗЕННОЕ УЧРЕЖДЕНИЕ "АГЕНТСТВО ГОСУДАРСТВЕННЫХ ЗАКУПОК КОСТРОМСКОЙ ОБЛАСТИ"', 'Зимнее содержание автомобильной дороги «Кострома — Буй»', { city: false, via: 'agency' }, 'дорога «Кострома — Буй» — не город Кострома'],
];
for (const [customer, object, expected, label] of cityCases) {
  check(() => assert.deepEqual(cityScopeVerdict({ customer, object }), expected), 'город: ' + label);
}
check(() => assert.equal(cityScopeVerdict({ customer: 'ОБЛАСТНОЕ ГОСУДАРСТВЕННОЕ БЮДЖЕТНОЕ УЧРЕЖДЕНИЕ ЗДРАВООХРАНЕНИЯ "КОСТРОМСКАЯ ОБЛАСТНАЯ БОЛЬНИЦА"', object: 'Оказание услуг по уборке снега' }), null), 'областная больница без города — нужна карточка');

await checkAsync(async () => {
  const rec = {
    orgCode: '03413000003',
    customer: 'ОБЛАСТНОЕ ГОСУДАРСТВЕННОЕ БЮДЖЕТНОЕ УЧРЕЖДЕНИЕ ЗДРАВООХРАНЕНИЯ "КОСТРОМСКАЯ ОБЛАСТНАЯ БОЛЬНИЦА"',
    object: 'Оказание услуг по уборке снега',
  };
  const r = await kostromaCityVerdict(rec, {
    session: { async get() { return { status: 200, body: cardHtml({ address: '156000, КОСТРОМСКАЯ ОБЛАСТЬ, Г. КОСТРОМА', inn: '4401000000', name: 'БОЛЬНИЦА' }) }; } },
    cache: {}, budget: { left: 5 },
  });
  assert.deepEqual(r, { city: true, via: 'card' }, 'адрес карточки — Кострома');
}, 'город по адресу карточки: Кострома');

await checkAsync(async () => {
  const rec = {
    orgCode: '03413000003',
    customer: 'ОБЛАСТНОЕ ГОСУДАРСТВЕННОЕ БЮДЖЕТНОЕ УЧРЕЖДЕНИЕ ЗДРАВООХРАНЕНИЯ "КОСТРОМСКАЯ ОБЛАСТНАЯ БОЛЬНИЦА"',
    object: 'Оказание услуг по уборке снега',
  };
  const r = await kostromaCityVerdict(rec, {
    session: { async get() { return { status: 200, body: cardHtml({ address: '157000, КОСТРОМСКАЯ ОБЛАСТЬ, Г. ШАРЬЯ', inn: '4401000000', name: 'БОЛЬНИЦА' }) }; } },
    cache: {}, budget: { left: 5 },
  });
  assert.deepEqual(r, { city: false, via: 'card' }, 'адрес карточки — Шарья');
}, 'город по адресу карточки: Шарья — не город');

await checkAsync(async () => {
  const rec = {
    orgCode: '03413000003',
    customer: 'ОБЛАСТНОЕ ГОСУДАРСТВЕННОЕ БЮДЖЕТНОЕ УЧРЕЖДЕНИЕ ЗДРАВООХРАНЕНИЯ "КОСТРОМСКАЯ ОБЛАСТНАЯ БОЛЬНИЦА"',
    object: 'Оказание услуг по уборке снега',
  };
  const r = await kostromaCityVerdict(rec, {
    cache: { '03413000003': { address: '156000, КОСТРОМСКАЯ ОБЛАСТЬ, Г. КОСТРОМА' } },
  });
  assert.deepEqual(r, { city: true, via: 'card' }, 'кэш карточки');
}, 'город по кэшу карточки');

// ── seed-организации ──────────────────────────────────────────────────────────
const seed = seedCacheFromCards({
  '08412000007': { inn: '4401147992', address: '156000, КОСТРОМСКАЯ ОБЛАСТЬ, Г. КОСТРОМА', fullName: 'АГЕНТСТВО' },
  '01712000019': { inn: '7604084334', address: '150000, ЯРОСЛАВСКАЯ ОБЛАСТЬ, Г. ЯРОСЛАВЛЬ', fullName: 'МИНИСТЕРСТВО' },
  '01332000017': { inn: '3702086910', address: '153000, ИВАНОВСКАЯ ОБЛАСТЬ, Г. ИВАНОВО', fullName: 'ДЕПАРТАМЕНТ' },
  '03732000188': { inn: '7713652964', address: 'МОСКВА, УЛ. ДМИТРОВСКОЕ Ш., Д. 1', fullName: 'МОСКВА' },
});
check(() => assert.equal(seed['08412000007'].verdict, 'kostroma'), 'seed: Кострома');
check(() => assert.equal(seed['01712000019'].verdict, 'yaroslavl'), 'seed: Ярославль');
check(() => assert.equal(seed['01332000017'].verdict, 'ivanovo'), 'seed: Иваново');
check(() => assert.equal(seed['03732000188'], undefined), 'seed: чужой регион не попадает');

// ── выбор поиска: три темы или свой запрос ────────────────────────────────────
check(() => {
  const s = resolveSearch({});
  assert.equal(s.mode, 'topics');
  assert.equal(s.searchKey, 'topics');
  assert.deepEqual(s.topics, TOPIC_IDS);
  assert.ok(s.queries.length >= 7, 'запросов должно быть несколько: ' + s.queries.length);
  const qs = s.queries.map(x => x.query);
  for (const q of ['ремонт автомобильных дорог', 'благоустройство', 'озеленение', 'зимнее содержание', 'зимнее содержание автомобильных дорог', 'уборка снега', 'расчистка снега']) {
    assert.ok(qs.includes(q), 'нет запроса: ' + q);
  }
}, 'по умолчанию — три темы');

check(() => {
  const winter = TOPICS.find(t => t.id === 'winter');
  assert.ok(winter, 'есть зимняя тема');
  assert.equal(topicCityScope('winter'), 'kostroma', 'зимняя тема ограничена городом Костромой');
  assert.equal(topicCityScope('roads'), null, 'дороги — без городского ограничения');
  assert.equal(topicCityScope('improvement'), null, 'благоустройство — без городского ограничения');
  assert.ok(winter.queries.includes('зимнее содержание автомобильных дорог'), 'добавлен запрос про зимнее содержание автодорог');
}, 'зимняя тема — город Кострома и новый запрос');

check(() => {
  const s = resolveSearch({ mode: 'custom', keyword: 'ремонт дорог' });
  assert.equal(s.mode, 'custom');
  assert.equal(s.detectedTopic, 'roads');
  assert.deepEqual(s.topics, ['roads']);
  assert.equal(s.searchKey, 'custom:ремонт дорог');
  assert.equal(s.queries.length, 1);
}, 'свой дорожный запрос — только дороги');

check(() => {
  const s = resolveSearch({ mode: 'custom', keyword: 'уборка снега' });
  assert.equal(s.detectedTopic, 'winter');
  assert.deepEqual(s.topics, ['winter']);
}, 'свой зимний запрос — только зима');

check(() => {
  const s = resolveSearch({ mode: 'custom', keyword: 'благоустройство территории' });
  assert.equal(s.detectedTopic, 'improvement');
  assert.deepEqual(s.topics, ['improvement']);
}, 'свой запрос про благоустройство');

check(() => {
  const s = resolveSearch({ mode: 'custom', keyword: 'щебень' });
  assert.equal(s.mode, 'custom');
  assert.equal(s.detectedTopic, null);
  assert.deepEqual(s.topics, ['custom']);
  assert.equal(s.queries[0].topic, 'custom');
}, 'щебень — без фильтра темы, как раньше');

check(() => {
  const s = resolveSearch({ mode: 'custom', keyword: '   ' });
  assert.equal(s.mode, 'topics', 'пустой свой запрос — возвращаем темы');
}, 'пустой запрос — темы');

check(() => assert.equal(topicForQuery('зимнее содержание автомобильных дорог'), 'winter'), 'запрос про зимнее содержание дорог — зима');
check(() => assert.equal(topicForQuery('ремонт тротуаров'), 'roads'), 'запрос про тротуары — дороги');
check(() => assert.equal(topicForQuery('озеленение'), 'improvement'), 'озеленение — благоустройство');
check(() => assert.equal(topicForQuery('щебень'), null), 'щебень — без темы');

// ── итог ──────────────────────────────────────────────────────────────────────
if (checks.length) {
  for (const c of checks) console.log('FAIL: ' + c);
  console.log(`\nПРОВАЛЕНО: ${checks.length} из ${passed + checks.length}`);
  process.exit(1);
}
console.log(`OK: ${passed} проверок регионов, карточек и выбора тем`);
