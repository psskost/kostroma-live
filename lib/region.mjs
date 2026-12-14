// Определение принадлежности заказчика к Костромской области.
// Фильтра по региону в выдаче ЕИС нет, поэтому:
//  1) сильный признак — «КОСТРОМ» в названии заказчика (область, город, Костромаавтодор);
//  2) названия районов области — проверяются по учётной карточке организации (кэш);
//  3) карточка организации: адрес содержит «Костромская» либо ИНН начинается с 44.

import { textOf } from './parse.mjs';

const STRONG = [/КОСТРОМ/];

// Районы и города Костромской области. Названия местами пересекаются с другими
// регионами (Мантурово, Сусанино, Островское...), поэтому проверяем по карточке.
const DISTRICT = [
  /ГАЛИЧ/,
  /\bБУЙСК/,
  /\bБУЙ\b/,
  /ШАРЬ/,
  /НЕРЕХТ/,
  /СУДИСЛАВЛ/,
  /ПАРФЕНЬЕВ/,
  /КОЛОГРИВ/,
  /ЧУХЛОМ/,
  /СОЛИГАЛИЧ/,
  /АНТРОПОВ/,
  /ПОНАЗЫРЕВ/,
  /КАДЫЙ/,
  /МАКАРЬЕВ/,
  /ОСТРОВСК/,
  /СУСАНИН/,
  /НЕЙСК/,
  /МАНТУРОВО/,
  /КРАСНОЕ-НА-ВОЛГЕ/,
  /ВОЛГОРЕЧЕНСК/,
];

export function nameVerdict(name) {
  const n = (name || '').toUpperCase();
  if (STRONG.some(re => re.test(n))) return 'strong';
  if (DISTRICT.some(re => re.test(n))) return 'district';
  return 'none';
}

export function cardVerdict(card) {
  if (!card) return null;
  const inn = (card.inn || '').trim();
  const addr = (card.address || '').toUpperCase();
  if (inn.startsWith('44') || /КОСТРОМСК/.test(addr)) return 'kot';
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

// Классификация одной записи выдачи.
// ctx = { session, cache, budget, onCard }
export async function classifyRecord(rec, ctx) {
  const code = rec.orgCode || '';
  const cached = code ? ctx.cache[code] : null;
  if (cached && cached.verdict) {
    return { verdict: cached.verdict, verified: true, via: cached.checkSource || 'cache' };
  }

  const verdictBy = nameVerdict(rec.customer);

  if (verdictBy === 'strong') {
    return { verdict: 'kot', verified: false, via: 'name' };
  }
  if (verdictBy === 'none') {
    return { verdict: 'other', verified: false, via: 'name' };
  }

  // Название района: нужна карточка организации
  if (!code) return { verdict: 'kot', verified: false, via: 'token' };
  if (ctx.budget.left <= 0) return { verdict: 'kot', verified: false, via: 'token-pending' };

  ctx.budget.left--;
  try {
    const card = await fetchOrgCard(ctx.session, code);
    const v = cardVerdict(card) || 'other';
    ctx.cache[code] = {
      inn: card.inn,
      address: card.address,
      fullName: card.fullName,
      verdict: v,
      verified: true,
      checkSource: 'card',
      checkedAt: new Date().toISOString(),
    };
    if (ctx.onCard) ctx.onCard(code, ctx.cache[code]);
    return { verdict: v, verified: true, via: 'card' };
  } catch (e) {
    // не смогли проверить — доверяем названию района
    ctx.cache[code] = {
      verdict: 'kot',
      verified: false,
      checkSource: 'token',
      error: String(e.message || e),
      checkedAt: new Date().toISOString(),
    };
    return { verdict: 'kot', verified: false, via: 'token' };
  }
}

export function seedCacheFromCards(seed) {
  const out = {};
  for (const [code, rec] of Object.entries(seed || {})) {
    if (!rec) continue;
    const v = cardVerdict(rec) || 'other';
    if (v === 'kot') {
      out[code] = {
        inn: rec.inn,
        address: rec.address,
        fullName: rec.fullName || '',
        verdict: 'kot',
        verified: true,
        checkSource: 'seed',
        checkedAt: new Date().toISOString(),
      };
    }
  }
  return out;
}
