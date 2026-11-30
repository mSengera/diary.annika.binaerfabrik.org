import { db } from '../db.js';

// ---------------------------------------------------------------------------
// Einstellungen (in der DB, mit Defaults aus der Umgebung)
// ---------------------------------------------------------------------------
const DEFAULTS = {
  ollama_url: process.env.OLLAMA_URL || 'http://ollama.jana.binaerfabrik.org',
  model_questions: process.env.MODEL_QUESTIONS || 'qwen3.8:27b-q8_0',
  model_write: process.env.MODEL_WRITE || 'qwen3.8:27b-q8_0',
  model_embed: process.env.MODEL_EMBED || 'qwen3-embedding:8b',
  model_chat: process.env.MODEL_CHAT || 'qwen3.8:27b-q8_0',
  model_summary: process.env.MODEL_SUMMARY || 'qwen3.6:35b',
  recap_routine: '1',
  recap_min_week: '3',
  recap_min_month: '10',
  recap_min_year: '30',
  recap_min_words: '100',
  notify_write: '1',
  notify_questions: '1',
  notify_chat: '0',
  auto_finish_days: '3',
};

export function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row?.value ?? DEFAULTS[key];
}
export function allSettings() {
  return Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, getSetting(k)]));
}
export function saveSettings(obj) {
  const st = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const [k, v] of Object.entries(obj || {})) {
    if (k in DEFAULTS && v != null) st.run(k, String(v).trim());
  }
  return allSettings();
}

/** Einheitliche Kontextgröße – ein Wechsel zwingt Ollama, das Modell neu zu laden. */
export const NUM_CTX = Number(process.env.OLLAMA_NUM_CTX) || 24576;

const base = () => getSetting('ollama_url').replace(/\/+$/, '');

async function post(path, body, signal) {
  const res = await fetch(base() + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Ollama ${res.status}: ${text.slice(0, 300)}`);
  }
  return res;
}

export async function listModels() {
  const res = await fetch(`${base()}/api/tags`, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`Ollama ${res.status}`);
  const data = await res.json();
  return data.models.map((m) => ({ name: m.name, size: m.size, params: m.details?.parameter_size })).sort((a, b) => a.name.localeCompare(b.name));
}

export async function loadedModels() {
  try {
    const res = await fetch(`${base()}/api/ps`, { signal: AbortSignal.timeout(5000) });
    return (await res.json()).models.map((m) => m.name);
  } catch { return []; }
}

/** Lädt ein Modell vor („aufwecken“), ohne etwas zu generieren. */
export async function warm(model, keepAlive = '20m') {
  const res = await post('/api/generate', { model, keep_alive: keepAlive, options: { num_ctx: NUM_CTX } });
  await res.text();
}

/**
 * Chat mit Streaming. Ruft onChunk({thinking, content}) für jedes Stück auf
 * und liefert am Ende {content, thinking, stats}.
 */
export async function streamChat({ model, messages, format, think = false, options = {}, signal, onChunk }) {
  const body = {
    model, messages, stream: true, keep_alive: '20m', think,
    options: { temperature: 0.6, ...options, num_ctx: NUM_CTX },
  };
  if (format) body.format = format;

  let res;
  try {
    res = await post('/api/chat', body, signal);
  } catch (err) {
    // Modelle ohne Denk-Unterstützung lehnen den Parameter ab
    if (/think/i.test(err.message)) { delete body.think; res = await post('/api/chat', body, signal); }
    else throw err;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let content = '';
  let thinking = '';
  let stats = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.error) throw new Error(`Ollama: ${msg.error}`);
      const t = msg.message?.thinking || '';
      const c = msg.message?.content || '';
      thinking += t;
      content += c;
      if (t || c) onChunk?.({ thinking: t, content: c });
      if (msg.done) {
        stats = {
          total_s: msg.total_duration / 1e9, load_s: msg.load_duration / 1e9,
          prompt_tokens: msg.prompt_eval_count, tokens: msg.eval_count,
        };
      }
    }
  }
  return { content, thinking, stats };
}

export async function embed(input, signal) {
  const model = getSetting('model_embed');
  const res = await post('/api/embed', { model, input, keep_alive: '10m' }, signal);
  const data = await res.json();
  return { model, vectors: data.embeddings };
}
