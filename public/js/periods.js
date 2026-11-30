import { useEffect, useRef, useState } from 'preact/hooks';
import { html, api, navigate, parseHash, todayKey, dayLabel, AI_STATUS } from './lib.js';
import { Icon } from './ui.js';

const nf = (n) => (n ?? 0).toLocaleString('de-DE');
const TYPE_LABEL = { week: 'Woche', month: 'Monat', year: 'Jahr' };
const RECAP_LABEL = { week: 'Wochenrückblick', month: 'Monatsrückblick', year: 'Jahresrückblick' };

function mondayOf(day) {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
/** Vorheriger / nächster Zeitraum – ohne auf Serverdaten zu warten. */
function shiftKey(type, key, dir) {
  if (type === 'week') {
    const d = new Date(`${mondayOf(key)}T12:00:00`);
    d.setDate(d.getDate() + 7 * dir);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  if (type === 'month') {
    const [y, m] = key.slice(0, 7).split('-').map(Number);
    const d = new Date(y, m - 1 + dir, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }
  return String(Number(key.slice(0, 4)) + dir);
}

/** Beim Wechsel der Einheit im gleichen Zeitraum bleiben; zeigt er auf heute, dann aktueller Zeitraum. */
function switchKey(from, key, to) {
  const today = todayKey();
  const start = from === 'week' ? key : from === 'month' ? `${key}-01` : `${key}-01-01`;
  const containsToday = from === 'week' ? mondayOf(today) === key : from === 'month' ? today.startsWith(key) : today.startsWith(key);
  return normalizeKey(to, containsToday ? today : start);
}

/** Schlüssel passend zum Typ machen (z. B. von Monat auf Woche wechseln). */
function normalizeKey(type, key) {
  if (!key) return defaultKey(type);
  if (type === 'week') return mondayOf(key.length === 4 ? `${key}-01-04` : key.length === 7 ? `${key}-01` : key);
  if (type === 'month') return key.length === 4 ? `${key}-01` : key.slice(0, 7);
  return key.slice(0, 4);
}

const defaultKey = (type) => (type === 'week' ? mondayOf(todayKey()) : type === 'month' ? todayKey().slice(0, 7) : todayKey().slice(0, 4));

// ---------------------------------------------------------------------------
export function ReviewView({ route, onMenu }) {
  const type = ['week', 'month', 'year'].includes(route.params.type) ? route.params.type : 'month';
  const key = normalizeKey(type, route.params.key);
  // Daten gehören immer zu genau einem Zeitraum – sonst rechnen die Pfeile mit dem alten
  const [loaded, setLoaded] = useState({ id: null, data: null });
  const [error, setError] = useState('');
  const reqId = useRef(0);
  const id = `${type}:${key}`;
  const data = loaded.id === id ? loaded.data : null;
  const go = (t, k) => navigate('review', { type: t, key: k });
  // Beim Blättern vom aktuellen Stand der Adresse ausgehen (auch bei schnellen Mehrfachklicks)
  const step = (dir) => {
    const cur = parseHash().params;
    const t = ['week', 'month', 'year'].includes(cur.type) ? cur.type : type;
    go(t, shiftKey(t, normalizeKey(t, cur.key), dir));
  };

  const load = () => {
    const my = ++reqId.current;
    const req = type === 'week' ? api.periodWeek(key) : type === 'month' ? api.periodMonth(key) : api.periodYear(key);
    return req.then((d) => {
      if (my !== reqId.current) return; // veraltete Antwort (schnelles Klicken)
      setLoaded({ id, data: d });
      setError('');
    }).catch((e) => { if (my === reqId.current) setError(e.message); });
  };
  useEffect(() => { setError(''); load(); }, [id]);

  // Solange Kurzfassungen oder Rückblicke entstehen, regelmäßig nachladen
  useEffect(() => {
    if (!data) return;
    const items = data.weeks || data.months || [];
    const busy = items.some((x) => x.count && !x.summary) || (data.count && type !== 'year' && !data.summary)
      || [data.recap, ...items.map((x) => x.recap)].some((r) => r && AI_STATUS[r.status]?.tone === 'busy');
    if (!busy) return;
    const t = setTimeout(load, 12000);
    return () => clearTimeout(t);
  }, [data]);

  return html`<section class="page review-page">
    <header class="pane-header page-header">
      <button class="icon-btn mobile-only" aria-label="Menü" onClick=${onMenu}><${Icon} name="menu" /></button>
      <div class="list-heading">
        <h2>${data ? data.period.label : 'Rückblicke'}</h2>
        <span class="muted small">${data ? `${nf(data.count)} ${data.count === 1 ? 'Eintrag' : 'Einträge'} · ${nf(data.words)} Wörter` : 'lädt …'}</span>
      </div>
      <div class="spacer"></div>
      <div class="segmented">
        ${['week', 'month', 'year'].map((t) => html`<button class=${t === type ? 'is-active' : ''} onClick=${() => go(t, switchKey(type, key, t))}>${TYPE_LABEL[t]}</button>`)}
      </div>
      <div class="segmented">
        <button aria-label="Zurück" onClick=${() => step(-1)}><${Icon} name="left" size=${16} /></button>
        <button onClick=${() => go(type, defaultKey(type))}>Heute</button>
        <button aria-label="Weiter" onClick=${() => step(1)}><${Icon} name="right" size=${16} /></button>
      </div>
    </header>

    ${error && html`<div class="detail-empty">${error}</div>`}
    ${!data && !error && html`<div class="detail-empty"><span class="spinner"></span></div>`}
    ${data && html`<div class="review">
      <${RecapPanel} type=${type} data=${data} onChanged=${load} />
      ${type === 'week' && html`<${WeekBody} data=${data} />`}
      ${type === 'month' && html`<${MonthBody} data=${data} />`}
      ${type === 'year' && html`<${YearBody} data=${data} onChanged=${load} />`}
    </div>`}
  </section>`;
}

// ---------------------------------------------------------------------------
function RecapPanel({ type, data, onChanged }) {
  const [busy, setBusy] = useState(false);
  const r = data.recap;
  const p = data.period;
  const today = todayKey();
  const finished = p.end < today;

  async function create(mode) {
    setBusy(true);
    try {
      const res = await api.createRecap(type, p.start, mode);
      navigate('entries', { id: res.entry_id, ai: 1 });
    } catch (err) {
      alert(err.message);
      setBusy(false);
    }
  }

  if (r) {
    const st = AI_STATUS[r.status];
    return html`<div class="recap-card">
      <div class="recap-card-head">
        <span class="recap-kind"><${Icon} name="layers" size=${14} /> ${RECAP_LABEL[type]}</span>
        ${r.auto && html`<span class="ai-badge tone-busy">automatisch</span>`}
        ${st && html`<span class="ai-badge tone-${st.tone}">${st.short}</span>`}
      </div>
      <h3>${r.title}</h3>
      ${r.excerpt && html`<p class="recap-excerpt">${r.excerpt}</p>`}
      <div class="recap-actions">
        ${st && ['todo', 'busy', 'error'].includes(st.tone)
          ? html`<button class="btn btn-primary btn-sm" onClick=${() => navigate('entries', { id: r.id, ai: 1 })}>
              <${Icon} name="sparkles" size=${15} /> ${st.tone === 'todo' ? 'Rückfragen beantworten' : 'Ansehen'}</button>`
          : html`<button class="btn btn-primary btn-sm" onClick=${() => navigate('entries', { id: r.id })}>Lesen</button>`}
        ${r.auto && r.status === 'done' && html`<button class="btn btn-secondary btn-sm" disabled=${busy} onClick=${() => create('questions')}>
          <${Icon} name="sparkles" size=${15} /> Mit Rückfragen vertiefen</button>`}
      </div>
    </div>`;
  }
  if (data.relevant < data.min) {
    return html`<div class="recap-card recap-card-empty">
      <span class="recap-kind"><${Icon} name="layers" size=${14} /> ${RECAP_LABEL[type]}</span>
      <p class="muted">${nf(data.relevant)} von ${nf(data.min)} Einträgen mit genug Inhalt – zu wenig für einen sinnvollen Rückblick.
        ${data.count > data.relevant ? ` (Einträge unter 100 Wörtern zählen nicht.)` : ''}</p>
    </div>`;
  }
  return html`<div class="recap-card recap-card-empty">
    <span class="recap-kind"><${Icon} name="layers" size=${14} /> ${RECAP_LABEL[type]}</span>
    <p>${finished ? `Für ${type === 'week' ? 'diese Woche' : type === 'month' ? 'diesen Monat' : 'dieses Jahr'} gibt es noch keinen Rückblick.`
      : `${type === 'week' ? 'Die Woche' : type === 'month' ? 'Der Monat' : 'Das Jahr'} läuft noch – ein Rückblick ist trotzdem schon möglich.`}</p>
    <div class="recap-actions">
      <button class="btn btn-primary btn-sm" disabled=${busy} onClick=${() => create('questions')}><${Icon} name="sparkles" size=${15} /> Rückblick mit Rückfragen</button>
      <button class="btn btn-secondary btn-sm" disabled=${busy} onClick=${() => create('direct')}>Ohne Rückfragen erstellen</button>
    </div>
  </div>`;
}

function Summary({ summary, count }) {
  if (!count) return null;
  return html`<p class="period-summary">${summary ? summary.text : html`<span class="muted"><span class="spinner spinner-sm"></span> Kurzfassung wird erstellt …</span>`}</p>`;
}

function MiniEntry({ e }) {
  return html`<a class="mini-entry" href=${`#/entries?id=${e.id}`}>
    ${e.cover && html`<img src=${`/media/${e.cover}/thumb`} alt="" loading="lazy" />`}
    <span class="mini-title">${e.title || 'Ohne Titel'}</span>
    ${e.excerpt && html`<span class="mini-excerpt">${e.excerpt}</span>`}
  </a>`;
}

// ---------------------------------------------------------------------------
function WeekBody({ data }) {
  const today = todayKey();
  return html`<${Summary} summary=${data.summary} count=${data.count} />
    <div class="week-grid">
      ${data.days.map((d) => html`<section class="week-day ${d.day === today ? 'is-today' : ''} ${d.entries.length ? '' : 'is-empty'}">
        <header><span class="dow">${dayLabel(d.day, { weekday: 'short' }).replace('.', '')}</span><span class="dom">${Number(d.day.slice(8))}</span></header>
        ${d.entries.map((e) => html`<${MiniEntry} e=${e} />`)}
        ${!d.entries.length && html`<span class="muted small">–</span>`}
      </section>`)}
    </div>`;
}

function MonthBody({ data }) {
  return html`<${Summary} summary=${data.summary} count=${data.count} />
    <div class="period-list">
      ${data.weeks.map((w) => html`<button class="period-row-card" onClick=${() => navigate('review', { type: 'week', key: w.period.start })}>
        <div class="period-row-head">
          <strong>KW ${w.period.week}</strong>
          <span class="muted small">${dayLabel(w.period.start, { day: 'numeric', month: 'short' })} – ${dayLabel(w.period.end, { day: 'numeric', month: 'short' })}</span>
          <div class="spacer"></div>
          ${w.recap && html`<span class="ai-badge tone-busy">Rückblick</span>`}
          <span class="muted small">${nf(w.count)} ${w.count === 1 ? 'Eintrag' : 'Einträge'}</span>
        </div>
        ${w.recap ? html`<p class="period-row-text"><strong>${w.recap.title}</strong> – ${w.recap.excerpt}</p>`
          : w.summary ? html`<p class="period-row-text">${w.summary.text}</p>`
          : w.count ? html`<p class="period-row-text muted"><span class="spinner spinner-sm"></span> Kurzfassung wird erstellt …</p>`
          : html`<p class="period-row-text muted">Keine Einträge.</p>`}
      </button>`)}
    </div>`;
}

function YearBody({ data, onChanged }) {
  const [busy, setBusy] = useState(false);
  const today = todayKey();
  const missing = data.months.filter((m) => !m.recap && m.relevant >= m.min && m.period.end < today).length;
  async function backfill() {
    if (!confirm(`${missing} fehlende Monatsrückblicke automatisch (ohne Rückfragen) erstellen? Das läuft im Hintergrund und dauert pro Monat einige Minuten.`)) return;
    setBusy(true);
    await api.backfillRecaps(data.period.label, 'month');
    setBusy(false);
    onChanged();
  }
  return html`
    <div class="month-grid">
      ${data.months.map((m) => html`<button class="month-tile ${m.count ? '' : 'is-empty'}" disabled=${!m.count}
        onClick=${() => navigate('review', { type: 'month', key: m.period.start.slice(0, 7) })}>
        <div class="month-cover" style=${m.cover ? `background-image:url(/media/${m.cover}/thumb)` : ''}>
          <span class="month-name">${m.period.label.split(' ')[0]}</span>
          ${m.recap && html`<span class="month-badge">Rückblick</span>`}
        </div>
        <div class="month-body">
          <span class="muted small">${m.count ? `${nf(m.count)} ${m.count === 1 ? 'Eintrag' : 'Einträge'} · ${nf(m.words)} Wörter` : 'keine Einträge'}</span>
          ${m.count > 0 && html`<p>${m.recap ? m.recap.title : m.summary ? m.summary.text : html`<span class="muted">Kurzfassung folgt …</span>`}</p>`}
        </div>
      </button>`)}
    </div>
    ${missing > 0 && html`<div class="backfill">
      <span class="muted small">${missing} ${missing === 1 ? 'Monat hat' : 'Monate haben'} genug Einträge, aber noch keinen Rückblick.</span>
      <button class="btn btn-secondary btn-sm" disabled=${busy} onClick=${backfill}>Fehlende automatisch erstellen</button>
    </div>`}`;
}

// ---------------------------------------------------------------------------
// Karte „fällige Rückblicke“ (Startseite)
// ---------------------------------------------------------------------------
export function DueRecaps() {
  const [due, setDue] = useState([]);
  useEffect(() => { api.dueRecaps().then(setDue).catch(() => {}); }, []);
  const open = due.filter((d) => !d.recap || ['answering', 'asking', 'writing'].includes(d.recap.status));
  if (!open.length) return null;
  return html`<div class="due-list">
    ${open.map((d) => {
      const ready = d.recap?.status === 'answering';
      const text = ready ? 'Rückfragen sind bereit' : d.recap ? 'wird vorbereitet …' : `${d.count} Einträge – Zeit für einen Rückblick`;
      return html`<button class="onthisday-card due-card" onClick=${() => (d.recap
        ? navigate('entries', { id: d.recap.id, ai: 1 })
        : navigate('review', { type: d.type, key: d.start.slice(0, d.type === 'month' ? 7 : d.type === 'year' ? 4 : 10) }))}>
        <${Icon} name="layers" size=${18} />
        <span><strong>${RECAP_LABEL[d.type]} ${d.type === 'week' ? `KW ${d.week}` : d.label}</strong> – ${text}</span>
        <${Icon} name="right" size=${16} />
      </button>`;
    })}
  </div>`;
}
