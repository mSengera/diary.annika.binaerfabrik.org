import crypto from 'node:crypto';
import { db } from '../db.js';
import { embed, getSetting } from './ollama.js';

/**
 * „Gedächtnis“ des Tagebuchs: Einträge (und Antworten auf Rückfragen) werden in
 * Abschnitte zerlegt und als Vektoren gespeichert. Für Rückfragen und Chat werden
 * daraus inhaltlich passende frühere Passagen gesucht.
 */

const MEDIA_RE = /!\[[^\]]*\]\([^)]*\)/g;
export const stripMedia = (t) => (t || '').replace(MEDIA_RE, '').replace(/\n{3,}/g, '\n\n').trim();

const QUERY_PREFIX = 'Instruct: Finde Passagen aus früheren Tagebucheinträgen, die dasselbe Thema, dieselben Personen, Pläne oder Sorgen betreffen.\nQuery: ';

/** Zerlegt Text in Abschnitte von etwa `size` Zeichen, bevorzugt an Absatz- und Satzgrenzen. */
export function chunkText(text, size = 1400) {
  const sentences = (text || '').replace(/\r/g, '').split(/(?<=[.!?…])\s+|\n{2,}/).map((s) => s.trim()).filter(Boolean);
  const out = [];
  let cur = '';
  for (const s of sentences) {
    if (cur && cur.length + s.length + 1 > size) { out.push(cur); cur = ''; }
    if (s.length > size) {
      for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
      continue;
    }
    cur = cur ? `${cur} ${s}` : s;
  }
  if (cur) out.push(cur);
  return out;
}

function normalize(vec) {
  const v = Float32Array.from(vec);
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}
const toBlob = (v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const fromBlob = (b) => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/** Texte, die für einen Eintrag ins Gedächtnis gehen: der Eintrag selbst + Antworten auf Rückfragen. */
function memoryTexts(entryId) {
  const e = db.prepare('SELECT text, raw_text FROM entries WHERE id = ?').get(entryId);
  if (!e) return [];
  const texts = chunkText(stripMedia(e.text));
  const qa = db.prepare(`
    SELECT q.question, q.answer FROM ai_questions q JOIN ai_sessions s ON s.id = q.session_id
    WHERE s.entry_id = ? AND q.answer IS NOT NULL AND trim(q.answer) <> '' AND q.skipped = 0
    ORDER BY s.created_at, q.round, q.idx`).all(entryId);
  for (const q of qa) texts.push(...chunkText(`Rückfrage: ${q.question}\nMeine Antwort: ${q.answer}`));
  return texts;
}

let cache = null; // [{entry_id, day, content, vec}]
const invalidate = () => { cache = null; };

export async function embedEntry(entryId, signal) {
  const model = getSetting('model_embed');
  const texts = memoryTexts(entryId);
  const hash = crypto.createHash('md5').update(model + '\n' + texts.join('\n---\n')).digest('hex');
  const existing = db.prepare('SELECT text_hash FROM embeddings WHERE entry_id = ? LIMIT 1').get(entryId);
  if (existing?.text_hash === hash) return { skipped: true };

  if (!texts.length) {
    db.prepare('DELETE FROM embeddings WHERE entry_id = ?').run(entryId);
    invalidate();
    return { chunks: 0 };
  }
  const { vectors } = await embed(texts, signal);
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM embeddings WHERE entry_id = ?').run(entryId);
    const st = db.prepare('INSERT INTO embeddings (entry_id, chunk, model, text_hash, content, vector) VALUES (?, ?, ?, ?, ?, ?)');
    vectors.forEach((v, i) => st.run(entryId, i, model, hash, texts[i], toBlob(normalize(v))));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  invalidate();
  return { chunks: texts.length };
}

/** Einträge, deren Gedächtnis fehlt oder veraltet ist. */
export function entriesNeedingEmbedding() {
  const model = getSetting('model_embed');
  return db.prepare(`
    SELECT e.id FROM entries e
    WHERE trim(e.text) <> '' AND NOT EXISTS (SELECT 1 FROM embeddings m WHERE m.entry_id = e.id AND m.model = ?)
    ORDER BY e.created_at DESC`).all(model).map((r) => r.id);
}

function loadCache() {
  if (cache) return cache;
  const model = getSetting('model_embed');
  cache = db.prepare(`
    SELECT m.entry_id, e.day, m.content, m.vector FROM embeddings m JOIN entries e ON e.id = m.entry_id
    WHERE m.model = ?`).all(model).map((r) => ({ entry_id: r.entry_id, day: r.day, content: r.content, vec: fromBlob(r.vector) }));
  return cache;
}

/** Semantische Suche: liefert die besten Passagen je Eintrag. */
export async function searchMemory(query, { excludeEntryId = null, limit = 6, minScore = 0.3, signal } = {}) {
  const parts = chunkText(stripMedia(query), 1200).slice(0, 8);
  if (!parts.length) return [];
  const { vectors } = await embed(parts.map((p) => QUERY_PREFIX + p), signal);
  const qv = vectors.map(normalize);
  const best = new Map();
  for (const row of loadCache()) {
    if (row.entry_id === excludeEntryId) continue;
    let score = -1;
    for (const v of qv) score = Math.max(score, dot(v, row.vec));
    const prev = best.get(row.entry_id);
    if (!prev || score > prev.score) best.set(row.entry_id, { ...row, score });
  }
  return [...best.values()].filter((r) => r.score >= minScore).sort((a, b) => b.score - a.score).slice(0, limit);
}

const snippet = (t, n) => (t.length > n ? `${t.slice(0, n).replace(/\s+\S*$/, '')} …` : t);

/**
 * Kontext aus der Vergangenheit für Rückfragen:
 * inhaltlich ähnliche Passagen, „An diesem Tag“ früherer Jahre und die letzten Tage.
 */
export async function relatedPast({ entryId, day, raw, signal }) {
  const picked = new Map();
  const add = (entry_id, d, text, reason) => {
    if (!entry_id || entry_id === entryId || picked.has(entry_id) || !text?.trim()) return;
    picked.set(entry_id, { entry_id, day: d, text: snippet(text.trim(), 900), reason });
  };

  try {
    for (const r of await searchMemory(raw, { excludeEntryId: entryId, limit: 6, signal })) {
      add(r.entry_id, r.day, r.content, 'inhaltlich ähnlich');
    }
  } catch (err) {
    console.warn('[memory] Suche fehlgeschlagen:', err.message);
  }

  const years = db.prepare(`SELECT id, day, text FROM entries WHERE substr(day, 6) = substr(?, 6) AND day < ?
                            ORDER BY day DESC LIMIT 2`).all(day, day);
  for (const e of years) {
    const n = Number(day.slice(0, 4)) - Number(e.day.slice(0, 4));
    add(e.id, e.day, stripMedia(e.text), n === 1 ? 'heute vor einem Jahr' : `heute vor ${n} Jahren`);
  }

  const recent = db.prepare(`SELECT id, day, text FROM entries WHERE day < ? AND day >= date(?, '-14 days')
                             ORDER BY created_at DESC LIMIT 3`).all(day, day);
  for (const e of recent) add(e.id, e.day, stripMedia(e.text), 'in den letzten Tagen');

  return [...picked.values()].sort((a, b) => a.day.localeCompare(b.day));
}

// ---------------------------------------------------------------------------
// Stilvorbilder: eigene, gut geschriebene Einträge als Beispiel für den Ton
// ---------------------------------------------------------------------------
const FIRST_PERSON = /\b(ich|mir|mich|mein|meine|meinen|meinem|meiner)\b/gi;
const THIRD_PERSON = /\b(er|ihm|ihn|sein|seine|seinen|seinem|seiner)\b/gi;

/** Einträge, die als Stilvorbild infrage kommen. */
export function stylePool(excludeEntryId = null) {
  const rows = db.prepare(`
    SELECT e.id, e.day, e.text, e.style FROM entries e
    WHERE e.id IS NOT ? AND coalesce(e.style, -1) <> 0 AND (
      e.style = 1 OR (
        e.source = 'dayone' AND length(e.text) BETWEEN 1200 AND 12000
        AND EXISTS (SELECT 1 FROM ai_sessions s WHERE s.entry_id = e.id AND s.source = 'openwebui')
      )
    )
    ORDER BY e.created_at DESC`).all(excludeEntryId);
  return rows.filter((r) => r.style === 1
    || (r.text.match(FIRST_PERSON) || []).length > (r.text.match(THIRD_PERSON) || []).length);
}

function excerpt(text, max = 2200) {
  const t = stripMedia(text);
  if (t.length <= max) return t;
  const cut = t.lastIndexOf('\n\n', max);
  return `${t.slice(0, cut > max * 0.5 ? cut : max).trim()}\n[…]`;
}

/**
 * Bis zu drei Vorbilder: fest gewählte zuerst, dann thematisch passende,
 * dazu ein aktueller Eintrag (damit der Stil nicht veraltet).
 */
export async function styleExamples({ entryId, raw, signal, count = 3 }) {
  const pool = stylePool(entryId);
  if (!pool.length) return [];
  const byId = new Map(pool.map((p) => [p.id, p]));
  const picked = pool.filter((p) => p.style === 1).slice(0, count);
  const add = (p) => { if (p && picked.length < count && !picked.includes(p)) picked.push(p); };

  try {
    const hits = await searchMemory(raw, { excludeEntryId: entryId, limit: 40, minScore: 0, signal });
    for (const h of hits) {
      if (picked.length >= count - 1) break;
      add(byId.get(h.entry_id));
    }
  } catch (err) {
    console.warn('[style] Suche fehlgeschlagen:', err.message);
  }
  for (const p of pool) add(p); // neueste auffüllen
  return picked.map((p) => ({ entry_id: p.id, day: p.day, text: excerpt(p.text) }));
}
