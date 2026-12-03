/* Мост к Telegram. Живёт в main-процессе: токен не светится на странице, а
   долгий опрос не прерывается перерисовками окна.

   Работаем ботом, а не аккаунтом. Из этого следует всё остальное:

   - бот видит только то, что пришло после его добавления в группу. Истории нет
     и взяться ей неоткуда — Bot API её не отдаёт;
   - список тем форума тоже не запрашивается. Тема появляется в окне, когда в
     ней впервые кто-то написал, — поэтому темы копим по ходу дела;
   - чтобы бот видел все сообщения, а не только команды и ответы себе,
     в @BotFather нужно /setprivacy -> Disable.

   Сообщения держим в памяти и только в памяти: после закрытия окна ничего
   не остаётся. */

const fs = require('fs');
const path = require('path');
const { net } = require('electron');
const { richBlocks, entityBlocks } = require('./rich');

const API = 'https://api.telegram.org/bot';
const BUFFER = 300;          // сколько последних сообщений темы держим в памяти
const TIMEOUT = 25;          // секунд на долгий опрос
const RETRY_MAX = 30000;     // самая длинная пауза между попытками при обрыве связи
const MAX_AGE = 10 * 24 * 60 * 60 * 1000;   // старше 10 дней не храним ни сообщения, ни темы

let configPath = null;
let store = {};
let emit = () => {};
let onMessage = () => {};
let onTopics = () => {};

let polling = false;
/* Каждый запуск опроса получает свой номер. Старый цикл, который ещё ждёт
   ответа getUpdates (до 25 с), видит, что номер сменился, и выходит — иначе
   после смены токена работали бы два цикла и каждое сообщение приходило дважды. */
let generation = 0;
let offset = 0;
let me = null;

/* ключ «чат:тема» -> { chatId, chatTitle, threadId, name, messages: [] }.
   Тема General — это thread 0: у её сообщений message_thread_id не приходит. */
const topics = new Map();
const key = (chatId, threadId) => `${chatId}:${threadId}`;

/* ── хранилище ──────────────────────────────────────────────────────────── */

function init(userDataDir, handlers) {
  configPath = path.join(userDataDir, 'config.json');
  emit = handlers.state;
  onMessage = handlers.message;
  onTopics = handlers.topics;
  try {
    store = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    store = {};
  }

  /* Сами темы переживают перезапуск, их сообщения — нет. Иначе после закрытия
     окна выбирать было бы не из чего: бот узнаёт о теме только из сообщения,
     и до следующего чьего-нибудь «привет» список оставался пустым. */
  for (const topic of store.topics || []) {
    // у тем из старых версий даты нет: отсчёт 10 дней для них начинается сейчас
    topics.set(key(topic.chatId, topic.threadId),
      { ...topic, lastActivity: topic.lastActivity || Date.now(), messages: [] });
  }
  prune();
  offset = store.offset || 0;
}

function save() {
  fs.writeFileSync(configPath, JSON.stringify(store, null, 2), { mode: 0o600 });
}

/* Telegram не сообщает об удалении темы, поэтому список чистим по давности: тема,
   где 10 дней тишина, исчезает и вернётся с первым новым сообщением. */
function prune() {
  const cutoff = Date.now() - MAX_AGE;
  let removed = false;
  for (const [id, topic] of topics) {
    topic.messages = topic.messages.filter(m => m.date >= cutoff);
    if (topic.lastActivity < cutoff) {
      topics.delete(id);
      removed = true;
    }
  }
  return removed;
}

/* На диск уходит только опись тем — без единого сообщения. */
function saveTopics() {
  store.topics = [...topics.values()].map(({ chatId, chatTitle, threadId, name, lastActivity }) =>
    ({ chatId, chatTitle, threadId, name, lastActivity }));
  store.offset = offset;
  save();
}

/* ── запросы ────────────────────────────────────────────────────────────── */

/* net.fetch, а не глобальный fetch: он ходит через сетевой стек Chromium и видит
   системный прокси и VPN. Глобальный fetch из Node их не видит и на заблокированном
   api.telegram.org падает с голым «fetch failed». */
async function call(method, params, signalTimeout) {
  const response = await net.fetch(API + store.token + '/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params || {}),
    signal: AbortSignal.timeout(signalTimeout || 15000)
  });
  const data = await response.json();
  if (!data.ok) {
    const err = new Error(data.description || ('HTTP ' + response.status));
    err.code = data.error_code || response.status;   // Telegram ответил — значит, сеть ни при чём
    throw err;
  }
  return data.result;
}

/* Токен плохой, только если так сказал сам Telegram. Любая другая ошибка — это
   сеть, и переспрашивать токен из-за неё незачем. */
const badToken = err => err.code === 401 || err.code === 404;

const describe = err => err.code
  ? String(err.message)
  : 'Нет связи с Telegram: ' + String(err && err.message || err);

const wait = ms => new Promise(done => setTimeout(done, ms));
const backoff = failures => Math.min(2000 * 2 ** failures, RETRY_MAX);

/* ── разбор сообщений ───────────────────────────────────────────────────── */

/* Вложения не качаем — окно текстовое. Вместо содержимого подпись, чтобы в
   переписке не было дыр. */
function mediaLabel(message) {
  if (message.photo) return '[фото]';
  if (message.sticker) return '[стикер ' + (message.sticker.emoji || '') + ']';
  if (message.voice) return '[голосовое]';
  if (message.video_note) return '[кружок]';
  if (message.video) return '[видео]';
  if (message.animation) return '[гиф]';
  if (message.audio) return '[аудио]';
  if (message.poll) return '[опрос] ' + message.poll.question;
  if (message.location) return '[геопозиция]';
  if (message.contact) return '[контакт]';
  if (message.document) return '[файл: ' + (message.document.file_name || '') + ']';
  return '';
}

function plain(message) {
  const text = message.text || message.caption || '';
  const label = mediaLabel(message);
  const rich = message.rich_message ? richBlocks(message.rich_message.blocks) : [];
  let blocks = rich.length ? rich
    : entityBlocks(text, message.entities || message.caption_entities);
  if (blocks && label) blocks = [{ type: 'p', inline: [label] }, ...blocks];
  // Автора не храним и не показываем: окну нужен только сам текст.
  return {
    id: message.message_id,
    date: message.date * 1000,
    text: label && text ? label + ' ' + text : (text || label || '[сообщение без текста]'),
    blocks,      // null — форматирования нет, окно покажет text как есть
    edited: Boolean(message.edit_date)
  };
}

/* Имя темы Bot API отдельным методом не отдаёт, но оно приходит само:
   в служебном сообщении о создании темы, в переименовании и в цитате, когда
   отвечают в корень темы. Ловим все три случая, иначе остаёмся с номером. */
function topicNameFrom(message) {
  if (message.forum_topic_created) return message.forum_topic_created.name;
  if (message.forum_topic_edited && message.forum_topic_edited.name) return message.forum_topic_edited.name;
  const quoted = message.reply_to_message;
  if (quoted && quoted.forum_topic_created) return quoted.forum_topic_created.name;
  return '';
}

function remember(message) {
  const chat = message.chat;
  if (!chat || (chat.type !== 'group' && chat.type !== 'supergroup')) return null;

  // правка сообщения старше 10 дней не должна возвращать его и его тему
  const sentAt = message.date * 1000;
  if (sentAt < Date.now() - MAX_AGE) return null;

  const threadId = message.is_topic_message ? message.message_thread_id : 0;
  const id = key(chat.id, threadId);

  let topic = topics.get(id);
  let fresh = false;
  if (!topic) {
    topic = {
      chatId: String(chat.id),
      chatTitle: chat.title || 'группа',
      threadId: String(threadId),
      name: threadId ? 'Тема ' + threadId : 'General',
      lastActivity: sentAt,
      messages: []
    };
    topics.set(id, topic);
    fresh = true;
  }

  topic.lastActivity = Math.max(topic.lastActivity, sentAt);

  const name = topicNameFrom(message);
  if (name && name !== topic.name) { topic.name = name; fresh = true; }
  if (chat.title && chat.title !== topic.chatTitle) { topic.chatTitle = chat.title; fresh = true; }

  // служебные сообщения нужны только ради имени темы, в переписке они шум
  const service = message.forum_topic_created || message.forum_topic_edited ||
    message.forum_topic_closed || message.forum_topic_reopened ||
    message.new_chat_members || message.left_chat_member ||
    message.new_chat_title || message.pinned_message;
  if (service) return { topic, fresh, message: null };

  /* Одно сообщение — одна строка. Правка приходит как отдельное обновление с
     тем же message_id: заменяем текст на месте, а не дописываем копию. Тот же
     id мог прийти и повторно (например, если Telegram переотправил пачку), —
     его тоже не дублируем. */
  const item = plain(message);
  const at = topic.messages.findIndex(m => m.id === item.id);
  if (at !== -1) {
    topic.messages[at] = item;
  } else {
    topic.messages.push(item);
    if (topic.messages.length > BUFFER) topic.messages.shift();
  }
  return { topic, fresh, message: item };
}

/* ── опрос ──────────────────────────────────────────────────────────────── */

async function loop(gen) {
  let failures = 0;
  while (polling && gen === generation) {
    let updates;
    try {
      updates = await call('getUpdates', {
        offset,
        timeout: TIMEOUT,
        allowed_updates: ['message', 'edited_message']
      }, (TIMEOUT + 10) * 1000);
    } catch (err) {
      if (!polling || gen !== generation) return;
      if (badToken(err)) {            // токен отозвали, пока окно работало
        polling = false;
        emit({ stage: 'token', error: describe(err) });
        return;
      }
      // 409 — тот же токен опрашивает кто-то ещё; остальное чаще всего сеть
      emit({ stage: 'polling', error: describe(err), soft: true });
      failures++;
      await wait(err.code === 409 ? 5000 : backoff(failures - 1));
      continue;
    }

    if (gen !== generation) return;   // пока ждали ответа, опрос перезапустили

    // связь вернулась — красная строка не должна висеть до перезапуска
    if (failures) emit({ stage: 'polling' });
    failures = 0;

    let registryChanged = prune();
    let listChanged = registryChanged;
    for (const update of updates) {
      offset = update.update_id + 1;
      const message = update.message || update.edited_message;
      if (!message) continue;

      /* Одно непонятное сообщение не должно останавливать опрос: иначе окно
         молча перестаёт видеть и новые сообщения, и новые темы. */
      let result;
      try {
        result = remember(message);
      } catch (err) {
        console.error('tg: не разобрал сообщение', err);
        continue;
      }
      if (!result) continue;
      if (result.fresh) registryChanged = true;
      if (result.message) {
        onMessage({
          chatId: result.topic.chatId,
          threadId: result.topic.threadId,
          message: result.message
        });
      }
      listChanged = true;   // счётчики и имена тем меняются вместе с сообщениями
    }
    if (listChanged) onTopics(list());
    // опись тем и позиция в очереди обновлений — на диск, остальное только в памяти
    if (registryChanged || updates.length) {
      try {
        saveTopics();
      } catch (err) {
        console.error('tg: не сохранил темы', err);
      }
    }
  }
}

async function start() {
  if (!store.token) {
    emit({ stage: 'token' });
    return;
  }
  if (polling) return;
  polling = true;
  const gen = ++generation;
  emit({ stage: 'connecting' });

  /* Без сети getMe падает, и это не повод выкидывать на экран токена: повторяем,
     пока Telegram не ответит. */
  for (let failures = 0; ; failures++) {
    try {
      me = await call('getMe');
      break;
    } catch (err) {
      if (gen !== generation) return;
      if (badToken(err)) {
        polling = false;
        emit({ stage: 'token', error: describe(err) });
        return;
      }
      emit({ stage: 'connecting', error: describe(err) });
      await wait(backoff(failures));
      if (gen !== generation) return;
    }
  }
  if (gen !== generation) return;
  emit({ stage: 'polling', bot: '@' + (me.username || me.first_name) });
  loop(gen);
}

function setToken(token) {
  store.token = String(token).trim();
  save();
  // новый токен — новый опрос; старый цикл, если был, выйдет сам
  polling = false;
  generation++;
  offset = 0;
  return start();
}

function forget() {
  polling = false;
  generation++;
  topics.clear();
  offset = 0;
  delete store.token;
  delete store.topics;      // опись тем принадлежала тому боту, новому она не подходит
  delete store.offset;
  save();
  emit({ stage: 'token' });
  onTopics([]);
}

function stop() {
  polling = false;
  generation++;
}

/* ── чтение из буфера ───────────────────────────────────────────────────── */

/* Сначала чаты, внутри — General, потом темы от новых к старым: новая тема
   сразу видна сверху, а не теряется внизу списка без полосы прокрутки. Порядок
   не зависит от активности, иначе список прыгал бы на каждом сообщении. */
function list() {
  return [...topics.values()]
    .map(topic => ({
      chatId: topic.chatId,
      chatTitle: topic.chatTitle,
      threadId: topic.threadId,
      name: topic.name,
      count: topic.messages.length
    }))
    .sort((a, b) =>
      a.chatTitle.localeCompare(b.chatTitle) ||
      (Number(b.threadId) === 0) - (Number(a.threadId) === 0) ||
      Number(b.threadId) - Number(a.threadId));
}

function history(chatId, threadId) {
  const topic = topics.get(key(chatId, threadId));
  return topic ? topic.messages : [];
}

module.exports = { init, start, setToken, forget, stop, list, history };
