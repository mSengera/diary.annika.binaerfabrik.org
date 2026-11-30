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

/** Entfernung zweier Orte in Metern (Haversine). */
function distance(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * rad, dLon = (b.longitude - a.longitude) * rad;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(x));
}

/** Fotos, die näher beieinander liegen, teilen sich einen Pin. */
const SAME_PLACE_M = 300;

/**
 * Alle Orte für die Karte. Ein Eintrag kann mehrere Pins haben: einen für den
 * eigenen Ort und einen für jeden Ort, an dem seine Fotos entstanden sind.
 * Jeder Pin zeigt ein Foto, das auch wirklich dort aufgenommen wurde.
 */
geoRouter.get('/map', (req, res) => {
  const where = [];
  const p = [];
  if (req.query.year) { where.push('substr(e.day, 1, 4) = ?'); p.push(String(req.query.year)); }
  if (req.query.journal) { where.push('e.journal_id = ?'); p.push(String(req.query.journal)); }
  const rows = db.prepare(`SELECT e.id, e.day, e.text, e.location FROM entries e
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`).all(...p);
  const photosOf = db.prepare(`SELECT id, location FROM attachments
    WHERE entry_id = ? AND type = 'photo' ORDER BY sort`);
  const valid = (l) => l?.latitude != null && l?.longitude != null;
  const out = [];
  for (const r of rows) {
    const own = r.location ? JSON.parse(r.location) : null;
    const photos = photosOf.all(r.id).map((a) => ({ id: a.id, loc: a.location ? JSON.parse(a.location) : null }));
    const located = photos.filter((a) => valid(a.loc));
    if (!valid(own) && !located.length) continue;
    const title = (r.text || '').replace(/!\[[^\]]*\]\([^)]*\)/g, '').split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) || '';

    // Fotos nach Ort gruppieren; Fotos am Ort des Eintrags gehören zu dessen Pin
    const groups = [];
    const ownGroup = valid(own) ? { loc: own, photos: [], own: true } : null;
    for (const a of located) {
      if (ownGroup && distance(own, a.loc) <= SAME_PLACE_M) { ownGroup.photos.push(a); continue; }
      const g = groups.find((x) => distance(x.loc, a.loc) <= SAME_PLACE_M);
      if (g) g.photos.push(a); else groups.push({ loc: a.loc, photos: [a], own: false });
    }
    if (ownGroup) {
      // Kein Foto vom Ort des Eintrags? Dann ein Foto ohne Ortsangabe, aber keins von woanders.
      if (!ownGroup.photos.length) {
        const unplaced = photos.find((a) => !valid(a.loc));
        if (unplaced) ownGroup.cover = unplaced.id;
      }
      groups.unshift(ownGroup);
    }
    groups.forEach((g, i) => {
      out.push({
        key: `${r.id}:${i}`, id: r.id, day: r.day, title: title.slice(0, 90),
        cover: g.cover || g.photos[0]?.id || null, photos: g.photos.length, from_photo: !g.own,
        lat: g.loc.latitude, lon: g.loc.longitude,
        place: g.loc.placeName || g.loc.localityName || '', locality: g.loc.localityName || '', country: g.loc.country || '',
      });
    });
  }
  res.json(out);
});
