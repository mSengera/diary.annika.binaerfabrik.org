import { db, newId } from '../db.js';
import { registerHandler, enqueue, bus, getJob, publicJob, liveState } from './jobs.js';
import { streamChat, getSetting, warm, loadedModels } from './ollama.js';
import * as P from './prompts.js';
import { relatedPast, embedEntry, stripMedia, entriesNeedingEmbedding, styleExamples } from './memory.js';
import { recapContext } from './periods.js';
import { notifySoon } from '../push.js';

const now = () => new Date().toISOString();
const parse = (v, fb) => { try { return v == null ? fb : JSON.parse(v); } catch { return fb; } };
const MEDIA_RE = /!\[[^\]]*\]\(dayone-moment:[^)]*\)/g;
const MOMENT_RE = /dayone-moment:\/*(?:(?:video|audio|pdfAttachment)\/)?([A-Za-z0-9-]+)/g;

// ---------------------------------------------------------------------------
// Lese-Helfer
// ---------------------------------------------------------------------------
export const getSession = (id) => db.prepare('SELECT * FROM ai_sessions WHERE id = ?').get(id);
export const latestSession = (entryId) =>
  db.prepare('SELECT * FROM ai_sessions WHERE entry_id = ? ORDER BY created_at DESC LIMIT 1').get(entryId);
const getEntry = (id) => db.prepare('SELECT * FROM entries WHERE id = ?').get(id);

export function questionsOf(sessionId) {
  return db.prepare('SELECT * FROM ai_questions WHERE session_id = ? ORDER BY round, idx').all(sessionId)
    .map((q) => ({ ...q, skipped: !!q.skipped, refs: parse(q.refs, []) }));
}

export function publicSession(s) {
  if (!s) return null;
  return {
    id: s.id, entry_id: s.entry_id, mode: s.mode, status: s.status, raw_text: s.raw_text,
    unclear: parse(s.unclear, []), context: parse(s.context, []), auto_finished: !!s.auto_finished,
    error: s.error, created_at: s.created_at, updated_at: s.updated_at, source: s.source,
  };
}

const currentJob = (sessionId) =>
  db.prepare(`SELECT * FROM ai_jobs WHERE session_id = ? ORDER BY created_at DESC LIMIT 1`).get(sessionId);

/** Vollständiger Zustand einer Sitzung für die Oberfläche. */
export function sessionState(sessionId, { withStream = false } = {}) {
  const s = getSession(sessionId);
  if (!s) return null;
  const job = currentJob(sessionId);
  const out = { session: publicSession(s), questions: questionsOf(sessionId), job: publicJob(job) };
  if (withStream && job) {
    const st = liveState(job.id);
    out.stream = { jobId: job.id, thinking: st?.thinking ?? job.thinking ?? '', content: st?.content ?? job.output ?? '' };
  }
  return out;
}

export function corrections() {
  return db.prepare('SELECT original, corrected FROM word_corrections ORDER BY count DESC, updated_at DESC LIMIT 80').all();
}

function setStatus(sessionId, status, extra = {}) {
  const fields = { status, updated_at: now(), ...extra };
  const keys = Object.keys(fields);
  db.prepare(`UPDATE ai_sessions SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
    .run(...keys.map((k) => fields[k]), sessionId);
  bus.emit(`session:${sessionId}`, { type: 'state' });
  bus.emit('jobs', { type: 'state' });
}

export function addVersion(entryId, source, text, extra = {}) {
  const t = now();
  db.prepare(`INSERT INTO entry_versions (id, entry_id, source, text, model, prompt_version, job_id, session_id, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(newId(), entryId, source, text, extra.model ?? null, extra.prompt_version ?? null, extra.job_id ?? null,
      extra.session_id ?? null, t, t);
}

/** Manuelle Änderungen werden zu Versionen zusammengefasst (eine pro 30 Minuten Bearbeitung). */
export function trackManualEdit(entryId, newText) {
  const last = db.prepare('SELECT * FROM entry_versions WHERE entry_id = ? ORDER BY created_at DESC LIMIT 1').get(entryId);
  if (last?.text === newText) return;
  if (last?.source === 'manual' && Date.now() - Date.parse(last.updated_at) < 30 * 60 * 1000) {
    db.prepare('UPDATE entry_versions SET text = ?, updated_at = ? WHERE id = ?').run(newText, now(), last.id);
  } else if (newText.trim()) {
    addVersion(entryId, 'manual', newText);
  }
}

// ---------------------------------------------------------------------------
// Prüfungen
// ---------------------------------------------------------------------------
const norm = (s) => (s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Stimmt das Zitat (weitgehend) mit dem Text überein? Schützt vor erfundenen Bezügen. */
function anchorOk(anchor, sources) {
  const words = norm(anchor).split(' ').filter((w) => w.length > 2);
  if (words.length < 2) return false;
  const hay = new Set(norm(sources.join(' ')).split(' '));
  const hits = words.filter((w) => hay.has(w)).length;
  return hits / words.length >= 0.75;
}

/** Holt vollständige Objekte aus einem noch unvollständigen JSON-Array (für Streaming). */
function completeObjects(buf, key = 'questions') {
  const k = buf.indexOf(`"${key}"`);
  if (k < 0) return [];
  const start = buf.indexOf('[', k);
  if (start < 0) return [];
  const out = [];
  let depth = 0, inStr = false, esc = false, objStart = -1;
  for (let i = start + 1; i < buf.length; i++) {
    const c = buf[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') { if (depth === 0) objStart = i; depth++; }
    else if (c === '}') {
      depth--;
      if (depth === 0 && objStart >= 0) {
        try { out.push(JSON.parse(buf.slice(objStart, i + 1))); } catch { /* unvollständig */ }
        objStart = -1;
      }
    } else if (c === ']' && depth === 0) break;
  }
  return out;
}

function insertQuestion(sessionId, round, idx, q, refs = []) {
  db.prepare(`INSERT INTO ai_questions (id, session_id, round, idx, kind, question, anchor, why, refs, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(newId(), sessionId, round, idx, q.kind || null, q.question.trim(), q.anchor || null, q.why || null,
      JSON.stringify(refs), now());
}

async function phaseForModel(ctx, model, loadedText) {
  const loaded = (await loadedModels()).includes(model);
  ctx.setPhase(loaded ? loadedText : 'Modell wird geladen…');
  return loaded;
}

// ---------------------------------------------------------------------------
// Ablauf
// ---------------------------------------------------------------------------
export function startSession(entryId, mode = 'questions') {
  const entry = getEntry(entryId);
  if (!entry) throw Object.assign(new Error('Eintrag nicht gefunden'), { status: 404 });
  const active = latestSession(entryId);
  if (active && !['done', 'error'].includes(active.status)) return active.id;
  if (!stripMedia(entry.raw_text ?? entry.text)) throw Object.assign(new Error('Der Eintrag ist noch leer.'), { status: 400 });

  if (entry.raw_text == null) {
    db.prepare('UPDATE entries SET raw_text = text WHERE id = ?').run(entryId);
    addVersion(entryId, 'raw', entry.text);
  }
  const raw = entry.raw_text ?? entry.text;
  const id = newId();
  db.prepare(`INSERT INTO ai_sessions (id, entry_id, mode, status, raw_text, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(id, entryId, mode, mode === 'direct' ? 'writing' : 'asking', raw, now(), now());
  enqueue(mode === 'direct' ? 'write' : 'questions', { sessionId: id, entryId });
  return id;
}

export function saveAnswer(questionId, { answer, skipped }) {
  const q = db.prepare('SELECT * FROM ai_questions WHERE id = ?').get(questionId);
  if (!q) throw Object.assign(new Error('Frage nicht gefunden'), { status: 404 });
  db.prepare('UPDATE ai_questions SET answer = ?, skipped = ?, answered_at = ? WHERE id = ?')
    .run(answer ?? q.answer, skipped ? 1 : 0, now(), questionId);
  db.prepare('UPDATE ai_sessions SET updated_at = ? WHERE id = ?').run(now(), q.session_id);
  return q.session_id;
}

export function saveUnclear(sessionId, list) {
  const s = getSession(sessionId);
  if (!s) throw Object.assign(new Error('Sitzung nicht gefunden'), { status: 404 });
  const current = parse(s.unclear, []);
  const byOriginal = Object.fromEntries((list || []).map((u) => [u.original, u.corrected]));
  const next = current.map((u) => (u.original in byOriginal ? { ...u, corrected: byOriginal[u.original]?.trim() || null } : u));
  db.prepare('UPDATE ai_sessions SET unclear = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(next), now(), sessionId);
  const up = db.prepare(`INSERT INTO word_corrections (original, corrected, count, updated_at) VALUES (?, ?, 1, ?)
                         ON CONFLICT(original) DO UPDATE SET corrected = excluded.corrected, count = count + 1, updated_at = excluded.updated_at`);
  for (const u of next) if (u.corrected && u.corrected !== u.original) up.run(u.original, u.corrected, now());
  return next;
}

/** Weiter im Ablauf: nach Rückfragen → Verständnisfragen, danach → Schreiben. */
export function advance(sessionId, { skipRest = false } = {}) {
  const s = getSession(sessionId);
  if (!s) throw Object.assign(new Error('Sitzung nicht gefunden'), { status: 404 });
  if (skipRest || s.status === 'clarifying') {
    setStatus(sessionId, 'writing');
    enqueue('write', { sessionId, entryId: s.entry_id });
  } else if (s.status === 'answering' && s.source === 'recap') {
    setStatus(sessionId, 'writing');
    enqueue('write', { sessionId, entryId: s.entry_id });
  } else if (s.status === 'answering') {
    setStatus(sessionId, 'clarifying_pending');
    enqueue('clarify', { sessionId, entryId: s.entry_id });
  }
  warm(getSetting('model_write')).catch(() => {});
}

export function regenerate(sessionId) {
  const s = getSession(sessionId);
  if (!s) throw Object.assign(new Error('Sitzung nicht gefunden'), { status: 404 });
  setStatus(sessionId, 'writing', { error: null });
  enqueue('write', { sessionId, entryId: s.entry_id });
}

export function retry(sessionId) {
  const s = getSession(sessionId);
  const job = currentJob(sessionId);
  if (!s || !job) throw Object.assign(new Error('Nichts zu wiederholen'), { status: 400 });
  const status = { questions: 'asking', clarify: 'clarifying_pending', write: 'writing' }[job.type] || 'writing';
  setStatus(sessionId, status, { error: null });
  enqueue(job.type, { sessionId, entryId: s.entry_id });
}

export function warmFor(purpose) {
  const model = getSetting(purpose === 'write' ? 'model_write' : 'model_questions');
  warm(model).catch((err) => console.warn('[warm]', model, err.message));
  return model;
}

// ---------------------------------------------------------------------------
// Job-Handler
// ---------------------------------------------------------------------------
async function recapQuestions(ctx, s, entry, recap, model) {
  const raw = s.raw_text;
  await phaseForModel(ctx, model, 'Liest den Zeitraum…');
  db.prepare('DELETE FROM ai_questions WHERE session_id = ? AND round = 1').run(s.id);
  ctx.resetStream();
  let seen = 0, accepted = 0;
  const take = (objs) => {
    while (seen < objs.length) {
      const q = objs[seen++];
      if (accepted >= 5 || !q?.question || !anchorOk(q.anchor, [raw])) continue;
      const refs = (q.refs || []).map((d) => recap.refFor(String(d).slice(0, 10))).filter(Boolean);
      insertQuestion(s.id, 1, accepted++, q, refs);
      ctx.setPhase(`Formuliert Frage ${accepted + 1}…`);
    }
  };
  const res = await streamChat({
    model,
    messages: [
      { role: 'system', content: P.RECAP_QUESTIONS_SYSTEM },
      { role: 'user', content: P.recapQuestionsUser({ label: `${recap.period.title} (${recap.period.label})`, material: raw }) },
    ],
    format: P.QUESTIONS_SCHEMA, think: false, options: { temperature: 0.5 }, signal: ctx.signal,
    onChunk: (c) => {
      if (!ctx.state.firstToken) ctx.setPhase('Formuliert Frage 1…');
      ctx.onChunk(c);
      take(completeObjects(ctx.state.content));
    },
  });
  const data = parse(res.content, null);
  if (data) take(data.questions || []);
  if (accepted === 0) {
    setStatus(s.id, 'writing');
    enqueue('write', { sessionId: s.id, entryId: entry.id });
  } else {
    setStatus(s.id, 'answering');
    notifyQuestions(s, entry, `${recap.period.title}: Rückfragen sind bereit`);
  }
  return { stats: res.stats };
}

function notifyQuestions(s, entry, title) {
  const first = db.prepare('SELECT question FROM ai_questions WHERE session_id = ? ORDER BY round DESC, idx LIMIT 1').get(s.id);
  notifySoon('questions', { title, body: first?.question || '', url: `/#/entries?id=${entry.id}&ai=1`, tag: `questions-${entry.id}` });
}

registerHandler('questions', async (ctx) => {
  const s = getSession(ctx.job.session_id);
  const entry = getEntry(s.entry_id);
  const model = getSetting('model_questions');
  db.prepare('UPDATE ai_jobs SET model = ? WHERE id = ?').run(model, ctx.job.id);
  if (s.source === 'recap') {
    const recap = recapContext(entry.id);
    if (recap) return recapQuestions(ctx, s, entry, recap, model);
  }
  const raw = stripMedia(s.raw_text);

  ctx.setPhase('Sucht Bezüge in früheren Einträgen…');
  const past = await relatedPast({ entryId: entry.id, day: entry.day, raw, signal: ctx.signal });
  db.prepare('UPDATE ai_sessions SET context = ? WHERE id = ?')
    .run(JSON.stringify(past.map(({ entry_id, day, reason }) => ({ entry_id, day, reason }))), s.id);

  await phaseForModel(ctx, model, 'Liest deinen Eintrag…');
  db.prepare('DELETE FROM ai_questions WHERE session_id = ? AND round = 1').run(s.id);
  ctx.resetStream();

  const known = corrections();
  const sources = [raw, ...past.map((p) => p.text)];
  let seen = 0;
  let accepted = 0;
  const take = (objs) => {
    while (seen < objs.length) {
      const q = objs[seen++];
      if (accepted >= 5 || !q?.question) continue;
      const ok = anchorOk(q.anchor, q.kind === 'vergangenheit' ? sources : [raw]);
      if (!ok) { console.log('[questions] verworfen (Zitat nicht im Text):', q.question); continue; }
      const refs = (q.refs || []).flatMap((d) => past.filter((p) => p.day === String(d).slice(0, 10)))
        .map((p) => ({ entry_id: p.entry_id, day: p.day }));
      insertQuestion(s.id, 1, accepted++, q, refs);
      ctx.setPhase(`Formuliert Frage ${accepted + 1}…`);
    }
  };

  const res = await streamChat({
    model,
    messages: [
      { role: 'system', content: P.QUESTIONS_SYSTEM },
      { role: 'user', content: P.questionsUser({ day: entry.day, raw, past, corrections: known }) },
    ],
    format: P.QUESTIONS_SCHEMA,
    think: false,
    options: { temperature: 0.5 },
    signal: ctx.signal,
    onChunk: (c) => {
      if (!ctx.state.firstToken) ctx.setPhase('Formuliert Frage 1…');
      ctx.onChunk(c);
      take(completeObjects(ctx.state.content));
    },
  });

  const data = parse(res.content, null);
  if (data) take(data.questions || []);
  const knownSet = new Set(known.map((k) => k.original.toLowerCase()));
  const rawNorm = norm(raw);
  const unclear = (data?.unclear || [])
    .filter((u) => u.original && norm(u.original) && rawNorm.includes(norm(u.original)) && !knownSet.has(u.original.toLowerCase()))
    .slice(0, 6)
    .map((u) => {
      const guesses = [...new Set((u.guesses || (u.guess ? [u.guess] : []))
        .map((g) => String(g).replace(/\(.*?\)/g, '').replace(/["'„“‚‘]/g, '').trim())
        .filter((g) => g && g.length <= 40 && g.toLowerCase() !== u.original.toLowerCase()))].slice(0, 3);
      return { original: u.original, guess: guesses.join(' / '), corrected: null };
    });
  db.prepare('UPDATE ai_sessions SET unclear = ? WHERE id = ?').run(JSON.stringify(unclear), s.id);

  if (accepted === 0 && unclear.length === 0) {
    setStatus(s.id, 'writing');
    enqueue('write', { sessionId: s.id, entryId: entry.id });
  } else {
    setStatus(s.id, 'answering');
    notifyQuestions(s, entry, 'Rückfragen sind bereit');
  }
  return { stats: res.stats };
});

registerHandler('clarify', async (ctx) => {
  const s = getSession(ctx.job.session_id);
  const entry = getEntry(s.entry_id);
  const model = getSetting('model_questions');
  db.prepare('UPDATE ai_jobs SET model = ? WHERE id = ?').run(model, ctx.job.id);
  const raw = stripMedia(s.raw_text);
  const questions = questionsOf(s.id).filter((q) => q.round === 1);

  await phaseForModel(ctx, model, 'Prüft, ob noch etwas unklar ist…');
  db.prepare('DELETE FROM ai_questions WHERE session_id = ? AND round = 2').run(s.id);
  ctx.resetStream();

  const sources = [raw, ...questions.map((q) => q.answer || '')];
  const res = await streamChat({
    model,
    messages: [
      { role: 'system', content: P.CLARIFY_SYSTEM },
      { role: 'user', content: P.clarifyUser({ day: entry.day, raw, questions, unclear: parse(s.unclear, []), corrections: corrections() }) },
    ],
    format: P.CLARIFY_SCHEMA,
    think: false,
    options: { temperature: 0.3 },
    signal: ctx.signal,
    onChunk: (c) => ctx.onChunk(c),
  });
  const data = parse(res.content, { questions: [] });
  const valid = (data.questions || []).filter((q) => q.question && anchorOk(q.anchor, sources)).slice(0, 3);
  valid.forEach((q, i) => insertQuestion(s.id, 2, i, { ...q, kind: 'verstaendnis' }));

  if (valid.length) { setStatus(s.id, 'clarifying'); notifyQuestions(s, entry, 'Noch kurz ein paar Verständnisfragen'); }
  else {
    setStatus(s.id, 'writing');
    enqueue('write', { sessionId: s.id, entryId: entry.id });
  }
  return { stats: res.stats };
});

function cleanOutput(text) {
  return (text || '')
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/^\s*```(?:markdown|md)?\s*\n/, '')
    .replace(/\n```\s*$/, '')
    .trim();
}

registerHandler('write', async (ctx) => {
  const s = getSession(ctx.job.session_id);
  const entry = getEntry(s.entry_id);
  const model = getSetting('model_write');
  db.prepare('UPDATE ai_jobs SET model = ? WHERE id = ?').run(model, ctx.job.id);
  const raw = stripMedia(s.raw_text);
  const questions = questionsOf(s.id);
  const recap = s.source === 'recap' ? recapContext(entry.id) : null;
  if (recap) {
    const mat = recap.freshMaterial();
    if (mat.trim()) {
      s.raw_text = mat;
      db.prepare('UPDATE ai_sessions SET raw_text = ? WHERE id = ?').run(mat, s.id);
      db.prepare('UPDATE entries SET raw_text = ? WHERE id = ?').run(mat, entry.id);
    }
  }

  ctx.setPhase('Sucht passende Stilvorbilder…');
  const examples = recap?.examples?.length ? recap.examples : await styleExamples({ entryId: entry.id, raw, signal: ctx.signal });

  await phaseForModel(ctx, model, 'Denkt nach…');
  ctx.resetStream();
  const messages = recap
    ? [
      { role: 'system', content: P.RECAP_WRITE_SYSTEM },
      { role: 'user', content: P.recapWriteUser({ type: recap.period.type, label: `${recap.period.title} (${recap.period.label})`, material: s.raw_text, questions, examples }) },
    ]
    : [
      { role: 'system', content: P.WRITE_SYSTEM },
      { role: 'user', content: P.writeUser({ day: entry.day, raw, questions, unclear: parse(s.unclear, []), corrections: corrections(), examples, fromChat: s.source === 'chat' }) },
    ];
  const res = await streamChat({
    model,
    messages,
    think: true,
    options: { temperature: 0.5 },
    signal: ctx.signal,
    onChunk: (c) => {
      if (c.thinking && ctx.state.phase !== 'Denkt nach…' && !ctx.state.content) ctx.setPhase('Denkt nach…');
      if (c.content && ctx.state.phase !== 'Schreibt den Eintrag…') ctx.setPhase('Schreibt den Eintrag…');
      ctx.onChunk(c);
    },
  });

  let text = cleanOutput(res.content);
  if (text.length < 40) throw new Error('Das Modell hat keinen brauchbaren Text geliefert.');

  // Fotos & Medien aus Rohtext und bisherigem Eintrag bleiben erhalten
  const media = recap ? [] : [...new Set([...(s.raw_text.match(MEDIA_RE) || []), ...(entry.text.match(MEDIA_RE) || [])])];
  if (media.length) text += `\n\n${media.join('\n')}`;

  db.prepare('UPDATE entries SET text = ?, modified_at = ? WHERE id = ?').run(text, now(), entry.id);
  db.prepare('UPDATE attachments SET sort = 9999 WHERE entry_id = ?').run(entry.id);
  const st = db.prepare('UPDATE attachments SET sort = ? WHERE id = ? AND entry_id = ?');
  [...text.matchAll(MOMENT_RE)].forEach((m, i) => st.run(i, m[1], entry.id));

  addVersion(entry.id, 'ai', text, { model, prompt_version: P.PROMPT_VERSION, job_id: ctx.job.id, session_id: s.id });
  setStatus(s.id, 'done', { error: null });
  const title = (text.split('\n').find((l) => l.trim()) || '').replace(/^#+\s*/, '').trim();
  notifySoon('write', {
    title: recap ? 'Dein Rückblick ist fertig' : 'Dein Eintrag ist fertig',
    body: title || 'Tippen zum Lesen', url: `/#/entries?id=${entry.id}`, tag: `entry-${entry.id}`,
  });
  enqueue('embed', { entryId: entry.id });
  bus.emit('entries', { type: 'changed', entryId: entry.id });
  return { stats: { ...res.stats, style_examples: examples.map(({ entry_id, day }) => ({ entry_id, day })) } };
});

const failed = (job, msg) => { if (job.session_id) setStatus(job.session_id, 'error', { error: msg }); };
registerHandler('questions:failed', failed);
registerHandler('clarify:failed', failed);
registerHandler('write:failed', failed);

registerHandler('embed', async (ctx) => {
  if (ctx.job.entry_id) {
    ctx.setPhase('Aktualisiert das Gedächtnis…');
    await embedEntry(ctx.job.entry_id, ctx.signal);
    return {};
  }
  // In Portionen, damit Rückfragen und Schreiben zwischendurch Vorrang haben
  const all = entriesNeedingEmbedding();
  const batch = all.slice(0, 12);
  let i = 0, failed = 0;
  for (const id of batch) {
    ctx.setPhase(`Gedächtnis aufbauen: noch ${all.length - i++} Einträge`);
    try { await embedEntry(id, ctx.signal); }
    catch (err) { if (ctx.signal.aborted) throw err; failed++; console.warn('[embed]', id, err.message); }
  }
  if (all.length > batch.length && failed < batch.length) enqueue('embed');
  return { stats: { entries: batch.length, remaining: all.length - batch.length } };
});

// ---------------------------------------------------------------------------
// Hintergrund: offene Sitzungen nach X Tagen automatisch abschließen
// ---------------------------------------------------------------------------
export function autoFinish() {
  const days = Number(getSetting('auto_finish_days')) || 0;
  if (days <= 0) return;
  const cutoff = new Date(Date.now() - days * 86400000).toISOString();
  const stale = db.prepare(`SELECT id, entry_id FROM ai_sessions WHERE status IN ('answering', 'clarifying') AND updated_at < ?`).all(cutoff);
  for (const s of stale) {
    setStatus(s.id, 'writing', { auto_finished: 1 });
    enqueue('write', { sessionId: s.id, entryId: s.entry_id });
  }
}

export function scheduleBackground() {
  setInterval(autoFinish, 10 * 60 * 1000).unref();
  setTimeout(autoFinish, 15_000).unref();
  const pending = db.prepare(`SELECT 1 FROM ai_jobs WHERE type = 'embed' AND entry_id IS NULL AND status IN ('queued','running')`).get();
  if (!pending && entriesNeedingEmbedding().length) enqueue('embed');
}

export { getJob };
