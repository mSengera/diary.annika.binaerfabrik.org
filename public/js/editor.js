import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  html, api, bus, navigate, filtersOf, browserTz, toLocalInput, fromLocalInput,
  momentRef, referencedIds, fmt,
} from './lib.js';
import { Icon, IconButton } from './ui.js';
import { LocationField, currentPosition, geolocationGranted } from './maps.js';

const AUTOSAVE_MS = 900;
const ACCEPT = 'image/*,video/*,audio/*,application/pdf';

function blankEntry(params, meta) {
  return {
    id: null,
    text: '',
    journal_id: params.journal || meta.journals[0]?.id || null,
    created_at: new Date().toISOString(),
    timezone: browserTz(),
    starred: false,
    tags: [],
    attachments: [],
  };
}

export function Editor({ id, params, meta }) {
  const [entry, setEntryState] = useState(null);
  const [status, setStatus] = useState('');
  const [uploading, setUploading] = useState(0);
  const [dragOver, setDragOver] = useState(false);

  const entryRef = useRef(null);
  const idRef = useRef(undefined);
  const dirty = useRef(false);
  const timer = useRef(null);
  const saving = useRef(null);
  const mounted = useRef(true);
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const taRef = useRef(null);
  const fileRef = useRef(null);

  const setEntry = (next) => { entryRef.current = next; setEntryState(next); };

  // ---- Speichern -----------------------------------------------------------
  async function flush(force = false) {
    clearTimeout(timer.current);
    if (saving.current) await saving.current;
    const e = entryRef.current;
    if (!e) return idRef.current;
    const mustCreate = force && !idRef.current;
    if (!dirty.current && !mustCreate) return idRef.current;
    if (!idRef.current && !e.text.trim() && !force) { dirty.current = false; return null; }

    dirty.current = false;
    const payload = {
      text: e.text, journal_id: e.journal_id, created_at: e.created_at,
      timezone: e.timezone, starred: e.starred, tags: e.tags, location: e.location ?? null,
    };
    if (mounted.current) setStatus('saving');
    saving.current = (async () => {
      try {
        if (idRef.current) {
          await api.updateEntry(idRef.current, payload);
        } else {
          const created = await api.createEntry(payload);
          idRef.current = created.id;
          if (mounted.current) {
            navigate('entries', { ...filtersOf(paramsRef.current), id: created.id, edit: 1 }, { replace: true });
          }
        }
        if (mounted.current) setStatus('saved');
        bus.emit('changed');
      } catch (err) {
        dirty.current = true;
        if (mounted.current) setStatus('error');
        console.error(err);
      }
    })();
    await saving.current;
    saving.current = null;
    return idRef.current;
  }

  function update(patch) {
    setEntry({ ...entryRef.current, ...patch });
    dirty.current = true;
    setStatus('pending');
    clearTimeout(timer.current);
    timer.current = setTimeout(() => flush(), AUTOSAVE_MS);
  }

  // ---- Laden ---------------------------------------------------------------
  useEffect(() => {
    if (id && id === idRef.current) return; // gerade selbst angelegt
    let cancelled = false;
    (async () => {
      await flush();
      if (cancelled) return;
      if (id) {
        const e = await api.entry(id);
        if (cancelled) return;
        idRef.current = e.id;
        setEntry(e);
      } else {
        idRef.current = null;
        setEntry(blankEntry(params, meta));
        api.aiWarm('questions'); // Modell schon mal aufwecken
        // Wie Day One: Standort automatisch setzen, wenn der Zugriff schon erlaubt ist
        geolocationGranted().then(async (ok) => {
          if (!ok) return;
          try {
            const pos = await currentPosition();
            const named = await api.geoReverse(pos.latitude, pos.longitude).catch(() => pos);
            if (!entryRef.current?.location && !cancelled) {
              const { display, ...loc } = { ...named, latitude: pos.latitude, longitude: pos.longitude };
              setEntry({ ...entryRef.current, location: loc });
              if (entryRef.current.text.trim()) update({});
            }
          } catch { /* kein Standort – egal */ }
        });
      }
      setStatus('');
      requestAnimationFrame(() => taRef.current?.focus());
    })();
    return () => { cancelled = true; };
  }, [id, params.new]);

  useEffect(() => {
    mounted.current = true;
    const beforeUnload = (e) => { if (dirty.current) { flush(); e.preventDefault(); } };
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      mounted.current = false;
      flush();
    };
  }, []);

  // Textarea wächst mit dem Inhalt
  useLayoutEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    const pane = ta.closest('.detail-pane');
    const top = pane?.scrollTop;
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight + 2}px`;
    if (pane) pane.scrollTop = top;
  }, [entry?.text]);

  // ---- Textbearbeitung ------------------------------------------------------
  function setSelection(start, end = start) {
    requestAnimationFrame(() => { const ta = taRef.current; ta?.focus(); ta?.setSelectionRange(start, end); });
  }

  function insertBlock(snippet) {
    const ta = taRef.current;
    const t = entryRef.current.text;
    const s = ta ? ta.selectionStart : t.length;
    const en = ta ? ta.selectionEnd : t.length;
    const before = t.slice(0, s);
    const after = t.slice(en);
    const pre = before && !before.endsWith('\n') ? '\n' : '';
    const post = after.startsWith('\n') ? '' : '\n';
    const head = before + pre + snippet + post;
    update({ text: head + after });
    setSelection(head.length);
  }

  function wrap(mark) {
    const ta = taRef.current;
    const t = entryRef.current.text;
    const s = ta.selectionStart, e = ta.selectionEnd;
    const sel = t.slice(s, e) || 'Text';
    update({ text: t.slice(0, s) + mark + sel + mark + t.slice(e) });
    setSelection(s + mark.length, s + mark.length + sel.length);
  }

  function linePrefix(prefix) {
    const ta = taRef.current;
    const t = entryRef.current.text;
    const s = ta.selectionStart;
    const ls = t.lastIndexOf('\n', s - 1) + 1;
    if (t.startsWith(prefix, ls)) {
      update({ text: t.slice(0, ls) + t.slice(ls + prefix.length) });
      setSelection(Math.max(ls, s - prefix.length));
    } else {
      update({ text: t.slice(0, ls) + prefix + t.slice(ls) });
      setSelection(s + prefix.length);
    }
  }

  function onKeyDown(e) {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key === 's') { e.preventDefault(); flush(); }
    if (mod && e.key === 'b') { e.preventDefault(); wrap('**'); }
    if (mod && e.key === 'i') { e.preventDefault(); wrap('*'); }
    if (e.key === 'Escape') { e.preventDefault(); done(); }
  }

  // ---- Medien ----------------------------------------------------------------
  async function addFiles(fileList) {
    const files = [...(fileList || [])].filter((f) => /^(image|video|audio)\//.test(f.type) || f.type === 'application/pdf');
    if (!files.length) return;
    setUploading((n) => n + files.length);
    try {
      dirty.current = true;
      const entryId = await flush(true);
      if (!entryId) throw new Error('Eintrag konnte nicht angelegt werden');
      const atts = await api.upload(entryId, files);
      setEntry({ ...entryRef.current, attachments: [...(entryRef.current.attachments || []), ...atts] });
      insertBlock(atts.map(momentRef).join('\n'));
    } catch (err) {
      alert(`Upload fehlgeschlagen: ${err.message}`);
    } finally {
      setUploading((n) => n - files.length);
    }
  }

  async function removeAttachment(a) {
    if (!confirm('Diesen Anhang entfernen?')) return;
    await api.deleteAttachment(a.id);
    const re = new RegExp(`!\\[[^\\]]*\\]\\(dayone-moment:\\/*(?:\\w+\\/)?${a.id}\\)\\n?`, 'g');
    setEntry({ ...entryRef.current, attachments: entryRef.current.attachments.filter((x) => x.id !== a.id) });
    update({ text: entryRef.current.text.replace(re, '') });
  }

  function onPaste(e) {
    const files = e.clipboardData?.files;
    if (files?.length) { e.preventDefault(); addFiles(files); }
  }
  function onDrop(e) {
    e.preventDefault();
    setDragOver(false);
    addFiles(e.dataTransfer?.files);
  }

  // ---- Abschließen -----------------------------------------------------------
  async function done() {
    const savedId = await flush();
    const filters = filtersOf(paramsRef.current);
    navigate('entries', savedId ? { ...filters, id: savedId } : filters);
  }

  async function startAi(mode) {
    if (!entryRef.current?.text.trim()) return;
    dirty.current = true;
    const savedId = await flush(true);
    if (!savedId) return;
    try {
      await api.aiStart(savedId, mode);
      navigate('entries', { ...filtersOf(paramsRef.current), id: savedId, ai: 1 });
    } catch (err) {
      alert(err.message);
    }
  }

  async function remove() {
    if (idRef.current) {
      if (!confirm('Diesen Eintrag wirklich löschen?')) return;
      dirty.current = false;
      clearTimeout(timer.current);
      await api.deleteEntry(idRef.current);
      bus.emit('changed');
    }
    dirty.current = false;
    navigate('entries', filtersOf(paramsRef.current));
  }

  if (!entry) return html`<div class="detail-empty"><span class="spinner"></span></div>`;

  const refs = referencedIds(entry.text);
  const statusText = uploading > 0 ? 'Lädt hoch…'
    : { pending: 'Ungespeichert', saving: 'Speichert…', saved: 'Gespeichert', error: 'Fehler beim Speichern' }[status] || '';

  return html`<div class="editor ${dragOver ? 'is-dragover' : ''}"
      onDragOver=${(e) => { e.preventDefault(); setDragOver(true); }}
      onDragLeave=${(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDragOver(false); }}
      onDrop=${onDrop}>
    <div class="detail-toolbar editor-toolbar">
      <button class="icon-btn mobile-only" aria-label="Zurück" onClick=${done}><${Icon} name="left" /></button>
      <div class="format-buttons">
        <${IconButton} icon="heading" label="Überschrift" onClick=${() => linePrefix('# ')} />
        <${IconButton} icon="bold" label="Fett (⌘B)" onClick=${() => wrap('**')} />
        <${IconButton} icon="italic" label="Kursiv (⌘I)" onClick=${() => wrap('*')} />
        <${IconButton} icon="list" label="Liste" onClick=${() => linePrefix('- ')} />
        <${IconButton} icon="quote" label="Zitat" onClick=${() => linePrefix('> ')} />
        <span class="toolbar-sep"></span>
        <${IconButton} icon="image" label="Foto hinzufügen" onClick=${() => fileRef.current?.click()} />
        <${IconButton} icon="star" label="Markieren" active=${entry.starred} filled=${entry.starred} class="star-btn"
          onClick=${() => update({ starred: !entry.starred })} />
      </div>
      <div class="spacer"></div>
      <span class="save-status ${status === 'error' ? 'is-error' : ''}">${statusText}</span>
      <${IconButton} icon="trash" label="Löschen" onClick=${remove} />
      <button class="btn btn-primary btn-sm" onClick=${done}><${Icon} name="check" size=${15} /> Fertig</button>
      <input ref=${fileRef} type="file" accept=${ACCEPT} multiple hidden
        onChange=${(e) => { addFiles(e.target.files); e.target.value = ''; }} />
    </div>

    <div class="entry-page editor-page">
      <div class="editor-meta">
        <label class="meta-field">
          <${Icon} name="calendar" size=${15} />
          <input type="datetime-local" value=${toLocalInput(entry.created_at)}
            onChange=${(e) => e.target.value && update({ created_at: fromLocalInput(e.target.value), timezone: browserTz() })} />
        </label>
        ${meta.journals.length > 0 && html`<label class="meta-field">
          <${Icon} name="book" size=${15} />
          <select value=${entry.journal_id} onChange=${(e) => update({ journal_id: e.target.value })}>
            ${meta.journals.map((j) => html`<option value=${j.id}>${j.name}</option>`)}
          </select>
        </label>`}
        <${LocationField} value=${entry.location} attachments=${entry.attachments} onChange=${(location) => update({ location })} />
        <${TagInput} tags=${entry.tags} suggestions=${meta.tags} onChange=${(tags) => update({ tags })} />
      </div>

      <div class="editor-weekday">${fmt(entry.created_at, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</div>

      <textarea ref=${taRef} class="editor-text" rows="12"
        placeholder=${'Schreib einfach los …\n\nDie erste Zeile wird zum Titel. Fotos kannst du hineinziehen oder einfügen.'}
        value=${entry.text}
        onInput=${(e) => update({ text: e.target.value })}
        onKeyDown=${onKeyDown}
        onPaste=${onPaste}></textarea>

      ${entry.attachments?.length > 0 && html`<div class="attachment-strip">
        ${entry.attachments.map((a) => html`<div class="attachment ${refs.has(a.id) ? '' : 'is-loose'}">
          ${a.type === 'photo'
            ? html`<img src="/media/${a.id}/thumb" alt="" />`
            : html`<div class="attachment-file"><${Icon} name=${a.type === 'video' ? 'film' : a.type === 'audio' ? 'mic' : 'file'} size=${22} /></div>`}
          ${!refs.has(a.id) && html`<button class="attachment-insert" title="An Cursor einfügen" onClick=${() => insertBlock(momentRef(a))}>Einfügen</button>`}
          <button class="attachment-remove" aria-label="Anhang entfernen" onClick=${() => removeAttachment(a)}><${Icon} name="x" size=${13} /></button>
        </div>`)}
        ${uploading > 0 && html`<div class="attachment is-uploading"><span class="spinner"></span></div>`}
      </div>`}

      ${entry.text.trim() && (!entry.ai_session || ['done', 'error'].includes(entry.ai_session.status)) && html`<div class="ai-actions">
        <button class="btn btn-primary btn-lg" onClick=${() => startAi('questions')}>
          <${Icon} name="sparkles" size=${18} /> ${entry.ai_session ? 'Erneut vertiefen' : 'Rückfragen starten'}
        </button>
        <button class="btn btn-secondary btn-lg" onClick=${() => startAi('direct')}>Direkt ausformulieren</button>
      </div>`}

      <div class="drop-hint"><${Icon} name="image" size=${28} /><span>Fotos hier ablegen</span></div>
    </div>
  </div>`;
}

function TagInput({ tags, onChange, suggestions = [] }) {
  const [value, setValue] = useState('');
  const lower = (x) => x.toLocaleLowerCase('de-DE');
  const add = (raw) => {
    let t = raw.trim().replace(/^#/, '').replace(/,$/, '');
    // Vorhandene Schreibweise übernehmen – Groß-/Kleinschreibung ist egal
    const known = suggestions.find((s) => lower(s.tag) === lower(t));
    if (known) t = known.tag;
    if (t && !tags.some((x) => lower(x) === lower(t))) onChange([...tags, t]);
    setValue('');
  };
  const onKeyDown = (e) => {
    if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); add(value); }
    else if (e.key === 'Backspace' && !value && tags.length) onChange(tags.slice(0, -1));
  };
  return html`<div class="meta-field tag-input">
    <${Icon} name="tag" size=${15} />
    ${tags.map((t) => html`<span class="chip chip-sm">#${t}
      <button aria-label="Tag entfernen" onClick=${() => onChange(tags.filter((x) => x !== t))}><${Icon} name="x" size=${11} /></button></span>`)}
    <input list="tag-suggestions" placeholder=${tags.length ? '' : 'Tags'} value=${value}
      onInput=${(e) => setValue(e.target.value)} onKeyDown=${onKeyDown} onBlur=${() => value && add(value)} />
    <datalist id="tag-suggestions">${suggestions.map((s) => html`<option value=${s.tag} />`)}</datalist>
  </div>`;
}
