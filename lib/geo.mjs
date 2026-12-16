// Расстояние от Костромы до места закупки.
//
// Место берём из текста объекта закупки: населённый пункт ищем в справочнике
// населённых пунктов трёх областей (lib/geo-data.json, данные Минздрава РФ /
// АНО «ЦПУР», CC BY-NC-SA 4.0). Если населённый пункт не назван или его не
// удалось надёжно опознать — берём центр района, а если и района нет — центр
// области. Расстояние считается по прямой (формула гаверсинуса) от центра
// Костромы до найденной точки; в интерфейсе оно показывается с «≈».
import fs from 'node:fs';

const DATA = JSON.parse(fs.readFileSync(new URL('./geo-data.json', import.meta.url), 'utf8'));

export const GEO_DATA = DATA;
export const KOSTROMA = DATA.origin;
export const GEO_ATTRIBUTION = `${DATA.source}; ${DATA.license}; ${DATA.sourceUrl}`;

const EARTH_RADIUS_KM = 6371.0088;

// Сокращения, которые ломают поиск населённого пункта, если их не склеить.
// Например, «р. п. Поречье-Рыбное» иначе распадается на токены «р», «п».
function prepare(raw) {
  let t = String(raw || '').toLowerCase().replace(/ё/g, 'е');
  // Регион в тексте объекта не помогает выбрать населённый пункт, а фамилии
  // вроде «Ярославская» могут ложно совпасть с районом/городом. Убираем
  // «Ярославская область», «Костромской области» и т. п.
  t = t.replace(/\b(костромск|ярославск|ивановск)[а-я]*\s+обл[а-я]*\.?/g, ' ');
  t = t.replace(/\bр\s*\.\s*п\s*\.?/g, ' рп ');
  t = t.replace(/\bс\s*\.\s*п\s*\.?/g, ' сп ');
  t = t.replace(/\bн\s*\.\s*п\s*\.?/g, ' нп ');
  t = t.replace(/\bп\s*\/\s*ст\s*\.?/g, ' пст ');
  t = t.replace(/\bж\s*\/\s*д\b/g, ' жд ');
  t = t.replace(/\bр\s*-\s*н\s*\.?/g, ' район ');
  t = t.replace(/\bр\s*-\s*на\s*\.?/g, ' района ');
  t = t.replace(/\bр\s*-\s*не\s*\.?/g, ' районе ');
  t = t.replace(/[-–—/\\]/g, ' ');
  return t;
}

function tokens(raw) {
  return prepare(raw).split(/[^a-zа-я0-9]+/).filter(Boolean);
}

function words(raw) {
  return prepare(raw).split(/[^a-zа-я0-9]+/).filter(Boolean);
}

export function commonPrefixLength(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

// Словарь окончаний нужен, чтобы «Рыбинск» совпал с «Рыбинске», а
// «Ивановское» — с «Ивановского», но при этом не совпал с «Ивановский»
// (это разные топонимы) и «Прибрежный» не совпал с «Прибрежное».
const ADJECTIVE_ENDINGS = {
  'ый': ['', 'ый', 'ий', 'ой', 'ого', 'его', 'ому', 'ему', 'ым', 'им', 'ом', 'ем', 'ые', 'ие', 'ых', 'их', 'ыми', 'ими'],
  'ий': ['', 'ый', 'ий', 'ой', 'ого', 'его', 'ому', 'ему', 'ым', 'им', 'ом', 'ем', 'ые', 'ие', 'ых', 'их', 'ыми', 'ими'],
  'ой': ['', 'ый', 'ий', 'ой', 'ого', 'его', 'ому', 'ему', 'ым', 'им', 'ом', 'ем', 'ые', 'ие', 'ых', 'их', 'ыми', 'ими'],
  'ое': ['', 'ое', 'ее', 'ого', 'его', 'ому', 'ему', 'ым', 'им', 'ом', 'ем', 'ые', 'ие', 'ых', 'их', 'ыми', 'ими'],
  'ее': ['', 'ое', 'ее', 'ого', 'его', 'ому', 'ему', 'ым', 'им', 'ом', 'ем', 'ые', 'ие', 'ых', 'их', 'ыми', 'ими'],
  'ая': ['', 'ая', 'яя', 'ой', 'ей', 'ую', 'юю', 'ые', 'ие', 'ых', 'их', 'ым', 'им', 'ыми', 'ими'],
  'яя': ['', 'ая', 'яя', 'ой', 'ей', 'ую', 'юю', 'ые', 'ие', 'ых', 'их', 'ым', 'им', 'ыми', 'ими'],
};
const NOUN_ENDINGS = {
  feminine: ['', 'а', 'я', 'ы', 'и', 'е', 'у', 'ю', 'ой', 'ей', 'ою', 'ею'],
  neuter: ['', 'о', 'е', 'а', 'я', 'у', 'ю', 'ом', 'ем'],
  soft: ['', 'ь', 'я', 'ю', 'е', 'ем', 'и', 'ей'],
  j: ['', 'й', 'я', 'ю', 'е', 'ем', 'и', 'ев', 'ей'],
  consonant: ['', 'а', 'я', 'у', 'ю', 'ом', 'ем', 'е', 'ы', 'и', 'ов', 'ев', 'ам', 'ям', 'ами', 'ями', 'ах', 'ях'],
};

// Как меняется конец слова из справочника при склонении в тексте.
function endingInfo(dictWord) {
  for (const [end, allowed] of Object.entries(ADJECTIVE_ENDINGS)) {
    if (dictWord.endsWith(end) && dictWord.length > end.length + 2) {
      return { stemLen: dictWord.length - end.length, allowed: new Set(allowed) };
    }
  }
  if (dictWord.endsWith('а') || dictWord.endsWith('я')) {
    return { stemLen: dictWord.length - 1, allowed: new Set(NOUN_ENDINGS.feminine) };
  }
  if (dictWord.endsWith('о') || dictWord.endsWith('е')) {
    return { stemLen: dictWord.length - 1, allowed: new Set(NOUN_ENDINGS.neuter) };
  }
  if (dictWord.endsWith('ь')) {
    return { stemLen: dictWord.length - 1, allowed: new Set(NOUN_ENDINGS.soft) };
  }
  if (dictWord.endsWith('й')) {
    return { stemLen: dictWord.length - 1, allowed: new Set(NOUN_ENDINGS.j) };
  }
  return { stemLen: dictWord.length, allowed: new Set(NOUN_ENDINGS.consonant) };
}

// Совпадают ли слово из справочника (dictWord) и слово из текста (textWord).
// Это не полная морфология, а аккуратное склонение топонимов: основы должны
// совпасть, а окончание текста — быть допустимой формой для этого типа слова.
export function wordMatch(dictWord, textWord) {
  if (!dictWord || !textWord) return false;
  if (dictWord === textWord) return true;
  const info = endingInfo(dictWord);
  if (textWord.length < info.stemLen) return false;
  if (commonPrefixLength(dictWord, textWord) < info.stemLen) return false;
  return info.allowed.has(textWord.slice(info.stemLen));
}

// Слова-маркеры перед названием населённого пункта: «г. Углич», «п. Лось»,
// «с. Ивановское», «д. Зубово», «рп Поречье-Рыбное», «нас. пункта Зубово».
const PLACE_CUES = new Set([
  'г', 'гор', 'город', 'города', 'городе', 'городом', 'городу', 'града',
  'п', 'пос', 'поселок', 'поселка', 'поселке', 'поселком', 'поселку',
  'рп', 'пгт', 'с', 'село', 'села', 'селе', 'селом', 'селу', 'сел',
  'д', 'дер', 'деревня', 'деревни', 'деревне', 'деревней', 'деревню', 'деревни',
  'ст', 'станция', 'станции', 'станцию', 'станц',
  'пст', 'м', 'местечко', 'местечка', 'местечке', 'хутор', 'хутора', 'хуторе',
  'нп', 'нас', 'населенного', 'населенный', 'населенном', 'пункт', 'пункта', 'пункте',
]);

// Слова, которые превращают упоминание в название района/округа/поселения.
// Так «Ростовская ЦРБ» не считается указанием на Ростовский район.
const ADMIN_WORDS = new Set([
  'район', 'района', 'районе', 'району', 'районом', 'районы', 'районов',
  'муниципальный', 'муниципального', 'муниципальном', 'муниципальному', 'муниципальным',
  'муниципальная', 'муниципальное', 'муниципальные', 'муниципальных',
  'округ', 'округа', 'округе', 'округу', 'округом', 'округов',
  'окружной', 'окружная', 'окружное', 'окружные',
  'поселение', 'поселения', 'поселению', 'поселением', 'поселении', 'поселений',
  'городской', 'городского', 'городском', 'городскому', 'городским',
  'городская', 'городское', 'городские', 'городских',
  'сельский', 'сельского', 'сельском', 'сельскому', 'сельским',
  'сельская', 'сельское', 'сельские', 'сельских',
]);

export function normalizePlaceName(name) {
  return words(name).join(' ');
}

export function buildIndex(data = DATA) {
  const regions = {};
  for (const [id, reg] of Object.entries(data.regions)) {
    regions[id] = {
      id,
      title: reg.title,
      center: { name: reg.center[0], lat: reg.center[1], lon: reg.center[2] },
      municipalities: reg.municipalities.map((m, index) => ({
        index,
        name: m.n,
        center: { name: m.c[0], lat: m.c[1], lon: m.c[2] },
        aliases: (m.a || []).map(words).filter(a => a.length),
        places: m.p.map(p => ({ name: p[0], type: p[1], lat: p[2], lon: p[3] })),
      })),
    };
  }
  return regions;
}

const REGIONS = buildIndex();

export function haversineKm(a, b) {
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

function matchWordsAt(textTokens, start, nameWords) {
  if (start + nameWords.length > textTokens.length) return false;
  for (let i = 0; i < nameWords.length; i++) {
    if (!wordMatch(nameWords[i], textTokens[start + i])) return false;
  }
  return true;
}

function isDistrictContext(t, index, matchedLength) {
  return ADMIN_WORDS.has(t[index + matchedLength] || '');
}

function addressStart(t) {
  const markers = ['адресу', 'адрес', 'место', 'местоположение', 'объекта'];
  let best = -1;
  for (let i = 0; i < t.length; i++) {
    if (markers.includes(t[i])) best = i;
  }
  return best;
}

function findDistricts(t, region) {
  const found = [];
  for (const mun of region.municipalities) {
    for (const alias of mun.aliases) {
      for (let i = 0; i + alias.length <= t.length; i++) {
        if (!matchWordsAt(t, i, alias)) continue;
        const after = t[i + alias.length] || '';
        if (!ADMIN_WORDS.has(after)) continue;
        // Сильная ссылка на район/округ важнее «городского/сельского поселения»,
        // но и последняя годится, если другой нет.
        const strength = /^(район|муниципальн|округ)/.test(after) ? 2 : 1;
        found.push({ mun, index: i, strength });
      }
    }
  }
  return found;
}

function bestPlaceMatch(t, region) {
  const addrAt = addressStart(t);
  const found = [];
  for (const mun of region.municipalities) {
    for (const place of mun.places) {
      const nameWords = words(place.name);
      if (!nameWords.length) continue;
      for (let i = 0; i + nameWords.length <= t.length; i++) {
        if (!matchWordsAt(t, i, nameWords)) continue;
        const prev = t[i - 1] || '';
        const cue = PLACE_CUES.has(prev);
        const districtContext = isDistrictContext(t, i, nameWords.length);
        const exact = nameWords.every((w, k) => w === t[i + k]);
        found.push({
          place, mun, start: i,
          cue, districtContext, exact,
          afterAddress: addrAt >= 0 && i > addrAt,
        });
      }
    }
  }
  return found;
}

function isSettlementType(type) {
  return ['г', 'пгт', 'рп', 'п', 'с', 'д', 'ст', 'м', 'п/ст', 'ж/д ст'].includes(String(type || ''));
}

function roundKm(km) {
  if (!Number.isFinite(km)) return null;
  if (km < 20) return Math.max(0, Math.round(km));
  return Math.max(5, Math.round(km / 5) * 5);
}

function result(place, km, basis, extra = {}) {
  return {
    km: roundKm(km),
    place: place.name,
    basis,
    lat: place.lat,
    lon: place.lon,
    ...extra,
  };
}

// Основная функция: по закупке (region + object) вернуть расстояние.
// Возвращает null, если надёжно определить место не удалось (для Костромской
// области в этом случае лучше не показывать «0 км», чем соврать).
export function locateProcurement(item) {
  const region = REGIONS[item && item.region];
  if (!region) return { km: null, place: '', basis: 'unknown' };
  const text = String(item.object || '');
  const t = tokens(text);
  if (!t.length) {
    return region.id === 'kostroma'
      ? { km: null, place: '', basis: 'unknown' }
      : result(region.center, haversineKm(KOSTROMA, region.center), 'region');
  }

  const districts = findDistricts(t, region);
  const districtSet = new Set(districts.map(d => d.mun.index));
  const matches = bestPlaceMatch(t, region);
  let strictCue = matches.filter(m => m.cue && !m.districtContext);

  // Явно названный населённый пункт («п. Лось», «с. Ивановское», «г. Углич»)
  // важнее района. Если таких несколько — сначала берём те, что относятся к
  // упомянутому району, затем адресную часть («по адресу: …»).
  if (strictCue.length) {
    let pool = strictCue;
    if (districtSet.size) {
      const inDistrict = pool.filter(m => districtSet.has(m.mun.index));
      if (inDistrict.length) pool = inDistrict;
    }
    pool = [...pool].sort((a, b) =>
      (Number(b.afterAddress) - Number(a.afterAddress))
      || (Number(b.exact) - Number(a.exact))
      || (Number(isSettlementType(b.place.type)) - Number(isSettlementType(a.place.type)))
      || (a.start - b.start));
    // Если в одной области несколько одинаково названных сёл и район не указан,
    // не угадываем: лучше показать центр области, чем чужое село за 200 км.
    const poolMunis = new Set(pool.map(m => m.mun.index));
    if (poolMunis.size === 1) {
      const chosen = pool[0];
      return result(chosen.place, haversineKm(KOSTROMA, chosen.place), 'locality', {
        municipality: chosen.mun.name,
      });
    }
  }

  // Назван только район/округ/поселение — берём его центр. Например,
  // «в Некоузском муниципальном округе» → Новый Некоуз.
  if (districts.length) {
    const ranked = [...districts].sort((a, b) => b.strength - a.strength || a.index - b.index);
    const mun = ranked[0].mun;
    return result(mun.center, haversineKm(KOSTROMA, mun.center), 'district', {
      municipality: mun.name,
    });
  }

  // Население без «г./с./д.» и без района: принимаем, только если в области
  // нашёлся ровно один подходящий населённый пункт (или все варианты в одном
  // районе — тогда расстояние всё равно сопоставимо).
  const plain = matches.filter(m => !m.districtContext);
  if (plain.length) {
    const uniqueMun = new Set(plain.map(m => m.mun.index));
    if (uniqueMun.size === 1) {
      const pool = plain.sort((a, b) => Number(b.exact) - Number(a.exact) || a.start - b.start);
      return result(pool[0].place, haversineKm(KOSTROMA, pool[0].place), 'locality', {
        municipality: pool[0].mun.name,
      });
    }
    if (plain.length === 1) {
      return result(plain[0].place, haversineKm(KOSTROMA, plain[0].place), 'locality', {
        municipality: plain[0].mun.name,
      });
    }
  }

  // Ничего надёжного. Для Ярославской и Ивановской областей показываем
  // расстояние до центра области (с пометкой в подсказке), для Костромской —
  // не показываем, чтобы «центр области» не превратился в ложный «0 км».
  if (region.id === 'kostroma') return { km: null, place: '', basis: 'unknown' };
  return result(region.center, haversineKm(KOSTROMA, region.center), 'region');
}

// Добавляет к закупке поля distanceKm / distancePlace / distanceBasis.
export function withDistance(item) {
  if (!item || typeof item !== 'object') return item;
  const loc = locateProcurement(item);
  const out = { ...item };
  if (loc && loc.km != null) {
    out.distanceKm = loc.km;
    out.distancePlace = loc.place;
    out.distanceBasis = loc.basis;
    if (loc.municipality) out.distanceMunicipality = loc.municipality;
  } else {
    delete out.distanceKm;
    delete out.distancePlace;
    delete out.distanceBasis;
    delete out.distanceMunicipality;
  }
  return out;
}

export function withDistanceAll(items) {
  return (Array.isArray(items) ? items : []).map(withDistance);
}

// Для подсказки в интерфейсе.
export function distanceTitle(item) {
  if (!item || item.distanceKm == null) return '';
  const km = item.distanceKm;
  const place = item.distancePlace || '';
  const tail = item.distanceBasis === 'region'
    ? (place ? `центр области (${place}) — точное место в объекте не распознано` : 'центр области')
    : item.distanceBasis === 'district'
      ? `центр района (${place})`
      : (place ? `населённый пункт: ${place}` : 'населённый пункт из объекта');
  return `≈ ${km} км от Костромы по прямой; ${tail}`;
}

export const _internals = { prepare, tokens, words };
