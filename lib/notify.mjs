// Тексты уведомлений в Telegram и чистая логика «что считать новым».
// Модуль без побочных эффектов: его удобно проверять тестами.
//
// Единый стиль всех сообщений (чтобы в чате была видна структура, а не «один шрифт»):
//  • заголовок — эмодзи + <b>;
//  • пояснение/подпись — <i>;
//  • блоки отделяются пустой строкой и разделителем DIVIDER;
//  • у закупки — блоки «Объект / Заказчик / НМЦК / Подача заявок / ИИ / Поиск»;
//  • списки — нумерация и разделитель между закупками;
//  • важные предупреждения (ИИ, ошибки) — <blockquote>.
// Используются только поддерживаемые Telegram теги: b, i, u, code, blockquote, a.
// Все динамические данные проходят через escapeHtml; текст любого сообщения
// не длиннее TG_TEXT_LIMIT и остаётся валидным HTML даже после обрезки.
import { TG_TEXT_LIMIT } from './telegram.mjs';
import { topicTitle } from './topics.mjs';
import { REGIONS, REGION_IDS, regionTitle } from './region.mjs';
import { PC_CALLBACK } from './presence.mjs';

export { TG_TEXT_LIMIT };

const ITEM_OBJECT_LIMIT = 900;
const REGIONS_TEXT = 'Костромской, Ярославской и Ивановской областях';
const REGIONS_SHORT = 'Кострома · Ярославль · Иваново';
const LIST_TITLE = 'Закупки сейчас · 3 области';
const ALL_TOPICS_TEXT = 'Дороги, Благоустройство, Зимнее содержание';
// Разделитель блоков и закупок в списках. Один и тот же во всех сообщениях.
export const DIVIDER = '━━━━━━━━━━━━━━━';
// Теги, которые Telegram понимает в HTML-разметке сообщений.
export const TG_ALLOWED_TAGS = ['b', 'i', 'u', 'code', 'blockquote', 'a'];
const TG_TAG_RE = /^<(\/?)([a-z]+)((?:\s+[a-z]+="[^"]*")*)\s*>$/i;
const TG_ENTITY_RE = /^&(?:amp|lt|gt|quot|#39|#\d+|#x[0-9a-f]+);/i;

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

function ruPlural(n, one, few, many) {
  const abs = Math.abs(n) % 100;
  const last = abs % 10;
  if (abs > 10 && abs < 20) return many;
  if (last === 1) return one;
  if (last >= 2 && last <= 4) return few;
  return many;
}

// ── HTML: обрезка и проверка разметки Telegram ────────────────────────────────
// Разбиваем текст на атомарные куски: теги, HTML-сущности и символы (суррогатные
// пары — целиком). Так обрезка не рвёт тег, сущность или эмодзи пополам.
function htmlTokens(s) {
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '<') {
      const end = s.indexOf('>', i);
      if (end < 0) { tokens.push({ kind: 'text', raw: s.slice(i) }); break; }
      const raw = s.slice(i, end + 1);
      const m = raw.match(TG_TAG_RE);
      tokens.push({ kind: 'tag', raw, closing: !!(m && m[1] === '/'), name: m ? m[2].toLowerCase() : '' });
      i = end + 1;
    } else if (ch === '&') {
      const m = s.slice(i).match(TG_ENTITY_RE);
      if (m) { tokens.push({ kind: 'text', raw: m[0] }); i += m[0].length; }
      else { tokens.push({ kind: 'text', raw: '&' }); i += 1; }
    } else {
      const cp = s.codePointAt(i);
      const raw = String.fromCodePoint(cp);
      tokens.push({ kind: 'text', raw });
      i += raw.length;
    }
  }
  return tokens;
}

// Обрезает текст до лимита Telegram, не оставляя «висячих» тегов: если обрезка
// попала внутрь <b>/<i>/<a>/<blockquote>, они закрываются в обратном порядке.
export function clipText(text, limit = TG_TEXT_LIMIT) {
  const s = String(text ?? '');
  const max = Math.max(1, Number(limit) || TG_TEXT_LIMIT);
  if (s.length <= max) return s;
  const tokens = htmlTokens(s);
  let stack = [];
  let out = '';
  for (const t of tokens) {
    let next = stack;
    if (t.kind === 'tag') {
      if (t.closing) next = stack.slice(0, -1);
      else next = stack.concat(t.name);
    }
    const closingLen = next.reduce((n, name) => n + name.length + 3, 0); // </name>
    if (out.length + t.raw.length + closingLen + 1 > max) break;
    out += t.raw;
    stack = next;
  }
  let closing = '';
  for (let k = stack.length - 1; k >= 0; k--) closing += '</' + stack[k] + '>';
  const ellipsis = out.length + closing.length + 1 <= max ? '…' : '';
  return out.trimEnd() + ellipsis + closing;
}

// Проверка, что текст — валидный Telegram HTML в пределах лимита.
// Нужна тестам (и полезна как страховка при правках текстов): ловит висячие
// теги, неподдерживаемые теги, неэкранированные < > & и переполнение 4096.
export function validateTelegramHtml(text) {
  const errors = [];
  const s = String(text ?? '');
  if (!s.trim()) errors.push('пустой текст');
  if (s.length > TG_TEXT_LIMIT) errors.push('длина ' + s.length + ' больше лимита ' + TG_TEXT_LIMIT);
  const stack = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '<') {
      const end = s.indexOf('>', i);
      if (end < 0) { errors.push('незакрытая скобка тега с позиции ' + i); break; }
      const raw = s.slice(i, end + 1);
      const m = raw.match(TG_TAG_RE);
      if (!m) { errors.push('некорректный тег: ' + raw.slice(0, 40)); i = end + 1; continue; }
      const closing = m[1] === '/';
      const name = m[2].toLowerCase();
      const attrs = m[3] || '';
      if (!TG_ALLOWED_TAGS.includes(name)) errors.push('неподдерживаемый тег <' + name + '>');
      if (closing) {
        if (attrs) errors.push('атрибуты у закрывающего тега </' + name + '>');
        if (!stack.length) errors.push('лишний закрывающий тег </' + name + '>');
        else if (stack[stack.length - 1] !== name) {
          errors.push('нарушен порядок тегов: ожидался </' + stack[stack.length - 1] + '>, получен </' + name + '>');
        } else stack.pop();
      } else {
        if (name === 'a') {
          if (!/\shref="[^"]+"/.test(attrs)) errors.push('у ссылки <a> нет href');
        } else if (attrs) {
          errors.push('лишние атрибуты у <' + name + '>');
        }
        if (name === 'blockquote' && stack.includes('blockquote')) errors.push('вложенная цитата');
        stack.push(name);
      }
      i = end + 1;
      continue;
    }
    if (ch === '>') { errors.push('неэкранированный > в позиции ' + i); i++; continue; }
    if (ch === '&') {
      const m = s.slice(i).match(TG_ENTITY_RE);
      if (!m) { errors.push('неэкранированный & в позиции ' + i); i++; continue; }
      i += m[0].length;
      continue;
    }
    i++;
  }
  if (stack.length) errors.push('незакрытые теги: ' + stack.join(', '));
  return { ok: errors.length === 0, errors };
}

// ── время в московском поясе ─────────────────────────────────────────────────
// Расписание живёт по Europe/Moscow независимо от TZ хоста. Для /status важны
// именно дата и время МСК, поэтому форматируем через Intl, а не local time.
function toDate(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) return new Date(value.getTime());
  if (typeof value === 'number') return new Date(value);
  const s = String(value);
  if (/^\d+$/.test(s)) return new Date(Number(s));
  return new Date(s);
}

function isValidDate(d) {
  return d instanceof Date && Number.isFinite(d.getTime());
}

function formatZonedDateTime(value, timeZone = 'Europe/Moscow') {
  const d = toDate(value);
  if (!isValidDate(d)) return '';
  const tz = String(timeZone || 'Europe/Moscow');
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(d);
    const pick = type => { const p = parts.find(x => x.type === type); return p ? p.value : ''; };
    const date = [pick('day'), pick('month'), pick('year')].filter(Boolean).join('.');
    const time = [pick('hour'), pick('minute')].filter(Boolean).join(':');
    return date && time ? date + ' ' + time : '';
  } catch {
    return localDateTime(d.getTime());
  }
}

// Публичная обёртка для тестов: фиксированный момент → «13.12.2026 10:12» МСК.
export function formatMskDateTime(value) {
  return formatZonedDateTime(value, 'Europe/Moscow');
}

function zoneLabel(timeZone) {
  return String(timeZone || 'Europe/Moscow') === 'Europe/Moscow' ? 'МСК' : String(timeZone);
}

// Расстояние от Костромы по прямой: поля distanceKm / distancePlace / distanceBasis
// добавляет lib/geo.mjs (refresh.mjs → withDistanceAll). Если distanceKm нет
// (место закупки надёжно не опознано), строки расстояния в карточке нет.
// mentionOrigin=false — когда фразу ставим под заголовком «Расстояние от Костромы».
export function distanceText(item, { mentionOrigin = true } = {}) {
  if (!item || item.distanceKm == null) return '';
  const km = Number(item.distanceKm);
  if (!Number.isFinite(km)) return '';
  const place = String(item.distancePlace || '').trim();
  let where = '';
  if (item.distanceBasis === 'region') {
    where = place ? 'ориентир — центр области (' + place + ')' : 'ориентир — центр области';
  } else if (item.distanceBasis === 'district') {
    where = place ? 'ориентир — центр района (' + place + ')' : 'ориентир — центр района';
  } else if (place) {
    where = place;
  }
  return '≈ ' + km + ' км' + (mentionOrigin ? ' от Костромы' : '') + ' по прямой' + (where ? ' · ' + where : '');
}

// ── сообщение о новой закупке ─────────────────────────────────────────────────
// Блоки «Объект / Заказчик / НМЦК / Подача заявок / ИИ / Поиск»: заголовок с
// регионом и темой, ниже — подписанные блоки, предупреждение ИИ — цитатой.
export function buildPurchaseMessage(item, { now = Date.now(), keyword = '', search = null } = {}) {
  const object = clip(item.object || 'Объект закупки не указан', ITEM_OBJECT_LIMIT);
  const head = ['<b>🆕 Новая закупка · ' + escapeHtml(itemRegionTitle(item)) + '</b>'];
  const facts = [];
  const tl = topicLine(item);
  if (tl) facts.push(tl);
  const meta = [];
  if (item.law) meta.push(escapeHtml(clip(item.law, 40)));
  if (meta.length) facts.push(meta.join(' · '));
  if (facts.length) head.push('<i>' + facts.join(' · ') + '</i>');
  // Номер закупки — отдельной строкой моноширинным кодом: его видно сразу,
  // а в Telegram Desktop клик по <code> копирует значение в буфер.
  if (item.num) head.push('№ закупки: <code>' + escapeHtml(clip(item.num, 60)) + '</code>');

  const body = [];
  body.push('<b>Объект</b>\n' + escapeHtml(object));
  const distance = distanceText(item, { mentionOrigin: false });
  if (distance) body.push('<b>Расстояние от Костромы</b>\n' + escapeHtml(distance));
  if (item.customer) body.push('<b>Заказчик</b>\n' + escapeHtml(clip(item.customer, 400)));
  body.push('<b>НМЦК</b>\n' + escapeHtml(formatPrice(item.price)));
  if (item.deadline) {
    body.push('<b>Подача заявок</b>\nдо ' + escapeHtml(item.deadline) + ' (' + escapeHtml(deadlinePhrase(item.deadline, now)) + ')');
  }
  const aiLine = aiWarningText(item);
  if (aiLine) body.push('<blockquote>🤖 <i>' + escapeHtml(aiLine) + '</i></blockquote>');
  const caption = searchCaption({ search, keyword });
  if (caption) body.push('<b>Поиск</b>\n<i>' + escapeHtml(clip(caption, 300)) + '</i>');

  const text = head.join('\n') + '\n' + DIVIDER + '\n\n' + body.join('\n\n');

  // Кнопка-ссылка в сообщении: в Telegram это inline-клавиатура под текстом.
  // Рядом — кнопка «Скопировать номер закупки»: copy_text кладёт номер в буфер обмена.
  const rows = [];
  if (item.link) rows.push([{ text: 'Открыть извещение в ЕИС', url: item.link }]);
  if (item.num) rows.push([{ text: '📋 Скопировать номер закупки', copy_text: { text: String(item.num) } }]);
  // Кнопка «Задать вопрос»: нажатие обрабатывает облачный бот, а вопрос и
  // ответ идут в тот же чат через DSH (подробности — в buildAskPrompt).
  const askData = item.num ? askCallbackData(item.num) : '';
  if (askData) rows.push([{ text: '💬 Задать вопрос по закупке', callback_data: askData }]);
  const replyMarkup = rows.length ? { inline_keyboard: rows } : null;

  return { text: clipText(text), replyMarkup };
}

// ── вопрос по закупке ─────────────────────────────────────────────────────────
// Под уведомлением — кнопка «💬 Задать вопрос по закупке». Её callback_data
// несёт только номер закупки: облачный бот по нажатию присылает в тот же чат
// приглашение написать вопрос ответом, а сам вопрос забирает DSH и отвечает
// там же, в чате. Кнопка нужна именно в группе: copy_text в группах Telegram
// не показывает, а обычные callback-кнопки работают.
export const ASK_CALLBACK_PREFIX = 'ask:';
// Заголовок приглашения — одной строкой: «Вопрос по закупке № <номер>».
// Без эмодзи и без переноса между названием и номером: так номер закупки
// остаётся частью узнаваемой шапки вопроса в тексте сообщения.
export const ASK_PROMPT_MARK = 'Вопрос по закупке';
export const ASK_PROMPT_HINT = 'ответом на это сообщение';

export function askCallbackData(num) {
  const s = String(num == null ? '' : num).trim();
  if (!s || !/^[0-9A-Za-z_-]{1,60}$/.test(s)) return '';
  return ASK_CALLBACK_PREFIX + s;
}

export function parseAskCallbackData(data) {
  const s = String(data || '');
  if (!s.startsWith(ASK_CALLBACK_PREFIX)) return null;
  const num = s.slice(ASK_CALLBACK_PREFIX.length).trim();
  if (!/^[0-9A-Za-z_-]{1,60}$/.test(num)) return null;
  return { num };
}

// Приглашение написать вопрос. Уходит в тот же чат (обычно группа), поэтому
// force_reply + selective: поле «ответить» появляется у нажавшего — его имя
// или @username упомянуто в тексте. Остальные участники его не видят.
export function buildAskPrompt({ item = null, num = '', user = null } = {}) {
  const number = String((item && item.num) || num || '').trim();
  const header = ASK_PROMPT_MARK + (number ? ' № ' + clip(number, 60) : '');
  const lines = ['<b>' + escapeHtml(header) + '</b>'];
  if (item && item.object) lines.push('<b>Объект</b>\n' + escapeHtml(clip(item.object, 400)));
  if (item && item.customer) lines.push('<b>Заказчик</b>\n' + escapeHtml(clip(item.customer, 300)));
  if (item) {
    const distance = distanceText(item);
    if (distance) lines.push(escapeHtml(distance));
  }
  const u = user && typeof user === 'object' ? user : {};
  const username = String(u.username || '').trim();
  const firstName = String(u.first_name || u.firstName || '').trim();
  const userId = Number(u.id) || 0;
  let who = '';
  if (username) who = '@' + username;
  else if (userId > 0 && firstName) who = '<a href="tg://user?id=' + userId + '">' + escapeHtml(firstName) + '</a>';
  lines.push((who ? who + ', напишите' : 'Напишите') + ', что хотите узнать по этой закупке, <b>' + ASK_PROMPT_HINT + '</b> — я разберу её и отвечу здесь же.');
  return {
    text: clipText(lines.join('\n')),
    replyMarkup: {
      force_reply: true,
      selective: true,
      input_field_placeholder: 'Ваш вопрос по закупке…',
    },
  };
}

// Ответ на приглашение узнаём по цитируемому сообщению бота: в нём есть
// заголовок-маркер и просьба ответить. Для таких сообщений и облачный бот,
// и маршрутизатор понимают: это вопрос по закупке, а не команда — даже если
// текст начинается со слова «сегодня» или «список».
export function isAskPromptMessage(message) {
  if (!message || typeof message !== 'object') return false;
  if (!message.from || message.from.is_bot !== true) return false;
  const text = String(message.text != null ? message.text : (message.caption != null ? message.caption : ''));
  return text.includes(ASK_PROMPT_MARK) && text.includes(ASK_PROMPT_HINT);
}

// Приветствие после привязки чата: подтверждает, что связь есть, и объясняет правило.
export function buildHelloMessage({ botName = '', keyword = '', count = 0, search = null } = {}) {
  const lines = ['<b>✅ Уведомления подключены</b>'];
  if (botName) lines.push('<i>Бот: ' + escapeHtml(botName) + '</i>');
  lines.push(DIVIDER, '', '<b>Что отслеживаю</b>');
  if (search && search.mode === 'topics') {
    lines.push('Три темы — ' + ALL_TOPICS_TEXT + ' — в ' + REGIONS_TEXT + '.');
    lines.push('<i>Зимнее содержание ищу только по г. Кострома — дороги и территории.</i>');
  } else if (keyword) {
    lines.push('Закупки по запросу «' + escapeHtml(keyword) + '» в ' + REGIONS_TEXT + '.');
  } else {
    lines.push('Закупки в ' + REGIONS_TEXT + '.');
  }
  lines.push('', '<b>Сейчас в списке</b>');
  lines.push(count + ' ' + ruPlural(count, 'закупка', 'закупки', 'закупок') + ' — по ним сообщений не будет.');
  lines.push('', '<i>Пришлю отдельное сообщение, как только в ЕИС появится новая закупка с открытым приёмом заявок. /help — все команды.</i>');
  return { text: clipText(lines.join('\n')) };
}

export function buildTestMessage({ count = 0, keyword = '', search = null } = {}) {
  const lines = [
    '<b>✅ Проверка связи</b>',
    '<i>Если вы читаете это в Telegram — уведомления настроены верно.</i>',
    DIVIDER,
    '',
    '<b>Поиск</b>',
  ];
  const caption = searchCaption({ search, keyword });
  lines.push(caption ? escapeHtml(caption) + '.' : 'Запрос не задан.');
  lines.push('Сейчас в списке ' + count + ' ' + ruPlural(count, 'закупка', 'закупки', 'закупок') + '.');
  lines.push('', 'Ищу в ' + REGIONS_TEXT + ' — Кострома, Ярославль, Иваново.');
  lines.push('', '<i>Каждая новая закупка будет приходить отдельным сообщением.</i>');
  return { text: clipText(lines.join('\n')) };
}

// ── список закупок «как есть» ─────────────────────────────────────────────────
// Это не уведомление о каждой закупке, а компактный перечень текущего списка:
// название, деньги, срок подачи и ссылка. Длинный список режется на несколько
// сообщений по лимиту Telegram, чтобы ничего не потерялось на границе 4096 символов.
const LIST_MAX_ITEMS = 50;
const LIST_OBJECT_LIMIT = 240;

// Кнопки выбора области и режима. callback_data короткая (до 64 байт):
//  • reg:<mode>:<region> — выбрать область, сохранив режим;
//  • nav:<mode>:<region> — переключить режим (сейчас / сегодня / 7 дней),
//    сохранив выбранную область.
export function buildRegionKeyboard({ counts = {}, mode = 'list', selected = '', pc = null } = {}) {
  const safeMode = ['list', 'today', 'week'].includes(mode) ? mode : 'list';
  const sel = REGION_IDS.includes(selected) ? selected : '';
  const total = REGION_IDS.reduce((sum, id) => sum + (Number(counts[id]) || 0), 0);
  const button = (id, label, n) => ({
    text: (sel === id ? '✓ ' : '') + label + ' (' + (Number(n) || 0) + ')',
    callback_data: 'reg:' + safeMode + ':' + (id || 'all'),
  });
  const regions = REGIONS.map(r => button(r.id, r.short, counts[r.id]));
  const modeRow = [
    { mode: 'list', label: '📋 Сейчас' },
    { mode: 'today', label: '⏳ Сегодня' },
    { mode: 'week', label: '📅 7 дней' },
  ].map(m => ({
    text: (safeMode === m.mode ? '✓ ' : '') + m.label,
    callback_data: 'nav:' + m.mode + ':' + (sel || 'all'),
  }));
  const rows = [
    modeRow,
    [button('', 'Все', total), regions[0]],
    [regions[1], regions[2]],
  ];
  // Кнопка «Компьютер» под списком закупок: открывает свежую карточку состояния
  // домашнего ПК с кнопками включения и выключения. Подпись нейтральная, поэтому
  // не устаревает, в отличие от цвета в заголовке закреплённой карточки.
  if (pc) rows.push([{ text: '🖥 Компьютер', callback_data: PC_CALLBACK.show }]);
  return { inline_keyboard: rows };
}

// /region без аргумента: короткая подсказка и те же кнопки. Если в списке пусто,
// кнопки всё равно полезны — можно вернуться к «Все» или дождаться сканирования.
export function buildRegionMenuMessage({ items = null, keyword = '', search = null, selected = '', notice = '', pc = null } = {}) {
  const all = (Array.isArray(items) ? items : []).filter(it => it && it.num);
  const counts = countItemsByRegion(all);
  const lines = ['<b>🗺 Закупки по областям</b>'];
  const caption = searchCaption({ search, keyword });
  if (caption) lines.push('<i>' + escapeHtml(caption) + '</i>');
  const winterNote = winterScopeNote({ search, keyword });
  if (winterNote) lines.push('<i>' + escapeHtml(winterNote) + '</i>');
  lines.push(DIVIDER, '');
  if (notice) lines.push('<blockquote>⚠️ ' + escapeHtml(notice) + '</blockquote>', '');
  if (all.length) {
    lines.push('Сейчас в списке ' + all.length + ' ' + ruPlural(all.length, 'закупка', 'закупки', 'закупок') + '.');
    lines.push('Кострома ' + counts.kostroma + ' · Ярославль ' + counts.yaroslavl + ' · Иваново ' + counts.ivanovo + '.');
  } else {
    lines.push('Данных пока нет: первое сканирование ЕИС ещё не закончилось.');
  }
  lines.push('', '<i>Выберите область кнопкой ниже — пришлю только её закупки. Кнопки под списком переключают область и режим: сейчас, сегодня и завтра или 7 дней.</i>');
  return { text: clipText(lines.join('\n')), replyMarkup: buildRegionKeyboard({ counts, mode: 'list', selected, pc }) };
}

// Карточка одной закупки для /list, /today и /week. Строка со сроком подачи
// идёт последней: сразу под ней Telegram показывает inline-кнопки карточки,
// поэтому «💬 Задать вопрос» оказывается прямо под словами «осталось … дн.».
// Вердикт ИИ — выше срока, ссылка на ЕИС — отдельной кнопкой (url), а не
// строкой текста, чтобы она не отрывала кнопку вопроса от срока.
function listItemBlock(item, index, now) {
  const lines = [];
  lines.push(index + '. <b>' + escapeHtml(clip(item.object || 'Объект закупки не указан', LIST_OBJECT_LIMIT)) + '</b>');
  const tags = [];
  const tl = topicLine(item);
  if (tl) tags.push(tl);
  if (item.regionTitle || item.cityTitle) tags.push('Регион: ' + itemRegionTitle(item));
  const meta = [];
  if (item.law) meta.push(item.law);
  if (meta.length) tags.push(meta.join(' · '));
  if (tags.length) lines.push('<i>' + escapeHtml(tags.join(' · ')) + '</i>');
  // Номер закупки — отдельной строкой кодом, чтобы его было легко скопировать.
  if (item.num) lines.push('№ закупки: <code>' + escapeHtml(clip(item.num, 60)) + '</code>');
  const aiLine = aiWarningText(item);
  if (aiLine) lines.push('<blockquote>🤖 <i>' + escapeHtml(aiLine) + '</i></blockquote>');
  const facts = [];
  facts.push('НМЦК: ' + escapeHtml(formatPrice(item.price)));
  if (item.deadline) {
    facts.push('подача до ' + escapeHtml(item.deadline) + ' (' + escapeHtml(deadlinePhrase(item.deadline, now)) + ')');
  }
  lines.push(facts.join(' · '));
  const distance = distanceText(item);
  if (distance) lines.push(escapeHtml(distance));
  return lines.join('\n');
}

// Кнопка «Задать вопрос» под карточкой закупки. callback_data несёт только
// номер закупки — по нему облачный бот находит её в снимке и присылает
// приглашение написать вопрос ответом; вопрос забирает DSH и отвечает в чат.
export const ASK_BUTTON_TEXT = '💬 Задать вопрос';
export const LIST_LINK_BUTTON_TEXT = '🔗 Открыть в ЕИС';
function askButtonFor(item) {
  const data = item && item.num ? askCallbackData(item.num) : '';
  if (!data) return null;
  return { text: ASK_BUTTON_TEXT, callback_data: data };
}

// В Telegram inline-клавиатура всегда одна на сообщение и показывается под
// всем его текстом. Поэтому каждая закупка списка приходит отдельной
// карточкой: тогда у каждой карточки своя кнопка «💬 Задать вопрос» прямо под
// сроком подачи. Верхняя кнопка карточки — вопрос, ниже — ссылка на ЕИС;
// кнопки режимов и областей добавляются только к последней карточке, когда
// список уже отправлен целиком (иначе можно переключить режим на середине).
function buildListItemMessages(items, { now = Date.now(), replyMarkup = null } = {}) {
  return items.map((item, i) => {
    const rows = [];
    const ask = askButtonFor(item);
    if (ask) rows.push([ask]);
    if (item.link) rows.push([{ text: LIST_LINK_BUTTON_TEXT, url: item.link }]);
    if (i === items.length - 1 && replyMarkup) {
      const extra = Array.isArray(replyMarkup.inline_keyboard) ? replyMarkup.inline_keyboard : [];
      for (const row of extra) rows.push(row);
    }
    const out = { text: clipText(listItemBlock(item, i + 1, now)) };
    if (rows.length) out.replyMarkup = { inline_keyboard: rows };
    return out;
  });
}

// Пояснение к формату списка в его шапке.
const LIST_HINT = '<i>Каждая закупка — отдельным сообщением. Под сроком подачи — кнопка «' + ASK_BUTTON_TEXT + '».</i>';

export function buildListMessages(items, { keyword = '', search = null, now = Date.now(), region = '', pc = null } = {}) {
  const allBase = (Array.isArray(items) ? items : []).filter(it => it && it.num);
  const all = filterByRegion(allBase, region);
  const shown = all.slice(0, LIST_MAX_ITEMS);
  const counts = countItemsByRegion(allBase);
  const keyboard = buildRegionKeyboard({ counts, mode: 'list', selected: region, pc });
  const title = region ? 'Закупки · ' + regionTitle(region) : LIST_TITLE;
  const headLines = ['<b>📋 ' + escapeHtml(title) + '</b>'];
  const caption = searchCaption({ search, keyword });
  if (caption) headLines.push('<i>' + escapeHtml(caption) + '</i>');
  const winterNote = winterScopeNote({ search, keyword });
  if (winterNote) headLines.push('<i>' + escapeHtml(winterNote) + '</i>');
  if (region) headLines.push('<i>Область: ' + escapeHtml(regionTitle(region)) + '.</i>');
  else headLines.push('<i>Области: ' + REGIONS_SHORT + '.</i>');
  headLines.push(DIVIDER, '');
  if (!shown.length) {
    headLines.push(region
      ? 'Сейчас в ' + escapeHtml(regionWhere(region)) + ' нет закупок с открытым приёмом заявок.'
      : 'Сейчас в списке нет закупок с открытым приёмом заявок.');
    headLines.push('', '<i>О каждой новой пришлю отдельное сообщение — как только она появится в ЕИС.</i>');
    return [{ text: clipText(headLines.join('\n')), replyMarkup: keyboard }];
  }
  headLines.push(region
    ? 'В ' + escapeHtml(regionWhere(region)) + ': ' + all.length + ' ' + ruPlural(all.length, 'закупка', 'закупки', 'закупок') + ' с открытым приёмом заявок.'
    : 'В списке ' + all.length + ' ' + ruPlural(all.length, 'закупка', 'закупки', 'закупок') + ' с открытым приёмом заявок.');
  headLines.push('', LIST_HINT);
  const rest = all.length - shown.length;
  if (rest > 0) {
    headLines.push('<i>…и ещё ' + rest + ' ' + ruPlural(rest, 'закупка', 'закупки', 'закупок')
      + ' — остальное можно сузить фильтром по теме и области на странице или командой /key.</i>');
  }
  // Первым — шапка с фильтром и количеством, затем по одному сообщению на
  // закупку. Кнопки режимов и областей — под последней карточкой.
  const header = { text: clipText(headLines.join('\n')) };
  return [header, ...buildListItemMessages(shown, { now, replyMarkup: keyboard })];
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

export function buildDeadlineMessages(items, { keyword = '', search = null, now = Date.now(), days = 1, kind = 'today', region = '', pc = null } = {}) {
  const all = (Array.isArray(items) ? items : []).filter(it => it && it.num);
  const pickedAll = pickByDeadline(all, { days, now });
  const picked = region ? pickedAll.filter(x => x.item.region === region) : pickedAll;
  const counts = countItemsByRegion(pickedAll.map(x => x.item));
  const keyboard = buildRegionKeyboard({ counts, mode: kind, selected: region, pc });
  const baseTitle = DEADLINE_TITLES[kind] || DEADLINE_TITLES.today;
  const title = region ? baseTitle + ' · ' + regionTitle(region) : baseTitle;
  const headLines = ['<b>⏳ ' + escapeHtml(title) + '</b>'];
  const caption = searchCaption({ search, keyword });
  if (caption) headLines.push('<i>' + escapeHtml(caption) + '</i>');
  const winterNote = winterScopeNote({ search, keyword });
  if (winterNote) headLines.push('<i>' + escapeHtml(winterNote) + '</i>');
  if (region) headLines.push('<i>Область: ' + escapeHtml(regionTitle(region)) + '.</i>');
  else headLines.push('<i>Области: ' + REGIONS_SHORT + '.</i>');
  headLines.push(DIVIDER, '');
  if (!picked.length) {
    if (region) {
      headLines.push(kind === 'week'
        ? 'В ближайшие 7 дней в ' + escapeHtml(regionWhere(region)) + ' ни одна закупка из списка не закрывается.'
        : 'Сегодня и завтра в ' + escapeHtml(regionWhere(region)) + ' ни одна закупка из списка не закрывается.');
    } else {
      headLines.push(kind === 'week'
        ? 'В ближайшие 7 дней ни одна закупка из списка не закрывается.'
        : 'Сегодня и завтра ни одна закупка из списка не закрывается.');
    }
    headLines.push('', '<i>Полный список — команда /list.</i>');
    return [{ text: clipText(headLines.join('\n')), replyMarkup: keyboard }];
  }
  const n = picked.length;
  headLines.push((kind === 'week' ? 'Закрывается в ближайшие 7 дней: ' : 'Закрывается сегодня или завтра: ')
    + n + ' ' + ruPlural(n, 'закупка', 'закупки', 'закупок')
    + (region ? ' в ' + escapeHtml(regionWhere(region)) : '') + '.');
  headLines.push('', LIST_HINT);
  // Шапка с количеством, затем отдельная карточка на каждую закупку с её
  // собственной кнопкой вопроса под сроком подачи.
  const header = { text: clipText(headLines.join('\n')) };
  return [header, ...buildListItemMessages(picked.map(x => x.item), { now, replyMarkup: keyboard })];
}

// ── ответы на команды бота ───────────────────────────────────────────────────
export function buildHelpMessage({ keyword = '', count = 0, search = null } = {}) {
  const lines = [
    '<b>🧭 Что умеет этот бот</b>',
    '<i>Закупки трёх областей: Кострома · Ярославль · Иваново</i>',
    DIVIDER,
    '',
    '<b>🚀 Начало</b>',
    '/start — привязать чат и открыть эту справку',
    '',
    '<b>📋 Списки</b>',
    '/list — закупки, которые есть в списке сейчас',
    '/today — что закрывается сегодня и завтра',
    '/week — что закрывается в ближайшие 7 дней',
    '/region — выбрать область кнопками',
    '',
    '<b>🔎 Поиск</b>',
    '/key ремонт тротуаров — искать только по своей фразе',
    '/topics — вернуться к трём темам: дороги, благоустройство, зимнее содержание',
    '',
    '<b>⚙️ Управление</b>',
    '/refresh — сканировать ЕИС сейчас',
    '/status — состояние: расписание, сканирование, уведомления',
    '/on и /off — включить или выключить уведомления о новых',
    '/pc — компьютер: состояние и кнопки «Включить компьютер» / «Выключить компьютер»',
    '/wake — разбудить компьютер (можно написать: «разбуди компьютер»)',
    '/shutdown — выключить компьютер (можно написать: «выключи компьютер»)',
    '/help — эта подсказка',
    '',
    '<b>ℹ️ Как это работает</b>',
    '— В /list, /today и /week каждая закупка приходит отдельным сообщением: сразу под сроком подачи — кнопка «💬 Задать вопрос».',
    '— В /region и под последней карточкой списка — кнопки областей и режимов, а также кнопка «🖥 Компьютер».',
    '— Вверху чата «Закупки кострома» закреплена карточка «Компьютер»: 🟢 включён, 🔴 выключен, 🟡 пробуждается. Кнопки на ней работают у владельца бота.',
    '— Зимнее содержание ищется только по г. Кострома — дороги и территории.',
    '— Новые закупки приходят сами, отдельным сообщением.',
  ];
  const caption = searchCaption({ search, keyword });
  if (caption) lines.push('', '<b>Сейчас</b>', '<i>' + escapeHtml(caption) + '</i>');
  lines.push(count
    ? 'В списке ' + count + ' ' + ruPlural(count, 'закупка', 'закупки', 'закупок') + '.'
    : 'Данных пока нет: первое сканирование ЕИС ещё не закончилось.');
  return { text: clipText(lines.join('\n')) };
}

export function buildNoDataMessage() {
  return {
    text: clipText([
      '<b>⏳ Данных пока нет</b>',
      '<i>Первое сканирование ЕИС ещё не закончилось — обычно это 30–90 секунд.</i>',
      DIVIDER,
      '',
      'Попробуйте через минуту.',
      'Если это длится долго — команда /status покажет, что мешает обновлению.',
    ].join('\n')),
  };
}

// Чат ещё не привязан (пустая папка data на бесплатном хостинге): объясняем, что
// делать, вместо молчания — иначе выглядит, будто бот не работает.
export function buildUnboundMessage() {
  return {
    text: clipText([
      '<b>🔒 Этот чат пока не привязан</b>',
      '<i>Бот личный: список закупок видит только привязанный чат.</i>',
      DIVIDER,
      '',
      'Отправьте /start — и я привяжу этот чат и пришлю подсказку по командам.',
    ].join('\n')),
  };
}

export function buildUnknownCommandMessage() {
  return {
    text: clipText([
      '<b>🤔 Не знаю такую команду</b>',
      '<i>Похоже на команду, но такой нет. Вот что есть:</i>',
      DIVIDER,
      '',
      '<b>📋 Списки</b>',
      '/list — список сейчас',
      '/today — сроки на сегодня и завтра',
      '/week — сроки на 7 дней',
      '/region — выбрать область',
      '',
      '<b>🔎 Поиск и управление</b>',
      '/key — искать по своему запросу',
      '/topics — вернуться к трём темам',
      '/status — состояние и расписание',
      '/refresh — обновить сейчас',
      '/on и /off — уведомления',
      '/pc — компьютер: состояние и включение/выключение',
      '/wake — разбудить компьютер',
      '/shutdown — выключить компьютер',
      '',
      '/help — полная подсказка',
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
  const d = toDate(ts);
  if (!isValidDate(d)) return '';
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
  const schedule = rt.schedule && typeof rt.schedule === 'object' ? rt.schedule : null;
  const tz = String((schedule && schedule.timeZone) || 'Europe/Moscow');
  const zone = zoneLabel(tz);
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
  if (winterNote) searchLines.push('<i>' + escapeHtml(winterNote) + '</i>');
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
    if (aiErr) aiLines.push('<blockquote>⚠️ ИИ: ошибка — ' + escapeHtml(clip(aiErr.message, 200)) + '</blockquote>');
  } else if (ai && ai.reason) {
    aiTitle = ai.mode === 'full' ? '🤖 ИИ-отбор' : '🤖 ИИ-проверка';
    aiLines.push((ai.mode === 'full' ? 'ИИ-отбор: ' : 'ИИ-проверка: ') + escapeHtml(clip(ai.reason, 160)));
  }
  addSection(aiTitle, aiLines);

  // ── Сканирование ──────────────────────────────────────────────────────────
  // Ошибка сканирования — отдельной цитатой, чтобы не терялась в тексте.
  // Если сервер не прислал rt.error, берём последнюю ошибку расписания.
  const scanError = rt.error ? String(rt.error) : (schedule && schedule.lastError ? String(schedule.lastError) : '');
  const scanLines = [];
  if (rt.refreshing) scanLines.push('Сейчас: идёт сканирование ЕИС…');
  if (scanError) scanLines.push('<blockquote>Ошибка сканирования: ' + escapeHtml(clip(scanError, 300)) + '</blockquote>');
  addSection('⏱ Сканирование', scanLines);

  // ── Расписание ────────────────────────────────────────────────────────────
  // Получасовые автозапуски в окне 08:00–22:00 МСК. Данные — из runtime.schedule
  // (контракт сервера); если его нет (старые тесты/заглушки) — fallback на
  // rt.nextRefreshAt и пояснение про получасовое расписание.
  const schedLines = [];
  const interval = Math.max(1, Number(schedule && schedule.intervalMinutes) || 30);
  const winStart = String((schedule && schedule.windowStart) || '08:00');
  const winEnd = String((schedule && schedule.windowEnd) || '22:00');
  schedLines.push('Каждые ' + interval + ' минут: окно ' + escapeHtml(winStart) + '–' + escapeHtml(winEnd) + ' ' + escapeHtml(zone) + '.');
  const nextAt = schedule
    ? (Number(schedule.nextAt) > 0 ? Number(schedule.nextAt) : null)
    : (Number(rt.nextRefreshAt) > 0 ? Number(rt.nextRefreshAt) : null);
  const nextKind = schedule && (schedule.nextKind === 'auto' || schedule.nextKind === 'retry') ? schedule.nextKind : '';
  const retrying = !!(schedule && schedule.retrying);
  if (nextAt) {
    const nextText = formatZonedDateTime(nextAt, tz);
    const left = minutesLeft(nextAt - now);
    const leftNote = left > 0 ? 'через ' + left + ' мин.' : 'вот-вот';
    if (nextText) {
      const when = nextText + ' ' + zone;
      if (schedule) {
        if (retrying || nextKind === 'retry') schedLines.push('Повтор после ошибки: ' + when + ' (' + leftNote + ').');
        else schedLines.push('Следующее автосканирование: ' + when + ' (' + leftNote + ').');
      } else if (!rt.refreshing) {
        schedLines.push('Следующее сканирование: ' + when + ' (' + leftNote + ').');
      }
    }
  } else if (schedule && retrying) {
    schedLines.push('Повтор после ошибки: время следующей попытки уточняется.');
  }
  if (schedule) {
    const lastScan = toDate(schedule.lastScanAt);
    const lastScanText = isValidDate(lastScan) ? formatZonedDateTime(lastScan, tz) : '';
    if (lastScanText) {
      const src = schedule.lastScanSource === 'manual'
        ? ' (вручную)'
        : (schedule.lastScanSource === 'auto' || schedule.lastScanSource === 'retry' ? ' (авто)' : '');
      schedLines.push('Последняя проверка: ' + lastScanText + ' ' + zone + src + '.');
    } else {
      schedLines.push('Проверка ещё не выполнялась.');
    }
    const lastAuto = toDate(schedule.lastAutoScanAt);
    const lastAutoText = isValidDate(lastAuto) ? formatZonedDateTime(lastAuto, tz) : '';
    if (lastAutoText && (!isValidDate(lastScan) || lastAuto.getTime() !== lastScan.getTime())) {
      schedLines.push('Последний автозапуск: ' + lastAutoText + ' ' + zone + '.');
    }
  }

  addSection('🗓 Расписание', schedLines);

  // ── Уведомления ───────────────────────────────────────────────────────────
  const notifLines = [];
  if (ast && ast.configured) {
    notifLines.push('Уведомления о новых: ' + (ast.enabled ? 'включены' : 'выключены (/on — включить)'));
    if (ast.target && ast.target.title) notifLines.push('Чат: «' + escapeHtml(ast.target.title) + '»');
    if (Number(ast.queued) > 0) notifLines.push('В очереди на отправку: ' + Number(ast.queued));
    if (!scanError && ast.lastError) {
      notifLines.push('<blockquote>⚠️ Telegram: ' + escapeHtml(clip(ast.lastError, 200)) + '</blockquote>');
    }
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
  const statusAt = formatZonedDateTime(now, tz);
  if (statusAt) lines.push('<i>статус на ' + escapeHtml(statusAt) + ' ' + escapeHtml(zone) + '</i>');
  lines.push(DIVIDER, '');
  for (const sec of sections) {
    lines.push('<b>' + sec.title + '</b>', ...sec.lines, '');
  }
  lines.push(DIVIDER);
  lines.push('<i>/list · /today · /week · /refresh · /help</i>');
  return { text: clipText(lines.join('\n').trim()) };
}

export function buildRefreshAcceptedMessage({ keyword = '', search = null } = {}) {
  const lines = ['<b>🔄 Сканирую ЕИС</b>'];
  const caption = searchCaption({ search, keyword });
  if (caption) lines.push('<i>' + escapeHtml(caption) + '</i>');
  const winterNote = winterScopeNote({ search, keyword });
  if (winterNote) lines.push('<i>' + escapeHtml(winterNote) + '</i>');
  lines.push(DIVIDER, '');
  lines.push('Ищу в Костромской, Ярославской и Ивановской областях.');
  lines.push('Обычно это 30–90 с. Результат пришлю сразу после сканирования.');
  return { text: clipText(lines.join('\n')) };
}

export function buildRefreshBusyMessage() {
  return {
    text: clipText([
      '<b>⏳ Сканирование уже идёт</b>',
      '<i>Дождитесь результата — он придёт отдельным сообщением.</i>',
      DIVIDER,
      '',
      '/status покажет состояние и расписание.',
    ].join('\n')),
  };
}

export function buildRefreshErrorMessage(error) {
  return {
    text: clipText([
      '<b>⚠️ Сканирование не удалось</b>',
      DIVIDER,
      '',
      '<blockquote>' + escapeHtml(clip(String(error || 'неизвестная ошибка'), 500)) + '</blockquote>',
      '',
      '<i>Попробую ещё раз по расписанию. /status — подробности.</i>',
    ].join('\n')),
  };
}

// ── /wake: пробуждение компьютера через роутер ────────────────────────────────
// Текст не обещает, что ПК уже включился: роутер подтверждает только отправку
// магического пакета, а загрузка Windows и запуск DSH занимают минуты. Причину ошибки
// показываем по-человечески, без пароля и технических подробностей RCI.
export function buildWakeSentMessage() {
  return {
    text: clipText([
      '<b>🖥️ Бужу компьютер</b>',
      '<i>Роутер Keenetic принял команду и отправил магический пакет Wake-on-LAN.</i>',
      DIVIDER,
      '',
      'Обычно Windows и DSH загружаются за 1–2 минуты; после полного выключения может понадобиться до 3 минут.',
      'Карточка «Компьютер» станет зелёной сама, когда ПК выйдет на связь. Если реакции нет — нажмите «Разбудить ещё раз» в карточке.',
      'Если он не включился, проверьте, что ноутбук подключён к зарядке и Ethernet-кабелю.',
    ].join('\n')),
  };
}

export function buildWakeAlreadyOnlineMessage() {
  return {
    text: clipText([
      '<b>🟢 Компьютер уже включён</b>',
      '<i>Он на связи — будить не нужно, роутер не вызывался.</i>',
      DIVIDER,
      '',
      'Выключить можно кнопкой «⏻ Выключить компьютер» в карточке «Компьютер» или командой /shutdown.',
    ].join('\n')),
  };
}

export function buildWakeAlreadyWakingMessage() {
  return {
    text: clipText([
      '<b>🟡 Компьютер уже пробуждается</b>',
      '<i>Сигнал отправлен меньше 20 секунд назад — повторно роутер не дёргаю.</i>',
      DIVIDER,
      '',
      'Обычно загрузка занимает 1–2 минуты. Когда ПК выйдет на связь, карточка «Компьютер» станет зелёной. Если реакции нет, нажмите «Разбудить ещё раз» в карточке.',
    ].join('\n')),
  };
}

export function buildWakeErrorMessage(code = 'unavailable') {
  const reasons = {
    not_configured: 'Команда /wake пока не подключена: облачному боту не переданы настройки роутера.',
    auth_failed: 'Роутер не принял служебный логин или пароль.',
    unavailable: 'Не удалось связаться с роутером. Проверьте домашний интернет и попробуйте ещё раз.',
    not_confirmed: 'Роутер ответил, но не подтвердил отправку сигнала пробуждения.',
    bad_response: 'Роутер вернул неожиданный ответ. Попробуйте ещё раз чуть позже.',
    too_often: 'Сигнал уже отправлялся только что — подождите несколько секунд и попробуйте снова.',
  };
  return {
    text: clipText([
      '<b>⚠️ Не удалось разбудить компьютер</b>',
      '<i>Магический пакет не отправлен.</i>',
      DIVIDER,
      '',
      escapeHtml(reasons[code] || reasons.bad_response),
      '',
      'Если ошибка повторится — проверьте питание и подключение роутера.',
    ].join('\n')),
  };
}

// ── /shutdown: выключение домашнего компьютера ───────────────────────────────
// Текст не утверждает, что ПК уже выключен: облако передало команду локальному
// агенту, он выполнит shutdown в ближайшие секунды. Статус вверху чата покажет,
// когда DSH пропадёт со связи.
export function buildShutdownSentMessage() {
  return {
    text: clipText([
      '<b>🔌 Выключаю компьютер</b>',
      '<i>Команда передана на домашний ПК.</i>',
      DIVIDER,
      '',
      'Windows завершит работу в ближайшие секунды.',
      'Включить обратно — команда /wake.',
    ].join('\n')),
  };
}

export function buildShutdownErrorMessage(code = 'unavailable') {
  const reasons = {
    not_configured: 'Команда выключения пока не подключена.',
    offline: 'Компьютер уже выключен или DSH на нём не в сети — выключать нечего.',
    unavailable: 'Не удалось передать команду выключения. Попробуйте ещё раз чуть позже.',
  };
  return {
    text: clipText([
      '<b>⚠️ Не удалось выключить компьютер</b>',
      '<i>Команда не выполнена.</i>',
      DIVIDER,
      '',
      escapeHtml(reasons[code] || reasons.unavailable),
    ].join('\n')),
  };
}

// Отказ, если /wake или /shutdown в общем чате написал не владелец бота.
export function buildOwnerOnlyPowerMessage() {
  return {
    text: clipText([
      '<b>🔒 Только для владельца бота</b>',
      '<i>Команды /wake и /shutdown в этом чате может выполнять только владелец.</i>',
    ].join('\n')),
  };
}

export function buildKeyHelpMessage({ keyword = '', search = null } = {}) {
  const lines = ['<b>🔑 Поисковый запрос</b>', DIVIDER, ''];
  if (search && search.mode === 'topics') {
    lines.push('<b>Сейчас</b>');
    lines.push('Ищу по трём темам: ' + ALL_TOPICS_TEXT + '.');
    lines.push('', '<b>Как сменить</b>');
    lines.push('Напишите: /key ремонт тротуаров');
    lines.push('Свой запрос заменяет три темы; вернуть темы — /topics.');
  } else {
    lines.push('<b>Сейчас</b>');
    lines.push(keyword ? 'Запрос: «' + escapeHtml(keyword) + '»' : 'Запрос не задан.');
    lines.push('', '<b>Как сменить</b>');
    lines.push('Напишите: /key ремонт тротуаров');
    lines.push('Вернуть три темы: /topics');
  }
  lines.push('', '<i>Запрос уходит в поиск ЕИС как есть. Слишком общий запрос даёт много мусора —'
    + ' лучше добавить вид работ или район.</i>');
  return { text: clipText(lines.join('\n')) };
}

export function buildKeywordChangedMessage({ keyword = '', search = null } = {}) {
  const lines = ['<b>✏️ Запрос изменён</b>'];
  if (keyword) lines.push('<i>Теперь ищу только: «' + escapeHtml(keyword) + '»</i>');
  if (search && search.detectedTopic === 'winter') {
    lines.push('<i>Зимний запрос ищется только по г. Кострома — дороги и территории.</i>');
  }
  lines.push(DIVIDER, '');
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
  const lines = ['<b>🗂 Поиск по трём темам включён</b>', DIVIDER, ''];
  lines.push('<b>Темы</b>', escapeHtml(titles.length ? titles.join(', ') : ALL_TOPICS_TEXT));
  lines.push('', '<b>Области</b>', 'Костромская, Ярославская, Ивановская.');
  lines.push('', '<i>Зимнее содержание ищу только по г. Кострома — дороги и территории.</i>');
  lines.push('', 'Сканирую ЕИС — результат пришлю сразу после сканирования.');
  lines.push('Чтобы искать только по своему запросу — /key фраза.');
  return { text: clipText(lines.join('\n')) };
}

export function buildNotificationsMessage({ enabled = true, targetTitle = '' } = {}) {
  const lines = enabled
    ? ['<b>✅ Уведомления включены</b>', DIVIDER, '', '<i>О каждой новой закупке пришлю отдельное сообщение.</i>']
    : ['<b>🔕 Уведомления выключены</b>', DIVIDER, '', '<i>Новые закупки приходить не будут. /list, /today и /week работают как обычно.</i>'];
  if (targetTitle) lines.push('', '<b>Чат</b>', '«' + escapeHtml(targetTitle) + '»');
  return { text: clipText(lines.join('\n')) };
}

export function buildErrorReply(error) {
  return {
    text: clipText([
      '<b>⚠️ Не получилось</b>',
      DIVIDER,
      '',
      '<blockquote>' + escapeHtml(clip(String(error || 'неизвестная ошибка'), 500)) + '</blockquote>',
    ].join('\n')),
  };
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
