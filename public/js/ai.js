import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { html, api, bus, navigate, filtersOf, renderMarkdown, dayLabel, fmt } from './lib.js';
import { Icon } from './ui.js';
import { PushSettings } from './push.js';

const KIND = {
  pruefen: { label: 'Prüfen', color: '#d19a1f' },
  durchdenken: { label: 'Durchdenken', color: '#8a5cd1' },
  konkretisieren: { label: 'Konkretisieren', color: '#2f9e74' },
  position: { label: 'Position beziehen', color: '#e0663a' },
  vergangenheit: { label: 'Bezug zur Vergangenheit', color: '#3a8fd9' },
  verstaendnis: { label: 'Verständnisfrage', color: '#6b7280' },
  importiert: { label: 'Rückfrage', color: '#6b7280' },
  gesamtantwort: { label: 'Antwort', color: '#6b7280' },
  nachtrag: { label: 'Nachtrag', color: '#6b7280' },
};

// ---------------------------------------------------------------------------
// Live-Verbindung zur Sitzung (Server-Sent Events, verbindet sich selbst neu)
// ---------------------------------------------------------------------------
function useSessionStream(sessionId) {
  const [state, setState] = useState(null);
  const [stream, setStream] = useState({ jobId: null, thinking: '', content: '' });
  const [connected, setConnected] = useState(false);
  const [lastSignal, setLastSignal] = useState(Date.now());

  useEffect(() => {
    if (!sessionId) return;
    const es = new EventSource(`/api/ai/sessions/${sessionId}/events`);
    const json = (e) => JSON.parse(e.data);
    es.addEventListener('open', () => setConnected(true));
    es.addEventListener('error', () => setConnected(false));
    es.addEventListener('init', (e) => {
      const d = json(e);
      setState(d);
      setStream(d.stream || { jobId: null, thinking: '', content: '' });
      setLastSignal(Date.now());
    });
    es.addEventListener('state', (e) => { setState(json(e)); setLastSignal(Date.now()); });
    es.addEventListener('reset', (e) => { setStream({ jobId: json(e).jobId, thinking: '', content: '' }); setLastSignal(Date.now()); });
    es.addEventListener('progress', () => setLastSignal(Date.now()));
    es.addEventListener('delta', (e) => {
      const d = json(e);
      setStream((s) => (s.jobId && s.jobId !== d.jobId
        ? { jobId: d.jobId, thinking: d.field === 'thinking' ? d.text : '', content: d.field === 'content' ? d.text : '' }
        : { ...s, jobId: d.jobId, [d.field]: (s[d.field] || '') + d.text }));
      setLastSignal(Date.now());
    });
    // Beim Neuladen/Verlassen sofort schließen, sonst blockiert die alte Verbindung die neue
    const close = () => es.close();
    window.addEventListener('pagehide', close);
    return () => { window.removeEventListener('pagehide', close); es.close(); };
  }, [sessionId]);

  return { state, stream, connected, lastSignal };
}

function useNow(interval = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), interval); return () => clearInterval(t); }, [interval]);
  return now;
}

const secs = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} min`;
};

/** Hält ein Element exakt im sichtbaren Bereich über der iOS-Tastatur. */
export function useVisualViewport(ref) {
  useLayoutEffect(() => {
    const vv = window.visualViewport;
    const el = ref.current;
    if (!vv || !el) return;
    const update = () => {
      el.style.setProperty('--vv-h', `${vv.height}px`);
      el.style.setProperty('--vv-top', `${vv.offsetTop}px`);
    };
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    document.documentElement.classList.add('qa-open');
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
      document.documentElement.classList.remove('qa-open');
    };
  }, []);
}

// ---------------------------------------------------------------------------
// Einstieg: #/entries?id=…&ai=1
// ---------------------------------------------------------------------------
export function AiSession({ entryId, params }) {
  const [sessionId, setSessionId] = useState(null);
  const [missing, setMissing] = useState(false);
  const filters = filtersOf(params);
  const close = () => navigate('entries', { ...filters, id: entryId });

  useEffect(() => {
    api.aiOfEntry(entryId).then((s) => (s ? setSessionId(s.session.id) : setMissing(true)));
  }, [entryId]);

  const { state, stream, connected, lastSignal } = useSessionStream(sessionId);

  useEffect(() => { if (state?.session.status === 'done') bus.emit('changed'); }, [state?.session.status]);

  if (missing) {
    return html`<div class="ai-screen"><div class="ai-center">
      <p>Für diesen Eintrag gibt es noch keine KI-Sitzung.</p>
      <button class="btn btn-secondary" onClick=${close}>Zurück</button>
    </div></div>`;
  }
  if (!state) return html`<div class="detail-empty"><span class="spinner"></span></div>`;

  const { session, questions, job } = state;
  const round1 = questions.filter((q) => q.round === 1);
  const round2 = questions.filter((q) => q.round === 2);
  const status = session.status;
  const common = { session, job, stream, connected, lastSignal, close };

  if ((status === 'asking' && (round1.length > 0)) || status === 'answering') {
    return html`<${QA} key="r1" ...${common} questions=${round1} round=${1}
      moreComing=${status === 'asking'} unclear=${session.unclear} />`;
  }
  if (status === 'clarifying') {
    return html`<${QA} key="r2" ...${common} questions=${round2} round=${2} moreComing=${false} unclear=${[]} />`;
  }
  if (status === 'writing') return html`<${Writing} ...${common} />`;
  if (status === 'done') return html`<${Done} ...${common} entryId=${entryId} />`;
  if (status === 'error') return html`<${Failed} ...${common} />`;
  // asking (noch keine Frage) | clarifying_pending
  return html`<${Waiting} ...${common}
    title=${status === 'asking' ? 'Rückfragen werden vorbereitet' : 'Gleich geht es weiter'} />`;
}

// ---------------------------------------------------------------------------
// Fortschritt
// ---------------------------------------------------------------------------
export function JobStatus({ job, connected, lastSignal }) {
  const now = useNow();
  if (!job) return null;
  const started = job.started_at ? Date.parse(job.started_at) : null;
  const quiet = now - lastSignal;
  let phase = job.phase || 'Startet…';
  if (job.status === 'queued') phase = job.queue_position > 0 ? `Wartet, bis die KI frei ist (Platz ${job.queue_position})` : 'Wartet, bis die KI frei ist…';
  return html`<div class="job-status">
    <div class="job-phase"><span class="pulse ${job.status === 'running' ? 'is-on' : ''}"></span>${phase}</div>
    <div class="job-meta">
      ${started && job.status === 'running' && html`<span>läuft seit ${secs(now - started)}</span>`}
      ${job.tokens > 0 && html`<span>${job.tokens.toLocaleString('de-DE')} Token</span>`}
      ${job.attempts > 1 && html`<span>Versuch ${job.attempts}</span>`}
      ${job.model && html`<span>${job.model}</span>`}
    </div>
    ${!connected && html`<div class="job-warn">Verbindung wird wiederhergestellt …</div>`}
    ${connected && job.status === 'running' && quiet > 25000 && html`<div class="job-warn">
      Seit ${secs(quiet)} kein Lebenszeichen vom Modell – es wird automatisch neu gestartet, falls es hängt.</div>`}
  </div>`;
}

function AiHeader({ title, close, right }) {
  return html`<header class="ai-header">
    <button class="icon-btn" aria-label="Schließen" onClick=${close}><${Icon} name="x" /></button>
    <div class="ai-title">${title}</div>
    <div class="ai-header-right">${right}</div>
  </header>`;
}

function Waiting({ title, job, connected, lastSignal, close }) {
  return html`<div class="ai-screen">
    <${AiHeader} title=${title} close=${close} />
    <div class="ai-center">
      <div class="ai-orb"><${Icon} name="sparkles" size=${28} /></div>
      <${JobStatus} job=${job} connected=${connected} lastSignal=${lastSignal} />
      <p class="muted small ai-hint">Läuft auf dem Server weiter – du kannst die App schließen.</p>
    </div>
  </div>`;
}

// ---------------------------------------------------------------------------
// Fragen beantworten – eine Frage pro Bildschirm, Frage bleibt immer sichtbar
// ---------------------------------------------------------------------------
function QA({ session, job, questions, round, moreComing, unclear, connected, lastSignal, close }) {
  const ref = useRef(null);
  useVisualViewport(ref);
  const steps = useMemo(() => [
    ...questions.map((q) => ({ type: 'q', q })),
    ...(round === 1 && unclear.length && !moreComing ? [{ type: 'unclear' }] : []),
  ], [questions, unclear, round, moreComing]);

  const firstOpen = questions.findIndex((q) => !q.answer && !q.skipped);
  const [idx, setIdx] = useState(firstOpen >= 0 ? firstOpen : 0);
  const [answers, setAnswers] = useState(() => Object.fromEntries(questions.map((q) => [q.id, q.answer || ''])));
  const [fixes, setFixes] = useState(() => Object.fromEntries(unclear.map((u) => [u.original, u.corrected || ''])));
  const [busy, setBusy] = useState(false);
  const timers = useRef({});
  const taRef = useRef(null);

  useEffect(() => {
    setAnswers((a) => ({ ...Object.fromEntries(questions.map((q) => [q.id, q.answer || ''])), ...a }));
  }, [questions.length]);

  const saveAnswer = (id, text, skipped = false) => {
    clearTimeout(timers.current[id]);
    return api.aiAnswer(id, { answer: text, skipped });
  };
  const onInput = (id, text) => {
    setAnswers((a) => ({ ...a, [id]: text }));
    clearTimeout(timers.current[id]);
    timers.current[id] = setTimeout(() => saveAnswer(id, text), 700);
  };
  useEffect(() => () => {
    Object.values(timers.current).forEach(clearTimeout);
  }, []);

  const step = steps[idx];
  const waitingForNext = !step && moreComing;
  const isLast = idx >= steps.length - 1 && !moreComing;

  async function flushCurrent(skipped = false) {
    if (step?.type === 'q') await saveAnswer(step.q.id, answers[step.q.id] || '', skipped);
    if (step?.type === 'unclear') {
      await api.aiUnclear(session.id, unclear.map((u) => ({ original: u.original, corrected: fixes[u.original] || null })));
    }
  }

  async function go(delta, { skip = false } = {}) {
    await flushCurrent(skip);
    if (delta > 0 && isLast) return finish();
    setIdx((i) => Math.max(0, i + delta));
    requestAnimationFrame(() => taRef.current?.focus({ preventScroll: true }));
  }

  async function finish(skipRest = false) {
    setBusy(true);
    try {
      await flushCurrent();
      await api.aiNext(session.id, skipRest);
    } finally {
      setBusy(false);
    }
  }

  const total = steps.length + (moreComing ? 1 : 0);
  const title = round === 1 ? 'Rückfragen' : 'Verständnisfragen';

  return html`<div class="qa" ref=${ref}>
    <header class="qa-top">
      <button class="icon-btn" aria-label="Schließen" onClick=${async () => { await flushCurrent(); close(); }}><${Icon} name="x" /></button>
      <div class="qa-progress">
        <span class="qa-progress-label">${title} · ${Math.min(idx + 1, total)} von ${steps.length}${moreComing ? '+' : ''}</span>
        <div class="qa-dots">${Array.from({ length: total }, (_, i) => html`<span class=${i < idx ? 'done' : i === idx ? 'current' : ''}></span>`)}</div>
      </div>
      <button class="btn btn-ghost btn-sm" disabled=${busy} onClick=${() => finish(true)} title="Restliche Fragen überspringen und direkt schreiben">Jetzt schreiben</button>
    </header>

    ${waitingForNext && html`<div class="qa-question qa-waiting">
      <${JobStatus} job=${job} connected=${connected} lastSignal=${lastSignal} />
      <p class="muted small">Die nächste Frage ist gleich da.</p>
    </div>`}

    ${step?.type === 'q' && html`
      <section class="qa-question">
        ${step.q.kind && html`<span class="qa-kind" style=${`--k:${(KIND[step.q.kind] || KIND.verstaendnis).color}`}>${(KIND[step.q.kind] || KIND.verstaendnis).label}</span>`}
        <h2 class="qa-text">${step.q.question}</h2>
        ${step.q.anchor && html`<p class="qa-anchor">„${step.q.anchor}“</p>`}
        ${step.q.refs?.length > 0 && html`<div class="qa-refs">
          ${step.q.refs.map((r) => html`<a class="chip" href=${`#/entries?id=${r.entry_id}`} target="_blank">
            <${Icon} name="history" size=${12} /> ${dayLabel(r.day, { day: 'numeric', month: 'short', year: 'numeric' })}</a>`)}
        </div>`}
      </section>
      <textarea ref=${taRef} class="qa-answer" placeholder="Antwort einsprechen oder tippen …"
        value=${answers[step.q.id] || ''} onInput=${(e) => onInput(step.q.id, e.target.value)}></textarea>`}

    ${step?.type === 'unclear' && html`
      <section class="qa-question">
        <span class="qa-kind" style="--k:#6b7280">Spracherkennung</span>
        <h2 class="qa-text">Stimmen diese Wörter?</h2>
        <p class="qa-anchor">Trag ein, was du gemeint hast. Leer lassen, wenn es so stimmt. Korrekturen merkt sich die App.</p>
      </section>
      <div class="qa-unclear">
        ${unclear.map((u) => html`<${UnclearRow} u=${u} raw=${session.raw_text} value=${fixes[u.original] || ''}
          onChange=${(v) => setFixes((f) => ({ ...f, [u.original]: v }))} />`)}
      </div>`}

    <footer class="qa-bar">
      <button class="btn btn-ghost" disabled=${idx === 0 || busy} onClick=${() => go(-1)}><${Icon} name="left" size=${16} /> Zurück</button>
      <div class="spacer"></div>
      ${step?.type === 'q' && html`<button class="btn btn-ghost" disabled=${busy} onClick=${() => go(1, { skip: true })}>Überspringen</button>`}
      <button class="btn btn-primary" disabled=${busy || waitingForNext} onClick=${() => go(1)}>
        ${isLast ? html`Fertig <${Icon} name="check" size=${16} />` : html`Weiter <${Icon} name="right" size=${16} />`}
      </button>
    </footer>
  </div>`;
}

/** Fundstellen eines Wortes im Rohtext mit etwas Umgebung (für „Stimmen diese Wörter?“). */
function contexts(raw, word, max = 3) {
  const text = (raw || '').replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\s+/g, ' ');
  const lower = text.toLowerCase();
  const needle = word.toLowerCase();
  const out = [];
  let i = lower.indexOf(needle);
  while (i >= 0 && out.length < max) {
    let start = Math.max(0, i - 90);
    let end = Math.min(text.length, i + needle.length + 90);
    if (start > 0) start = text.indexOf(' ', start) + 1;
    if (end < text.length) end = Math.max(i + needle.length, text.lastIndexOf(' ', end));
    out.push({
      before: (start > 0 ? '… ' : '') + text.slice(start, i),
      match: text.slice(i, i + needle.length),
      after: text.slice(i + needle.length, end) + (end < text.length ? ' …' : ''),
    });
    i = lower.indexOf(needle, i + needle.length);
  }
  return out;
}

function UnclearRow({ u, raw, value, onChange }) {
  const [open, setOpen] = useState(false);
  const found = useMemo(() => contexts(raw, u.original), [raw, u.original]);
  const guesses = useMemo(() => [...new Set((u.guess || '').split(/\s*\/\s*|\s+oder\s+|\s*,\s*/)
    .map((g) => g.replace(/\(.*?\)/g, '').replace(/["'„“‚‘?]/g, '').trim())
    .filter((g) => g && g.length <= 40 && g !== u.original))].slice(0, 3), [u.guess, u.original]);
  return html`<div class="unclear-item ${open ? 'is-open' : ''}">
    <div class="unclear-row">
      <button type="button" class="unclear-original" onClick=${() => setOpen(!open)} aria-expanded=${open}
        title="Textstelle anzeigen">
        ${u.original}<${Icon} name="down" size=${13} class="chev" />
      </button>
      ${guesses.map((g) => html`<button type="button" class="chip ${value === g ? 'is-active' : ''}" onClick=${() => onChange(value === g ? '' : g)}>${g}</button>`)}
      <input class="input" value=${value} placeholder="Richtiges Wort – leer = stimmt so" onInput=${(e) => onChange(e.target.value)} />
    </div>
    ${open && html`<div class="unclear-context">
      ${found.length === 0 && html`<p class="muted small">Textstelle nicht gefunden.</p>`}
      ${found.map((c) => html`<p>${c.before}<mark>${value || c.match}</mark>${c.after}</p>`)}
    </div>`}
  </div>`;
}

// ---------------------------------------------------------------------------
// Schreiben (live) / Fertig / Fehler
// ---------------------------------------------------------------------------
function Thinking({ text, live }) {
  const ref = useRef(null);
  const [open, setOpen] = useState(false);
  useEffect(() => { if (open && live && ref.current) ref.current.scrollTop = ref.current.scrollHeight; }, [text, open]);
  if (!text) return null;
  return html`<div class="thinking ${open ? 'is-open' : ''}">
    <button class="thinking-toggle" onClick=${() => setOpen(!open)}>
      <${Icon} name="sparkles" size=${15} /> ${live ? 'Denken mitlesen' : 'Gedankengang des Modells'}
      <span class="muted small">${text.length.toLocaleString('de-DE')} Zeichen</span>
      <${Icon} name="down" size=${15} class="chev" />
    </button>
    ${open && html`<pre class="thinking-text" ref=${ref}>${text}</pre>`}
  </div>`;
}

function Writing({ job, stream, connected, lastSignal, close }) {
  const body = useMemo(() => renderMarkdown(stream.content || ''), [stream.content]);
  return html`<div class="ai-screen">
    <${AiHeader} title="Eintrag wird geschrieben" close=${close} />
    <div class="ai-body">
      <${JobStatus} job=${job} connected=${connected} lastSignal=${lastSignal} />
      <p class="muted small ai-hint">Läuft auf dem Server weiter – du kannst die App schließen und später lesen.</p>
      <${Thinking} text=${stream.thinking} live />
      ${stream.content && html`<div class="prose ai-preview" dangerouslySetInnerHTML=${{ __html: body }}></div>`}
    </div>
  </div>`;
}

function Done({ session, stream, entryId, close }) {
  const [entry, setEntry] = useState(null);
  useEffect(() => { api.entry(entryId).then(setEntry); }, [entryId]);
  const body = useMemo(() => (entry ? renderMarkdown(entry.text, entry.attachments) : ''), [entry]);
  return html`<div class="ai-screen">
    <${AiHeader} title="Fertig" close=${close} right=${html`<button class="btn btn-primary btn-sm" onClick=${close}>Zum Eintrag</button>`} />
    <div class="ai-body">
      <div class="done-actions">
        <button class="btn btn-secondary btn-sm" onClick=${() => api.aiRegenerate(session.id)}><${Icon} name="refresh" size=${15} /> Neu formulieren</button>
        <button class="btn btn-secondary btn-sm" onClick=${() => navigate('entries', { id: entryId, edit: 1 })}><${Icon} name="pencil" size=${15} /> Bearbeiten</button>
      </div>
      <${Thinking} text=${stream.thinking} />
      ${entry && html`<div class="prose" dangerouslySetInnerHTML=${{ __html: body }}></div>`}
    </div>
  </div>`;
}

function Failed({ session, close }) {
  const [busy, setBusy] = useState(false);
  return html`<div class="ai-screen">
    <${AiHeader} title="Fehler" close=${close} />
    <div class="ai-center">
      <div class="ai-orb is-error"><${Icon} name="x" size=${26} /></div>
      <p><strong>Da ist etwas schiefgegangen.</strong></p>
      <p class="muted small">${session.error}</p>
      <p class="muted small">Dein Text und deine Antworten sind gespeichert.</p>
      <button class="btn btn-primary" disabled=${busy} onClick=${async () => { setBusy(true); await api.aiRetry(session.id); }}>
        <${Icon} name="refresh" size=${16} /> Erneut versuchen</button>
    </div>
  </div>`;
}

// ---------------------------------------------------------------------------
// Banner im Eintrag + Entstehung
// ---------------------------------------------------------------------------
export function AiBanner({ entry, params }) {
  const s = entry.ai_session;
  if (!s || s.status === 'done') return null;
  const text = {
    asking: 'Rückfragen werden vorbereitet …',
    answering: 'Rückfragen warten auf dich',
    clarifying_pending: 'Gleich geht es weiter …',
    clarifying: 'Ein paar Verständnisfragen warten auf dich',
    writing: 'Dein Eintrag wird gerade geschrieben …',
    error: 'Bei der KI ist etwas schiefgegangen',
  }[s.status];
  const action = ['answering', 'clarifying'].includes(s.status) ? 'Beantworten' : s.status === 'error' ? 'Ansehen' : 'Live ansehen';
  return html`<button class="ai-banner tone-${s.status}" onClick=${() => navigate('entries', { ...filtersOf(params), id: entry.id, ai: 1 })}>
    <${Icon} name="sparkles" size=${18} />
    <span>${text}</span>
    <strong>${action}</strong>
  </button>`;
}

/** Stilvorbild für die KI: automatisch / immer / nie */
export function StyleToggle({ entryId }) {
  const [state, setState] = useState(null);
  useEffect(() => { api.getStyle(entryId).then(setState).catch(() => {}); }, [entryId]);
  if (!state) return null;
  const value = state.style === 1 ? '1' : state.style === 0 ? '0' : '';
  const change = async (v) => setState(await api.setStyle(entryId, v === '' ? null : Number(v)));
  return html`<label class="style-toggle" title="Gute eigene Einträge dienen der KI als Vorbild für Ton und Stil">
    <${Icon} name="feather" size=${14} />
    <span>Stilvorbild</span>
    <select value=${value} onChange=${(e) => change(e.target.value)}>
      <option value="">automatisch ${state.style == null ? (state.auto ? '(ja)' : '(nein)') : ''}</option>
      <option value="1">immer</option>
      <option value="0">nie</option>
    </select>
  </label>`;
}

const SOURCE = { raw: 'Rohtext', ai: 'KI-Fassung', manual: 'Von Hand bearbeitet', restore: 'Wiederhergestellt', dayone: 'Day One (final)' };

export function History({ entryId, onRestored }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState(null);
  const [tab, setTab] = useState('raw');
  const [trace, setTrace] = useState(null);
  const [preview, setPreview] = useState(null);

  useEffect(() => { if (open) api.history(entryId).then(setData); }, [open, entryId]);

  const sessions = data?.sessions || [];
  const hasStuff = data && (data.raw_text || sessions.length || data.versions.length > 1);

  async function restore(v) {
    if (!confirm('Diese Fassung wiederherstellen? Die aktuelle bleibt im Verlauf erhalten.')) return;
    await api.restoreVersion(entryId, v.id);
    onRestored?.();
    api.history(entryId).then(setData);
  }

  return html`<section class="history">
    <button class="history-toggle" onClick=${() => setOpen(!open)}>
      <${Icon} name="layers" size=${16} /> Entstehung & Versionen <${Icon} name="down" size=${15} class="chev ${open ? 'is-open' : ''}" />
    </button>
    ${open && !data && html`<div class="history-body"><span class="spinner"></span></div>`}
    ${open && data && !hasStuff && html`<p class="muted small history-body">Noch keine Entstehungsgeschichte – dieser Eintrag wurde ohne KI geschrieben.</p>`}
    ${open && data && hasStuff && html`<div class="history-body">
      <div class="tabs">
        ${data.raw_text && html`<button class=${tab === 'raw' ? 'is-active' : ''} onClick=${() => setTab('raw')}>Eingesprochen</button>`}
        ${sessions.length > 0 && html`<button class=${tab === 'qa' ? 'is-active' : ''} onClick=${() => setTab('qa')}>Rückfragen</button>`}
        <button class=${tab === 'versions' ? 'is-active' : ''} onClick=${() => setTab('versions')}>Versionen (${data.versions.length})</button>
      </div>

      ${tab === 'raw' && data.raw_text && html`<pre class="raw-text">${data.raw_text}</pre>`}

      ${tab === 'qa' && sessions.map((s) => html`<div class="history-session">
        <div class="muted small">${fmt(s.created_at, { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })}
          ${s.source === 'openwebui' ? ' · aus Open WebUI importiert' : ''}${s.mode === 'direct' ? ' · direkt ausformuliert' : ''}${s.auto_finished ? ' · automatisch abgeschlossen' : ''}</div>
        ${s.questions.length === 0 && html`<p class="muted small">Keine Rückfragen.</p>`}
        ${s.questions.map((q) => html`<div class="qa-item">
          ${q.kind === 'gesamtantwort' || q.kind === 'nachtrag'
            ? html`<div class="qa-item-q">${KIND[q.kind].label}</div>`
            : html`<div class="qa-item-q">${q.round === 2 ? 'Verständnisfrage' : (KIND[q.kind]?.label || 'Frage')}: <strong>${q.question}</strong></div>`}
          <div class="qa-item-a">${q.skipped ? html`<em class="muted">übersprungen</em>` : q.answer || html`<em class="muted">nicht beantwortet</em>`}</div>
        </div>`)}
        ${s.unclear.some((u) => u.corrected) && html`<div class="qa-item"><div class="qa-item-q">Korrigierte Wörter</div>
          <div class="qa-item-a">${s.unclear.filter((u) => u.corrected).map((u) => `${u.original} → ${u.corrected}`).join(', ')}</div></div>`}
        ${s.jobs.filter((j) => j.stats?.style_examples?.length).slice(-1).map((j) => html`<div class="qa-item">
          <div class="qa-item-q">Stilvorbilder beim Schreiben</div>
          <div class="job-list">${j.stats.style_examples.map((r) => html`<a class="chip" href=${`#/entries?id=${r.entry_id}`}>
            ${dayLabel(r.day, { day: 'numeric', month: 'short', year: 'numeric' })}</a>`)}</div>
        </div>`)}
        <div class="job-list">${s.jobs.map((j) => html`<button class="chip" disabled=${!j.has_thinking && !j.stats}
          onClick=${() => api.aiTrace(j.id).then(setTrace)}>
          ${{ questions: 'Rückfragen', clarify: 'Verständnis', write: 'Text' }[j.type] || j.type} · ${j.model || '–'}
          ${j.stats?.total_s ? ` · ${Math.round(j.stats.total_s)} s` : ''}${j.status === 'error' ? ' · Fehler' : ''}</button>`)}</div>
      </div>`)}

      ${tab === 'versions' && html`<div class="versions">
        ${data.versions.map((v, i) => html`<div class="version">
          <div class="version-head">
            <strong>${SOURCE[v.source] || v.source}</strong>
            <span class="muted small">${fmt(v.updated_at, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}${v.model ? ` · ${v.model}` : ''}</span>
            <div class="spacer"></div>
            <button class="btn btn-ghost btn-sm" onClick=${() => setPreview(preview === v.id ? null : v.id)}>${preview === v.id ? 'Zuklappen' : 'Ansehen'}</button>
            ${i > 0 && html`<button class="btn btn-secondary btn-sm" onClick=${() => restore(v)}>Wiederherstellen</button>`}
          </div>
          ${preview === v.id && html`<pre class="raw-text">${v.text}</pre>`}
        </div>`)}
      </div>`}

      ${trace && html`<div class="trace">
        <div class="version-head"><strong>Gedankengang · ${trace.model}</strong><div class="spacer"></div>
          <button class="icon-btn" aria-label="Schließen" onClick=${() => setTrace(null)}><${Icon} name="x" size=${16} /></button></div>
        ${trace.error && html`<p class="job-warn">${trace.error}</p>`}
        ${trace.thinking && html`<pre class="thinking-text">${trace.thinking}</pre>`}
        ${trace.output && html`<details><summary class="muted small">Rohe Modellausgabe</summary><pre class="raw-text">${trace.output}</pre></details>`}
      </div>`}
    </div>`}
  </section>`;
}

// ---------------------------------------------------------------------------
// Einstellungen
// ---------------------------------------------------------------------------
export function SettingsView({ onMenu }) {
  const [settings, setSettings] = useState(null);
  const [models, setModels] = useState([]);
  const [modelError, setModelError] = useState('');
  const [saved, setSaved] = useState(false);

  const loadModels = () => api.aiModels().then((m) => { setModels(m); setModelError(''); }).catch((e) => setModelError(e.message));
  useEffect(() => { api.aiSettings().then(setSettings); loadModels(); }, []);
  if (!settings) return html`<div class="detail-empty"><span class="spinner"></span></div>`;

  const set = (k, v) => { setSettings({ ...settings, [k]: v }); setSaved(false); };
  async function save(e) {
    e.preventDefault();
    setSettings(await api.saveAiSettings(settings));
    setSaved(true);
    loadModels();
  }
  const modelSelect = (key, filter = () => true) => {
    const list = models.filter(filter);
    const names = list.map((m) => m.name);
    return html`<select class="input" value=${settings[key]} onChange=${(e) => set(key, e.target.value)}>
      ${!names.includes(settings[key]) && html`<option value=${settings[key]}>${settings[key]}</option>`}
      ${list.map((m) => html`<option value=${m.name}>${m.name}${m.params ? ` · ${m.params}` : ''}</option>`)}
    </select>`;
  };
  const isEmbed = (m) => /embed/i.test(m.name);

  return html`<section class="page">
    <header class="pane-header page-header">
      <button class="icon-btn mobile-only" aria-label="Menü" onClick=${onMenu}><${Icon} name="menu" /></button>
      <div class="list-heading"><h2>Einstellungen</h2></div>
    </header>
    <form class="settings" onSubmit=${save}>
      <h3>KI (Ollama)</h3>
      <label class="field"><span>Server</span>
        <input class="input" value=${settings.ollama_url} onInput=${(e) => set('ollama_url', e.target.value)} />
        ${modelError ? html`<small class="field-error">${modelError}</small>` : html`<small class="muted">${models.length} Modelle gefunden</small>`}
      </label>
      <label class="field"><span>Rückfragen & Verständnisfragen</span>${modelSelect('model_questions', (m) => !isEmbed(m))}
        <small class="muted">Ohne Denkphase, Fragen erscheinen einzeln.</small></label>
      <label class="field"><span>Fertiger Text</span>${modelSelect('model_write', (m) => !isEmbed(m))}
        <small class="muted">Mit Denkphase – darf länger dauern.</small></label>
      <label class="field"><span>Gedächtnis (Bezüge zu früheren Einträgen)</span>${modelSelect('model_embed', isEmbed)}
        <small class="muted">Nach einem Wechsel wird das Gedächtnis neu aufgebaut.</small></label>
      <label class="field"><span>Chat</span>${modelSelect('model_chat', (m) => !isEmbed(m))}</label>
      <label class="field"><span>Kurzfassungen für Woche/Monat/Jahr</span>${modelSelect('model_summary', (m) => !isEmbed(m))}
        <small class="muted">Viele kurze Texte im Hintergrund – ein schnelles Modell reicht.</small></label>

      <h3>Rückblicke</h3>
      <label class="field field-check"><input type="checkbox" checked=${settings.recap_routine !== '0'}
        onChange=${(e) => set('recap_routine', e.target.checked ? '1' : '0')} />
        <span>Routine: Rückfragen für die Vorwoche (montags), den Vormonat (am 1.) und das Vorjahr (Januar) vorbereiten</span></label>
      <div class="field"><span>Mindestanzahl Einträge</span>
        <div class="inline-field">
          <label>Woche <input class="input" type="number" min="1" value=${settings.recap_min_week} onInput=${(e) => set('recap_min_week', e.target.value)} /></label>
          <label>Monat <input class="input" type="number" min="1" value=${settings.recap_min_month} onInput=${(e) => set('recap_min_month', e.target.value)} /></label>
          <label>Jahr <input class="input" type="number" min="1" value=${settings.recap_min_year} onInput=${(e) => set('recap_min_year', e.target.value)} /></label>
        </div>
        <div class="inline-field">
          <label>Einträge zählen ab <input class="input" type="number" min="0" value=${settings.recap_min_words} onInput=${(e) => set('recap_min_words', e.target.value)} /> Wörtern</label>
        </div>
        <small class="muted">Kürzere Einträge fließen nicht in Kurzfassungen und Rückblicke ein.</small>
      </div>

      <h3>Benachrichtigungen</h3>
      <${PushSettings} settings=${settings} set=${set} />

      <h3>Abschließen</h3>
      <label class="field"><span>Offene Rückfragen automatisch abschließen nach</span>
        <div class="inline-field"><input class="input" type="number" min="0" max="60" value=${settings.auto_finish_days}
          onInput=${(e) => set('auto_finish_days', e.target.value)} /> <span>Tagen</span></div>
        <small class="muted">0 = nie. Danach wird der Eintrag mit den vorhandenen Antworten geschrieben.</small></label>
      <div class="settings-actions">
        <button class="btn btn-primary">Speichern</button>
        ${saved && html`<span class="muted small"><${Icon} name="check" size=${14} /> Gespeichert</span>`}
      </div>
    </form>
  </section>`;
}
