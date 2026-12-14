// Разбор страницы выдачи zakupki.gov.ru (extendedsearch/results.html)

const BLOCK_SEP = '<div class="search-registry-entry-block';

export function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, d) => {
      try { return String.fromCodePoint(Number(d)); } catch { return ' '; }
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ' '; }
    })
    .replace(/&quot;/g, '"')
    .replace(/&laquo;/g, '«')
    .replace(/&raquo;/g, '»')
    .replace(/&nbsp;/g, ' ')
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

// ЕИС подсвечивает совпадения прямо внутри слов: «<span class='highlightColor'>ремонт</span>у».
// Если заменять такие теги пробелом, получается «ремонт у», «автомобильн ой» — и текст
// нечитаем, и словесные правила перестают узнавать слова. Поэтому строчные теги
// подсветки убираем без пробела, остальные теги — с пробелом, как раньше.
const INLINE_TAG = /<\/?(?:span|b|i|em|strong|mark|font|u)\b[^>]*>/gi;

export function textOf(html) {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(INLINE_TAG, '')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

// «218 записей» / «более 290 000 записей»
export function totalOf(html) {
  const m = html.match(/search-results__total[^>]*>([\s\S]{0,300}?)<\/div>/);
  if (!m) return { count: null, capped: false };
  const raw = textOf(m[1]);
  const capped = /более/i.test(raw);
  const digits = (raw.match(/[\d\s\u00a0]+/) || [])[0] || '';
  const n = parseInt(digits.replace(/[\s\u00a0]/g, ''), 10);
  return { count: Number.isFinite(n) ? n : null, capped };
}

function parsePrice(raw) {
  const t = (raw || '').replace(/\s|\u00a0/g, '');
  const m = t.match(/(\d[\d.,]*)/);
  if (!m) return null;
  const s = m[1];
  // русский формат: 22 449 434,05
  if (s.includes(',')) {
    const [intPart, frac] = s.split(',');
    const v = parseFloat(intPart.replace(/\./g, '') + '.' + (frac || '0'));
    return Number.isFinite(v) ? v : null;
  }
  const v = parseFloat(s.replace(/\./g, ''));
  return Number.isFinite(v) ? v : null;
}

function extractOrg(block) {
  const i = block.indexOf('organizationCode=');
  if (i < 0) return { orgCode: '', customer: '' };
  const codeM = block.slice(i).match(/organizationCode=(\d{6,15})/);
  const orgCode = codeM ? codeM[1] : '';
  const open = block.indexOf('>', i);
  const close = block.indexOf('</a>', open);
  if (open < 0 || close < 0) return { orgCode, customer: '' };
  const customer = textOf(block.slice(open + 1, close)).replace(/^[\s,;]+|[\s,;]+$/g, '');
  return { orgCode, customer };
}

export function parseBlock(block) {
  const numM = block.match(/regNumber=(\d{10,25})/);
  if (!numM) return null;
  const num = numM[1];

  const bodyIdx = block.indexOf('registry-entry__body');
  const header = bodyIdx > 0 ? block.slice(0, bodyIdx) : block.slice(0, 3000);
  let law = '';
  if (/223-ФЗ/.test(header)) law = '223-ФЗ';
  else if (/44-ФЗ/.test(header)) law = '44-ФЗ';

  const stageM = header.match(/registry-entry__header-mid__title[^>]*>([\s\S]{0,300}?)<\/div>/);
  const stage = stageM ? textOf(stageM[1]) : '';

  const text = textOf(block);
  const objM = text.match(/Объект закупки ([\s\S]*?)(?:Организация, осуществляющая размещение|Начальная цена)/);
  const object = objM ? objM[1].replace(/\s+/g, ' ').trim() : '';

  const { orgCode, customer } = extractOrg(block);

  const priceM = block.match(/price-block__value[^>]*>([\s\S]{0,400}?)<\/div>/);
  const price = parsePrice(priceM ? textOf(priceM[1]) : text.match(/Начальная цена\s*([\d\s.,]+)\s*₽/)?.[1] || '');

  const placed = text.match(/Размещено (\d{2}\.\d{2}\.\d{4})/)?.[1] || '';
  const updated = text.match(/Обновлено (\d{2}\.\d{2}\.\d{4})/)?.[1] || '';
  const deadline = text.match(/Окончание подачи заявок (\d{2}\.\d{2}\.\d{4})/)?.[1] || '';

  let link = '';
  const lm = block.match(/href="(\/epz\/order\/notice\/[^"]*?common-info[^"]*?regNumber=\d+[^"]*)"/);
  if (lm) link = 'https://zakupki.gov.ru' + lm[1];
  if (!link) {
    const pf = block.match(/href="(\/epz\/order\/notice\/[^"]*?regNumber=\d+[^"]*)"/);
    if (pf) link = 'https://zakupki.gov.ru' + pf[1];
  }
  if (!link) link = 'https://zakupki.gov.ru/epz/order/notice/printForm/view.html?regNumber=' + num;

  return {
    num, law, stage, object, customer, orgCode, price,
    placed, updated, deadline, link,
  };
}

export function parseSearchPage(html) {
  const total = totalOf(html);
  const parts = html.split(BLOCK_SEP);
  parts.shift();
  const items = [];
  for (const p of parts) {
    const rec = parseBlock(p);
    if (rec) items.push(rec);
  }
  return { total, items };
}
