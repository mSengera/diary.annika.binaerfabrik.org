import { useEffect, useState } from 'preact/hooks';
import { html, api } from './lib.js';
import { Icon } from './ui.js';

const isIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

/** Service Worker anmelden und Klicks auf Benachrichtigungen in die App weiterleiten. */
export function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((e) => console.warn('[sw]', e));
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type === 'navigate' && e.data.url) {
      const u = new URL(e.data.url);
      if (u.origin === location.origin) location.hash = u.hash || '#/entries';
    }
  });
}

function urlB64ToUint8Array(base64) {
  const pad = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

export function PushSettings({ settings, set }) {
  const [state, setState] = useState({ loading: true });
  const [msg, setMsg] = useState('');

  async function refresh() {
    if (!supported()) return setState({ unsupported: true });
    // Manche Browser (z. B. eingebettete) erlauben keine Service Worker – dann nicht ewig warten
    const reg = await Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(() => r(null), 4000))]);
    if (!reg) return setState({ unsupported: true, noWorker: true });
    const sub = await reg.pushManager.getSubscription();
    const { devices } = await api.pushKey();
    setState({ permission: Notification.permission, subscribed: !!sub, devices });
  }
  useEffect(() => { refresh().catch((e) => setState({ error: e.message })); }, []);

  async function enable() {
    setMsg('');
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') { setMsg('Benachrichtigungen wurden nicht erlaubt.'); return refresh(); }
      const reg = await navigator.serviceWorker.ready;
      const { publicKey } = await api.pushKey();
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8Array(publicKey) });
      await api.pushSubscribe(sub.toJSON());
      setMsg('Aktiviert. Eine Testnachricht ist unterwegs.');
      await api.pushTest();
    } catch (e) {
      setMsg(`Hat nicht geklappt: ${e.message}`);
    }
    refresh();
  }
  async function disable() {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) { await api.pushUnsubscribe(sub.endpoint); await sub.unsubscribe(); }
    setMsg('Auf diesem Gerät deaktiviert.');
    refresh();
  }
  async function test() {
    const r = await api.pushTest();
    setMsg(r.sent ? `Testnachricht an ${r.sent} ${r.sent === 1 ? 'Gerät' : 'Geräte'} gesendet.` : 'Kein Gerät hat die Nachricht angenommen.');
  }

  const check = (key, label) => html`<label class="field field-check"><input type="checkbox" checked=${settings[key] !== '0'}
    onChange=${(e) => set(key, e.target.checked ? '1' : '0')} /><span>${label}</span></label>`;

  return html`<div class="push-settings">
    ${state.unsupported && html`<p class="muted small">
      ${isIOS() && !isStandalone()
        ? html`Auf dem iPhone gehen Benachrichtigungen nur, wenn die App installiert ist: In Safari auf <strong>Teilen</strong> → <strong>Zum Home-Bildschirm</strong>, dann die App vom Home-Bildschirm öffnen und hier aktivieren. Die App muss dafür über HTTPS laufen.`
        : state.noWorker
          ? 'Dieser Browser lässt keine Service Worker zu – Benachrichtigungen gehen hier nicht. In Safari, Chrome oder Firefox klappt es.'
          : 'Dieser Browser unterstützt keine Push-Benachrichtigungen (oder die Seite läuft nicht über HTTPS).'}</p>`}
    ${state.error && html`<p class="field-error small">${state.error}</p>`}
    ${!state.unsupported && !state.loading && html`<div class="push-status">
      <span class="pulse ${state.subscribed ? 'is-on' : ''}"></span>
      <span>${state.subscribed ? 'Auf diesem Gerät aktiv' : state.permission === 'denied' ? 'Im Browser blockiert – in den Website-Einstellungen erlauben' : 'Auf diesem Gerät nicht aktiv'}</span>
      <span class="muted small">${state.devices} ${state.devices === 1 ? 'Gerät' : 'Geräte'} insgesamt</span>
    </div>
    <div class="settings-actions">
      ${state.subscribed
        ? html`<button type="button" class="btn btn-secondary btn-sm" onClick=${test}><${Icon} name="send" size=${14} /> Test senden</button>
               <button type="button" class="btn btn-ghost btn-sm" onClick=${disable}>Deaktivieren</button>`
        : html`<button type="button" class="btn btn-primary btn-sm" disabled=${state.permission === 'denied'} onClick=${enable}>Auf diesem Gerät aktivieren</button>`}
    </div>`}
    ${msg && html`<p class="muted small">${msg}</p>`}
    ${check('notify_write', 'Eintrag oder Rückblick ist fertig geschrieben')}
    ${check('notify_questions', 'Rückfragen sind bereit (auch für die Rückblick-Routine)')}
    ${check('notify_chat', 'Antwort im Chat ist da')}
  </div>`;
}
