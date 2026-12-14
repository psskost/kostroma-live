// Туннель к внешнему серверу через HTTP- или SOCKS5-прокси.
//
// Зачем это здесь: `api.telegram.org` у некоторых провайдеров закрыт — соединение
// просто не устанавливается. Приложение не может «пробить» блокировку, но может
// ходить через прокси/VPN, который человек уже держит на этом компьютере
// (у v2rayN это http://127.0.0.1:10809 и socks5://127.0.0.1:10808).
//
// Модуль умеет только две вещи: поднять TCP-туннель и натянуть на него TLS.
// TLS-проверка при этом остаётся включённой (rejectUnauthorized) — несмотря на то,
// что в server.mjs для ЕИС она отключена глобальной переменной окружения:
// на уровне отдельного соединения Node эту опцию уважает (проверено).
import net from 'node:net';
import tls from 'node:tls';

const CONNECT_TIMEOUT_MS = 25_000;
const MAX_HEAD = 64 * 1024;

export class ProxyError extends Error {
  constructor(message, { code = 'PROXY', retryable = true } = {}) {
    super(message);
    this.name = 'ProxyError';
    this.code = code;
    this.retryable = retryable;
  }
}

// «127.0.0.1:10809», "http://user:pass@host:8080", "socks5://127.0.0.1:10808".
export function parseProxy(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  let u;
  try {
    u = new URL(/^[a-z0-9+.-]+:\/\//i.test(s) ? s : 'http://' + s);
  } catch {
    throw new ProxyError(
      'Не понял адрес прокси «' + s.slice(0, 60) + '». Пример: http://127.0.0.1:10809 или socks5://127.0.0.1:10808',
      { retryable: false },
    );
  }
  let protocol;
  if (u.protocol === 'http:') protocol = 'http';
  else if (u.protocol === 'socks5:' || u.protocol === 'socks5h:' || u.protocol === 'socks:') protocol = 'socks5';
  else {
    throw new ProxyError(
      'Поддерживаются прокси http:// (например http://127.0.0.1:10809) и socks5:// (например socks5://127.0.0.1:10808), а не ' + u.protocol,
      { retryable: false },
    );
  }
  const host = String(u.hostname || '').replace(/^\[|\]$/g, '');
  if (!host) throw new ProxyError('В адресе прокси нет хоста. Пример: http://127.0.0.1:10809', { retryable: false });
  const port = Number(u.port) || (protocol === 'socks5' ? 1080 : 8080);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new ProxyError('В адресе прокси неверный порт. Пример: http://127.0.0.1:10809', { retryable: false });
  }
  const auth = u.username
    ? { user: decodeURIComponent(u.username), pass: decodeURIComponent(u.password || '') }
    : null;
  return { protocol, host, port, auth };
}

export function describeProxy(proxy) {
  if (!proxy) return 'напрямую';
  return proxy.protocol + '://' + (proxy.auth ? proxy.auth.user + '@' : '') + proxy.host + ':' + proxy.port;
}

// ── чтение точного количества байт из сокета ──────────────────────────────────
// Рукопожатия HTTP CONNECT и SOCKS5 требуют ровно N байт и разбор заголовков,
// а сокет отдаёт данные произвольными кусками.
function makeReader(sock, host) {
  let buf = Buffer.alloc(0);
  let dead = null;
  const exact = []; // ждут ровно n байт
  const grow = []; // ждут «появились ещё данные»

  const wake = () => {
    while (exact.length) {
      const w = exact[0];
      if (buf.length < w.n) break;
      const out = buf.subarray(0, w.n);
      buf = buf.subarray(w.n);
      exact.shift();
      w.resolve(out);
    }
    if (grow.length) grow.splice(0).forEach(fn => fn());
  };
  const kill = err => {
    if (dead) return;
    dead = err;
    exact.splice(0).forEach(w => w.reject(dead));
    grow.splice(0).forEach(fn => fn());
  };
  const onError = e => kill(new ProxyError('Прокси ' + describeHost(host) + ' оборвал соединение: ' + (e.code || e.message), { retryable: true }));
  const onClose = () => kill(new ProxyError('Прокси ' + describeHost(host) + ' закрыл соединение до конца рукопожатия', { retryable: true }));

  const onData = d => {
    buf = Buffer.concat([buf, d]);
    wake();
  };
  sock.on('data', onData);
  sock.on('error', onError);
  sock.on('close', onClose);

  return {
    read(n) {
      if (dead) return Promise.reject(dead);
      if (buf.length >= n) {
        const out = buf.subarray(0, n);
        buf = buf.subarray(n);
        return Promise.resolve(out);
      }
      return new Promise((resolve, reject) => exact.push({ n, resolve, reject }));
    },
    async readUntil(marker) {
      const needle = Buffer.from(marker, 'latin1');
      for (;;) {
        if (dead) throw dead;
        const at = buf.indexOf(needle);
        if (at >= 0) {
          const out = buf.subarray(0, at + needle.length);
          buf = buf.subarray(at + needle.length);
          return out;
        }
        if (buf.length > MAX_HEAD) throw new ProxyError('Прокси прислал слишком длинный ответ');
        await new Promise(resolve => grow.push(resolve));
      }
    },
    stop() {
      sock.removeListener('data', onData);
      sock.removeListener('error', onError);
      sock.removeListener('close', onClose);
      const rest = buf;
      buf = Buffer.alloc(0);
      return rest;
    },
  };
}

function describeHost(host) {
  return host ? 'до ' + host : '';
}

// ── HTTP CONNECT ──────────────────────────────────────────────────────────────
async function httpConnect(sock, proxy, host, port) {
  const r = makeReader(sock, host);
  const auth = proxy.auth
    ? 'Proxy-Authorization: Basic ' + Buffer.from(proxy.auth.user + ':' + proxy.auth.pass, 'utf8').toString('base64') + '\r\n'
    : '';
  sock.write('CONNECT ' + host + ':' + port + ' HTTP/1.1\r\nHost: ' + host + ':' + port + '\r\n' + auth + '\r\n');
  const head = await r.readUntil('\r\n\r\n');
  const rest = r.stop();
  const m = head.toString('latin1').match(/^HTTP\/1\.[01] (\d{3})/);
  const status = m ? Number(m[1]) : 0;
  if (status !== 200) {
    const hint = status === 407 ? ' — прокси требует логин и пароль'
      : status === 403 ? ' — прокси запрещает этот адрес'
        : '';
    throw new ProxyError('Прокси отказал в туннеле к ' + host + ' (HTTP ' + (status || '?') + ')' + hint, { retryable: false });
  }
  return rest;
}

// ── SOCKS5 ────────────────────────────────────────────────────────────────────
const SOCKS_ERRORS = {
  1: 'общая ошибка сервера',
  2: 'соединение запрещено правилами',
  3: 'сеть недоступна',
  4: 'адрес недоступен',
  5: 'сервер отказал в соединении',
  6: 'истекло время ожидания',
  7: 'команда не поддерживается',
  8: 'тип адреса не поддерживается',
};

async function socks5Connect(sock, proxy, host, port) {
  const r = makeReader(sock, host);
  const methods = proxy.auth ? [0x00, 0x02] : [0x00];
  sock.write(Buffer.from([0x05, methods.length, ...methods]));
  const [ver, method] = await r.read(2);
  if (ver !== 0x05) throw new ProxyError('Прокси не похож на SOCKS5 (версия ' + ver + ')', { retryable: false });
  if (method === 0xff) {
    throw new ProxyError(
      'SOCKS5-прокси не принял ни один способ входа' + (proxy.auth ? '' : ' — возможно, нужен логин и пароль'),
      { retryable: false },
    );
  }
  if (method === 0x02) {
    if (!proxy.auth) {
      throw new ProxyError('SOCKS5-прокси требует логин и пароль — добавьте их в адрес: socks5://user:pass@host:port', { retryable: false });
    }
    const u = Buffer.from(proxy.auth.user, 'utf8');
    const p = Buffer.from(proxy.auth.pass, 'utf8');
    sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
    const [, status] = await r.read(2);
    if (status !== 0x00) throw new ProxyError('SOCKS5-прокси не пустил с этим логином и паролем', { retryable: false });
  } else if (method !== 0x00) {
    throw new ProxyError('SOCKS5-прокси предложил неподдерживаемый способ входа (' + method + ')', { retryable: false });
  }
  // Доменное имя передаём как есть (ATYP=3): имя разрешает сам прокси,
  // так что блокировка DNS на этом компьютере уже не мешает.
  const name = Buffer.from(host, 'utf8');
  if (name.length > 255) throw new ProxyError('Слишком длинное имя хоста для SOCKS5');
  const portBuf = Buffer.from([(port >> 8) & 0xff, port & 0xff]);
  sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, name.length]), name, portBuf]));
  const [, rep, , atyp] = await r.read(4);
  if (rep !== 0x00) {
    throw new ProxyError(
      'SOCKS5-прокси не смог соединиться с ' + host + ': ' + (SOCKS_ERRORS[rep] || 'код ' + rep),
      { retryable: rep === 3 || rep === 4 || rep === 6 },
    );
  }
  if (atyp === 0x01) await r.read(4);
  else if (atyp === 0x04) await r.read(16);
  else if (atyp === 0x03) {
    const [len] = await r.read(1);
    await r.read(len);
  } else throw new ProxyError('SOCKS5-прокси ответил неожиданным типом адреса (' + atyp + ')');
  await r.read(2); // порт
  return r.stop();
}

// Поднимает TCP-туннель через прокси до host:port.
export async function openTunnel(proxy, host, port, { timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  const where = describeProxy(proxy);
  const sock = net.connect({ host: proxy.host, port: proxy.port });
  sock.setTimeout(timeoutMs, () => {
    sock.destroy(new ProxyError('Прокси ' + where + ' не ответил за ' + Math.round(timeoutMs / 1000) + ' с', { code: 'PROXY_TIMEOUT', retryable: true }));
  });
  await new Promise((resolve, reject) => {
    const onConnect = () => { sock.removeListener('error', onError); resolve(); };
    const onError = e => {
      sock.removeListener('connect', onConnect);
      sock.destroy();
      reject(new ProxyError(
        'Не удалось подключиться к прокси ' + where + ': ' + (e.code || e.message)
        + '. Запущен ли VPN/прокси на этом компьютере?',
        { retryable: true },
      ));
    };
    sock.once('connect', onConnect);
    sock.once('error', onError);
  });
  const handshake = proxy.protocol === 'socks5' ? socks5Connect : httpConnect;
  let rest;
  try {
    rest = await handshake(sock, proxy, host, port);
  } catch (e) {
    sock.destroy();
    throw e instanceof ProxyError ? e : new ProxyError('Ошибка прокси ' + where + ': ' + (e.code || e.message), { retryable: true });
  }
  sock.setTimeout(0);
  sock.removeAllListeners('timeout');
  if (rest && rest.length) sock.unshift(rest);
  // Пока сокет передаётся наружу (в tls.connect или http-клиент), ошибка на нём
  // не должна стать «unhandled»: это уронило бы весь сервер. Настоящую обработку
  // ошибок дальше ведут tls/http — здесь только страховка на стыке.
  sock.on('error', () => {});
  return sock;
}

// Натягивает TLS поверх готового туннеля. Проверка сертификата включена.
export function tlsOverTunnel(socket, host, { ca = null, timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const opts = { socket, rejectUnauthorized: true };
    // SNI по RFC 6066 передаётся только для имён, не для IP-адресов.
    if (!net.isIP(host)) opts.servername = host;
    if (ca) opts.ca = ca;
    const s = tls.connect(opts);
    let done = false;
    const fail = e => {
      if (done) return;
      done = true;
      s.destroy();
      const code = (e && e.code) || '';
      const certProblem = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|HOSTNAME_MISMATCH|EPROTO|ALTNAME/.test(String(code));
      reject(new ProxyError(
        'TLS-соединение с ' + host + ' через прокси не установилось: ' + (code || (e && e.message) || 'неизвестная ошибка'),
        { code, retryable: !certProblem },
      ));
    };
    s.once('error', fail);
    s.setTimeout(timeoutMs, () => fail(new ProxyError('TLS с ' + host + ' не установился за ' + Math.round(timeoutMs / 1000) + ' с', { code: 'TLS_TIMEOUT', retryable: true })));
    s.once('secureConnect', () => {
      if (done) return;
      done = true;
      s.setTimeout(0);
      s.removeListener('error', fail);
      s.on('error', () => {}); // после передачи в http-клиент ошибки обрабатывает он
      resolve(s);
    });
  });
}
