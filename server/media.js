import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import exifReader from 'exif-reader';
import { db, newId, MEDIA_DIR, CACHE_DIR } from './db.js';

sharp.cache(false);
sharp.concurrency(2);

const EXT = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp',
  'image/heic': '.heic', 'image/heif': '.heif', 'image/avif': '.avif', 'image/tiff': '.tiff',
  'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm',
  'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/aac': '.aac', 'audio/wav': '.wav',
  'application/pdf': '.pdf',
};

export function kindOf(mime = '') {
  if (mime.startsWith('image/')) return 'photo';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime === 'application/pdf') return 'pdf';
  return null;
}

async function md5Of(file) {
  const hash = crypto.createHash('md5');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * Übernimmt eine Datei (wird verschoben!) als Anhang eines Eintrags.
 * Wird vom Upload genutzt und später auch vom Day-One-Import.
 */
export async function storeFile(entryId, srcPath, { mime, originalName = '', id = newId(), md5, sort = 9999, move = true } = {}) {
  const type = kindOf(mime);
  if (!type) throw new Error(`Dateityp nicht unterstützt: ${mime || originalName}`);
  const ext = EXT[mime] || path.extname(originalName).toLowerCase() || '';
  const filename = id + ext;
  const dest = path.join(MEDIA_DIR, filename);

  md5 ||= await md5Of(srcPath);
  if (move) {
    try { await fsp.rename(srcPath, dest); }
    catch { await fsp.copyFile(srcPath, dest); await fsp.unlink(srcPath).catch(() => {}); }
  } else {
    await fsp.copyFile(srcPath, dest);
  }

  let width = null, height = null, gps = null, takenAt = null;
  if (type === 'photo') {
    try {
      const meta = await sharp(dest, { failOn: 'none' }).metadata();
      const rotated = (meta.orientation || 1) >= 5;
      width = rotated ? meta.height : meta.width;
      height = rotated ? meta.width : meta.height;
      if (meta.exif) ({ gps, takenAt } = readExif(meta.exif));
    } catch { /* z. B. HEIC ohne Decoder – Original bleibt trotzdem erhalten */ }
  }

  db.prepare(`INSERT INTO attachments (id, entry_id, type, mime, filename, md5, width, height, sort, created_at, location, taken_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, entryId, type, mime, filename, md5, width, height, sort, new Date().toISOString(),
      gps ? JSON.stringify(gps) : null, takenAt);

  if (type === 'photo') ensureVariant(getAttachment(id), 'thumb').catch(() => {});
  return getAttachment(id);
}

/** GPS-Position und Aufnahmezeit aus EXIF (falls vorhanden). */
function readExif(buf) {
  try {
    const x = exifReader(buf);
    const g = x.GPSInfo || x.gps;
    const toDeg = (v, ref) => {
      if (v == null) return null;
      const d = Array.isArray(v) ? v[0] + v[1] / 60 + v[2] / 3600 : Number(v);
      return /[SW]/i.test(ref || '') ? -d : d;
    };
    const lat = g ? toDeg(g.GPSLatitude, g.GPSLatitudeRef) : null;
    const lon = g ? toDeg(g.GPSLongitude, g.GPSLongitudeRef) : null;
    const dt = x.Photo?.DateTimeOriginal || x.exif?.DateTimeOriginal;
    return {
      gps: Number.isFinite(lat) && Number.isFinite(lon) && (lat || lon) ? { latitude: lat, longitude: lon } : null,
      takenAt: dt instanceof Date && !Number.isNaN(dt.getTime()) ? dt.toISOString() : null,
    };
  } catch {
    return { gps: null, takenAt: null };
  }
}

export const getAttachment = (id) => db.prepare('SELECT * FROM attachments WHERE id = ?').get(id);

export const publicAttachment = (a) => ({
  id: a.id, entry_id: a.entry_id, type: a.type, mime: a.mime, width: a.width, height: a.height, sort: a.sort,
  location: a.location ? JSON.parse(a.location) : null, taken_at: a.taken_at || null,
});

const SIZES = { thumb: 480, large: 1800 };
const inflight = new Map();

/** Liefert den Pfad einer verkleinerten WebP-Variante (wird bei Bedarf erzeugt) oder null. */
export function ensureVariant(a, size) {
  if (!a || a.type !== 'photo' || !SIZES[size]) return Promise.resolve(null);
  const out = path.join(CACHE_DIR, `${a.id}_${size}.webp`);
  if (fs.existsSync(out)) return Promise.resolve(out);
  if (inflight.has(out)) return inflight.get(out);

  const job = (async () => {
    const tmp = `${out}.${process.pid}.${Date.now()}.tmp`;
    try {
      await sharp(path.join(MEDIA_DIR, a.filename), { failOn: 'none' })
        .rotate()
        .resize(SIZES[size], SIZES[size], { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: size === 'thumb' ? 72 : 82 })
        .toFile(tmp);
      await fsp.rename(tmp, out);
      return out;
    } catch {
      await fsp.unlink(tmp).catch(() => {});
      return null;
    } finally {
      inflight.delete(out);
    }
  })();
  inflight.set(out, job);
  return job;
}

export async function removeAttachmentFiles(a) {
  await fsp.unlink(path.join(MEDIA_DIR, a.filename)).catch(() => {});
  for (const size of Object.keys(SIZES)) {
    await fsp.unlink(path.join(CACHE_DIR, `${a.id}_${size}.webp`)).catch(() => {});
  }
}
