import { useEffect, useRef, useState } from 'preact/hooks';
import { html, api, navigate, fmt } from './lib.js';
import { Icon } from './ui.js';

const TYPE = {
  write: 'Text schreiben', questions: 'Rückfragen', clarify: 'Verständnisfragen', chat: 'Chat',
  summary: 'Kurzfassung', embed: 'Gedächtnis',
};
const nf = (n) => (n ?? 0).toLocaleString('de-DE');
function dur(s) {
  if (s == null) return '–';
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h} Std. ${m} Min.` : m ? `${m}:${String(sec).padStart(2, '0')} Min.` : `${sec} s`;
}

/** Live-Übersicht aller KI-Aufträge (aktualisiert sich alle 2 Sekunden). */
export function JobsView({ onMenu }) {
  const [data, setData] = useState(null);
  const [now, setNow] = useState(Date.now());
  const rate = useRef({ id: null, tokens: 0, t: 0, value: null });

  useEffect(() => {
    let alive = true, t;
    const poll = async () => {
      try {
        const d = await api.jobsOverview();
        if (!alive) return;
        const run = d.jobs.find((j) => j.status === 'running');
        const r = rate.current;
        if (run && r.id === run.id && run.tokens > r.tokens) {
          const v = (run.tokens - r.tokens) / ((Date.now() - r.t) / 1000);
          r.value = r.value == null ? v : r.value * 0.6 + v * 0.4;
        } else if (!run || r.id !== run?.id) r.value = null;
        if (run) Object.assign(r, { id: run.id, tokens: run.tokens, t: Date.now() });
        setData(d);
      } catch { /* nächster Versuch */ }
      t = setTimeout(poll, document.hidden ? 8000 : 2000);
    };
    poll();
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => { alive = false; clearTimeout(t); clearInterval(tick); };
  }, []);

  if (!data) return html`<div class="detail-empty"><span class="spinner"></span></div>`;
  const visible = data.jobs.filter((j) => j.type !== 'embed' || j.status !== 'done');
  const running = visible.filter((j) => j.status === 'running');
  const queued = visible.filter((j) => j.status === 'queued').sort((a, b) => a.queue_position - b.queue_position);
  const done = visible.filter((j) => j.status === 'done').sort((a, b) => (b.finished_at || '').localeCompare(a.finished_at || ''));
  const failed = visible.filter((j) => j.status === 'error');

  // Fortschritt & Restzeit bezogen auf Schreibaufträge (die großen Brocken)
  // Nur der aktuelle Lauf: ab dem ältesten noch offenen Schreibauftrag
  const openWrites = visible.filter((j) => j.type === 'write' && (j.status === 'queued' || j.status === 'running'));
  const batchStart = openWrites.reduce((m, j) => (j.created_at < m ? j.created_at : m), openWrites[0]?.created_at || '');
  const writes = visible.filter((j) => j.type === 'write' && (!batchStart || j.created_at >= batchStart));
  const wDone = writes.filter((j) => j.status === 'done');
  const wOpen = writes.filter((j) => j.status === 'queued' || j.status === 'running');
  const avg = wDone.length ? wDone.reduce((s, j) => s + (j.duration_s || 0), 0) / wDone.length : 330;
  const runElapsed = running[0]?.started_at ? (now - Date.parse(running[0].started_at)) / 1000 : 0;
  const remaining = wOpen.length ? Math.max(0, wOpen.length * avg - Math.min(runElapsed, avg * 0.95)) : 0;
  const pct = writes.length ? Math.round((wDone.length / (wDone.length + wOpen.length || 1)) * 100) : 100;

  return html`<section class="page jobs-page">
    <header class="pane-header page-header">
      <button class="icon-btn mobile-only" aria-label="Menü" onClick=${onMenu}><${Icon} name="menu" /></button>
      <div class="list-heading">
        <h2>KI-Aufträge</h2>
        <span class="muted small">live · aktualisiert ${fmt(data.now, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
      </div>
      <div class="spacer"></div>
      ${data.paused
        ? html`<button class="btn btn-primary btn-sm" onClick=${async () => { await api.resumeQueue(); }}><${Icon} name="right" size=${15} /> Fortsetzen</button>`
        : html`<button class="btn btn-secondary btn-sm" disabled=${!running.length && !queued.length}
            onClick=${async () => { if (confirm('Alle KI-Aufträge anhalten? Der laufende Auftrag wird abgebrochen und später neu gestartet.')) await api.pauseQueue(); }}>
            Alle anhalten</button>`}
    </header>
    <div class="jobs">
      ${data.paused && html`<div class="card paused-banner">
        <strong>Angehalten.</strong> ${queued.length ? `${nf(queued.length)} Aufträge warten` : 'Keine Aufträge in der Warteschlange'} – mit „Fortsetzen“ geht es weiter. Der Zustand bleibt auch nach einem Neustart erhalten.
      </div>`}
      ${writes.length > 0 && html`<div class="card jobs-progress">
        <div class="jobs-progress-head">
          <strong>${nf(wDone.length)} von ${nf(wDone.length + wOpen.length)} Texten fertig</strong>
          <span class="muted small">${wOpen.length ? `noch ca. ${dur(remaining)} · Ø ${dur(avg)} pro Text` : 'alles erledigt'}</span>
        </div>
        <div class="progress"><span style=${`width:${pct}%`}></span></div>
        <div class="jobs-counts muted small">
          <span>${nf(running.length)} läuft</span><span>${nf(queued.length)} wartend</span>
          <span>${nf(done.filter((j) => j.type !== 'embed').length)} fertig (12 Std.)</span>${failed.length > 0 && html`<span class="is-error">${nf(failed.length)} Fehler</span>`}
        </div>
      </div>`}

      ${running.map((j) => html`<div class="card job-running">
        <div class="job-row-head"><span class="pulse is-on"></span><strong>${j.label}</strong><span class="chip chip-sm-static">${TYPE[j.type] || j.type}</span></div>
        <div class="job-phase-line">${j.phase || 'Startet…'}</div>
        <div class="job-meta">
          <span>läuft seit ${dur(j.started_at ? (now - Date.parse(j.started_at)) / 1000 : 0)}</span>
          <span>${nf(j.tokens)} Token</span>
          ${rate.current.value != null && html`<span>${rate.current.value.toFixed(1)} Token/s</span>`}
          ${j.attempts > 1 && html`<span>Versuch ${j.attempts}</span>`}
          ${j.model && html`<span>${j.model}</span>`}
        </div>
        ${j.last_activity && now - j.last_activity > 30000 && html`<div class="job-warn">Seit ${dur((now - j.last_activity) / 1000)} kein Lebenszeichen – wird bei Bedarf automatisch neu gestartet.</div>`}
        ${j.entry_id && j.type !== 'embed' && html`<button class="btn btn-secondary btn-sm" onClick=${() => navigate('entries', { id: j.entry_id, ai: 1 })}>Live mitlesen</button>`}
      </div>`)}
      ${!running.length && !data.paused && html`<div class="card muted">Gerade läuft nichts.</div>`}

      ${queued.length > 0 && html`<${Section} title=${`Warteschlange (${queued.length})`}>
        <ol class="job-list-rows">${queued.map((j, i) => html`<li>
          <span class="job-pos">${i + 1}</span><span class="job-label">${j.label}</span>
          <span class="muted small">${TYPE[j.type] || j.type}</span>
        </li>`)}</ol>
      <//>`}

      ${failed.length > 0 && html`<${Section} title="Fehlgeschlagen">
        <ul class="job-list-rows">${failed.map((j) => html`<li>
          <span class="job-label">${j.label}</span><span class="small is-error">${j.error}</span>
          ${j.entry_id && html`<a class="chip" href=${`#/entries?id=${j.entry_id}&ai=1`}>Erneut versuchen</a>`}
        </li>`)}</ul>
      <//>`}

      ${done.length > 0 && html`<${Section} title=${`Fertig (${done.length})`}>
        <ul class="job-list-rows">${done.slice(0, 60).map((j) => html`<li>
          <${Icon} name="check" size=${14} class="ok" />
          ${j.entry_id && j.type === 'write' ? html`<a class="job-label" href=${`#/entries?id=${j.entry_id}`}>${j.label}</a>` : html`<span class="job-label">${j.label}</span>`}
          <span class="muted small">${TYPE[j.type] || j.type} · ${dur(j.duration_s)}${j.type === 'write' && j.words ? ` · ${nf(j.words)} Wörter` : ''} · ${fmt(j.finished_at, { hour: '2-digit', minute: '2-digit' })}</span>
        </li>`)}</ul>
      <//>`}
    </div>
  </section>`;
}

function Section({ title, children }) {
  return html`<section class="card"><header class="card-head"><h3>${title}</h3></header>${children}</section>`;
}
