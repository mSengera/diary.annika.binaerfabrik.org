/**
 * Import aus Day One (JSON-Export) und Open WebUI (Chat-Export mit den Rohdiktaten).
 *
 *   docker compose run --rm diary node --disable-warning=ExperimentalWarning server/import/run.js --wipe
 *
 * Optionen:
 *   --wipe            vorher ALLE Einträge, Medien und KI-Daten löschen (Einstellungen bleiben)
 *   --dayone <dir>    Ordner mit Tagebuch.json, photos/, videos/   (Standard: /import/dayone)
 *   --owui <file>     Open-WebUI-Export                           (Standard: /import/openwebui.json)
 *   --dry-run         nur analysieren, nichts schreiben
 */
import fs from 'node:fs';
import path from 'node:path';
import { db, newId, MEDIA_DIR, CACHE_DIR, DATA_DIR } from '../db.js';
import { storeFile } from '../media.js';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const WIPE = args.includes('--wipe');
const DRY = args.includes('--dry-run');
const DAYONE_DIR = opt('--dayone', '/import/dayone');
const OWUI_FILE = opt('--owui', '/import/openwebui.json');

const localDay = (iso, tz) => {
  try {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
  } catch {
    return iso.slice(0, 10);
  }
};
const iso = (v) => new Date(v).toISOString();
const tsIso = (t) => new Date(t < 1e11 ? t * 1000 : t).toISOString();
const MIME = {
  jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', heic: 'image/heic', webp: 'image/webp',
  mov: 'video/quicktime', mp4: 'video/mp4', m4a: 'audio/mp4', mp3: 'audio/mpeg', pdf: 'application/pdf',
};

/** Day One escaped viele Satzzeichen (`\.`). Unkritische Escapes entfernen, Markdown-relevante behalten. */
function unescapeDayOne(text) {
  return text.split('\n').map((line) => line.replace(/\\([.!()\-+#{}])/g, (m, c, off) => {
    const before = line.slice(0, off);
    if (/^\s*$/.test(before) && /[#+\-]/.test(c)) return m;     // Zeilenanfang: wäre sonst Liste/Überschrift
    if (/^\s*\d+$/.test(before) && c === '.') return m;          // „1\.“ am Zeilenanfang: wäre sonst Liste
    return c;
  })).join('\n');
}

const norm = (s) => (s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ');
const wordSet = (s) => new Set(norm(s).split(' ').filter((w) => w.length > 3));
function jaccard(a, b) {
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / Math.max(1, a.size + b.size - inter);
}

// ---------------------------------------------------------------------------
// 1) Leeren
// ---------------------------------------------------------------------------
function wipe() {
  console.log('Lösche alle Einträge, Medien und KI-Daten …');
  db.exec(`
    DELETE FROM ai_questions; DELETE FROM ai_sessions; DELETE FROM ai_jobs;
    DELETE FROM entry_versions; DELETE FROM embeddings; DELETE FROM attachments;
    DELETE FROM entries; DELETE FROM journals;
  `);
  for (const dir of [MEDIA_DIR, CACHE_DIR]) {
    for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { force: true, recursive: true });
  }
}

// ---------------------------------------------------------------------------
// 2) Day One
// ---------------------------------------------------------------------------
async function importDayOne() {
  const files = fs.readdirSync(DAYONE_DIR).filter((f) => f.endsWith('.json'));
  const imported = [];
  for (const file of files) {
    const data = JSON.parse(fs.readFileSync(path.join(DAYONE_DIR, file), 'utf8'));
    const journalName = path.basename(file, '.json');
    let journal = db.prepare('SELECT id FROM journals WHERE name = ?').get(journalName);
    if (!journal && !DRY) {
      const id = newId();
      db.prepare('INSERT INTO journals (id, name, color, sort, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, journalName, '#4f5bd5', db.prepare('SELECT count(*) AS n FROM journals').get().n, new Date().toISOString());
      journal = { id };
    }
    console.log(`Journal „${journalName}“: ${data.entries.length} Einträge`);

    let n = 0, media = 0, missing = 0;
    for (const e of data.entries) {
      const tz = e.timeZone || 'Europe/Berlin';
      const created = iso(e.creationDate);
      let text = unescapeDayOne(e.text || '');
      const extra = {};
      for (const k of ['isAllDay', 'isPinned', 'editingTime', 'duration', 'creationDevice', 'creationDeviceModel',
        'creationDeviceType', 'creationOSName', 'creationOSVersion', 'userActivity', 'music', 'sourceString']) {
        if (e[k] !== undefined) extra[k] = e[k];
      }
      imported.push({ id: e.uuid, day: localDay(created, tz), text });
      if (DRY) { n++; continue; }

      db.prepare(`INSERT INTO entries (id, journal_id, created_at, modified_at, timezone, day, text, starred, tags,
                  location, weather, source, extra) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'dayone', ?)`)
        .run(e.uuid, journal.id, created, iso(e.modifiedDate || e.creationDate), tz, localDay(created, tz), text,
          e.starred ? 1 : 0, JSON.stringify(e.tags || []), e.location ? JSON.stringify(e.location) : null,
          e.weather ? JSON.stringify(e.weather) : null, JSON.stringify(extra));

      // Fotos & Videos: Day One benennt Dateien nach md5, im Text steht die identifier-ID
      const items = [
        ...(e.photos || []).map((p) => ({ ...p, folder: 'photos' })),
        ...(e.videos || []).map((v) => ({ ...v, folder: 'videos' })),
        ...(e.audios || []).map((a) => ({ ...a, folder: 'audios' })),
        ...(e.pdfAttachments || []).map((p) => ({ ...p, folder: 'pdfs', type: p.type || 'pdf' })),
      ];
      for (const item of items) {
        const type = (item.type || '').toLowerCase();
        const file = path.join(DAYONE_DIR, item.folder, `${item.md5}.${type}`);
        if (!fs.existsSync(file)) { missing++; continue; }
        await storeFile(e.uuid, file, {
          id: item.identifier, md5: item.md5, mime: MIME[type] || '', originalName: item.filename || `${item.md5}.${type}`,
          sort: item.orderInEntry ?? 9999, move: false,
        });
        media++;
      }
      // Medien, die nicht im Text stehen, ans Ende hängen – damit sie sichtbar bleiben
      const referenced = new Set([...text.matchAll(/dayone-moment:\/*(?:\w+\/)?([A-Za-z0-9]+)/g)].map((m) => m[1]));
      const loose = items.filter((i) => !referenced.has(i.identifier) && fs.existsSync(path.join(DAYONE_DIR, i.folder, `${i.md5}.${(i.type || '').toLowerCase()}`)));
      if (loose.length) {
        const refs = loose.map((i) => (i.folder === 'videos' ? `![](dayone-moment:/video/${i.identifier})` : `![](dayone-moment://${i.identifier})`));
        text = `${text.trimEnd()}\n\n${refs.join('\n')}`;
        db.prepare('UPDATE entries SET text = ? WHERE id = ?').run(text, e.uuid);
      }
      const st = db.prepare('UPDATE attachments SET sort = ? WHERE id = ? AND entry_id = ?');
      [...text.matchAll(/dayone-moment:\/*(?:\w+\/)?([A-Za-z0-9]+)/g)].forEach((m, i) => st.run(i, m[1], e.uuid));
      n++;
      if (n % 25 === 0) console.log(`  … ${n} Einträge, ${media} Medien`);
    }
    console.log(`  fertig: ${n} Einträge, ${media} Medien${missing ? `, ${missing} Mediendateien fehlen` : ''}`);
  }
  return imported;
}

// ---------------------------------------------------------------------------
// 3) Open WebUI: Rohdiktate, Rückfragen, Antworten, Fassungen
// ---------------------------------------------------------------------------
const stripReasoning = (s) => (s || '').replace(/<details type="reasoning"[\s\S]*?<\/details>\s*/g, '').trim();

function chain(chat) {
  const h = chat.chat?.history || {};
  const msgs = h.messages || {};
  let cur = h.currentId || chat.current_message_id;
  const out = [];
  while (cur && msgs[cur]) { out.push(msgs[cur]); cur = msgs[cur].parentId; }
  return out.reverse().map((m) => ({ ...m, content: m.role === 'assistant' ? stripReasoning(m.content) : (m.content || '').trim() }));
}

const isQuestionMsg = (m) => m.role === 'assistant' && (m.content.match(/\?/g) || []).length >= 3 && m.content.length < 3500;

function parseQuestions(content) {
  return content.split('\n')
    .map((l) => l.trim())
    .filter((l) => l.includes('?'))
    .map((l) => l.replace(/^(\d+[.)]|[-*•]|#+)\s*/, '').replace(/\*\*/g, '').trim())
    .filter((l) => l.length > 15);
}

function importOpenWebUI(entries) {
  if (!fs.existsSync(OWUI_FILE)) { console.log('Kein Open-WebUI-Export gefunden – übersprungen.'); return; }
  const chats = JSON.parse(fs.readFileSync(OWUI_FILE, 'utf8'));
  const entryWords = entries.map((e) => ({ ...e, words: wordSet(e.text) }));

  // Jeden Chat dem ähnlichsten Eintrag zuordnen; pro Eintrag gewinnt der beste Chat
  const candidates = [];
  const dayDiff = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000;
  for (const chat of chats) {
    const msgs = chain(chat);
    const texts = msgs.filter((m) => m.role === 'assistant' && !isQuestionMsg(m)).map((m) => wordSet(m.content));
    const rawWords = wordSet(msgs.find((m) => m.role === 'user')?.content || '');
    const chatDay = tsIso(chat.created_at).slice(0, 10);
    let best = null, score = 0, how = '';
    for (const e of entryWords) {
      // a) eine der KI-Fassungen entspricht dem Eintrag
      for (const tw of texts) {
        const s = jaccard(tw, e.words);
        if (s > score) { score = s; best = e; how = 'fassung'; }
      }
      // b) Rohdiktat ähnelt dem Eintrag und das Datum passt (±4 Tage)
      if (rawWords.size > 40 && dayDiff(chatDay, e.day) <= 4) {
        const s = jaccard(rawWords, e.words) * 2; // Rohtext vs. Endtext überschneiden naturgemäß weniger
        if (s > score) { score = s; best = e; how = 'rohtext+datum'; }
      }
    }
    candidates.push({ chat, msgs, entry: best, score, how });
  }
  const accepted = (c) => c.entry && (c.score >= 0.5 || (c.score >= 0.3 && dayDiff(tsIso(c.chat.created_at).slice(0, 10), c.entry.day) <= 2));
  const matched = candidates.filter(accepted);
  const unmatched = candidates.filter((c) => !accepted(c));
  const groups = new Map();
  for (const c of matched) {
    if (!groups.has(c.entry.id)) groups.set(c.entry.id, []);
    groups.get(c.entry.id).push(c);
  }
  console.log(`Open WebUI: ${chats.length} Chats, ${matched.length} zugeordnet (zu ${groups.size} Einträgen), ${unmatched.length} ohne Zuordnung`);
  if (DRY) return { matched, unmatched, groups };

  const insQ = db.prepare(`INSERT INTO ai_questions (id, session_id, round, idx, kind, question, anchor, why, refs, answer, skipped, answered_at, created_at)
                           VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, '[]', ?, 0, ?, ?)`);
  const insV = db.prepare(`INSERT INTO entry_versions (id, entry_id, source, text, model, prompt_version, job_id, session_id, created_at, updated_at)
                           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`);

  for (const [entryId, group] of groups) {
    group.sort((a, b) => a.chat.created_at - b.chat.created_at);
    const best = group.reduce((a, b) => (b.score > a.score ? b : a));
    db.prepare('UPDATE entries SET raw_text = ? WHERE id = ?').run(best.msgs.find((m) => m.role === 'user')?.content || null, entryId);
    for (const { chat, msgs, entry } of group) importChat(chat, msgs, entry);
    const e = db.prepare('SELECT text, modified_at FROM entries WHERE id = ?').get(entryId);
    insV.run(newId(), entryId, 'dayone', e.text, null, null, null, e.modified_at, e.modified_at);
  }

  function importChat(chat, msgs, entry) {
    const model = chat.chat?.models?.[0] || null;
    const first = msgs.find((m) => m.role === 'user');
    const raw = first?.content || '';
    const sessionId = newId();
    const created = tsIso(chat.created_at);
    const transcript = msgs.map((m) => ({ role: m.role, content: m.content, timestamp: m.timestamp ? tsIso(m.timestamp) : null, model: m.model || null }));

    db.prepare(`INSERT INTO ai_sessions (id, entry_id, mode, status, raw_text, unclear, context, auto_finished, error, created_at, updated_at, source, transcript)
                VALUES (?, ?, 'questions', 'done', ?, '[]', NULL, 0, NULL, ?, ?, 'openwebui', ?)`)
      .run(sessionId, entry.id, raw, created, tsIso(chat.updated_at || chat.created_at), JSON.stringify(transcript));

    insV.run(newId(), entry.id, 'raw', raw, null, null, sessionId, tsIso(first?.timestamp || chat.created_at), tsIso(first?.timestamp || chat.created_at));

    // Verlauf nach dem Rohdiktat: Fragen, Antworten, Nachträge, Fassungen
    let round = 0, idx = 0;
    for (let i = msgs.indexOf(first) + 1; i < msgs.length; i++) {
      const m = msgs[i];
      const at = m.timestamp ? tsIso(m.timestamp) : created;
      if (isQuestionMsg(m)) {
        round++; idx = 0;
        const qs = parseQuestions(m.content);
        for (const q of (qs.length ? qs : [m.content])) insQ.run(newId(), sessionId, round, idx++, 'importiert', q, null, null, at);
        const answer = msgs[i + 1]?.role === 'user' ? msgs[i + 1] : null;
        if (answer) {
          insQ.run(newId(), sessionId, round, idx++, 'gesamtantwort', 'Meine Antwort auf die Rückfragen', answer.content,
            answer.timestamp ? tsIso(answer.timestamp) : at, at);
          i++;
        }
      } else if (m.role === 'assistant') {
        insV.run(newId(), entry.id, 'ai', m.content, m.model || model, 'openwebui', sessionId, at, at);
      } else if (m.role === 'user') {
        insQ.run(newId(), sessionId, Math.max(round, 1) + 10, idx++, 'nachtrag', 'Nachtrag / Korrektur', m.content, at, at);
      }
    }
  }

  // Nicht zugeordnete Chats sichern (für Chat-Archiv / spätere Entscheidung)
  const out = path.join(DATA_DIR, 'import-unmatched-openwebui.json');
  fs.writeFileSync(out, JSON.stringify(unmatched.map((c) => ({
    title: c.chat.title, created_at: tsIso(c.chat.created_at), best_score: Number(c.score.toFixed(2)),
    best_entry_day: c.entry?.day || null, messages: c.msgs.map((m) => ({ role: m.role, content: m.content })),
  })), null, 2));
  console.log(`  Nicht zugeordnete Chats gesichert: ${out}`);
  return { matched, unmatched };
}

// ---------------------------------------------------------------------------
if (WIPE && !DRY) wipe();
const entries = await importDayOne();
const res = importOpenWebUI(entries);
if (res && DRY) {
  for (const c of res.unmatched) console.log(`  ohne Zuordnung: ${tsIso(c.chat.created_at).slice(0, 10)} · ${c.chat.title.slice(0, 60)} (${c.score.toFixed(2)})`);
  for (const c of res.unmatched.filter((c) => c.score >= 0.3)) console.log(`  grenzwertig: ${tsIso(c.chat.created_at).slice(0, 10)} → Eintrag ${c.entry?.day} · ${c.chat.title.slice(0, 50)} (${c.score.toFixed(2)})`);
  console.log('Zuordnung über:', Object.entries(res.matched.reduce((a, c) => ({ ...a, [c.how]: (a[c.how] || 0) + 1 }), {})));
}
console.log('Fertig.');
