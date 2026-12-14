// Сюди Telegram надсилає повідомлення (вебхук). Голосове / кружечок / аудіо / відео → текст.
const { tg, downloadFile, isAllowed, transcribe, summarize, split } = require('./_lib');

const MAX_BYTES = 20 * 1024 * 1024; // більше Telegram не дає ботам завантажити
const maxSeconds = () => (Number(process.env.MAX_MINUTES) || 30) * 60;
const DEADLINE_MS = 52000; // функція на Vercel живе до 60 с

const HELP = [
  'Привіт! Я перетворюю голосові на текст 🎙→📝',
  '',
  'Надішли або перешли мені:',
  '• голосове',
  '• кружечок',
  '• аудіофайл чи коротке відео',
  '',
  'Ставлю розділові знаки й ділю текст на абзаци там, де були паузи.',
  'Під довгим текстом буде кнопка «Коротко»: перекажу суть у кількох пунктах.',
  '',
  'Можна додати мене в групу: розшифровуватиму всі голосові там.',
].join('\n');

// Розширення файлу за типом: Whisper визначає формат саме за ним
const EXT = {
  'audio/ogg': 'ogg', 'audio/opus': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a', 'audio/aac': 'm4a', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'audio/webm': 'webm', 'audio/flac': 'flac', 'audio/x-flac': 'flac', 'video/mp4': 'mp4', 'video/webm': 'webm',
};
const fileNameFor = (mime, name) => {
  const own = (name || '').match(/\.([a-z0-9]{2,5})$/i);
  const ext = own ? own[1].toLowerCase().replace('oga', 'ogg') : EXT[mime] || 'ogg';
  return `audio.${ext}`;
};

function pickMedia(msg) {
  let m = null;
  if (msg.voice) m = { ...msg.voice, mime: 'audio/ogg' };
  else if (msg.video_note) m = { ...msg.video_note, mime: 'video/mp4' };
  else if (msg.audio) m = { ...msg.audio, mime: msg.audio.mime_type || 'audio/mpeg' };
  else if (msg.video) m = { ...msg.video, mime: msg.video.mime_type || 'video/mp4' };
  else if (msg.document && /^(audio|video)\//.test(msg.document.mime_type || '')) m = { ...msg.document, mime: msg.document.mime_type };
  if (m) m.fileName = fileNameFor(m.mime, m.file_name);
  return m;
}

const sumButton = [[{ text: '✨ Коротко', callback_data: 'sum' }]];

const reply = (chatId, replyTo, text, keyboard) => tg('sendMessage', {
  chat_id: chatId,
  text,
  reply_parameters: { message_id: replyTo, allow_sending_without_reply: true },
  ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
});

const editText = (chatId, messageId, text, keyboard) => tg('editMessageText', {
  chat_id: chatId,
  message_id: messageId,
  text,
  ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
});

async function onMessage(msg) {
  const chatId = msg.chat.id;
  const isPrivate = msg.chat.type === 'private';
  const media = pickMedia(msg);

  if (!media) {
    if (isPrivate) await tg('sendMessage', { chat_id: chatId, text: HELP });
    return;
  }
  if (!isAllowed(chatId, msg.from && msg.from.id)) {
    if (isPrivate) await reply(chatId, msg.message_id, 'Цей бот приватний 🔒');
    return;
  }
  if ((media.duration || 0) > maxSeconds()) {
    await reply(chatId, msg.message_id, `Задовге: розшифровую до ${maxSeconds() / 60} хв.`);
    return;
  }
  if ((media.file_size || 0) > MAX_BYTES) {
    await reply(chatId, msg.message_id, 'Файл завеликий: Telegram дає ботам завантажувати до 20 МБ.');
    return;
  }

  const deadline = Date.now() + DEADLINE_MS;
  const wait = await reply(chatId, msg.message_id, '🎙 Розшифровую…');
  const waitId = wait.ok ? wait.result.message_id : null;
  const answer = async (text, keyboard) => {
    if (waitId) {
      const r = await editText(chatId, waitId, text, keyboard);
      if (r.ok) return;
    }
    await reply(chatId, msg.message_id, text, keyboard);
  };

  const file = await downloadFile(media.file_id);
  if (!file) return answer('😕 Не вдалося завантажити файл. Спробуй ще раз.');

  const r = await transcribe(file, media, deadline);
  if (r.error === 'nokey') return answer('⚙️ Бот не налаштований: немає GROQ_API_KEY.');
  if (r.error === 'quota') return answer('😕 Безкоштовний ліміт ШІ на зараз вичерпано. Спробуй трохи пізніше.');
  if (r.error) return answer('😕 Не вдалося розшифрувати. Спробуй ще раз.');
  if (!r.text) return answer('🙉 Слів не чути.');

  const parts = split(r.text);
  // Кнопка «Коротко» — лише коли текст довгий і вміщується в одне повідомлення
  await answer(parts[0], parts.length === 1 && r.text.length > 250 ? sumButton : undefined);
  for (const p of parts.slice(1)) await reply(chatId, msg.message_id, p);
}

async function onCallback(cq) {
  const m = cq.message;
  if (cq.data !== 'sum' || !m || !m.text) return tg('answerCallbackQuery', { callback_query_id: cq.id });
  if (!isAllowed(m.chat.id, cq.from.id)) {
    return tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Цей бот приватний 🔒' });
  }
  await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Стискаю…' });
  // Прибираємо кнопку одразу, щоб не натиснули вдруге
  await tg('editMessageReplyMarkup', { chat_id: m.chat.id, message_id: m.message_id, reply_markup: { inline_keyboard: [] } });

  const r = await summarize(m.text, Date.now() + DEADLINE_MS);
  if (r.error || !r.text) {
    await tg('editMessageReplyMarkup', { chat_id: m.chat.id, message_id: m.message_id, reply_markup: { inline_keyboard: sumButton } });
    const why = r.error === 'quota' ? 'ліміт ШІ вичерпано, спробуй пізніше' : 'не вийшло, спробуй ще раз';
    return reply(m.chat.id, m.message_id, `😕 Коротко: ${why}.`);
  }
  await reply(m.chat.id, m.message_id, '✨ Коротко:\n\n' + r.text.slice(0, 3900));
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(200).send('Voice bot працює');
  if (!process.env.BOT_SECRET || req.headers['x-telegram-bot-api-secret-token'] !== process.env.BOT_SECRET) {
    return res.status(401).end();
  }
  const update = req.body || {};
  try {
    if (update.message) await onMessage(update.message);
    else if (update.callback_query) await onCallback(update.callback_query);
  } catch (e) {
    console.error('Update failed', e);
  }
  res.status(200).send('ok');
};
