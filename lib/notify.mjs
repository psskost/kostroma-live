// Тексты уведомлений в Telegram и чистая логика «что считать новым».
// Модуль без побочных эффектов: его удобно проверять тестами.
import { TG_TEXT_LIMIT } from './telegram.mjs';
import { topicTitle } from './topics.mjs';
import { REGIONS, REGION_IDS, regionTitle } from './region.mjs';

export { TG_TEXT_LIMIT };

const ITEM_OBJECT_LIMIT = 900;
const REGIONS_TEXT = 'Костромской, Ярославской и Ивановской областях';
const REGIONS_SHORT = 'Кострома · Ярославль · Иваново';
const LIST_TITLE = 'Закупки сейчас · 3 области';
const ALL_TOPICS_TEXT = 'Дороги, Благоустройство, Зимнее содержание';

// Названия тем у закупки: если сервер положил topicTitles — берём их,
// иначе переводим id через справочник тем.
export function itemTopicTitles(item = {}) {
  if (Array.isArray(item.topicTitles) && item.topicTitles.length) return item.topicTitles.filter(Boolean);
  if (Array.isArray(item.topics)) return item.topics.map(id => topicTitle(id)).filter(Boolean);
  return [];
}

export function itemRegionTitle(item = {}) {
  // У зимних закупок города Костромы есть отдельная городская метка: в
  // Telegram показываем «г. Кострома», а не «Костромская область».
  return item.cityTitle || item.regionTitle || regionTitle(item.region) || 'Кострома';
}

// ── выбор области для списков в Telegram ─────────────────────────────────────
// Пользователь нажимает кнопку «Кострома» под списком — и получает только её
// закупки. Кнопки не меняют поиск в ЕИС и не влияют на уведомления: это фильтр
// показа, а не новый запрос. Значение '' означает «все три области».
function plainRegionText(raw) {
  return String(raw ?? '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
}

// Понимает и «Кострома», и «Костромская область», и «Костромскую область».
// '' — все области, null — непонятное слово (тогда покажем кнопки).
export function regionFilterFromText(raw) {
  const text = plainRegionText(raw).replace(/^область\s+/, '');
  if (!text) return '';
  if (['all', '*', 'все', 'все области', 'все три области', 'три области', 'любая область'].includes(text)) return '';
  for (const r of REGIONS) {
    const title = plainRegionText(r.title);
    const bare = title.replace(/ область$/, '');
    const genitive = bare.replace(/ая$/, 'ой');
    const accusative = bare.replace(/ая$/, 'ую');
    const forms = new Set([
      r.id,
      plainRegionText(r.short),
      title, bare, genitive, accusative,
      title + ' обл', title + ' обл.',
      bare + ' обл', bare + ' обл.',
      accusative + ' область',
    ]);
    if (forms.has(text)) return r.id;
  }
  return null;
}

function regionWhere(id) {
  return regionTitle(id).replace(/ая область$/, 'ой области');
}

export function countItemsByRegion(items) {
  const counts = Object.fromEntries(REGION_IDS.map(id => [id, 0]));
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || !item.num) continue;
    if (item.region && counts[item.region] != null) counts[item.region] += 1;
  }
  return counts;
}

export function filterByRegion(items, region = '') {
  const list = Array.isArray(items) ? items : [];
  return region ? list.filter(it => it && it.region === region) : list;
}

// Строка «Темы: …» / «Запрос: …» для заголовков сообщений.
export function searchCaption({ search = null, keyword = '' } = {}) {
  if (search && search.mode === 'topics') {
    const ids = Array.isArray(search.topics) ? search.topics : [];
    const titles = ids.map(id => topicTitle(id)).filter(Boolean);
    return 'Темы: ' + (titles.length ? titles.join(', ') : ALL_TOPICS_TEXT);
  }
  const q = (search && search.customQuery) || keyword || '';
  return q ? 'Запрос: «' + q + '»' : '';
}

// Пояснение к зимней теме: она идёт только по городу Костроме.
export function winterScopeNote({ search = null, keyword = '' } = {}) {
  const winter = search
    ? (search.mode === 'custom' ? search.detectedTopic === 'winter' : (search.topics || []).includes('winter'))
    : /зимн|снег/i.test(String(keyword || ''));
  return winter ? 'Зимнее содержание — только г. Кострома (дороги и территории).' : '';
}

function topicLine(item) {
  const titles = itemTopicTitles(item);
  if (!titles.length) return '';
  return (titles.length === 1 ? 'Тема: ' : 'Темы: ') + titles.join(', ');
}

// Рекомендация ИИ для Telegram. В старых режимах (hide/recommend) у «наша»
// строки в чате нет, чтобы не засорять ленту; в полном ИИ-отборе (full) ИИ
// выбирает закупки сам, поэтому его вердикт и причина видны и у «наша».
const TELEGRAM_AI_LABELS = { keep: 'наша', check: 'проверить', drop: 'не наша' };

function aiLineText(item) {
  const ai = item && item.ai;
  if (!ai || typeof ai !== 'object' || !TELEGRAM_AI_LABELS[ai.suggested]) return '';
  const c = Number(ai.confidence);
  const pct = Number.isFinite(c) ? ' (' + Math.round(Math.max(0, Math.min(1, c)) * 100) + '%)' : '';
  const reason = clip(ai.reason || '', 160);
  return 'ИИ: ' + TELEGRAM_AI_LABELS[ai.suggested] + pct + (reason ? ' — ' + reason : '');
}

function aiWarningText(item) {
  const ai = item && item.ai;
  if (!ai || !TELEGRAM_AI_LABELS[ai.suggested]) return '';
  if (ai.suggested === 'keep' && ai.mode !== 'full') return '';
  return aiLineText(item);
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function formatPrice(v) {
  if (v == null || !Number.isFinite(Number(v))) return 'не указана';
  const n = Number(v);
  if (n >= 1e9) return (n / 1e9).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + ' млрд ₽';
  if (n >= 1e6) return (n / 1e6).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + ' млн ₽';
  if (n >= 1e3) return Math.round(n / 1e3).toLocaleString('ru-RU') + ' тыс. ₽';
  return Math.round(n).toLocaleString('ru-RU') + ' ₽';
}

function parseRuDate(s) {
  const m = String(s || '').match(/(\d{2})\.(\d{2})\.(\d{4})/);
  if (!m) return null;
  const d = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]), 23, 59, 59);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Срок подачи заявок по календарным дням: 0 — сегодня, 1 — завтра.
export function daysLeft(deadline, now = Date.now()) {
  const d = parseRuDate(deadline);
  if (!d) return null;
  const end = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59).getTime();
  const today = new Date(now);
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 0, 0, 0).getTime();
  return Math.floor((end - start) / 86_400_000);
}

export function deadlinePhrase(deadline, now = Date.now()) {
  const d = daysLeft(deadline, now);
  if (d == null) return 'срок не указан';
  if (d < 0) return 'срок истёк';
  if (d === 0) return 'сегодня последний день';
  if (d === 1) return 'остался 1 день';
  if (d <= 4) return `осталось ${d} дня`;
  return `осталось ${d} дн.`;
}

// Сколько символов осталось на объект закупки, чтобы весь текст влез в лимит Telegram.
function clip(text, max) {
  const s = String(text || '');
  return s.length <= max ? s : s.slice(0, Math.max(0, max - 1)).trimEnd() + '…';
}

// Сообщение о новой закупке.
// Регион — в заголовке (закупки трёх областей), тема — отдельной строкой.
export function buildPurchaseMessage(item, { now = Date.now(), keyword = '', search = null } = {}) {
  const object = clip(item.object || 'Объект закупки не указан', ITEM_OBJECT_LIMIT);
  const lines = [];
  lines.push('<b>Новая закупка · ' + escapeHtml(itemRegionTitle(item)) + '</b>');
  lines.push('');
  lines.push('<b>' + escapeHtml(object) + '</b>');
  const tl = topicLine(item);
  if (tl) lines.push('<i>' + escapeHtml(tl) + '</i>');
  lines.push('');
  if (item.customer) lines.push('Заказчик: ' + escapeHtml(item.customer));
  lines.push('НМЦК: ' + escapeHtml(formatPrice(item.price)));
  if (item.deadline) {
    lines.push('Подача заявок: до ' + escapeHtml(item.deadline) + ' (' + escapeHtml(deadlinePhrase(item.deadline, now)) + ')');
  }
  const meta = [];
  if (item.law) meta.push(escapeHtml(item.law));
  if (item.num) meta.push('№ ' + escapeHtml(item.num));
  if (meta.length) lines.push(meta.join(' · '));
  const aiLine = aiWarningText(item);
  if (aiLine) {
    lines.push('');
    lines.push('<i>' + escapeHtml(aiLine) + '</i>');
  }
  const caption = searchCaption({ search, keyword });
  if (caption) {
    lines.push('');
    lines.push('<i>' + escapeHtml(caption) + '</i>');
  }
  const text = lines.join('\n');

  // Кнопка-ссылка в сообщении: в Telegram это inline-клавиатура под текстом.
  const replyMarkup = item.link
    ? { inline_keyboard: [[{ text: 'Открыть извещение в ЕИС', url: item.link }]] }
    : null;

  return { text: clipText(text), replyMarkup };
}

// Приветствие после привязки чата: подтверждает, что связь есть, и объясняет правило.
export function buildHelloMessage({ botName = '', keyword = '', count = 0, search = null } = {}) {
  const lines = ['<b>Уведомления подключены ✅</b>', ''];
  if (botName) lines.push('Этот бот: ' + escapeHtml(botName) + '.');
  if (search && search.mode === 'topics') {
    lines.push('Слежу за закупками по трём темам — ' + ALL_TOPICS_TEXT.toLowerCase() + ' — в ' + REGIONS_TEXT + '.');
    lines.push('Зимнее содержание ищу только по г. Кострома — дороги и территории.');
  } else if (keyword) {
    lines.push('Слежу за закупками по запросу «' + escapeHtml(keyword) + '» в ' + REGIONS_TEXT + '.');
  } else {
    lines.push('Слежу за закупками в ' + REGIONS_TEXT + '.');
  }
  lines.push('');
  lines.push(`Сейчас в списке ${count} закупок — по ним сообщений не будет.`);
  lines.push('Пришлю отдельное сообщение, как только в ЕИС появится новая закупка с открытым приёмом заявок.');
  return { text: clipText(lines.join('\n')) };
}

export function buildTestMessage({ count = 0, keyword = '', search = null } = {}) {
  const lines = ['<b>Проверка связи ✅</b>', ''];
  lines.push('Если вы читаете это в Telegram — уведомления настроены верно.');
  const caption = searchCaption({ search, keyword });
  if (caption) lines.push(escapeHtml(caption) + ', сейчас в списке ' + count + '.');
  lines.push('Ищу в ' + REGIONS_TEXT + ' — Кострома, Ярославль, Иваново.');
  lines.push('Каждая новая закупка будет приходить отдельным сообщением.');
  return { text: clipText(lines.join('\n')) };
}

// Список закупок «как есть» — по кнопке «Прислать список» на странице.
// Это не уведомление о каждой закупке, а компактный перечень текущего списка:
// название, деньги, срок подачи и ссылка. Длинный список режется на несколько
// сообщений по лимиту Telegram, чтобы ничего не потерялось на границе 4096 символов.
const LIST_MAX_ITEMS = 50;
const LIST_OBJECT_LIMIT = 240;

function ruPlural(n, one, few, many) {
  const abs = Math.abs(n) % 100;
  const last = abs % 10;
  if (abs > 10 && abs < 20) return many;
  if (last === 1) return one;
  if (last >= 2 && last <= 4) return few;
  return many;
}

// Кнопки выбора области. callback_data короткая (до 64 байт) и содержит и
// область, и режим списка: из /today нельзя попасть в обычный /list.
export function buildRegionKeyboard({ counts = {}, mode = 'list', selected = '' } = {}) {
  const safeMode = ['list', 'today', 'week'].includes(mode) ? mode : 'list';
  const total = REGION_IDS.reduce((sum, id) => sum + (Number(counts[id]) || 0), 0);
  const button = (id, label, n) => ({
    text: (selected === id ? '✓ ' : '') + label + ' (' + (Number(n) || 0) + ')',
    callback_data: 'reg:' + safeMode + ':' + (id || 'all'),
  });
  const regions = REGIONS.map(r => button(r.id, r.short, counts[r.id]));
  return {
    inline_keyboard: [
      [button('', 'Все', total), regions[0]],
      [regions[1], regions[2]],
    ],
  };
}

// /region без аргумента: короткая подсказка и те же кнопки. Если в списке пусто,
// кнопки всё равно полезны — можно вернуться к «Все» или дождаться сканирования.
export function buildRegionMenuMessage({ items = null, keyword = '', search = null, selected = '', notice = '' } = {}) {
  const all = (Array.isArray(items) ? items : []).filter(it => it && it.num);
  const counts = countItemsByRegion(all);
  const lines = ['<b>Закупки по областям</b>', ''];
  const caption = searchCaption({ search, keyword });
  if (caption) lines.push(escapeHtml(caption));
  const winterNote = winterScopeNote({ search, keyword });
  if (winterNote) lines.push(escapeHtml(winterNote));
  if (notice) {
    lines.push('');
    lines.push(escapeHtml(notice));
  }
  if (all.length) {
    lines.push('Сейчас в списке ' + all.length + ' ' + ruPlural(all.length, 'закупка', 'закупки', 'закупок') + '.');
    lines.push('Кострома ' + counts.kostroma + ' · Ярославль ' + counts.yaroslavl + ' · Иваново ' + counts.ivanovo + '.');
  } else {
    lines.push('Данных пока нет: первое сканирование ЕИС ещё не закончилось.');
  }
  lines.push('');
  lines.push('Выберите область кнопкой ниже — пришлю только её закупки. Потом область можно переключить кнопками под списком.');
  return { text: clipText(lines.join('\n')), replyMarkup: buildRegionKeyboard({ counts, mode: 'list', selected }) };
}

function listItemBlock(item, index, now) {
  const lines = [];
  lines.push(index + '. <b>' + escapeHtml(clip(item.object || 'Объект закупки не указан', LIST_OBJECT_LIMIT)) + '</b>');
  const tags = [];
  const tl = topicLine(item);
  if (tl) tags.push(tl);
  if (item.regionTitle || item.cityTitle) tags.push('Регион: ' + itemRegionTitle(item));
  if (tags.length) lines.push('<i>' + escapeHtml(tags.join(' · ')) + '</i>');
  const facts = [];
  facts.push('НМЦК: ' + escapeHtml(formatPrice(item.price)));
  if (item.deadline) {
    facts.push('подача до ' + escapeHtml(item.deadline) + ' (' + escapeHtml(deadlinePhrase(item.deadline, now)) + ')');
  }
  lines.push(facts.join(' · '));
  const aiLine = aiWarningText(item);
  if (aiLine) lines.push('<i>' + escapeHtml(aiLine) + '</i>');
  if (item.link) lines.push('<a href="' + escapeHtml(item.link) + '">Открыть в ЕИС</a>');
  return lines.join('\n');
}

// Сборка длинного перечня: заголовок, пункты по одному и хвост. Длинный список
// режется по лимиту Telegram, чтобы ничего не потерялось на границе 4096 символов.
function chunkBlocks(headText, blocks, tailText, continuationTitle, { replyMarkup = null } = {}) {
  const limit = TG_TEXT_LIMIT - 80;
  const chunks = [];
  let buf = headText;
  const push = piece => {
    if (buf.length + piece.length > limit) {
      chunks.push(buf);
      buf = '<b>' + continuationTitle + ' · продолжение</b>' + piece;
    } else {
      buf += piece;
    }
  };
  for (const block of blocks) push('\n\n' + block);
  if (tailText) push('\n\n' + tailText);
  chunks.push(buf);
  return chunks.map((text, i) => {
    const out = { text: clipText(text) };
    // Кнопки областей — под последним сообщением длинного списка, чтобы они
    // были видны там, где список заканчивается.
    if (replyMarkup && i === chunks.length - 1) out.replyMarkup = replyMarkup;
    return out;
  });
}

export function buildListMessages(items, { keyword = '', search = null, now = Date.now(), region = '' } = {}) {
  const allBase = (Array.isArray(items) ? items : []).filter(it => it && it.num);
  const all = filterByRegion(allBase, region);
  const shown = all.slice(0, LIST_MAX_ITEMS);
  const counts = countItemsByRegion(allBase);
  const keyboard = buildRegionKeyboard({ counts, mode: 'list', selected: region });
  const title = region ? 'Закупки · ' + regionTitle(region) : LIST_TITLE;
  const head = ['<b>' + escapeHtml(title) + '</b>', ''];
  const caption = searchCaption({ search, keyword });
  if (caption) head.push(escapeHtml(caption));
  const winterNote = winterScopeNote({ search, keyword });
  if (winterNote) head.push(escapeHtml(winterNote));
  if (region) head.push('Область: ' + escapeHtml(regionTitle(region)) + '.');
  else head.push('Области: ' + REGIONS_SHORT + '.');
  if (shown.length) {
    head.push(region
      ? 'В ' + escapeHtml(regionWhere(region)) + ': ' + all.length + ' ' + ruPlural(all.length, 'закупка', 'закупки', 'закупок') + ' с открытым приёмом заявок.'
      : 'В списке ' + all.length + ' ' + ruPlural(all.length, 'закупка', 'закупки', 'закупок') + ' с открытым приёмом заявок.');
  } else {
    head.push(region
      ? 'Сейчас в ' + escapeHtml(regionWhere(region)) + ' нет закупок с открытым приёмом заявок.'
      : 'Сейчас в списке нет закупок с открытым приёмом заявок.');
    head.push('');
    head.push('О каждой новой пришлю отдельное сообщение — как только она появится в ЕИС.');
    return [{ text: clipText(head.join('\n')), replyMarkup: keyboard }];
  }
  const blocks = shown.map((it, i) => listItemBlock(it, i + 1, now));
  const rest = all.length - shown.length;
  const tail = rest > 0
    ? '…и ещё ' + rest + ' ' + ruPlural(rest, 'закупка', 'закупки', 'закупок')
      + ' — остальное можно сузить фильтром по теме и области на странице или командой /key.'
    : '';
  const continuation = region ? 'Закупки · ' + regionTitle(region) : 'Закупки сейчас';
  return chunkBlocks(head.join('\n'), blocks, tail, continuation, { replyMarkup: keyboard });
}

// ── «горящие сроки»: команды /today и /week ──────────────────────────────────
// Отбираем по сроку подачи, а не по дате появления: смотреть с телефона нужно
// именно то, что закрывается вот-вот. Срок считается от «сейчас», а не от
// момента сканирования, поэтому цифры не врут к вечеру.
export function pickByDeadline(items, { days = 1, now = Date.now() } = {}) {
  return (Array.isArray(items) ? items : [])
    .filter(it => it && it.num)
    .map(item => ({ item, daysLeft: daysLeft(item.deadline, now) }))
    .filter(x => x.daysLeft != null && x.daysLeft >= 0 && x.daysLeft <= days)
    .sort((a, b) => a.daysLeft - b.daysLeft);
}

const DEADLINE_TITLES = {
  today: 'Сроки · сегодня и завтра',
  week: 'Сроки · ближайшие 7 дней',
};

export function buildDeadlineMessages(items, { keyword = '', search = null, now = Date.now(), days = 1, kind = 'today', region = '' } = {}) {
  const all = (Array.isArray(items) ? items : []).filter(it => it && it.num);
  const pickedAll = pickByDeadline(all, { days, now });
  const picked = region ? pickedAll.filter(x => x.item.region === region) : pickedAll;
  const counts = countItemsByRegion(pickedAll.map(x => x.item));
  const keyboard = buildRegionKeyboard({ counts, mode: kind, selected: region });
  const baseTitle = DEADLINE_TITLES[kind] || DEADLINE_TITLES.today;
  const title = region ? baseTitle + ' · ' + regionTitle(region) : baseTitle;
  const head = ['<b>' + escapeHtml(title) + '</b>', ''];
  const caption = searchCaption({ search, keyword });
  if (caption) head.push(escapeHtml(caption));
  const winterNote = winterScopeNote({ search, keyword });
  if (winterNote) head.push(escapeHtml(winterNote));
  if (region) head.push('Область: ' + escapeHtml(regionTitle(region)) + '.');
  else head.push('Области: ' + REGIONS_SHORT + '.');
  if (!picked.length) {
    if (region) {
      head.push(kind === 'week'
        ? 'В ближайшие 7 дней в ' + regionWhere(region) + ' ни одна закупка из списка не закрывается.'
        : 'Сегодня и завтра в ' + regionWhere(region) + ' ни одна закупка из списка не закрывается.');
    } else {
      head.push(kind === 'week'
        ? 'В ближайшие 7 дней ни одна закупка из списка не закрывается.'
        : 'Сегодня и завтра ни одна закупка из списка не закрывается.');
    }
    head.push('');
    head.push('Полный список — команда /list.');
    return [{ text: clipText(head.join('\n')), replyMarkup: keyboard }];
  }
  const n = picked.length;
  head.push((kind === 'week' ? 'Закрывается в ближайшие 7 дней: ' : 'Закрывается сегодня или завтра: ')
    + n + ' ' + ruPlural(n, 'закупка', 'закупки', 'закупок')
    + (region ? ' в ' + regionWhere(region) : '') + '.');
  const blocks = picked.map((x, i) => listItemBlock(x.item, i + 1, now));
  return chunkBlocks(head.join('\n'), blocks, '', region ? 'Сроки · ' + regionTitle(region) : 'Сроки', { replyMarkup: keyboard });
}

// ── ответы на команды бота ───────────────────────────────────────────────────
export function buildHelpMessage({ keyword = '', count = 0, search = null } = {}) {
  const lines = ['<b>Что умеет этот бот</b>', ''];
  lines.push('/list — закупки, которые есть в списке сейчас');
  lines.push('/today — что закрывается сегодня и завтра');
  lines.push('/week — что закрывается в ближайшие 7 дней');
  lines.push('/region — выбрать область: Кострома, Ярославль, Иваново');
  lines.push('Под /list, /today и /week есть кнопки областей — нажмите нужную.');
  lines.push('/status — когда было сканирование и что дальше');
  lines.push('/refresh — сканировать ЕИС сейчас');
  lines.push('/key своя фраза — искать только по ней: /key ремонт тротуаров');
  lines.push('/topics — вернуться к трём темам: дороги, благоустройство, зимнее содержание');
  lines.push('Зимнее содержание ищется только по г. Кострома — дороги и территории.');
  lines.push('/on, /off — включить или выключить уведомления о новых');
  lines.push('/help — эта подсказка');
  lines.push('');
  lines.push('Области: Костромская, Ярославская, Ивановская.');
  const caption = searchCaption({ search, keyword });
  if (caption) lines.push(escapeHtml(caption) + '.');
  lines.push(count
    ? 'Сейчас в списке ' + count + ' ' + ruPlural(count, 'закупка', 'закупки', 'закупок') + '.'
    : 'Данных пока нет: первое сканирование ЕИС ещё не закончилось.');
  lines.push('Новые закупки приходят сами, отдельным сообщением — команды для этого не нужны.');
  return { text: clipText(lines.join('\n')) };
}

export function buildNoDataMessage() {
  return {
    text: clipText([
      '<b>Данных пока нет</b>',
      '',
      'Первое сканирование ЕИС ещё не закончилось. Попробуйте через минуту.',
      'Если это длится долго — команда /status покажет, что мешает обновлению.',
    ].join('\n')),
  };
}

// Чат ещё не привязан (пустая папка data на бесплатном хостинге): объясняем, что
// делать, вместо молчания — иначе выглядит, будто бот не работает.
export function buildUnboundMessage() {
  return {
    text: clipText([
      '<b>Этот чат пока не привязан</b>',
      '',
      'Отправьте /start — и я привяжу этот чат и пришлю подсказку по командам.',
    ].join('\n')),
  };
}

export function buildUnknownCommandMessage() {
  return {
    text: clipText([
      '<b>Не знаю такую команду</b>',
      '',
      'Что есть: /list — список сейчас, /today — сроки на сегодня и завтра, /week — на неделю,',
      '/region — выбрать область, /status — состояние, /refresh — обновить сейчас,',
      '/key — искать только по своему запросу, /topics — вернуться к трём темам,',
      '/on и /off — уведомления, /help — подсказка.',
    ].join('\n')),
  };
}

// ── служебные ответы: /status, /refresh, /key, /on, /off ─────────────────────
// Время «через N минут» считаем от переданного now, поэтому проверки не зависят
// от текущих часов.
function minutesLeft(ms) {
  return Math.max(0, Math.round(Number(ms) / 60_000));
}

// «Работает 2 ч 15 мин.» — по этой строке видно, что сервер только что
// перезапустился (а не проработал неделю).
export function formatUptime(startedAt, now = Date.now()) {
  const ms = Number(now) - Number(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return '';
  const min = Math.floor(ms / 60_000);
  if (min < 1) return 'меньше минуты';
  if (min < 60) return min + ' мин.';
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h < 24) return h + ' ч' + (m ? ' ' + m + ' мин.' : '');
  return Math.floor(h / 24) + ' дн. ' + (h % 24) + ' ч';
}

function localDateTime(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function buildStatusMessage({
  keyword = '',
  snapshot = null,
  runtime = null,
  alerts = null,
  commands = null,
  now = Date.now(),
} = {}) {
  const rt = runtime && typeof runtime === 'object' ? runtime : {};
  const ast = alerts && typeof alerts === 'object' ? alerts : null;
  const cs = commands && typeof commands === 'object' ? commands : null;
  const sections = [];
  const addSection = (title, lines) => {
    const body = (lines || []).filter(Boolean);
    if (body.length) sections.push({ title, lines: body });
  };

  const kw = String(keyword || (snapshot && snapshot.keyword) || '').trim();
  const search = (rt && rt.search) || (snapshot && snapshot.search) || null;
  const caption = search ? searchCaption({ search, keyword: kw }) : (kw ? 'Запрос: «' + kw + '»' : '');

  // ── Поиск ─────────────────────────────────────────────────────────────────
  const searchLines = [
    caption ? escapeHtml(caption) : 'Поиск не задан',
    'Области: Костромская, Ярославская, Ивановская.',
  ];
  const winterNote = winterScopeNote({ search, keyword: kw });
  if (winterNote) searchLines.push(escapeHtml(winterNote));
  addSection('🔎 Поиск', searchLines);

  // ── Данные ЕИС ────────────────────────────────────────────────────────────
  const items = snapshot && Array.isArray(snapshot.items) ? snapshot.items : null;
  const lastLabel = snapshot && snapshot.updatedAtLocal ? String(snapshot.updatedAtLocal) : '';
  const lastAt = lastLabel || (rt.lastFinishedAt ? localDateTime(rt.lastFinishedAt) : '');
  const dataLines = [];
  if (snapshot && items) {
    dataLines.push('В списке: ' + items.length + ' ' + ruPlural(items.length, 'закупка', 'закупки', 'закупок')
      + ' · просмотрено в ЕИС ' + (Number(snapshot.scanned) || 0));
    const rc = snapshot.counts && snapshot.counts.regions;
    if (rc) {
      dataLines.push('По областям: Кострома ' + (Number(rc.kostroma) || 0)
        + ' · Ярославль ' + (Number(rc.yaroslavl) || 0)
        + ' · Иваново ' + (Number(rc.ivanovo) || 0) + '.');
    }
    if (lastAt) {
      const dur = Number(snapshot.durationMs) > 0 ? ', заняло ' + Math.max(1, Math.round(Number(snapshot.durationMs) / 1000)) + ' с' : '';
      dataLines.push('Последнее сканирование: ' + escapeHtml(lastAt) + dur);
    }
  } else {
    dataLines.push('Данных пока нет — идёт первое сканирование (обычно 30–90 с).');
  }
  addSection('📦 Данные ЕИС', dataLines);

  // ── ИИ ────────────────────────────────────────────────────────────────────
  const ai = snapshot && snapshot.ai;
  const aiLines = [];
  let aiTitle = '🤖 ИИ-отбор';
  if (ai && ai.enabled) {
    if (ai.mode === 'full') {
      const cnt = (ai.counts && ai.counts.items) || {};
      const vis = (ai.visibleCounts && ai.visibleCounts.items) || {
        keep: cnt.keep || 0,
        check: cnt.check || 0,
      };
      const keep = Number(vis.keep) || 0;
      const check = Number(vis.check) || 0;
      const checked = Number(ai.checked) || 0;
      const candidates = Number(ai.candidates) || 0;
      const hidden = ai.hiddenCounts && ai.hiddenCounts.items != null
        ? Number(ai.hiddenCounts.items) || 0
        : (Number(cnt.drop) || 0);
      const pending = Number(ai.pending) || 0;
      let line = 'ИИ-отбор (DeepSeek): проверено ' + checked + ' из ' + candidates
        + ' — наша ' + keep + ' · проверить ' + check;
      if (hidden) line += ' · не наша ' + hidden;
      if (pending) line += ' · без оценки ' + pending;
      line += '; в списке ' + (keep + check) + '.';
      if (hidden) line += ' Скрытые «не наша» — в блоке «Скрыто ИИ» на странице.';
      aiLines.push(line);
    } else if (ai.mode === 'hide') {
      // В режиме фильтра важно показать, сколько закупок скрыто и что осталось
      // в основном списке; старые снимки без visibleCounts считаем по counts.
      aiTitle = '🤖 ИИ-проверка';
      const cnt = (ai.counts && ai.counts.items) || {};
      const vis = (ai.visibleCounts && ai.visibleCounts.items) || null;
      const keep = Number(vis ? vis.keep : cnt.keep) || 0;
      const check = Number(vis ? vis.check : cnt.check) || 0;
      const unchecked = Number(vis ? vis.unchecked : 0) || 0;
      const hidden = ai.hiddenCounts && ai.hiddenCounts.items != null
        ? Number(ai.hiddenCounts.items) || 0
        : (Number(cnt.drop) || 0);
      const hiddenReview = ai.hiddenCounts ? Number(ai.hiddenCounts.review) || 0 : 0;
      let line = 'ИИ-проверка (фильтр): скрыто «не наша» — ' + hidden;
      if (hiddenReview) line += ' (на проверке ещё ' + hiddenReview + ')';
      line += '; в основном списке ' + (keep + check + unchecked)
        + ': наша ' + keep + ' · проверить ' + check
        + (unchecked ? ' · без оценки ' + unchecked : '') + '.';
      aiLines.push(line);
    } else {
      aiTitle = '🤖 ИИ-проверка';
      const c = ai.counts && ai.counts.items;
      if (c) {
        aiLines.push('ИИ-проверка (рекомендации): в основном списке наша ' + (Number(c.keep) || 0)
          + ' · проверить ' + (Number(c.check) || 0) + ' · не наша ' + (Number(c.drop) || 0) + '.');
      }
    }
    const aiErr = Array.isArray(ai.errors) ? ai.errors.find(e => e && e.message) : null;
    if (aiErr) aiLines.push('⚠️ ИИ: ошибка — ' + escapeHtml(clip(aiErr.message, 200)));
  } else if (ai && ai.reason) {
    aiTitle = ai.mode === 'full' ? '🤖 ИИ-отбор' : '🤖 ИИ-проверка';
    aiLines.push((ai.mode === 'full' ? 'ИИ-отбор: ' : 'ИИ-проверка: ') + escapeHtml(clip(ai.reason, 160)));
  }
  addSection(aiTitle, aiLines);

  // ── Сканирование ──────────────────────────────────────────────────────────
  const scanLines = [];
  if (rt.refreshing) {
    scanLines.push('Сейчас: идёт сканирование ЕИС…');
  } else if (Number(rt.nextRefreshAt) > 0) {
    const left = minutesLeft(Number(rt.nextRefreshAt) - now);
    scanLines.push('Следующее сканирование: ' + (left > 0 ? 'через ' + left + ' мин.' : 'вот-вот'));
  }
  // Ошибки сканирования — отдельной цитатой, чтобы не терялись в тексте.
  const eisError = rt.error ? String(rt.error) : '';
  if (eisError) scanLines.push('<blockquote>Ошибка сканирования: ' + escapeHtml(clip(eisError, 300)) + '</blockquote>');
  addSection('⏱ Сканирование', scanLines);

  // ── Уведомления ───────────────────────────────────────────────────────────
  const notifLines = [];
  if (ast && ast.configured) {
    notifLines.push('Уведомления о новых: ' + (ast.enabled ? 'включены' : 'выключены (/on — включить)'));
    if (ast.target && ast.target.title) notifLines.push('Чат: «' + escapeHtml(ast.target.title) + '»');
    if (Number(ast.queued) > 0) notifLines.push('В очереди на отправку: ' + Number(ast.queued));
    if (!eisError && ast.lastError) notifLines.push('Telegram: ' + escapeHtml(clip(ast.lastError, 200)));
  } else {
    notifLines.push('Уведомления: бот не подключён к чату.');
  }
  addSection('🔔 Уведомления', notifLines);

  // ── Сервер ────────────────────────────────────────────────────────────────
  // Где работает приложение: по /status видно, ответил уже сервер на хостинге
  // (другой хост и «работает» с нуля) или ещё домашний компьютер, на котором
  // забыли закрыть start.bat.
  const serverLines = [];
  if (cs && typeof cs.running === 'boolean') {
    serverLines.push('Команды: ' + (cs.running ? 'опрос Telegram активен.' : 'опрос выключен.'));
  }
  const host = String(rt.host || '').trim();
  if (host) {
    const parts = [escapeHtml(host)];
    if (rt.tz) parts.push(escapeHtml(String(rt.tz)));
    const uptime = formatUptime(rt.startedAt, now);
    if (uptime) parts.push('работает ' + uptime);
    const serverLine = 'Сервер: ' + parts.join(' · ');
    serverLines.push(/[.!?…]$/.test(serverLine) ? serverLine : serverLine + '.');
  }
  addSection('🖥 Сервер', serverLines);

  // ── Сборка сообщения ──────────────────────────────────────────────────────
  const lines = ['<b>📊 Состояние · Закупки трёх областей</b>'];
  const statusAt = localDateTime(now);
  if (statusAt) lines.push('<i>статус на ' + escapeHtml(statusAt) + '</i>');
  lines.push('━━━━━━━━━━━━━━━', '');
  for (const sec of sections) {
    lines.push('<b>' + sec.title + '</b>', ...sec.lines, '');
  }
  lines.push('━━━━━━━━━━━━━━━');
  lines.push('<i>/list · /today · /week · /refresh · /help</i>');
  return { text: clipText(lines.join('\n').trim()) };
}

export function buildRefreshAcceptedMessage({ keyword = '', search = null } = {}) {
  const lines = ['<b>Сканирую ЕИС</b>', ''];
  const caption = searchCaption({ search, keyword });
  if (caption) lines.push(escapeHtml(caption));
  const winterNote = winterScopeNote({ search, keyword });
  if (winterNote) lines.push(escapeHtml(winterNote));
  lines.push('Ищу в Костромской, Ярославской и Ивановской областях.');
  lines.push('Обычно это 30–90 с. Результат пришлю сразу после сканирования.');
  return { text: clipText(lines.join('\n')) };
}

export function buildRefreshBusyMessage() {
  return {
    text: clipText([
      '<b>Сканирование уже идёт</b>',
      '',
      'Дождитесь результата — он придёт отдельным сообщением. /status покажет состояние.',
    ].join('\n')),
  };
}

export function buildRefreshErrorMessage(error) {
  return {
    text: clipText([
      '<b>Сканирование не удалось</b>',
      '',
      escapeHtml(clip(String(error || 'неизвестная ошибка'), 500)),
      '',
      'Попробую ещё раз по расписанию. /status — подробности.',
    ].join('\n')),
  };
}

export function buildKeyHelpMessage({ keyword = '', search = null } = {}) {
  const lines = ['<b>Поисковый запрос</b>', ''];
  if (search && search.mode === 'topics') {
    lines.push('Сейчас ищу по трём темам: ' + ALL_TOPICS_TEXT + '.');
    lines.push('');
    lines.push('Чтобы искать только по своему запросу, напишите: /key ремонт тротуаров');
    lines.push('Свой запрос заменяет три темы; вернуть темы — /topics.');
  } else {
    if (keyword) lines.push('Сейчас: «' + escapeHtml(keyword) + '»');
    lines.push('Чтобы сменить, напишите: /key ремонт тротуаров');
    lines.push('Вернуть три темы: /topics');
  }
  lines.push('');
  lines.push('Запрос уходит в поиск ЕИС как есть. Слишком общий запрос даёт много мусора —'
    + ' лучше добавить вид работ или район.');
  return { text: clipText(lines.join('\n')) };
}

export function buildKeywordChangedMessage({ keyword = '', search = null } = {}) {
  const lines = ['<b>Запрос изменён</b>', ''];
  if (keyword) lines.push('Теперь ищу только: «' + escapeHtml(keyword) + '»');
  if (search && search.detectedTopic === 'winter') {
    lines.push('Зимний запрос ищется только по г. Кострома — дороги и территории.');
  }
  lines.push('Сканирую ЕИС — результат пришлю сразу после сканирования.');
  lines.push('Вернуть три темы — /topics.');
  return { text: clipText(lines.join('\n')) };
}

// /topics: возвращаем встроенные темы после своего запроса.
export function buildTopicsChangedMessage({ search = null } = {}) {
  const ids = (search && Array.isArray(search.topics) && search.topics.length)
    ? search.topics
    : ['roads', 'improvement', 'winter'];
  const titles = ids.map(id => topicTitle(id)).filter(Boolean);
  const lines = ['<b>Поиск по трём темам включён</b>', ''];
  lines.push('Темы: ' + escapeHtml(titles.length ? titles.join(', ') : ALL_TOPICS_TEXT) + '.');
  lines.push('Области: ' + REGIONS_TEXT + '.');
  lines.push('Зимнее содержание ищу только по г. Кострома — дороги и территории.');
  lines.push('Сканирую ЕИС — результат пришлю сразу после сканирования.');
  lines.push('Чтобы искать только по своему запросу — /key фраза.');
  return { text: clipText(lines.join('\n')) };
}

export function buildNotificationsMessage({ enabled = true, targetTitle = '' } = {}) {
  const lines = enabled
    ? ['<b>Уведомления включены ✅</b>', '', 'О каждой новой закупке пришлю отдельное сообщение.']
    : ['<b>Уведомления выключены</b>', '', 'Новые закупки приходить не будут. /list, /today и /week работают как обычно.'];
  if (targetTitle) lines.push('', 'Чат: «' + escapeHtml(targetTitle) + '»');
  return { text: clipText(lines.join('\n')) };
}

export function buildErrorReply(error) {
  return {
    text: clipText([
      '<b>Не получилось</b>',
      '',
      escapeHtml(clip(String(error || 'неизвестная ошибка'), 500)),
    ].join('\n')),
  };
}

export function clipText(text) {
  const s = String(text || '');
  if (s.length <= TG_TEXT_LIMIT) return s;
  return s.slice(0, TG_TEXT_LIMIT - 1) + '…';
}

// Закупка, о которой ещё не сообщали и по которой ещё есть смысл писать.
export function isNotifiable(item, now = Date.now()) {
  const d = daysLeft(item.deadline, now);
  return d == null || d >= 0;
}

// Новые для нас закупки: их номера ещё не отправлялись.
export function pickNew(items, sent) {
  const map = sent || {};
  return (items || []).filter(it => it && it.num && !map[it.num]);
}

export function markSent(sent, num, now = Date.now()) {
  const map = sent || {};
  if (num) map[num] = new Date(now).toISOString();
  return map;
}

// Журнал отправленного не растёт бесконечно: старые записи забываем.
export function pruneSent(sent, now = Date.now(), { maxAgeDays = 150, maxEntries = 5000 } = {}) {
  const map = sent || {};
  const cut = now - maxAgeDays * 86_400_000;
  const entries = Object.entries(map)
    .map(([k, v]) => [k, Date.parse(v) || 0])
    .filter(([, ts]) => ts >= cut)
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxEntries);
  const out = {};
  for (const [k, ts] of entries) out[k] = new Date(ts).toISOString();
  return out;
}
