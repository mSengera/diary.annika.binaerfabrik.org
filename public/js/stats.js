import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { html, api, navigate, todayKey, dayLabel, monthLabel, pad } from './lib.js';
import { Icon } from './ui.js';

const nf = (n) => (n ?? 0).toLocaleString('de-DE');
const WEEKDAYS = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];

function hoursLabel(minutes) {
  if (minutes < 60) return `${minutes} Min.`;
  const h = minutes / 60;
  return `${h.toLocaleString('de-DE', { maximumFractionDigits: h < 10 ? 1 : 0 })} Std.`;
}

// ---------------------------------------------------------------------------
// Tooltip (Maus & Touch)
// ---------------------------------------------------------------------------
function useTooltip() {
  const [tip, setTip] = useState(null);
  const show = (e, content) => {
    const r = e.currentTarget.getBoundingClientRect();
    setTip({ x: r.left + r.width / 2, y: r.top, content });
  };
  const hide = () => setTip(null);
  const node = tip && html`<div class="chart-tip" style=${`left:${tip.x}px;top:${tip.y}px`} role="status">${tip.content}</div>`;
  return { show, hide, node };
}

// ---------------------------------------------------------------------------
export function StatsView({ onMenu }) {
  const [year, setYear] = useState(todayKey().slice(0, 4));
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const tip = useTooltip();

  useEffect(() => {
    api.statistics({ today: todayKey(), year }).then(setData).catch((e) => setError(e.message));
  }, [year]);

  useEffect(() => {
    const close = () => tip.hide();
    window.addEventListener('scroll', close, true);
    return () => window.removeEventListener('scroll', close, true);
  }, []);

  if (error) return html`<div class="detail-empty">${error}</div>`;
  if (!data) return html`<div class="detail-empty"><span class="spinner"></span></div>`;
  const t = data.totals;
  const s = data.streaks;

  return html`<section class="page stats-page" onClick=${(e) => { if (!e.target.closest('[data-tip]')) tip.hide(); }}>
    <header class="pane-header page-header">
      <button class="icon-btn mobile-only" aria-label="Menü" onClick=${onMenu}><${Icon} name="menu" /></button>
      <div class="list-heading">
        <h2>Statistik</h2>
        <span class="muted small">seit ${t.first_day ? dayLabel(t.first_day, { day: 'numeric', month: 'long', year: 'numeric' }) : '–'}</span>
      </div>
    </header>

    <div class="stats">
      <div class="stat-grid stat-grid-hero">
        <${Tile} big value=${nf(t.days)} label="Tage festgehalten" />
        <${Tile} big value=${nf(t.entries)} label="Einträge" />
        <${Tile} big value=${nf(t.words)} label="Wörter" />
        <${Tile} big value=${nf(t.chars)} label="Zeichen" />
      </div>
      <div class="stat-grid">
        <${Tile} value=${nf(t.avg_words)} label="Wörter pro Eintrag" />
        <${Tile} value=${hoursLabel(t.reading_minutes)} label="Lesezeit für alles" />
        <${Tile} value=${nf(t.dictated_words)} label="Wörter eingesprochen" />
        <${Tile} value=${nf(t.photos)} label=${t.videos ? `Fotos · ${nf(t.videos)} Videos` : 'Fotos'} />
      </div>

      <div class="stat-grid stat-grid-3">
        <${Tile} value=${`${nf(s.current.length)} ${s.current.length === 1 ? 'Tag' : 'Tage'}`} label="Aktuelle Serie"
          sub=${s.current.length ? `seit ${dayLabel(s.current.from, { day: 'numeric', month: 'short' })}` : 'heute noch nichts geschrieben'} />
        <${Tile} value=${`${nf(s.longest.length)} Tage`} label="Längste Serie"
          sub=${s.longest.from ? `${dayLabel(s.longest.from, { day: 'numeric', month: 'short', year: 'numeric' })} – ${dayLabel(s.longest.to, { day: 'numeric', month: 'short', year: 'numeric' })}` : ''} />
        <div class="tile tile-periods">
          <span class="tile-label">Zuletzt</span>
          ${[['Diese Woche', data.periods.week], ['Dieser Monat', data.periods.month], ['Dieses Jahr', data.periods.year]].map(([l, p]) => html`
            <div class="period-row"><span>${l}</span><strong>${nf(p.entries)}</strong><span class="muted">${nf(p.words)} Wörter</span></div>`)}
        </div>
      </div>

      <${Card} title="Aktivität" right=${html`<div class="year-chips">${data.heatmap.years.slice(0, 6).map((y) => html`
        <button class=${`chip ${y === year ? 'is-active' : ''}`} onClick=${() => setYear(y)}>${y}</button>`)}</div>`}>
        <${Heatmap} year=${year} days=${data.heatmap.days} tip=${tip} />
      <//>

      <${Card} title="Verlauf der letzten 24 Monate">
        <${MonthChart} months=${data.months} tip=${tip} />
      <//>

      <div class="stats-two">
        <${Card} title="Wochentage">
          <${Bars} values=${data.weekday} labels=${WEEKDAYS} unit="Einträge" tip=${tip} />
        <//>
        <${Card} title="Tageszeit" note=${`${nf(data.timed_entries)} Einträge mit Uhrzeit`}>
          <${Bars} values=${data.hours} labels=${data.hours.map((_, h) => (h % 6 === 0 ? `${h}` : ''))}
            tipLabels=${data.hours.map((_, h) => `${pad(h)}–${pad((h + 1) % 24)} Uhr`)} unit="Einträge" tip=${tip} dense />
        <//>
      </div>

      <${Card} title="Jahre">
        <${YearTable} years=${data.years} />
      <//>

      <div class="stats-two">
        ${data.top_tags.length > 0 && html`<${Card} title="Häufigste Tags">
          <${RankList} items=${data.top_tags.map((x) => ({ label: `#${x.tag}`, count: x.count, href: `#/entries?tag=${encodeURIComponent(x.tag)}` }))} />
        <//>`}
        ${data.top_places.length > 0 && html`<${Card} title="Orte" note=${`${nf(t.places)} Orte · ${nf(t.countries)} ${t.countries === 1 ? 'Land' : 'Länder'}`}>
          <${RankList} items=${data.top_places.map((x) => ({ label: x.place, count: x.count }))} />
        <//>`}
      </div>

      <${Card} title="Längste Einträge">
        <ol class="longest">
          ${data.longest_entries.map((e) => html`<li>
            <a href=${`#/entries?id=${e.id}`}>
              <span class="longest-title">${e.title || 'Ohne Titel'}</span>
              <span class="muted small">${dayLabel(e.day, { day: 'numeric', month: 'short', year: 'numeric' })} · ${nf(e.words)} Wörter</span>
            </a></li>`)}
        </ol>
      <//>

      <${Card} title="Mit der KI">
        <div class="stat-grid stat-grid-inner">
          <${Tile} value=${nf(data.ai.entries_with_ai)} label="Einträge mit KI entstanden" />
          <${Tile} value=${nf(data.ai.questions)} label="Rückfragen gestellt" />
          <${Tile} value=${nf(data.ai.answers)} label="Antworten & Nachträge" />
          <${Tile} value=${nf(data.ai.answer_words)} label="Wörter in Antworten" />
        </div>
      <//>
    </div>
    ${tip.node}
  </section>`;
}

function Tile({ value, label, sub, big }) {
  return html`<div class="tile ${big ? 'tile-big' : ''}">
    <strong class="tile-value">${value}</strong>
    <span class="tile-label">${label}</span>
    ${sub && html`<span class="tile-sub">${sub}</span>`}
  </div>`;
}

function Card({ title, note, right, children }) {
  return html`<section class="card">
    <header class="card-head"><h3>${title}</h3>${note && html`<span class="muted small">${note}</span>`}<div class="spacer"></div>${right}</header>
    ${children}
  </section>`;
}

// ---------------------------------------------------------------------------
// Heatmap (eine Farbe, hell → dunkel = wenig → viel)
// ---------------------------------------------------------------------------
function Heatmap({ year, days, tip }) {
  const byDay = useMemo(() => Object.fromEntries(days.map((d) => [d.day, d])), [days]);
  const max = Math.max(1, ...days.map((d) => d.words));
  const level = (w) => (!w ? 0 : w <= max * 0.15 ? 1 : w <= max * 0.35 ? 2 : w <= max * 0.65 ? 3 : 4);

  const start = new Date(Number(year), 0, 1);
  const offset = (start.getDay() + 6) % 7; // Montag = 0
  const end = new Date(Number(year), 11, 31);
  const total = Math.round((end - start) / 86400000) + 1;
  const weeks = Math.ceil((offset + total) / 7);
  const today = todayKey();
  const cells = [];
  for (let i = 0; i < weeks * 7; i++) {
    const n = i - offset;
    if (n < 0 || n >= total) { cells.push(null); continue; }
    const d = new Date(Number(year), 0, 1 + n);
    cells.push(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
  }
  const monthStarts = Array.from({ length: 12 }, (_, m) => {
    const n = Math.round((new Date(Number(year), m, 1) - start) / 86400000);
    return { m, col: Math.floor((n + offset) / 7) };
  });
  const active = days.length;

  return html`<div class="heatmap-wrap">
    <div class="heatmap" style=${`--weeks:${weeks}`}>
      <div class="heat-months">${monthStarts.map(({ m, col }) => html`<span style=${`grid-column:${col + 1}`}>
        ${new Intl.DateTimeFormat('de-DE', { month: 'short' }).format(new Date(2000, m, 1)).replace('.', '')}</span>`)}</div>
      <div class="heat-weekdays"><span>Mo</span><span></span><span>Mi</span><span></span><span>Fr</span><span></span><span></span></div>
      <div class="heat-grid">
        ${cells.map((day) => {
          if (!day) return html`<span class="heat-cell is-out"></span>`;
          const d = byDay[day];
          const label = `${dayLabel(day, { weekday: 'short', day: 'numeric', month: 'long' })}: ${d ? `${d.entries} ${d.entries === 1 ? 'Eintrag' : 'Einträge'} · ${nf(d.words)} Wörter` : 'kein Eintrag'}`;
          return html`<button class=${`heat-cell l${level(d?.words)} ${day > today ? 'is-future' : ''}`} data-tip aria-label=${label}
            onMouseEnter=${(e) => tip.show(e, label)} onMouseLeave=${tip.hide}
            onClick=${(e) => (d ? navigate('entries', { day }) : tip.show(e, label))}></button>`;
        })}
      </div>
    </div>
    <div class="heat-legend">
      <span class="muted small">${nf(active)} ${active === 1 ? 'Tag' : 'Tage'} mit Einträgen in ${year}</span>
      <div class="spacer"></div>
      <span class="muted small">weniger</span>
      ${[0, 1, 2, 3, 4].map((l) => html`<span class=${`heat-cell l${l}`}></span>`)}
      <span class="muted small">mehr Wörter</span>
    </div>
  </div>`;
}

// ---------------------------------------------------------------------------
// Balken
// ---------------------------------------------------------------------------
function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= v);
}

function Bars({ values, labels, tipLabels, unit, tip, dense, onSelect, format = nf }) {
  const max = niceMax(Math.max(...values));
  return html`<div class=${`bars ${dense ? 'bars-dense' : ''}`}>
    <div class="bars-grid"><span>${format(max)}</span><span>${format(max / 2)}</span><span>0</span></div>
    <div class="bars-plot">
      ${values.map((v, i) => html`<button class="bar" data-tip
        aria-label=${`${(tipLabels || labels)[i]}: ${format(v)} ${unit}`}
        onMouseEnter=${(e) => tip.show(e, html`<strong>${(tipLabels || labels)[i]}</strong><br />${format(v)} ${unit}`)}
        onMouseLeave=${tip.hide}
        onClick=${(e) => (onSelect ? onSelect(i) : tip.show(e, html`<strong>${(tipLabels || labels)[i]}</strong><br />${format(v)} ${unit}`))}>
        <span class="bar-fill" style=${`height:${(v / max) * 100}%`}></span>
      </button>`)}
    </div>
    <div class="bars-labels">${labels.map((l) => html`<span>${l}</span>`)}</div>
  </div>`;
}

function MonthChart({ months, tip }) {
  const [metric, setMetric] = useState('words');
  const short = (m) => new Intl.DateTimeFormat('de-DE', { month: 'narrow' }).format(new Date(`${m}-15T12:00:00`));
  // Jahreswechsel bekommen „’26“, sonst Monatsbuchstabe; auf dem Handy nur jeder dritte Monat
  const labels = months.map((m, i) => {
    const mo = Number(m.month.slice(5, 7));
    if (mo === 1) return html`<span class="lbl-year">’${m.month.slice(2, 4)}</span>`;
    return html`<span class=${(mo - 1) % 3 === 0 ? '' : 'lbl-minor'}>${short(m.month)}</span>`;
  });
  return html`<div>
    <div class="segmented segmented-sm">
      <button class=${metric === 'words' ? 'is-active' : ''} onClick=${() => setMetric('words')}>Wörter</button>
      <button class=${metric === 'entries' ? 'is-active' : ''} onClick=${() => setMetric('entries')}>Einträge</button>
    </div>
    <${Bars} values=${months.map((m) => m[metric])} labels=${labels} tipLabels=${months.map((m) => monthLabel(m.month))}
      unit=${metric === 'words' ? 'Wörter' : 'Einträge'} tip=${tip}
      onSelect=${undefined} />
  </div>`;
}

function YearTable({ years }) {
  const max = Math.max(1, ...years.map((y) => y.words));
  return html`<div class="table-wrap"><table class="year-table">
    <thead><tr><th>Jahr</th><th class="num">Einträge</th><th class="num">Tage</th><th class="num">Wörter</th><th class="num hide-xs">Fotos</th></tr></thead>
    <tbody>${years.map((y) => html`<tr>
      <td><a href=${`#/calendar?month=${y.year}-01`}>${y.year}</a></td>
      <td class="num">${nf(y.entries)}</td>
      <td class="num">${nf(y.days)}</td>
      <td class="num words-cell"><span class="inline-track"><span class="inline-bar" style=${`width:${(y.words / max) * 100}%`}></span></span><span class="words-num">${nf(y.words)}</span></td>
      <td class="num hide-xs">${nf(y.photos)}</td>
    </tr>`)}</tbody>
  </table></div>`;
}

function RankList({ items }) {
  const max = Math.max(1, ...items.map((i) => i.count));
  return html`<ul class="rank-list">${items.map((it) => html`<li>
    ${it.href ? html`<a href=${it.href}>${it.label}</a>` : html`<span>${it.label}</span>`}
    <span class="rank-bar"><span style=${`width:${(it.count / max) * 100}%`}></span></span>
    <span class="num muted">${nf(it.count)}</span>
  </li>`)}</ul>`;
}
