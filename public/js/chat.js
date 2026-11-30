import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { html, api, bus, navigate, renderMarkdown, dayLabel, fmt } from './lib.js';
import { Icon, IconButton } from './ui.js';
import { useVisualViewport, JobStatus } from './ai.js';

const SUGGESTIONS = [
  'Worüber habe ich mir im letzten Monat die meisten Gedanken gemacht?',
  'Bei welchen Themen drehe ich mich seit Monaten im Kreis?',
  'Was hat sich bei mir seit letztem Jahr wirklich verändert?',
  'Welche Vorsätze habe ich mir vorgenommen und nicht umgesetzt?',
];

const isMobile = () => window.matchMedia('(max-width: 900px)').matches;

// ---------------------------------------------------------------------------
export function ChatView({ route, onMenu }) {
  const id = route.params.id;
  const [chats, setChats] = useState(null);
  const load = () => api.chats().then(setChats);
  useEffect(() => { load(); }, []);
  useEffect(() => bus.on('chats-changed', load), []);

  async function create() {
    const s = await api.createChat();
    await load();
    navigate('chat', { id: s.chat.id });
  }

  return html`<div class="chat-view ${id ? 'has-detail' : ''}">
    <section class="list-pane chat-list-pane">
      <header class="pane-header list-header">
        <div class="list-header-row">
          <button class="icon-btn mobile-only" aria-label="Menü" onClick=${onMenu}><${Icon} name="menu" /></button>
          <div class="list-heading"><h2>Chat</h2><span class="muted small">mit deinem Tagebuch</span></div>
          <button class="btn btn-primary btn-sm" onClick=${create}><${Icon} name="plus" size=${16} /> <span class="hide-sm">Neu</span></button>
        </div>
      </header>
      <div class="chat-list">
        ${chats === null && html`<div class="sentinel"><span class="spinner"></span></div>`}
        ${chats?.length === 0 && html`<div class="empty-list"><${Icon} name="message" size=${28} />
          <p>Noch keine Chats. Frag dein Tagebuch etwas.</p>
          <button class="btn btn-secondary btn-sm" onClick=${create}>Ersten Chat starten</button></div>`}
        ${chats?.map((c) => html`<button class="chat-item ${c.id === id ? 'is-active' : ''}" onClick=${() => navigate('chat', { id: c.id })}>
          <span class="chat-item-title">${c.title}</span>
          <span class="chat-item-meta">${fmt(c.updated_at, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
            · ${c.message_count} ${c.message_count === 1 ? 'Nachricht' : 'Nachrichten'}${c.entry_id ? ' · Eintrag erstellt' : ''}</span>
        </button>`)}
      </div>
    </section>
    <section class="detail-pane chat-pane">
      ${id ? html`<${Conversation} key=${id} id=${id} onChanged=${load} />`
        : html`<div class="welcome"><div class="welcome-inner">
            <div class="ai-orb"><${Icon} name="message" size=${26} /></div>
            <h1 class="welcome-title" style="font-size:34px">Frag dein Tagebuch.</h1>
            <p class="welcome-sub">Die KI kennt alle deiner Einträge und verlinkt, worauf sie sich bezieht.</p>
            <button class="btn btn-primary btn-lg" onClick=${create}><${Icon} name="plus" size=${18} /> Neuer Chat</button>
          </div></div>`}
    </section>
  </div>`;
}

// ---------------------------------------------------------------------------
function useChatStream(id) {
  const [state, setState] = useState(null);
  const [stream, setStream] = useState({ content: '', thinking: '' });
  const [connected, setConnected] = useState(false);
  const [lastSignal, setLastSignal] = useState(Date.now());
  useEffect(() => {
    const es = new EventSource(`/api/chats/${id}/events`);
    const j = (e) => JSON.parse(e.data);
    es.addEventListener('open', () => setConnected(true));
    es.addEventListener('error', () => setConnected(false));
    es.addEventListener('init', (e) => { const d = j(e); setState(d); setStream(d.stream || { content: '', thinking: '' }); setLastSignal(Date.now()); });
    es.addEventListener('state', (e) => {
      const d = j(e);
      setState(d);
      if (!d.messages.some((m) => m.status === 'pending')) setStream({ content: '', thinking: '' });
      setLastSignal(Date.now());
    });
    es.addEventListener('reset', () => { setStream({ content: '', thinking: '' }); setLastSignal(Date.now()); });
    es.addEventListener('progress', () => setLastSignal(Date.now()));
    es.addEventListener('delta', (e) => {
      const d = j(e);
      setStream((s) => ({ ...s, [d.field]: (s[d.field] || '') + d.text }));
      setLastSignal(Date.now());
    });
    const close = () => es.close();
    window.addEventListener('pagehide', close);
    return () => { window.removeEventListener('pagehide', close); es.close(); };
  }, [id]);
  return { state, stream, connected, lastSignal };
}

/** [[2026-03-14]] → Link auf den Eintrag (bzw. den Tag). */
function linkDates(text, sources) {
  return (text || '').replace(/\[\[(\d{4}-\d{2}-\d{2})\]\]/g, (_, day) => {
    const src = sources?.find((s) => s.day === day);
    const label = dayLabel(day, { day: 'numeric', month: 'long', year: 'numeric' });
    return `[${label}](#/entries?${src ? `id=${src.entry_id}` : `day=${day}`})`;
  });
}

function Conversation({ id, onChanged }) {
  const ref = useRef(null);
  const scroller = useRef(null);
  const taRef = useRef(null);
  const atBottom = useRef(true);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const { state, stream, connected, lastSignal } = useChatStream(id);
  const mobile = isMobile();
  useVisualViewport(ref);

  const messages = state?.messages || [];
  const pending = messages.find((m) => m.status === 'pending');

  // Ans Ende scrollen, solange man unten ist – auch wenn das Eingabefeld beim Diktieren wächst
  const stick = () => { const el = scroller.current; if (el && atBottom.current) el.scrollTop = el.scrollHeight; };
  useLayoutEffect(stick, [messages.length, stream.content, pending?.id]);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(stick);
    ro.observe(el);
    return () => ro.disconnect();
  }, [state != null]);

  // Eingabefeld wächst bis 40 % der Höhe, danach scrollt es in sich
  useLayoutEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    const max = Math.round((ref.current?.clientHeight || 600) * 0.4);
    ta.style.height = `${Math.min(ta.scrollHeight, max)}px`;
    ta.style.overflowY = ta.scrollHeight > max ? 'auto' : 'hidden';
  }, [draft]);

  async function send(text = draft) {
    const content = text.trim();
    if (!content || pending || busy) return;
    setBusy(true);
    try {
      await api.sendChat(id, content);
      setDraft('');
      atBottom.current = true;
      onChanged?.();
    } catch (err) {
      alert(err.message);
    } finally {
      setBusy(false);
    }
  }

  function onKeyDown(e) {
    // Desktop: Enter sendet, Shift+Enter = neue Zeile. Mobil: Enter = neue Zeile (Diktat!)
    if (e.key === 'Enter' && !e.shiftKey && !mobile) { e.preventDefault(); send(); }
  }

  async function rename() {
    const title = prompt('Neuer Titel:', state.chat.title);
    if (title?.trim()) { await api.renameChat(id, title.trim()); onChanged?.(); }
  }
  async function remove() {
    if (!confirm('Diesen Chat löschen? Das kann nicht rückgängig gemacht werden.')) return;
    await api.deleteChat(id);
    onChanged?.();
    navigate('chat');
  }
  async function toEntry() {
    const existing = state.chat.entry_id;
    if (existing && !confirm('Aus diesem Chat wurde schon ein Eintrag erstellt. Noch einen erstellen?')) return;
    const r = await api.chatToEntry(id);
    bus.emit('changed');
    onChanged?.();
    navigate('entries', { id: r.entry_id, ai: 1 });
  }

  if (!state) return html`<div class="detail-empty"><span class="spinner"></span></div>`;
  const hasUser = messages.some((m) => m.role === 'user');

  return html`<div class="chat" ref=${ref}>
    <header class="chat-header">
      <button class="icon-btn mobile-only" aria-label="Zurück" onClick=${() => navigate('chat')}><${Icon} name="left" /></button>
      <button class="chat-title" onClick=${rename} title="Umbenennen">${state.chat.title}</button>
      <div class="spacer"></div>
      ${state.chat.entry_id && html`<a class="chip hide-sm" href=${`#/entries?id=${state.chat.entry_id}`}><${Icon} name="book" size=${12} /> Eintrag</a>`}
      <button class="btn btn-secondary btn-sm" disabled=${!hasUser || !!pending} onClick=${toEntry} title="Aus diesem Gespräch einen Tagebucheintrag schreiben lassen">
        <${Icon} name="feather" size=${15} /> <span class="hide-sm">Eintrag erstellen</span>
      </button>
      <${IconButton} icon="trash" label="Chat löschen" onClick=${remove} />
    </header>

    <div class="chat-scroll" ref=${scroller}
      onScroll=${(e) => { const el = e.currentTarget; atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60; }}>
      <div class="chat-messages">
        ${messages.length === 0 && html`<div class="chat-empty">
          <p class="muted">Frag etwas über dein Tagebuch – oder denk einfach laut nach.</p>
          <div class="chat-suggestions">${SUGGESTIONS.map((s) => html`<button class="chat-suggestion" onClick=${() => send(s)}>${s}</button>`)}</div>
        </div>`}
        ${messages.map((m) => html`<${Message} key=${m.id} m=${m} stream=${m.status === 'pending' ? stream : null}
          job=${m.status === 'pending' ? state.job : null} connected=${connected} lastSignal=${lastSignal}
          onRetry=${() => api.retryChat(id)} />`)}
      </div>
    </div>

    <footer class="chat-composer">
      <textarea ref=${taRef} rows="1" placeholder=${pending ? 'Die KI antwortet …' : 'Nachricht einsprechen oder tippen …'}
        value=${draft} onInput=${(e) => setDraft(e.target.value)} onKeyDown=${onKeyDown}></textarea>
      <button class="send-btn" aria-label="Senden" disabled=${!draft.trim() || !!pending || busy} onClick=${() => send()}>
        <${Icon} name="send" size=${18} />
      </button>
    </footer>
  </div>`;
}

function Message({ m, stream, job, connected, lastSignal, onRetry }) {
  const [showSources, setShowSources] = useState(false);
  const text = m.status === 'pending' ? stream?.content : m.content;
  const body = useMemo(() => (m.role === 'assistant' ? renderMarkdown(linkDates(text, m.sources)) : ''), [text, m.sources]);

  if (m.role === 'user') return html`<div class="msg msg-user"><div class="bubble">${m.content}</div></div>`;
  return html`<div class="msg msg-ai">
    ${m.status === 'pending' && !text && html`<${JobStatus} job=${job} connected=${connected} lastSignal=${lastSignal} />`}
    ${text && html`<div class="prose chat-prose" dangerouslySetInnerHTML=${{ __html: body }}></div>`}
    ${m.status === 'pending' && text && html`<span class="typing"><span></span><span></span><span></span></span>`}
    ${m.status === 'error' && html`<div class="chat-error">
      <span>Keine Antwort: ${m.error}</span>
      <button class="btn btn-secondary btn-sm" onClick=${onRetry}><${Icon} name="refresh" size=${14} /> Erneut</button>
    </div>`}
    ${m.sources?.length > 0 && m.status !== 'error' && html`<div class="msg-sources">
      <button class="sources-toggle" onClick=${() => setShowSources(!showSources)}>
        <${Icon} name="book" size=${13} /> ${m.sources.length} ${m.sources.length === 1 ? 'Eintrag' : 'Einträge'} herangezogen
        <${Icon} name="down" size=${13} class=${`chev ${showSources ? 'is-open' : ''}`} />
      </button>
      ${showSources && html`<div class="sources-list">${m.sources.map((s) => html`<a class="source" href=${`#/entries?id=${s.entry_id}`}>
        <span class="source-day">${dayLabel(s.day, { day: 'numeric', month: 'short', year: 'numeric' })}</span>
        <span class="source-title">${s.title}</span></a>`)}</div>`}
    </div>`}
  </div>`;
}
