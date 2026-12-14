// Клиент ЕИС для живого приложения: cookie-jar + обход Anubis PoW
import { createHash } from 'node:crypto';

export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export class EisSession {
  constructor() {
    this.jar = new Map();
    this.solved = 0;
  }

  cookieHeader() {
    return [...this.jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  storeCookies(res) {
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const raw of list) {
      const [pair] = raw.split(';');
      const idx = pair.indexOf('=');
      if (idx < 0) continue;
      const name = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1).trim();
      const expired = /Max-Age=0(;|$)/i.test(raw) || value === '';
      if (expired) this.jar.delete(name);
      else this.jar.set(name, value);
    }
  }

  async raw(url, { method = 'GET', headers = {}, redirect = 'manual', timeoutMs = 90000 } = {}) {
    const h = {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
      'Upgrade-Insecure-Requests': '1',
      ...headers,
    };
    const c = this.cookieHeader();
    if (c) h['Cookie'] = c;
    const res = await fetch(url, { method, headers: h, redirect, signal: AbortSignal.timeout(timeoutMs) });
    this.storeCookies(res);
    return res;
  }

  solvePoW(html, pageUrl) {
    const m = html.match(/<script id="anubis_challenge" type="application\/json">([\s\S]*?)<\/script>/);
    if (!m) return null;
    const ch = JSON.parse(m[1]);
    const randomData = ch.challenge.randomData;
    const difficulty = ch.rules?.difficulty ?? ch.challenge.difficulty;
    const target = '0'.repeat(difficulty);
    const t0 = Date.now();
    let nonce = 0;
    let hash = '';
    for (;;) {
      hash = createHash('sha256').update(randomData + nonce, 'utf8').digest('hex');
      if (hash.startsWith(target)) break;
      nonce++;
      if (nonce > 80_000_000) throw new Error('PoW не сошёлся');
    }
    const u = new URL('https://zakupki.gov.ru/.within.website/x/cmd/anubis/api/pass-challenge');
    const pu = new URL(pageUrl);
    u.searchParams.set('id', ch.challenge.id);
    u.searchParams.set('response', hash);
    u.searchParams.set('nonce', String(nonce));
    u.searchParams.set('redir', pu.pathname + pu.search);
    u.searchParams.set('elapsedTime', String(Date.now() - t0));
    return { url: u.toString(), nonce, hash, ms: Date.now() - t0 };
  }

  async get(url, { tries = 4, label = '', follow = true, maxRedirects = 4, timeoutMs = 90000 } = {}) {
    let lastStatus = 0;
    let target = url;
    for (let i = 0; i < tries; i++) {
      const res = await this.raw(target, { timeoutMs });
      lastStatus = res.status;
      const body = await res.text();
      if (follow && res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (loc && maxRedirects > 0) {
          target = loc.startsWith('http') ? loc : 'https://zakupki.gov.ru' + loc;
          try { new URL(target); } catch { target = 'https://zakupki.gov.ru' + loc; }
          maxRedirects--;
          tries++;
          continue;
        }
      }
      if (body.includes('anubis_challenge')) {
        const sol = this.solvePoW(body, url);
        if (!sol) throw new Error('не удалось разобрать challenge');
        const pr = await this.raw(sol.url, { redirect: 'manual' });
        await pr.text();
        this.solved++;
        console.log(`[anubis] ${label} решено за ${sol.ms} мс (nonce=${sol.nonce}), pass-challenge → ${pr.status}`);
        if (pr.status >= 400) throw new Error(`pass-challenge вернул ${pr.status}`);
        continue;
      }
      return { status: res.status, body, url: res.url };
    }
    throw new Error(`не удалось получить ${url} (последний статус ${lastStatus})`);
  }
}

// URL выдачи ЕИС: только открытый приём заявок, 44+223 ФЗ, по 100 на страницу
export function searchUrl(keyword, page, extra = {}) {
  const u = new URL('https://zakupki.gov.ru/epz/order/extendedsearch/results.html');
  u.searchParams.set('searchString', keyword);
  u.searchParams.set('morphology', 'on');
  u.searchParams.set('search-filter', 'Дате размещения');
  u.searchParams.set('pageNumber', String(page));
  u.searchParams.set('sortDirection', 'false');
  u.searchParams.set('recordsPerPage', '_100');
  u.searchParams.set('showLotsInfoHidden', 'false');
  u.searchParams.set('sortBy', 'UPDATE_DATE');
  u.searchParams.set('fz44', 'on');
  u.searchParams.set('fz223', 'on');
  u.searchParams.set('af', 'on');
  u.searchParams.set('currencyIdGeneral', '-1');
  for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v);
  return u.toString();
}
