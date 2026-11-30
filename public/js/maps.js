import { useEffect, useRef, useState } from 'preact/hooks';
import { html, api, navigate, placeOf, dayLabel } from './lib.js';
import { Icon } from './ui.js';

// ---------------------------------------------------------------------------
// Leaflet (lokal ausgeliefert) bei Bedarf nachladen
// ---------------------------------------------------------------------------
let leafletPromise = null;
export function loadLeaflet() {
  if (leafletPromise) return leafletPromise;
  const css = (href) => { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; document.head.appendChild(l); };
  const js = (src) => new Promise((res, rej) => {
    const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = rej; document.head.appendChild(s);
  });
  css('/vendor/leaflet/leaflet.css');
  css('/vendor/markercluster/MarkerCluster.css');
  leafletPromise = js('/vendor/leaflet/leaflet.js').then(() => js('/vendor/markercluster/leaflet.markercluster.js')).then(() => window.L);
  return leafletPromise;
}

const TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';
const DEFAULT_CENTER = [51.2, 9.5]; // Deutschland

function pinIcon(L, { active = false } = {}) {
  return L.divIcon({ className: `map-pin ${active ? 'is-active' : ''}`, html: '<span></span>', iconSize: [26, 26], iconAnchor: [13, 26] });
}

/** Aktuellen Standort des Geräts abfragen. */
export function currentPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('Standort wird von diesem Browser nicht unterstützt.'));
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ latitude: p.coords.latitude, longitude: p.coords.longitude }),
      (err) => reject(new Error(err.code === 1 ? 'Standortzugriff wurde nicht erlaubt.' : 'Standort konnte nicht ermittelt werden.')),
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 },
    );
  });
}

export async function geolocationGranted() {
  try { return (await navigator.permissions?.query({ name: 'geolocation' }))?.state === 'granted'; }
  catch { return false; }
}

// ---------------------------------------------------------------------------
// Ort im Editor
// ---------------------------------------------------------------------------
export function LocationField({ value, attachments = [], onChange }) {
  const [open, setOpen] = useState(false);
  const photoLoc = attachments.find((a) => a.location?.latitude != null)?.location || null;
  const label = placeOf(value);
  return html`
    <button type="button" class="meta-field location-field ${value ? 'has-value' : ''}" onClick=${() => setOpen(true)}>
      <${Icon} name="pin" size=${15} />
      <span class="truncate">${label || (value ? 'Ort gesetzt' : 'Ort hinzufügen')}</span>
      ${!value && photoLoc && html`<span class="loc-hint">aus Foto</span>`}
    </button>
    ${open && html`<${LocationPicker} value=${value} photoLocation=${photoLoc}
      onClose=${() => setOpen(false)} onSave=${(loc) => { onChange(loc); setOpen(false); }} />`}`;
}

function LocationPicker({ value, photoLocation, onSave, onClose }) {
  const [loc, setLoc] = useState(value || null);
  const [q, setQ] = useState('');
  const [results, setResults] = useState([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const mapEl = useRef(null);
  const mapRef = useRef(null);
  const markerRef = useRef(null);

  // Karte
  useEffect(() => {
    let map;
    loadLeaflet().then((L) => {
      if (!mapEl.current) return;
      const start = loc?.latitude != null ? [loc.latitude, loc.longitude] : DEFAULT_CENTER;
      map = L.map(mapEl.current, { zoomControl: true, attributionControl: true }).setView(start, loc ? 15 : 5);
      L.tileLayer(TILES, { maxZoom: 19, attribution: ATTRIBUTION }).addTo(map);
      map.on('click', (e) => pick({ latitude: e.latlng.lat, longitude: e.latlng.lng }));
      mapRef.current = map;
      if (loc?.latitude != null) placeMarker(loc);
      setTimeout(() => map.invalidateSize(), 50);
    });
    return () => map?.remove();
  }, []);

  function placeMarker(l) {
    const L = window.L;
    const map = mapRef.current;
    if (!L || !map || l?.latitude == null) return;
    const ll = [l.latitude, l.longitude];
    if (!markerRef.current) {
      markerRef.current = L.marker(ll, { draggable: true, icon: pinIcon(L, { active: true }) }).addTo(map);
      markerRef.current.on('dragend', (e) => { const p = e.target.getLatLng(); pick({ latitude: p.lat, longitude: p.lng }); });
    } else {
      markerRef.current.setLatLng(ll);
    }
  }

  /** Koordinaten gewählt (Karte, Standort, Foto) → Ortsnamen nachschlagen. */
  async function pick(coords, { zoom } = {}) {
    setError('');
    const interim = { ...coords };
    setLoc(interim);
    placeMarker(interim);
    if (zoom) mapRef.current?.setView([coords.latitude, coords.longitude], zoom);
    setBusy('Ortsname wird gesucht…');
    try {
      const named = await api.geoReverse(coords.latitude, coords.longitude);
      setLoc({ ...named, latitude: coords.latitude, longitude: coords.longitude });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function useCurrent() {
    setBusy('Standort wird ermittelt…');
    setError('');
    try { await pick(await currentPosition(), { zoom: 16 }); }
    catch (err) { setError(err.message); setBusy(''); }
  }

  // Suche (entprellt)
  useEffect(() => {
    if (q.trim().length < 3) { setResults([]); return; }
    const t = setTimeout(async () => {
      try { setResults(await api.geoSearch(q.trim())); setError(''); }
      catch (err) { setError(err.message); }
    }, 450);
    return () => clearTimeout(t);
  }, [q]);

  function choose(r) {
    setLoc(r);
    setResults([]);
    setQ('');
    placeMarker(r);
    mapRef.current?.setView([r.latitude, r.longitude], 16);
  }

  return html`<div class="modal-backdrop" onClick=${(e) => e.target === e.currentTarget && onClose()}>
    <div class="modal location-modal" role="dialog" aria-label="Ort wählen">
      <header class="modal-head">
        <h3>Ort</h3>
        <div class="spacer"></div>
        <button class="icon-btn" aria-label="Schließen" onClick=${onClose}><${Icon} name="x" /></button>
      </header>

      <div class="loc-actions">
        <button class="btn btn-secondary btn-sm" onClick=${useCurrent}><${Icon} name="pin" size=${15} /> Aktueller Standort</button>
        ${photoLocation && html`<button class="btn btn-secondary btn-sm" onClick=${() => pick(photoLocation, { zoom: 16 })}>
          <${Icon} name="image" size=${15} /> Ort aus Foto</button>`}
      </div>

      <label class="search loc-search">
        <${Icon} name="search" size=${16} />
        <input type="search" placeholder="Ort oder Adresse suchen" value=${q} onInput=${(e) => setQ(e.target.value)} />
      </label>
      ${results.length > 0 && html`<ul class="loc-results">${results.map((r) => html`<li>
        <button onClick=${() => choose(r)}><strong>${r.placeName || r.localityName}</strong>
          <span class="muted small">${[r.localityName, r.administrativeArea, r.country].filter(Boolean).join(', ')}</span></button>
      </li>`)}</ul>`}

      <div class="loc-map" ref=${mapEl}></div>
      <p class="muted small loc-tip">Auf die Karte tippen oder den Pin verschieben, um den Ort genau zu setzen.</p>

      ${loc && html`<div class="loc-current">
        <label class="field"><span>Name</span>
          <input class="input" value=${loc.placeName || ''} placeholder="z. B. Lieblingscafé"
            onInput=${(e) => setLoc({ ...loc, placeName: e.target.value })} /></label>
        <span class="muted small">${[loc.localityName, loc.administrativeArea, loc.country].filter(Boolean).join(', ') || `${loc.latitude?.toFixed(5)}, ${loc.longitude?.toFixed(5)}`}</span>
      </div>`}
      ${busy && html`<p class="muted small"><span class="spinner spinner-sm"></span> ${busy}</p>`}
      ${error && html`<p class="field-error small">${error}</p>`}

      <footer class="modal-foot">
        ${value && html`<button class="btn btn-ghost" onClick=${() => onSave(null)}>Ort entfernen</button>`}
        <div class="spacer"></div>
        <button class="btn btn-secondary" onClick=${onClose}>Abbrechen</button>
        <button class="btn btn-primary" disabled=${!loc || !!busy} onClick=${() => { const { display, ...clean } = loc; onSave(clean); }}>Übernehmen</button>
      </footer>
    </div>
  </div>`;
}

// ---------------------------------------------------------------------------
// Kartenansicht
// ---------------------------------------------------------------------------
export function MapView({ route, onMenu }) {
  const [year, setYear] = useState('');
  const [points, setPoints] = useState(null);
  const [years, setYears] = useState([]);
  const el = useRef(null);
  const mapRef = useRef(null);
  const layerRef = useRef(null);
  const focusId = route.params.entry;
  const pointsRef = useRef(null);
  pointsRef.current = points;

  useEffect(() => { api.years().then((y) => setYears(y.map((x) => x.year))); }, []);
  useEffect(() => { setPoints(null); api.mapPoints({ year }).then(setPoints); }, [year]);

  useEffect(() => {
    let map;
    loadLeaflet().then((L) => {
      map = L.map(el.current, { zoomControl: true }).setView(DEFAULT_CENTER, 6);
      L.tileLayer(TILES, { maxZoom: 19, attribution: ATTRIBUTION }).addTo(map);
      mapRef.current = map;
      setTimeout(() => map.invalidateSize(), 50);
      if (pointsRef.current) draw(pointsRef.current);
    });
    return () => { map?.remove(); mapRef.current = null; };
  }, []);

  useEffect(() => { if (points && mapRef.current) draw(points); }, [points]);

  function draw(pts) {
    const L = window.L;
    const map = mapRef.current;
    layerRef.current?.remove();
    const cluster = L.markerClusterGroup({
      showCoverageOnHover: false, maxClusterRadius: 44,
      iconCreateFunction: (c) => L.divIcon({ className: 'map-cluster', html: `<span>${c.getChildCount()}</span>`, iconSize: [36, 36] }),
    });
    let focus = null;
    for (const p of pts) {
      const m = L.marker([p.lat, p.lon], { icon: pinIcon(L, { active: p.id === focusId }) });
      const date = dayLabel(p.day, { day: 'numeric', month: 'long', year: 'numeric' });
      const div = document.createElement('div');
      div.className = 'map-popup';
      div.innerHTML = `${p.cover ? `<img src="/media/${p.cover}/thumb" alt="">` : ''}
        <div class="map-popup-body"><span class="map-popup-date"></span><strong></strong><span class="map-popup-place"></span>
        <a href="#/entries?id=${p.id}">Eintrag öffnen →</a></div>`;
      div.querySelector('.map-popup-date').textContent = date;
      div.querySelector('strong').textContent = p.title || 'Ohne Titel';
      const place = (p.place || '').split(',')[0].trim(); // Day One speichert teils die ganze Adresse
      const photoNote = p.from_photo ? (p.photos > 1 ? ` · ${p.photos} Fotos hier` : ' · Ort aus Foto') : '';
      div.querySelector('.map-popup-place').textContent = [place, p.locality && p.locality !== place ? p.locality : ''].filter(Boolean).join(', ') + photoNote;
      m.bindPopup(div, { maxWidth: 260, minWidth: 220 });
      cluster.addLayer(m);
      if (p.id === focusId && !focus) focus = m; // eigener Ort des Eintrags kommt zuerst
    }
    cluster.addTo(map);
    layerRef.current = cluster;
    if (focus) {
      cluster.zoomToShowLayer(focus, () => focus.openPopup());
    } else if (pts.length) {
      map.fitBounds(L.latLngBounds(pts.map((p) => [p.lat, p.lon])).pad(0.15), { maxZoom: 12 });
    }
  }

  const places = new Set((points || []).map((p) => p.locality || p.place)).size;
  const entryCount = new Set((points || []).map((p) => p.id)).size;
  return html`<section class="page map-page">
    <header class="pane-header page-header">
      <button class="icon-btn mobile-only" aria-label="Menü" onClick=${onMenu}><${Icon} name="menu" /></button>
      <div class="list-heading">
        <h2>Karte</h2>
        <span class="muted small">${points ? `${entryCount} Einträge an ${places} Orten` : 'lädt …'}</span>
      </div>
      <div class="spacer"></div>
      <select class="select-sm" value=${year} onChange=${(e) => setYear(e.target.value)} aria-label="Jahr">
        <option value="">Alle Jahre</option>
        ${years.map((y) => html`<option value=${y}>${y}</option>`)}
      </select>
    </header>
    <div class="map-canvas" ref=${el}></div>
  </section>`;
}
