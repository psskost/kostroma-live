// Онлайн-статус домашнего DSH и очередь команд питания для локального агента.
//
// Зачем: облачный бот живёт на Bothost и работает всегда, а домашний ПК с DSH
// может быть выключен. Локальный шлюз DSH постоянно ходит через релей этого же
// сервера (getUpdates, sendMessage и т.д.), поэтому по его активности облако
// точно знает, что ПК загрузился и DSH на связи.
//
// Что делает Presence:
//   • закрепляет в личном чате владельца сообщение-статус «сверху» и меняет его:
//     🟢 DSH на связи → 🔴 DSH офлайн (после выключения или потери связи);
//   • когда DSH появился снова (после /wake или обычного включения), присылает
//     владельцу сообщение «✅ DSH на связи — компьютер загружен»;
//   • хранит одноразовую команду выключения: /shutdown кладёт её сюда, локальный
//     агент на ПК забирает её через релей и выполняет shutdown.
//
// Состояние (id закреплённого сообщения, последняя активность) хранится в
// data/presence.json, чтобы переживать перезапуск контейнера.
import { randomUUID } from 'node:crypto';

export const PRESENCE_FILE = 'presence.json';
// Гейтвей держит long polling до ~30 секунд; если активности нет дольше этого
// времени, считаем, что ПК выключен или DSH не запущен.
export const OFFLINE_AFTER_MS = 90_000;
// Сколько ждём загрузки после /wake, прежде чем показать «офлайн».
export const WAKE_TIMEOUT_MS = 180_000;
// Команда выключения живёт в очереди ограниченное время: если локальный агент
// её не забрал (ПК не в сети), она сгорает и не выключит ПК при следующем старте.
export const POWER_TTL_MS = 30_000;
export const TICK_MS = 5_000;
// Даём шлюзу DSH время отметиться после старта контейнера, прежде чем рисовать
// «офлайн» на пустом состоянии.
export const START_DELAY_MS = 15_000;

const iso = ts => new Date(ts).toISOString();

// Время по Москве в виде ЧЧ:ММ — одинаково на любом хосте, включая UTC-контейнер.
export function moscowHm(ts) {
  try {
    return new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' }).format(new Date(ts));
  } catch {
    return '';
  }
}

// Текст закреплённого сообщения-статуса. Это HTML для Telegram (parse_mode HTML).
export function buildPresenceText(status, now = Date.now()) {
  const hm = moscowHm(now);
  const stamp = hm ? '\n\n<i>Обновлено в ' + hm + ' МСК</i>' : '';
  if (status === 'online') return '🟢 <b>DSH на связи</b>\nКомпьютер загружен — можно писать и давать команды.' + stamp;
  if (status === 'waking') return '🟡 <b>Пробуждаю компьютер…</b>\nРоутер уже отправил сигнал. Жду загрузки DSH — обычно это 20–60 секунд.' + stamp;
  if (status === 'shutting_down') return '🔴 <b>Выключаю компьютер…</b>\nDSH завершает работу. Включить обратно — команда /wake.' + stamp;
  if (status === 'offline') return '🔴 <b>DSH офлайн</b>\nКомпьютер выключен или нет связи с ним. Чтобы включить — отправьте /wake.' + stamp;
  return '⚪ <b>DSH: состояние неизвестно</b>' + stamp;
}

// Push-уведомление, которое приходит после загрузки ПК.
export function buildOnlineNotice() {
  return {
    text: '<b>✅ DSH на связи</b>\n<i>Компьютер загрузился, ассистент готов отвечать.</i>',
  };
}

function normalize(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const owners = {};
  if (s.owners && typeof s.owners === 'object') {
    for (const [k, v] of Object.entries(s.owners)) {
      if (!/^\d+$/.test(k) || !v || typeof v !== 'object') continue;
      const mid = Number(v.pinnedMessageId);
      owners[k] = {
        pinnedMessageId: Number.isSafeInteger(mid) && mid > 0 ? mid : null,
        pinned: v.pinned === true,
      };
    }
  }
  const known = new Set(['unknown', 'online', 'offline', 'waking', 'shutting_down']);
  const num = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
  const power = s.power && typeof s.power === 'object' && s.power.action === 'shutdown' && Number(s.power.at) > 0
    ? { id: String(s.power.id || ''), action: 'shutdown', at: Number(s.power.at) }
    : null;
  return {
    owners,
    status: known.has(s.status) ? s.status : 'unknown',
    lastSeenAt: num(s.lastSeenAt),
    lastWakeAt: num(s.lastWakeAt),
    lastShutdownAt: num(s.lastShutdownAt),
    lastPublishedStatus: known.has(s.lastPublishedStatus) ? s.lastPublishedStatus : 'unknown',
    lastPublishAttemptAt: num(s.lastPublishAttemptAt),
    power,
  };
}

export class Presence {
  constructor({
    getClient = () => null,
    getOwnerIds = () => [],
    load = () => null,
    save = () => {},
    log = () => {},
    now = () => Date.now(),
    offlineAfterMs = OFFLINE_AFTER_MS,
    wakeTimeoutMs = WAKE_TIMEOUT_MS,
    powerTtlMs = POWER_TTL_MS,
    tickMs = TICK_MS,
    startDelayMs = START_DELAY_MS,
  } = {}) {
    this._getClient = getClient;
    this._getOwnerIds = getOwnerIds;
    this._load = load;
    this._save = save;
    this._log = log;
    this._now = now;
    this._offlineAfterMs = offlineAfterMs;
    this._wakeTimeoutMs = wakeTimeoutMs;
    this._powerTtlMs = powerTtlMs;
    this._tickMs = tickMs;
    this._startDelayMs = startDelayMs;
    this._startedAt = this._now();
    this.state = normalize(load());
    this._timer = null;
    this._first = null;
    this._busy = false;
    this._lastSeenSavedAt = this.state.lastSeenAt;
    this._errorsAt = new Map();
  }

  _saveState() {
    try { this._save(this.state); } catch { /* сохранение не должно ломать статус */ }
  }

  // Список личных чатов владельцев: для Telegram user id положительного
  // пользователя совпадает с id его личного чата с ботом.
  owners() {
    let ids = [];
    try { ids = this._getOwnerIds(); } catch { ids = []; }
    if (!Array.isArray(ids)) return [];
    const out = [];
    for (const raw of ids) {
      const id = Number(raw);
      if (Number.isSafeInteger(id) && id > 0 && !out.includes(id)) out.push(id);
    }
    return out;
  }

  start() {
    if (this._timer) return this;
    this._first = setTimeout(() => {
      this._first = null;
      this.tick().catch(() => {});
      this._timer = setInterval(() => { this.tick().catch(() => {}); }, this._tickMs);
      this._timer.unref?.();
    }, Math.max(0, this._startDelayMs));
    this._first.unref?.();
    return this;
  }

  stop() {
    if (this._first) { clearTimeout(this._first); this._first = null; }
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    return this;
  }

  isOnline(now = this._now()) {
    return this.state.lastSeenAt > 0 && now - this.state.lastSeenAt < this._offlineAfterMs;
  }

  // Любой запрос локального шлюза через релей — признак жизни DSH.
  noteActivity() {
    const t = this._now();
    this.state.lastSeenAt = t;
    if (t - this._lastSeenSavedAt >= 20_000) {
      this._lastSeenSavedAt = t;
      this._saveState();
    }
  }

  // Облако успешно отправило магический пакет. Если ПК ещё спит, показываем
  // «пробуждаю…»; если он уже онлайн — статус не трогаем.
  noteWake() {
    if (this.isOnline()) return;
    const t = this._now();
    this.state.status = 'waking';
    this.state.lastWakeAt = t;
    this._saveState();
    this.tick().catch(() => {});
  }

  // /shutdown: одноразовая команда локальному агенту на ПК.
  requestShutdown() {
    const t = this._now();
    if (!this.isOnline(t)) return { ok: false, code: 'offline' };
    if (!this.state.power || t - this.state.power.at > this._powerTtlMs) {
      this.state.power = { id: randomUUID(), action: 'shutdown', at: t };
    }
    this.state.status = 'shutting_down';
    this.state.lastShutdownAt = t;
    this.state.lastWakeAt = 0;
    this._saveState();
    this.tick().catch(() => {});
    return { ok: true };
  }

  // Забрать команду (вызывает релей по запросу локального агента). Команда
  // одноразовая: после выдачи удаляется, повторно её не выполнить.
  takePower() {
    const t = this._now();
    const p = this.state.power;
    if (!p) return null;
    this.state.power = null;
    this._saveState();
    if (t - p.at > this._powerTtlMs) return null;
    return { id: p.id, action: p.action, at: p.at };
  }

  _noteError(key, e) {
    const t = Date.now();
    const last = this._errorsAt.get(key) || 0;
    if (t - last < 60_000) return;
    this._errorsAt.set(key, t);
    const why = String((e && (e.code || e.message)) || e).slice(0, 160);
    this._log('Онлайн-статус: Telegram не принял запрос (' + key.split(':')[0] + ') — ' + why);
  }

  async _upsertPinned(client, chatId, rec, text) {
    const key = String(chatId);
    if (rec.pinnedMessageId) {
      try {
        await client.call('editMessageText', {
          chat_id: chatId, message_id: rec.pinnedMessageId, text, parse_mode: 'HTML', disable_web_page_preview: true,
        });
      } catch (e) {
        const d = String((e && (e.code || e.message)) || e);
        if (/message is not modified/i.test(d)) { /* текст тот же — это успех */ }
        else if (/message to edit not found|message can't be edited|MESSAGE_ID_INVALID|message identifier/i.test(d)) {
          rec.pinnedMessageId = null; rec.pinned = false; this._saveState();
        } else throw e;
      }
    }
    if (!rec.pinnedMessageId) {
      const sent = await client.call('sendMessage', {
        chat_id: chatId, text, parse_mode: 'HTML', disable_notification: true, disable_web_page_preview: true,
      });
      const mid = Number(sent && sent.message_id);
      if (!Number.isSafeInteger(mid) || mid <= 0) throw new Error('sendMessage не вернул message_id');
      rec.pinnedMessageId = mid; rec.pinned = false; this._saveState();
    }
    if (!rec.pinned) {
      await client.call('pinChatMessage', { chat_id: chatId, message_id: rec.pinnedMessageId, disable_notification: true });
      rec.pinned = true; this._saveState();
    }
    void key;
  }

  // Обновить закреплённый статус во всех личных чатах владельцев и, если DSH
  // только что появился, прислать уведомление о загрузке.
  async _publish(status, prev) {
    const client = this._getClient();
    const owners = this.owners();
    if (!client || typeof client.call !== 'function' || !owners.length) return false;
    const text = buildPresenceText(status, this._now());
    let allOk = true;
    for (const chatId of owners) {
      const key = String(chatId);
      const rec = this.state.owners[key] || (this.state.owners[key] = { pinnedMessageId: null, pinned: false });
      try { await this._upsertPinned(client, chatId, rec, text); }
      catch (e) { allOk = false; this._noteError('pin:' + key, e); }
    }
    if (status === 'online' && prev !== 'online') {
      for (const chatId of owners) {
        try {
          await client.call('sendMessage', { chat_id: chatId, text: buildOnlineNotice().text, parse_mode: 'HTML', disable_web_page_preview: true });
        } catch (e) { allOk = false; this._noteError('notice:' + chatId, e); }
      }
    }
    return allOk;
  }

  async tick() {
    if (this._busy) return;
    this._busy = true;
    try {
      const now = this._now();
      const prev = this.state.status;
      const online = this.isOnline(now);
      let next = prev;
      if (prev === 'shutting_down') {
        // ПК ещё на связи — ждём, пока агент заберёт команду и Windows выключится.
        // Если команда истекла, а активность идёт, значит выключение не состоялось.
        if (online) next = (!this.state.power && now - this.state.lastShutdownAt > this._powerTtlMs) ? 'online' : 'shutting_down';
        else next = 'offline';
      } else if (prev === 'waking') {
        if (online) next = 'online';
        else if (now - this.state.lastWakeAt > this._wakeTimeoutMs) next = 'offline';
        else next = 'waking';
      } else if (online) next = 'online';
      else if (prev === 'online') next = 'offline';
      else if (prev === 'unknown' && now - this._startedAt >= this._startDelayMs) next = 'offline';
      this.state.lastPublishAttemptAt = now;
      if (next !== prev) {
        this.state.status = next;
        this._saveState();
        const ok = await this._publish(next, prev);
        if (ok) { this.state.lastPublishedStatus = next; this._saveState(); }
        return;
      }
      if (next === 'unknown') return;
      const recs = this.owners().map(id => this.state.owners[String(id)]);
      const need = this.state.lastPublishedStatus !== next || this.state.lastPublishedStatus === 'unknown'
        || recs.some(r => !r || !r.pinnedMessageId || !r.pinned);
      if (need) {
        const ok = await this._publish(next, next);
        if (ok) { this.state.lastPublishedStatus = next; this._saveState(); }
      }
    } catch (e) {
      this._log('Онлайн-статус: ошибка — ' + String((e && e.message) || e).slice(0, 160));
    } finally {
      this._busy = false;
    }
  }

  // Для /health и журнала: без личных id и без секретов.
  status() {
    const now = this._now();
    const owners = this.owners();
    return {
      status: this.state.status,
      online: this.isOnline(now),
      lastSeenAt: this.state.lastSeenAt ? iso(this.state.lastSeenAt) : null,
      owners: owners.length,
      pinned: owners.filter(id => { const r = this.state.owners[String(id)]; return !!(r && r.pinnedMessageId && r.pinned); }).length,
      commandPending: !!this.state.power,
    };
  }
}
