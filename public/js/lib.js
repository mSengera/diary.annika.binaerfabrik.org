import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { marked } from 'marked';
import DOMPurify from 'dompurify';

export const html = htm.bind(h);

// ---------------------------------------------------------------------------
// Event-Bus
// ---------------------------------------------------------------------------
const target = new EventTarget();
export const bus = {
  emit: (name, detail) => target.dispatchEvent(new CustomEvent(name, { detail })),
  on: (name, fn) => {
    const handler = (e) => fn(e.detail);
    target.addEventListener(name, handler);
    return () => target.removeEventListener(name, handler);
  },
};

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------
async function request(method, url, body, isForm = false) {
  const opts = { method, headers: {}, credentials: 'same-origin' };
  if (body !== undefined) {
    if (isForm) opts.body = body;
    else { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  }
  const res = await fetch(url, opts);
  if (res.status === 401 && !url.endsWith('/login')) { bus.emit('unauthorized'); throw new Error('Nicht angemeldet'); }
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).error || msg; } catch {}
    throw new Error(msg);
  }
  return res.status === 204 ? null : res.json();
}
const qs = (o = {}) => {
  const s = new URLSearchParams(Object.entries(o).filter(([, v]) => v != null && v !== '')).toString();
  return s ? `?${s}` : '';
};

export const api = {
  me: () => request('GET', '/api/me'),
  login: (password) => request('POST', '/api/login', { password }),
  logout: () => request('POST', '/api/logout'),
  stats: (p) => request('GET', `/api/stats${qs(p)}`),
  years: () => request('GET', '/api/years'),
  statistics: (p) => request('GET', `/api/statistics${qs(p)}`),
  journals: () => request('GET', '/api/journals'),
  createJournal: (d) => request('POST', '/api/journals', d),
  tags: () => request('GET', '/api/tags'),
  entries: (p) => request('GET', `/api/entries${qs(p)}`),
  entry: (id) => request('GET', `/api/entries/${id}`),
  createEntry: (d) => request('POST', '/api/entries', d),
  updateEntry: (id, d) => request('PUT', `/api/entries/${id}`, d),
  deleteEntry: (id) => request('DELETE', `/api/entries/${id}`),
  upload: (id, files) => {
    const fd = new FormData();
    for (const f of files) fd.append('files', f);
    return request('POST', `/api/entries/${id}/attachments`, fd, true);
  },
  deleteAttachment: (id) => request('DELETE', `/api/attachments/${id}`),
  calendar: (p) => request('GET', `/api/calendar${qs(p)}`),
  // KI
  aiSettings: () => request('GET', '/api/ai/settings'),
  saveAiSettings: (d) => request('PUT', '/api/ai/settings', d),
  aiModels: () => request('GET', '/api/ai/models'),
  aiWarm: (purpose) => request('POST', '/api/ai/warm', { purpose }).catch(() => {}),
  aiJobs: () => request('GET', '/api/ai/jobs'),
  jobsOverview: () => request('GET', '/api/ai/jobs/overview'),
  pauseQueue: () => request('POST', '/api/ai/queue/pause'),
  resumeQueue: () => request('POST', '/api/ai/queue/resume'),
  aiStart: (entryId, mode) => request('POST', `/api/entries/${entryId}/ai`, { mode }),
  aiOfEntry: (entryId) => request('GET', `/api/entries/${entryId}/ai`),
  aiAnswer: (questionId, d) => request('PUT', `/api/ai/questions/${questionId}`, d),
  aiUnclear: (sessionId, unclear) => request('PUT', `/api/ai/sessions/${sessionId}/unclear`, { unclear }),
  aiNext: (sessionId, skipRest = false) => request('POST', `/api/ai/sessions/${sessionId}/next`, { skipRest }),
  aiRegenerate: (sessionId) => request('POST', `/api/ai/sessions/${sessionId}/regenerate`),
  aiRetry: (sessionId) => request('POST', `/api/ai/sessions/${sessionId}/retry`),
  aiTrace: (jobId) => request('GET', `/api/ai/jobs/${jobId}/trace`),
  getStyle: (entryId) => request('GET', `/api/entries/${entryId}/style`),
  setStyle: (entryId, style) => request('PUT', `/api/entries/${entryId}/style`, { style }),
  geoSearch: (q) => request('GET', `/api/geo/search${qs({ q })}`),
  geoReverse: (lat, lon) => request('GET', `/api/geo/reverse${qs({ lat, lon })}`),
  mapPoints: (p) => request('GET', `/api/map${qs(p)}`),
  periodWeek: (start) => request('GET', `/api/periods/week${qs({ start })}`),
  periodMonth: (month) => request('GET', `/api/periods/month${qs({ month })}`),
  periodYear: (year) => request('GET', `/api/periods/year${qs({ year })}`),
  dueRecaps: () => request('GET', '/api/periods/due'),
  createRecap: (type, key, mode) => request('POST', '/api/periods/recap', { type, key, mode }),
  backfillRecaps: (year, type) => request('POST', '/api/periods/backfill', { year, type }),
  pushKey: () => request('GET', '/api/push/key'),
  pushSubscribe: (subscription) => request('POST', '/api/push/subscribe', { subscription }),
  pushUnsubscribe: (endpoint) => request('POST', '/api/push/unsubscribe', { endpoint }),
  pushTest: () => request('POST', '/api/push/test'),
  chats: () => request('GET', '/api/chats'),
  createChat: () => request('POST', '/api/chats'),
  renameChat: (id, title) => request('PUT', `/api/chats/${id}`, { title }),
  deleteChat: (id) => request('DELETE', `/api/chats/${id}`),
  sendChat: (id, content) => request('POST', `/api/chats/${id}/messages`, { content }),
  retryChat: (id) => request('POST', `/api/chats/${id}/retry`),
  chatToEntry: (id) => request('POST', `/api/chats/${id}/entry`),
  history: (entryId) => request('GET', `/api/entries/${entryId}/history`),
  restoreVersion: (entryId, versionId) => request('POST', `/api/entries/${entryId}/versions/${versionId}/restore`),
  media: (p) => request('GET', `/api/media${qs(p)}`),
};

// ---------------------------------------------------------------------------
// Hash-Router:  #/entries?journal=…&id=…
// ---------------------------------------------------------------------------
export function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '') || 'entries';
  const [path, query = ''] = raw.split('?');
  return { view: path.split('/')[0] || 'entries', params: Object.fromEntries(new URLSearchParams(query)) };
}
export function hrefFor(view, params = {}) {
  const s = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== '' && v !== false)).toString();
  return `#/${view}${s ? `?${s}` : ''}`;
}
export function navigate(view, params = {}, { replace = false } = {}) {
  const href = hrefFor(view, params);
  if (replace) {
    history.replaceState(null, '', href);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  } else {
    location.hash = href;
  }
}
export function useRoute() {
  const [route, setRoute] = useState(parseHash);
  useEffect(() => {
    const onChange = () => setRoute(parseHash());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

const FILTER_KEYS = ['journal', 'tag', 'q', 'starred', 'day', 'onthisday'];

export const AI_STATUS = {
  asking: { label: 'Rückfragen werden vorbereitet…', short: 'KI arbeitet', tone: 'busy' },
  answering: { label: 'Rückfragen warten auf dich', short: 'Fragen offen', tone: 'todo' },
  clarifying_pending: { label: 'Prüft, ob noch etwas unklar ist…', short: 'KI arbeitet', tone: 'busy' },
  clarifying: { label: 'Verständnisfragen warten auf dich', short: 'Fragen offen', tone: 'todo' },
  writing: { label: 'Eintrag wird geschrieben…', short: 'Wird geschrieben', tone: 'busy' },
  error: { label: 'Bei der KI ist etwas schiefgegangen', short: 'Fehler', tone: 'error' },
};
export const filtersOf = (params) =>
  Object.fromEntries(FILTER_KEYS.filter((k) => params[k]).map((k) => [k, params[k]]));

// ---------------------------------------------------------------------------
// Datum & Zeit
// ---------------------------------------------------------------------------
const LOCALE = 'de-DE';
export const browserTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Berlin';
export const pad = (n) => String(n).padStart(2, '0');

export function fmt(iso, opts, tz) {
  try { return new Intl.DateTimeFormat(LOCALE, { ...opts, timeZone: tz || undefined }).format(new Date(iso)); }
  catch { return new Intl.DateTimeFormat(LOCALE, opts).format(new Date(iso)); }
}
export const timeOf = (iso, tz) => fmt(iso, { hour: '2-digit', minute: '2-digit' }, tz);

/** 'YYYY-MM-DD' → lokales Date (Mitternacht) */
export const dayDate = (day) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d); };
export const dayLabel = (day, opts) => new Intl.DateTimeFormat(LOCALE, opts).format(dayDate(day));
export const longDay = (day) => dayLabel(day, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
export const monthLabel = (ym) => dayLabel(`${ym}-01`, { month: 'long', year: 'numeric' });
export const todayKey = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

export function toLocalInput(iso) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
export const fromLocalInput = (v) => new Date(v).toISOString();

export function yearsAgo(day) {
  const n = new Date().getFullYear() - Number(day.slice(0, 4));
  return n === 1 ? 'Vor einem Jahr' : `Vor ${n} Jahren`;
}

// ---------------------------------------------------------------------------
// Ort & Wetter (Day-One-Format)
// ---------------------------------------------------------------------------
export function placeOf(loc) {
  if (!loc) return '';
  const city = loc.localityName || loc.administrativeArea;
  if (loc.placeName && city && loc.placeName !== city) return `${loc.placeName}, ${city}`;
  return loc.placeName || city || loc.country || '';
}
export function weatherOf(w) {
  if (!w) return '';
  const t = w.temperatureCelsius != null ? `${Math.round(w.temperatureCelsius)} °C` : '';
  return [t, w.conditionsDescription].filter(Boolean).join(' · ');
}

// ---------------------------------------------------------------------------
// Markdown (Day-One-kompatibel: Bilder als ![](dayone-moment://ID))
// ---------------------------------------------------------------------------
export const MOMENT_RE = /dayone-moment:\/*(?:(?:video|audio|pdfAttachment)\/)?([A-Za-z0-9-]+)/g;
const MOMENT_IMG_RE = /!\[[^\]]*\]\(dayone-moment:\/*(?:(video|audio|pdfAttachment)\/)?([A-Za-z0-9-]+)\)/g;

export const referencedIds = (text) => new Set([...(text || '').matchAll(MOMENT_RE)].map((m) => m[1]));

export function momentRef(a) {
  const kind = { video: 'video/', audio: 'audio/', pdf: 'pdfAttachment/' }[a.type];
  return kind ? `![](dayone-moment:/${kind}${a.id})` : `![](dayone-moment://${a.id})`;
}

marked.setOptions({ gfm: true, breaks: true });

function mediaHtml(id, kind, att) {
  if (kind === 'video' || att?.type === 'video') {
    return `<figure class="media media-video"><video src="/media/${id}" controls preload="metadata" playsinline></video></figure>`;
  }
  if (kind === 'audio' || att?.type === 'audio') {
    return `<figure class="media media-audio"><audio src="/media/${id}" controls preload="none"></audio></figure>`;
  }
  if (kind === 'pdfAttachment' || att?.type === 'pdf') {
    return `<figure class="media media-file"><a href="/media/${id}" target="_blank" rel="noopener">PDF öffnen</a></figure>`;
  }
  const ratio = att?.width && att?.height ? ` style="aspect-ratio:${att.width}/${att.height}"` : '';
  return `<figure class="media media-photo" data-id="${id}"><img src="/media/${id}/large" loading="lazy" alt=""${ratio}></figure>`;
}

export function renderMarkdown(text, attachments = []) {
  const byId = Object.fromEntries(attachments.map((a) => [a.id, a]));
  const src = (text || '').replace(MOMENT_IMG_RE, (_, kind, id) => `\n\n${mediaHtml(id, kind, byId[id])}\n\n`);
  const clean = DOMPurify.sanitize(marked.parse(src), { ADD_ATTR: ['target', 'controls', 'playsinline', 'preload', 'loading'] });

  // Aufeinanderfolgende Fotos zu einer Galerie zusammenfassen
  const tpl = document.createElement('template');
  tpl.innerHTML = clean;
  const root = tpl.content;
  let node = root.firstChild;
  while (node) {
    const next = node.nextSibling;
    if (node.nodeType === 1 && node.matches('figure.media-photo')) {
      const run = [node];
      let n = node.nextSibling;
      while (n && ((n.nodeType === 3 && !n.textContent.trim()) || (n.nodeType === 1 && n.matches('figure.media-photo')))) {
        if (n.nodeType === 1) run.push(n);
        n = n.nextSibling;
      }
      if (run.length > 1) {
        const gallery = document.createElement('div');
        gallery.className = `gallery gallery-${Math.min(run.length, 4)}`;
        root.insertBefore(gallery, node);
        run.forEach((f) => gallery.appendChild(f));
        node = gallery.nextSibling;
        continue;
      }
    }
    node = next;
  }
  // Erste Zeile wie in Day One als Titel hervorheben
  const first = root.firstElementChild;
  if (first?.tagName === 'P') {
    const br = first.querySelector('br');
    if (br && br.parentNode === first) {
      const title = document.createElement('p');
      title.className = 'lead-title';
      while (first.firstChild !== br) title.appendChild(first.firstChild);
      br.remove();
      root.insertBefore(title, first);
    } else if (first.textContent.length <= 90 && !first.querySelector('img')) {
      first.className = 'lead-title';
    }
  }

  const div = document.createElement('div');
  div.appendChild(root);
  return div.innerHTML;
}

/** Klartext für Vorschauen: Titel = erste Zeile, Rest = Auszug. */
export function summarize(text) {
  const plain = (text || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, '$1')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/(^|\s)[*_](\S[^*_]*?)[*_](?=\s|$|[.,!?])/g, '$1$2');
  const lines = plain.split('\n').map((l) => l.trim()).filter(Boolean);
  return { title: lines[0] || '', body: lines.slice(1).join(' ').slice(0, 280) };
}
