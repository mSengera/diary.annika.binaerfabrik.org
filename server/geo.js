import express from 'express';
import { db } from './db.js';

/**
 * Ortsnamen über OpenStreetMap Nominatim – nur über den Server, mit Cache und
 * höchstens einer Anfrage pro Sekunde (Nutzungsregeln von Nominatim).
 */
export const geoRouter = express.Router();

const BASE = process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org';
const UA = `diary-selfhosted/1.0${process.env.NOMINATIM_EMAIL ? ` (${process.env.NOMINATIM_EMAIL})` : ''}`;

let last = 0;
let chain = Promise.resolve();
function throttled(fn) {
  const run = chain.then(async () => {
    const wait = Math.max(0, last + 1100 - Date.now());
    if (wait) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
    return fn();
  });
  chain = run.catch(() => {});
  return run;
}

async function cached(key, fetcher) {
  const hit = db.prepare('SELECT value FROM geocache WHERE key = ?').get(key);
  if (hit) return JSON.parse(hit.value);
  const value = await throttled(fetcher);
  db.prepare('INSERT OR REPLACE INTO geocache (key, value, created_at) VALUES (?, ?, ?)').run(key, JSON.stringify(value), new Date().toISOString());
  return value;
}

async function nominatim(path) {
  const res = await fetch(`${BASE}${path}`, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'de' }, signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Ortssuche nicht erreichbar (${res.status})`);
  return res.json();
}

/** Nominatim-Ergebnis → Day-One-Format, damit alle Orte gleich aussehen. */
function toLocation(r) {
  const a = r.address || {};
  const locality = a.city || a.town || a.village || a.municipality || a.suburb || a.county;
  const street = [a.road, a.house_number].filter(Boolean).join(' ');
  const placeName = r.name && r.name !== locality ? r.name : (street || a.neighbourhood || a.suburb || locality || '');
  return {
    latitude: Number(r.lat), longitude: Number(r.lon),
    placeName, localityName: locality || '', administrativeArea: a.state || '', country: a.country || '',
    display: r.display_name,
  };
}

geoRouter.get('/geo/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 3) return res.json([]);
  try {
    const list = await cached(`s:${q.toLowerCase()}`, () =>
      nominatim(`/search?format=jsonv2&addressdetails=1&limit=6&q=${encodeURIComponent(q)}`));
    res.json(list.map(toLocation));
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

geoRouter.get('/geo/reverse', async (req, res) => {
  const lat = Number(req.query.lat), lon = Number(req.query.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return res.status(400).json({ error: 'Koordinaten fehlen' });
  try {
    // auf ~10 m runden, damit der Cache greift
    const r = await cached(`r:${lat.toFixed(4)},${lon.toFixed(4)}`, () =>
      nominatim(`/reverse?format=jsonv2&addressdetails=1&zoom=18&lat=${lat}&lon=${lon}`));
    if (r.error) return res.json({ latitude: lat, longitude: lon, placeName: '', localityName: '', administrativeArea: '', country: '' });
    res.json({ ...toLocation(r), latitude: lat, longitude: lon });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

/** Alle Orte für die Karte: Ort des Eintrags, sonst Ort des ersten Fotos. */
geoRouter.get('/map', (req, res) => {
  const where = [];
  const p = [];
  if (req.query.year) { where.push('substr(e.day, 1, 4) = ?'); p.push(String(req.query.year)); }
  if (req.query.journal) { where.push('e.journal_id = ?'); p.push(String(req.query.journal)); }
  const rows = db.prepare(`
    SELECT e.id, e.day, e.text, e.location,
      (SELECT a.location FROM attachments a WHERE a.entry_id = e.id AND a.location IS NOT NULL ORDER BY a.sort LIMIT 1) AS photo_location,
      (SELECT a.id FROM attachments a WHERE a.entry_id = e.id AND a.type = 'photo' ORDER BY a.sort LIMIT 1) AS cover
    FROM entries e ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`).all(...p);
  const out = [];
  for (const r of rows) {
    const own = r.location ? JSON.parse(r.location) : null;
    const loc = own?.latitude != null ? own : (r.photo_location ? JSON.parse(r.photo_location) : null);
    if (loc?.latitude == null || loc?.longitude == null) continue;
    const title = (r.text || '').replace(/!\[[^\]]*\]\([^)]*\)/g, '').split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) || '';
    out.push({
      id: r.id, day: r.day, title: title.slice(0, 90), cover: r.cover, from_photo: !own,
      lat: loc.latitude, lon: loc.longitude,
      place: loc.placeName || loc.localityName || '', locality: loc.localityName || '', country: loc.country || '',
    });
  }
  res.json(out);
});
