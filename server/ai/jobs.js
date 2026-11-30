import { EventEmitter } from 'node:events';
import { db, newId } from '../db.js';

/**
 * Einfache, persistente Job-Warteschlange. Es läuft immer nur ein Job gleichzeitig,
 * weil Ollama auf einer GPU ohnehin seriell arbeitet. Fortschritt wird live über
 * den EventEmitter verteilt (→ Server-Sent Events).
 */
export const bus = new EventEmitter();
bus.setMaxListeners(200);

const PRIORITY = { chat: 0, questions: 0, clarify: 0, write: 1, summary: 2, embed: 3 };
const MAX_ATTEMPTS = 3;
const STALL_BEFORE_FIRST_TOKEN_MS = 180_000; // Laden + Einlesen kann dauern
const STALL_AFTER_FIRST_TOKEN_MS = 45_000;

const handlers = {};
export const registerHandler = (type, fn) => { handlers[type] = fn; };

/** Live-Zustand laufender Jobs (nur im Speicher). */
const live = new Map();
export const liveState = (jobId) => live.get(jobId);

const now = () => new Date().toISOString();

export function enqueue(type, { sessionId = null, entryId = null, model = null } = {}) {
  const id = newId();
  db.prepare(`INSERT INTO ai_jobs (id, type, session_id, entry_id, status, priority, model, created_at)
              VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)`)
    .run(id, type, sessionId, entryId, PRIORITY[type] ?? 1, model, now());
  if (sessionId) bus.emit(`session:${sessionId}`, { type: 'state' });
  setImmediate(kick);
  return id;
}

export const getJob = (id) => db.prepare('SELECT * FROM ai_jobs WHERE id = ?').get(id);

export function publicJob(job) {
  if (!job) return null;
  const st = live.get(job.id);
  return {
    id: job.id, type: job.type, status: job.status, model: job.model, attempts: job.attempts,
    error: job.error, created_at: job.created_at, started_at: job.started_at, finished_at: job.finished_at,
    phase: st?.phase ?? null,
    tokens: st?.tokens ?? 0,
    last_activity: st?.lastActivity ?? null,
    queue_position: job.status === 'queued'
      ? db.prepare(`SELECT count(*) AS n FROM ai_jobs WHERE status IN ('queued','running')
                    AND (priority < ? OR (priority = ? AND created_at < ?))`).get(job.priority, job.priority, job.created_at).n
      : 0,
  };
}

// ---------------------------------------------------------------------------
// Pause: Warteschlange anhalten (übersteht Neustarts, Zustand liegt in der DB)
// ---------------------------------------------------------------------------
export const isPaused = () => db.prepare("SELECT value FROM settings WHERE key = 'queue_paused'").get()?.value === '1';

export function pauseQueue() {
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('queue_paused', '1')").run();
  for (const [, st] of live) st.abort.abort(new Error('PAUSED'));
  bus.emit('jobs', { type: 'state' });
}

export function resumeQueue() {
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('queue_paused', '0')").run();
  bus.emit('jobs', { type: 'state' });
  setImmediate(kick);
}

let running = false;
export async function kick() {
  if (running || isPaused()) return;
  running = true;
  try {
    for (;;) {
      if (isPaused()) break;
      const job = db.prepare(`SELECT * FROM ai_jobs WHERE status = 'queued'
                              ORDER BY priority, created_at LIMIT 1`).get();
      if (!job) break;
      await run(job);
    }
  } finally {
    running = false;
  }
}

async function run(job) {
  const handler = handlers[job.type];
  const emit = (payload) => {
    if (job.session_id) bus.emit(`session:${job.session_id}`, payload);
    if (job.type === 'chat' && job.entry_id) bus.emit(`chat:${job.entry_id}`, payload);
    bus.emit('jobs', { jobId: job.id, ...payload });
  };

  for (let attempt = job.attempts + 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const abort = new AbortController();
    const state = {
      phase: attempt > 1 ? `Neuer Versuch (${attempt}/${MAX_ATTEMPTS})…` : 'Startet…',
      thinking: '', content: '', tokens: 0, firstToken: false,
      lastActivity: Date.now(), abort,
    };
    live.set(job.id, state);
    db.prepare(`UPDATE ai_jobs SET status = 'running', attempts = ?, started_at = ?, error = NULL WHERE id = ?`)
      .run(attempt, now(), job.id);
    emit({ type: 'state' });

    const watchdog = setInterval(() => {
      const limit = state.firstToken ? STALL_AFTER_FIRST_TOKEN_MS : STALL_BEFORE_FIRST_TOKEN_MS;
      if (Date.now() - state.lastActivity > limit) abort.abort(new Error('STALL'));
    }, 3000);

    const ctx = {
      job: getJob(job.id),
      signal: abort.signal,
      state,
      setPhase(phase) { state.phase = phase; state.lastActivity = Date.now(); emit({ type: 'state' }); },
      onChunk({ thinking, content }) {
        state.firstToken = true;
        state.lastActivity = Date.now();
        state.tokens += 1;
        if (thinking) { state.thinking += thinking; emit({ type: 'delta', field: 'thinking', text: thinking, jobId: job.id }); }
        if (content) { state.content += content; emit({ type: 'delta', field: 'content', text: content, jobId: job.id }); }
        if (state.tokens % 25 === 0) emit({ type: 'progress', jobId: job.id, tokens: state.tokens });
      },
      resetStream() {
        state.thinking = ''; state.content = '';
        emit({ type: 'reset', jobId: job.id });
      },
      emit,
    };

    try {
      const result = await handler(ctx);
      clearInterval(watchdog);
      db.prepare(`UPDATE ai_jobs SET status = 'done', finished_at = ?, thinking = ?, output = ?, stats = ? WHERE id = ?`)
        .run(now(), state.thinking || null, state.content || null, JSON.stringify(result?.stats || null), job.id);
      live.delete(job.id);
      emit({ type: 'state' });
      return;
    } catch (err) {
      clearInterval(watchdog);
      if (abort.signal.aborted && abort.signal.reason?.message === 'PAUSED') {
        // Angehalten: zurück in die Warteschlange, vorne einreihen, ohne Versuch zu zählen
        db.prepare(`UPDATE ai_jobs SET status = 'queued', attempts = 0, started_at = NULL, error = NULL WHERE id = ?`).run(job.id);
        live.delete(job.id);
        emit({ type: 'state' });
        return;
      }
      const stalled = abort.signal.aborted && abort.signal.reason?.message === 'STALL';
      const msg = stalled ? 'Das Modell hat zu lange nichts geliefert (hängt).' : (err.message || String(err));
      console.error(`[job ${job.type} ${job.id}] Versuch ${attempt}: ${msg}`);
      db.prepare('UPDATE ai_jobs SET thinking = ?, output = ?, error = ? WHERE id = ?')
        .run(state.thinking || null, state.content || null, msg, job.id);
      const retryable = stalled || /fetch failed|ECONN|socket|terminated|Ollama 5\d\d/i.test(msg);
      if (retryable && attempt < MAX_ATTEMPTS) {
        state.phase = `${stalled ? 'Hing fest' : 'Verbindung unterbrochen'} – neuer Versuch…`;
        emit({ type: 'state' });
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }
      db.prepare(`UPDATE ai_jobs SET status = 'error', finished_at = ? WHERE id = ?`).run(now(), job.id);
      live.delete(job.id);
      await handlers[`${job.type}:failed`]?.(getJob(job.id), msg);
      emit({ type: 'state' });
      return;
    }
  }
}

/** Nach einem Neustart unterbrochene Jobs wieder einreihen. */
export function recoverJobs() {
  db.prepare(`UPDATE ai_jobs SET status = 'queued', attempts = 0 WHERE status = 'running'`).run();
  setImmediate(kick);
}
