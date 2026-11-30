import express from 'express';
import { db, newId, defaultJournalId } from '../db.js';
import { registerHandler, enqueue, bus, liveState, publicJob, getJob } from './jobs.js';
import { streamChat, getSetting, warm } from './ollama.js';
import { searchMemory, stripMedia } from './memory.js';
import { startSession, addVersion } from './flow.js';
import { notifySoon } from '../push.js';

/**
 * Chat mit dem ganzen Tagebuch. Jede Nachricht ist ein Job (läuft auf dem Server weiter,
 * Live-Updates per SSE unter chat:<id>). Jobs speichern die Chat-ID im Feld entry_id.
 */
export const chatRouter = express.Router();

const now = () => new Date().toISOString();
const parse = (v, fb) => { try { return v == null ? fb : JSON.parse(v); } catch { return fb; } };
const MONTHS = ['januar', 'februar', 'märz', 'april', 'mai', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'dezember'];
const pad = (n) => String(n).padStart(2, '0');
const isoDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const titleOf = (text) => (stripMedia(text).split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) || '').slice(0, 100);

const getChat = (id) => db.prepare('SELECT * FROM chats WHERE id = ?').get(id);
const messagesOf = (chatId) => db.prepare('SELECT * FROM chat_messages WHERE chat_id = ? ORDER BY created_at').all(chatId)
  .map((m) => ({ ...m, sources: parse(m.sources, []) }));

function chatState(chatId, withStream = false) {
  const chat = getChat(chatId);
  if (!chat) return null;
  const messages = messagesOf(chatId);
  const pending = messages.find((m) => m.status === 'pending');
  const job = pending?.job_id ? getJob(pending.job_id) : null;
  const out = { chat, messages, job: publicJob(job) };
  if (withStream && pending) {
    const st = job ? liveState(job.id) : null;
    out.stream = { messageId: pending.id, thinking: st?.thinking || '', content: st?.content || '' };
  }
  return out;
}

const emit = (chatId) => bus.emit(`chat:${chatId}`, { type: 'state' });

// ---------------------------------------------------------------------------
// Kontext aus dem Tagebuch: Zeitraum aus der Frage + inhaltlich passende Einträge
// ---------------------------------------------------------------------------
function periodFromQuestion(q, today = new Date()) {
  const s = q.toLowerCase();
  const y = today.getFullYear();
  const addDays = (n) => { const d = new Date(today); d.setDate(d.getDate() + n); return isoDay(d); };
  const monthIdx = MONTHS.findIndex((m) => new RegExp(`\\b${m}\\b`).test(s));
  const yearMatch = s.match(/\b(19|20)\d{2}\b/);
  if (monthIdx >= 0) {
    const year = yearMatch ? Number(yearMatch[0]) : (monthIdx <= today.getMonth() ? y : y - 1);
    const last = new Date(year, monthIdx + 1, 0).getDate();
    return { from: `${year}-${pad(monthIdx + 1)}-01`, to: `${year}-${pad(monthIdx + 1)}-${pad(last)}`, label: `${MONTHS[monthIdx]} ${year}` };
  }
  if (/letzte[nr]? woche|vergangene[nr]? woche/.test(s)) {
    const wd = (today.getDay() + 6) % 7;
    return { from: addDays(-wd - 7), to: addDays(-wd - 1), label: 'letzte Woche' };
  }
  if (/diese[rn]? woche/.test(s)) return { from: addDays(-((today.getDay() + 6) % 7)), to: addDays(0), label: 'diese Woche' };
  if (/letzte[nr]? monat|vormonat/.test(s)) {
    const d = new Date(y, today.getMonth() - 1, 1);
    return { from: isoDay(d), to: isoDay(new Date(y, today.getMonth(), 0)), label: 'letzter Monat' };
  }
  if (/diese[nr]? monat/.test(s)) return { from: isoDay(new Date(y, today.getMonth(), 1)), to: addDays(0), label: 'dieser Monat' };
  if (/letzte[ns]? jahr|vorjahr|vergangene[ns]? jahr/.test(s)) return { from: `${y - 1}-01-01`, to: `${y - 1}-12-31`, label: `${y - 1}` };
  if (/diese[ns]? jahr/.test(s)) return { from: `${y}-01-01`, to: addDays(0), label: `${y}` };
  if (/\bgestern\b/.test(s)) return { from: addDays(-1), to: addDays(-1), label: 'gestern' };
  if (/\bheute\b/.test(s)) return { from: addDays(0), to: addDays(0), label: 'heute' };
  if (yearMatch) return { from: `${yearMatch[0]}-01-01`, to: `${yearMatch[0]}-12-31`, label: yearMatch[0] };
  return null;
}

async function gatherContext(question, signal) {
  const picked = new Map();
  let budget = 16000; // Zeichen
  const add = (e, text, reason) => {
    if (picked.has(e.id) || budget <= 0) return;
    const t = text.length > 1800 ? `${text.slice(0, 1800)} …` : text;
    budget -= t.length;
    picked.set(e.id, { entry_id: e.id, day: e.day, title: titleOf(e.text), reason, text: t });
  };

  const period = periodFromQuestion(question);
  if (period) {
    const rows = db.prepare('SELECT id, day, text FROM entries WHERE day BETWEEN ? AND ? ORDER BY created_at')
      .all(period.from, period.to);
    const per = rows.length <= 8 ? 1800 : rows.length <= 20 ? 700 : 280;
    for (const r of rows.slice(0, 45)) add(r, stripMedia(r.text).slice(0, per), `Zeitraum ${period.label}`);
  }
  try {
    const hits = await searchMemory(question, { limit: 8, minScore: 0.25, signal });
    for (const h of hits) {
      const e = db.prepare('SELECT id, day, text FROM entries WHERE id = ?').get(h.entry_id);
      if (e) add(e, h.content, 'inhaltlich passend');
    }
  } catch (err) {
    console.warn('[chat] Suche fehlgeschlagen:', err.message);
  }
  return { period, sources: [...picked.values()].sort((a, b) => a.day.localeCompare(b.day)) };
}

const CHAT_SYSTEM = `Du bist mein Gesprächspartner und kennst mein persönliches Tagebuch. Ich spreche meist per Diktat, meine Nachrichten können also Diktatfehler enthalten.

- Antworte auf Deutsch, in Du-Form, klar und konkret. Lieber ehrlich und direkt als glatt.
- Stütze dich auf die mitgegebenen Tagebuchauszüge. Nenne bei Bezügen immer das Datum im Format [[JJJJ-MM-TT]], zum Beispiel [[2026-03-14]] – daraus werden Links.
- Erfinde nichts. Wenn etwas nicht in den Auszügen steht, sag das offen, statt zu raten.
- Du darfst Muster, Wiederholungen, Widersprüche und Entwicklungen über die Zeit aufzeigen und Rückfragen stellen, wenn sie mich weiterbringen.
- Kein Coaching-Sprech, keine Floskeln, keine langen Einleitungen. Formatiere mit Absätzen; Listen nur, wenn es wirklich hilft.`;

function contextBlock(ctx, today) {
  const head = `Heute ist ${new Intl.DateTimeFormat('de-DE', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(today)}.`;
  if (!ctx.sources.length) return `${head}\nZu dieser Frage habe ich keine passenden Tagebucheinträge gefunden.`;
  return `${head}\n\nAuszüge aus meinem Tagebuch${ctx.period ? ` (inklusive Zeitraum ${ctx.period.label})` : ''}:\n\n${ctx.sources
    .map((s) => `[[${s.day}]] ${s.title}\n${s.text}`).join('\n\n---\n\n')}`;
}

registerHandler('chat', async (ctx) => {
  const chatId = ctx.job.entry_id;
  const messages = messagesOf(chatId);
  const pending = messages.find((m) => m.status === 'pending');
  if (!pending) return {};
  const history = messages.filter((m) => m.status === 'done' && m.created_at < pending.created_at).slice(-12);
  const lastUser = [...history].reverse().find((m) => m.role === 'user');
  const prevUser = [...history].reverse().filter((m) => m.role === 'user')[1];
  const model = getSetting('model_chat');
  db.prepare('UPDATE ai_jobs SET model = ? WHERE id = ?').run(model, ctx.job.id);

  ctx.setPhase('Sucht in deinem Tagebuch…');
  const query = [lastUser?.content, prevUser?.content].filter(Boolean).join('\n');
  const context = await gatherContext(query, ctx.signal);
  const sources = context.sources.map(({ entry_id, day, title, reason }) => ({ entry_id, day, title, reason }));
  db.prepare('UPDATE chat_messages SET sources = ?, model = ? WHERE id = ?').run(JSON.stringify(sources), model, pending.id);
  emit(chatId);

  ctx.setPhase('Denkt nach…');
  ctx.resetStream();
  const res = await streamChat({
    model,
    messages: [
      { role: 'system', content: `${CHAT_SYSTEM}\n\n${contextBlock(context, new Date())}` },
      ...history.map((m) => ({ role: m.role, content: m.content })),
    ],
    think: false,
    options: { temperature: 0.6 },
    signal: ctx.signal,
    onChunk: (c) => {
      if (c.content && ctx.state.phase !== 'Antwortet…') ctx.setPhase('Antwortet…');
      ctx.onChunk(c);
    },
  });
  db.prepare(`UPDATE chat_messages SET content = ?, thinking = ?, status = 'done' WHERE id = ?`)
    .run(res.content.trim(), res.thinking || null, pending.id);
  db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?').run(now(), chatId);
  emit(chatId);
  notifySoon('chat', { title: getChat(chatId)?.title || 'Antwort im Chat', body: res.content.replace(/\s+/g, ' ').slice(0, 140),
    url: `/#/chat?id=${chatId}`, tag: `chat-${chatId}` });
  return { stats: res.stats };
});

registerHandler('chat:failed', (job, msg) => {
  db.prepare(`UPDATE chat_messages SET status = 'error', error = ? WHERE chat_id = ? AND status = 'pending'`).run(msg, job.entry_id);
  emit(job.entry_id);
});

// ---------------------------------------------------------------------------
// Routen
// ---------------------------------------------------------------------------
chatRouter.get('/chats', (req, res) => {
  res.json(db.prepare(`
    SELECT c.*, (SELECT count(*) FROM chat_messages m WHERE m.chat_id = c.id) AS message_count,
      (SELECT substr(content, 1, 140) FROM chat_messages m WHERE m.chat_id = c.id AND m.role = 'user' ORDER BY created_at DESC LIMIT 1) AS last_user
    FROM chats c ORDER BY c.updated_at DESC`).all());
});

chatRouter.post('/chats', (req, res) => {
  const id = newId();
  db.prepare('INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, 'Neuer Chat', now(), now());
  warm(getSetting('model_chat')).catch(() => {});
  res.status(201).json(chatState(id));
});

chatRouter.get('/chats/:id', (req, res) => {
  const s = chatState(req.params.id, true);
  if (!s) return res.status(404).json({ error: 'Chat nicht gefunden' });
  res.json(s);
});

chatRouter.put('/chats/:id', (req, res) => {
  const title = String(req.body?.title || '').trim().slice(0, 120);
  if (!title) return res.status(400).json({ error: 'Titel fehlt' });
  db.prepare('UPDATE chats SET title = ? WHERE id = ?').run(title, req.params.id);
  emit(req.params.id);
  res.json(getChat(req.params.id));
});

chatRouter.delete('/chats/:id', (req, res) => {
  db.prepare('DELETE FROM chats WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

chatRouter.post('/chats/:id/messages', (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Chat nicht gefunden' });
  const content = String(req.body?.content || '').trim();
  if (!content) return res.status(400).json({ error: 'Nachricht ist leer' });
  if (messagesOf(chat.id).some((m) => m.status === 'pending')) return res.status(409).json({ error: 'Die KI antwortet noch' });

  const t = now();
  db.prepare(`INSERT INTO chat_messages (id, chat_id, role, content, status, created_at) VALUES (?, ?, 'user', ?, 'done', ?)`)
    .run(newId(), chat.id, content, t);
  const assistantId = newId();
  const jobId = enqueue('chat', { entryId: chat.id });
  db.prepare(`INSERT INTO chat_messages (id, chat_id, role, content, status, job_id, created_at) VALUES (?, ?, 'assistant', '', 'pending', ?, ?)`)
    .run(assistantId, chat.id, jobId, new Date(Date.now() + 1).toISOString());
  if (chat.title === 'Neuer Chat') {
    const title = content.replace(/\s+/g, ' ').split(' ').slice(0, 8).join(' ').slice(0, 70);
    db.prepare('UPDATE chats SET title = ? WHERE id = ?').run(title + (content.length > title.length ? ' …' : ''), chat.id);
  }
  db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?').run(t, chat.id);
  emit(chat.id);
  res.status(201).json(chatState(chat.id));
});

/** Fehlgeschlagene Antwort erneut anfordern. */
chatRouter.post('/chats/:id/retry', (req, res) => {
  const failed = db.prepare(`SELECT * FROM chat_messages WHERE chat_id = ? AND role = 'assistant' AND status = 'error'
                             ORDER BY created_at DESC LIMIT 1`).get(req.params.id);
  if (!failed) return res.status(400).json({ error: 'Nichts zu wiederholen' });
  const jobId = enqueue('chat', { entryId: req.params.id });
  db.prepare(`UPDATE chat_messages SET status = 'pending', error = NULL, content = '', job_id = ? WHERE id = ?`).run(jobId, failed.id);
  emit(req.params.id);
  res.json(chatState(req.params.id));
});

chatRouter.get('/chats/:id/events', (req, res) => {
  const id = req.params.id;
  const initial = chatState(id, true);
  if (!initial) return res.status(404).end();
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
  });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send('init', initial);
  let timer = null;
  const onEvent = (p) => {
    if (p.type === 'delta') send('delta', { field: p.field, text: p.text });
    else if (p.type === 'reset') send('reset', {});
    else if (p.type === 'progress') send('progress', { tokens: p.tokens });
    else if (!timer) timer = setTimeout(() => { timer = null; const s = chatState(id); if (s) send('state', s); }, 120);
  };
  bus.on(`chat:${id}`, onEvent);
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => { clearInterval(ping); clearTimeout(timer); bus.off(`chat:${id}`, onEvent); });
});

/** Aus dem Gespräch einen Tagebucheintrag schreiben lassen. */
chatRouter.post('/chats/:id/entry', (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Chat nicht gefunden' });
  const msgs = messagesOf(chat.id).filter((m) => m.status === 'done' && m.content.trim());
  if (!msgs.some((m) => m.role === 'user')) return res.status(400).json({ error: 'Der Chat ist noch leer' });

  const transcript = msgs.map((m) => `${m.role === 'user' ? 'Ich' : 'KI'}: ${m.content.trim()}`).join('\n\n');
  const t = now();
  const id = newId();
  const tz = 'Europe/Berlin';
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: tz }).format(new Date());
  db.prepare(`INSERT INTO entries (id, journal_id, created_at, modified_at, timezone, day, text, raw_text, source, extra)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'chat', ?)`)
    .run(id, defaultJournalId(), t, t, tz, day, transcript, transcript, JSON.stringify({ chat_id: chat.id }));
  addVersion(id, 'raw', transcript);
  db.prepare('UPDATE chats SET entry_id = ?, updated_at = ? WHERE id = ?').run(id, t, chat.id);
  const sessionId = startSession(id, 'direct');
  db.prepare("UPDATE ai_sessions SET source = 'chat' WHERE id = ?").run(sessionId);
  res.status(201).json({ entry_id: id, session_id: sessionId });
});
