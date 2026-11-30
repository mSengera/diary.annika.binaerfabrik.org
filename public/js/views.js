import { useEffect, useRef, useState } from 'preact/hooks';
import { html, api, bus, navigate, monthLabel, pad, todayKey } from './lib.js';
import { Icon } from './ui.js';

const WEEKDAYS = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];

function shiftMonth(ym, delta) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

export function CalendarView({ route, onMenu }) {
  const today = todayKey();
  const month = /^\d{4}-\d{2}$/.test(route.params.month || '') ? route.params.month : today.slice(0, 7);
  const [days, setDays] = useState({});
  const [years, setYears] = useState([]);

  useEffect(() => {
    let live = true;
    api.calendar({ month }).then((rows) => live && setDays(Object.fromEntries(rows.map((r) => [r.day, r]))));
    return () => { live = false; };
  }, [month]);
  useEffect(() => { api.years().then(setYears); }, []);

  const [y, m] = month.split('-').map(Number);
  const offset = (new Date(y, m - 1, 1).getDay() + 6) % 7;
  const dim = new Date(y, m, 0).getDate();
  const cells = [...Array(offset).fill(null), ...Array.from({ length: dim }, (_, i) => `${month}-${pad(i + 1)}`)];
  const monthCount = Object.values(days).reduce((s, d) => s + d.count, 0);
  const go = (ym) => navigate('calendar', { month: ym });

  const yearList = years.some((x) => x.year === String(y)) ? years : [...years, { year: String(y), count: 0 }].sort((a, b) => b.year - a.year);

  return html`<section class="page">
    <header class="pane-header page-header">
      <button class="icon-btn mobile-only" aria-label="Menü" onClick=${onMenu}><${Icon} name="menu" /></button>
      <div class="list-heading">
        <h2>${monthLabel(month)}</h2>
        <span class="muted small">${monthCount === 1 ? '1 Eintrag' : `${monthCount} Einträge`}</span>
      </div>
      <div class="spacer"></div>
      <select class="select-sm" value=${String(y)} onChange=${(e) => go(`${e.target.value}-${pad(m)}`)} aria-label="Jahr">
        ${yearList.map((yr) => html`<option value=${yr.year}>${yr.year}</option>`)}
      </select>
      <div class="segmented">
        <button aria-label="Vorheriger Monat" onClick=${() => go(shiftMonth(month, -1))}><${Icon} name="left" size=${16} /></button>
        <button onClick=${() => go(today.slice(0, 7))}>Heute</button>
        <button aria-label="Nächster Monat" onClick=${() => go(shiftMonth(month, 1))}><${Icon} name="right" size=${16} /></button>
      </div>
    </header>

    <div class="calendar-wrap">
      <div class="calendar">
        ${WEEKDAYS.map((d) => html`<div class="cal-weekday">${d}</div>`)}
        ${cells.map((day) => {
          if (!day) return html`<div class="cal-cell is-empty"></div>`;
          const info = days[day];
          const cls = ['cal-cell', info && 'has-entry', info?.cover && 'has-photo', day === today && 'is-today'].filter(Boolean).join(' ');
          const style = info?.cover ? `background-image:url(/media/${info.cover}/thumb)` : '';
          return html`<button class=${cls} style=${style} disabled=${!info}
            onClick=${() => navigate('entries', { day })}>
            <span class="cal-day">${Number(day.slice(8))}</span>
            ${info?.count > 1 && html`<span class="cal-count">${info.count}</span>`}
          </button>`;
        })}
      </div>
    </div>
  </section>`;
}

// ---------------------------------------------------------------------------
export function MediaView({ onMenu }) {
  const [items, setItems] = useState([]);
  const [done, setDone] = useState(false);
  const [loading, setLoading] = useState(false);
  const sentinel = useRef(null);
  const itemsRef = useRef(items);
  itemsRef.current = items;

  async function load() {
    if (loading || done) return;
    setLoading(true);
    const page = await api.media({ offset: itemsRef.current.length, limit: 120 });
    setItems([...itemsRef.current, ...page]);
    if (page.length < 120) setDone(true);
    setLoading(false);
  }
  useEffect(() => { load(); }, []);
  useEffect(() => {
    const io = new IntersectionObserver(([e]) => e.isIntersecting && load(), { rootMargin: '800px' });
    if (sentinel.current) io.observe(sentinel.current);
    return () => io.disconnect();
  }, [loading, done]);

  let last = null;
  return html`<section class="page">
    <header class="pane-header page-header">
      <button class="icon-btn mobile-only" aria-label="Menü" onClick=${onMenu}><${Icon} name="menu" /></button>
      <div class="list-heading"><h2>Medien</h2></div>
    </header>
    <div class="media-wrap">
      ${items.length === 0 && done && html`<div class="empty-list"><${Icon} name="image" size=${28} /><p>Noch keine Fotos.</p></div>`}
      ${items.map((it, i) => {
        const g = it.day.slice(0, 7);
        const header = g !== last ? html`<div class="media-month">${monthLabel(g)}</div>` : null;
        last = g;
        return html`${header}<button class="media-tile" onClick=${() => navigate('entries', { id: it.entry_id })}
          onContextMenu=${(e) => { e.preventDefault(); bus.emit('lightbox', { ids: items.map((x) => x.id), index: i }); }}>
          <img src="/media/${it.id}/thumb" loading="lazy" alt="" />
        </button>`;
      })}
      <div ref=${sentinel} class="sentinel">${loading && html`<span class="spinner"></span>`}</div>
    </div>
  </section>`;
}
