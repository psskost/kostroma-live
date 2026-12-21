// Проверки команд бота в Telegram: разбор сообщений, тексты ответов и опрос
// getUpdates. Сеть не используется — клиент подменяется заглушкой.
import assert from 'node:assert/strict';
import { parseCommand, BotCommands, COMMANDS_FILE, ALLOWED_UPDATES, BOT_MENU, cleanKeyword, parsePcCallbackData } from '../lib/commands.mjs';
import {
  buildDeadlineMessages,
  buildHelpMessage,
  buildListMessages,
  buildNoDataMessage,
  buildRegionMenuMessage,
  buildStatusMessage,
  buildUnknownCommandMessage,
  formatMskDateTime,
  formatUptime,
  pickByDeadline,
  regionFilterFromText,
  validateTelegramHtml,
} from '../lib/notify.mjs';
import { mergeCandidates } from '../lib/alerts.mjs';
import { WAKE_RETRY_AFTER_MS } from '../lib/presence.mjs';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') await r;
    passed++;
    console.log('  ok   ' + name);
  } catch (e) {
    failed++;
    console.log('  FAIL ' + name + '\n       ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e));
  }
}

const TOKEN = '123456789:' + 'AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'.slice(0, 35);
// Утро 13.12.2026 — от этой даты считаются сроки подачи.
const NOW = new Date(2026, 11, 13, 10, 0, 0).getTime();
const BOT = { id: 123456789, name: 'Закупки Костромы', username: 'kostroma_bot' };

const SNAP = {
  keyword: 'ремонт автомобильных дорог',
  matched: 4,
  scanned: 120,
  durationMs: 41_000,
  updatedAtLocal: '13.12.2026 09:59',
  items: [
    { num: 'A1', object: 'Ремонт дороги', deadline: '13.12.2026', link: 'https://x/1', price: 1000, region: 'kostroma', regionTitle: 'Костромская область' },
    { num: 'A2', object: 'Ремонт моста', deadline: '14.12.2026', link: 'https://x/2', price: 2_000_000, region: 'yaroslavl', regionTitle: 'Ярославская область' },
    { num: 'A3', object: 'Ремонт тротуара', deadline: '19.12.2026', link: 'https://x/3', price: 3000, region: 'ivanovo', regionTitle: 'Ивановская область' },
    { num: 'A4', object: 'Ремонт развязки', deadline: '25.12.2026', link: 'https://x/4', price: 4000, region: 'kostroma', regionTitle: 'Костромская область' },
  ],
};

const TOPICS_SEARCH = {
  mode: 'topics', label: 'Дороги, Благоустройство, Зимнее содержание', customQuery: '',
  detectedTopic: null, topics: ['roads', 'improvement', 'winter'],
  queries: [{ topic: 'roads', query: 'ремонт автомобильных дорог' }],
};

// ── заглушка клиента: как Bot API, только без сети ────────────────────────────
function makeClient(store) {
  return {
    async getUpdates(params = {}) {
      store.getUpdates.push({ ...params });
      const offset = Number(params.offset) || 0;
      const limit = Number(params.limit) || 100;
      return store.pending.filter(u => (Number(u.update_id) || 0) >= offset).slice(0, limit);
    },
    async sendMessage(params = {}) {
      store.sent.push({
        chatId: Number(params.chat_id),
        text: String(params.text || ''),
        replyMarkup: params.reply_markup || null,
      });
      return { message_id: store.sent.length, chat: { id: Number(params.chat_id) } };
    },
    async answerCallbackQuery(params = {}) {
      store.answers.push({
        callbackQueryId: String(params.callbackQueryId ?? params.callback_query_id ?? ''),
        text: String(params.text || ''),
      });
      return true;
    },
    async setMyCommands(commands) {
      store.menus.push(JSON.parse(JSON.stringify(commands)));
      return true;
    },
  };
}

function makePoller({
  snapshot = SNAP,
  targetId = 555,
  token = TOKEN,
  pending = [],
  runtime = null,
  refresh = null,
  setKeyword = null,
  setTopics = null,
  setEnabled = null,
  wake = null,
  shutdown = null,
  getPcStatus = null,
  isPrivateWakeOwner = null,
  getOwnerIds = null,
} = {}) {
  const files = {};
  const store = { pending, sent: [], getUpdates: [], menus: [], answers: [] };
  const calls = { refresh: 0, keywords: [], topics: 0, enabled: [], wake: 0, shutdown: 0 };
  const runtimeState = runtime || {
    refreshing: false,
    error: null,
    nextRefreshAt: NOW + 12 * 60_000,
    keyword: (snapshot && snapshot.keyword) || '',
    search: (snapshot && snapshot.search) || null,
  };
  const alerts = {
    config: {
      token,
      target: targetId ? { kind: 'user', id: targetId, title: 'Павел' } : null,
      enabled: true,
    },
    bot: BOT,
    state: { lastKeyword: (snapshot && snapshot.keyword) || '' },
    client: null,
    records: [],
    status() {
      return {
        configured: true,
        enabled: true,
        queued: 0,
        target: { kind: 'user', id: 555, title: 'Павел' },
        lastError: null,
      };
    },
    async sendTo(chatId, msg) {
      store.sent.push({
        chatId: Number(chatId),
        text: String((msg && msg.text) || ''),
        replyMarkup: (msg && msg.replyMarkup) || null,
      });
      return { message_id: store.sent.length };
    },
    // Как настоящий Alerts: в режимах hide и full не отдаём в Telegram скрытые ИИ.
    visibleForTelegram(items, snap) {
      const list = (Array.isArray(items) ? items : []).filter(it => it && it.num);
      const hide = !!(snap && snap.ai && (snap.ai.mode === 'hide' || snap.ai.mode === 'full'));
      if (!hide) return list;
      const hidden = new Set(((snap && snap.hiddenByAi) || []).map(x => String(x && x.num)));
      return list.filter(it => !(it.ai && it.ai.suggested === 'drop') && !hidden.has(String(it.num)));
    },
    async bind({ kind, id, title, username } = {}) {
      this.config.target = {
        kind: kind === 'chat' ? 'chat' : 'user',
        id: Number(id),
        title: String(title || ''),
        username: String(username || ''),
      };
      this.config.enabled = true;
      store.sent.push({ chatId: Number(id), text: 'Привет! Я на связи.' });
      return { ok: true, status: this.status() };
    },
    record(kind, data) {
      this.records.push({ kind, data });
    },
  };
  const client = makeClient(store);
  const bot = new BotCommands({
    alerts,
    getSnapshot: () => snapshot,
    runtime: () => runtimeState,
    refresh: async () => { calls.refresh += 1; return refresh ? refresh() : { ok: true }; },
    setKeyword: async kw => {
      calls.keywords.push(kw);
      runtimeState.search = {
        mode: 'custom', label: kw, customQuery: kw, detectedTopic: null,
        topics: ['custom'], searchKey: 'custom:' + kw, queries: [{ topic: 'custom', query: kw }],
      };
      return setKeyword ? setKeyword(kw) : { ok: true, keyword: kw };
    },
    setTopics: async () => {
      calls.topics += 1;
      runtimeState.search = TOPICS_SEARCH;
      return setTopics ? setTopics() : { ok: true, search: TOPICS_SEARCH };
    },
    setEnabled: async enabled => { calls.enabled.push(enabled); return setEnabled ? setEnabled(enabled) : { ok: true }; },
    wake: wake ? async () => { calls.wake += 1; return wake(); } : null,
    shutdown: shutdown ? async () => { calls.shutdown += 1; return shutdown(); } : null,
    getPcStatus,
    isPrivateWakeOwner,
    getOwnerIds,
    load: name => (name in files ? JSON.parse(JSON.stringify(files[name])) : null),
    save: (name, value) => { files[name] = JSON.parse(JSON.stringify(value)); },
    log: () => {},
    now: () => NOW,
    sleep: async () => {},
    clientFactory: () => client,
  });
  return { bot, store, alerts, files, client, calls, runtimeState };
}

let seq = 0;
function update(chatId, text, updateId = null, extra = {}) {
  seq += 1;
  const id = updateId == null ? 1000 + seq : updateId;
  return {
    update_id: id,
    message: {
      message_id: id,
      date: Math.floor(NOW / 1000),
      chat: { id: chatId, type: chatId > 0 ? 'private' : 'group', first_name: 'Павел', title: 'Павел' },
      text,
      ...extra,
    },
  };
}

function callbackUpdate(chatId, data, { updateId = null, callbackId = 'cb', messageId = 9000 } = {}) {
  seq += 1;
  const id = updateId == null ? 1000 + seq : updateId;
  return {
    update_id: id,
    callback_query: {
      id: callbackId,
      from: { id: chatId, is_bot: false, first_name: 'Павел' },
      message: {
        message_id: messageId,
        date: Math.floor(NOW / 1000),
        chat: { id: chatId, type: chatId > 0 ? 'private' : 'group', first_name: 'Павел', title: 'Павел' },
        text: 'Закупки сейчас · 3 области',
      },
      data,
    },
  };
}

// ── разбор команд ─────────────────────────────────────────────────────────────
await test('/list и /today распознаются', () => {
  assert.equal(parseCommand('/list').name, 'list');
  assert.equal(parseCommand('/today').name, 'today');
  assert.equal(parseCommand('/week').name, 'week');
  assert.equal(parseCommand('/help').name, 'help');
  assert.equal(parseCommand('/start').name, 'help');
});

await test('команду с @ботом понимаем только свою', () => {
  assert.equal(parseCommand('/list@kostroma_bot', { botUsername: 'kostroma_bot' }).name, 'list');
  assert.equal(parseCommand('/LIST@KOSTROMA_BOT', { botUsername: 'kostroma_bot' }).name, 'list');
  assert.equal(parseCommand('/list@other_bot', { botUsername: 'kostroma_bot' }), null);
});

await test('по-русски без слэша тоже работает', () => {
  assert.equal(parseCommand('список').name, 'list');
  assert.equal(parseCommand('Список!').name, 'list');
  assert.equal(parseCommand('сроки').name, 'today');
  assert.equal(parseCommand('НЕДЕЛЯ').name, 'week');
  assert.equal(parseCommand('что умеешь').name, 'help');
});

await test('болтовня не считается командой, а незнакомая команда — считается', () => {
  assert.equal(parseCommand('привет'), null);
  assert.equal(parseCommand('а когда следующий ремонт?'), null);
  assert.equal(parseCommand(''), null);
  assert.equal(parseCommand(null), null);
  assert.equal(parseCommand('/foo').name, 'unknown');
});

await test('/region понимает область и по-русски, и коротко', () => {
  assert.equal(parseCommand('/region').name, 'region');
  assert.equal(parseCommand('/region Кострома').args, 'кострома');
  assert.equal(parseCommand('регион').name, 'region');
  assert.equal(parseCommand('область').name, 'region');
  assert.equal(parseCommand('по областям').name, 'region');
  assert.equal(regionFilterFromText('Кострома'), 'kostroma');
  assert.equal(regionFilterFromText('Костромская область'), 'kostroma');
  assert.equal(regionFilterFromText('Костромскую область'), 'kostroma');
  assert.equal(regionFilterFromText('Ярославль'), 'yaroslavl');
  assert.equal(regionFilterFromText('Ивановская обл.'), 'ivanovo');
  assert.equal(regionFilterFromText('все'), '');
  assert.equal(regionFilterFromText(''), '');
  assert.equal(regionFilterFromText('Москва'), null);
});

// ── тексты сроков ─────────────────────────────────────────────────────────────
await test('/today показывает только сегодня и завтра: шапка и отдельная карточка на закупку', () => {
  const msgs = buildDeadlineMessages(SNAP.items, { now: NOW, days: 1, kind: 'today' });
  assert.equal(msgs.length, 3, 'шапка + A1 и A2');
  const [head, a1, a2] = msgs;
  assert.match(head.text, /Сроки · сегодня и завтра/);
  assert.match(head.text, /Закрывается сегодня или завтра: 2 закупки/);
  assert.equal(head.replyMarkup, undefined, 'в шапке только текст, без кнопок');
  assert.doesNotMatch(head.text, /Ремонт дороги|Ремонт моста/);
  assert.match(a1.text, /^1\. <b>Ремонт дороги<\/b>/);
  assert.match(a2.text, /^2\. <b>Ремонт моста<\/b>/);
  assert.match(a1.text, /сегодня последний день\)$/);
  assert.match(a2.text, /\(остался 1 день\)$/);
  assert.doesNotMatch(a1.text + a2.text, /тротуара/);
  // Под каждой карточкой — своя кнопка вопроса и ссылка; у последней ещё режимы и области.
  assert.deepEqual(a1.replyMarkup.inline_keyboard.slice(0, 2), [
    [{ text: '💬 Задать вопрос', callback_data: 'ask:A1' }],
    [{ text: '🔗 Открыть в ЕИС', url: 'https://x/1' }],
  ]);
  assert.deepEqual(a2.replyMarkup.inline_keyboard.slice(0, 2), [
    [{ text: '💬 Задать вопрос', callback_data: 'ask:A2' }],
    [{ text: '🔗 Открыть в ЕИС', url: 'https://x/2' }],
  ]);
  assert.equal(a1.replyMarkup.inline_keyboard.length, 2, 'у первой карточки нет кнопок режимов и областей');
  assert.equal(a2.replyMarkup.inline_keyboard[2][1].callback_data, 'nav:today:all');
});

await test('/week добирает до семи дней, но не дальше: три закупки — три карточки', () => {
  const picked = pickByDeadline(SNAP.items, { days: 6, now: NOW });
  assert.deepEqual(picked.map(x => x.item.num), ['A1', 'A2', 'A3']);
  const msgs = buildDeadlineMessages(SNAP.items, { now: NOW, days: 6, kind: 'week' });
  assert.equal(msgs.length, 4, 'шапка + A1, A2, A3');
  assert.match(msgs[0].text, /ближайшие 7 дней/);
  assert.match(msgs[0].text, /Закрывается в ближайшие 7 дней: 3 закупки/);
  const cards = msgs.slice(1);
  assert.deepEqual(cards.map(m => m.replyMarkup.inline_keyboard[0][0].callback_data), ['ask:A1', 'ask:A2', 'ask:A3']);
  const text = cards.map(m => m.text).join('\n');
  assert.match(text, /Ремонт дороги/);
  assert.match(text, /Ремонт моста/);
  assert.match(text, /Ремонт тротуара/);
  assert.doesNotMatch(text, /развязки/);
  assert.doesNotMatch(msgs[0].text, /Ремонт тротуара/);
});

await test('пустые сроки — понятный ответ, а не пустое сообщение', () => {
  const today = buildDeadlineMessages([], { now: NOW, days: 1, kind: 'today' });
  assert.match(today[0].text, /Сегодня и завтра ни одна закупка/);
  assert.match(today[0].text, /\/list/);
  const week = buildDeadlineMessages([], { now: NOW, days: 6, kind: 'week' });
  assert.match(week[0].text, /В ближайшие 7 дней/);
});

await test('длинный перечень сроков: шапка и 40 отдельных карточек, каждая со своей кнопкой вопроса', () => {
  const items = [];
  for (let i = 1; i <= 40; i++) {
    items.push({
      num: 'N' + i,
      object: 'Капитальный ремонт участка автомобильной дороги общего пользования №' + i + ' '.repeat(120),
      deadline: '14.12.2026',
      link: 'https://zakupki.gov.ru/' + i,
      price: 1_000_000 + i,
    });
  }
  const msgs = buildDeadlineMessages(items, { now: NOW, days: 1, kind: 'today' });
  assert.equal(msgs.length, 41, 'шапка + 40 карточек');
  const [head, ...cards] = msgs;
  assert.match(head.text, /Сроки · сегодня и завтра/);
  assert.match(head.text, /Закрывается сегодня или завтра: 40 закупок/);
  assert.match(head.text, /Каждая закупка — отдельным сообщением/);
  assert.equal(head.replyMarkup, undefined);
  assert.ok(head.text.length <= 4096);
  assert.equal(validateTelegramHtml(head.text).ok, true);
  assert.doesNotMatch(head.text, /№\d+\b/, 'в шапке нет закупок');
  const seen = [];
  cards.forEach((m, k) => {
    const i = k + 1;
    assert.ok(m.text.length <= 4096, 'сообщение длиннее лимита');
    const v = validateTelegramHtml(m.text);
    assert.ok(v.ok, 'карточка сломана: ' + v.errors.join('; '));
    assert.match(m.text, new RegExp('^' + i + '\\. <b>Капитальный ремонт'));
    assert.match(m.text, new RegExp('№' + i + '\\s*<\\/b>'), 'в карточке своя закупка');
    assert.match(m.text, new RegExp('№ закупки: <code>N' + i + '<\\/code>'));
    assert.match(m.text, /\(остался 1 день\)$/, 'строка срока — последняя, сразу над кнопками');
    const rows = m.replyMarkup && m.replyMarkup.inline_keyboard;
    assert.ok(Array.isArray(rows) && rows.length >= 2, 'под карточкой есть кнопки');
    assert.deepEqual(rows[0], [{ text: '💬 Задать вопрос', callback_data: 'ask:N' + i }], 'первая кнопка — вопрос по этой закупке');
    assert.deepEqual(rows[1], [{ text: '🔗 Открыть в ЕИС', url: items[k].link }]);
    const extra = rows.slice(2).flat();
    if (k === cards.length - 1) {
      assert.ok(extra.length >= 7, 'под последней карточкой — кнопки областей и режимов');
      assert.equal(extra[0].callback_data, 'nav:list:all');
      assert.equal(extra.find(b => b.callback_data === 'nav:today:all').text, '✓ ⏳ Сегодня');
    } else {
      assert.equal(extra.length, 0, 'кнопки областей и режимов — только под последней карточкой');
    }
    seen.push(rows[0][0].callback_data);
  });
  assert.equal(seen.length, 40, 'по кнопке вопроса на каждую закупку');
  assert.equal(new Set(seen).size, 40, 'дублей нет');
  for (let i = 1; i <= 40; i++) assert.match(cards.map(m => m.text).join('\n'), new RegExp('№' + i + '\\s*<\\/b>'));
});

await test('справка перечисляет команды, пустые данные и неизвестная команда — разные ответы', () => {
  const help = buildHelpMessage({ keyword: 'ремонт дорог', count: 4 }).text;
  assert.match(help, /\/list/);
  assert.match(help, /\/today/);
  assert.match(help, /\/week/);
  assert.match(help, /\/region/);
  assert.match(help, /\/help/);
  assert.match(help, /ремонт дорог/);
  assert.match(buildHelpMessage({}).text, /Данных пока нет/);

  assert.match(buildNoDataMessage().text, /Первое сканирование/);
  assert.match(buildUnknownCommandMessage().text, /\/help/);
});

// ── опрос и ответы ────────────────────────────────────────────────────────────
await test('первое включение не переигрывает вчерашние команды', async () => {
  const p = makePoller({ pending: [update(555, '/list', 100)] });
  const r = await p.bot.pollOnce({ timeout: 0 });
  assert.equal(r.backlog, true);
  assert.equal(r.handled, 0);
  assert.equal(p.store.sent.length, 0, 'накопленное до включения не должно отправляться');
  assert.equal(p.files[COMMANDS_FILE].offset, 101, 'закладка должна встать за последним событием');
});

await test('на /list бот шлёт шапку и по карточке на закупку в привязанный чат, помечает команду в журнале', async () => {
  const p = makePoller({ pending: [update(555, '/list', 100)] });
  await p.bot.pollOnce({ timeout: 0 }); // закладка
  p.store.pending.push(update(555, '/list', 101));
  const r = await p.bot.pollOnce({ timeout: 0 });
  assert.equal(r.handled, 1);
  // 4 закупки в SNAP: шапка + 4 отдельные карточки.
  assert.equal(p.store.sent.length, 5);
  assert.ok(p.store.sent.every(m => m.chatId === 555), 'всё в привязанный чат');
  assert.match(p.store.sent[0].text, /Закупки сейчас/);
  assert.match(p.store.sent[0].text, /В списке 4 закупки/);
  assert.doesNotMatch(p.store.sent[0].text, /Ремонт дороги/, 'в шапке нет самих закупок');
  assert.equal(p.store.sent[0].replyMarkup, null);
  const cards = p.store.sent.slice(1);
  assert.deepEqual(cards.map(m => m.text.match(/^(\d+)\. <b>([^<]+)<\/b>/).slice(1)), [
    ['1', 'Ремонт дороги'], ['2', 'Ремонт моста'], ['3', 'Ремонт тротуара'], ['4', 'Ремонт развязки'],
  ]);
  assert.deepEqual(cards.map(m => m.replyMarkup.inline_keyboard[0][0]), [
    { text: '💬 Задать вопрос', callback_data: 'ask:A1' },
    { text: '💬 Задать вопрос', callback_data: 'ask:A2' },
    { text: '💬 Задать вопрос', callback_data: 'ask:A3' },
    { text: '💬 Задать вопрос', callback_data: 'ask:A4' },
  ]);
  assert.deepEqual(cards[0].replyMarkup.inline_keyboard[1], [{ text: '🔗 Открыть в ЕИС', url: 'https://x/1' }]);
  assert.match(cards[0].text, /сегодня последний день\)$/);
  assert.equal(p.bot.status().stats.list, 1);
  assert.equal(p.files[COMMANDS_FILE].offset, 102);
  assert.ok(p.alerts.records.some(x => x.kind === 'command' && x.data.name === 'list'));
});

await test('повторный опрос не отвечает на ту же команду дважды', async () => {
  const p = makePoller({ pending: [update(555, '/today', 200)] });
  await p.bot.pollOnce({ timeout: 0 });
  p.store.pending.push(update(555, '/today', 201));
  await p.bot.pollOnce({ timeout: 0 });
  const first = p.store.sent.length;
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.store.sent.length, first, 'команда обработана повторно');
  assert.equal(first, 3, 'шапка + две карточки: сегодня A1 и A2');
  assert.match(p.store.sent[0].text, /Сроки · сегодня и завтра/);
  assert.match(p.store.sent[1].text, /Ремонт дороги/);
  assert.match(p.store.sent[2].text, /Ремонт моста/);
  assert.doesNotMatch(p.store.sent.map(m => m.text).join('\n'), /развязки/);
});

// ── фильтр по областям: список, сроки, кнопки ─────────────────────────────────
await test('список и сроки фильтруются по области, а кнопки показывают выбранную', () => {
  const list = buildListMessages(SNAP.items, { keyword: SNAP.keyword, now: NOW, region: 'kostroma' });
  assert.equal(list.length, 3, 'шапка + две карточки Костромской области');
  assert.match(list[0].text, /Закупки · Костромская область/);
  assert.match(list[0].text, /Область: Костромская область/);
  assert.match(list[0].text, /В Костромской области: 2 закупки/);
  assert.equal(list[0].replyMarkup, undefined, 'кнопки — под карточками, а не в шапке');
  const listCards = list.slice(1);
  const listText = listCards.map(m => m.text).join('\n');
  assert.match(listText, /Ремонт дороги/);
  assert.match(listText, /Ремонт развязки/);
  assert.doesNotMatch(listText, /Ремонт моста/);
  assert.deepEqual(listCards.map(m => m.replyMarkup.inline_keyboard[0]), [
    [{ text: '💬 Задать вопрос', callback_data: 'ask:A1' }],
    [{ text: '💬 Задать вопрос', callback_data: 'ask:A4' }],
  ]);
  let buttons = list.at(-1).replyMarkup.inline_keyboard.flat();
  assert.equal(buttons.find(b => b.callback_data === 'reg:list:all').text, 'Все (4)');
  assert.equal(buttons.find(b => b.callback_data === 'reg:list:kostroma').text, '✓ Кострома (2)');
  assert.equal(buttons.find(b => b.callback_data === 'reg:list:yaroslavl').text, 'Ярославль (1)');
  assert.equal(buttons.find(b => b.callback_data === 'reg:list:ivanovo').text, 'Иваново (1)');

  const today = buildDeadlineMessages(SNAP.items, { now: NOW, days: 1, kind: 'today', region: 'yaroslavl' });
  assert.equal(today.length, 2, 'шапка + одна карточка Ярославской области');
  assert.match(today[0].text, /Сроки · сегодня и завтра · Ярославская область/);
  assert.doesNotMatch(today[0].text, /Ремонт моста|Ремонт дороги/);
  assert.match(today[1].text, /^1\. <b>Ремонт моста<\/b>/);
  assert.doesNotMatch(today.map(m => m.text).join('\n'), /Ремонт дороги/);
  assert.deepEqual(today[1].replyMarkup.inline_keyboard[0], [{ text: '💬 Задать вопрос', callback_data: 'ask:A2' }]);
  buttons = today.at(-1).replyMarkup.inline_keyboard.flat();
  assert.equal(buttons.find(b => b.callback_data === 'reg:today:all').text, 'Все (2)');
  assert.equal(buttons.find(b => b.callback_data === 'reg:today:yaroslavl').text, '✓ Ярославль (1)');

  const menu = buildRegionMenuMessage({ items: SNAP.items, keyword: SNAP.keyword });
  assert.match(menu.text, /Закупки по областям/);
  assert.match(menu.text, /Сейчас в списке 4 закупки/);
  assert.deepEqual(menu.replyMarkup.inline_keyboard.flat().map(b => b.callback_data), [
    'nav:list:all', 'nav:today:all', 'nav:week:all',
    'reg:list:all', 'reg:list:kostroma', 'reg:list:yaroslavl', 'reg:list:ivanovo',
  ]);
});

await test('кнопка области присылает только выбранную область и отвечает на нажатие', async () => {
  const p = await readyPoller({});
  p.store.pending.push(callbackUpdate(555, 'reg:list:kostroma', { updateId: 950, callbackId: 'cb1' }));
  const r = await p.bot.pollOnce({ timeout: 0 });
  assert.equal(r.handled, 1);
  assert.equal(p.store.answers.length, 1);
  assert.equal(p.store.answers[0].callbackQueryId, 'cb1');
  assert.match(p.store.answers[0].text, /Костромская область/);
  // Шапка отфильтрованного списка + две отдельные карточки Костромской области.
  assert.equal(p.store.sent.length, 3);
  assert.ok(p.store.sent.every(m => m.chatId === 555));
  assert.match(p.store.sent[0].text, /Закупки · Костромская область/);
  assert.match(p.store.sent[0].text, /В Костромской области: 2 закупки/);
  assert.equal(p.store.sent[0].replyMarkup, null);
  assert.match(p.store.sent[1].text, /^1\. <b>Ремонт дороги<\/b>/);
  assert.match(p.store.sent[2].text, /^2\. <b>Ремонт развязки<\/b>/);
  assert.deepEqual(p.store.sent.slice(1).map(m => m.replyMarkup.inline_keyboard[0][0]), [
    { text: '💬 Задать вопрос', callback_data: 'ask:A1' },
    { text: '💬 Задать вопрос', callback_data: 'ask:A4' },
  ]);
  const sentText = p.store.sent.map(m => m.text).join('\n');
  assert.match(sentText, /Ремонт дороги/);
  assert.match(sentText, /Ремонт развязки/);
  assert.doesNotMatch(sentText, /Ремонт моста/);
  const buttons = p.store.sent.at(-1).replyMarkup.inline_keyboard.flat();
  assert.equal(buttons.find(b => b.callback_data === 'reg:list:kostroma').text, '✓ Кострома (2)');
  assert.equal(p.bot.status().stats.region, 1);
});

await test('кнопка области под /today сохраняет режим «сегодня и завтра»', async () => {
  const p = await readyPoller({});
  p.store.pending.push(callbackUpdate(555, 'reg:today:yaroslavl', { updateId: 951, callbackId: 'cb2' }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.match(p.store.answers[0].text, /Ярославская область/);
  assert.equal(p.store.sent.length, 2, 'шапка + одна карточка Ярославской области');
  assert.match(p.store.sent[0].text, /Сроки · сегодня и завтра · Ярославская область/);
  assert.equal(p.store.sent[0].replyMarkup, null);
  assert.match(p.store.sent[1].text, /^1\. <b>Ремонт моста<\/b>/);
  assert.deepEqual(p.store.sent[1].replyMarkup.inline_keyboard[0], [{ text: '💬 Задать вопрос', callback_data: 'ask:A2' }]);
  assert.doesNotMatch(p.store.sent.map(m => m.text).join('\n'), /Ремонт дороги/);
  const buttons = p.store.sent.at(-1).replyMarkup.inline_keyboard.flat();
  assert.equal(buttons.find(b => b.callback_data === 'reg:today:all').text, 'Все (2)');
  assert.equal(buttons.find(b => b.callback_data === 'reg:today:yaroslavl').text, '✓ Ярославль (1)');
});

await test('нажатие кнопки из чужого чата не показывает закупки', async () => {
  const p = await readyPoller({});
  p.store.pending.push(callbackUpdate(999, 'reg:list:kostroma', { updateId: 952, callbackId: 'cb3' }));
  const r = await p.bot.pollOnce({ timeout: 0 });
  assert.equal(r.handled, 0);
  assert.equal(p.store.sent.length, 0);
  assert.equal(p.store.answers.length, 1);
  assert.match(p.store.answers[0].text, /личный бот/);
  assert.equal(p.bot.status().stats.foreign, 1);
});

await test('неизвестная кнопка не роняет опрос и не шлёт список', async () => {
  const p = await readyPoller({});
  p.store.pending.push(callbackUpdate(555, 'reg:list:moscow', { updateId: 953, callbackId: 'cb4' }));
  const r = await p.bot.pollOnce({ timeout: 0 });
  assert.equal(r.handled, 0);
  assert.equal(p.store.sent.length, 0);
  assert.match(p.store.answers[0].text, /устарела/);
  assert.equal(p.bot.status().stats.foreign, 0);
});

await test('кнопка режима переключает список и сохраняет выбранную область', async () => {
  const p = await readyPoller({});
  p.store.pending.push(callbackUpdate(555, 'nav:today:kostroma', { updateId: 954, callbackId: 'cb5' }));
  const r = await p.bot.pollOnce({ timeout: 0 });
  assert.equal(r.handled, 1);
  // Всплывающая подсказка говорит и область, и режим.
  assert.match(p.store.answers[0].text, /Костромская область/);
  assert.match(p.store.answers[0].text, /сегодня и завтра/);
  // В Костромской области сегодня закрывается только A1: шапка + одна карточка.
  assert.equal(p.store.sent.length, 2);
  assert.match(p.store.sent[0].text, /Сроки · сегодня и завтра · Костромская область/);
  assert.equal(p.store.sent[0].replyMarkup, null);
  assert.match(p.store.sent[1].text, /^1\. <b>Ремонт дороги<\/b>/);
  assert.match(p.store.sent[1].text, /сегодня последний день\)$/);
  assert.deepEqual(p.store.sent[1].replyMarkup.inline_keyboard[0], [{ text: '💬 Задать вопрос', callback_data: 'ask:A1' }]);
  assert.doesNotMatch(p.store.sent.map(m => m.text).join('\n'), /Ремонт моста/);
  const buttons = p.store.sent.at(-1).replyMarkup.inline_keyboard.flat();
  // Выбранный режим и выбранная область отмечены галочкой.
  assert.equal(buttons.find(b => b.callback_data === 'nav:today:kostroma').text, '✓ ⏳ Сегодня');
  assert.equal(buttons.find(b => b.callback_data === 'reg:today:kostroma').text, '✓ Кострома (1)');
  assert.equal(buttons.find(b => b.callback_data === 'nav:list:kostroma').text, '📋 Сейчас');
  for (const m of p.store.sent) {
    const v = validateTelegramHtml(m.text);
    assert.ok(v.ok, v.errors.join('; '));
  }
});

await test('кнопка режима из чужого чата не показывает закупки', async () => {
  const p = await readyPoller({});
  p.store.pending.push(callbackUpdate(999, 'nav:today:all', { updateId: 955, callbackId: 'cb6' }));
  const r = await p.bot.pollOnce({ timeout: 0 });
  assert.equal(r.handled, 0);
  assert.equal(p.store.sent.length, 0);
  assert.equal(p.store.answers.length, 1);
  assert.match(p.store.answers[0].text, /личный бот/);
  assert.equal(p.bot.status().stats.foreign, 1);
});

await test('/region с непонятной областью показывает предупреждение цитатой и кнопки', async () => {
  const p = await readyPoller({});
  p.store.pending.push(update(555, '/region Москва', 956));
  await p.bot.pollOnce({ timeout: 0 });
  const text = p.store.sent[0].text;
  assert.match(text, /<blockquote>⚠️ Не понял область «москва»\. Выберите кнопкой ниже\.<\/blockquote>/);
  assert.match(text, /Закупки по областям/);
  assert.ok(p.store.sent[0].replyMarkup.inline_keyboard.flat().some(b => b.callback_data === 'reg:list:kostroma'));
  assert.ok(validateTelegramHtml(text).ok);
});

await test('/region показывает кнопки, а /region Кострома — только Костромскую', async () => {
  const p = await readyPoller({});
  p.store.pending.push(update(555, '/region', 960));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.store.sent.length, 1);
  assert.match(p.store.sent[0].text, /Закупки по областям/);
  assert.match(p.store.sent[0].text, /Сейчас в списке 4 закупки/);
  let buttons = p.store.sent[0].replyMarkup.inline_keyboard.flat();
  assert.deepEqual(buttons.map(b => b.callback_data), [
    'nav:list:all', 'nav:today:all', 'nav:week:all',
    'reg:list:all', 'reg:list:kostroma', 'reg:list:yaroslavl', 'reg:list:ivanovo',
  ]);
  p.store.pending.push(update(555, '/region Кострома', 961));
  await p.bot.pollOnce({ timeout: 0 });
  // Было меню (1 сообщение); после /region Кострома — шапка и две карточки.
  assert.equal(p.store.sent.length, 4);
  assert.match(p.store.sent[1].text, /Закупки · Костромская область/);
  assert.equal(p.store.sent[1].replyMarkup, null);
  assert.match(p.store.sent[2].text, /^1\. <b>Ремонт дороги<\/b>/);
  assert.match(p.store.sent[3].text, /^2\. <b>Ремонт развязки<\/b>/);
  assert.deepEqual(p.store.sent.slice(2).map(m => m.replyMarkup.inline_keyboard[0][0].callback_data), ['ask:A1', 'ask:A4']);
  assert.doesNotMatch(p.store.sent.slice(1).map(m => m.text).join('\n'), /Ремонт моста/);
  assert.equal(p.bot.status().stats.region, 2);
});

await test('/list Кострома — тот же фильтр, что и кнопкой', async () => {
  const p = await readyPoller({});
  p.store.pending.push(update(555, '/list Кострома', 970));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.store.sent.length, 3, 'шапка + две карточки Костромской области');
  assert.match(p.store.sent[0].text, /Закупки · Костромская область/);
  assert.match(p.store.sent[1].text, /^1\. <b>Ремонт дороги<\/b>/);
  assert.match(p.store.sent[2].text, /^2\. <b>Ремонт развязки<\/b>/);
  assert.doesNotMatch(p.store.sent.map(m => m.text).join('\n'), /Ремонт моста/);
  assert.deepEqual(p.store.sent.slice(1).map(m => m.replyMarkup.inline_keyboard[0][0].callback_data), ['ask:A1', 'ask:A4']);
});

await test('чужим бот не отвечает и закупки не показывает', async () => {
  const p = makePoller({ pending: [] });
  await p.bot.pollOnce({ timeout: 0 });
  p.store.pending.push(update(999, '/list', 300));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.store.sent.length, 0);
  assert.equal(p.bot.status().stats.foreign, 1);
});

await test('обычная переписка не вызывает ответа — бот не навязчивый', async () => {
  const p = makePoller({ pending: [] });
  await p.bot.pollOnce({ timeout: 0 });
  p.store.pending.push(update(555, 'привет, как дела?', 301));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.store.sent.length, 0);
});

await test('незнакомая команда — подсказка, а не молчание', async () => {
  const p = makePoller({ pending: [] });
  await p.bot.pollOnce({ timeout: 0 });
  p.store.pending.push(update(555, '/statistics', 302));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.store.sent.length, 1);
  assert.match(p.store.sent[0].text, /Не знаю такую команду/);
  assert.equal(p.bot.status().stats.unknown, 1);
});

await test('/start присылает справку', async () => {
  const p = makePoller({ pending: [] });
  await p.bot.pollOnce({ timeout: 0 });
  p.store.pending.push(update(555, '/start', 303));
  await p.bot.pollOnce({ timeout: 0 });
  assert.match(p.store.sent[0].text, /Что умеет этот бот/);
  assert.match(p.store.sent[0].text, /Зимнее содержание ищется только по г\. Кострома/);
  assert.equal(p.bot.status().stats.help, 1);
});

await test('пока данных ЕИС нет — /list честно говорит об этом', async () => {
  const p = makePoller({ snapshot: null, pending: [] });
  await p.bot.pollOnce({ timeout: 0 });
  p.store.pending.push(update(555, '/list', 304));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.store.sent.length, 1);
  assert.match(p.store.sent[0].text, /Данных пока нет/);
  assert.doesNotMatch(p.store.sent[0].text, /Закупки сейчас/);
});

await test('опрос задаёт offset и не просит лишние события', async () => {
  const p = makePoller({ pending: [update(555, '/list', 400)] });
  await p.bot.pollOnce({ timeout: 0 }); // закладка
  p.store.pending.push(update(555, '/help', 401));
  await p.bot.pollOnce({ timeout: 5 });
  const last = p.store.getUpdates[p.store.getUpdates.length - 1];
  assert.equal(last.offset, 401);
  assert.equal(last.timeout, 5);
  assert.deepEqual(last.allowedUpdates, ALLOWED_UPDATES);
  assert.ok(last.allowedUpdates.includes('callback_query'), 'нажатия кнопок должны доходить до бота');
  assert.ok(last.timeoutMs > 5000, 'транспортный таймаут должен быть больше long polling');
});

await test('без выбранного чата опрос всё равно идёт: первая /start его привязывает', async () => {
  const p = makePoller({ targetId: 0, pending: [update(555, '/start', 700)] });
  const first = await p.bot.pollOnce({ timeout: 0 });
  assert.equal(first.backlog, true, 'старое «непрочитанное» только запоминаем');
  assert.equal(p.alerts.config.target, null);

  p.store.pending.push(update(555, '/start', 701));
  const second = await p.bot.pollOnce({ timeout: 0 });
  assert.equal(second.handled, 1);
  assert.equal(p.alerts.config.target.id, 555, 'первая /start из лички привязывает чат');
  assert.equal(p.alerts.config.enabled, true);
  assert.equal(p.store.sent.length, 1, 'бот отвечает приветствием');
  assert.equal(p.store.sent[0].chatId, 555);
  assert.equal(p.bot.status().stats.help, 1);
});

await test('без привязки случайная переписка и группа чат не привязывают', async () => {
  const p = makePoller({ targetId: 0 });
  await p.bot.pollOnce({ timeout: 0 });
  p.store.pending.push(update(555, 'привет', 702));
  p.store.pending.push(update(-100123, '/start', 703));
  p.store.pending.push(update(555, '/status', 704));
  const r = await p.bot.pollOnce({ timeout: 0 });
  assert.equal(r.handled, 1, 'на /status без привязки бот подсказывает, что делать');
  assert.equal(p.alerts.config.target, null);
  assert.equal(p.store.sent.length, 1);
  assert.match(p.store.sent[0].text, /пока не привязан/);
  assert.match(p.store.sent[0].text, /\/start/);
  assert.equal(p.bot.status().stats.foreign, 2, 'болтовня и группа — не наши');
});

await test('состояние опроса переживает перезапуск сервера', async () => {
  const p = makePoller({ pending: [update(555, '/list', 500)] });
  await p.bot.pollOnce({ timeout: 0 });
  p.store.pending.push(update(555, '/list', 501));
  await p.bot.pollOnce({ timeout: 0 });
  const saved = p.files[COMMANDS_FILE];
  assert.equal(saved.offset, 502);
  assert.equal(saved.initialized, true);
  assert.equal(saved.stats.list, 1);
  assert.equal(saved.botId, '123456789');

  // «новый сервер»: тот же файл состояния, событий больше нет
  const files = JSON.parse(JSON.stringify(p.files));
  const again = makePoller({ pending: [] });
  again.files[COMMANDS_FILE] = files[COMMANDS_FILE];
  const bot = new BotCommands({
    alerts: again.alerts,
    getSnapshot: () => SNAP,
    load: name => (name in again.files ? JSON.parse(JSON.stringify(again.files[name])) : null),
    save: (name, value) => { again.files[name] = JSON.parse(JSON.stringify(value)); },
    log: () => {},
    now: () => NOW,
    sleep: async () => {},
    clientFactory: () => again.client,
  });
  const r = await bot.pollOnce({ timeout: 0 });
  assert.equal(r.backlog, undefined, 'после перезапуска закладку не ставим заново');
  assert.equal(r.handled, 0);
  assert.equal(again.store.sent.length, 0);
  assert.equal(bot.status().stats.list, 1);
});

await test('сменили бота — старые update_id не мешают: закладка ставится заново', async () => {
  const p = makePoller({ pending: [] });
  p.files[COMMANDS_FILE] = {
    botId: '999999999',
    offset: 700,
    initialized: true,
    stats: { list: 5 },
  };
  const bot = new BotCommands({
    alerts: p.alerts,
    getSnapshot: () => SNAP,
    load: name => (name in p.files ? JSON.parse(JSON.stringify(p.files[name])) : null),
    save: (name, value) => { p.files[name] = JSON.parse(JSON.stringify(value)); },
    log: () => {},
    now: () => NOW,
    sleep: async () => {},
    clientFactory: () => p.client,
  });
  p.store.pending.push(update(555, '/list', 800));
  const r = await bot.pollOnce({ timeout: 0 });
  assert.equal(r.backlog, true);
  assert.equal(p.store.sent.length, 0, 'у нового бота старые команды не переигрываем');
  assert.equal(p.files[COMMANDS_FILE].botId, '123456789');
  assert.equal(p.files[COMMANDS_FILE].stats.list, 0);
  assert.equal(p.files[COMMANDS_FILE].offset, 801);
});

await test('«Найти мой чат» видит чат, который уже забрал опрос команд', async () => {
  const p = makePoller({ pending: [update(555, '/start', 900)] });
  await p.bot.pollOnce({ timeout: 0 });
  const seen = p.bot.candidates();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].id, 555);
  assert.equal(seen[0].kind, 'user');
  // после перезапуска — из сохранённого состояния
  const files = JSON.parse(JSON.stringify(p.files));
  assert.ok(Array.isArray(files[COMMANDS_FILE].chats));
  assert.equal(files[COMMANDS_FILE].chats[0].id, 555);
});

await test('добавление бота в группу запоминается — «Найти мой чат» увидит группу', async () => {
  const p = makePoller({ pending: [] });
  await p.bot.pollOnce({ timeout: 0 });
  p.store.pending.push({
    update_id: 920,
    my_chat_member: {
      chat: { id: -100777, type: 'group', title: 'Отдел закупок' },
      date: Math.floor(NOW / 1000),
    },
  });
  const r = await p.bot.pollOnce({ timeout: 0 });
  assert.equal(r.handled, 0, 'на служебное событие отвечать не нужно');
  assert.equal(p.store.sent.length, 0);
  assert.ok(p.bot.candidates().some(c => c.id === -100777), 'группа должна попасть в кандидатов');
});

await test('кандидаты чатов объединяются без дублей', () => {
  const merged = mergeCandidates(
    [{ kind: 'user', id: 555, title: 'Иван', at: 100 }, { kind: 'chat', id: -100, title: 'Отдел', at: 90 }],
    [{ kind: 'user', id: 555, title: 'Пётр', at: 120 }, { kind: 'user', id: 777, title: 'Анна', at: 50 }],
  );
  assert.deepEqual(merged.map(c => c.id), [555, -100, 777]);
  assert.equal(merged[0].title, 'Пётр', 'более свежие данные важнее');
});

await test('меню команд ставится один раз — Telegram покажет подсказку в чате', async () => {
  const p = makePoller({ pending: [] });
  await p.bot.pollOnce({ timeout: 0 });
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.store.menus.length, 1, 'меню не должно переставляться каждый цикл');
  // Логичный порядок: старт и списки → поиск → управление → справка.
  assert.deepEqual(p.store.menus[0].map(c => c.command), [
    'start', 'list', 'today', 'week', 'region', 'status', 'refresh', 'key', 'topics', 'on', 'off', 'pc', 'wake', 'shutdown', 'help',
  ]);
});

await test('меню команд: понятные описания без дублей, /start на первом месте', () => {
  assert.equal(BOT_MENU[0].command, 'start');
  const commands = BOT_MENU.map(c => c.command);
  assert.equal(new Set(commands).size, commands.length, 'команды не должны повторяться');
  for (const c of BOT_MENU) {
    assert.ok(c.description && c.description.length >= 8, 'у /' + c.command + ' должно быть понятное описание');
    assert.ok(c.description.length <= 256, 'описание /' + c.command + ' длиннее лимита Telegram');
  }
  // Каждая команда меню реально обрабатывается (кроме /start — он ведёт в справку).
  for (const c of BOT_MENU) {
    const parsed = parseCommand('/' + c.command);
    assert.ok(parsed && parsed.name, 'команда меню /' + c.command + ' не распознаётся');
  }
});

await test('409 «опрос занят другой копией» объясняется по-человечески', () => {
  const p = makePoller({});
  const text = p.bot._describeProblem({ status: 409, message: 'Conflict: can\'t use getUpdates method while webhook is active' });
  assert.match(text, /вторую копию|вторая копия/);
  assert.match(text, /deletewebhook/);
  assert.equal(p.bot._describeProblem(new Error('просто ошибка')), 'просто ошибка');
});

await test('опрос останавливается по stop() и не крутится вхолостую', async () => {
  const p = makePoller({ pending: [] });
  p.bot.start();
  p.bot.stop();
  await p.bot._loop;
  assert.equal(p.bot.running, false);
});

// ── команды управления: /status, /refresh, /key, /on, /off ────────────────────
async function readyPoller(args) {
  const p = makePoller(args);
  await p.bot.pollOnce({ timeout: 0 });
  return p;
}

await test('/key, /status, /refresh, /on, /off разбираются вместе с аргументами', () => {
  assert.equal(parseCommand('/status').name, 'status');
  assert.equal(parseCommand('/refresh').name, 'refresh');
  assert.equal(parseCommand('/on').name, 'on');
  assert.equal(parseCommand('/off').name, 'off');
  assert.equal(parseCommand('/key').name, 'key');
  assert.equal(parseCommand('/topics').name, 'topics');
  assert.equal(parseCommand('темы').name, 'topics');
  assert.equal(parseCommand('все темы').name, 'topics');
  const key = parseCommand('/key ремонт тротуаров');
  assert.equal(key.name, 'key');
  assert.equal(key.args, 'ремонт тротуаров');
  assert.equal(parseCommand('/key@kostroma_bot ремонт дорог', { botUsername: 'kostroma_bot' }).args, 'ремонт дорог');
  // без слэша: «запрос …» — тоже команда, остаток уходит в аргументы
  const ru = parseCommand('запрос ремонт мостов');
  assert.equal(ru.name, 'key');
  assert.equal(ru.args, 'ремонт мостов');
  assert.equal(parseCommand('статус').name, 'status');
  assert.equal(parseCommand('обновить').name, 'refresh');
  assert.equal(parseCommand('включить').name, 'on');
  assert.equal(parseCommand('выключить').name, 'off');
  // болтовня, где «запрос» не первым словом, командой не считается
  assert.equal(parseCommand('сделай запрос в ЕИС'), null);
  assert.equal(cleanKeyword('  ремонт   дорог\u0000 '), 'ремонт дорог');
});

await test('/status рассказывает про запрос, сканирование и уведомления', async () => {
  const p = await readyPoller({});
  p.store.pending.push(update(555, '/status', 610));
  const r = await p.bot.pollOnce({ timeout: 0 });
  assert.equal(r.handled, 1);
  const text = p.store.sent[0].text;
  assert.match(text, /Состояние/);
  assert.match(text, /Запрос: «ремонт автомобильных дорог»/);
  assert.match(text, /В списке: 4 закупки/);
  assert.match(text, /просмотрено в ЕИС 120/);
  assert.match(text, /Последнее сканирование: 13\.12\.2026 09:59, заняло 41 с/);
  // Без runtime.schedule — fallback на nextRefreshAt + текст про получасовое расписание.
  assert.match(text, /<b>🗓 Расписание<\/b>\nКаждые 30 минут: окно 08:00–22:00 МСК\./);
  assert.match(text, /Следующее сканирование: \d{2}\.\d{2}\.\d{4} \d{2}:\d{2} МСК \(через 12 мин\.\)\./);
  assert.match(text, /Уведомления о новых: включены/);
  // без сведений о хосте строка «Сервер:» не появляется (тесты и заглушки)
  assert.doesNotMatch(text, /Сервер:/);
  assert.equal(p.bot.status().stats.status, 1);
});

await test('/status показывает, где работает сервер: хост, пояс и сколько уже работает', async () => {
  const startedAt = NOW - (2 * 60 + 15) * 60_000;
  const p = await readyPoller({
    runtime: {
      refreshing: false,
      error: null,
      keyword: SNAP.keyword,
      host: 'kostroma-host',
      tz: 'Europe/Moscow',
      startedAt,
    },
  });
  p.store.pending.push(update(555, '/status', 612));
  await p.bot.pollOnce({ timeout: 0 });
  const text = p.store.sent[0].text;
  // На хостинге эта строка и отличает «сервер уже в датацентре» от домашней копии,
  // которую забыли закрыть: другой хост и счётчик работы с нуля.
  assert.match(text, /Сервер: kostroma-host · Europe\/Moscow · работает 2 ч 15 мин\./);
});

await test('/status оформлен по разделам: заголовки, разделители, цитата ошибки', async () => {
  const p = await readyPoller({
    runtime: {
      refreshing: true,
      error: 'ЕИС не отдал страницу (Дороги · стр. 2), последний статус 502',
      keyword: SNAP.keyword,
      host: 'kostroma-host',
      tz: 'Europe/Moscow',
      startedAt: NOW - 5 * 60_000,
    },
  });
  p.store.pending.push(update(555, '/status', 613));
  await p.bot.pollOnce({ timeout: 0 });
  const text = p.store.sent[0].text;
  // Не «всё кучей»: у каждого блока свой жирный заголовок с эмодзи, между
  // блоками пустая строка, сверху и снизу — разделитель. Ошибка — цитатой.
  assert.match(text, /^<b>📊 Состояние · Закупки трёх областей<\/b>\n/);
  assert.match(text, /<b>🔎 Поиск<\/b>\n/);
  assert.match(text, /<b>📦 Данные ЕИС<\/b>\n/);
  assert.match(text, /<b>⏱ Сканирование<\/b>\n/);
  assert.match(text, /<b>🗓 Расписание<\/b>\n/);
  assert.match(text, /<b>🔔 Уведомления<\/b>\n/);
  assert.match(text, /<b>🖥 Сервер<\/b>\n/);
  assert.match(text, /━━━━━━━━━━━━━━━\n/);
  assert.match(text, /<blockquote>Ошибка сканирования: ЕИС не отдал страницу/);
  assert.match(text, /<\/blockquote>\n\n<b>🗓 Расписание<\/b>/);
  // Даже без runtime.schedule есть текст про получасовое расписание.
  assert.match(text, /<b>🗓 Расписание<\/b>\nКаждые 30 минут: окно 08:00–22:00 МСК\./);
  assert.match(text, /<i>\/list · \/today · \/week · \/refresh · \/help<\/i>$/);
  const v = validateTelegramHtml(text);
  assert.ok(v.ok, 'HTML /status должен быть валидным: ' + v.errors.join('; '));
});

await test('/status показывает расписание: каждые 30 минут, 08:00–22:00 МСК, следующее автосканирование и последнюю проверку', () => {
  // Моменты заданы в UTC: 10:00 МСК = 07:00 UTC, 10:30 МСК = 07:30 UTC.
  const now = Date.UTC(2026, 11, 13, 7, 0);
  const nextAt = Date.UTC(2026, 11, 13, 7, 30);
  const lastScan = new Date(Date.UTC(2026, 11, 13, 6, 55)).toISOString(); // 09:55 МСК
  const schedule = {
    timeZone: 'Europe/Moscow', intervalMinutes: 30, windowStart: '08:00', windowEnd: '22:00',
    lastSlotAt: new Date(Date.UTC(2026, 11, 13, 6, 30)).toISOString(), // 09:30 МСК
    lastScanAt: lastScan, lastScanSource: 'auto', lastAutoScanAt: lastScan,
    nextAt, nextKind: 'auto', retrying: false, lastError: null,
  };
  const text = buildStatusMessage({
    keyword: SNAP.keyword,
    snapshot: SNAP,
    runtime: { refreshing: false, error: null, nextRefreshAt: nextAt, keyword: SNAP.keyword, schedule },
    alerts: { configured: true, enabled: true, queued: 0, target: { title: 'Павел' }, lastError: null },
    commands: { running: true },
    now,
  }).text;
  assert.match(text, /<b>🗓 Расписание<\/b>\n/);
  // «Каждые 30 минут, 08:00–22:00 МСК» и время следующего запуска — строго по Москве.
  assert.match(text, /Каждые 30 минут: окно 08:00–22:00 МСК\./);
  assert.match(text, /Следующее автосканирование: 13\.12\.2026 10:30 МСК \(через 30 мин\.\)\./);
  assert.match(text, /Последняя проверка: 13\.12\.2026 09:55 МСК \(авто\)\./);
  assert.doesNotMatch(text, /Последний автозапуск:/, 'тот же автозапуск не дублируется отдельной строкой');
  assert.match(text, /<i>статус на 13\.12\.2026 10:00 МСК<\/i>/);
  const v = validateTelegramHtml(text);
  assert.ok(v.ok, 'HTML /status должен быть валидным: ' + v.errors.join('; '));
});

await test('/status показывает повтор после ошибки и ручную проверку', () => {
  const now = Date.UTC(2026, 11, 13, 9, 0); // 12:00 МСК
  const nextAt = Date.UTC(2026, 11, 13, 9, 30); // 12:30 МСК
  const lastScan = new Date(Date.UTC(2026, 11, 13, 7, 10)).toISOString(); // 10:10 МСК, вручную
  const lastAuto = new Date(Date.UTC(2026, 11, 12, 5, 0)).toISOString(); // 12.12 08:00 МСК
  const schedule = {
    timeZone: 'Europe/Moscow', intervalMinutes: 30, windowStart: '08:00', windowEnd: '22:00',
    lastSlotAt: new Date(Date.UTC(2026, 11, 13, 7, 0)).toISOString(), // 10:00 МСК
    lastScanAt: lastScan, lastScanSource: 'manual', lastAutoScanAt: lastAuto,
    nextAt, nextKind: 'retry', retrying: true, lastError: 'ЕИС не отвечает',
  };
  const text = buildStatusMessage({
    keyword: SNAP.keyword,
    snapshot: SNAP,
    runtime: { refreshing: false, error: null, nextRefreshAt: nextAt, keyword: SNAP.keyword, schedule },
    now,
  }).text;
  assert.match(text, /Повтор после ошибки: 13\.12\.2026 12:30 МСК \(через 30 мин\.\)\./);
  assert.match(text, /Последняя проверка: 13\.12\.2026 10:10 МСК \(вручную\)\./);
  assert.match(text, /Последний автозапуск: 12\.12\.2026 08:00 МСК\./);
  // Ошибка берётся из расписания, если rt.error не передан, и показывается цитатой.
  assert.match(text, /<blockquote>Ошибка сканирования: ЕИС не отвечает<\/blockquote>/);
  assert.ok(validateTelegramHtml(text).ok);
});

await test('/status честно говорит, что проверки ещё не было', () => {
  const now = Date.UTC(2026, 11, 13, 4, 0); // 07:00 МСК — окно ещё не открылось
  const nextAt = Date.UTC(2026, 11, 13, 5, 0); // 08:00 МСК
  const schedule = {
    timeZone: 'Europe/Moscow', intervalMinutes: 30, windowStart: '08:00', windowEnd: '22:00',
    lastSlotAt: null, lastScanAt: null, lastScanSource: null, lastAutoScanAt: null,
    nextAt, nextKind: 'auto', retrying: false, lastError: null,
  };
  const text = buildStatusMessage({
    keyword: SNAP.keyword,
    snapshot: SNAP,
    runtime: { refreshing: false, error: null, nextRefreshAt: nextAt, keyword: SNAP.keyword, schedule },
    now,
  }).text;
  assert.match(text, /Следующее автосканирование: 13\.12\.2026 08:00 МСК \(через 60 мин\.\)\./);
  assert.match(text, /Проверка ещё не выполнялась\./);
  assert.doesNotMatch(text, /Последняя проверка:/);
  assert.ok(validateTelegramHtml(text).ok);
});

await test('formatMskDateTime: время по Москве независимо от TZ хоста', () => {
  assert.equal(formatMskDateTime(Date.UTC(2026, 11, 13, 7, 12)), '13.12.2026 10:12');
  assert.equal(formatMskDateTime(Date.UTC(2026, 11, 13, 21, 5)), '14.12.2026 00:05');
  assert.equal(formatMskDateTime('2026-12-13T06:55:00.000Z'), '13.12.2026 09:55');
  assert.equal(formatMskDateTime(null), '');
  assert.equal(formatMskDateTime('не дата'), '');
});

await test('formatUptime: минуты, часы, дни', () => {
  assert.equal(formatUptime(NOW - 30_000, NOW), 'меньше минуты');
  assert.equal(formatUptime(NOW - 12 * 60_000, NOW), '12 мин.');
  assert.equal(formatUptime(NOW - (2 * 60 + 15) * 60_000, NOW), '2 ч 15 мин.');
  assert.equal(formatUptime(NOW - 3 * 60 * 60_000, NOW), '3 ч');
  assert.equal(formatUptime(NOW - 26 * 60 * 60_000, NOW), '1 дн. 2 ч');
  assert.equal(formatUptime(undefined, NOW), '');
});

await test('/status не врёт, когда сканирование идёт прямо сейчас', async () => {
  const p = await readyPoller({ runtime: { refreshing: true, error: null, keyword: SNAP.keyword } });
  p.store.pending.push(update(555, '/status', 611));
  await p.bot.pollOnce({ timeout: 0 });
  assert.match(p.store.sent[0].text, /идёт сканирование ЕИС/);
  assert.doesNotMatch(p.store.sent[0].text, /Следующее сканирование/);
});

await test('/list, /today и /refresh не показывают скрытых ИИ закупок — ни в шапке, ни в карточках', async () => {
  const hidden = {
    num: 'H1', object: 'Скрытая ИИ закупка', deadline: '14.12.2026', link: 'https://x/h1', price: 500,
    region: 'kostroma', regionTitle: 'Костромская область',
    ai: { relevant: false, confidence: 0.95, reason: 'не по теме', suggested: 'drop' },
    aiHiddenFrom: 'items',
  };
  const snap = {
    ...SNAP,
    matched: 4,
    ai: { enabled: true, mode: 'hide' },
    items: [...SNAP.items, hidden],
    hiddenByAi: [hidden],
  };
  const p = await readyPoller({ snapshot: snap, refresh: async () => ({ ok: true }) });
  const noHidden = batch => {
    const all = batch.map(m => m.text).join('\n') + '\n' + JSON.stringify(batch.map(m => m.replyMarkup));
    assert.doesNotMatch(all, /Скрытая ИИ закупка/, 'скрытая закупка не показана');
    assert.ok(!all.includes('ask:H1'), 'и её кнопки вопроса нет');
    assert.ok(!all.includes('https://x/h1'), 'и её ссылки нет');
  };

  let before = p.store.sent.length;
  p.store.pending.push(update(555, '/list', 1001));
  await p.bot.pollOnce({ timeout: 0 });
  let batch = p.store.sent.slice(before);
  assert.equal(batch.length, 5, 'шапка + 4 видимые карточки');
  assert.match(batch[0].text, /В списке 4 закупки/);
  assert.deepEqual(batch.slice(1).map(m => m.replyMarkup.inline_keyboard[0][0].callback_data), ['ask:A1', 'ask:A2', 'ask:A3', 'ask:A4']);
  assert.match(batch[1].text, /Ремонт дороги/);
  noHidden(batch);

  before = p.store.sent.length;
  p.store.pending.push(update(555, '/today', 1002));
  await p.bot.pollOnce({ timeout: 0 });
  batch = p.store.sent.slice(before);
  assert.equal(batch.length, 3, 'шапка + A1 и A2');
  assert.match(batch[0].text, /Закрывается сегодня или завтра: 2 закупки/);
  assert.match(batch[1].text, /Ремонт дороги/);
  assert.match(batch[2].text, /Ремонт моста/);
  noHidden(batch);

  before = p.store.sent.length;
  p.store.pending.push(update(555, '/refresh', 1003));
  await p.bot.pollOnce({ timeout: 0 });
  batch = p.store.sent.slice(before);
  // Ответ «сканирую» + шапка свежего списка + 4 карточки.
  assert.equal(batch.length, 6);
  assert.match(batch[0].text, /Сканирую ЕИС/);
  assert.match(batch[1].text, /Закупки сейчас/);
  assert.equal(batch[1].replyMarkup, null);
  assert.match(batch[2].text, /Ремонт дороги/);
  assert.deepEqual(batch.slice(2).map(m => m.replyMarkup.inline_keyboard[0][0].callback_data), ['ask:A1', 'ask:A2', 'ask:A3', 'ask:A4']);
  noHidden(batch.slice(1));
});
await test('/list и /status в полном ИИ-отборе скрывают «не наша» и показывают вердикт ИИ', async () => {
  const keep = {
    ...SNAP.items[0],
    ai: { relevant: true, confidence: 0.95, reason: 'ремонт дороги', suggested: 'keep', mode: 'full' },
  };
  const drop = {
    num: 'FH1', object: 'Скрытая полным отбором', deadline: '14.12.2026', link: 'https://x/fh1', price: 500,
    region: 'kostroma', regionTitle: 'Костромская область',
    ai: { relevant: false, confidence: 0.95, reason: 'не наш профиль', suggested: 'drop', mode: 'full' },
    aiHiddenFrom: 'items',
  };
  const snap = {
    ...SNAP,
    matched: 1,
    ai: {
      enabled: true, mode: 'full', checked: 5, candidates: 5, pending: 0, hidden: 1,
      counts: { items: { keep: 2, check: 2, drop: 1, unchecked: 0 }, review: { keep: 0, check: 0, drop: 0, unchecked: 0 } },
      visibleCounts: { items: { keep: 2, check: 2, drop: 0, unchecked: 0 }, review: { keep: 0, check: 0, drop: 0, unchecked: 0 } },
      hiddenCounts: { items: 1, review: 0 },
      errors: [],
    },
    items: [keep, drop],
    hiddenByAi: [drop],
  };
  const p = await readyPoller({ snapshot: snap });
  p.store.pending.push(update(555, '/list', 1004));
  await p.bot.pollOnce({ timeout: 0 });
  let text = p.store.sent.at(-1).text;
  assert.match(text, /Ремонт дороги/);
  assert.match(text, /ИИ: наша \(95%\) — ремонт дороги/);
  assert.doesNotMatch(text, /Скрытая полным отбором/);

  p.store.pending.push(update(555, '/status', 1005));
  await p.bot.pollOnce({ timeout: 0 });
  text = p.store.sent.at(-1).text;
  assert.match(text, /ИИ-отбор \(DeepSeek\): проверено 5 из 5 — наша 2 · проверить 2 · не наша 1; в списке 4\./);
  assert.match(text, /Скрытые «не наша» — в блоке «Скрыто ИИ» на странице\./);
});

await test('/refresh сканирует и присылает свежий список', async () => {
  const p = await readyPoller({});
  p.store.pending.push(update(555, '/refresh', 620));
  const r = await p.bot.pollOnce({ timeout: 0 });
  assert.equal(r.handled, 1);
  assert.equal(p.calls.refresh, 1);
  // Сначала «сканирую», потом шапка списка и 4 отдельные карточки закупок.
  assert.equal(p.store.sent.length, 6, '«сканирую» + шапка + 4 карточки');
  assert.match(p.store.sent[0].text, /Сканирую ЕИС/);
  assert.match(p.store.sent[1].text, /Закупки сейчас/);
  assert.equal(p.store.sent[1].replyMarkup, null);
  assert.deepEqual(p.store.sent.slice(2).map(m => m.replyMarkup.inline_keyboard[0][0].callback_data), ['ask:A1', 'ask:A2', 'ask:A3', 'ask:A4']);
  assert.equal(p.bot.status().stats.refresh, 1);
});

await test('пока идёт сканирование, /refresh отвечает «уже идёт» и второго не запускает', async () => {
  const p = await readyPoller({ runtime: { refreshing: true, error: null, keyword: SNAP.keyword } });
  p.store.pending.push(update(555, '/refresh', 630));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.refresh, 0, 'второе сканирование запускать нельзя');
  assert.equal(p.store.sent.length, 1);
  assert.match(p.store.sent[0].text, /уже идёт/);
});

await test('ошибка сканирования приходит в чат понятным текстом', async () => {
  const p = await readyPoller({ refresh: async () => ({ ok: false, error: 'ЕИС временно блокирует запросы' }) });
  p.store.pending.push(update(555, '/refresh', 640));
  await p.bot.pollOnce({ timeout: 0 });
  assert.match(p.store.sent[1].text, /Сканирование не удалось/);
  assert.match(p.store.sent[1].text, /блокирует/);
});

await test('/key без аргумента показывает текущий запрос и пример', async () => {
  const p = await readyPoller({});
  p.store.pending.push(update(555, '/key', 650));
  await p.bot.pollOnce({ timeout: 0 });
  assert.match(p.store.sent[0].text, /Поисковый запрос/);
  assert.match(p.store.sent[0].text, /ремонт автомобильных дорог/);
  assert.match(p.store.sent[0].text, /\/key ремонт тротуаров/);
  assert.match(p.store.sent[0].text, /\/topics/);
  assert.equal(p.calls.keywords.length, 0);
  assert.equal(p.calls.refresh, 0);
});

await test('/topics возвращает три темы, сразу сканирует и присылает список', async () => {
  const customSearch = {
    mode: 'custom', label: 'щебень', customQuery: 'щебень', detectedTopic: null,
    topics: ['custom'], searchKey: 'custom:щебень', queries: [{ topic: 'custom', query: 'щебень' }],
  };
  const p = await readyPoller({ runtime: { refreshing: false, error: null, keyword: 'щебень', search: customSearch } });
  p.store.pending.push(update(555, '/topics', 700));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.topics, 1);
  assert.equal(p.calls.refresh, 1);
  assert.match(p.store.sent[0].text, /Поиск по трём темам включён/);
  assert.match(p.store.sent[0].text, /Дороги, Благоустройство, Зимнее содержание/);
  assert.match(p.store.sent[0].text, /Зимнее содержание ищу только по г\. Кострома/);
  assert.match(p.store.sent[1].text, /Закупки сейчас/);
  assert.equal(p.bot.status().stats.topics, 1);
});

await test('/status при трёх темах показывает темы, области и разбивку по областям', async () => {
  const snap = {
    ...SNAP,
    keyword: TOPICS_SEARCH.label,
    search: TOPICS_SEARCH,
    counts: { regions: { kostroma: 1, yaroslavl: 2, ivanovo: 1 }, topics: { roads: 4, improvement: 0, winter: 0, custom: 0 } },
  };
  const p = await readyPoller({
    snapshot: snap,
    runtime: { refreshing: false, error: null, keyword: snap.keyword, search: TOPICS_SEARCH },
  });
  p.store.pending.push(update(555, '/status', 710));
  await p.bot.pollOnce({ timeout: 0 });
  const text = p.store.sent[0].text;
  assert.match(text, /Темы: Дороги, Благоустройство, Зимнее содержание/);
  assert.match(text, /Области: Костромская, Ярославская, Ивановская/);
  assert.match(text, /Зимнее содержание — только г\. Кострома \(дороги и территории\)/);
  assert.match(text, /По областям: Кострома 1 · Ярославль 2 · Иваново 1/);
});

await test('/key меняет запрос, сразу сканирует и присылает список', async () => {
  const p = await readyPoller({});
  p.store.pending.push(update(555, '/key   ремонт   тротуаров ', 660));
  await p.bot.pollOnce({ timeout: 0 });
  assert.deepEqual(p.calls.keywords, ['ремонт тротуаров']);
  assert.equal(p.calls.refresh, 1);
  assert.match(p.store.sent[0].text, /Запрос изменён/);
  assert.match(p.store.sent[0].text, /ремонт тротуаров/);
  assert.match(p.store.sent[1].text, /Закупки сейчас/);
  assert.equal(p.bot.status().stats.key, 1);
});

await test('слишком короткий запрос не запускает поиск', async () => {
  const p = await readyPoller({});
  p.store.pending.push(update(555, '/key а', 670));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.keywords.length, 0, 'запрос не должен сохраняться');
  assert.equal(p.calls.refresh, 0);
  assert.match(p.store.sent[0].text, /Слишком короткий/);
});

await test('/on и /off переключают уведомления', async () => {
  const p = await readyPoller({});
  p.store.pending.push(update(555, '/off', 680));
  await p.bot.pollOnce({ timeout: 0 });
  assert.deepEqual(p.calls.enabled, [false]);
  assert.match(p.store.sent[0].text, /Уведомления выключены/);
  p.store.pending.push(update(555, '/on', 681));
  await p.bot.pollOnce({ timeout: 0 });
  assert.deepEqual(p.calls.enabled, [false, true]);
  assert.match(p.store.sent[1].text, /Уведомления включены/);
  assert.equal(p.bot.status().stats.on, 1);
  assert.equal(p.bot.status().stats.off, 1);
});

await test('не удалось переключить уведомления — бот говорит почему', async () => {
  const p = await readyPoller({ setEnabled: async () => { throw new Error('Чат не выбран'); } });
  p.store.pending.push(update(555, '/on', 690));
  await p.bot.pollOnce({ timeout: 0 });
  assert.match(p.store.sent[0].text, /Не получилось/);
  assert.match(p.store.sent[0].text, /Чат не выбран/);
});

// ── /wake: пробуждение домашнего компьютера ────────────────────────────────────
await test('/wake и русские фразы распознаются, одно «включи» остаётся уведомлениями', () => {
  assert.equal(parseCommand('/wake').name, 'wake');
  assert.equal(parseCommand('/wake@kostroma_bot').name, 'wake');
  assert.equal(parseCommand('/разбуди').name, 'wake');
  assert.equal(parseCommand('Разбуди компьютер.').name, 'wake');
  assert.equal(parseCommand('подними комп').name, 'wake');
  assert.equal(parseCommand('включи компьютер').name, 'wake');
  assert.equal(parseCommand('включи').name, 'on');
  assert.equal(BOT_MENU.some(c => c.command === 'wake' && c.description.length >= 8), true);
});

await test('/wake в привязанном чате отправляет магический пакет и отвечает по-человечески', async () => {
  const p = await readyPoller({ wake: async () => ({ ok: true, detail: 'WoL sent to host: 40:16:7e:00:d7:20.', mac: '40:16:7e:00:d7:20' }) });
  p.store.pending.push(update(555, '/wake', 3001));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.wake, 1);
  assert.equal(p.store.sent.length, 1);
  assert.match(p.store.sent[0].text, /Бужу компьютер/);
  assert.match(p.store.sent[0].text, /отправил магический пакет Wake-on-LAN/);
  assert.equal(p.store.sent[0].text.includes('40:16:7e'), false, 'MAC в чат не выводим');
  assert.equal(validateTelegramHtml(p.store.sent[0].text).ok, true);
  assert.equal(p.bot.status().stats.wake, 1);
});

await test('/wake можно вызвать обычной фразой «подними комп»', async () => {
  const p = await readyPoller({ wake: async () => ({ ok: true }) });
  p.store.pending.push(update(555, 'Подними комп', 3002));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.wake, 1);
  assert.match(p.store.sent[0].text, /Бужу компьютер/);
});

await test('/wake из чужого чата не запускает пробуждение', async () => {
  const p = await readyPoller({ wake: async () => ({ ok: true }) });
  p.store.pending.push(update(999, '/wake', 3003));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.wake, 0);
  assert.equal(p.store.sent.length, 0);
  assert.equal(p.bot.status().stats.wake, 0);
  assert.equal(p.bot.status().stats.foreign, 1);
});

await test('/wake в личке владельца срабатывает, когда бот привязан к группе; остальные личные команды — нет', async () => {
  const OWNER = 5777205844;
  const GROUP = -5516571693;
  let allow = msg => msg.from && msg.from.id === OWNER && msg.chat && msg.chat.id === OWNER && msg.chat.type === 'private';
  const p = await readyPoller({ targetId: GROUP, wake: async () => ({ ok: true, detail: 'WoL sent' }), isPrivateWakeOwner: allow });
  p.store.pending.push(update(OWNER, '/wake', 3004, { from: { id: OWNER, is_bot: false, first_name: 'Павел' } }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.wake, 1);
  assert.equal(p.store.sent.length, 1);
  assert.equal(p.store.sent[0].chatId, OWNER, 'ответ должен прийти в личку владельца');
  assert.match(p.store.sent[0].text, /Бужу компьютер/);
  assert.equal(p.bot.status().stats.wake, 1);

  p.store.pending.push(update(OWNER, 'Разбуди компьютер.', 3005, { from: { id: OWNER, is_bot: false, first_name: 'Павел' } }));
  p.store.pending.push(update(OWNER, '/list', 3006, { from: { id: OWNER, is_bot: false, first_name: 'Павел' } }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.wake, 2, 'русская фраза в личке тоже будит');
  assert.equal(p.store.sent.length, 2, '/list в личке облако не обслуживает');
  assert.match(p.store.sent[1].text, /Бужу компьютер/);
  assert.equal(p.bot.status().stats.wake, 2);
  assert.equal(p.bot.status().stats.foreign, 1);
});

await test('/wake в группе «Закупки кострома» от владельца будит ПК и отвечает туда же', async () => {
  const OWNER = 5777205844;
  const GROUP = -5516571693;
  const p = await readyPoller({ targetId: GROUP, getOwnerIds: () => [OWNER], wake: async () => ({ ok: true }) });
  p.store.pending.push(update(GROUP, '/wake', 3010, { from: { id: OWNER, is_bot: false, first_name: 'Павел' } }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.wake, 1);
  assert.equal(p.store.sent.length, 1);
  assert.equal(p.store.sent[0].chatId, GROUP, 'ответ на /wake приходит в ту же группу');
  assert.match(p.store.sent[0].text, /Бужу компьютер/);
  assert.equal(p.bot.status().stats.wake, 1);
});

await test('/wake в группе от постороннего не будит ПК', async () => {
  const OWNER = 5777205844;
  const GROUP = -5516571693;
  const p = await readyPoller({ targetId: GROUP, getOwnerIds: () => [OWNER], wake: async () => ({ ok: true }) });
  p.store.pending.push(update(GROUP, '/wake', 3011, { from: { id: 999, is_bot: false, first_name: 'Чужой' } }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.wake, 0);
  assert.equal(p.store.sent.length, 1);
  assert.match(p.store.sent[0].text, /Только для владельца бота/);
  assert.equal(p.bot.status().stats.wake, 0);
});

await test('/wake в личке постороннего не запускает роутер', async () => {
  const OWNER = 5777205844;
  const GROUP = -5516571693;
  const p = await readyPoller({ targetId: GROUP, wake: async () => ({ ok: true }), isPrivateWakeOwner: msg => msg.from && msg.from.id === OWNER && msg.chat && msg.chat.id === OWNER && msg.chat.type === 'private' });
  p.store.pending.push(update(999, '/wake', 3007, { from: { id: 999, is_bot: false, first_name: 'Чужой' } }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.wake, 0);
  assert.equal(p.store.sent.length, 0);
  assert.equal(p.bot.status().stats.foreign, 1);
});

await test('/wake при ошибке роутера не падает и объясняет причину без секретов', async () => {
  for (const [code, phrase] of [
    ['auth_failed', /логин или пароль/],
    ['unavailable', /Не удалось связаться с роутером/],
    ['not_confirmed', /не подтвердил отправку/],
    ['bad_response', /неожиданный ответ/],
    ['too_often', /подождите несколько секунд/],
  ]) {
    const p = await readyPoller({ wake: async () => ({ ok: false, code, error: 'секретный пароль не должен попасть в чат' }) });
    p.store.pending.push(update(555, '/wake', 3100));
    await p.bot.pollOnce({ timeout: 0 });
    assert.match(p.store.sent[0].text, /Не удалось разбудить компьютер/);
    assert.match(p.store.sent[0].text, phrase);
    assert.equal(p.store.sent[0].text.includes('секретный пароль'), false);
    assert.equal(validateTelegramHtml(p.store.sent[0].text).ok, true);
  }
  // Даже неожиданное исключение не должно ронять цикл команд.
  const p = await readyPoller({ wake: async () => { throw new Error('внутренняя ошибка с паролем'); } });
  p.store.pending.push(update(555, '/wake', 3101));
  await p.bot.pollOnce({ timeout: 0 });
  assert.match(p.store.sent[0].text, /Не удалось разбудить компьютер/);
  assert.equal(p.store.sent[0].text.includes('паролем'), false);
});

await test('/wake без настроенного сервиса честно говорит, что команда не подключена', async () => {
  const p = await readyPoller({});
  p.store.pending.push(update(555, '/wake', 3200));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.wake, 0);
  assert.match(p.store.sent[0].text, /пока не подключена/);
  assert.equal(validateTelegramHtml(p.store.sent[0].text).ok, true);
});

await test('все ответы бота — валидный Telegram HTML со структурой и в пределах лимита', async () => {
  const p = await readyPoller({});
  const commands = [
    '/help', '/list', '/today', '/week', '/region', '/region Кострома', '/region Москва',
    '/status', '/key', '/key ремонт тротуаров', '/topics', '/on', '/off', '/refresh', '/wake', '/foo',
  ];
  let id = 3000;
  for (const cmd of commands) {
    p.store.pending.push(update(555, cmd, id++));
    await p.bot.pollOnce({ timeout: 0 });
  }
  assert.ok(p.store.sent.length >= commands.length, 'на каждую команду должен быть ответ');
  for (const m of p.store.sent) {
    const v = validateTelegramHtml(m.text);
    assert.ok(v.ok, 'невалидный HTML: ' + v.errors.join('; ') + ' :: ' + m.text.slice(0, 120));
    assert.ok(m.text.length <= 4096, 'сообщение длиннее лимита: ' + m.text.length);
    assert.match(m.text, /<b>/, 'нет жирного заголовка/подписи');
    assert.match(m.text, /<i>|<blockquote>/, 'нет курсива/цитаты');
  }
});


// ── /shutdown: выключение ПК ────────────────────────────────────────────────
await test('/shutdown и русские фразы распознаются, а однословное «выключи» остаётся уведомлениями', () => {
  for (const text of ['/shutdown', '/offpc', '/poweroff', 'Выключи компьютер.', 'выключи комп', 'отключи пк', 'выключить компьютер']) {
    const p = parseCommand(text);
    assert.ok(p, text + ' должна быть командой');
    assert.equal(p.name, 'shutdown', text);
  }
  assert.equal(parseCommand('/off').name, 'off');
  assert.equal(parseCommand('выключи').name, 'off', 'однословное «выключи» — это уведомления');
  assert.equal(parseCommand('выключи уведомления').name, 'off');
});

await test('/shutdown в личке владельца ставит команду выключения и отвечает по-человечески', async () => {
  const OWNER = 5777205844;
  const GROUP = -5516571693;
  const allow = msg => msg.from && msg.from.id === OWNER && msg.chat && msg.chat.id === OWNER && msg.chat.type === 'private';
  const p = await readyPoller({ targetId: GROUP, shutdown: async () => ({ ok: true }), isPrivateWakeOwner: allow });
  p.store.pending.push(update(OWNER, '/shutdown', 4001, { from: { id: OWNER, is_bot: false, first_name: 'Павел' } }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.shutdown, 1);
  assert.equal(p.store.sent.length, 1);
  assert.equal(p.store.sent[0].chatId, OWNER);
  assert.match(p.store.sent[0].text, /Выключаю компьютер/);
  assert.equal(p.bot.status().stats.shutdown, 1);
  assert.equal(validateTelegramHtml(p.store.sent[0].text).ok, true);

  p.store.pending.push(update(OWNER, 'Выключи компьютер', 4002, { from: { id: OWNER, is_bot: false, first_name: 'Павел' } }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.shutdown, 2, 'русская фраза в личке тоже выключает');
});

await test('/shutdown в личке постороннего не выключает ПК', async () => {
  const OWNER = 5777205844;
  const GROUP = -5516571693;
  const p = await readyPoller({ targetId: GROUP, shutdown: async () => ({ ok: true }), isPrivateWakeOwner: msg => msg.from && msg.from.id === OWNER && msg.chat && msg.chat.id === OWNER });
  p.store.pending.push(update(999, '/shutdown', 4003, { from: { id: 999, is_bot: false, first_name: 'Чужой' } }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.shutdown, 0);
  assert.equal(p.store.sent.length, 0);
  assert.equal(p.bot.status().stats.foreign, 1);
});

await test('/shutdown в группе «Закупки кострома» от владельца выключает ПК и отвечает туда же', async () => {
  const OWNER = 5777205844;
  const GROUP = -5516571693;
  const p = await readyPoller({ targetId: GROUP, getOwnerIds: () => [OWNER], shutdown: async () => ({ ok: true }) });
  p.store.pending.push(update(GROUP, '/shutdown', 4004, { from: { id: OWNER, is_bot: false, first_name: 'Павел' }, chat: { id: GROUP, type: 'supergroup', title: 'Закупки кострома' } }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.shutdown, 1, 'в группе уведомлений владелец может выключить ПК');
  assert.equal(p.store.sent.length, 1);
  assert.equal(p.store.sent[0].chatId, GROUP, 'ответ приходит в ту же группу');
  assert.match(p.store.sent[0].text, /Выключаю компьютер/);
  assert.equal(p.bot.status().stats.shutdown, 1);
  assert.equal(validateTelegramHtml(p.store.sent[0].text).ok, true);
});

await test('/shutdown в группе от постороннего не выключает ПК', async () => {
  const OWNER = 5777205844;
  const GROUP = -5516571693;
  const p = await readyPoller({ targetId: GROUP, getOwnerIds: () => [OWNER], shutdown: async () => ({ ok: true }) });
  p.store.pending.push(update(GROUP, '/shutdown', 4004, { from: { id: 999, is_bot: false, first_name: 'Чужой' } }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.shutdown, 0, 'посторонний не должен выключать ПК');
  assert.equal(p.store.sent.length, 1);
  assert.equal(p.store.sent[0].chatId, GROUP);
  assert.match(p.store.sent[0].text, /Только для владельца бота/);
  assert.equal(p.bot.status().stats.shutdown, 0);
});

await test('/shutdown объясняет, почему не получилось', async () => {
  const OWNER = 5777205844;
  const GROUP = -5516571693;
  const owner = { from: { id: OWNER, is_bot: false, first_name: 'Павел' } };
  const allow = msg => msg.from && msg.from.id === OWNER && msg.chat && msg.chat.id === OWNER && msg.chat.type === 'private';
  const p = await readyPoller({ targetId: GROUP, shutdown: async () => ({ ok: false, code: 'offline' }), isPrivateWakeOwner: allow });
  p.store.pending.push(update(OWNER, '/shutdown', 4005, owner));
  await p.bot.pollOnce({ timeout: 0 });
  assert.match(p.store.sent[0].text, /уже выключен или DSH/);
  assert.equal(validateTelegramHtml(p.store.sent[0].text).ok, true);
  const q = await readyPoller({ targetId: GROUP, isPrivateWakeOwner: allow });
  q.store.pending.push(update(OWNER, '/shutdown', 4006, owner));
  await q.bot.pollOnce({ timeout: 0 });
  assert.match(q.store.sent[0].text, /пока не подключена/);
  const r = await readyPoller({ targetId: GROUP, shutdown: async () => { throw new Error('сбой'); }, isPrivateWakeOwner: allow });
  r.store.pending.push(update(OWNER, '/shutdown', 4007, owner));
  await r.bot.pollOnce({ timeout: 0 });
  assert.match(r.store.sent[0].text, /Не удалось выключить компьютер/);
});

await test('справка и незнакомая команда рассказывают про /shutdown', () => {
  assert.match(buildHelpMessage({}).text, /\/shutdown/);
  assert.match(buildUnknownCommandMessage().text, /\/shutdown/);
});

// ── кнопка «Задать вопрос по закупке» ──────────────────────────────────────────
const ASK_OWNER = 5777205844;
const ASK_GROUP = -5516571693;
function askCallbackUpdate({ from = ASK_OWNER, chatId = ASK_GROUP, data = 'ask:A3', callbackId = 'ask-cb' } = {}) {
  seq += 1;
  const id = 1000 + seq;
  return {
    update_id: id,
    callback_query: {
      id: callbackId,
      from: { id: from, is_bot: false, first_name: 'Павел', username: 'owner' },
      message: { message_id: id, date: Math.floor(NOW / 1000), chat: { id: chatId, type: chatId > 0 ? 'private' : 'group', title: 'Закупки кострома' }, text: 'Новая закупка' },
      data,
    },
  };
}

await test('кнопка «Задать вопрос» присылает в тот же чат приглашение с номером и закупкой', async () => {
  const p = await readyPoller({ targetId: ASK_GROUP, getOwnerIds: () => [ASK_OWNER] });
  p.store.pending.push(askCallbackUpdate({ data: 'ask:A3', callbackId: 'ask1' }));
  const r = await p.bot.pollOnce({ timeout: 0 });
  assert.equal(r.handled, 1);
  assert.equal(p.store.answers.length, 1);
  assert.equal(p.store.answers[0].callbackQueryId, 'ask1');
  assert.match(p.store.answers[0].text, /ответом на сообщение/);
  assert.equal(p.store.sent.length, 1);
  assert.equal(p.store.sent[0].chatId, ASK_GROUP, 'приглашение — в тот же чат, где нажали кнопку');
  assert.ok(p.store.sent[0].text.startsWith('<b>Вопрос по закупке № A3</b>\n<b>Объект</b>'), 'заголовок с номером написан полностью одной строкой');
  assert.doesNotMatch(p.store.sent[0].text, /💬 Вопрос по закупке/);
  assert.match(p.store.sent[0].text, /Ремонт тротуара/);
  assert.match(p.store.sent[0].text, /@owner, напишите/);
  assert.match(p.store.sent[0].text, /ответом на это сообщение/);
  assert.deepEqual(p.store.sent[0].replyMarkup, { force_reply: true, selective: true, input_field_placeholder: 'Ваш вопрос по закупке…' });
  assert.ok(validateTelegramHtml(p.store.sent[0].text).ok);
  assert.equal(p.bot.status().stats.question, 1);
  assert.ok(p.alerts.records.some(x => x.kind === 'ask' && x.data.num === 'A3' && x.data.chat === String(ASK_GROUP)));
});

await test('кнопка вопроса: постороннему в группе приглашение не отправляется', async () => {
  const p = await readyPoller({ targetId: ASK_GROUP, getOwnerIds: () => [ASK_OWNER] });
  p.store.pending.push(askCallbackUpdate({ from: 999, data: 'ask:A3', callbackId: 'ask2' }));
  const r = await p.bot.pollOnce({ timeout: 0 });
  assert.equal(r.handled, 1);
  assert.equal(p.store.sent.length, 0);
  assert.equal(p.store.answers.length, 1);
  assert.match(p.store.answers[0].text, /владелец/);
});

await test('старая кнопка: закупки уже нет в снимке — приглашение всё равно с номером', async () => {
  const p = await readyPoller({ targetId: ASK_GROUP });
  p.store.pending.push(askCallbackUpdate({ data: 'ask:0171200001926009999', callbackId: 'ask3' }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.store.sent.length, 1);
  assert.ok(p.store.sent[0].text.startsWith('<b>Вопрос по закупке № 0171200001926009999</b>\n'), 'номер в первой строке, даже если закупки уже нет в снимке');
  assert.doesNotMatch(p.store.sent[0].text, /<b>Объект<\/b>/);
  assert.match(p.store.sent[0].text, /ответом на это сообщение/);
  assert.equal(p.bot.status().stats.question, 1);
});

await test('ответ на приглашение — вопрос, а не команда, даже если начинается со слова «сегодня»', async () => {
  const p = await readyPoller({ targetId: ASK_GROUP });
  const prompt = { message_id: 700, date: Math.floor(NOW / 1000), from: { id: 123456789, is_bot: true, first_name: 'Закупки Костромы' }, chat: { id: ASK_GROUP, type: 'group' }, text: '💬 Вопрос по закупке\n№ закупки: A3\n@owner, напишите, что хотите узнать по этой закупке, ответом на это сообщение — я разберу её и отвечу здесь же.' };
  const question = update(ASK_GROUP, 'Сегодня какие сроки поставки?', 5000, { reply_to_message: prompt, from: { id: ASK_OWNER, is_bot: false, first_name: 'Павел' } });
  p.store.pending.push(question);
  const r = await p.bot.pollOnce({ timeout: 0 });
  assert.equal(r.handled, 0, 'облачный бот не должен выполнять /today вместо ответа на вопрос');
  assert.equal(p.store.sent.length, 0);
});

// ── карточка «Компьютер»: /pc и кнопки в Telegram ──────────────────────────────
const PC_OWNER = 5777205844;
const PC_GROUP = -1005688913268;
function pcCallbackUpdate({ from = PC_OWNER, chatId = PC_GROUP, type = 'supergroup', data = 'pc:show', callbackId = 'pc-cb' } = {}) {
  seq += 1;
  const id = 1000 + seq;
  return {
    update_id: id,
    callback_query: {
      id: callbackId,
      from: { id: from, is_bot: false, first_name: 'Павел' },
      message: { message_id: 4242, date: Math.floor(NOW / 1000), chat: { id: chatId, type, title: 'Закупки кострома' }, text: 'Компьютер' },
      data,
    },
  };
}
const pcViews = {
  online: { status: 'online', online: true, configured: true, lastSeenAt: new Date(NOW).toISOString(), lastWakeAt: null },
  offline: { status: 'offline', online: false, configured: true, lastSeenAt: new Date(NOW - 120000).toISOString(), lastWakeAt: null },
  waking: { status: 'waking', online: false, configured: true, lastSeenAt: new Date(NOW - 120000).toISOString(), lastWakeAt: new Date(NOW).toISOString() },
  shutting_down: { status: 'shutting_down', online: true, configured: true, lastSeenAt: new Date(NOW).toISOString(), lastWakeAt: null },
  unknown: { status: 'unknown', online: false, configured: true, lastSeenAt: null, lastWakeAt: null },
  notConfigured: { status: 'offline', online: false, configured: false, lastSeenAt: null, lastWakeAt: null },
};
const buttonRows = msg => (msg && msg.replyMarkup && Array.isArray(msg.replyMarkup.inline_keyboard)) ? msg.replyMarkup.inline_keyboard : [];

await test('/pc и точные фразы распознаются; /wake и /shutdown не перехвачены', () => {
  assert.equal(parseCommand('/pc').name, 'pc');
  assert.equal(parseCommand('/pc@kostroma_zakupki_bot').name, 'pc');
  assert.equal(parseCommand('мой компьютер').name, 'pc');
  assert.equal(parseCommand('Состояние компьютера').name, 'pc');
  assert.equal(parseCommand('статус компьютера').name, 'pc');
  assert.equal(parseCommand('включи компьютер').name, 'wake', 'фраза включения по-прежнему будит ПК');
  assert.equal(parseCommand('выключи компьютер').name, 'shutdown');
  assert.equal(parseCommand('просто сообщение про компьютер'), null, 'обычная переписка не команда');
  assert.equal(BOT_MENU.some(c => c.command === 'pc' && c.description.length >= 8), true);
  assert.equal(parsePcCallbackData('pc:show'), 'show');
  assert.equal(parsePcCallbackData('pc:wake'), 'wake');
  assert.equal(parsePcCallbackData('pc:off'), 'shutdown');
  assert.equal(parsePcCallbackData('pc:evil'), null);
  assert.equal(parsePcCallbackData(null), null);
});

await test('/pc присылает карточку «Компьютер включён» с кнопкой выключить в чат закупок', async () => {
  const p = await readyPoller({ targetId: PC_GROUP, getOwnerIds: () => [PC_OWNER], getPcStatus: () => pcViews.online });
  p.store.sent.length = 0;
  p.store.pending.push(update(PC_GROUP, '/pc', 6001, { from: { id: PC_OWNER, is_bot: false, first_name: 'Павел' }, chat: { id: PC_GROUP, type: 'supergroup', title: 'Закупки кострома' } }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.store.sent.length, 1);
  const m = p.store.sent[0];
  assert.equal(m.chatId, PC_GROUP);
  assert.match(m.text, /🟢 <b>Компьютер включён<\/b>/);
  assert.match(m.text, /DSH на связи/);
  assert.match(m.text, /Обновлено в \d\d:\d\d МСК/);
  assert.deepEqual(buttonRows(m), [[{ text: '⏻ Выключить компьютер', callback_data: 'pc:off' }]]);
  assert.equal(validateTelegramHtml(m.text).ok, true);
  assert.equal(p.bot.status().stats.pc, 1);
});

await test('/pc при офлайне показывает красную карточку с кнопкой «Включить компьютер»', async () => {
  const p = await readyPoller({ targetId: 555, getPcStatus: () => pcViews.offline });
  p.store.sent.length = 0;
  p.store.pending.push(update(555, '/pc', 6002));
  await p.bot.pollOnce({ timeout: 0 });
  const m = p.store.sent[0];
  assert.match(m.text, /🔴 <b>Компьютер выключен<\/b>/);
  assert.deepEqual(buttonRows(m), [[{ text: '▶️ Включить компьютер', callback_data: 'pc:wake' }]]);
  assert.equal(validateTelegramHtml(m.text).ok, true);
});

await test('/pc в личке владельца, когда бот привязан к группе, показывает карточку; постороннему — ничего', async () => {
  const allow = msg => msg.from && msg.from.id === PC_OWNER && msg.chat && msg.chat.id === PC_OWNER && msg.chat.type === 'private';
  const p = await readyPoller({ targetId: PC_GROUP, getOwnerIds: () => [PC_OWNER], getPcStatus: () => pcViews.offline, isPrivateWakeOwner: allow });
  p.store.sent.length = 0;
  p.store.pending.push(update(PC_OWNER, '/pc', 6003, { from: { id: PC_OWNER, is_bot: false, first_name: 'Павел' } }));
  p.store.pending.push(update(999, '/pc', 6004, { from: { id: 999, is_bot: false, first_name: 'Чужой' } }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.store.sent.length, 1, 'ответ только владельцу');
  assert.equal(p.store.sent[0].chatId, PC_OWNER);
  assert.match(p.store.sent[0].text, /Компьютер выключен/);
  assert.equal(buttonRows(p.store.sent[0])[0][0].callback_data, 'pc:wake');
  assert.equal(p.bot.status().stats.foreign, 1);
});

await test('/list, /today, /week и /region показывают кнопку «🖥 Компьютер» под списком закупок', async () => {
  const p = await readyPoller({ targetId: 555, getPcStatus: () => pcViews.offline });
  let cmdId = 6100;
  for (const cmd of ['/list', '/today', '/week', '/region']) {
    p.store.sent.length = 0;
    p.store.pending.push(update(555, cmd, ++cmdId));
    await p.bot.pollOnce({ timeout: 0 });
    const last = p.store.sent[p.store.sent.length - 1];
    const rows = buttonRows(last);
    assert.deepEqual(rows[rows.length - 1], [{ text: '🖥 Компьютер', callback_data: 'pc:show' }], 'у ' + cmd + ' должна быть кнопка компьютера');
    assert.ok(rows.some(row => row.some(b => String(b.callback_data || '').startsWith('reg:'))), 'кнопки областей остались');
  }
  // Без getPcStatus (старые тесты / локальный запуск без настройки) клавиатура прежняя.
  const plain = await readyPoller({ targetId: 555 });
  plain.store.sent.length = 0;
  plain.store.pending.push(update(555, '/list', 6190));
  await plain.bot.pollOnce({ timeout: 0 });
  assert.equal(buttonRows(plain.store.sent[plain.store.sent.length - 1]).some(row => row.some(b => b.callback_data === 'pc:show')), false);
});

await test('кнопка «🖥 Компьютер» под списком (pc:show): свежая карточка в тот же чат, может нажать любой участник', async () => {
  const p = await readyPoller({ targetId: PC_GROUP, getOwnerIds: () => [PC_OWNER], getPcStatus: () => pcViews.offline });
  p.store.pending.push(pcCallbackUpdate({ from: 999, chatId: PC_GROUP, data: 'pc:show', callbackId: 'pcshow1' }));
  const r = await p.bot.pollOnce({ timeout: 0 });
  assert.equal(r.handled, 1);
  assert.equal(p.store.sent.length, 1);
  assert.equal(p.store.sent[0].chatId, PC_GROUP);
  assert.match(p.store.sent[0].text, /Компьютер выключен/);
  assert.equal(buttonRows(p.store.sent[0])[0][0].callback_data, 'pc:wake');
  assert.match(p.store.answers[0].text, /Показываю состояние компьютера/);
  assert.equal(p.bot.status().stats.pc, 1);
});

await test('кнопка «Включить компьютер» в группе: владелец будит ПК, посторонний получает отказ', async () => {
  const p = await readyPoller({ targetId: PC_GROUP, getOwnerIds: () => [PC_OWNER], getPcStatus: () => pcViews.offline, wake: async () => ({ ok: true }) });
  p.store.pending.push(pcCallbackUpdate({ from: 999, chatId: PC_GROUP, data: 'pc:wake', callbackId: 'pcwake-denied' }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.wake, 0, 'посторонний не должен будить ПК');
  assert.equal(p.store.sent.length, 0);
  assert.equal(p.store.answers.length, 1);
  assert.match(p.store.answers[0].text, /только владелец бота/);
  assert.equal(p.bot.status().stats.wake, 0);

  p.store.answers.length = 0;
  p.store.pending.push(pcCallbackUpdate({ from: PC_OWNER, chatId: PC_GROUP, data: 'pc:wake', callbackId: 'pcwake-owner' }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.wake, 1);
  assert.match(p.store.answers[0].text, /Бужу компьютер/);
  assert.equal(p.store.answers[0].callbackQueryId, 'pcwake-owner');
  assert.equal(p.store.sent.length, 0, 'успешное пробуждение не засоряет чат: статус обновится в закреплённой карточке');
  assert.equal(p.bot.status().stats.wake, 1);
});

await test('кнопка «Включить компьютер»: уже включён или уже пробуждается — роутер не вызывается', async () => {
  const online = await readyPoller({ targetId: PC_GROUP, getOwnerIds: () => [PC_OWNER], getPcStatus: () => pcViews.online, wake: async () => ({ ok: true }) });
  online.store.pending.push(pcCallbackUpdate({ from: PC_OWNER, data: 'pc:wake', callbackId: 'pcw-on' }));
  await online.bot.pollOnce({ timeout: 0 });
  assert.equal(online.calls.wake, 0);
  assert.match(online.store.answers[0].text, /уже включён/);

  const waking = await readyPoller({ targetId: PC_GROUP, getOwnerIds: () => [PC_OWNER], getPcStatus: () => pcViews.waking, wake: async () => ({ ok: true }) });
  waking.store.pending.push(pcCallbackUpdate({ from: PC_OWNER, data: 'pc:wake', callbackId: 'pcw-waking' }));
  await waking.bot.pollOnce({ timeout: 0 });
  assert.equal(waking.calls.wake, 0);
  assert.match(waking.store.answers[0].text, /уже пробуждается/);
});

await test('кнопка «Разбудить ещё раз»: после паузы, пока ПК ещё не на связи, отправляет новый сигнал', async () => {
  const retryView = { ...pcViews.waking, lastWakeAt: new Date(NOW - WAKE_RETRY_AFTER_MS - 1).toISOString() };
  const p = await readyPoller({ targetId: PC_GROUP, getOwnerIds: () => [PC_OWNER], getPcStatus: () => retryView, wake: async () => ({ ok: true }) });
  p.store.pending.push(pcCallbackUpdate({ from: PC_OWNER, data: 'pc:wake', callbackId: 'pcw-retry' }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.wake, 1);
  assert.match(p.store.answers[0].text, /Бужу компьютер/);
  assert.equal(p.store.sent.length, 0, 'успешный повтор не засоряет чат');
  assert.equal(p.bot.status().stats.wake, 1);
  assert.equal(validateTelegramHtml(p.store.answers[0].text || '').ok, true);
});

await test('ошибка роутера при нажатии кнопки: всплывающая подсказка и понятное сообщение без секретов', async () => {
  const p = await readyPoller({ targetId: PC_GROUP, getOwnerIds: () => [PC_OWNER], getPcStatus: () => pcViews.offline, wake: async () => ({ ok: false, code: 'auth_failed', error: 'секрет' }) });
  p.store.pending.push(pcCallbackUpdate({ from: PC_OWNER, data: 'pc:wake', callbackId: 'pcw-err' }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.match(p.store.answers[0].text, /Бужу компьютер/);
  assert.equal(p.store.sent.length, 1);
  assert.match(p.store.sent[0].text, /Не удалось разбудить компьютер/);
  assert.match(p.store.sent[0].text, /логин или пароль/);
  assert.equal(p.store.sent[0].text.includes('секрет'), false);
  assert.equal(validateTelegramHtml(p.store.sent[0].text).ok, true);
});

await test('кнопка «Выключить компьютер» (pc:off): владелец выключает ПК, посторонний — отказ', async () => {
  const p = await readyPoller({ targetId: PC_GROUP, getOwnerIds: () => [PC_OWNER], getPcStatus: () => pcViews.online, shutdown: async () => ({ ok: true }) });
  p.store.pending.push(pcCallbackUpdate({ from: 999, chatId: PC_GROUP, data: 'pc:off', callbackId: 'pcoff-denied' }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.shutdown, 0);
  assert.match(p.store.answers[0].text, /только владелец бота/);
  assert.equal(p.store.sent.length, 0);

  p.store.answers.length = 0;
  p.store.pending.push(pcCallbackUpdate({ from: PC_OWNER, chatId: PC_GROUP, data: 'pc:off', callbackId: 'pcoff-owner' }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.shutdown, 1);
  assert.match(p.store.answers[0].text, /Выключаю компьютер/);
  assert.equal(p.store.sent.length, 0, 'успешное выключение не спамит: карточка станет красной «Выключаю…»');
  assert.equal(p.bot.status().stats.shutdown, 1);

  const q = await readyPoller({ targetId: PC_GROUP, getOwnerIds: () => [PC_OWNER], getPcStatus: () => pcViews.offline, shutdown: async () => ({ ok: false, code: 'offline' }) });
  q.store.pending.push(pcCallbackUpdate({ from: PC_OWNER, chatId: PC_GROUP, data: 'pc:off', callbackId: 'pcoff-fail' }));
  await q.bot.pollOnce({ timeout: 0 });
  assert.match(q.store.answers[0].text, /Не удалось выключить компьютер/);
  assert.equal(q.store.sent.length, 1);
  assert.match(q.store.sent[0].text, /уже выключен или DSH/);
  assert.equal(validateTelegramHtml(q.store.sent[0].text).ok, true);
});

await test('кнопки карточки работают в личке владельца, когда бот привязан к группе; чужая личка — отказ', async () => {
  const p = await readyPoller({ targetId: PC_GROUP, getOwnerIds: () => [PC_OWNER], getPcStatus: () => pcViews.online, shutdown: async () => ({ ok: true }), wake: async () => ({ ok: true }) });
  p.store.pending.push(pcCallbackUpdate({ from: PC_OWNER, chatId: PC_OWNER, type: 'private', data: 'pc:off', callbackId: 'pcdm-off' }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.shutdown, 1, 'в личке владельца кнопка выключает ПК');
  assert.match(p.store.answers[0].text, /Выключаю компьютер/);

  p.store.answers.length = 0;
  p.store.pending.push(pcCallbackUpdate({ from: 999, chatId: 999, type: 'private', data: 'pc:wake', callbackId: 'pcdm-stranger' }));
  await p.bot.pollOnce({ timeout: 0 });
  assert.equal(p.calls.wake, 0);
  assert.match(p.store.answers[0].text, /Это личный бот/);
  assert.equal(p.bot.status().stats.foreign, 1);
});

await test('/wake при уже включённом или уже пробуждающемся ПК честно говорит об этом', async () => {
  const on = await readyPoller({ wake: async () => ({ ok: true, alreadyOnline: true }) });
  on.store.pending.push(update(555, '/wake', 6201));
  await on.bot.pollOnce({ timeout: 0 });
  assert.match(on.store.sent[0].text, /Компьютер уже включён/);
  assert.match(on.store.sent[0].text, /будить не нужно/);
  assert.equal(validateTelegramHtml(on.store.sent[0].text).ok, true);
  const waking = await readyPoller({ wake: async () => ({ ok: true, alreadyWaking: true }) });
  waking.store.pending.push(update(555, '/wake', 6202));
  await waking.bot.pollOnce({ timeout: 0 });
  assert.match(waking.store.sent[0].text, /Компьютер уже пробуждается/);
  assert.match(waking.store.sent[0].text, /повторно роутер не дёргаю/);
  assert.equal(validateTelegramHtml(waking.store.sent[0].text).ok, true);
});

await test('/pc без данных о состоянии и справка: карточка «состояние неизвестно», /pc в подсказках', async () => {
  const p = await readyPoller({});
  p.store.sent.length = 0;
  p.store.pending.push(update(555, '/pc', 6301));
  await p.bot.pollOnce({ timeout: 0 });
  assert.match(p.store.sent[0].text, /состояние неизвестно/);
  assert.deepEqual(buttonRows(p.store.sent[0]), [], 'без настроенного состояния кнопок нет');
  assert.equal(validateTelegramHtml(p.store.sent[0].text).ok, true);
  assert.match(buildHelpMessage({}).text, /\/pc/);
  assert.match(buildUnknownCommandMessage().text, /\/pc/);
});

// ── итог ──────────────────────────────────────────────────────────────────────
if (failed) {
  console.log(`\nПРОВАЛЕНО: ${failed} из ${passed + failed}`);
  process.exit(1);
}
console.log(`\nOK: ${passed} проверок команд в Telegram`);
