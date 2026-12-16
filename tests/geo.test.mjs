// Проверки расстояния от Костромы до места закупки (без сети).
// Запуск: node tests/geo.test.mjs   (входит в check.bat и npm test)
import assert from 'node:assert/strict';
import {
  GEO_DATA, KOSTROMA, locateProcurement, withDistance, distanceTitle,
  haversineKm, wordMatch,
} from '../lib/geo.mjs';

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

const Y = 'yaroslavl';
const I = 'ivanovo';
const K = 'kostroma';
const item = (region, object) => ({ region, object });

await test('справочник: три области, Кострома как начало отсчёта, тысячи населённых пунктов', () => {
  assert.deepEqual(Object.keys(GEO_DATA.regions).sort(), ['ivanovo', 'kostroma', 'yaroslavl']);
  assert.equal(KOSTROMA.name, 'Кострома');
  assert.ok(Math.abs(KOSTROMA.lat - 57.7678) < 0.05 && Math.abs(KOSTROMA.lon - 40.9264) < 0.05);
  const total = Object.values(GEO_DATA.regions).reduce((s, r) => s + r.municipalities.reduce((n, m) => n + m.p.length, 0), 0);
  assert.ok(total > 10000, 'в справочнике должны быть не только города: ' + total);
});

await test('город/посёлок из адреса: Поречье-Рыбное, Лось, Углич, Рыбинск', () => {
  const a = locateProcurement(item(Y, 'Капитальный ремонт дороги по адресу: Ярославская область, Ростовский муниципальный округ, р. п. Поречье-Рыбное'));
  assert.equal(a.place, 'Поречье-Рыбное');
  assert.equal(a.basis, 'locality');
  assert.equal(a.km, 120);

  const b = locateProcurement(item(Y, 'Устройство площадки: Ярославская область, Переславль-Залесский муниципальный округ, п. Лось, ул. Моховая'));
  assert.equal(b.place, 'Лось');
  assert.equal(b.basis, 'locality');
  assert.equal(b.km, 190);

  const c = locateProcurement(item(Y, 'Благоустройство: Ярославская область, г. Углич, ш. Ярославское, д. 1'));
  assert.equal(c.place, 'Углич');
  assert.equal(c.basis, 'locality');
  assert.equal(c.km, 155);

  const d = locateProcurement(item(Y, 'Ремонт дороги городского округа город Рыбинск Ярославской области: ул. Куйбышева'));
  assert.equal(d.place, 'Рыбинск');
  assert.equal(d.basis, 'locality');
  assert.equal(d.km, 125);
});

await test('район/округ без населённого пункта: Некоуз, Ростов, Пучеж', () => {
  const a = locateProcurement(item(Y, 'Содержание автомобильных дорог в Некоузском муниципальном округе Ярославской области'));
  assert.equal(a.place, 'Новый Некоуз');
  assert.equal(a.basis, 'district');
  assert.equal(a.km, 170);

  const b = locateProcurement(item(Y, 'Ремонт дороги в Ростовском муниципальном округе'));
  assert.equal(b.place, 'Ростов');
  assert.equal(b.basis, 'district');
  assert.equal(b.km, 110);

  const c = locateProcurement(item(I, 'благоустройство территории и содержание дорог Пучежского городского поселения'));
  assert.equal(c.place, 'Пучеж');
  assert.equal(c.basis, 'district');
  assert.equal(c.km, 160);
});

await test('одинаковые названия сёл различаются по району, а без района — не угадываются', () => {
  const withDistrict = locateProcurement(item(Y, 'Ремонт дороги от д. 48 до д. 38 в с. Ивановское Высоковского территориального управления Борисоглебский муниципальный округ Ярославской области'));
  assert.equal(withDistrict.place, 'Ивановское');
  assert.equal(withDistrict.basis, 'locality');
  assert.equal(withDistrict.km, 130);

  const zubovo = locateProcurement(item(Y, 'Ремонт автомобильной дороги до населенного пункта Зубово (1 Участок) Борисоглебского района Ярославской области'));
  assert.equal(zubovo.place, 'Зубово');
  assert.equal(zubovo.basis, 'locality');
  assert.equal(zubovo.km, 140);

  // «Ростовская ЦРБ» в названии заказчика — не указание на Ростовский район:
  // выбираем Инальцино из адреса, а не Ростов.
  const inalcino = locateProcurement(item(Y, 'Благоустройство территории Инальцинского ФАП ГБУЗ ЯО "Ростовская ЦРБ" по адресу: Ярославская область, Борисоглебский муниципальный округ, с.п. Инальцинское, д. Инальцино'));
  assert.equal(inalcino.place, 'Инальцино');
  assert.equal(inalcino.basis, 'locality');
  assert.equal(inalcino.km, 135);

  // Без района у «Ивановское» в Ярославской области много тёзок: не выбираем
  // случайное село, а честно показываем центр области.
  const ambiguous = locateProcurement(item(Y, 'Ремонт дороги в с. Ивановское'));
  assert.equal(ambiguous.basis, 'region');
  assert.equal(ambiguous.place, 'Ярославль');
});

await test('Костромская область: свой населённый пункт, и никакого ложного «0 км» при неопределённости', () => {
  const buy = locateProcurement(item(K, 'Ремонт дороги в г. Буй'));
  assert.equal(buy.place, 'Буй');
  assert.equal(buy.basis, 'locality');
  assert.equal(buy.km, 85);

  const sharya = locateProcurement(item(K, 'Ремонт дороги в Шарье'));
  assert.equal(sharya.place, 'Шарья');
  assert.equal(sharya.km, 280);

  const kostroma = locateProcurement(item(K, 'Ремонт дороги в Костроме'));
  assert.equal(kostroma.place, 'Кострома');
  assert.equal(kostroma.km, 0);

  const unknown = locateProcurement(item(K, 'Оказание услуг по диагностике и ремонту техники'));
  assert.equal(unknown.km, null);
  assert.equal(unknown.basis, 'unknown');
});

await test('если место не распознано: Ярославль/Иваново — центр области, Кострома — без числа', () => {
  const yar = locateProcurement(item(Y, 'Поставка нефтепродуктов'));
  assert.equal(yar.basis, 'region');
  assert.equal(yar.place, 'Ярославль');
  assert.equal(yar.km, 65);

  const ivan = locateProcurement(item(I, 'Оказание услуг по аренде помещений'));
  assert.equal(ivan.basis, 'region');
  assert.equal(ivan.place, 'Иваново');
  assert.equal(ivan.km, 85);

  const kost = locateProcurement(item(K, 'Поставка канцелярских товаров'));
  assert.equal(kost.km, null);
});

await test('падежи топонимов: совпадают формы одного названия, но не разные топонимы', () => {
  assert.equal(wordMatch('рыбинск', 'рыбинске'), true);
  assert.equal(wordMatch('углич', 'угличе'), true);
  assert.equal(wordMatch('ивановское', 'ивановского'), true);
  assert.equal(wordMatch('некоузский', 'некоузском'), true);
  assert.equal(wordMatch('кострома', 'костроме'), true);
  assert.equal(wordMatch('нея', 'нее'), true);
  assert.equal(wordMatch('шуя', 'шуе'), true);
  assert.equal(wordMatch('буй', 'буе'), true);
  assert.equal(wordMatch('лось', 'лося'), true);
  assert.equal(wordMatch('большое', 'большом'), true);
  assert.equal(wordMatch('село', 'селе'), true);

  // А это разные топонимы (мужской/средний род, район/город), их путать нельзя.
  assert.equal(wordMatch('ивановское', 'ивановский'), false);
  assert.equal(wordMatch('прибрежное', 'прибрежный'), false);
  assert.equal(wordMatch('ростов', 'ростовский'), false);
  assert.equal(wordMatch('углич', 'угличский'), false);
});

await test('гаверсинус и поля distance; withDistance не портит исходную закупку', () => {
  const toYar = haversineKm(KOSTROMA, { lat: 57.626389, lon: 39.893333 });
  assert.ok(toYar > 60 && toYar < 70, 'Кострома — Ярославль по прямой: ' + toYar);

  const src = { num: 'X1', region: 'yaroslavl', object: 'Ремонт дороги в г. Углич', price: 1 };
  const out = withDistance(src);
  assert.equal(out.distanceKm, 155);
  assert.equal(out.distancePlace, 'Углич');
  assert.equal(out.distanceBasis, 'locality');
  assert.equal(out.price, 1);
  assert.equal(src.distanceKm, undefined, 'исходный объект не меняется');
  assert.match(distanceTitle(out), /≈ 155 км от Костромы по прямой; населённый пункт: Углич/);

  const noRegion = withDistance({ num: 'X2', object: 'Ремонт дороги' });
  assert.equal(noRegion.distanceKm, undefined);
});

if (failed) {
  console.log(`\nПРОВАЛЕНО: ${failed} из ${passed + failed}`);
  process.exit(1);
}
console.log(`\nOK: ${passed} проверок расстояния от Костромы`);
