import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DATA_DIR = path.resolve(process.env.DATA_DIR || 'data');
export const MEDIA_DIR = path.join(DATA_DIR, 'media');
export const CACHE_DIR = path.join(DATA_DIR, 'cache');
export const TMP_DIR = path.join(DATA_DIR, 'tmp');

for (const dir of [DATA_DIR, MEDIA_DIR, CACHE_DIR, TMP_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

export const db = new DatabaseSync(path.join(DATA_DIR, 'diary.db'));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS journals (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    color       TEXT NOT NULL DEFAULT '#4f5bd5',
    sort        INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS entries (
    id           TEXT PRIMARY KEY,
    journal_id   TEXT NOT NULL REFERENCES journals(id),
    created_at   TEXT NOT NULL,          -- ISO-8601 UTC
    modified_at  TEXT NOT NULL,
    timezone     TEXT NOT NULL DEFAULT 'Europe/Berlin',
    day          TEXT NOT NULL,          -- YYYY-MM-DD in der Zeitzone des Eintrags
    text         TEXT NOT NULL DEFAULT '',
    starred      INTEGER NOT NULL DEFAULT 0,
    tags         TEXT NOT NULL DEFAULT '[]',
    location     TEXT,
    weather      TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_entries_created ON entries(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_entries_day ON entries(day);
  CREATE INDEX IF NOT EXISTS idx_entries_journal ON entries(journal_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS attachments (
    id          TEXT PRIMARY KEY,
    entry_id    TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
    type        TEXT NOT NULL,           -- photo | video | audio | pdf
    mime        TEXT,
    filename    TEXT NOT NULL,
    md5         TEXT,
    width       INTEGER,
    height      INTEGER,
    sort        INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_att_entry ON attachments(entry_id, sort);
  CREATE INDEX IF NOT EXISTS idx_att_md5 ON attachments(md5);
`);

/** IDs im Day-One-Stil: 32 Hex-Zeichen, Großbuchstaben. */
export const newId = () => crypto.randomUUID().replace(/-/g, '').toUpperCase();

if (!db.prepare('SELECT 1 FROM journals LIMIT 1').get()) {
  db.prepare('INSERT INTO journals (id, name, color, sort, created_at) VALUES (?, ?, ?, 0, ?)')
    .run(newId(), 'Tagebuch', '#4f5bd5', new Date().toISOString());
}

export function defaultJournalId() {
  return db.prepare('SELECT id FROM journals ORDER BY sort, created_at LIMIT 1').get().id;
}

// ---------------------------------------------------------------------------
// KI: Sitzungen, Fragen, Jobs, Versionen, Embeddings, Einstellungen
// ---------------------------------------------------------------------------
const hasColumn = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
if (!hasColumn('entries', 'raw_text')) db.exec('ALTER TABLE entries ADD COLUMN raw_text TEXT');

db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS ai_sessions (
    id            TEXT PRIMARY KEY,
    entry_id      TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
    mode          TEXT NOT NULL DEFAULT 'questions',   -- questions | direct
    status        TEXT NOT NULL,                       -- asking | answering | clarifying_pending | clarifying | writing | done | error
    raw_text      TEXT NOT NULL,
    unclear       TEXT NOT NULL DEFAULT '[]',          -- [{original, guess, corrected}]
    context       TEXT,                                -- welche früheren Einträge mitgegeben wurden
    auto_finished INTEGER NOT NULL DEFAULT 0,
    error         TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_entry ON ai_sessions(entry_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS ai_questions (
    id          TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL REFERENCES ai_sessions(id) ON DELETE CASCADE,
    round       INTEGER NOT NULL,                      -- 1 = Rückfragen, 2 = Verständnisfragen
    idx         INTEGER NOT NULL,
    kind        TEXT,
    question    TEXT NOT NULL,
    anchor      TEXT,
    why         TEXT,
    refs        TEXT NOT NULL DEFAULT '[]',            -- [{entry_id, day}]
    answer      TEXT,
    skipped     INTEGER NOT NULL DEFAULT 0,
    answered_at TEXT,
    created_at  TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_questions_session ON ai_questions(session_id, round, idx);

  CREATE TABLE IF NOT EXISTS ai_jobs (
    id           TEXT PRIMARY KEY,
    type         TEXT NOT NULL,                        -- questions | clarify | write | embed
    session_id   TEXT,
    entry_id     TEXT,
    status       TEXT NOT NULL,                        -- queued | running | done | error
    priority     INTEGER NOT NULL DEFAULT 1,
    model        TEXT,
    attempts     INTEGER NOT NULL DEFAULT 0,
    thinking     TEXT,
    output       TEXT,
    stats        TEXT,
    error        TEXT,
    created_at   TEXT NOT NULL,
    started_at   TEXT,
    finished_at  TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_jobs_status ON ai_jobs(status, priority, created_at);

  CREATE TABLE IF NOT EXISTS entry_versions (
    id             TEXT PRIMARY KEY,
    entry_id       TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
    source         TEXT NOT NULL,                      -- raw | ai | manual | restore
    text           TEXT NOT NULL,
    model          TEXT,
    prompt_version TEXT,
    job_id         TEXT,
    session_id     TEXT,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_versions_entry ON entry_versions(entry_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS embeddings (
    entry_id  TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
    chunk     INTEGER NOT NULL,
    model     TEXT NOT NULL,
    text_hash TEXT NOT NULL,
    content   TEXT NOT NULL,
    vector    BLOB NOT NULL,
    PRIMARY KEY (entry_id, chunk)
  );

  CREATE TABLE IF NOT EXISTS word_corrections (
    original   TEXT PRIMARY KEY,
    corrected  TEXT NOT NULL,
    count      INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );
`);

// Herkunft & Zusatzdaten (Import aus Day One / Open WebUI)
if (!hasColumn('entries', 'source')) db.exec("ALTER TABLE entries ADD COLUMN source TEXT NOT NULL DEFAULT 'app'");
if (!hasColumn('entries', 'extra')) db.exec('ALTER TABLE entries ADD COLUMN extra TEXT');
if (!hasColumn('ai_sessions', 'source')) db.exec("ALTER TABLE ai_sessions ADD COLUMN source TEXT NOT NULL DEFAULT 'app'");
if (!hasColumn('ai_sessions', 'transcript')) db.exec('ALTER TABLE ai_sessions ADD COLUMN transcript TEXT');
// Stilvorbild: NULL = automatisch, 1 = immer als Vorbild nutzen, 0 = nie
if (!hasColumn('entries', 'style')) db.exec('ALTER TABLE entries ADD COLUMN style INTEGER');

// Chat mit dem Tagebuch
db.exec(`
  CREATE TABLE IF NOT EXISTS chats (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    entry_id    TEXT,                      -- daraus erzeugter Eintrag
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chat_messages (
    id          TEXT PRIMARY KEY,
    chat_id     TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    role        TEXT NOT NULL,             -- user | assistant
    content     TEXT NOT NULL DEFAULT '',
    thinking    TEXT,
    sources     TEXT NOT NULL DEFAULT '[]',-- [{entry_id, day, title, reason}]
    status      TEXT NOT NULL DEFAULT 'done', -- pending | done | error
    model       TEXT,
    job_id      TEXT,
    error       TEXT,
    created_at  TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chat_messages ON chat_messages(chat_id, created_at);
`);

// Orte: GPS der Fotos (aus Day One oder EXIF) und Cache für Ortsnamen
if (!hasColumn('attachments', 'location')) db.exec('ALTER TABLE attachments ADD COLUMN location TEXT');
if (!hasColumn('attachments', 'taken_at')) db.exec('ALTER TABLE attachments ADD COLUMN taken_at TEXT');
db.exec(`
  CREATE TABLE IF NOT EXISTS geocache (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`);

// Rückblicke: Einträge mit kind = 'recap' gehören zu einem Zeitraum (week | month | year)
if (!hasColumn('entries', 'kind')) db.exec("ALTER TABLE entries ADD COLUMN kind TEXT NOT NULL DEFAULT 'entry'");
if (!hasColumn('entries', 'period_type')) db.exec('ALTER TABLE entries ADD COLUMN period_type TEXT');
if (!hasColumn('entries', 'period_key')) db.exec('ALTER TABLE entries ADD COLUMN period_key TEXT');
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_entries_period ON entries(period_key);
  CREATE TABLE IF NOT EXISTS period_summaries (
    key         TEXT PRIMARY KEY,          -- week:2026-11-23 | month:2026-11 | year:2026
    text        TEXT NOT NULL,
    source_hash TEXT NOT NULL,
    model       TEXT,
    created_at  TEXT NOT NULL
  );
`);

// Push-Benachrichtigungen
db.exec(`
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint    TEXT PRIMARY KEY,
    keys        TEXT NOT NULL,
    user_agent  TEXT,
    created_at  TEXT NOT NULL,
    last_ok_at  TEXT,
    failures    INTEGER NOT NULL DEFAULT 0
  );
`);
