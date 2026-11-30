import crypto from 'node:crypto';
import express from 'express';
import { db, newId, defaultJournalId } from '../db.js';
import { registerHandler, enqueue } from './jobs.js';
import { streamChat, getSetting } from './ollama.js';
import { stripMedia } from './memory.js';
import { startSession } from './flow.js';
import * as P from './prompts.js';

/**
 * Zeiträume (Woche/Monat/Jahr), Kurzfassungen und Rückblicke.
 * Schlüssel: week:2026-11-23 (Montag) · month:2026-11 · year:2026
 */
export const periodRouter = express.Router();

const pad = (n) => String(n).padStart(2, '0');
const iso = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const utc = (day) => new Date(`${day}T12:00:00Z`);
const addDays = (day, n) => { const d = utc(day); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const now = () => new Date().toISOString();
const todayBerlin = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Berlin' }).format(new Date());
const MONTHS = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
const fmtDay = (day, opts) => new Intl.DateTimeFormat('de-DE', { timeZone: 'UTC', ...opts }).format(utc(day));

export function mondayOf(day) {
  const d = utc(day);
  return addDays(day, -((d.getUTCDay() + 6) % 7));
}
export function isoWeek(day) {
  const d = utc(day);
  d.setUTCDate(d.getUTCDate() + 3 - ((d.getUTCDay() + 6) % 7)); // Donnerstag der Woche
  const y = d.getUTCFullYear();
  const firstThu = utc(`${y}-01-04`);
  firstThu.setUTCDate(firstThu.getUTCDate() + 3 - ((firstThu.getUTCDay() + 6) % 7));
  return { year: y, week: 1 + Math.round((d - firstThu) / (7 * 86400000)) };
}
function mondayOfIsoWeek(year, week) {
  const jan4 = `${year}-01-04`;
  return addDays(mondayOf(jan4), (week - 1) * 7);
}

export function period(type, key) {
  if (type === 'week') {
    const start = mondayOf(key);
    const end = addDays(start, 6);
    const { week } = isoWeek(start);
    return {
      type, key: `week:${start}`, start, end, week,
      label: `KW ${week} · ${fmtDay(start, { day: 'numeric', month: 'short' })} – ${fmtDay(end, { day: 'numeric', month: 'short', year: 'numeric' })}`,
      title: `Wochen-Recap KW ${week}`,
    };
  }
  if (type === 'month') {
    const [y, m] = key.slice(0, 7).split('-').map(Number);
    const start = `${y}-${pad(m)}-01`;
    const end = iso(new Date(Date.UTC(y, m, 0, 12)));
    return { type, key: `month:${y}-${pad(m)}`, start, end, label: `${MONTHS[m - 1]} ${y}`, title: `Monats-Recap ${MONTHS[m - 1]} ${y}` };
  }
  const y = Number(String(key).slice(0, 4));
  return { type: 'year', key: `year:${y}`, start: `${y}-01-01`, end: `${y}-12-31`, label: `${y}`, title: `Jahres-Recap ${y}` };
}
export const periodFromKey = (k) => { const [type, v] = k.split(':'); return period(type, v); };

const entriesIn = (p) => db.prepare(`SELECT id, day, created_at, text FROM entries WHERE kind = 'entry' AND day BETWEEN ? AND ?
                                     ORDER BY created_at`).all(p.start, p.end);
/** Nur Einträge mit genug Substanz fließen in Kurzfassungen und Rückblicke (Standard: ab 100 Wörtern). */
const relevantIn = (p) => {
  const min = Number(getSetting('recap_min_words')) || 0;
  return entriesIn(p).filter((e) => (stripMedia(e.text).match(/[\p{L}\p{N}]+/gu) || []).length >= min);
};
const recapOf = (p) => db.prepare(`SELECT e.id, e.text, e.day, e.extra,
    (SELECT s.status FROM ai_sessions s WHERE s.entry_id = e.id ORDER BY s.created_at DESC LIMIT 1) AS ai_status
    FROM entries e WHERE e.kind = 'recap' AND e.period_key = ? ORDER BY e.created_at DESC LIMIT 1`).get(p.key);
const titleOf = (text) => (stripMedia(text).split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) || '').slice(0, 120);
const plainLines = (t) => stripMedia(t).replace(/^#+\s*/gm, '').replace(/[*_]{2}/g, '');
const words = (t) => (stripMedia(t).match(/[\p{L}\p{N}]+/gu) || []).length;

// ---------------------------------------------------------------------------
// Material für Kurzfassungen und Rückblicke
// ---------------------------------------------------------------------------
function cap(text, n) { return text.length > n ? `${text.slice(0, n).replace(/\s+\S*$/, '')} …` : text; }

/** Rohmaterial eines Zeitraums – je größer der Zeitraum, desto verdichteter. */
export function material(p, { forRecap = false } = {}) {
  const parts = [];
  if (p.type === 'week') {
    for (const e of relevantIn(p)) parts.push(`[${e.day}] ${cap(stripMedia(e.text), forRecap ? 6000 : 2500)}`);
  } else if (p.type === 'month') {
    // Wochen-Rückblicke (falls vorhanden) + Einträge in gekürzter Form
    let w = mondayOf(p.start);
    while (w <= p.end) {
      const wp = period('week', w);
      const r = recapOf(wp);
      if (r && forRecap) parts.push(`Mein Wochen-Recap ${wp.label}:\n${cap(stripMedia(r.text), 3000)}`);
      w = addDays(w, 7);
    }
    const list = relevantIn(p);
    const per = list.length > 30 ? 700 : 1400;
    for (const e of list) parts.push(`[${e.day}] ${cap(stripMedia(e.text), per)}`);
  } else {
    for (let m = 1; m <= 12; m++) {
      const mp = period('month', `${p.label}-${pad(m)}`);
      const r = recapOf(mp);
      const s = db.prepare('SELECT text FROM period_summaries WHERE key = ?').get(mp.key);
      const list = relevantIn(mp);
      if (!list.length && !r) continue;
      const head = `## ${mp.label} (${list.length} Einträge)`;
      if (r) parts.push(`${head}\nMein Monats-Recap:\n${cap(stripMedia(r.text), 4000)}`);
      else if (s) parts.push(`${head}\nZusammenfassung: ${s.text}\nTitel: ${list.map((e) => `[${e.day}] ${titleOf(e.text)}`).join('; ')}`);
      else parts.push(`${head}\n${list.map((e) => `[${e.day}] ${cap(stripMedia(e.text), 350)}`).join('\n')}`);
    }
  }
  const text = parts.join('\n\n---\n\n');
  return text.length > 60000 ? cap(text, 60000) : text;
}

const hashOf = (s) => crypto.createHash('md5').update(`${P.PROMPT_VERSION}\n${s}`).digest('hex');

// ---------------------------------------------------------------------------
// Kurzfassungen (für die Übersichten, im Hintergrund)
// ---------------------------------------------------------------------------
export function summaryOf(p) {
  const row = db.prepare('SELECT text, source_hash FROM period_summaries WHERE key = ?').get(p.key);
  return row ? { text: row.text, stale: row.source_hash !== hashOf(material(p)) } : null;
}

const queued = new Set();
export function requestSummary(p) {
  if (queued.has(p.key)) return;
  const pending = db.prepare(`SELECT 1 FROM ai_jobs WHERE type = 'summary' AND entry_id = ? AND status IN ('queued','running')`).get(p.key);
  if (pending) return;
  if (!relevantIn(p).length) return;
  const s = summaryOf(p);
  if (s && !s.stale) return;
  queued.add(p.key);
  enqueue('summary', { entryId: p.key });
}

registerHandler('summary', async (ctx) => {
  const p = periodFromKey(ctx.job.entry_id);
  queued.delete(p.key);
  const src = material(p);
  if (!src.trim()) return {};
  const model = getSetting('model_summary');
  db.prepare('UPDATE ai_jobs SET model = ? WHERE id = ?').run(model, ctx.job.id);
  ctx.setPhase(`Fasst ${p.type === 'week' ? 'die Woche' : p.type === 'month' ? 'den Monat' : 'das Jahr'} ${p.label} zusammen…`);
  const res = await streamChat({
    model,
    messages: [{ role: 'system', content: P.SUMMARY_SYSTEM }, { role: 'user', content: P.summaryUser({ label: p.label, material: src }) }],
    think: false, options: { temperature: 0.3 }, signal: ctx.signal, onChunk: (c) => ctx.onChunk(c),
  });
  db.prepare(`INSERT OR REPLACE INTO period_summaries (key, text, source_hash, model, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(p.key, res.content.trim(), hashOf(src), model, now());
  return { stats: res.stats };
});
registerHandler('summary:failed', (job) => queued.delete(job.entry_id));

/** Mindestanzahl Einträge, damit ein Rückblick Sinn ergibt (Einstellungen). */
export const minEntries = (type) => Number(getSetting(`recap_min_${type}`)) || 0;
const enoughFor = (p) => relevantIn(p).length >= minEntries(p.type);

// ---------------------------------------------------------------------------
// Rückblick anlegen
// ---------------------------------------------------------------------------
export function createRecap(p, { mode = 'questions', auto = false } = {}) {
  const existing = recapOf(p);
  if (existing) {
    const s = db.prepare('SELECT status FROM ai_sessions WHERE entry_id = ? ORDER BY created_at DESC LIMIT 1').get(existing.id);
    if (!s || ['done', 'error'].includes(s.status)) {
      // Neue Runde für bestehenden Rückblick (z. B. automatischen nachträglich vertiefen)
      const mat = material(p, { forRecap: true });
      db.prepare('UPDATE entries SET raw_text = ? WHERE id = ?').run(mat, existing.id);
      const sid = startSession(existing.id, mode);
      db.prepare("UPDATE ai_sessions SET source = 'recap', raw_text = ? WHERE id = ?").run(mat, sid);
    }
    return existing.id;
  }
  const n = relevantIn(p).length;
  if (n < minEntries(p.type)) {
    throw Object.assign(new Error(`Zu wenig Einträge für einen Rückblick (${n} von mindestens ${minEntries(p.type)} mit ${getSetting('recap_min_words')}+ Wörtern).`), { status: 400 });
  }
  const mat = material(p, { forRecap: true });
  const id = newId();
  const created = `${p.end}T20:00:00.000Z`;
  db.prepare(`INSERT INTO entries (id, journal_id, created_at, modified_at, timezone, day, text, raw_text, source, extra, kind, period_type, period_key)
              VALUES (?, ?, ?, ?, 'Europe/Berlin', ?, ?, ?, 'recap', ?, 'recap', ?, ?)`)
    .run(id, defaultJournalId(), created, now(), p.end, `# ${p.title}\n\n_Rückblick wird vorbereitet …_`, mat,
      JSON.stringify({ auto }), p.type, p.key);
  const sid = startSession(id, mode);
  db.prepare("UPDATE ai_sessions SET source = 'recap' WHERE id = ?").run(sid);
  return id;
}

/** Kontext für die Job-Handler in flow.js */
export function recapContext(entryId) {
  const e = db.prepare('SELECT period_key FROM entries WHERE id = ?').get(entryId);
  if (!e?.period_key) return null;
  const p = periodFromKey(e.period_key);
  const examples = db.prepare(`SELECT id, day, text FROM entries WHERE kind = 'recap' AND period_type = ? AND id <> ?
                               AND text NOT LIKE '%Rückblick wird vorbereitet%' ORDER BY created_at DESC LIMIT 2`).all(p.type, entryId)
    .map((r) => ({ entry_id: r.id, day: r.day, text: cap(stripMedia(r.text), 3500) }));
  const days = new Map(entriesIn(p).map((x) => [x.day, x.id]));
  return {
    period: p, examples, refFor: (day) => (days.has(day) ? { entry_id: days.get(day), day } : null),
    // Material frisch beim Schreiben – so fließen inzwischen fertige Wochen-/Monatsrückblicke mit ein
    freshMaterial: () => material(p, { forRecap: true }),
  };
}

// ---------------------------------------------------------------------------
// Routine: fällige Rückblicke (Montag → Vorwoche, 1. → Vormonat, Januar → Vorjahr)
// ---------------------------------------------------------------------------
/** Nur frisch abgeschlossene Zeiträume sind „fällig“ – Älteres wird gezielt nachgeholt. */
export function duePeriods(today = todayBerlin()) {
  const [y, m] = today.split('-').map(Number);
  const out = [
    period('week', addDays(mondayOf(today), -7)),               // die ganze Folgewoche
    period('month', iso(new Date(Date.UTC(y, m - 2, 1, 12)))),  // der ganze Folgemonat
  ];
  if (m <= 2) out.push(period('year', String(y - 1)));          // Januar und Februar
  return out;
}

export function dueRecaps() {
  return duePeriods().map((p) => {
    const r = recapOf(p);
    const count = relevantIn(p).length;
    return {
      ...p, count, min: minEntries(p.type),
      recap: r ? { id: r.id, status: r.ai_status || 'done', title: titleOf(r.text), auto: !!JSON.parse(r.extra || '{}').auto } : null,
    };
  }).filter((d) => d.count >= d.min || d.recap);
}

/** Bereitet fällige Rückblicke vor: Rückfragen liegen schon bereit, wenn man die App öffnet. */
export function runRoutine() {
  if (getSetting('recap_routine') === '0') return;
  for (const d of dueRecaps()) {
    if (d.recap) continue;
    // Jahres-Rückblick erst nach den Monats-Kurzfassungen, damit das Material dicht ist
    if (d.type === 'year') {
      for (let mo = 1; mo <= 12; mo++) requestSummary(period('month', `${d.label}-${pad(mo)}`));
    }
    try { createRecap(d, { mode: 'questions' }); }
    catch (err) { console.warn('[routine]', d.key, err.message); }
  }
}

/** Day-One-Recaps (Tags WochenRecap / MonatsRecap) einem Zeitraum zuordnen. */
export function adoptImportedRecaps() {
  const rows = db.prepare(`SELECT id, day, text, tags FROM entries WHERE kind = 'entry' AND (tags LIKE '%WochenRecap%' OR tags LIKE '%MonatsRecap%')`).all();
  const st = db.prepare("UPDATE entries SET kind = 'recap', period_type = ?, period_key = ? WHERE id = ?");
  for (const r of rows) {
    const title = titleOf(r.text);
    const kw = title.match(/KW\s*(\d{1,2})/i);
    const mon = MONTHS.findIndex((m) => new RegExp(m, 'i').test(title));
    if (/WochenRecap/.test(r.tags) && kw) {
      const year = Number(r.day.slice(0, 4)) - (Number(kw[1]) > 50 && r.day.slice(5, 7) === '01' ? 1 : 0);
      st.run('week', `week:${mondayOfIsoWeek(year, Number(kw[1]))}`, r.id);
    } else if (/MonatsRecap/.test(r.tags) && mon >= 0) {
      const ym = title.match(/(19|20)\d{2}/)?.[0] || r.day.slice(0, 4);
      st.run('month', `month:${ym}-${pad(mon + 1)}`, r.id);
    }
  }
}

export function schedulePeriods() {
  adoptImportedRecaps();
  setTimeout(runRoutine, 20_000).unref();
  setInterval(runRoutine, 30 * 60 * 1000).unref();
}

// ---------------------------------------------------------------------------
// Routen für die Ansichten
// ---------------------------------------------------------------------------
const listEntry = (e) => ({ id: e.id, day: e.day, created_at: e.created_at, title: titleOf(e.text), words: words(e.text),
  cover: db.prepare("SELECT id FROM attachments WHERE entry_id = ? AND type = 'photo' ORDER BY sort LIMIT 1").get(e.id)?.id || null,
  excerpt: cap(plainLines(e.text).split('\n').slice(1).join(' ').replace(/\s+/g, ' ').trim(), 220) });

function recapInfo(p) {
  const r = recapOf(p);
  if (!r) return null;
  return { id: r.id, title: titleOf(r.text), status: r.ai_status || 'done', auto: !!JSON.parse(r.extra || '{}').auto,
    excerpt: cap(plainLines(r.text).split('\n').slice(1).join(' ').replace(/\s+/g, ' ').trim(), 400) };
}

periodRouter.get('/periods/week', (req, res) => {
  const p = period('week', String(req.query.start || todayBerlin()));
  const list = entriesIn(p).map(listEntry);
  const days = Array.from({ length: 7 }, (_, i) => { const d = addDays(p.start, i); return { day: d, entries: list.filter((e) => e.day === d) }; });
  requestSummary(p);
  res.json({ period: p, min: minEntries('week'), relevant: relevantIn(p).length, days, count: list.length, words: list.reduce((s, e) => s + e.words, 0), summary: summaryOf(p), recap: recapInfo(p),
    prev: addDays(p.start, -7), next: addDays(p.start, 7) });
});

periodRouter.get('/periods/month', (req, res) => {
  const p = period('month', String(req.query.month || todayBerlin().slice(0, 7)));
  const weeks = [];
  for (let w = mondayOf(p.start); w <= p.end; w = addDays(w, 7)) {
    const wp = period('week', w);
    const list = entriesIn(wp).filter((e) => e.day >= p.start && e.day <= p.end);
    const all = entriesIn(wp);
    if (all.length) requestSummary(wp);
    weeks.push({ period: wp, min: minEntries('week'), relevant: relevantIn(wp).length, total: all.length, count: list.length, words: list.reduce((s, e) => s + words(e.text), 0), summary: summaryOf(wp), recap: recapInfo(wp),
      entries: list.map(listEntry) });
  }
  const list = entriesIn(p);
  requestSummary(p);
  const [y, m] = p.start.split('-').map(Number);
  res.json({ period: p, min: minEntries('month'), relevant: relevantIn(p).length, weeks, count: list.length, words: list.reduce((s, e) => s + words(e.text), 0), summary: summaryOf(p), recap: recapInfo(p),
    prev: iso(new Date(Date.UTC(y, m - 2, 1, 12))).slice(0, 7), next: iso(new Date(Date.UTC(y, m, 1, 12))).slice(0, 7) });
});

periodRouter.get('/periods/year', (req, res) => {
  const p = period('year', String(req.query.year || todayBerlin().slice(0, 4)));
  const months = [];
  for (let mo = 1; mo <= 12; mo++) {
    const mp = period('month', `${p.label}-${pad(mo)}`);
    const list = entriesIn(mp);
    if (list.length) requestSummary(mp);
    const cover = list.length ? db.prepare(`SELECT a.id FROM attachments a JOIN entries e ON e.id = a.entry_id
      WHERE e.day BETWEEN ? AND ? AND a.type = 'photo' ORDER BY e.created_at LIMIT 1`).get(mp.start, mp.end)?.id : null;
    months.push({ period: mp, min: minEntries('month'), relevant: relevantIn(mp).length, count: list.length, words: list.reduce((s, e) => s + words(e.text), 0), cover: cover || null,
      summary: summaryOf(mp), recap: recapInfo(mp) });
  }
  const total = months.reduce((s, m) => s + m.count, 0);
  res.json({ period: p, min: minEntries('year'), relevant: relevantIn(p).length, months, count: total, words: months.reduce((s, m) => s + m.words, 0), recap: recapInfo(p),
    prev: String(Number(p.label) - 1), next: String(Number(p.label) + 1) });
});

periodRouter.get('/periods/due', (req, res) => res.json(dueRecaps()));

periodRouter.post('/periods/recap', (req, res) => {
  const p = period(String(req.body?.type), String(req.body?.key));
  const id = createRecap(p, { mode: req.body?.mode === 'direct' ? 'direct' : 'questions' });
  res.status(201).json({ entry_id: id });
});

/** Fehlende Rückblicke eines Jahres automatisch (ohne Rückfragen) erstellen. */
periodRouter.post('/periods/backfill', (req, res) => {
  const type = req.body?.type === 'week' ? 'week' : 'month';
  const year = String(req.body?.year || '').slice(0, 4);
  const today = todayBerlin();
  const created = [];
  const candidates = [];
  if (type === 'month') for (let mo = 1; mo <= 12; mo++) candidates.push(period('month', `${year}-${pad(mo)}`));
  else for (let w = mondayOf(`${year}-01-04`); w.startsWith(year) || w < `${year}-01-04`; w = addDays(w, 7)) candidates.push(period('week', w));
  for (const p of candidates) {
    if (p.end >= today || recapOf(p) || !enoughFor(p)) continue;
    const id = createRecap(p, { mode: 'direct', auto: true });
    created.push({ key: p.key, entry_id: id });
  }
  res.json({ created: created.length, items: created });
});

/** Alle überfälligen Rückblicke automatisch (ohne Rückfragen): erst Wochen, dann Monate, dann Jahre. */
export function overdueRecaps(today = todayBerlin()) {
  const first = db.prepare("SELECT min(day) AS d FROM entries WHERE kind = 'entry'").get().d;
  if (!first) return [];
  const list = [];
  const ok = (p) => p.end < today && !recapOf(p) && enoughFor(p);
  for (let w = mondayOf(first); w <= today; w = addDays(w, 7)) { const p = period('week', w); if (ok(p)) list.push(p); }
  const y0 = Number(first.slice(0, 4)), y1 = Number(today.slice(0, 4));
  for (let y = y0; y <= y1; y++) for (let m = 1; m <= 12; m++) { const p = period('month', `${y}-${pad(m)}`); if (ok(p)) list.push(p); }
  for (let y = y0; y <= y1; y++) { const p = period('year', String(y)); if (ok(p)) list.push(p); }
  return list;
}

periodRouter.get('/periods/overdue', (req, res) => res.json(overdueRecaps().map((p) => ({ key: p.key, label: p.label, title: p.title }))));

periodRouter.post('/periods/overdue', (req, res) => {
  const created = [];
  for (const p of overdueRecaps()) {
    try { created.push({ key: p.key, entry_id: createRecap(p, { mode: 'direct', auto: true }) }); }
    catch (err) { console.warn('[overdue]', p.key, err.message); }
  }
  res.json({ created: created.length, items: created });
});
