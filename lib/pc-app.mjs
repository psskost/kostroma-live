// Мини-приложение Telegram «Компьютер»: кнопка внизу слева (menu button)
// вместо списка команд. Открывается в Telegram WebView, показывает живой
// статус домашнего ПК и одну кнопку — «Включить» или «Выключить».
//
// Действия (wake/off) защищены подписью Telegram WebApp initData: её ставит
// сам Telegram ключом HMAC-SHA256 на токен бота. Без валидной подписи и
// разрешённого user id сервер ничего не включает и не выключает, даже если
// кто-то откроет /pc в обычном браузере.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const PC_APP_PATH = '/pc';
export const PC_APP_MENU_TEXT = '💻 Компьютер';
// Сколько живёт подпись initData. Telegram обновляет её при каждом открытии
// Web App; сутки — с запасом, чтобы долго открытое окно не «протухло».
export const DEFAULT_MAX_AGE_SEC = 24 * 60 * 60;

function hmac(key, data) {
  return createHmac('sha256', key).update(data).digest();
}

// Строка initData — это query-string: v1=a&v2=b&hash=... (значения
// percent-encoded). URLSearchParams декодирует их так же, как Telegram.
export function parseInitData(initData) {
  if (typeof initData !== 'string') return null;
  const raw = initData.trim();
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  const entries = [];
  for (const [key, value] of params.entries()) {
    if (!key) continue;
    entries.push([key, value]);
  }
  if (!entries.length) return null;
  return entries;
}

// data_check_string: все поля кроме hash, отсортированные по имени, через \n.
export function buildDataCheckString(entries) {
  return entries
    .filter(([key]) => key !== 'hash')
    .slice()
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}

// Ключ подписи Telegram Web App: HMAC_SHA256("WebAppData", bot_token).
export function webAppSigningKey(botToken) {
  return hmac('WebAppData', String(botToken || ''));
}

// Пригодится тестам и ручным проверкам: собрать строку initData с подписью.
export function signInitData(fields, botToken) {
  const entries = Object.entries(fields || {}).map(([k, v]) => [k, String(v)]);
  const dcs = buildDataCheckString(entries);
  const hash = createHmac('sha256', webAppSigningKey(botToken)).update(dcs).digest('hex');
  const params = new URLSearchParams();
  for (const [k, v] of entries) params.set(k, v);
  params.set('hash', hash);
  return params.toString();
}

// Проверка initData. Возвращает { ok:true, user, authDate, queryId } либо
// { ok:false, reason } — без исключений, чтобы вызывающий код сам выбирал
// HTTP-статус и текст ответа.
export function verifyInitData(initData, botToken, {
  now = Date.now(),
  maxAgeSec = DEFAULT_MAX_AGE_SEC,
  allowedUserIds = [],
} = {}) {
  const entries = parseInitData(initData);
  if (!entries) return { ok: false, reason: 'missing' };
  const map = new Map(entries);
  const hash = String(map.get('hash') || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) return { ok: false, reason: 'bad_signature' };
  if (!botToken || typeof botToken !== 'string') return { ok: false, reason: 'not_configured' };

  const expected = createHmac('sha256', webAppSigningKey(botToken))
    .update(buildDataCheckString(entries))
    .digest('hex');
  const given = Buffer.from(hash, 'hex');
  const want = Buffer.from(expected, 'hex');
  if (given.length !== want.length || !timingSafeEqual(given, want)) {
    return { ok: false, reason: 'bad_signature' };
  }

  const authDate = Number(map.get('auth_date'));
  const nowSec = Math.floor(now / 1000);
  if (!Number.isFinite(authDate) || authDate <= 0) return { ok: false, reason: 'bad_auth_date' };
  if (maxAgeSec > 0 && nowSec - authDate > maxAgeSec) return { ok: false, reason: 'expired' };
  // Небольшой запас на расхождение часов клиента и сервера.
  if (authDate > nowSec + 300) return { ok: false, reason: 'bad_auth_date' };

  let user = null;
  try { user = JSON.parse(String(map.get('user') || '')); } catch { user = null; }
  const userId = Number(user && user.id);
  if (!Number.isSafeInteger(userId) || userId <= 0) return { ok: false, reason: 'no_user' };

  const allowed = (Array.isArray(allowedUserIds) ? allowedUserIds : [])
    .map(Number)
    .filter(n => Number.isSafeInteger(n) && n > 0);
  if (allowed.length && !allowed.includes(userId)) return { ok: false, reason: 'forbidden' };

  return {
    ok: true,
    user: { id: userId, first_name: String(user.first_name || ''), username: String(user.username || '') },
    authDate,
    queryId: String(map.get('query_id') || ''),
  };
}

// Человекочитаемая причина отказа — для журнала сервера (не для клиента).
export function describeInitFailure(reason) {
  switch (reason) {
    case 'missing': return 'нет данных Telegram Web App';
    case 'bad_signature': return 'подпись не совпала';
    case 'bad_auth_date': return 'некорректная дата подписи';
    case 'expired': return 'подпись устарела';
    case 'no_user': return 'в данных нет пользователя';
    case 'forbidden': return 'пользователь не в списке владельцев';
    case 'not_configured': return 'токен бота не настроен';
    default: return 'причина неизвестна';
  }
}
