import { db } from './db.js';

/**
 * Statistik über das ganze Tagebuch. Wird bei jedem Aufruf frisch berechnet
 * (bei einigen tausend Einträgen deutlich unter 100 ms).
 */

const MEDIA_RE = /!\[[^\]]*\]\([^)]*\)/g;
const plain = (t) => (t || '').replace(MEDIA_RE, ' ').replace(/[#*_>`~\\[\]()|-]/g, ' ');
const countWords = (t) => (plain(t).match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) || []).length;
const countChars = (t) => plain(t).replace(/\s+/g, ' ').trim().length;

const parse = (v) => { try { return v ? JSON.parse(v) : null; } catch { return null; } };
const addDays = (day, n) => {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const titleOf = (text) => (plain(text).split('\n').map((l) => l.trim()).find(Boolean) || '').slice(0, 90);

function hourIn(iso, tz) {
  try {
    return Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).format(new Date(iso)));
  } catch {
    return new Date(iso).getUTCHours();
  }
}

export function computeStats({ today, year }) {
  const rows = db.prepare(`
    SELECT e.id, e.day, e.created_at, e.timezone, e.text, e.raw_text, e.tags, e.location, e.starred, e.extra,
      (SELECT count(*) FROM attachments a WHERE a.entry_id = e.id AND a.type = 'photo') AS photos,
      (SELECT count(*) FROM attachments a WHERE a.entry_id = e.id AND a.type = 'video') AS videos
    FROM entries e WHERE e.kind = 'entry' ORDER BY e.created_at`).all();

  const totals = { entries: rows.length, words: 0, chars: 0, photos: 0, videos: 0, starred: 0, dictated_words: 0 };
  const days = new Map(); // day -> {entries, words}
  const weekday = Array(7).fill(0); // Mo..So
  const hours = Array(24).fill(0);
  const timedEntries = { n: 0 };
  const years = new Map();
  const months = new Map();
  const tags = new Map();
  const places = new Map();
  const countries = new Set();
  const lengths = [];

  for (const r of rows) {
    const words = countWords(r.text);
    const chars = countChars(r.text);
    totals.words += words;
    totals.chars += chars;
    totals.photos += r.photos;
    totals.videos += r.videos;
    totals.starred += r.starred ? 1 : 0;
    if (r.raw_text) totals.dictated_words += countWords(r.raw_text);
    lengths.push({ id: r.id, day: r.day, words, title: titleOf(r.text) });

    const d = days.get(r.day) || { entries: 0, words: 0 };
    d.entries++; d.words += words;
    days.set(r.day, d);

    const wd = (new Date(`${r.day}T12:00:00Z`).getUTCDay() + 6) % 7;
    weekday[wd]++;
    const extra = parse(r.extra);
    // Ganztägige Einträge (Day One: 00:00 Uhr) verfälschen sonst die Uhrzeiten
    if (!extra?.isAllDay) { hours[hourIn(r.created_at, r.timezone)]++; timedEntries.n++; }

    const y = r.day.slice(0, 4);
    const ys = years.get(y) || { year: y, entries: 0, days: new Set(), words: 0, photos: 0 };
    ys.entries++; ys.days.add(r.day); ys.words += words; ys.photos += r.photos;
    years.set(y, ys);

    const m = r.day.slice(0, 7);
    const ms = months.get(m) || { month: m, entries: 0, words: 0 };
    ms.entries++; ms.words += words;
    months.set(m, ms);

    for (const t of parse(r.tags) || []) {
      const k = t.toLocaleLowerCase('de-DE');
      const cur = tags.get(k) || { label: t, n: 0 };
      cur.n++;
      tags.set(k, cur);
    }
    const loc = parse(r.location);
    if (loc) {
      const name = loc.localityName || loc.administrativeArea || loc.placeName;
      if (name) places.set(name, (places.get(name) || 0) + 1);
      if (loc.country) countries.add(loc.country);
    }
  }

  // Serien (aufeinanderfolgende Tage mit Eintrag)
  const sortedDays = [...days.keys()].sort();
  let longest = { length: 0, from: null, to: null };
  let run = null;
  for (const d of sortedDays) {
    if (run && addDays(run.to, 1) === d) run.to = d, run.length++;
    else run = { from: d, to: d, length: 1 };
    if (run.length > longest.length) longest = { ...run };
  }
  let current = { length: 0, from: null, to: null };
  const last = sortedDays.at(-1);
  if (last && (last === today || last === addDays(today, -1))) {
    let from = last, n = 1;
    while (days.has(addDays(from, -1))) { from = addDays(from, -1); n++; }
    current = { length: n, from, to: last };
  }

  // Zeiträume relativ zu heute
  const sumSince = (fromDay) => {
    let entries = 0, words = 0;
    for (const [d, v] of days) if (d >= fromDay && d <= today) { entries += v.entries; words += v.words; }
    return { entries, words };
  };
  const t = new Date(`${today}T12:00:00Z`);
  const monday = addDays(today, -((t.getUTCDay() + 6) % 7));

  // Heatmap für das gewählte Jahr
  const heat = [];
  for (const [d, v] of days) if (d.startsWith(year)) heat.push({ day: d, entries: v.entries, words: v.words });

  // Monatsverlauf: die letzten 24 Monate bis heute
  const monthSeries = [];
  const [ty, tm] = today.split('-').map(Number);
  for (let i = 23; i >= 0; i--) {
    const dt = new Date(Date.UTC(ty, tm - 1 - i, 1));
    const key = dt.toISOString().slice(0, 7);
    monthSeries.push(months.get(key) || { month: key, entries: 0, words: 0 });
  }

  lengths.sort((a, b) => b.words - a.words);
  const ai = db.prepare(`
    SELECT
      (SELECT count(*) FROM ai_questions WHERE kind NOT IN ('gesamtantwort','nachtrag')) AS questions,
      (SELECT count(*) FROM ai_questions WHERE answer IS NOT NULL AND trim(answer) <> '' AND skipped = 0) AS answers,
      (SELECT count(*) FROM entry_versions WHERE source = 'ai') AS versions,
      (SELECT count(DISTINCT entry_id) FROM ai_sessions) AS entries_with_ai`).get();
  const answerWords = db.prepare(`SELECT answer FROM ai_questions WHERE answer IS NOT NULL AND skipped = 0`).all()
    .reduce((s, q) => s + countWords(q.answer), 0);

  return {
    totals: {
      ...totals,
      days: days.size,
      avg_words: rows.length ? Math.round(totals.words / rows.length) : 0,
      places: places.size,
      countries: countries.size,
      tags: tags.size,
      first_day: sortedDays[0] || null,
      reading_minutes: Math.round(totals.words / 230),
    },
    streaks: { current, longest },
    periods: {
      week: sumSince(monday),
      month: sumSince(`${today.slice(0, 7)}-01`),
      year: sumSince(`${today.slice(0, 4)}-01-01`),
    },
    heatmap: { year, days: heat, years: [...years.keys()].sort().reverse() },
    months: monthSeries,
    weekday,
    hours,
    timed_entries: timedEntries.n,
    years: [...years.values()].map((y) => ({ year: y.year, entries: y.entries, days: y.days.size, words: y.words, photos: y.photos }))
      .sort((a, b) => b.year.localeCompare(a.year)),
    top_tags: [...tags.values()].sort((a, b) => b.n - a.n).slice(0, 12).map((x) => ({ tag: x.label, count: x.n })),
    top_places: [...places].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([place, count]) => ({ place, count })),
    longest_entries: lengths.slice(0, 5),
    ai: { ...ai, answer_words: answerWords },
  };
}
