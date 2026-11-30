import express from 'express';
import webpush from 'web-push';
import { db } from './db.js';
import { getSetting } from './ai/ollama.js';

/**
 * Web Push: Schlüssel werden beim ersten Start erzeugt und in der DB gespeichert.
 * Auf dem iPhone funktioniert Push nur, wenn die App über „Zum Home-Bildschirm“
 * installiert ist und über HTTPS läuft.
 */
export const pushRouter = express.Router();

const getKV = (k) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value;
const setKV = (k, v) => db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(k, v);

function vapid() {
  let pub = process.env.VAPID_PUBLIC_KEY || getKV('vapid_public');
  let priv = process.env.VAPID_PRIVATE_KEY || getKV('vapid_private');
  if (!pub || !priv) {
    const keys = webpush.generateVAPIDKeys();
    pub = keys.publicKey; priv = keys.privateKey;
    setKV('vapid_public', pub); setKV('vapid_private', priv);
  }
  return { pub, priv };
}
const keys = vapid();
// Apple verlangt eine gültige mailto:- oder https:-Adresse; per VAPID_SUBJECT anpassbar.
webpush.setVapidDetails(process.env.VAPID_SUBJECT?.trim() || 'mailto:tagebuch@example.com', keys.pub, keys.priv);

const now = () => new Date().toISOString();

/**
 * Benachrichtigung an alle Geräte senden.
 * kind: write | questions | chat | test  (abschaltbar über die Einstellungen notify_*)
 */
export async function notify(kind, { title, body, url = '/', tag }) {
  if (kind !== 'test' && getSetting(`notify_${kind}`) === '0') return { sent: 0 };
  const subs = db.prepare('SELECT * FROM push_subscriptions').all();
  const payload = JSON.stringify({ title, body, url, tag: tag || kind });
  let sent = 0;
  await Promise.all(subs.map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: JSON.parse(s.keys) }, payload, { TTL: 60 * 60 * 24 });
      db.prepare('UPDATE push_subscriptions SET last_ok_at = ?, failures = 0 WHERE endpoint = ?').run(now(), s.endpoint);
      sent++;
    } catch (err) {
      // 404/410: Abo existiert nicht mehr → entfernen
      if (err.statusCode === 404 || err.statusCode === 410 || s.failures >= 5) {
        db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(s.endpoint);
      } else {
        db.prepare('UPDATE push_subscriptions SET failures = failures + 1 WHERE endpoint = ?').run(s.endpoint);
      }
      console.warn('[push]', err.statusCode || '', err.body || err.message);
    }
  }));
  return { sent, devices: subs.length };
}

/** Feuert und vergisst – Push darf nie einen Job zum Scheitern bringen. */
export const notifySoon = (kind, msg) => { notify(kind, msg).catch((e) => console.warn('[push]', e.message)); };

pushRouter.get('/push/key', (req, res) => {
  res.json({ publicKey: keys.pub, devices: db.prepare('SELECT count(*) AS n FROM push_subscriptions').get().n });
});

pushRouter.post('/push/subscribe', (req, res) => {
  const sub = req.body?.subscription;
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) return res.status(400).json({ error: 'Ungültiges Abo' });
  db.prepare(`INSERT INTO push_subscriptions (endpoint, keys, user_agent, created_at) VALUES (?, ?, ?, ?)
              ON CONFLICT(endpoint) DO UPDATE SET keys = excluded.keys, user_agent = excluded.user_agent, failures = 0`)
    .run(sub.endpoint, JSON.stringify(sub.keys), String(req.headers['user-agent'] || '').slice(0, 200), now());
  res.json({ ok: true });
});

pushRouter.post('/push/unsubscribe', (req, res) => {
  if (req.body?.endpoint) db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(req.body.endpoint);
  res.json({ ok: true });
});

pushRouter.post('/push/test', async (req, res) => {
  const r = await notify('test', { title: 'Tagebuch', body: 'Benachrichtigungen sind aktiv. 🎉', url: '/#/settings' });
  res.json(r);
});
