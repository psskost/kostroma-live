// Пиктограмма «Компьютер» на странице закупок.
//
// Страница живёт в облаке и работает всегда, а домашний ПК может быть выключен.
// Поэтому она показывает то же состояние, что и закреп в Telegram: «включён» —
// значит шлюз DSH на домашнем ПК недавно выходил на связь через релей (Presence);
// «выключен» — активности нет дольше OFFLINE_AFTER_MS. Нажатие на красную
// пиктограмму просит роутер Keenetic отправить Wake-on-LAN — тот же wakeService,
// что обрабатывает /wake в Telegram. Цвета и тексты рисует index.html.
//
// Здесь только логика: представление состояния для API и безопасное управление
// пробуждением. Пароль роутера, логин, его адрес и MAC-адрес наружу не отдаются.
import { WAKE_TIMEOUT_MS, WAKE_RETRY_AFTER_MS } from './presence.mjs';

// Минимальная пауза перед повтором после неудачной попытки (защита от частых
// запросов). После успешной отправки Presence помнит lastWakeAt: пока идёт
// загрузка, повторный пакет не отправляем, пока не истечёт WAKE_RETRY_AFTER_MS.
export const WAKE_COOLDOWN_MS = 15_000;

// Понятные сообщения для страницы. Технические коды остаются в журнале.
export const PC_WAKE_ERRORS = Object.freeze({
  not_configured: 'Пробуждение компьютера пока не настроено на сервере.',
  auth_failed: 'Роутер не принял служебный доступ. Проверьте настройки пробуждения.',
  unavailable: 'Не удалось связаться с роутером. Проверьте домашний интернет и попробуйте ещё раз.',
  not_confirmed: 'Роутер ответил, но не подтвердил отправку сигнала. Попробуйте ещё раз.',
  bad_response: 'Роутер вернул неожиданный ответ. Попробуйте ещё раз чуть позже.',
  too_often: 'Сигнал уже отправлялся только что — подождите несколько секунд.',
});

export function wakeErrorMessage(code) {
  return Object.prototype.hasOwnProperty.call(PC_WAKE_ERRORS, code) ? PC_WAKE_ERRORS[code] : PC_WAKE_ERRORS.bad_response;
}

const iso = ts => (Number.isFinite(Number(ts)) && Number(ts) > 0 ? new Date(Number(ts)).toISOString() : null);

// Состояние для страницы: status, online и время последней активности. Ничего
// лишнего — ни логинов, ни адреса роутера, ни MAC, ни личных id владельцев.
//
//   online         — ПК включён, шлюз DSH на связи (пиктограмма зелёная);
//   waking         — роутер отправил сигнал, ждём загрузки (жёлтая, пульсирует);
//   offline        — активности нет, ПК выключен или спит (красная, нажимается);
//   shutting_down  — ПК ещё на связи, но уже выключается (красная);
//   unknown        — первые секунды после старта облака, состояние проверяется.
export function pcStatus(presence, { now = Date.now() } = {}) {
  const state = (presence && presence.state) || {};
  const online = !!(presence && typeof presence.isOnline === 'function' && presence.isOnline(now));
  const raw = ['online', 'offline', 'waking', 'shutting_down'].includes(state.status) ? state.status : 'unknown';
  let status = raw;
  if (online) status = raw === 'shutting_down' ? 'shutting_down' : 'online';
  else if (raw === 'online' || raw === 'shutting_down') status = 'offline';
  else if (raw === 'waking') {
    // Presence.tick сам переведёт в offline по таймауту; на случай задержки
    // не показываем «пробуждается» дольше WAKE_TIMEOUT_MS.
    const lastWakeAt = Number(state.lastWakeAt) || 0;
    if (!lastWakeAt || now - lastWakeAt > WAKE_TIMEOUT_MS) status = 'offline';
  }
  return {
    status,
    online,
    lastSeenAt: iso(state.lastSeenAt),
    lastWakeAt: iso(state.lastWakeAt),
    updatedAt: new Date(now).toISOString(),
  };
}

export function createPcControl({
  presence,
  wakeService = null,
  log = () => {},
  now = () => Date.now(),
  wakeCooldownMs = WAKE_COOLDOWN_MS,
} = {}) {
  let inFlight = null;
  let lastAttemptAt = 0;

  function wakeConfigured() {
    try { return !!(wakeService && typeof wakeService.status === 'function' && wakeService.status().configured); } catch { return false; }
  }

  // Для /api/pc/status, /api/data и журнала.
  function status(at = now()) {
    return { ...pcStatus(presence, { now: at }), configured: wakeConfigured() };
  }

  async function performWake(at) {
    if (!wakeConfigured()) return { ok: false, code: 'not_configured' };
    lastAttemptAt = at;
    let result = null;
    try { result = await wakeService.wake(); }
    catch (e) {
      log('Пробуждение ПК с сайта: неожиданная ошибка — ' + String((e && e.message) || e).slice(0, 160));
      result = { ok: false, code: 'unavailable' };
    }
    if (result && result.ok) {
      // Тот же учёт, что у /wake: статус «пробуждается» в закрепе Telegram и
      // для этой пиктограммы. Ошибка индикатора не отменяет отправленный пакет.
      try { presence.noteWake(); } catch { /* индикатор не критичен */ }
      return { ok: true };
    }
    const raw = (result && result.code) || 'unavailable';
    return { ok: false, code: Object.prototype.hasOwnProperty.call(PC_WAKE_ERRORS, raw) ? raw : 'unavailable' };
  }

  // Нажатие на пиктограмму. Пока ПК на связи, роутер не дёргаем. Если сигнал
  // уже отправлен и идёт загрузка — не шлём повторно первые WAKE_RETRY_AFTER_MS;
  // после этого кнопка «Разбудить ещё раз» может отправить новый пакет.
  // Параллельные нажатия получают один и тот же запрос к роутеру.
  async function wake() {
    const t = now();
    if (!wakeConfigured()) return { ok: false, code: 'not_configured' };
    if (presence.isOnline(t)) return { ok: true, alreadyOnline: true };
    const state = presence.state || {};
    const lastWakeAt = Number(state.lastWakeAt) || 0;
    if (state.status === 'waking' && lastWakeAt > 0 && t - lastWakeAt < WAKE_RETRY_AFTER_MS && t >= lastWakeAt) {
      return { ok: true, alreadyWaking: true };
    }
    if (inFlight) return inFlight;
    if (lastAttemptAt > 0 && t - lastAttemptAt < wakeCooldownMs && t >= lastAttemptAt) {
      return { ok: false, code: 'too_often' };
    }
    inFlight = performWake(t);
    try { return await inFlight; } finally { inFlight = null; }
  }

  return { status, wake };
}
