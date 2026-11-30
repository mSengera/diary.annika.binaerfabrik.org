import crypto from 'node:crypto';
import express from 'express';

const PASSWORD = process.env.APP_PASSWORD || '';
const SECRET = process.env.SESSION_SECRET
  || crypto.createHash('sha256').update('diary-session:' + PASSWORD).digest('hex');
const COOKIE = 'diary_session';
const MAX_AGE_S = 60 * 60 * 24 * 60; // 60 Tage

if (!PASSWORD) {
  console.warn('[auth] APP_PASSWORD ist nicht gesetzt – die App ist OHNE Login erreichbar.');
}

const hmac = (value) => crypto.createHmac('sha256', SECRET).update(value).digest('base64url');
const sha = (value) => crypto.createHash('sha256').update(String(value)).digest();

function verify(token) {
  if (!token) return false;
  const i = token.lastIndexOf('.');
  if (i < 1) return false;
  const value = token.slice(0, i);
  const sig = Buffer.from(token.slice(i + 1));
  const expected = Buffer.from(hmac(value));
  if (sig.length !== expected.length || !crypto.timingSafeEqual(sig, expected)) return false;
  return Number(value) > Date.now();
}

function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export const isAuthed = (req) => !PASSWORD || verify(cookies(req)[COOKIE]);

function setCookie(req, res, value, maxAge) {
  const secure = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie',
    `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
}

export const authRouter = express.Router();

authRouter.get('/me', (req, res) => {
  res.json({ authRequired: !!PASSWORD, authenticated: isAuthed(req) });
});

authRouter.post('/login', async (req, res) => {
  const given = String(req.body?.password ?? '');
  if (!PASSWORD || crypto.timingSafeEqual(sha(given), sha(PASSWORD))) {
    const expires = String(Date.now() + MAX_AGE_S * 1000);
    setCookie(req, res, `${expires}.${hmac(expires)}`, MAX_AGE_S);
    return res.json({ ok: true });
  }
  await new Promise((r) => setTimeout(r, 800)); // Brute-Force bremsen
  res.status(401).json({ error: 'Falsches Passwort' });
});

authRouter.post('/logout', (req, res) => {
  setCookie(req, res, '', 0);
  res.json({ ok: true });
});

export function requireAuth(req, res, next) {
  if (isAuthed(req)) return next();
  res.status(401).json({ error: 'Nicht angemeldet' });
}
