import { render } from 'preact';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { html, api, bus, navigate, useRoute, filtersOf } from './lib.js';
import { Icon, Logo, Login, Lightbox } from './ui.js';
import { EntriesView, today_md } from './entries.js';
import { CalendarView, MediaView } from './views.js';
import { SettingsView } from './ai.js';
import { StatsView } from './stats.js';
import { ChatView } from './chat.js';
import { MapView } from './maps.js';
import { ReviewView } from './periods.js';
import { registerServiceWorker } from './push.js';
import { JobsView } from './jobs.js';

const JOURNAL_COLORS = ['#4f5bd5', '#e0663a', '#2f9e74', '#c2477d', '#d19a1f', '#3a8fd9', '#8a5cd1', '#6b7280'];

function useMeta() {
  const [meta, setMeta] = useState({ journals: [], tags: [], stats: {} });
  const load = useCallback(async () => {
    const [journals, tags, stats] = await Promise.all([
      api.journals(), api.tags(), api.stats({ today: today_md(), year: new Date().getFullYear() }),
    ]);
    setMeta({ journals, tags, stats });
  }, []);
  useEffect(() => {
    load();
    let t;
    return bus.on('changed', () => { clearTimeout(t); t = setTimeout(load, 300); });
  }, [load]);
  return meta;
}

function NavItem({ icon, label, count, active, onClick, color }) {
  return html`<button type="button" class="nav-item ${active ? 'is-active' : ''}" onClick=${onClick}>
    ${color ? html`<span class="dot dot-lg" style=${`--c:${color}`}></span>` : html`<${Icon} name=${icon} size=${17} />`}
    <span class="nav-label">${label}</span>
    ${count > 0 && html`<span class="nav-count">${count.toLocaleString('de-DE')}</span>`}
  </button>`;
}

const JOB_LABEL = { summary: 'Kurzfassung', chat: 'Chat-Antwort', questions: 'Rückfragen', clarify: 'Verständnisfragen', write: 'Eintrag schreiben', embed: 'Gedächtnis' };

/** Zeigt laufende KI-Aufträge an – damit man sieht, dass etwas passiert. */
function JobIndicator() {
  const [jobs, setJobs] = useState([]);
  useEffect(() => {
    let t;
    const poll = async () => {
      try { if (!document.hidden) setJobs(await api.aiJobs()); } catch {}
      t = setTimeout(poll, jobs.length ? 3000 : 8000);
    };
    poll();
    return () => clearTimeout(t);
  }, [jobs.length > 0]);
  const visible = jobs.filter((j) => j.type !== 'embed' || j.status === 'running');
  if (!visible.length) return null;
  const j = visible[0];
  return html`<div class="job-indicator" title=${j.phase || ''} role="button" tabindex="0" onClick=${() => navigate('jobs')}>
    <span class=${`pulse ${j.paused ? '' : 'is-on'}`}></span>
    <div><strong>${j.paused ? 'KI angehalten' : JOB_LABEL[j.type] || j.type}</strong><span class="muted small">${j.paused ? `${visible.length} Aufträge warten` : j.status === 'queued' ? 'wartet …' : j.phase || 'läuft …'}</span></div>
    ${visible.length > 1 && html`<span class="nav-count">+${visible.length - 1}</span>`}
  </div>`;
}

function Sidebar({ route, meta, open, onClose, auth }) {
  const { view, params } = route;
  const f = filtersOf(params);
  const noFilter = Object.keys(f).length === 0;
  const s = meta.stats || {};
  const go = (v, p = {}) => { navigate(v, p); onClose(); };
  const [showAllTags, setShowAllTags] = useState(false);
  const tags = showAllTags ? meta.tags : meta.tags.slice(0, 12);

  async function addJournal() {
    const name = prompt('Name des neuen Journals:');
    if (!name?.trim()) return;
    const color = JOURNAL_COLORS[meta.journals.length % JOURNAL_COLORS.length];
    const j = await api.createJournal({ name: name.trim(), color });
    bus.emit('changed');
    go('entries', { journal: j.id });
  }

  async function logout() {
    await api.logout();
    location.reload();
  }

  return html`<aside class="sidebar ${open ? 'is-open' : ''}">
    <div class="brand"><${Logo} /><span>Tagebuch</span></div>

    <button class="btn btn-primary btn-block new-entry" onClick=${() => go('entries', { journal: params.journal, new: 1 })}>
      <${Icon} name="plus" size=${17} /> Neuer Eintrag
    </button>

    <nav class="nav">
      <${NavItem} icon="book" label="Alle Einträge" count=${s.entries}
        active=${view === 'entries' && noFilter} onClick=${() => go('entries')} />
      <${NavItem} icon="calendar" label="Kalender" active=${view === 'calendar'} onClick=${() => go('calendar')} />
      <${NavItem} icon="image" label="Medien" count=${s.photos} active=${view === 'media'} onClick=${() => go('media')} />
      <${NavItem} icon="star" label="Markiert" count=${s.starred}
        active=${view === 'entries' && params.starred === '1'} onClick=${() => go('entries', { starred: 1 })} />
      <${NavItem} icon="layers" label="Rückblicke" active=${view === 'review'} onClick=${() => go('review')} />
      <${NavItem} icon="map" label="Karte" active=${view === 'map'} onClick=${() => go('map')} />
      <${NavItem} icon="message" label="Chat" active=${view === 'chat'} onClick=${() => go('chat')} />
      <${NavItem} icon="chart" label="Statistik" active=${view === 'stats'} onClick=${() => go('stats')} />
      <${NavItem} icon="history" label="An diesem Tag" count=${s.onthisday}
        active=${view === 'entries' && !!params.onthisday} onClick=${() => go('entries', { onthisday: today_md() })} />
    </nav>

    <div class="nav-section">
      <div class="nav-section-title">
        <span>Journale</span>
        <button class="icon-btn icon-btn-sm" title="Journal anlegen" aria-label="Journal anlegen" onClick=${addJournal}><${Icon} name="plus" size=${15} /></button>
      </div>
      ${meta.journals.map((j) => html`<${NavItem} color=${j.color} label=${j.name} count=${j.count}
        active=${view === 'entries' && params.journal === j.id} onClick=${() => go('entries', { journal: j.id })} />`)}
    </div>

    ${meta.tags.length > 0 && html`<div class="nav-section">
      <div class="nav-section-title"><span>Tags</span></div>
      <div class="tag-cloud">
        ${tags.map((t) => html`<button class="chip ${params.tag === t.tag ? 'is-active' : ''}" onClick=${() => go('entries', { tag: t.tag })}>#${t.tag}</button>`)}
        ${meta.tags.length > 12 && html`<button class="chip chip-ghost" onClick=${() => setShowAllTags(!showAllTags)}>
          ${showAllTags ? 'weniger' : `+${meta.tags.length - 12}`}</button>`}
      </div>
    </div>`}

    <${JobIndicator} />

    <div class="sidebar-foot">
      <span class="muted small">${s.days ? `${s.days.toLocaleString('de-DE')} Tage festgehalten` : ''}</span>
      <div class="sidebar-foot-actions">
        <button class="icon-btn ${view === 'settings' ? 'is-active' : ''}" title="Einstellungen" aria-label="Einstellungen" onClick=${() => go('settings')}><${Icon} name="settings" size=${17} /></button>
        ${auth.authRequired && html`<button class="icon-btn" title="Abmelden" aria-label="Abmelden" onClick=${logout}><${Icon} name="logout" size=${17} /></button>`}
      </div>
    </div>
  </aside>`;
}

function Shell({ auth }) {
  const route = useRoute();
  const meta = useMeta();
  const [navOpen, setNavOpen] = useState(false);
  const openNav = () => setNavOpen(true);

  // Tastenkürzel: N = neuer Eintrag, / = Suche
  useEffect(() => {
    const onKey = (e) => {
      if (e.target.closest('input, textarea, select, [contenteditable]') || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'n') { e.preventDefault(); navigate('entries', { new: 1 }); }
      if (e.key === '/') { e.preventDefault(); document.querySelector('.search input')?.focus(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  let main;
  if (route.view === 'calendar') main = html`<${CalendarView} route=${route} onMenu=${openNav} />`;
  else if (route.view === 'media') main = html`<${MediaView} onMenu=${openNav} />`;
  else if (route.view === 'jobs') main = html`<${JobsView} onMenu=${openNav} />`;
  else if (route.view === 'review') main = html`<${ReviewView} route=${route} onMenu=${openNav} />`;
  else if (route.view === 'map') main = html`<${MapView} key=${route.params.entry || 'map'} route=${route} onMenu=${openNav} />`;
  else if (route.view === 'chat') main = html`<${ChatView} route=${route} onMenu=${openNav} />`;
  else if (route.view === 'stats') main = html`<${StatsView} onMenu=${openNav} />`;
  else if (route.view === 'settings') main = html`<${SettingsView} onMenu=${openNav} />`;
  else main = html`<${EntriesView} route=${route} meta=${meta} onMenu=${openNav} />`;

  return html`<div class="shell">
    <${Sidebar} route=${route} meta=${meta} open=${navOpen} onClose=${() => setNavOpen(false)} auth=${auth} />
    ${navOpen && html`<div class="backdrop" onClick=${() => setNavOpen(false)}></div>`}
    <main class="main">${main}</main>
    <${Lightbox} />
  </div>`;
}

function App() {
  const [auth, setAuth] = useState(null);
  const check = () => api.me().then(setAuth).catch(() => setAuth({ authRequired: true, authenticated: false }));
  useEffect(() => {
    check();
    return bus.on('unauthorized', () => setAuth((a) => ({ ...(a || {}), authRequired: true, authenticated: false })));
  }, []);

  if (!auth) return null;
  if (auth.authRequired && !auth.authenticated) return html`<${Login} onDone=${check} />`;
  return html`<${Shell} auth=${auth} />`;
}

registerServiceWorker();
render(html`<${App} />`, document.getElementById('app'));
