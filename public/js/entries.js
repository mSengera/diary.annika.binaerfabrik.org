import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  html, api, bus, navigate, filtersOf, summarize, renderMarkdown, referencedIds,
  timeOf, dayLabel, longDay, monthLabel, placeOf, weatherOf, yearsAgo, todayKey, fmt,
} from './lib.js';
import { Icon, IconButton } from './ui.js';
import { Editor } from './editor.js';
import { AiSession, AiBanner, History, StyleToggle } from './ai.js';
import { AI_STATUS } from './lib.js';
import { DueRecaps } from './periods.js';

const PAGE = 50;

// ---------------------------------------------------------------------------
export function EntriesView({ route, meta, onMenu }) {
  const p = route.params;
  const editing = p.new === '1' || p.edit === '1';
  const hasDetail = !!(p.id || p.new);
  return html`<div class="entries-view ${hasDetail ? 'has-detail' : ''}">
    <${EntryList} params=${p} meta=${meta} onMenu=${onMenu} />
    <section class="detail-pane">
      ${p.ai === '1' && p.id
        ? html`<${AiSession} key=${`ai-${p.id}`} entryId=${p.id} params=${p} />`
        : editing
        ? html`<${Editor} key="editor" id=${p.id} params=${p} meta=${meta} />`
        : p.id
          ? html`<${EntryView} key=${p.id} id=${p.id} params=${p} meta=${meta} />`
          : html`<${Welcome} meta=${meta} params=${p} />`}
    </section>
  </div>`;
}

// ---------------------------------------------------------------------------
function listTitle(p, meta) {
  if (p.journal) return meta.journals.find((j) => j.id === p.journal)?.name || 'Journal';
  if (p.tag) return `#${p.tag}`;
  if (p.starred) return 'Markiert';
  if (p.onthisday) return 'An diesem Tag';
  if (p.day) return dayLabel(p.day, { day: 'numeric', month: 'long', year: 'numeric' });
  if (p.q) return 'Suche';
  return 'Alle Einträge';
}

function EntryList({ params, meta, onMenu }) {
  const filters = filtersOf(params);
  const key = JSON.stringify(filters);
  const [items, setItems] = useState([]);
  const [total, setTotal] = useState(null);
  const [loading, setLoading] = useState(false);
  const [q, setQ] = useState(params.q || '');
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const sentinel = useRef(null);
  const reqId = useRef(0);

  async function load({ reset = false, keep = false } = {}) {
    const my = ++reqId.current;
    setLoading(true);
    const offset = reset ? 0 : itemsRef.current.length;
    const limit = keep ? Math.max(PAGE, itemsRef.current.length) : PAGE;
    const extra = filters.onthisday ? { year: new Date().getFullYear() } : {};
    try {
      const res = await api.entries({ ...filters, ...extra, offset, limit });
      if (my !== reqId.current) return;
      setItems(reset ? res.entries : [...itemsRef.current, ...res.entries]);
      setTotal(res.total);
    } finally {
      if (my === reqId.current) setLoading(false);
    }
  }

  useEffect(() => { setItems([]); setTotal(null); load({ reset: true }); }, [key]);
  useEffect(() => bus.on('changed', () => load({ reset: true, keep: true })), [key]);
  useEffect(() => setQ(params.q || ''), [params.q]);

  // Endloses Scrollen
  useEffect(() => {
    const el = sentinel.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => {
      if (e.isIntersecting && !loading && total != null && itemsRef.current.length < total) load();
    }, { rootMargin: '600px' });
    io.observe(el);
    return () => io.disconnect();
  }, [loading, total, key]);

  // Suche (entprellt)
  useEffect(() => {
    if ((params.q || '') === q) return;
    const t = setTimeout(() => navigate('entries', { ...filters, q, id: params.id }, { replace: true }), 300);
    return () => clearTimeout(t);
  }, [q]);

  const journals = useMemo(() => Object.fromEntries(meta.journals.map((j) => [j.id, j])), [meta.journals]);
  const multiJournal = meta.journals.length > 1;

  let lastGroup = null;
  const groupOf = (e) => (filters.onthisday ? e.day.slice(0, 4) : e.day.slice(0, 7));
  const groupLabel = (e) => (filters.onthisday ? `${e.day.slice(0, 4)} · ${yearsAgo(e.day)}` : monthLabel(e.day.slice(0, 7)));

  return html`<section class="list-pane">
    <header class="pane-header list-header">
      <div class="list-header-row">
        <button class="icon-btn mobile-only" aria-label="Menü" onClick=${onMenu}><${Icon} name="menu" /></button>
        <div class="list-heading">
          <h2>${listTitle(params, meta)}</h2>
          <span class="muted small">${total == null ? '' : total === 1 ? '1 Eintrag' : `${total.toLocaleString('de-DE')} Einträge`}</span>
        </div>
        <button class="btn btn-primary btn-sm" onClick=${() => navigate('entries', { ...filters, new: 1 })}>
          <${Icon} name="plus" size=${16} /> <span class="hide-sm">Neu</span>
        </button>
      </div>
      <label class="search">
        <${Icon} name="search" size=${16} />
        <input type="search" placeholder="Einträge durchsuchen" value=${q} onInput=${(e) => setQ(e.target.value)} />
      </label>
      ${(filters.day || filters.tag) && html`<div class="filter-chips">
        <button class="chip chip-removable" onClick=${() => navigate('entries', { ...filters, day: undefined, tag: undefined })}>
          ${filters.day ? dayLabel(filters.day, { day: 'numeric', month: 'short', year: 'numeric' }) : `#${filters.tag}`}
          <${Icon} name="x" size=${13} />
        </button></div>`}
    </header>

    <div class="entry-list">
      ${items.map((e) => {
        const g = groupOf(e);
        const header = g !== lastGroup ? html`<div class="month-header">${groupLabel(e)}</div>` : null;
        lastGroup = g;
        return html`${header}<${EntryCard} entry=${e} active=${params.id === e.id}
          journal=${multiJournal ? journals[e.journal_id] : null}
          onClick=${() => navigate('entries', { ...filters, id: e.id })} />`;
      })}
      ${!loading && total === 0 && html`<div class="empty-list">
        <${Icon} name="feather" size=${28} />
        <p>${filters.q ? 'Nichts gefunden.' : 'Hier gibt es noch keine Einträge.'}</p>
      </div>`}
      <div ref=${sentinel} class="sentinel">${loading && html`<span class="spinner"></span>`}</div>
    </div>
  </section>`;
}

function EntryCard({ entry, active, onClick, journal }) {
  const { title, body } = summarize(entry.text);
  const place = placeOf(entry.location);
  return html`<button type="button" class="entry-card ${active ? 'is-active' : ''}" onClick=${onClick}>
    <div class="entry-card-date">
      <span class="dow">${dayLabel(entry.day, { weekday: 'short' }).replace('.', '')}</span>
      <span class="dom">${Number(entry.day.slice(8))}</span>
    </div>
    <div class="entry-card-body">
      <div class="entry-card-title">${title || html`<span class="muted">Ohne Text</span>`}</div>
      ${body && html`<div class="entry-card-excerpt">${body}</div>`}
      <div class="entry-card-meta">
        ${journal && html`<span class="dot" style=${`--c:${journal.color}`}></span>`}
        <span>${timeOf(entry.created_at, entry.timezone)}</span>
        ${place && html`<span class="meta-sep">·</span><span class="truncate">${place}</span>`}
        ${entry.kind === 'recap' && html`<span class="ai-badge tone-recap">Rückblick</span>`}
        ${AI_STATUS[entry.ai_status] && html`<span class="ai-badge tone-${AI_STATUS[entry.ai_status].tone}">${AI_STATUS[entry.ai_status].short}</span>`}
        ${entry.starred && html`<${Icon} name="star" size=${12} filled class="star" />`}
      </div>
    </div>
    ${entry.cover && html`<div class="entry-card-thumb">
      <img src="/media/${entry.cover}/thumb" loading="lazy" alt="" />
      ${entry.photo_count > 1 && html`<span class="thumb-count">${entry.photo_count}</span>`}
    </div>`}
  </button>`;
}

// ---------------------------------------------------------------------------
function EntryView({ id, params, meta }) {
  const [entry, setEntry] = useState(null);
  const [error, setError] = useState('');
  const filters = filtersOf(params);

  const load = () => api.entry(id).then(setEntry).catch((e) => setError(e.message));
  useEffect(() => { load(); }, [id]);
  useEffect(() => bus.on('changed', load), [id]);

  async function deepen(mode) {
    await api.aiStart(entry.id, mode);
    navigate('entries', { ...filters, id: entry.id, ai: 1 });
  }

  const body = useMemo(() => (entry ? renderMarkdown(entry.text, entry.attachments) : ''), [entry]);

  if (error) return html`<div class="detail-empty"><p>${error}</p></div>`;
  if (!entry) return html`<div class="detail-empty"><span class="spinner"></span></div>`;

  const refs = referencedIds(entry.text);
  const loose = entry.attachments.filter((a) => !refs.has(a.id));
  const photoIds = entry.attachments.filter((a) => a.type === 'photo').map((a) => a.id);
  const journal = meta.journals.find((j) => j.id === entry.journal_id);
  const place = placeOf(entry.location);
  const weather = weatherOf(entry.weather);

  const openPhoto = (pid) => bus.emit('lightbox', { ids: photoIds, index: Math.max(0, photoIds.indexOf(pid)) });
  const onBodyClick = (e) => {
    const fig = e.target.closest?.('figure.media-photo');
    if (fig) openPhoto(fig.dataset.id);
  };

  async function toggleStar() {
    const updated = await api.updateEntry(entry.id, { starred: !entry.starred });
    setEntry(updated); bus.emit('changed');
  }
  async function remove() {
    if (!confirm('Diesen Eintrag wirklich löschen? Das kann nicht rückgängig gemacht werden.')) return;
    await api.deleteEntry(entry.id);
    bus.emit('changed');
    navigate('entries', filters);
  }

  return html`<article class="entry-detail">
    <div class="detail-toolbar">
      <button class="icon-btn mobile-only" aria-label="Zurück" onClick=${() => navigate('entries', filters)}><${Icon} name="left" /></button>
      ${entry.kind === 'recap' && entry.period_key && html`<a class="journal-pill recap-pill" style="--c:var(--accent)"
        href=${`#/review?type=${entry.period_key.split(':')[0]}&key=${entry.period_key.split(':')[1]}`}>
        ${{ week: 'Wochenrückblick', month: 'Monatsrückblick', year: 'Jahresrückblick' }[entry.period_key.split(':')[0]]}</a>`}
      ${journal && meta.journals.length > 1 && html`<span class="journal-pill" style=${`--c:${journal.color}`}>${journal.name}</span>`}
      <div class="spacer"></div>
      <${IconButton} icon="star" label=${entry.starred ? 'Markierung entfernen' : 'Markieren'} active=${entry.starred} filled=${entry.starred} onClick=${toggleStar} class="star-btn" />
      <${IconButton} icon="trash" label="Löschen" onClick=${remove} />
      ${(!entry.ai_session || ['done', 'error'].includes(entry.ai_session.status)) && html`<button class="btn btn-secondary btn-sm" title="Rückfragen stellen und neu ausformulieren" onClick=${() => deepen('questions')}>
        <${Icon} name="sparkles" size=${15} /> <span class="hide-sm">Vertiefen</span>
      </button>`}
      <button class="btn btn-secondary btn-sm" onClick=${() => navigate('entries', { ...filters, id: entry.id, edit: 1 })}>
        <${Icon} name="pencil" size=${15} /> Bearbeiten
      </button>
    </div>

    <div class="entry-page">
      <${AiBanner} entry=${entry} params=${params} />
      <header class="entry-head">
        <div class="entry-weekday">${dayLabel(entry.day, { weekday: 'long' })}</div>
        <h1 class="entry-date">${dayLabel(entry.day, { day: 'numeric', month: 'long', year: 'numeric' })}</h1>
        <div class="entry-meta">
          <span><${Icon} name="clock" size=${14} /> ${timeOf(entry.created_at, entry.timezone)}</span>
          ${place && html`<a class="meta-link" href=${`#/map?entry=${entry.id}`}><${Icon} name="pin" size=${14} /> ${place}</a>`}
          ${weather && html`<span><${Icon} name="cloud" size=${14} /> ${weather}</span>`}
        </div>
        ${entry.tags.length > 0 && html`<div class="tag-row">
          ${entry.tags.map((t) => html`<a class="chip" href=${`#/entries?tag=${encodeURIComponent(t)}`}>#${t}</a>`)}
        </div>`}
      </header>

      <div class="prose" onClick=${onBodyClick} dangerouslySetInnerHTML=${{ __html: body }}></div>

      ${loose.length > 0 && html`<div class="loose-media">
        ${loose.map((a) => a.type === 'photo'
          ? html`<button class="loose-thumb" onClick=${() => openPhoto(a.id)}><img src="/media/${a.id}/thumb" loading="lazy" alt="" /></button>`
          : html`<a class="loose-thumb loose-file" href="/media/${a.id}" target="_blank" rel="noopener">
              <${Icon} name=${a.type === 'video' ? 'film' : a.type === 'audio' ? 'mic' : 'file'} size=${22} /></a>`)}
      </div>`}

      <${History} entryId=${entry.id} onRestored=${() => { load(); bus.emit('changed'); }} />

      <footer class="entry-foot muted small">
        <${StyleToggle} entryId=${entry.id} />
        Zuletzt bearbeitet am ${fmt(entry.modified_at, { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })}
      </footer>
    </div>
  </article>`;
}

// ---------------------------------------------------------------------------
function greeting() {
  const h = new Date().getHours();
  if (h < 5) return 'Gute Nacht';
  if (h < 11) return 'Guten Morgen';
  if (h < 17) return 'Hallo';
  if (h < 22) return 'Guten Abend';
  return 'Gute Nacht';
}

function Welcome({ meta, params }) {
  const s = meta.stats || {};
  const today = longDay(todayKey());
  return html`<div class="welcome">
    <div class="welcome-inner">
      <p class="welcome-date">${today}</p>
      <h1 class="welcome-title">${greeting()}.</h1>
      <p class="welcome-sub">Was möchtest du heute festhalten?</p>
      <button class="btn btn-primary btn-lg" onClick=${() => navigate('entries', { ...filtersOf(params), new: 1 })}>
        <${Icon} name="feather" size=${18} /> Neuer Eintrag
      </button>
      <div class="stat-row">
        <div class="stat"><strong>${(s.entries ?? 0).toLocaleString('de-DE')}</strong><span>Einträge</span></div>
        <div class="stat"><strong>${(s.days ?? 0).toLocaleString('de-DE')}</strong><span>Tage</span></div>
        <div class="stat"><strong>${(s.photos ?? 0).toLocaleString('de-DE')}</strong><span>Fotos</span></div>
      </div>
      <${DueRecaps} />
      ${s.onthisday > 0 && html`<button class="onthisday-card" onClick=${() => navigate('entries', { onthisday: today_md() })}>
        <${Icon} name="history" size=${18} />
        <span><strong>An diesem Tag</strong> – ${s.onthisday === 1 ? '1 Erinnerung' : `${s.onthisday} Erinnerungen`} aus früheren Jahren</span>
        <${Icon} name="right" size=${16} />
      </button>`}
    </div>
  </div>`;
}

export function today_md() {
  const d = new Date();
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
