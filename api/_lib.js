// Спільний код: Telegram API, розпізнавання мови й короткий переказ.
// Розпізнає Whisper large-v3 на Groq (безкоштовно), запасний варіант — Gemini.
// Змінні середовища у Vercel:
//   BOT_TOKEN        — токен від @BotFather
//   BOT_SECRET       — довгий пароль лише з латинських літер і цифр
//   GROQ_API_KEY     — ключ з console.groq.com (безкоштовний, без картки)
//   GEMINI_API_KEY   — необов'язково: запасний варіант, якщо Groq недоступний
//   LANGUAGE         — необов'язково: мова голосових, за замовчуванням uk; auto — визначати самому
//   ALLOWED_CHAT_IDS — необов'язково: chat id через кому, кому можна користуватися ботом
//   MAX_MINUTES      — необов'язково: найдовше голосове в хвилинах (за замовчуванням 30)

const GROQ = 'https://api.groq.com/openai/v1';
const WHISPER_MODEL = 'whisper-large-v3'; // найточніша; turbo швидша, але помиляється частіше
const CHAT_MODEL = 'openai/gpt-oss-120b';
const GEMINI_MODELS = ['gemini-flash-latest', 'gemini-flash-lite-latest'];
const GEMINI_MAX_BYTES = 15 * 1024 * 1024;

// ---------- Telegram ----------
async function tg(method, payload) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return await r.json();
  } catch (e) {
    console.error('Telegram', method, e.message);
    return { ok: false };
  }
}

async function downloadFile(fileId) {
  const f = await tg('getFile', { file_id: fileId });
  if (!f.ok || !f.result || !f.result.file_path) return null;
  const r = await fetch(`https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${f.result.file_path}`);
  if (!r.ok) return null;
  return Buffer.from(await r.arrayBuffer());
}

function isAllowed(...ids) {
  const list = (process.env.ALLOWED_CHAT_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length) return true;
  return ids.some((id) => id != null && list.includes(String(id)));
}

// fetch з обмеженням часу; повертає { status, data } або { status: 0 } при тайм-ауті/помилці мережі
async function call(url, options, deadline) {
  const left = deadline - Date.now();
  if (left < 2000) return { status: 0 };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), left);
  try {
    const r = await fetch(url, { ...options, signal: ctrl.signal });
    const data = await r.json().catch(() => null);
    return { status: r.status, data };
  } catch (e) {
    console.error('fetch', url.split('/').slice(2, 3)[0], e.name === 'AbortError' ? 'timeout' : e.message);
    return { status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

const errorOf = (status) => (status === 429 ? 'quota' : 'failed');

// ---------- Groq Whisper ----------
// Фрази, які Whisper «чує» в тиші (залишки субтитрів з YouTube)
const HALLUCINATION = /субтитр|dimatorzok|дякую за перегляд|спасибо за просмотр|продолжение следует|підписуйтесь|подписывайтесь|ставте лайк|thanks for watching|amara\.org/i;

// Склеює сегменти в текст і ділить на абзаци там, де людина робила паузу
function joinSegments(segments) {
  let out = '';
  let prevEnd = null;
  let paraLen = 0;
  for (const s of segments) {
    const t = (s.text || '').trim();
    if (!t) continue;
    if (s.no_speech_prob > 0.6 && s.avg_logprob < -1) continue; // це тиша чи шум
    if (t.length < 80 && HALLUCINATION.test(t)) continue;
    if (prevEnd !== null) {
      const sentenceEnd = /[.!?…]$/.test(out);
      const pause = s.start - prevEnd;
      if (sentenceEnd && (pause >= 1.5 || paraLen > 600)) {
        out += '\n\n';
        paraLen = 0;
      } else out += ' ';
    }
    out += t;
    paraLen += t.length;
    prevEnd = s.end;
  }
  return out.trim();
}

async function groqTranscribe(buffer, fileName, deadline) {
  const key = process.env.GROQ_API_KEY;
  if (!key) return { error: 'nokey' };
  const lang = (process.env.LANGUAGE || 'uk').trim().toLowerCase();

  const form = new FormData();
  form.append('file', new Blob([buffer]), fileName);
  form.append('model', WHISPER_MODEL);
  form.append('response_format', 'verbose_json');
  form.append('temperature', '0');
  if (lang !== 'auto') form.append('language', lang);
  // Підказка-приклад: Whisper підлаштовує під неї стиль, розділові знаки й мову
  if (lang === 'uk') form.append('prompt', 'Привіт! Записую тобі голосове, бо так швидше. Отже, слухай, що сталося.');

  const r = await call(`${GROQ}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}` },
    body: form,
  }, deadline);
  if (r.status !== 200 || !r.data) {
    console.error('Groq whisper', r.status, r.data && r.data.error && r.data.error.message);
    return { error: errorOf(r.status) };
  }
  const text = Array.isArray(r.data.segments) ? joinSegments(r.data.segments) : (r.data.text || '').trim();
  return { text };
}

// ---------- Gemini (запасний варіант) ----------
async function gemini(parts, deadline) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return { error: 'nokey' };
  let error = 'failed';
  for (const model of GEMINI_MODELS) {
    const r = await call(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: { temperature: 0 } }),
    }, deadline);
    if (r.status === 200 && r.data) {
      const c = r.data.candidates && r.data.candidates[0];
      return { text: c && c.content ? (c.content.parts || []).map((p) => p.text || '').join('').trim() : '' };
    }
    console.error('Gemini', model, r.status, r.data && r.data.error && r.data.error.message);
    error = errorOf(r.status);
    if (r.status !== 429 && r.status < 500) break; // тайм-аут чи помилка запиту — друга модель не допоможе
  }
  return { error };
}

const GEMINI_PROMPT = 'Розшифруй це аудіо дослівно, тією мовою, якою говорять, нічого не перекладай. '
  + 'Розстав розділові знаки, розбий на абзаци. Без заголовків, лапок, коментарів і позначок часу. '
  + 'Якщо мови не чути, поверни порожній рядок.';

async function geminiTranscribe(buffer, mimeType, deadline) {
  if (buffer.length > GEMINI_MAX_BYTES) return { error: 'failed' };
  const r = await gemini([{ inlineData: { mimeType, data: buffer.toString('base64') } }, { text: GEMINI_PROMPT }], deadline);
  if (r.text) r.text = r.text.replace(/^["«]|["»]$/g, '').trim();
  return r;
}

// ---------- Що викликає бот ----------
async function transcribe(buffer, media, deadline) {
  const main = await groqTranscribe(buffer, media.fileName, deadline);
  if (!main.error || !process.env.GEMINI_API_KEY) return main;
  const backup = await geminiTranscribe(buffer, media.mime, deadline);
  return backup.error ? main : backup;
}

async function summarize(text, deadline) {
  const instruction = 'Перекажи коротко суть цього тексту українською: від 1 до 4 пунктів, '
    + 'кожен з нового рядка, що починається з «• ». Лише суть, без вступу й висновків.';
  const key = process.env.GROQ_API_KEY;
  if (key) {
    const r = await call(`${GROQ}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: CHAT_MODEL,
        reasoning_effort: 'low',
        temperature: 0.3,
        max_completion_tokens: 1500,
        messages: [{ role: 'system', content: instruction }, { role: 'user', content: text }],
      }),
    }, deadline);
    const out = r.status === 200 && r.data && r.data.choices && r.data.choices[0].message.content;
    if (out && out.trim()) return { text: out.trim() };
    console.error('Groq chat', r.status, r.data && r.data.error && r.data.error.message);
    if (!process.env.GEMINI_API_KEY) return { error: errorOf(r.status) };
  }
  return gemini([{ text: `${instruction}\n\nТекст:\n${text}` }], deadline);
}

// Ділить довгий текст на частини до 4000 символів (ліміт Telegram — 4096), по абзацах чи пробілах
function split(text, max = 4000) {
  const parts = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = rest.lastIndexOf(' ', max);
    if (cut < max / 2) cut = max;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

module.exports = { tg, downloadFile, isAllowed, transcribe, summarize, split, joinSegments };
