// Один цикл обновления: сканирование открытых закупок ЕИС по ключевым словам,
// отбор заказчиков Костромской области, сборка снимка для страницы.
import { readFileSync } from 'node:fs';
import { EisSession, searchUrl } from './eis.mjs';
import { parseSearchPage } from './parse.mjs';
import { classifyRecord, seedCacheFromCards } from './region.mjs';
import { judge, isRoadTopic } from './relevance.mjs';
import { appendAuditRun, saveOrgCache, saveSnapshot } from './store.mjs';
// Срок подачи считаем так же, как в уведомлениях и командах бота: календарными
// днями от сегодняшней полуночи. Иначе страница писала бы «через 3 дн.», а бот
// про ту же закупку — «осталось 2 дня».
import { daysLeft } from './notify.mjs';

export const DEFAULT_KEYWORD = 'ремонт автомобильных дорог';
export const MAX_PAGES = 30;          // максимум страниц сканирования за цикл
const PAGE_SIZE = 100;
const CARD_BUDGET = 15;               // сколько карточек организаций проверять за цикл
const CUTOFF_DAYS = 180;              // раньше этого «возраста» обновления страницы не листаем
const BLOCK_MARK = 'подозрительная активность';

export class EisBlockedError extends Error {
  constructor() {
    super('ЕИС временно блокирует запросы («подозрительная активность»). Повторим позже.');
    this.code = 'BLOCKED';
  }
}

export function createSession() {
  return new EisSession();
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function toLocal(d) {
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function parseRuDate(s) {
  const m = (s || '').match(/(\d{2})\.(\d{2})\.(\d{4})/);
  if (!m) return null;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

function ageDays(ruDate) {
  const d = parseRuDate(ruDate);
  if (!d) return null;
  return (Date.now() - new Date(d + 'T00:00:00').getTime()) / 86_400_000;
}

// Страница выдачи с повторами: блокировку «подозрительная активность» не повторяем
async function fetchSearchPage(session, url, label) {
  let lastStatus = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    let r;
    try {
      r = await session.get(url, { label, timeoutMs: 60000 });
    } catch (e) {
      lastStatus = 0;
      await sleep(2500 * (attempt + 1));
      continue;
    }
    lastStatus = r.status;
    if (r.status === 200 && r.body.length > 10000 && !r.body.includes(BLOCK_MARK)) return r;
    if (r.body.includes(BLOCK_MARK) || r.status === 403) throw new EisBlockedError();
    if (r.status === 429 || r.status === 503) {
      await sleep(8000 + attempt * 10000);
      continue;
    }
    throw new Error(`ЕИС вернул HTTP ${r.status} (${label})`);
  }
  throw new Error(`ЕИС не отдал страницу (${label}), последний статус ${lastStatus}`);
}

export async function runRefresh({ keyword, session, orgCache, log = () => {}, onProgress = () => {} }) {
  const started = Date.now();
  const kw = String(keyword || '').trim() || DEFAULT_KEYWORD;
  log(`сканирую ЕИС: «${kw}»`);

  const all = [];
  const seen = new Set();
  let total = null;
  let totalPages = null;
  let pages = 0;

  for (let page = 1; page <= MAX_PAGES; page++) {
    if (page > 1) await sleep(1500 + Math.random() * 1200); // щадим ЕИС
    const r = await fetchSearchPage(session, searchUrl(kw, page), `страница ${page}`);

    const parsed = parseSearchPage(r.body);
    total = parsed.total.count ?? total;
    totalPages = total ? Math.ceil(total / PAGE_SIZE) : null;
    pages = page;
    for (const item of parsed.items) {
      if (seen.has(item.num)) continue;
      seen.add(item.num);
      all.push(item);
    }
    log(`страница ${page}${totalPages ? '/' + totalPages : ''}: +${parsed.items.length}, всего ${all.length}`);
    onProgress({ page, pages: totalPages, scanned: all.length, total });

    if (parsed.items.length < PAGE_SIZE) break;
    if (all.length >= 3000) break;

    // по сортировке «по дате обновления» дальше идут только старые записи
    const ages = parsed.items.map(it => ageDays(it.updated || it.placed)).filter(v => v !== null);
    if (ages.length && Math.min(...ages) > CUTOFF_DAYS && page >= 3) {
      log(`остановка: дальше извещения старше ${CUTOFF_DAYS} дней`);
      break;
    }
  }

  // Проверка региона заказчиков
  const cache = orgCache || {};
  const budget = { left: CARD_BUDGET };
  const onCard = () => saveOrgCache(cache);

  const roadTopic = isRoadTopic(kw);
  if (roadTopic) log('включён отбор по теме: только работы на дорогах');

  const items = [];
  const reviewItems = [];
  const offItems = [];
  const offReasons = {};
  let others = 0;
  let offCount = 0;

  const baseOf = rec => ({
    num: rec.num,
    law: rec.law,
    stage: rec.stage,
    object: rec.object,
    customer: rec.customer,
    orgCode: rec.orgCode,
    price: rec.price,
    placed: rec.placed,
    updated: rec.updated,
    deadline: rec.deadline,
    link: rec.link,
    daysLeft: daysLeft(rec.deadline),
  });

  for (const rec of all) {
    // Отсекаем закупки, попавшие в выдачу ЕИС из-за названия заказчика
    // или из-за слов «ремонт»/«обслуживание» (автомобили, спецтехника, оборудование).
    const verdict = roadTopic ? judge(rec.object) : { verdict: 'ok', reason: '' };

    if (verdict.verdict === 'off') {
      offCount++;
      offReasons[verdict.reason] = (offReasons[verdict.reason] || 0) + 1;
      if (offItems.length < 80) offItems.push({ ...baseOf(rec), reason: verdict.reason });
      if (offCount <= 5) log(`не по теме: ${String(rec.object || rec.num).slice(0, 90)} — ${verdict.reason}`);
      continue;
    }

    let res;
    try {
      res = await classifyRecord(rec, { session, cache, budget, onCard });
    } catch (e) {
      res = { verdict: 'unknown', verified: false, via: 'error' };
    }
    if (res.verdict !== 'kot') {
      others++;
      continue;
    }
    const left = daysLeft(rec.deadline);
    // В выдаче ЕИС по фильтру «Подача заявок» встречаются и старые архивные
    // извещения — оставляем только те, у которых срок подачи ещё не прошёл.
    if (left !== null && left < 0) continue;

    const base = baseOf(rec);
    if (verdict.verdict === 'review') {
      // Похоже на дорогу, но признаков мало: не выбрасываем и не выдаём за «своё»,
      // а показываем отдельным блоком «на проверку».
      if (reviewItems.length < 80) reviewItems.push({ ...base, reason: verdict.reason });
      continue;
    }
    items.push({
      ...base,
      regionVerified: res.verified,
      regionVia: res.via,
    });
  }

  items.sort((a, b) => {
    const da = a.deadline ? parseRuDate(a.deadline) : '9999-12-31';
    const db = b.deadline ? parseRuDate(b.deadline) : '9999-12-31';
    return da.localeCompare(db);
  });

  const sum = items.reduce((s, x) => s + (x.price || 0), 0);
  const soonest = items
    .map(x => x.daysLeft)
    .filter(d => d !== null && d >= 0)
    .sort((a, b) => a - b)[0];

  const now = new Date();

  // Страховка от «слишком широкого» запроса: если почти вся выдача не по теме,
  // дело не в фильтре, а в самом запросе — говорим об этом прямо на странице.
  let warn = null;
  if (roadTopic && all.length >= 30) {
    const offShare = offCount / all.length;
    if (offShare >= 0.6) {
      warn = `Запрос «${kw}» слишком широкий: ${Math.round(offShare * 100)}% выдачи ЕИС — не дорожные работы.`
        + ' Уточните запрос, например добавьте вид работ или район.';
    } else if (items.length === 0) {
      warn = `По запросу «${kw}» в Костромской области сейчас ничего не нашлось.`
        + ' Посмотрите блоки «на проверку» и «отсеяно» ниже — возможно, дело в правилах отбора.';
    }
  }

  const snapshot = {
    ok: true,
    keyword: kw,
    updatedAt: now.toISOString(),
    updatedAtLocal: toLocal(now),
    durationMs: Date.now() - started,
    scanned: all.length,
    total,
    totalPages,
    pages,
    matched: items.length,
    reviewed: reviewItems.length,
    others,
    offTopic: offCount,
    offReasons,
    reviewItems,
    offItems,
    warn,
    sum,
    soonestDays: soonest ?? null,
    items,
  };

  saveSnapshot(snapshot);
  saveOrgCache(cache);
  appendAuditRun({
    at: now.toISOString(),
    keyword: kw,
    scanned: all.length,
    matched: items.length,
    review: reviewItems.length,
    off: offCount,
    offReasons,
  });
  log(`готово: найдено ${items.length} закупок Костромской области из ${all.length} просмотренных`
    + (roadTopic ? ` (на проверку ${reviewItems.length}, не по теме отсеяно ${offCount})` : ''));
  return snapshot;
}

export function loadSeedOrgs() {
  return seedCacheFromCards(loadSeedCards());
}

function loadSeedCards() {
  try {
    return JSON.parse(readFileSync(new URL('../seed-orgs.json', import.meta.url), 'utf8'));
  } catch {
    return {};
  }
}
