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
