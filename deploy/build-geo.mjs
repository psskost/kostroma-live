// Собирает компактный справочник населённых пунктов трёх областей
// (lib/geo-data.json) для расчёта расстояния от Костромы.
//
// Источник: «Населённые пункты России: численность населения и географические
// координаты» — Минздрав РФ; обработка АНО «ЦПУР»; лицензия CC BY-NC-SA 4.0.
// https://github.com/NickyX3/russia_settlements
// Файл settlements.csv (42 МБ) в репозиторий не входит; скачайте его отдельно.
//
// Запуск:
//   node deploy/build-geo.mjs .tmp/geo/settlements.csv
//   node deploy/build-geo.mjs <путь к settlements.csv> [lib/geo-data.json]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.resolve(process.argv[2] || path.join(ROOT, '.tmp', 'geo', 'settlements.csv'));
const OUT = path.resolve(process.argv[3] || path.join(ROOT, 'lib', 'geo-data.json'));
const REGION_IDS = {
  'Костромская область': 'kostroma',
  'Ярославская область': 'yaroslavl',
  'Ивановская область': 'ivanovo',
};

function parseLine(l) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < l.length; i++) {
    const ch = l[i];
    if (ch === '"') {
      if (q && l[i + 1] === '"') { cur += '"'; i++; }
      else q = !q;
    } else if (ch === ';' && !q) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

if (!fs.existsSync(SRC)) {
  console.error('Не найден файл: ' + SRC);
  console.error('Скачайте settlements.csv: https://github.com/NickyX3/russia_settlements');
  process.exit(1);
}

const rows = [];
for (const line of fs.readFileSync(SRC, 'utf8').split(/\r?\n/).slice(1)) {
  if (!line) continue;
  const r = parseLine(line);
  const region = REGION_IDS[r[1]];
  if (!region) continue;
  const lat = Number(r[9]);
  const lon = Number(r[10]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !r[3]) continue;
  rows.push({
    region,
    municipality: (r[2] || '').trim() || 'Без муниципального образования',
    name: r[3].trim(),
    type: r[4].trim(),
    population: Number(r[5] || 0) || 0,
    lat: Math.round(lat * 1e6) / 1e6,
    lon: Math.round(lon * 1e6) / 1e6,
  });
}

const regions = {
  kostroma: { title: 'Костромская область', centerName: 'Кострома' },
  yaroslavl: { title: 'Ярославская область', centerName: 'Ярославль' },
  ivanovo: { title: 'Ивановская область', centerName: 'Иваново' },
};

// Центры районов, где крупнейший населённый пункт по данным — не райцентр.
const CENTER_OVERRIDES = {
  'Переславский район': 'Переславль-Залесский',
  'Ярославский район': 'Ярославль',
  'Ивановский район': 'Иваново',
};

function districtAliases(name) {
  const out = [];
  const add = s => {
    const v = s.trim().replace(/^Город\s+/i, '').replace(/\s+район$/i, '').trim();
    if (v && !out.includes(v)) out.push(v);
  };
  add(name);
  for (const part of name.split(/\s+и\s+/)) add(part);
  return out;
}

const data = {
  v: 1,
  source: 'Населённые пункты России: численность населения и географические координаты (Минздрав РФ; обработка АНО «ЦПУР»)',
  sourceUrl: 'https://github.com/NickyX3/russia_settlements',
  license: 'CC BY-NC-SA 4.0',
  origin: null,
  regions: {},
};

for (const [regionId, meta] of Object.entries(regions)) {
  const list = rows.filter(r => r.region === regionId);
  const byMun = new Map();
  for (const p of list) {
    if (!byMun.has(p.municipality)) byMun.set(p.municipality, []);
    byMun.get(p.municipality).push(p);
  }
  const findPlace = name => list
    .filter(p => p.name === name)
    .sort((a, b) => (Number(b.type === 'г') - Number(a.type === 'г')) || (b.population - a.population))[0];
  const municipalities = [];
  for (const [munName, places] of byMun) {
    let centerName = CENTER_OVERRIDES[munName] || '';
    let center = centerName ? findPlace(centerName) : null;
    if (!center) {
      const top = [...places].sort((a, b) => b.population - a.population)[0];
      center = top;
      centerName = top.name;
    }
    municipalities.push({
      n: munName,
      c: [center.name, center.lat, center.lon],
      a: districtAliases(munName),
      p: places
        .sort((a, b) => a.name.localeCompare(b.name, 'ru'))
        .map(p => [p.name, p.type, p.lat, p.lon]),
    });
  }
  municipalities.sort((a, b) => a.n.localeCompare(b.n, 'ru'));
  const center = findPlace(meta.centerName) || list[0];
  data.regions[regionId] = {
    title: meta.title,
    center: [center.name, center.lat, center.lon],
    municipalities,
  };
  if (regionId === 'kostroma') {
    data.origin = { name: center.name, lat: center.lat, lon: center.lon };
  }
}

fs.writeFileSync(OUT, JSON.stringify(data));
console.log('Записан', OUT, fs.statSync(OUT).size, 'байт');
for (const [id, reg] of Object.entries(data.regions)) {
  const n = reg.municipalities.reduce((s, m) => s + m.p.length, 0);
  console.log(' ', id, '— районов:', reg.municipalities.length, ', населённых пунктов:', n);
}
console.log('  начало отсчёта:', data.origin.name, data.origin.lat, data.origin.lon);
