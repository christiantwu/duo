// Notifications for this device: turn them on or off, choose which kinds, send a test.
// They always belong to the real list, whichever list is on screen.
import { esc } from '../shared/core.js';
import { leave } from '../shared/ui.js';

const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

async function call(action, body) {
  let res;
  try {
    res = await fetch(`/api/push/${action}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  } catch {
    throw new Error('Cannot reach the list. Check your connection.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status}).`);
  return data;
}

function keyBytes(base64url) {
  const base64 = (base64url + '='.repeat((4 - (base64url.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
}

/** Keep the service worker installed and current. Safe to call on every page load. */
export function registerWorker() {
  if (!supported) return Promise.resolve(null);
  return navigator.serviceWorker.register('/sw.js').catch(() => null);
}

async function currentSubscription() {
  const registration = await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  return { registration, subscription: await registration.pushManager.getSubscription() };
}

async function readState() {
  if (!supported) return { kind: 'unsupported' };
  if (Notification.permission === 'denied') return { kind: 'blocked' };
  const { subscription } = await currentSubscription();
  if (!subscription) return { kind: 'off' };
  const server = await call('lookup', { endpoint: subscription.endpoint });
  // The browser still holds a subscription the server has forgotten: treat it as off.
  if (!server.subscribed) return { kind: 'off' };
  return { kind: 'on', endpoint: subscription.endpoint, prefs: server.prefs };
}

async function turnOn(prefs = { morning: true, agents: true, asks: true, timer: true, ready: true }) {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error(permission === 'denied' ? 'Notifications were blocked. Allow them for this app in the browser, then try again.' : 'Notifications were not allowed.');
  const { registration, subscription: existing } = await currentSubscription();
  const { publicKey } = await call('key');
  let subscription = existing;
  // A subscription made with an older server key cannot be reused.
  if (subscription && subscription.options?.applicationServerKey) {
    const current = btoa(String.fromCharCode(...new Uint8Array(subscription.options.applicationServerKey))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    if (current !== publicKey) { await subscription.unsubscribe(); subscription = null; }
  }
  subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
  await call('subscribe', { subscription: subscription.toJSON(), prefs });
  return subscription;
}

async function turnOff() {
  const { subscription } = await currentSubscription();
  if (!subscription) return;
  await call('unsubscribe', { endpoint: subscription.endpoint }).catch(() => {});
  await subscription.unsubscribe();
}

export function openNotifications() {
  document.querySelector('.dialog-wrap:not(.is-leaving)')?.remove();
  const wrap = document.createElement('div');
  wrap.className = 'dialog-wrap';
  let state = { kind: 'loading' };
  let message = '';
  let busy = false;

  const body = () => {
    if (state.kind === 'loading') return '<p class="notify-text">Checking…</p>';
    if (state.kind === 'unsupported') return '<p class="notify-text">This browser cannot show notifications. On Android, open the app in Chrome.</p>';
    if (state.kind === 'blocked') {
      return `<p class="notify-text"><b>Notifications are blocked for this app.</b></p>
        <p class="notify-text">On Android: tap the icon at the left of Chrome's address bar, then Permissions, and allow Notifications. If you installed the app, long-press its icon, choose App info, then Notifications. Then open this again.</p>`;
    }
    if (state.kind === 'off') {
      return `<p class="notify-text">Get a notification on this device:</p>
        <ul class="notify-points"><li>each morning at 7:00, with what is in Now</li><li>when an agent needs a decision or an OK from you</li><li>when an agent adds, changes or completes something on your list</li><li>when a task that was waiting for another one becomes ready</li><li>while a timer runs, with Stop and Done buttons</li></ul>
        <div class="notify-actions"><button type="button" class="btn btn-primary btn-big" data-do="on" ${busy ? 'disabled' : ''}>Turn on for this device</button></div>`;
    }
    return `<p class="notify-text"><b>On for this device.</b> Choose what you get:</p>
      <label class="notify-toggle"><input type="checkbox" data-pref="morning" ${state.prefs.morning ? 'checked' : ''}><span>Morning summary at 7:00<small>What needs you and what is in Now, split by category. Skipped when there is nothing to report.</small></span></label>
      <label class="notify-toggle"><input type="checkbox" data-pref="asks" ${state.prefs.asks !== false ? 'checked' : ''}><span>When an agent needs you<small>A question to decide, or work that is ready for your OK. Several at once arrive as one notification. An OK that is not locked can be given from the notification.</small></span></label>
      <label class="notify-toggle"><input type="checkbox" data-pref="agents" ${state.prefs.agents ? 'checked' : ''}><span>When an agent changes my list<small>One notification per burst of changes, not one per change.</small></span></label>
      <label class="notify-toggle"><input type="checkbox" data-pref="ready" ${state.prefs.ready !== false ? 'checked' : ''}><span>When a blocked task becomes ready<small>A task that waits for another one stays off the list. This tells you when it comes back, or when what it waited for was dropped.</small></span></label>
      <label class="notify-toggle"><input type="checkbox" data-pref="timer" ${state.prefs.timer !== false ? 'checked' : ''}><span>While a timer runs<small>A notification that stays put, with Stop and Done buttons. Also a nudge at 90 minutes and a notice if it stops itself at 8 hours.</small></span></label>
      <div class="notify-actions"><button type="button" class="btn" data-do="test" ${busy ? 'disabled' : ''}>Send a test</button><button type="button" class="btn btn-quiet" data-do="off" ${busy ? 'disabled' : ''}>Turn off</button></div>`;
  };
  const draw = () => {
    wrap.innerHTML = `
      <div class="sheet-backdrop" data-close></div>
      <section class="dialog" role="dialog" aria-modal="true" aria-label="Notifications">
        <header class="sheet-head"><span class="sheet-ref">Notifications</span><span class="sheet-state"></span><button type="button" class="icon-btn" data-close aria-label="Close">✕</button></header>
        <div class="notify-body">${body()}${message ? `<p class="notify-message" role="status">${esc(message)}</p>` : ''}</div>
        <p class="theme-note">Set separately on each device. Messages are encrypted before they leave your server.</p>
      </section>`;
  };
  const refresh = async () => {
    try {
      state = await readState();
    } catch (error) {
      state = { kind: 'off' };
      message = error.message;
    }
    draw();
  };
  const run = async (work, done) => {
    busy = true;
    message = '';
    draw();
    try {
      await work();
      message = done;
    } catch (error) {
      message = error.message || 'Something went wrong.';
    }
    busy = false;
    await refresh();
  };

  const close = () => {
    document.removeEventListener('keydown', onKey);
    leave(wrap);
  };
  const onKey = (event) => {
    if (event.key === 'Escape') close();
  };
  wrap.addEventListener('click', (event) => {
    if (event.target.closest('[data-close]')) return close();
    const action = event.target.closest('[data-do]')?.dataset.do;
    if (action === 'on') return run(() => turnOn(), 'Notifications are on. Send a test to check.');
    if (action === 'off') return run(turnOff, 'Notifications are off for this device.');
    if (action === 'test') return run(() => call('test', { endpoint: state.endpoint }), 'Test sent. It should appear within a few seconds.');
    return undefined;
  });
  wrap.addEventListener('change', (event) => {
    const pref = event.target.dataset.pref;
    if (!pref || state.kind !== 'on') return;
    const prefs = { ...state.prefs, [pref]: event.target.checked };
    run(async () => {
      const { subscription } = await currentSubscription();
      await call('subscribe', { subscription: subscription.toJSON(), prefs });
    }, 'Saved.');
  });
  document.addEventListener('keydown', onKey);
  document.body.append(wrap);
  draw();
  refresh();
}
