import express from 'express';
import multer from 'multer';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { db, newId, defaultJournalId, MEDIA_DIR, TMP_DIR } from './db.js';
import { authRouter, requireAuth } from './auth.js';
import { aiRouter, startAi } from './ai/routes.js';
import { chatRouter } from './ai/chat.js';
import { geoRouter } from './geo.js';
import { periodRouter } from './ai/periods.js';
import { pushRouter } from './push.js';
import sharp from 'sharp';
import { trackManualEdit } from './ai/flow.js';
import { enqueue } from './ai/jobs.js';
import { computeStats } from './stats.js';
import {
  storeFile, getAttachment, publicAttachment, ensureVariant, removeAttachmentFiles, kindOf,
} from './media.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = Number(process.env.PORT) || 3000;
const DEFAULT_TZ = process.env.DEFAULT_TIMEZONE || 'Europe/Berlin';

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.use(express.json({ limit: '5mb' }));

app.get('/healthz', (req, res) => res.json({ ok: true }));

// ---------------------------------------------------------------------------
// Statische Dateien & Frontend-Bibliotheken (ohne Build-Schritt, ohne CDN)
// ---------------------------------------------------------------------------
const nm = (p) => path.join(ROOT, 'node_modules', p);
const VENDOR = {
  'preact.js': 'preact/dist/preact.module.js',
  'hooks.js': 'preact/hooks/dist/hooks.module.js',
  'htm.js': 'htm/dist/htm.module.js',
  'marked.js': 'marked/lib/marked.esm.js',
  'purify.js': 'dompurify/dist/purify.es.mjs',
};
app.get('/vendor/:file', (req, res, next) => {
  const file = VENDOR[req.params.file];
  if (!file) return next();
  res.type('application/javascript').sendFile(nm(file), { maxAge: '7d' });
});
app.use('/vendor/leaflet', express.static(nm('leaflet/dist'), { maxAge: '30d' }));
app.use('/vendor/markercluster', express.static(nm('leaflet.markercluster/dist'), { maxAge: '30d' }));
app.use('/vendor/fonts/inter', express.static(nm('@fontsource-variable/inter'), { maxAge: '30d' }));
app.use('/vendor/fonts/serif', express.static(nm('@fontsource-variable/source-serif-4'), { maxAge: '30d' }));
// App-Icons als PNG (für iPhone-Home-Bildschirm und Benachrichtigungen), aus icon.svg erzeugt
const iconCache = new Map();
app.get(['/icon-:size.png', '/apple-touch-icon.png'], async (req, res) => {
  const size = req.params.size ? Math.min(1024, Math.max(32, Number(req.params.size) || 192)) : 180;
  if (!iconCache.has(size)) {
    const svg = fs.readFileSync(path.join(ROOT, 'public/icon.svg'));
    // Vollflächig mit Hintergrund (iOS rundet selbst ab, transparente Ecken würden schwarz)
    const inner = await sharp(svg, { density: 512 }).resize(Math.round(size * 0.86)).png().toBuffer();
    iconCache.set(size, await sharp({ create: { width: size, height: size, channels: 4, background: '#4f5bd5' } })
      .composite([{ input: inner, gravity: 'center' }]).png().toBuffer());
  }
  res.type('image/png').set('Cache-Control', 'public, max-age=604800').send(iconCache.get(size));
});
app.get('/sw.js', (req, res) => {
  res.set('Cache-Control', 'no-cache').set('Service-Worker-Allowed', '/').sendFile(path.join(ROOT, 'public/sw.js'));
});
app.use(express.static(path.join(ROOT, 'public'), { maxAge: 0 }));

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
app.use('/api', authRouter);
app.use(['/api', '/media'], requireAuth);
app.use('/api', aiRouter);
app.use('/api', chatRouter);
app.use('/api', geoRouter);
app.use('/api', periodRouter);
app.use('/api', pushRouter);

// ---------------------------------------------------------------------------
// Helfer
// ---------------------------------------------------------------------------
const parse = (v, fallback = null) => {
  if (v == null) return fallback;
  try { return JSON.parse(v); } catch { return fallback; }
};
const toJson = (v) => (v == null ? null : JSON.stringify(v));

function validTz(tz) {
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); return tz; } catch { return DEFAULT_TZ; }
}
function isoOr(value, fallback) {
  const d = new Date(value);
  return value && !Number.isNaN(d.getTime()) ? d.toISOString() : fallback;
}
const localDay = (iso, tz) => new Intl.DateTimeFormat('sv-SE', {
  timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date(iso));

const MOMENT_RE = /dayone-moment:\/*(?:(?:video|audio|pdfAttachment)\/)?([A-Za-z0-9-]+)/g;

// Tags: Groß-/Kleinschreibung ist egal. Pro Tag gilt die häufigste Schreibweise.
const tagKey = (t) => String(t).trim().replace(/^#/, '').toLocaleLowerCase('de-DE');
function tagCanonMap() {
  const counts = new Map(); // key -> Map(spelling -> n)
  for (const r of db.prepare(`SELECT value FROM entries, json_each(entries.tags)`).all()) {
    const k = tagKey(r.value);
    if (!counts.has(k)) counts.set(k, new Map());
    const m = counts.get(k);
    m.set(r.value, (m.get(r.value) || 0) + 1);
  }
  const out = new Map();
  for (const [k, m] of counts) {
    out.set(k, [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'de'))[0][0]);
  }
  return out;
}
const canonTag = (t, map = tagCanonMap()) => map.get(tagKey(t)) || String(t).trim().replace(/^#/, '');

function cleanTags(tags) {
  if (!Array.isArray(tags)) return [];
  const map = tagCanonMap();
  const seen = new Set();
  const out = [];
  for (const raw of tags) {
    const t = canonTag(raw, map);
    if (!t || seen.has(tagKey(t))) continue;
    seen.add(tagKey(t));
    out.push(t);
  }
  return out.slice(0, 50);
}

/** Einmalig bzw. bei jedem Start: alle Einträge auf die einheitliche Schreibweise bringen. */
function normalizeAllTags() {
  const map = tagCanonMap();
  const st = db.prepare('UPDATE entries SET tags = ? WHERE id = ?');
  let changed = 0;
  for (const r of db.prepare(`SELECT id, tags FROM entries WHERE tags <> '[]'`).all()) {
    const before = JSON.parse(r.tags || '[]');
    const seen = new Set();
    const after = before.map((t) => canonTag(t, map)).filter((t) => t && !seen.has(tagKey(t)) && seen.add(tagKey(t)));
    if (JSON.stringify(after) !== JSON.stringify(before)) { st.run(JSON.stringify(after), r.id); changed++; }
  }
  if (changed) console.log(`[tags] ${changed} Einträge auf einheitliche Schreibweise gebracht`);
}
normalizeAllTags();

function entryOut(r) {
  return {
    id: r.id,
    journal_id: r.journal_id,
    created_at: r.created_at,
    modified_at: r.modified_at,
    timezone: r.timezone,
    day: r.day,
    text: r.text,
    starred: !!r.starred,
    tags: parse(r.tags, []),
    location: parse(r.location),
    weather: parse(r.weather),
    has_raw: r.raw_text != null,
    kind: r.kind || 'entry', period_key: r.period_key || null,
    ...(r.cover !== undefined ? { cover: r.cover, photo_count: r.photo_count, ai_status: r.ai_status } : {}),
  };
}

function getEntry(id) {
  const row = db.prepare('SELECT * FROM entries WHERE id = ?').get(id);
  if (!row) return null;
  const attachments = db.prepare('SELECT * FROM attachments WHERE entry_id = ? ORDER BY sort, created_at')
    .all(id).map(publicAttachment);
  const ai = db.prepare('SELECT id, status FROM ai_sessions WHERE entry_id = ? ORDER BY created_at DESC LIMIT 1').get(id);
  return { ...entryOut(row), raw_text: row.raw_text, ai_session: ai ? { id: ai.id, status: ai.status } : null, attachments };
}

/** Sortiert Anhänge in der Reihenfolge, in der sie im Text referenziert werden. */
function syncAttachmentOrder(entryId, text) {
  db.prepare('UPDATE attachments SET sort = 9999 WHERE entry_id = ?').run(entryId);
  const st = db.prepare('UPDATE attachments SET sort = ? WHERE id = ? AND entry_id = ?');
  [...text.matchAll(MOMENT_RE)].forEach((m, i) => st.run(i, m[1], entryId));
}

function entryFilters(q) {
  const where = [];
  const p = [];
  if (q.journal) { where.push('e.journal_id = ?'); p.push(String(q.journal)); }
  if (q.starred === '1') where.push('e.starred = 1');
  if (q.day) { where.push('e.day = ?'); p.push(String(q.day)); }
  if (q.month) { where.push('substr(e.day, 1, 7) = ?'); p.push(String(q.month)); }
  if (q.onthisday) {
    where.push('substr(e.day, 6) = ? AND substr(e.day, 1, 4) < ?');
    p.push(String(q.onthisday), String(q.year || new Date().getFullYear()));
  }
  if (q.tag) {
    where.push('EXISTS (SELECT 1 FROM json_each(e.tags) WHERE value = ?)');
    p.push(canonTag(q.tag));
  }
  if (q.q) {
    for (const term of String(q.q).trim().split(/\s+/).filter(Boolean).slice(0, 8)) {
      const like = `%${term.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
      where.push("(e.text LIKE ? ESCAPE '\\' OR e.tags LIKE ? ESCAPE '\\')");
      p.push(like, like);
    }
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', p };
}

const COVER_SQL = `
  (SELECT a.id FROM attachments a WHERE a.entry_id = e.id AND a.type = 'photo' ORDER BY a.sort, a.created_at LIMIT 1) AS cover,
  (SELECT count(*) FROM attachments a WHERE a.entry_id = e.id AND a.type = 'photo') AS photo_count,
  (SELECT s.status FROM ai_sessions s WHERE s.entry_id = e.id ORDER BY s.created_at DESC LIMIT 1) AS ai_status`;

// ---------------------------------------------------------------------------
// Journale, Tags, Statistik
// ---------------------------------------------------------------------------
app.get('/api/journals', (req, res) => {
  res.json(db.prepare(`
    SELECT j.id, j.name, j.color, j.sort,
           (SELECT count(*) FROM entries e WHERE e.journal_id = j.id) AS count
    FROM journals j ORDER BY j.sort, j.created_at`).all());
});

app.post('/api/journals', (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Name fehlt' });
  const id = newId();
  const sort = db.prepare('SELECT coalesce(max(sort), 0) + 1 AS s FROM journals').get().s;
  db.prepare('INSERT INTO journals (id, name, color, sort, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, name, String(req.body?.color || '#4f5bd5'), sort, new Date().toISOString());
  res.status(201).json(db.prepare('SELECT * FROM journals WHERE id = ?').get(id));
});

app.put('/api/journals/:id', (req, res) => {
  const j = db.prepare('SELECT * FROM journals WHERE id = ?').get(req.params.id);
  if (!j) return res.status(404).json({ error: 'Nicht gefunden' });
  db.prepare('UPDATE journals SET name = ?, color = ? WHERE id = ?')
    .run(String(req.body?.name || j.name).trim(), String(req.body?.color || j.color), j.id);
  res.json(db.prepare('SELECT * FROM journals WHERE id = ?').get(j.id));
});

app.delete('/api/journals/:id', (req, res) => {
  const n = db.prepare('SELECT count(*) AS n FROM entries WHERE journal_id = ?').get(req.params.id).n;
  if (n > 0) return res.status(409).json({ error: 'Journal enthält noch Einträge' });
  if (db.prepare('SELECT count(*) AS n FROM journals').get().n <= 1) {
    return res.status(409).json({ error: 'Das letzte Journal kann nicht gelöscht werden' });
  }
  db.prepare('DELETE FROM journals WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

app.get('/api/tags', (req, res) => {
  const map = tagCanonMap();
  const counts = new Map();
  for (const r of db.prepare('SELECT value FROM entries, json_each(entries.tags)').all()) {
    const t = canonTag(r.value, map);
    counts.set(t, (counts.get(t) || 0) + 1);
  }
  res.json([...counts].map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'de')));
});

app.get('/api/stats', (req, res) => {
  const today = String(req.query.today || '');
  const year = String(req.query.year || new Date().getFullYear());
  res.json({
    entries: db.prepare('SELECT count(*) AS n FROM entries').get().n,
    days: db.prepare('SELECT count(DISTINCT day) AS n FROM entries').get().n,
    photos: db.prepare("SELECT count(*) AS n FROM attachments WHERE type = 'photo'").get().n,
    starred: db.prepare('SELECT count(*) AS n FROM entries WHERE starred = 1').get().n,
    onthisday: today
      ? db.prepare('SELECT count(*) AS n FROM entries WHERE substr(day, 6) = ? AND substr(day, 1, 4) < ?').get(today, year).n
      : 0,
    first_day: db.prepare('SELECT min(day) AS d FROM entries').get().d,
  });
});

app.get('/api/statistics', (req, res) => {
  const today = /^\d{4}-\d{2}-\d{2}$/.test(req.query.today || '') ? req.query.today : new Date().toISOString().slice(0, 10);
  const year = /^\d{4}$/.test(req.query.year || '') ? req.query.year : today.slice(0, 4);
  res.json(computeStats({ today, year }));
});

app.get('/api/years', (req, res) => {
  res.json(db.prepare(`SELECT substr(day, 1, 4) AS year, count(*) AS count FROM entries
                       GROUP BY year ORDER BY year DESC`).all());
});

// ---------------------------------------------------------------------------
// Einträge
// ---------------------------------------------------------------------------
app.get('/api/entries', (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const { sql, p } = entryFilters(req.query);
  const rows = db.prepare(`
    SELECT e.id, e.journal_id, e.created_at, e.modified_at, e.timezone, e.day, substr(e.text, 1, 800) AS text,
           CASE WHEN e.raw_text IS NULL THEN NULL ELSE 1 END AS raw_text, e.kind, e.period_key,
           e.starred, e.tags, e.location, e.weather, ${COVER_SQL}
    FROM entries e ${sql}
    ORDER BY e.created_at DESC LIMIT ? OFFSET ?`).all(...p, limit, offset);
  const total = db.prepare(`SELECT count(*) AS n FROM entries e ${sql}`).get(...p).n;
  res.json({ entries: rows.map(entryOut), total });
});

app.get('/api/entries/:id', (req, res) => {
  const entry = getEntry(req.params.id);
  if (!entry) return res.status(404).json({ error: 'Eintrag nicht gefunden' });
  res.json(entry);
});

function writeEntry(id, body, existing) {
  const now = new Date().toISOString();
  const b = body || {};
  const journalOk = b.journal_id && db.prepare('SELECT 1 FROM journals WHERE id = ?').get(b.journal_id);
  const journal_id = journalOk ? b.journal_id : (existing?.journal_id || defaultJournalId());
  const created_at = isoOr(b.created_at, existing?.created_at || now);
  const timezone = validTz(b.timezone || existing?.timezone || DEFAULT_TZ);
  const text = b.text !== undefined ? String(b.text) : (existing?.text ?? '');
  const starred = b.starred !== undefined ? (b.starred ? 1 : 0) : (existing?.starred ?? 0);
  const tags = b.tags !== undefined ? JSON.stringify(cleanTags(b.tags)) : (existing?.tags ?? '[]');
  const location = b.location !== undefined ? toJson(b.location) : (existing?.location ?? null);
  const weather = b.weather !== undefined ? toJson(b.weather) : (existing?.weather ?? null);
  const day = localDay(created_at, timezone);

  if (existing) {
    db.prepare(`UPDATE entries SET journal_id = ?, created_at = ?, modified_at = ?, timezone = ?, day = ?,
                text = ?, starred = ?, tags = ?, location = ?, weather = ? WHERE id = ?`)
      .run(journal_id, created_at, now, timezone, day, text, starred, tags, location, weather, id);
  } else {
    db.prepare(`INSERT INTO entries (id, journal_id, created_at, modified_at, timezone, day, text, starred, tags, location, weather)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, journal_id, created_at, now, timezone, day, text, starred, tags, location, weather);
  }
  syncAttachmentOrder(id, text);
  if (b.text !== undefined) {
    trackManualEdit(id, text);
    scheduleEmbed(id);
  }
  return getEntry(id);
}

/** Gedächtnis erst aktualisieren, wenn ein paar Minuten Ruhe ist (Autosave!). */
const embedTimers = new Map();
function scheduleEmbed(id) {
  clearTimeout(embedTimers.get(id));
  embedTimers.set(id, setTimeout(() => { embedTimers.delete(id); enqueue('embed', { entryId: id }); }, 3 * 60 * 1000).unref());
}

app.post('/api/entries', (req, res) => {
  res.status(201).json(writeEntry(newId(), req.body, null));
});

app.put('/api/entries/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM entries WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Eintrag nicht gefunden' });
  res.json(writeEntry(existing.id, req.body, existing));
});

app.delete('/api/entries/:id', async (req, res) => {
  const atts = db.prepare('SELECT * FROM attachments WHERE entry_id = ?').all(req.params.id);
  db.prepare('DELETE FROM entries WHERE id = ?').run(req.params.id);
  for (const a of atts) await removeAttachmentFiles(a);
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// Anhänge
// ---------------------------------------------------------------------------
const upload = multer({ dest: TMP_DIR, limits: { fileSize: 500 * 1024 * 1024, files: 30 } });

app.post('/api/entries/:id/attachments', upload.array('files', 30), async (req, res) => {
  const entry = db.prepare('SELECT id FROM entries WHERE id = ?').get(req.params.id);
  const files = req.files || [];
  if (!entry) {
    await Promise.all(files.map((f) => fsp.unlink(f.path).catch(() => {})));
    return res.status(404).json({ error: 'Eintrag nicht gefunden' });
  }
  const out = [];
  for (const f of files) {
    if (!kindOf(f.mimetype)) { await fsp.unlink(f.path).catch(() => {}); continue; }
    const a = await storeFile(entry.id, f.path, { mime: f.mimetype, originalName: f.originalname });
    out.push(publicAttachment(a));
  }
  res.status(201).json(out);
});

app.delete('/api/attachments/:id', async (req, res) => {
  const a = getAttachment(req.params.id);
  if (!a) return res.status(404).json({ error: 'Nicht gefunden' });
  db.prepare('DELETE FROM attachments WHERE id = ?').run(a.id);
  await removeAttachmentFiles(a);
  res.status(204).end();
});

app.get('/media/:id{/:size}', async (req, res) => {
  const a = getAttachment(req.params.id);
  if (!a) return res.status(404).end();
  const opts = { maxAge: '365d', immutable: true };
  const size = req.params.size;
  if (size && a.mime !== 'image/gif') {
    const variant = await ensureVariant(a, size);
    if (variant) return res.type('image/webp').sendFile(variant, opts);
  }
  const file = path.join(MEDIA_DIR, a.filename);
  if (!fs.existsSync(file)) return res.status(404).end();
  res.type(a.mime || 'application/octet-stream').sendFile(file, opts);
});

app.get('/api/media', (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 120, 1), 500);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const where = ["a.type = 'photo'"];
  const p = [];
  if (req.query.journal) { where.push('e.journal_id = ?'); p.push(String(req.query.journal)); }
  const rows = db.prepare(`
    SELECT a.id, a.entry_id, a.width, a.height, e.day, e.created_at
    FROM attachments a JOIN entries e ON e.id = a.entry_id
    WHERE ${where.join(' AND ')}
    ORDER BY e.created_at DESC, a.sort LIMIT ? OFFSET ?`).all(...p, limit, offset);
  res.json(rows);
});

app.get('/api/calendar', (req, res) => {
  const month = String(req.query.month || '').slice(0, 7);
  const rows = db.prepare(`
    SELECT e.day, count(*) AS count,
      (SELECT a.id FROM attachments a JOIN entries e2 ON e2.id = a.entry_id
       WHERE e2.day = e.day AND a.type = 'photo' ORDER BY e2.created_at, a.sort LIMIT 1) AS cover
    FROM entries e WHERE substr(e.day, 1, 7) = ? GROUP BY e.day`).all(month);
  res.json(rows);
});

// ---------------------------------------------------------------------------
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.message || 'Serverfehler' });
});

const server = app.listen(PORT, () => {
  console.log(`Tagebuch läuft auf http://localhost:${PORT}`);
  startAi();
});

// Sauber beenden (docker stop / Update): keine neuen Anfragen, offene Live-Verbindungen
// schließen, Datenbank zu. Laufende KI-Aufträge setzt recoverJobs() beim nächsten Start fort.
let stopping = false;
function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} empfangen – fahre herunter …`);
  server.close();
  server.closeAllConnections?.();
  try { db.close(); } catch { /* schon zu */ }
  setTimeout(() => process.exit(0), 300).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
