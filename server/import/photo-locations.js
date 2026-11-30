/**
 * Übernimmt Ort und Aufnahmezeit der Fotos/Videos aus dem Day-One-JSON in die
 * bestehenden Anhänge (ohne Neuimport).
 *   docker compose exec diary node --disable-warning=ExperimentalWarning server/import/photo-locations.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../db.js';

const dir = process.argv[2] || '/import/dayone';
let updated = 0;
const st = db.prepare('UPDATE attachments SET location = ?, taken_at = coalesce(taken_at, ?) WHERE id = ?');
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
  const data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  for (const e of data.entries) {
    for (const m of [...(e.photos || []), ...(e.videos || [])]) {
      if (!m.location && !m.date) continue;
      const loc = m.location ? {
        latitude: m.location.latitude, longitude: m.location.longitude, placeName: m.location.placeName,
        localityName: m.location.localityName, administrativeArea: m.location.administrativeArea,
        country: m.location.country, timeZoneName: m.location.timeZoneName,
      } : null;
      updated += st.run(loc ? JSON.stringify(loc) : null, m.date ? new Date(m.date).toISOString() : null, m.identifier).changes;
    }
  }
}
console.log(`${updated} Anhänge aktualisiert.`);
