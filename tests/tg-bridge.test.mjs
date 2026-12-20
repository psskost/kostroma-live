// Единый Telegram-контур «Закупки Костромы» + DSH: офлайн-проверка маршрутизации
// входящих событий через виртуальный getUpdates. Настоящий Telegram не нужен.
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { createTelegramRelay, RELAY_PATH, RELAY_PLACEHOLDER_TOKEN } from '../lib/tg-relay.mjs';
import { BotCommands } from '../lib/commands.mjs';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ok   ' + name);
  } catch (e) {
    failed++;
    console.log('  FAIL ' + name + '\n       ' + (e && e.stack ? e.stack.split('\n').slice(0, 6).join('\n       ') : e));
  }
}

const SECRET = crypto.randomBytes(48).toString('base64url');
const CLOUD_TOKEN = '555000111:AAFakeKostromaCloudBotToken_offline_only_0123456789';
const ALLOWED = 5777205844;
const OTHER = 111222333;
// Облачный бот привязан к группе уведомлений; владелец пишет ему и в личку.
const GROUP = -5516571693;
const relay = createTelegramRelay({
  env: { DSH_TG_RELAY_SECRET: SECRET },
  apiOrigin: 'http://127.0.0.1:1',
  getBotToken: () => CLOUD_TOKEN,
  getAllowedUserIds: () => [ALLOWED],
  getBotChatId: () => GROUP,
  getBotUsername: () => 'kostroma_zakupki_bot',
});

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}
const server = http.createServer(async (req, res) => {
  try {
    if (!(await relay.handle(req, res, new URL(req.url, 'http://127.0.0.1')))) { res.writeHead(418); res.end(); }
  } catch (e) {
    if (!res.headersSent) res.writeHead(500);
    if (!res.writableEnded) res.end('handler failure: ' + e.message);
  }
});
const port = await listen(server);
const publicPath = RELAY_PATH + '/' + SECRET;

function request(path, { method = 'POST', body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(body === undefined ? '' : String(body));
    const req = http.request({ host: '127.0.0.1', port, path, method, headers: payload.length ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {} }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(payload.length ? payload : undefined);
  });
}

let realUpdateId = 500000;
function message(text, { from = ALLOWED, chatId = GROUP, caption = false, isBot = false } = {}) {
  const id = ++realUpdateId;
  const msg = { message_id: id, from: { id: from, is_bot: isBot, first_name: 'Test' }, chat: { id: chatId, type: chatId === from ? 'private' : 'supergroup' }, date: 1797660000 };
  if (caption) msg.caption = text; else if (text !== undefined) msg.text = text;
  return { update_id: id, message: msg };
}
function callback(data, { from = ALLOWED, chatId = GROUP } = {}) {
  return {
    update_id: ++realUpdateId,
    callback_query: { id: 'cb-' + realUpdateId, from: { id: from, is_bot: false }, chat_instance: 'test', data, message: { message_id: 10, chat: { id: chatId, type: chatId === from ? 'private' : 'supergroup' } } },
  };
}

async function getUpdates({ offset = 0, timeout = 0, limit = 100 } = {}) {
  const r = await request(publicPath + '/bot' + RELAY_PLACEHOLDER_TOKEN + '/getUpdates', {
    method: 'POST', body: JSON.stringify({ offset, timeout, limit }),
  });
  assert.equal(r.status, 200);
  const data = JSON.parse(r.body);
  assert.equal(data.ok, true);
  return data.result;
}
async function drain() {
  // Служебный сброс очереди между тестами: следующий вызов с offset=0 снова видит только новые события.
  const r = await request(publicPath + '/bot' + RELAY_PLACEHOLDER_TOKEN + '/getUpdates', { method: 'POST', body: '{"offset":9007199254740000,"timeout":0}' });
  assert.equal(r.status, 200);
}

try {
  await drain();

  await test('команды закупочного бота остаются только у него, обычные сообщения уходят DSH', async () => {
    const reserved = [
      message('/list'), message('/today@kostroma_zakupki_bot'), message('/help'), message('/wake'),
      message('статус'), message('обнови'), message('разбуди компьютер'), message('покажи', { caption: true }),
    ];
    // Последнее сообщение не команда — проверим отдельно ниже, здесь только резерв.
    reserved.pop();
    for (const u of reserved) {
      assert.equal(relay.shouldBotCommandsHandle(u), true, 'облако должно видеть ' + JSON.stringify(u.message.text));
      assert.equal(relay.publish([u]), 0, 'DSH не должен получать ' + JSON.stringify(u.message.text));
    }
    const reservedCaption = message('/refresh', { caption: true });
    assert.equal(relay.shouldBotCommandsHandle(reservedCaption), true);
    assert.equal(relay.publish([reservedCaption]), 0);
    assert.deepEqual(await getUpdates({ timeout: 0 }), []);

    const plain = message('Привет! Посмотри, пожалуйста, курс доллара');
    assert.equal(relay.shouldBotCommandsHandle(plain), false, 'разговорный текст — только DSH, облако его не обрабатывает');
    assert.equal(relay.publish([plain]), 1);
    const got = await getUpdates({ offset: 0, timeout: 0 });
    assert.equal(got.length, 1);
    assert.equal(got[0].message.text, plain.message.text);
    assert.notEqual(got[0].update_id, plain.update_id, 'у шлюза собственное пространство update_id');
    assert.equal(Number.isSafeInteger(got[0].update_id), true);
    assert.equal(got[0].update_id > 39560864, true);
    assert.deepEqual(await getUpdates({ offset: got[0].update_id + 1, timeout: 0 }), []);
  });

  await test('обычная личка владельца уходит DSH, даже команды /list, /help и кнопки областей', async () => {
    await drain();
    const personal = [
      message('/list', { chatId: ALLOWED }),
      message('/help', { chatId: ALLOWED }),
      message('/status', { chatId: ALLOWED }),
      message('просто вопрос', { chatId: ALLOWED }),
      callback('reg:list:all', { chatId: ALLOWED }),
    ];
    for (const u of personal) assert.equal(relay.shouldBotCommandsHandle(u), false);
    assert.equal(relay.publish(personal), personal.length);
    const got = await getUpdates({ timeout: 0 });
    assert.equal(got.length, personal.length);
    assert.equal(got[0].message.text, '/list');
    assert.equal(got[3].message.text, 'просто вопрос');
    assert.equal(got[4].callback_query.data, 'reg:list:all');
    await getUpdates({ offset: got[got.length - 1].update_id + 1, timeout: 0 });
  });

  await test('личный /wake владельца уходит облачному боту, а не спящему DSH', async () => {
    await drain();
    const wakes = [
      message('/wake', { chatId: ALLOWED }),
      message('/wake@kostroma_zakupki_bot', { chatId: ALLOWED }),
      message('Разбуди компьютер.', { chatId: ALLOWED }),
      message('подними комп', { chatId: ALLOWED }),
      message('/wake', { chatId: ALLOWED, caption: true }),
    ];
    for (const u of wakes) {
      assert.equal(relay.shouldBotCommandsHandle(u), true, 'облако должно разбудить ПК по ' + JSON.stringify(u.message.text || u.message.caption));
      assert.equal(relay.publish([u]), 0, 'спящему DSH нельзя отдавать ' + JSON.stringify(u.message.text || u.message.caption));
      assert.equal(relay.isOwnerPrivateWake(u.message), true);
    }
    assert.deepEqual(await getUpdates({ timeout: 0 }), []);

    // Чужой человек не может разбудить ПК через личку бота: его событие
    // облачный BotCommands отбросит как foreign, а DSH его тоже не получит.
    const foreign = message('/wake', { from: OTHER, chatId: OTHER });
    assert.equal(relay.shouldBotCommandsHandle(foreign), true);
    assert.equal(relay.publish([foreign]), 0);
    assert.equal(relay.isOwnerPrivateWake(foreign.message), false);
    assert.deepEqual(await getUpdates({ timeout: 0 }), []);

    // Без явного списка владельцев облако личный /wake не берёт.
    const closed = createTelegramRelay({
      env: { DSH_TG_RELAY_SECRET: SECRET }, apiOrigin: 'http://127.0.0.1:1', getBotToken: () => CLOUD_TOKEN,
      getAllowedUserIds: () => [], getBotChatId: () => GROUP, getBotUsername: () => 'kostroma_zakupki_bot',
    });
    const unlisted = message('/wake', { chatId: ALLOWED });
    assert.equal(closed.isOwnerPrivateWake(unlisted.message), false);
    assert.equal(closed.shouldBotCommandsHandle(unlisted), false);
    assert.equal(closed.publish([unlisted]), 1);
  });

  await test('незнакомые /команды уходят только DSH, без ответа «неизвестная команда» от закупок', async () => {
    const cmds = [message('/new'), message('/model'), message('/stop'), message('/sessions'), message('/status@kostroma_zakupki_bot')];
    // /status — команда закупок, проверим её отдельно.
    const cloudStatus = cmds.pop();
    assert.equal(relay.shouldBotCommandsHandle(cloudStatus), true);
    assert.equal(relay.publish([cloudStatus]), 0);
    for (const u of cmds) {
      assert.equal(relay.shouldBotCommandsHandle(u), false, u.message.text + ' должно обработать DSH');
    }
    assert.equal(relay.publish(cmds), cmds.length);
    const got = await getUpdates({ timeout: 0 });
    assert.deepEqual(got.map(u => u.message.text), ['/new', '/model', '/stop', '/sessions']);
    await getUpdates({ offset: got[got.length - 1].update_id + 1, timeout: 0 });
  });

  await test('чужие и ботовские сообщения не попадают в личного помощника', async () => {
    const foreign = message('/new', { from: OTHER });
    const botMsg = message('Привет', { from: 555000111, isBot: true });
    for (const u of [foreign, botMsg]) {
      assert.equal(relay.shouldBotCommandsHandle(u), true);
      assert.equal(relay.publish([u]), 0);
    }
    assert.deepEqual(await getUpdates({ timeout: 0 }), []);
  });

  await test('callback-кнопки: кнопки областей — облачному боту, остальные — DSH', async () => {
    const cloudButtons = [callback('reg:list:all'), callback('nav:today:kostroma'), callback('reg:week:yaroslavl')];
    for (const u of cloudButtons) {
      assert.equal(relay.shouldBotCommandsHandle(u), true);
      assert.equal(relay.publish([u]), 0);
    }
    const foreign = callback('reg:list:all', { from: OTHER });
    assert.equal(relay.publish([foreign]), 0);
    const dshButtons = [callback('approval:allow:42'), callback('model:deepseek-flash'), callback('nav:custom')];
    for (const u of dshButtons) assert.equal(relay.shouldBotCommandsHandle(u), false);
    assert.equal(relay.publish(dshButtons), dshButtons.length);
    const got = await getUpdates({ timeout: 0 });
    assert.deepEqual(got.map(u => u.callback_query.data), ['approval:allow:42', 'model:deepseek-flash', 'nav:custom']);
    await getUpdates({ offset: got[got.length - 1].update_id + 1, timeout: 0 });
  });

  await test('кнопки карточки «Компьютер» (pc:off, pc:wake, pc:show) — облачному боту в группе и в личке владельца', async () => {
    await drain();
    const pcButtons = [
      callback('pc:off'),
      callback('pc:wake'),
      callback('pc:show'),
      callback('pc:off', { chatId: ALLOWED }),
      callback('pc:wake', { chatId: ALLOWED }),
      callback('pc:show', { chatId: ALLOWED }),
    ];
    for (const u of pcButtons) {
      assert.equal(relay.shouldBotCommandsHandle(u), true, 'облако должно обработать ' + u.callback_query.data + ' из чата ' + u.callback_query.message.chat.id);
      assert.equal(relay.publish([u]), 0, 'кнопка ПК не должна уходить в DSH: ' + u.callback_query.data);
    }
    assert.deepEqual(await getUpdates({ timeout: 0 }), []);
    // Посторонний в группе: событие всё равно облачное (облако само ответит отказом), DSH его не видит.
    const foreign = callback('pc:off', { from: OTHER });
    assert.equal(relay.shouldBotCommandsHandle(foreign), true);
    assert.equal(relay.publish([foreign]), 0);
    assert.deepEqual(await getUpdates({ timeout: 0 }), []);
    // Остальные кнопки не задеты: регионы/вопросы — облаку, прочие — DSH.
    const region = callback('reg:list:all');
    assert.equal(relay.shouldBotCommandsHandle(region), true);
    assert.equal(relay.publish([region]), 0);
    const other = callback('approval:allow:42');
    assert.equal(relay.shouldBotCommandsHandle(other), false);
    assert.equal(relay.publish([other]), 1);
    const got = await getUpdates({ timeout: 0 });
    assert.deepEqual(got.map(u => u.callback_query.data), ['approval:allow:42']);
    await getUpdates({ offset: got[0].update_id + 1, timeout: 0 });
  });

  await test('сквозной сценарий: нажатие «Выключить компьютер» из закупок и из лички доходит до BotCommands и ставит shutdown', async () => {
    await drain();
    const delivered = [];
    const answers = [];
    const sent = [];
    let shutdownCalls = 0;
    const pending = [
      callback('pc:off'),
      callback('pc:off', { chatId: ALLOWED }),
    ];
    const alerts = {
      config: { token: CLOUD_TOKEN, target: { kind: 'chat', id: GROUP, title: 'Закупки кострома' } },
      bot: { id: 555000111, username: 'kostroma_zakupki_bot' },
      client: {
        async getUpdates(params = {}) {
          const offset = Number(params.offset) || 0;
          return pending.filter(u => (Number(u.update_id) || 0) >= offset);
        },
        async setMyCommands() { return true; },
        async answerCallbackQuery(params = {}) {
          answers.push({ id: String(params.callbackQueryId ?? params.callback_query_id ?? ''), text: String(params.text || '') });
          return true;
        },
        async sendMessage(params = {}) {
          sent.push({ chatId: Number(params.chat_id), text: String(params.text || '') });
          return { message_id: sent.length, chat: { id: Number(params.chat_id) } };
        },
      },
      async sendTo(chatId, msg) { sent.push({ chatId: Number(chatId), text: String((msg && msg.text) || '') }); return { message_id: sent.length }; },
      record: () => {},
    };
    const bot = new BotCommands({
      alerts,
      getSnapshot: () => null,
      getOwnerIds: () => [ALLOWED],
      getPcStatus: () => ({ status: 'online', online: true, configured: true }),
      shutdown: async () => { shutdownCalls += 1; return { ok: true }; },
      load: () => ({ botId: '', offset: 1, initialized: true, chats: [], stats: {} }),
      save: () => {},
      log: () => {},
      pollTimeoutS: 0,
      onUpdates: updates => { delivered.push(...updates.map(u => u.update_id)); return relay.publish(updates); },
      shouldHandleUpdate: update => relay.shouldBotCommandsHandle(update),
    });
    const res = await bot.pollOnce({ timeout: 0 });
    assert.equal(res.updates, 2);
    assert.equal(delivered.length, 2, 'облачный бот получил оба нажатия');
    assert.equal(res.handled, 2, 'оба нажатия обработаны облачным ботом, а не отброшены как кнопки DSH');
    assert.equal(shutdownCalls, 2, 'каждое нажатие «Выключить компьютер» должно дойти до очереди команд локального агента');
    assert.equal(answers.length, 2);
    for (const a of answers) assert.match(a.text, /Выключаю компьютер/);
    assert.equal(bot.status().stats.shutdown, 2);
    assert.equal(sent.length, 0, 'успешное выключение не спамит в чат');
    assert.deepEqual(await getUpdates({ timeout: 0 }), [], 'в очередь DSH нажатия кнопок ПК не попадают');
  });

  await test('очередь: порядок, limit и подтверждение offset как в Telegram Bot API', async () => {
    await drain();
    const items = [message('раз'), message('два'), message('три')];
    assert.equal(relay.publish(items), 3);
    const first = await getUpdates({ limit: 2, timeout: 0 });
    assert.deepEqual(first.map(u => u.message.text), ['раз', 'два']);
    assert.equal(first[1].update_id, first[0].update_id + 1);
    // Подтвердили первые два — остался третий.
    const second = await getUpdates({ offset: first[1].update_id + 1, limit: 2, timeout: 0 });
    assert.deepEqual(second.map(u => u.message.text), ['три']);
    assert.equal(second[0].update_id, first[1].update_id + 1);
    assert.deepEqual(await getUpdates({ offset: second[0].update_id + 1, timeout: 0 }), []);
  });

  await test('long polling: ожидание просыпается сразу при новом событии', async () => {
    await drain();
    const started = Date.now();
    const pending = getUpdates({ offset: 0, timeout: 5 });
    setTimeout(() => relay.publish([message('просыпайся')]), 80);
    const got = await pending;
    const elapsed = Date.now() - started;
    assert.equal(got.length, 1);
    assert.equal(got[0].message.text, 'просыпайся');
    assert.equal(elapsed >= 60, true, 'ответ пришёл слишком рано: ' + elapsed);
    assert.equal(elapsed < 1500, true, 'long polling не проснулся сразу: ' + elapsed + 'ms');
    await getUpdates({ offset: got[0].update_id + 1, timeout: 0 });
  });

  await test('BotCommands: свежие события публикуются в DSH, а DSH-команды облаком не обрабатываются', async () => {
    await drain();
    const reserved = message('/list');
    const plain = message('обычный вопрос помощнику');
    const unknown = message('/new');
    const delivered = [];
    const handled = [];
    let asked = null;
    const alerts = {
      config: { token: CLOUD_TOKEN, target: { id: ALLOWED } },
      bot: { id: 555000111, username: 'kostroma_zakupki_bot' },
      client: {
        getUpdates: async args => { asked = args; return [reserved, plain, unknown]; },
        setMyCommands: async () => true,
      },
    };
    const bot = new BotCommands({
      alerts,
      load: () => ({ botId: '', offset: 1, initialized: true, chats: [], stats: {} }),
      save: () => {},
      log: () => {},
      pollTimeoutS: 25,
      onUpdates: updates => { delivered.push(...updates.map(u => u.update_id)); return relay.publish(updates); },
      shouldHandleUpdate: update => relay.shouldBotCommandsHandle(update),
    });
    bot._handleUpdate = async u => { handled.push(u.update_id); return true; };
    const res = await bot.pollOnce({ timeout: 0 });
    assert.ok(asked && asked.offset === 1, 'облачный бот по-прежнему сам опрашивает Telegram');
    assert.deepEqual(delivered, [reserved.update_id, plain.update_id, unknown.update_id]);
    assert.deepEqual(handled, [reserved.update_id], 'облако берёт только свою команду; обычный вопрос и /new — territory DSH');
    assert.equal(bot.state.offset, unknown.update_id + 1, 'offset облака сдвинут мимо событий DSH');
    const got = await getUpdates({ offset: 0, timeout: 0 });
    assert.deepEqual(got.map(u => u.message.text), ['обычный вопрос помощнику', '/new']);
    await getUpdates({ offset: got[got.length - 1].update_id + 1, timeout: 0 });
  });

  await test('кнопка «Задать вопрос по закупке» — облачному боту, а ответ на приглашение — DSH', async () => {
    await drain();
    // Нажатие ask:<номер> обрабатывает облачный бот: он пришлёт приглашение.
    const ask = callback('ask:0171200001926006195');
    assert.equal(relay.shouldBotCommandsHandle(ask), true);
    assert.equal(relay.publish([ask]), 0);
    // Нажатие постороннего в группе в очередь DSH не попадает.
    const foreignAsk = callback('ask:0171200001926006195', { from: OTHER });
    assert.equal(relay.shouldBotCommandsHandle(foreignAsk), true);
    assert.equal(relay.publish([foreignAsk]), 0);

    // Команды питания в группе уведомлений — облачные: их выполняет бот закупок
    // (и только от владельца), DSH их не получает.
    for (const u of [message('/wake'), message('/shutdown')]) {
      assert.equal(relay.shouldBotCommandsHandle(u), true);
      assert.equal(relay.publish([u]), 0, 'команда питания не должна уходить в DSH');
    }
    // Ответ на приглашение — сообщение для DSH, даже если начинается со
    // слова-команды: «Сегодня…» не должно превращаться в /today от закупок.
    const prompt = {
      message_id: 700, date: 1797660000,
      from: { id: 555000111, is_bot: true, first_name: 'Закупки Костромы' },
      chat: { id: GROUP, type: 'supergroup' },
      text: '💬 Вопрос по закупке\n№ закупки: 0171200001926006195\n@owner, напишите, что хотите узнать по этой закупке, ответом на это сообщение — я разберу её и отвечу здесь же.',
    };
    const question = message('Сегодня какие сроки поставки?');
    question.message.reply_to_message = prompt;
    assert.equal(relay.shouldBotCommandsHandle(question), false, 'вопрос из приглашения — только DSH, облако его не обрабатывает');
    assert.equal(relay.publish([question]), 1, 'вопрос должен уйти в DSH');
    const got = await getUpdates({ offset: 0, timeout: 0 });
    assert.equal(got.length, 1);
    assert.equal(got[0].message.text, question.message.text);
    assert.equal(got[0].message.reply_to_message.message_id, 700, 'приглашение едет вместе с вопросом — контекст закупки сохранён');
    await getUpdates({ offset: got[0].update_id + 1, timeout: 0 });

    // Реплай на обычное сообщение бота без маркера вопроса — не вопрос по закупке.
    const normalReply = message('/list');
    normalReply.message.reply_to_message = { ...prompt, text: 'Новая закупка · Кострома' };
    assert.equal(relay.publish([normalReply]), 0, 'команда в ответ на уведомление остаётся командой');
  });

  await test('группа закупок: обычные вопросы — DSH, короткие точные команды — облаку', async () => {
    await drain();
    // Короткая команда без слэша целиком — по-прежнему облачная.
    for (const word of ['список', 'статус', 'разбуди компьютер', '/list', '/today@kostroma_zakupki_bot', '/wake']) {
      const u = message(word);
      assert.equal(relay.shouldBotCommandsHandle(u), true, 'облако должно обработать ' + JSON.stringify(word));
      assert.equal(relay.publish([u]), 0, 'DSH не должен получать команду ' + JSON.stringify(word));
    }
    assert.deepEqual(await getUpdates({ timeout: 0 }), []);
    // Вопрос или фраза с продолжением, даже начатая словом-командой, — к DSH.
    const talk = [
      'Сегодня какие сроки поставки?',
      'А по этой закупке кто заказчик?',
      'список закупок по Ярославлю пришли',
      'статус по закупке 0171200001926006393',
      'Привет!',
    ];
    for (const text of talk) {
      const u = message(text);
      assert.equal(relay.shouldBotCommandsHandle(u), false, 'только DSH: ' + JSON.stringify(text));
      assert.equal(relay.publish([u]), 1, 'DSH должен получить: ' + JSON.stringify(text));
    }
    const got = await getUpdates({ timeout: 0 });
    assert.deepEqual(got.map(u => u.message.text), talk);
    await getUpdates({ offset: got[got.length - 1].update_id + 1, timeout: 0 });

    // Ответ (reply) на сообщение ассистента — продолжение разговора с DSH,
    // даже если это одно слово-команда или фраза начинается с него.
    const answerMsg = { message_id: 701, date: 1797660000, from: { id: 555000111, is_bot: true, first_name: 'Dsh' }, chat: { id: GROUP, type: 'group' }, text: 'Да, асфальтирование предусмотрено.' };
    for (const text of ['Сегодня какие сроки поставки?', 'статус', 'спасибо']) {
      const u = message(text);
      u.message.reply_to_message = answerMsg;
      assert.equal(relay.shouldBotCommandsHandle(u), false, 'reply на ответ ассистента — только DSH: ' + JSON.stringify(text));
      assert.equal(relay.publish([u]), 1);
    }
    const replies = await getUpdates({ timeout: 0 });
    assert.equal(replies.length, 3);
    assert.ok(replies.every(u => u.message.reply_to_message.message_id === 701));
    await getUpdates({ offset: replies[replies.length - 1].update_id + 1, timeout: 0 });

    // Явная слэш-команда в reply на сообщение бота остаётся командой закупок.
    const slash = message('/status');
    slash.message.reply_to_message = answerMsg;
    assert.equal(relay.shouldBotCommandsHandle(slash), true);
    assert.equal(relay.publish([slash]), 0);
  });
} finally {
  await new Promise(resolve => server.close(resolve));
}

if (failed) {
  console.log('\nПРОВАЛЕНО: ' + failed + ' из ' + (passed + failed));
  process.exit(1);
}
console.log('\nOK: ' + passed + ' проверок единого Telegram-контура');
