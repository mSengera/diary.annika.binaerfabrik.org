import express from 'express';
import { db } from '../db.js';
import { bus, publicJob, kick, recoverJobs, isPaused, pauseQueue, resumeQueue } from './jobs.js';
import { allSettings, saveSettings, listModels } from './ollama.js';
import { stylePool } from './memory.js';
import { schedulePeriods } from './periods.js';
import {
  startSession, saveAnswer, saveUnclear, advance, regenerate, retry, warmFor, sessionState,
  latestSession, questionsOf, publicSession, addVersion, scheduleBackground,
} from './flow.js';

export const aiRouter = express.Router();
const parse = (v, fb) => { try { return v == null ? fb : JSON.parse(v); } catch { return fb; } };

// --- Einstellungen ----------------------------------------------------------
aiRouter.get('/ai/settings', (req, res) => res.json(allSettings()));
aiRouter.put('/ai/settings', (req, res) => res.json(saveSettings(req.body)));
aiRouter.get('/ai/models', async (req, res) => {
  try { res.json(await listModels()); }
  catch (err) { res.status(502).json({ error: `Ollama nicht erreichbar: ${err.message}` }); }
});
aiRouter.post('/ai/warm', (req, res) => {
  res.status(202).json({ model: warmFor(req.body?.purpose) });
});

// --- Sitzungen --------------------------------------------------------------
aiRouter.post('/entries/:id/ai', (req, res) => {
  const id = startSession(req.params.id, req.body?.mode === 'direct' ? 'direct' : 'questions');
  res.status(201).json(sessionState(id));
});

aiRouter.get('/entries/:id/ai', (req, res) => {
  const s = latestSession(req.params.id);
  res.json(s ? sessionState(s.id) : null);
});

aiRouter.get('/ai/sessions/:id', (req, res) => {
  const state = sessionState(req.params.id, { withStream: true });
  if (!state) return res.status(404).json({ error: 'Sitzung nicht gefunden' });
  res.json(state);
});

aiRouter.put('/ai/questions/:id', (req, res) => {
  const sessionId = saveAnswer(req.params.id, { answer: req.body?.answer, skipped: !!req.body?.skipped });
  res.json({ ok: true, session_id: sessionId });
});

aiRouter.put('/ai/sessions/:id/unclear', (req, res) => {
  res.json(saveUnclear(req.params.id, req.body?.unclear));
});

aiRouter.post('/ai/sessions/:id/next', (req, res) => {
  advance(req.params.id, { skipRest: !!req.body?.skipRest });
  res.json(sessionState(req.params.id));
});
aiRouter.post('/ai/sessions/:id/regenerate', (req, res) => {
  regenerate(req.params.id);
  res.json(sessionState(req.params.id));
});
aiRouter.post('/ai/sessions/:id/retry', (req, res) => {
  retry(req.params.id);
  res.json(sessionState(req.params.id));
});

/** Live-Updates per Server-Sent Events. */
aiRouter.get('/ai/sessions/:id/events', (req, res) => {
  const id = req.params.id;
  const initial = sessionState(id, { withStream: true });
  if (!initial) return res.status(404).end();
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send('init', initial);

  let timer = null;
  const onEvent = (p) => {
    if (p.type === 'delta') send('delta', { jobId: p.jobId, field: p.field, text: p.text });
    else if (p.type === 'reset') send('reset', { jobId: p.jobId });
    else if (p.type === 'progress') send('progress', { jobId: p.jobId, tokens: p.tokens });
    else if (!timer) {
      timer = setTimeout(() => { timer = null; const s = sessionState(id); if (s) send('state', s); }, 150);
    }
  };
  bus.on(`session:${id}`, onEvent);
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => {
    clearInterval(ping);
    clearTimeout(timer);
    bus.off(`session:${id}`, onEvent);
  });
});

/** Laufende KI-Aufträge (für die Statusanzeige in der Seitenleiste). */
aiRouter.get('/ai/jobs', (req, res) => {
  const jobs = db.prepare(`SELECT * FROM ai_jobs WHERE status IN ('queued','running') ORDER BY priority, created_at`).all();
  res.set('X-Queue-Paused', isPaused() ? '1' : '0');
  res.json(jobs.map((j) => ({ ...publicJob(j), paused: isPaused() })));
});

/** Überblick für die Seite „KI-Aufträge“: laufend, wartend, zuletzt fertig/fehlgeschlagen. */
aiRouter.get('/ai/jobs/overview', (req, res) => {
  const since = new Date(Date.now() - (Number(req.query.hours) || 12) * 3600 * 1000).toISOString();
  const rows = db.prepare(`
    SELECT j.*, e.text AS entry_text, e.period_key, e.kind
    FROM ai_jobs j LEFT JOIN entries e ON e.id = coalesce(j.entry_id, (SELECT s.entry_id FROM ai_sessions s WHERE s.id = j.session_id))
    WHERE j.status IN ('queued','running') OR j.created_at >= ? OR j.finished_at >= ?
    ORDER BY j.created_at`).all(since, since);
  const label = (j) => {
    if (j.type === 'summary') return `Kurzfassung ${j.entry_id?.split(':')[1] || ''}`;
    if (j.type === 'embed') return 'Gedächtnis aktualisieren';
    if (j.type === 'chat') return 'Chat-Antwort';
    const title = (j.entry_text || '').split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) || 'Eintrag';
    return title.slice(0, 90);
  };
  const jobs = rows.map((j) => {
    const pub = publicJob(j);
    const stats = parse(j.stats, null);
    return {
      ...pub, label: label(j), kind: j.kind, period_key: j.period_key,
      entry_id: j.type === 'chat' || j.type === 'summary' ? null : (j.entry_id || null),
      session_id: j.session_id, duration_s: stats?.total_s ?? (j.started_at && j.finished_at ? (Date.parse(j.finished_at) - Date.parse(j.started_at)) / 1000 : null),
      words: j.output ? (j.output.match(/[\p{L}\p{N}]+/gu) || []).length : null,
    };
  });
  const entryOf = (j) => j.entry_id || db.prepare('SELECT entry_id FROM ai_sessions WHERE id = ?').get(j.session_id)?.entry_id || null;
  for (const j of jobs) if (!j.entry_id && j.session_id) j.entry_id = entryOf(j);
  res.json({ jobs, paused: isPaused(), now: new Date().toISOString() });
});

aiRouter.post('/ai/queue/pause', (req, res) => { pauseQueue(); res.json({ paused: true }); });
aiRouter.post('/ai/queue/resume', (req, res) => { resumeQueue(); res.json({ paused: false }); });

aiRouter.get('/ai/jobs/:id/trace', (req, res) => {
  const job = db.prepare('SELECT id, type, model, thinking, output, stats, error FROM ai_jobs WHERE id = ?').get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Nicht gefunden' });
  res.json({ ...job, stats: parse(job.stats, null) });
});

// --- Stilvorbild -------------------------------------------------------------
aiRouter.put('/entries/:id/style', (req, res) => {
  const v = req.body?.style;
  const style = v === 1 || v === true ? 1 : v === 0 || v === false ? 0 : null;
  const r = db.prepare('UPDATE entries SET style = ? WHERE id = ?').run(style, req.params.id);
  if (!r.changes) return res.status(404).json({ error: 'Nicht gefunden' });
  res.json({ style, auto: stylePool().some((p) => p.id === req.params.id) });
});
aiRouter.get('/entries/:id/style', (req, res) => {
  const e = db.prepare('SELECT style FROM entries WHERE id = ?').get(req.params.id);
  if (!e) return res.status(404).json({ error: 'Nicht gefunden' });
  res.json({ style: e.style, auto: stylePool().some((p) => p.id === req.params.id) });
});

// --- Entstehung & Versionen -------------------------------------------------
aiRouter.get('/entries/:id/history', (req, res) => {
  const entry = db.prepare('SELECT id, raw_text FROM entries WHERE id = ?').get(req.params.id);
  if (!entry) return res.status(404).json({ error: 'Nicht gefunden' });
  const sessions = db.prepare('SELECT * FROM ai_sessions WHERE entry_id = ? ORDER BY created_at').all(entry.id).map((s) => ({
    ...publicSession(s),
    questions: questionsOf(s.id),
    jobs: db.prepare(`SELECT id, type, model, status, stats, error, created_at, started_at, finished_at,
                      thinking IS NOT NULL AS has_thinking FROM ai_jobs WHERE session_id = ? ORDER BY created_at`)
      .all(s.id).map((j) => ({ ...j, stats: parse(j.stats, null), has_thinking: !!j.has_thinking })),
  }));
  const versions = db.prepare(`SELECT id, source, text, model, prompt_version, job_id, session_id, created_at, updated_at
                               FROM entry_versions WHERE entry_id = ? ORDER BY created_at DESC`).all(entry.id);
  res.json({ raw_text: entry.raw_text, sessions, versions });
});

aiRouter.post('/entries/:id/versions/:vid/restore', (req, res) => {
  const v = db.prepare('SELECT * FROM entry_versions WHERE id = ? AND entry_id = ?').get(req.params.vid, req.params.id);
  if (!v) return res.status(404).json({ error: 'Version nicht gefunden' });
  db.prepare('UPDATE entries SET text = ?, modified_at = ? WHERE id = ?').run(v.text, new Date().toISOString(), req.params.id);
  addVersion(req.params.id, 'restore', v.text);
  res.json({ ok: true });
});

export function startAi() {
  recoverJobs();
  scheduleBackground();
  schedulePeriods();
  kick();
}
