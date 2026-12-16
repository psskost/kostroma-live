// Один цикл обновления: сканирование открытых закупок ЕИС по темам
// (дороги, благоустройство, зимнее содержание), отбор заказчиков трёх
// областей (Костромской, Ярославской, Ивановской), сборка снимка для страницы.
import { readFileSync } from 'node:fs';
import { EisSession, searchUrl } from './eis.mjs';
import { parseSearchPage } from './parse.mjs';
import { classifyRecord, seedCacheFromCards, REGION_IDS, regionTitle, kostromaCityVerdict } from './region.mjs';
import { judgeFor, judgeWinter, TOPIC_JUDGES } from './relevance.mjs';
import { TOPIC_IDS, topicTitle, resolveSearch } from './topics.mjs';
import { runAiRecommendations, aiConfig } from './ai.mjs';
import { adjustFullAiResult, finalizeFullSelectionItem } from './full-selection.mjs';
import { GEO_ATTRIBUTION, KOSTROMA, withDistanceAll } from './geo.mjs';
import { appendAuditRun, saveOrgCache, saveSnapshot } from './store.mjs';
// Срок подачи считаем так же, как в уведомлениях и командах бота: календарными
// днями от сегодняшней полуночи. Иначе страница писала бы «через 3 дн.», а бот
// про ту же закупку — «осталось 2 дня».
import { daysLeft } from './notify.mjs';

// Совместимость: раньше приложение искало только этот запрос.
export const DEFAULT_KEYWORD = 'ремонт автомобильных дорог';
export const PAGE_SIZE = 100;
// Сколько страниц листать по одному запросу. «Благоустройство» — очень широкий
// запрос (больше 4300 открытых закупок), поэтому ему даём больше страниц.
export const MAX_PAGES = Math.max(1, Number(process.env.MAX_PAGES_PER_QUERY) || 15);
export const MAX_PAGES_BROAD = Math.max(MAX_PAGES, Number(process.env.MAX_PAGES_BROAD) || 20);
const CARD_BUDGET = Math.max(0, Number(process.env.CARD_BUDGET) || 25);
// Отдельный лимит на карточки для проверки города Костромы (зимняя тема):
// регион у 44-ФЗ уже известен по orgCode, а город приходится смотреть в
// карточке. Кэш общий, поэтому повторно карточки не запрашиваются.
const CITY_CARD_BUDGET = Math.max(0, Number(process.env.CITY_CARD_BUDGET) || 30);
const CUTOFF_DAYS = 180;              // раньше этого «возраста» обновления страницы не листаем
const BLOCK_MARK = 'подозрительная активность';
const MAX_PAGES_TOTAL = Math.max(1, Number(process.env.MAX_PAGES_TOTAL) || 70); // страховка от слишком долгого цикла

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

// «Благоустройство» — широкий запрос: листаем больше страниц, чем остальным.
function pageCapFor(query) {
  return /^благоустройство$/i.test(String(query || '').trim()) ? MAX_PAGES_BROAD : MAX_PAGES;
}

// Страница выдачи с повторами. Блокировку «подозрительная активность» не
// повторяем, а вот HTTP 502/500/504 у ЕИС бывает кратковременным: 16.12.2026
// после 22:55 он отдавал 502 то на одной странице, то на другой, хотя через
// несколько секунд та же страница открывалась. Поэтому делаем паузу и пробуем
// ещё раз, не обрывая весь цикл с первого такого ответа.
async function fetchSearchPage(session, url, label, log = () => {}) {
  let lastStatus = 0;
  let rateTries = 0;
  // До шести попыток: при кратковременных 500/502/504 пауза растёт 3 → 6 → 9 → 12 → 15 с.
  // Если ЕИС отдаёт 502 подряд на одной странице, цикл всё равно завершится
  // ошибкой и повторится позже; старый снимок при этом сохраняется.
  for (let attempt = 0; attempt < 6; attempt++) {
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
    if (r.status === 500 || r.status === 502 || r.status === 504) {
      if (attempt < 5) {
        const wait = 3000 + attempt * 3000;
        log(`ЕИС временно вернул HTTP ${r.status} (${label}) — повторяю через ${Math.round(wait / 1000)} с`);
        await sleep(wait);
      }
      continue;
    }
    if (r.status === 429 || r.status === 503) {
      if (rateTries < 2) {
        await sleep(8000 + rateTries * 10000);
        rateTries++;
        continue;
      }
      throw new Error(`ЕИС вернул HTTP ${r.status} (${label})`);
    }
    throw new Error(`ЕИС вернул HTTP ${r.status} (${label})`);
  }
  throw new Error(`ЕИС не отдал страницу (${label}), последний статус ${lastStatus}`);
}

function baseOf(rec) {
  return {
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
  };
}

function sortByDeadline(a, b) {
  const da = a.deadline ? parseRuDate(a.deadline) : '9999-12-31';
  const db = b.deadline ? parseRuDate(b.deadline) : '9999-12-31';
  return da.localeCompare(db);
}

// Полный отбор: объективные проверки (срок, регион, зимний город) — кодом,
// смысл (наша / не наша / проверить) — DeepSeek. Правила relevance.mjs здесь
// не участвуют и ничего не отсеивают.
// Собирает кандидатов для ИИ. Вынесено отдельно, чтобы проверять без сети и ИИ.
export async function collectFullAiCandidates({ records, session, cache, budget, cityBudget, onCard }) {
  const candidates = [];
  let others = 0;
  let winterOutOfCity = 0;
  let expired = 0;

  for (const { rec, topics: foundTopics } of records.values()) {
    const left = daysLeft(rec.deadline);
    if (left !== null && left < 0) {
      expired++;
      continue;
    }
    const sourceTopics = TOPIC_IDS.filter(id => foundTopics.has(id));
    const onlyWinter = sourceTopics.length > 0 && sourceTopics.every(id => id === 'winter');

    let res;
    try {
      res = await classifyRecord(rec, { session, cache, budget, onCard });
    } catch {
      res = { verdict: 'unknown', verified: false, via: 'error' };
    }
    if (!REGION_IDS.includes(res.verdict)) {
      others++;
      if (onlyWinter) winterOutOfCity++;
      continue;
    }

    // Город Кострома нужен и для зимнего ограничения, и как подсказка ИИ.
    let city = { city: false, via: 'other-region' };
    if (res.verdict === 'kostroma') {
      try {
        city = await kostromaCityVerdict(rec, { session, cache, budget: cityBudget, onCard });
      } catch {
        city = { city: false, via: 'error' };
      }
    }

    // Записи, найденные только зимними запросами, вне города Костромы и
    // действительно про зимнее содержание (снег/наледь/зимний период), не
    // показываем — как и раньше. Но если зимний запрос вытащил обычное
    // содержание дорог без зимних признаков, не выбрасываем его до ИИ: он
    // может быть нашим дорожным контрактом. Найденные по дорогам/благоустройству
    // идут в ИИ всегда; если он сочтёт их зимними вне Костромы, сработает
    // adjustFullAiResult.
    if (onlyWinter && !city.city && judgeWinter(rec.object).verdict !== 'off') {
      winterOutOfCity++;
      continue;
    }

    const sourceTitles = sourceTopics.map(topicTitle).filter(Boolean);
    candidates.push({
      ...baseOf(rec),
      region: res.verdict,
      regionTitle: regionTitle(res.verdict),
      regionVerified: res.verified,
      regionVia: res.via,
      // Пока это только поисковые темы; окончательные темы поставит ИИ.
      topics: sourceTopics,
      topicTitles: sourceTitles,
      sourceTopics,
      sourceTopicTitles: sourceTitles,
      cityConfirmed: city.city === true,
      cityVia: city.via || '',
    });
  }
  return { candidates, others, winterOutOfCity, expired };
}

export async function runFullSelection({
  records, plan, session, cache, budget, cityBudget, onCard, aiCfg, log,
  aiRunner = runAiRecommendations,
}) {
  const { candidates, others, winterOutOfCity, expired } = await collectFullAiCandidates({
    records, session, cache, budget, cityBudget, onCard,
  });

  log(`ИИ-отбор: просмотрено ${records.size}, кандидатов после срока, региона и зимнего ограничения — ${candidates.length}`
    + (expired ? ` (истёкших ${expired})` : '')
    + (winterOutOfCity ? `; зимних вне Костромы отсеяно ${winterOutOfCity}` : '')
    + (others ? `; вне трёх областей ${others}` : ''));

  let ai;
  let items = [];
  let reviewItems = [];
  let hiddenByAi = [];

  if (!candidates.length) {
    const r = await aiRunner({
      items: [],
      config: aiCfg,
      context: { mode: plan.mode },
      log,
      adjust: adjustFullAiResult,
    });
    ai = r.summary;
  } else {
    const r = await aiRunner({
      items: candidates,
      config: aiCfg,
      context: { mode: plan.mode },
      log,
      adjust: adjustFullAiResult,
    });
    // Если ИИ не проверил ни одной закупки из-за ошибки, не подменяем результат
    // правилами и не сохраняем пустой список: отдаём ошибку, чтобы сервер оставил
    // прошлый снимок и повторил цикл.
    if (r.summary.checked === 0 && r.summary.errors && r.summary.errors.length) {
      throw new Error('ИИ-отбор не выполнен: ' + (r.summary.errors[0] && r.summary.errors[0].message || 'нет ответа ИИ'));
    }
    ai = r.summary;
    items = r.items.map(it => finalizeFullSelectionItem({ ...it }));
    hiddenByAi = (r.hiddenItems || []).map(it => finalizeFullSelectionItem({ ...it }));
    reviewItems = (r.pendingItems || []).map(it => {
      const item = {
        ...it,
        reason: 'ИИ не проверил закупку в этом цикле — проверит в следующем',
        aiPending: true,
      };
      return finalizeFullSelectionItem(item, { fallbackSource: true });
    });
  }

  items.sort(sortByDeadline);
  reviewItems.sort(sortByDeadline);
  hiddenByAi.sort(sortByDeadline);
  return { items, reviewItems, hiddenByAi, ai, others, winterOutOfCity };
}

export async function runRefresh({ search, keyword, session, orgCache, log = () => {}, onProgress = () => {} }) {
  const started = Date.now();
  // Совместимость со старым вызовом runRefresh({ keyword }): один свой запрос.
  const plan = search || (keyword ? resolveSearch({ mode: 'custom', keyword }) : resolveSearch({}));
  const queries = plan.queries || [];
  if (!queries.length) throw new Error('Нет ни одного поискового запроса');
  const topicById = new Map(TOPIC_IDS.map(id => [id, topicTitle(id)]));
  log(`сканирую ЕИС: ${plan.mode === 'topics'
    ? 'темы — ' + plan.topics.map(id => topicById.get(id) || topicTitle(id)).join(', ')
    : 'запрос «' + plan.customQuery + '»'}`);

  // ── 1. Сканирование всех запросов ──────────────────────────────────────────
  const records = new Map();   // num → { rec, topics: Set }
  const queryStats = [];
  let totalSum = 0;
  let totalPagesSum = 0;
  let pagesScanned = 0;
  let stoppedByCap = false;

  for (let qi = 0; qi < queries.length; qi++) {
    const { topic, query } = queries[qi];
    const cap = pageCapFor(query);
    let total = null;
    let pages = 0;
    let foundPages = 0;
    let stopped = false;

    for (let page = 1; page <= cap; page++) {
      if (pagesScanned > 0) await sleep(1500 + Math.random() * 1200); // щадим ЕИС
      if (pagesScanned >= MAX_PAGES_TOTAL) { stoppedByCap = true; stopped = true; break; }
      const r = await fetchSearchPage(session, searchUrl(query, page), `${topicTitle(topic)} · стр. ${page}`, log);
      const parsed = parseSearchPage(r.body);
      total = parsed.total.count ?? total;
      pages = page;
      pagesScanned++;
      foundPages += parsed.items.length;

      for (const item of parsed.items) {
        const existing = records.get(item.num);
        if (existing) existing.topics.add(topic);
        else records.set(item.num, { rec: item, topics: new Set([topic]) });
      }

      const totalPages = total ? Math.ceil(total / PAGE_SIZE) : null;
      log(`«${query}»: страница ${page}${totalPages ? '/' + totalPages : ''}: +${parsed.items.length}, всего ${records.size}`);
      onProgress({
        queryIndex: qi + 1,
        queryCount: queries.length,
        topic,
        topicTitle: topicById.get(topic) || topicTitle(topic),
        query,
        page,
        pages: totalPages,
        scanned: records.size,
        total,
      });

      if (parsed.items.length < PAGE_SIZE) { stopped = true; break; }
      // по сортировке «по дате обновления» дальше идут только старые записи
      const ages = parsed.items.map(it => ageDays(it.updated || it.placed)).filter(v => v !== null);
      if (ages.length && Math.min(...ages) > CUTOFF_DAYS && page >= 3) {
        log(`остановка «${query}»: дальше извещения старше ${CUTOFF_DAYS} дней`);
        stopped = true;
        break;
      }
    }

    const qPages = total ? Math.ceil(total / PAGE_SIZE) : pages;
    totalSum += Number(total) || 0;
    totalPagesSum += Number(qPages) || 0;
    queryStats.push({ topic, query, pages, total, found: foundPages, stopped });
    if (stoppedByCap) {
      log('остановка: достигнут предел страниц за цикл');
      break;
    }
  }

  // ── 2. Отбор по темам и регионам ───────────────────────────────────────────
  const cache = orgCache || {};
  const budget = { left: CARD_BUDGET };
  const cityBudget = { left: CITY_CARD_BUDGET };
  const onCard = () => saveOrgCache(cache);

  const customUntyped = plan.mode === 'custom' && !plan.detectedTopic;
  const judging = customUntyped
    ? [] // старый режим /key без темы: не фильтруем по названию
    : (plan.mode === 'custom' ? [plan.detectedTopic] : TOPIC_IDS);
  const scopeNote = judging.includes('winter')
    ? '; зимнее содержание — только г. Кострома (дороги и территории)'
    : '';

  const aiCfg = aiConfig();
  // Полный ИИ-отбор применяется только к штатным трём темам: свой запрос /key
  // по-прежнему идёт по правилам и без ИИ.
  const fullAi = plan.mode === 'topics' && aiCfg.enabled && aiCfg.mode === 'full';

  let items = [];
  let reviewItems = [];
  let offItems = [];
  let offReasons = {};
  let others = 0;
  let offCount = 0;
  let winterOutOfCity = 0;
  let ai;
  let hiddenByAi = [];

  if (fullAi) {
    const full = await runFullSelection({ records, plan, session, cache, budget, cityBudget, onCard, aiCfg, log });
    items = full.items;
    reviewItems = full.reviewItems;
    hiddenByAi = full.hiddenByAi;
    ai = full.ai;
    others = full.others;
    winterOutOfCity = full.winterOutOfCity;
  } else {
    log((plan.mode === 'custom'
      ? (customUntyped ? 'свой запрос: отбор по теме не включается' : `свой запрос: отбор по теме «${topicTitle(plan.detectedTopic)}»`)
      : `отбор по темам: ${TOPIC_IDS.map(id => topicTitle(id)).join(', ')}; области: Костромская, Ярославская, Ивановская`) + scopeNote);

    for (const { rec, topics: foundTopics } of records.values()) {
    let okTopics = [];
    let reviewTopics = [];
    let verdicts = {};
    if (customUntyped) {
      okTopics = ['custom'];
    } else {
      for (const id of judging) {
        const v = TOPIC_JUDGES[id] ? TOPIC_JUDGES[id](rec.object) : { verdict: 'ok', reason: '' };
        verdicts[id] = v;
        if (v.verdict === 'ok') okTopics.push(id);
        else if (v.verdict === 'review') reviewTopics.push(id);
      }
      // В режиме тем закупка может подойти сразу к нескольким: например,
      // «зимнее содержание автомобильных дорог» — это и дороги, и зима.
      if (plan.mode === 'topics') {
        okTopics = TOPIC_IDS.filter(id => verdicts[id]?.verdict === 'ok');
        reviewTopics = TOPIC_IDS.filter(id => verdicts[id]?.verdict === 'review');
      }
    }

    // Причина для журнала: сначала вердикт темы, по запросу которой нашлась запись.
    const primary = [...foundTopics].find(t => verdicts[t]) || okTopics[0] || reviewTopics[0];
    const offReasonFor = () => {
      if (primary && verdicts[primary]?.verdict === 'off') return verdicts[primary].reason;
      for (const id of judging) {
        if (verdicts[id]?.verdict === 'off') return verdicts[id].reason;
      }
      return 'нет признаков тем';
    };

    if (!okTopics.length && !reviewTopics.length) {
      const reason = customUntyped ? '' : offReasonFor();
      if (!customUntyped) {
        offCount++;
        offReasons[reason] = (offReasons[reason] || 0) + 1;
        if (offItems.length < 80) offItems.push({ ...baseOf(rec), reason });
        if (offCount <= 5) log(`не по теме: ${String(rec.object || rec.num).slice(0, 90)} — ${reason}`);
        continue;
      }
      // custom без темы: сюда не попадаем, okTopics = ['custom']
    }

    // Зимнее содержание — только город Кострома (дороги и территории).
    // Если закупка прошла зимнюю тему, но заказчик/объект не в городе, в
    // основной список она не попадает. Это не «не по теме», поэтому считаем
    // отдельно и не смешиваем с offCount.
    const winterOk = okTopics.includes('winter');
    const winterReview = reviewTopics.includes('winter');

    // Регион заказчика
    let res;
    try {
      res = await classifyRecord(rec, { session, cache, budget, onCard });
    } catch {
      res = { verdict: 'unknown', verified: false, via: 'error' };
    }
    if (!REGION_IDS.includes(res.verdict)) {
      if (winterOk || winterReview) winterOutOfCity++;
      others++;
      continue;
    }

    let city = null;
    if (winterOk || winterReview) {
      if (res.verdict !== 'kostroma') {
        city = { city: false, via: 'other-region' };
      } else {
        try {
          city = await kostromaCityVerdict(rec, { session, cache, budget: cityBudget, onCard });
        } catch {
          city = { city: false, via: 'error' };
        }
      }
      if (!city.city) {
        winterOutOfCity++;
        // Зимняя закупка вне города не показывается даже под другой темой:
        // иначе «зимнее содержание» снова пришло бы из Ярославля или Иванова.
        if (winterOk) continue;
        // Запись «на проверку» по зиме вне города тоже не показываем.
        if (!okTopics.length) continue;
        reviewTopics = reviewTopics.filter(t => t !== 'winter');
      }
    }

    // Городская метка — только у тех закупок, которые реально идут по зимней
    // теме. Если запись осталась только по другой теме, «г. Кострома» ей не
    // приписываем.
    let cityMeta = null;
    if (city && city.city && (okTopics.includes('winter') || (!okTopics.length && reviewTopics.includes('winter')))) {
      cityMeta = { city: 'kostroma', cityTitle: 'г. Кострома', cityVia: city.via };
    }

    const left = daysLeft(rec.deadline);
    // В выдаче ЕИС по фильтру «Подача заявок» встречаются и старые архивные
    // извещения — оставляем только те, у которых срок подачи ещё не прошёл.
    if (left !== null && left < 0) continue;

    const base = {
      ...baseOf(rec),
      ...(cityMeta || {}),
      region: res.verdict,
      regionTitle: regionTitle(res.verdict),
      regionVerified: res.verified,
      regionVia: res.via,
    };

    if (!okTopics.length) {
      // Похоже на тему, но признаков мало: не выбрасываем и не выдаём за «своё»,
      // а показываем отдельным блоком «на проверку».
      const reason = (primary && verdicts[primary]?.verdict === 'review' && verdicts[primary].reason)
        || verdicts[reviewTopics[0]]?.reason || 'признаки темы неполные';
      if (reviewItems.length < 80) {
        reviewItems.push({
          ...base,
          reason,
          topics: reviewTopics,
          topicTitles: reviewTopics.map(id => topicTitle(id)),
        });
      }
      continue;
    }

    items.push({
      ...base,
      topics: okTopics,
      topicTitles: okTopics.map(id => topicTitle(id)),
    });
  }

  // ИИ-проверка — второй, смысловой фильтр. В режиме hide «не наша» убираются
  // из основного списка и «на проверку» и остаются в hiddenByAi для сверки на
  // странице; в Telegram они не попадают. Регион, город и темы к этому моменту
  // уже проверены правилами выше.
  try {
    const r = await runAiRecommendations({ items, reviewItems, context: { mode: plan.mode }, log });
    items = r.items;
    reviewItems = r.reviewItems;
    hiddenByAi = r.hiddenItems || [];
    ai = r.summary;
  } catch (e) {
    // Модуль ИИ сам перехватывает ошибки сети и API; это страховка от
    // неожиданного сбоя, чтобы сканирование ЕИС всё равно завершилось.
    ai = {
      enabled: false,
      mode: 'recommend',
      modeLabel: 'рекомендации',
      reason: 'сбой ИИ-проверки',
      hidden: 0,
      hiddenCounts: { items: 0, review: 0 },
      errors: [{ message: String((e && e.message) || e), at: new Date().toISOString() }],
    };
    log('ИИ-проверка: внутренняя ошибка — ' + ((e && e.message) || e));
  }
  } // конец ветки правил (fullAi === false)

  // Расстояние от Костромы — по тексту объекта закупки, до населённого пункта
  // (или центра района/области, если точнее не определить). Считаем один раз
  // при сборке снимка, чтобы страница и Telegram не зависели от сети.
  items = withDistanceAll(items);
  reviewItems = withDistanceAll(reviewItems);
  hiddenByAi = withDistanceAll(hiddenByAi);
  offItems = withDistanceAll(offItems);

  items.sort(sortByDeadline);

  const sum = items.reduce((s, x) => s + (x.price || 0), 0);
  const soonest = items
    .map(x => x.daysLeft)
    .filter(d => d !== null && d >= 0)
    .sort((a, b) => a - b)[0];

  const now = new Date();

  // Страховка от пустого списка: говорим, что именно искали и где смотреть.
  // Если ИИ скрыл не всё, а только основной список, не пишем «все найденные»:
  // видимые закупки могли остаться в блоке «на проверку».
  let warn = null;
  if (fullAi) {
    const pending = reviewItems.length;
    const hiddenN = hiddenByAi.length;
    if (items.length === 0) {
      if (hiddenN > 0) {
        warn = `ИИ-отбор не включил в список ни одной закупки: ${hiddenN} он счёл не нашими.`
          + (pending ? ` Ещё ${pending} пока не проверены.` : '')
          + ' Все решения — в блоке «Скрыто ИИ» ниже, с причиной.'
          + ' Если ИИ ошибся, верните прежний режим переменной AI_FILTER=hide.';
      } else if (pending > 0) {
        warn = `ИИ-отбор не успел проверить ${pending} закупок — они в блоке «на проверку» ниже, проверим в следующем цикле.`
          + ' Если ошибка повторится, посмотрите её текст в сводке ИИ.';
      } else if (Number(ai && ai.candidates) === 0) {
        warn = 'Для ИИ-отбора не нашлось кандидатов: после проверки срока, трёх областей и зимнего ограничения (только г. Кострома) записей не осталось.';
      } else {
        warn = 'ИИ-отбор не нашёл подходящих закупок среди кандидатов. Проверьте блок «Скрыто ИИ» ниже — там причины решений.';
      }
    } else if (pending > 0) {
      warn = `ИИ не проверил ${pending} закупок из-за лимита или ошибки — они в блоке «на проверку» ниже, проверим в следующем цикле.`;
    }
  } else if (records.size > 0 && items.length === 0) {
    const hiddenMain = hiddenByAi.filter(x => x && x.aiHiddenFrom !== 'review').length;
    if (hiddenMain > 0) {
      warn = `Основной список пуст: ИИ скрыл все его закупки (${hiddenMain}) как не по теме.`
        + (reviewItems.length ? ' Часть закупок осталась в блоке «на проверку».' : '')
        + ' Скрытые остались в блоке «Скрыто ИИ» ниже — откройте его, чтобы проверить решение модели.'
        + ' Если ИИ ошибся, включите режим рекомендаций переменной AI_FILTER=recommend.';
    } else if (hiddenByAi.length) {
      warn = 'В основном списке по текущим темам в Костромской, Ярославской и Ивановской областях сейчас ничего не нашлось.'
        + (reviewItems.length ? ' Часть закупок осталась в блоке «на проверку».' : '')
        + ' Зимнее содержание ищется только по г. Кострома (дороги и территории).'
        + ' Часть закупок ИИ скрыл как не по теме — они в блоке «Скрыто ИИ» ниже.';
    } else {
      warn = 'В основном списке по текущим темам в Костромской, Ярославской и Ивановской областях сейчас ничего не нашлось.'
        + (reviewItems.length ? ' Часть закупок осталась в блоке «на проверку».' : '')
        + ' Зимнее содержание ищется только по г. Кострома (дороги и территории).'
        + ' Посмотрите блоки «на проверку» и «отсеяно» ниже — возможно, дело в правилах отбора.';
    }
  } else if (plan.mode === 'custom' && plan.detectedTopic && records.size >= 30) {
    const offShare = offCount / records.size;
    if (offShare >= 0.6) {
      warn = `Запрос «${plan.customQuery}» слишком широкий: ${Math.round(offShare * 100)}% выдачи ЕИС — не по теме.`
        + ' Уточните запрос или верните темы командой /topics.';
    }
  }

  const counts = {
    regions: Object.fromEntries(REGION_IDS.map(id => [id, 0])),
    topics: Object.fromEntries([...TOPIC_IDS, 'custom'].map(id => [id, 0])),
  };
  for (const it of items) {
    if (counts.regions[it.region] != null) counts.regions[it.region]++;
    for (const t of it.topics) if (counts.topics[t] != null) counts.topics[t]++;
  }

  const snapshot = {
    ok: true,
    keyword: plan.label,
    searchKey: plan.searchKey,
    search: {
      mode: plan.mode,
      label: plan.label,
      customQuery: plan.customQuery || '',
      detectedTopic: plan.detectedTopic || null,
      topics: plan.topics,
      queries: queries.map(q => q.query),
    },
    updatedAt: now.toISOString(),
    updatedAtLocal: toLocal(now),
    durationMs: Date.now() - started,
    scanned: records.size,
    total: totalSum,
    totalPages: totalPagesSum,
    pages: pagesScanned,
    queryStats,
    matched: items.length,
    reviewed: reviewItems.length,
    others,
    winterOutOfCity,
    offTopic: offCount,
    offReasons,
    reviewItems,
    offItems,
    hiddenByAi,
    warn,
    sum,
    soonestDays: soonest ?? null,
    counts,
    ai,
    geo: {
      origin: KOSTROMA.name,
      mode: 'straight-line',
      source: GEO_ATTRIBUTION,
    },
    items,
  };

  saveSnapshot(snapshot);
  saveOrgCache(cache);
  appendAuditRun({
    at: now.toISOString(),
    keyword: plan.label,
    search: plan.searchKey,
    scanned: records.size,
    matched: items.length,
    review: reviewItems.length,
    off: offCount,
    hiddenByAi: hiddenByAi.length,
    winterOutOfCity,
    offReasons,
    ...(fullAi ? {
      selection: 'full-ai',
      aiChecked: Number(ai && ai.checked) || 0,
      aiHidden: Number(ai && ai.hidden) || 0,
      aiPending: Number(ai && ai.pending) || 0,
    } : {}),
  });
  if (fullAi) {
    log(`готово: ИИ-отбор — в списке ${items.length} закупок`
      + ` (Кострома ${counts.regions.kostroma}, Ярославль ${counts.regions.yaroslavl}, Иваново ${counts.regions.ivanovo})`
      + ` из ${records.size} просмотренных записей`
      + `; кандидатов ${Number(ai && ai.candidates) || 0}, проверено ${Number(ai && ai.checked) || 0}`
      + (hiddenByAi.length ? `, скрыто ИИ ${hiddenByAi.length}` : '')
      + (reviewItems.length ? `, без оценки ${reviewItems.length}` : '')
      + (winterOutOfCity ? `; зимних вне г. Костромы отсеяно ${winterOutOfCity}` : ''));
  } else {
    log(`готово: найдено ${items.length} закупок`
      + ` (Кострома ${counts.regions.kostroma}, Ярославль ${counts.regions.yaroslavl}, Иваново ${counts.regions.ivanovo})`
      + ` из ${records.size} просмотренных по ${queries.length} запросам`
      + (plan.mode === 'topics' ? ` (на проверку ${reviewItems.length}, не по теме отсеяно ${offCount}` + (hiddenByAi.length ? `, скрыто ИИ ${hiddenByAi.length}` : '') + ')' : '')
      + (winterOutOfCity ? `; зимних вне г. Кострома отсеяно ${winterOutOfCity}` : ''));
  }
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
