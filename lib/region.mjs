// Определение региона заказчика: Костромская, Ярославская, Ивановская области.
//
// В выдаче ЕИС нет рабочего фильтра по региону заказчика (параметры customerPlace,
// customerPlaceCodes, region и т. п. сервер игнорирует — проверено на живой форме).
// Поэтому регион определяем сами, по трём признакам:
//
//  1) КОД ОРГАНИЗАЦИИ В ЕИС — самый быстрый и надёжный. Цифры 3–4 orgCode
//     обозначают регион регистрации заказчика: 41 — Костромская область,
//     71 — Ярославская, 33 — Ивановская. Проверено по учётным карточкам
//     организаций трёх областей: у всех совпало. Поэтому 44-ФЗ закупки с
//     «чужим» кодом отсеиваются сразу, без запроса карточки.
//     Осторожность: если код не из наших трёх, но название заказчика всё же
//     указывает на нашу область (например, необычный код у областной
//     организации), карточка всё равно проверяется — так нужное не потеряется.
//  2) НАЗВАНИЕ ЗАКАЗЧИКА: «Кострома…», «Ярославль…», «Иваново…», а также
//     названия районов/городов. Для названий, которые встречаются и в других
//     регионах (Ростов, Борисоглебск, Ивановское, Родники…), одного названия
//     мало — нужна карточка организации.
//  3) УЧЁТНАЯ КАРТОЧКА: ИНН (44… — Кострома, 76… — Ярославль, 37… — Иваново)
//     или адрес, где в начале указана область. Адрес проверяем только по
//     «ЯРОСЛАВСКАЯ ОБЛАСТЬ», а не по слову «Ярославская» где угодно: иначе
//     улица Ярославского в Якутии или село Ивановское во Владимирской области
//     дали бы ложный регион.
//
// У 223-ФЗ закупок orgCode часто пустой — там регион определяется по названию
// заказчика (как и раньше). Ничего не «угадываем» молча: спорные случаи идут
// в блок «на проверку», а отсеянное — в «отсеяно» с причиной.

import { textOf } from './parse.mjs';

const START = '(?<![А-ЯЁ])';
const END = '(?![А-ЯЁ])';

// Названия-«якоря», по которым регион виден сразу (после приведения к верхнему
// регистру). Остальные названия городов и районов — в districts: их проверяем
// по карточке, потому что тёзки есть в других областях.
export const REGIONS = [
  {
    id: 'kostroma',
    title: 'Костромская область',
    short: 'Кострома',
    inn: '44',
    orgGroup: '41',
    addressRe: /(?:^|[,;]\s*)КОСТРОМСКАЯ\s+(?:ОБЛАСТЬ|ОБЛ\.?)(?![А-ЯЁ])/,
    strong: [/КОСТРОМ/],
    districts: [
      /ГАЛИЧ/, /(?<![А-ЯЁ])БУЙ/, /(?<![А-ЯЁ])ШАРЬ/, /НЕРЕХТ/, /СУДИСЛАВЛ/,
      /ПАРФЕНЬЕВ/, /КОЛОГРИВ/, /ЧУХЛОМ/, /СОЛИГАЛИЧ/, /АНТРОПОВ/,
      /ПОНАЗЫРЕВ/, /КАДЫЙ/, /МАКАРЬЕВ/, /ОСТРОВСК/, /СУСАНИН/,
      /НЕЙСК/, new RegExp(START + 'НЕЯ' + END), /МАНТУРОВО/,
      /КРАСНОЕ-НА-ВОЛГЕ/, /ВОЛГОРЕЧЕНСК/, /ВОХОМ/, /МЕЖЕВ/, /ПАВИН/, /ПЫЩУГ/,
    ],
    // Названия, которые встречаются и в других областях: без карточки
    // (или без прямого упоминания области) принимать их нельзя.
    ambiguous: [/ОСТРОВСК/, /СУСАНИН/, /МАНТУРОВО/, /МАКАРЬЕВ/, new RegExp(START + 'НЕЯ' + END)],
  },
  {
    id: 'yaroslavl',
    title: 'Ярославская область',
    short: 'Ярославль',
    inn: '76',
    orgGroup: '71',
    addressRe: /(?:^|[,;]\s*)ЯРОСЛАВСКАЯ\s+(?:ОБЛАСТЬ|ОБЛ\.?)(?![А-ЯЁ])/,
    strong: [
      /ЯРОСЛАВСК[А-ЯЁ]*\s+ОБЛАСТ/,
      /ЯРОСЛАВСК[А-ЯЁ]*\s+(?:ГОРОДСК|ОБЛАСТН)/,
      /ЯРОСЛАВЛ[ЬЯЮЕМ]/,
      // Город Рыбинск (не путать с Рыбинским районом Красноярского края).
      /(?<![А-ЯЁ])РЫБИНСК(?:А|У|Е|ОМ)?(?![А-ЯЁ])/,
    ],
    districts: [
      /РЫБИНСК/, /ПЕРЕСЛАВЛ/, /УГЛИЧ/, /(?<![А-ЯЁ])РОСТОВ/, /ТУТАЕВ/, /ДАНИЛОВ/,
      /ПОШЕХОН/, /ЛЮБИМ/, /МЫШКИН/, /ГАВРИЛОВ[- ]?ЯМ/, /БОЛЬШЕСЕЛЬ/, /НЕКОУЗ/,
      /БРЕЙТОВО/, /БОРИСОГЛЕБ/, /КУРБА/, /ПРЕЧИСТОЕ/, /ПЕРВОМАЙСК/, /НЕКРАСОВСК/,
      /ЯРОСЛАВСК/,
    ],
    ambiguous: [
      /РЫБИНСК/, /(?<![А-ЯЁ])РОСТОВ/, /ДАНИЛОВ/, /БОРИСОГЛЕБ/, /КУРБА/,
      /ПРЕЧИСТОЕ/, /ПЕРВОМАЙСК/, /НЕКРАСОВСК/, /ЯРОСЛАВСК/,
    ],
  },
  {
    id: 'ivanovo',
    title: 'Ивановская область',
    short: 'Иваново',
    inn: '37',
    orgGroup: '33',
    addressRe: /(?:^|[,;]\s*)ИВАНОВСКАЯ\s+(?:ОБЛАСТЬ|ОБЛ\.?)(?![А-ЯЁ])/,
    strong: [
      /ИВАНОВСК[А-ЯЁ]*\s+ОБЛАСТ/,
      /ИВАНОВСК[А-ЯЁ]*\s+(?:ГОРОДСК|ОБЛАСТН)/,
      new RegExp(START + 'ИВАНОВ[ОА]' + END),
    ],
    districts: [
      /ИВАНОВСК/, /(?<![А-ЯЁ])ШУ[ЯЕЮЙ]/, /КИНЕШ[МЕ]/, /ВИЧУГ/, /ТЕЙКОВ/, /ФУРМАНОВ/,
      /ПРИВОЛЖСК/, /(?<![А-ЯЁ])ЮЖ[АС]/, /ЮРЬЕВЕЦ|ЮРЬЕВЦ/, /ПАЛЕХ/, /РОДНИК/, /НАВОЛОК/,
      /КОМСОМОЛЬСК/, /КОХМ/, /ГАВРИЛОВ[О-]?\s*ПОСАД/, /ПУЧЕЖ/, /ПЕСТЯК/,
      /ВЕРХН[А-ЯЁ]*ЛАНДЕХ/, /(?<![А-ЯЁ])ЛУХ/, /ИЛЬИНСК/, /ЛЕЖНЕВ/, /САВИН/,
      /ЗАВОЛЖСК/,
    ],
    ambiguous: [
      /ИВАНОВСК/, /(?<![А-ЯЁ])ШУ[ЯЕЮЙ]/, /ПРИВОЛЖСК/, /РОДНИК/, /КОМСОМОЛЬСК/,
      /(?<![А-ЯЁ])ЛУХ/, /ИЛЬИНСК/, /САВИН/, /ЗАВОЛЖСК/,
    ],
  },
];

export const REGION_IDS = REGIONS.map(r => r.id);
export const REGION_MAP = new Map(REGIONS.map(r => [r.id, r]));

// Коды региона в orgCode ЕИС (цифры 3–4 номера организации).
export const ORGCODE_REGIONS = {
  41: 'kostroma',
  71: 'yaroslavl',
  33: 'ivanovo',
};

export function regionTitle(id) {
  return REGION_MAP.get(id)?.title || '';
}

export function regionShort(id) {
  return REGION_MAP.get(id)?.short || '';
}

export function regionByOrgCode(code) {
  const s = String(code || '').trim();
  if (!/^\d{6,}$/.test(s)) return null;
  return ORGCODE_REGIONS[s.slice(2, 4)] || null;
}

// Что говорит название заказчика.
// { kind: 'strong'|'district'|'none', region: id|null, candidates: [id] }
// strong — название само по себе однозначно указывает на область;
// district — название города/района, которое может встретиться и в другом
// регионе: без карточки организации его принимать нельзя.
export function nameVerdict(name) {
  const n = String(name || '').toUpperCase();
  if (!n.trim()) return { kind: 'none', region: null, candidates: [], ambiguous: false };

  for (const r of REGIONS) {
    if (r.strong.some(re => re.test(n))) {
      return { kind: 'strong', region: r.id, candidates: [r.id], ambiguous: false };
    }
  }

  const candidates = [];
  for (const r of REGIONS) {
    if (r.districts.some(re => re.test(n))) candidates.push(r.id);
  }
  if (!candidates.length) return { kind: 'none', region: null, candidates: [], ambiguous: false };
  const ambiguous = candidates.length > 1
    || candidates.some(id => (REGION_MAP.get(id)?.ambiguous || []).some(re => re.test(n)));
  return {
    kind: 'district',
    region: candidates.length === 1 ? candidates[0] : null,
    candidates,
    ambiguous,
  };
}

// Что говорит учётная карточка организации.
export function cardVerdict(card) {
  if (!card) return null;
  const inn = String(card.inn || '').trim();
  if (/^\d{10,12}$/.test(inn)) {
    const byInn = REGIONS.find(r => inn.startsWith(r.inn));
    if (byInn) return byInn.id;
  }
  const addr = String(card.address || '').toUpperCase();
  for (const r of REGIONS) {
    if (r.addressRe.test(addr)) return r.id;
  }
  return 'other';
}

export async function fetchOrgCard(session, code) {
  const url = 'https://zakupki.gov.ru/epz/organization/view/info.html?organizationCode=' + code;
  const r = await session.get(url, { label: 'карточка ' + code, timeoutMs: 30000 });
  if (r.status !== 200 || r.body.length < 5000) {
    throw new Error('карточка недоступна (HTTP ' + r.status + ')');
  }
  const t = textOf(r.body);
  const address = (t.match(/Местонахождение\s+([\s\S]{5,400}?)\s+ОГРН/) || [])[1] || '';
  const inn = (t.match(/ИНН\s+(\d{10,12})/) || [])[1] || '';
  const fullName = (t.match(/Полное наименование\s+([\s\S]{5,400}?)\s+(?:Сокращенное наименование|ОГРН)/) || [])[1] || '';
  return { address: address.trim(), inn, fullName: fullName.trim() };
}

function normalizeCachedVerdict(v) {
  if (v === 'kot') return 'kostroma'; // старый кэш до расширения на три области
  if (v === 'kostroma' || v === 'yaroslavl' || v === 'ivanovo' || v === 'other') return v;
  return null;
}

// Классификация одной записи выдачи.
// ctx = { session, cache, budget, onCard }
// Возвращает { verdict: 'kostroma'|'yaroslavl'|'ivanovo'|'other'|'unknown',
//              verified, via }.
export async function classifyRecord(rec, ctx = {}) {
  const code = String(rec.orgCode || '').trim();
  const cache = ctx.cache || {};

  // 1. Код организации в ЕИС: 41/71/33 — сразу наш регион.
  const byCode = regionByOrgCode(code);
  if (byCode) return { verdict: byCode, verified: true, via: 'orgcode' };

  // 2. Кэш проверенных ранее организаций.
  const cached = code ? cache[code] : null;
  if (cached) {
    const cv = normalizeCachedVerdict(cached.verdict);
    if (cv) return { verdict: cv, verified: cached.verified !== false, via: cached.checkSource || 'cache' };
  }

  // 3. Название заказчика.
  const nv = nameVerdict(rec.customer);
  if (nv.kind === 'none') return { verdict: 'other', verified: false, via: 'name' };

  // 4. Код есть, но не из наших групп: название может быть обманчивым
  //    (тёзки в других регионах) — проверяем карточку, чтобы не потерять
  //    и не принять чужое.
  if (code && ctx.session) {
    if (ctx.budget && ctx.budget.left <= 0) {
      const fallback = nv.kind === 'strong' || (nv.kind === 'district' && !nv.ambiguous)
        ? (nv.region || 'unknown')
        : 'unknown';
      return { verdict: fallback, verified: false, via: 'token-pending' };
    }
    if (ctx.budget) ctx.budget.left--;
    try {
      const card = await fetchOrgCard(ctx.session, code);
      const v = cardVerdict(card) || 'other';
      const entry = {
        inn: card.inn,
        address: card.address,
        fullName: card.fullName,
        verdict: v,
        verified: true,
        checkSource: 'card',
        checkedAt: new Date().toISOString(),
      };
      if (ctx.cache) ctx.cache[code] = entry;
      if (ctx.onCard) ctx.onCard(code, entry);
      return { verdict: v, verified: true, via: 'card' };
    } catch (e) {
      // Карточка недоступна — доверяем названию, если оно однозначное.
      const fallback = nv.kind === 'strong' || (nv.kind === 'district' && !nv.ambiguous)
        ? (nv.region || 'other')
        : 'other';
      if (ctx.cache) {
        ctx.cache[code] = {
          verdict: fallback,
          verified: false,
          checkSource: 'token',
          error: String((e && e.message) || e),
          checkedAt: new Date().toISOString(),
        };
      }
      return { verdict: fallback, verified: false, via: 'token' };
    }
  }

  // 5. Без кода (чаще 223-ФЗ) — доверяем только однозначному названию.
  //    «Ивановский» есть в Санкт-Петербурге и Амурской области, «Ростов» —
  //    в Ростовской, «Родники» — в Подмосковье; без карточки не гадаем.
  if (nv.kind === 'strong' && nv.region) return { verdict: nv.region, verified: false, via: 'token' };
  if (nv.kind === 'district' && !nv.ambiguous && nv.region) {
    return { verdict: nv.region, verified: false, via: 'token' };
  }
  return {
    verdict: 'unknown',
    verified: false,
    via: nv.kind === 'district' ? 'token-ambiguous' : 'name',
  };
}

export function seedCacheFromCards(seed) {
  const out = {};
  for (const [code, rec] of Object.entries(seed || {})) {
    if (!rec) continue;
    const v = cardVerdict(rec);
    if (v && v !== 'other') {
      out[code] = {
        inn: rec.inn,
        address: rec.address,
        fullName: rec.fullName || '',
        verdict: v,
        verified: true,
        checkSource: 'seed',
        checkedAt: new Date().toISOString(),
      };
    }
  }
  return out;
}
