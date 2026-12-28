// Service worker. It does two jobs:
//   1. keeps the app's own files on this device, so the app opens with no connection at all;
//   2. shows push notifications, handles their buttons, and opens the app when one is tapped.
//
// The server puts a first line above this one: `const BUILD = { version, files }`, the list of
// the app's files and a version that changes whenever any of them does. That changed line is
// what makes the browser install the new worker, which then fetches the new files.
const SHELL = `todo-shell-${BUILD.version}`;
const META = 'todo-meta';
const FILES = new Set(BUILD.files);
const DESIGN = /^\/(duo|daylight|board|focus|ledger)\/$/;

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL);
      // Every file must arrive, or this version is not installed and the old one stays in use.
      await Promise.all(BUILD.files.map(async (path) => {
        const response = await fetch(path, { cache: 'no-cache' });
        if (!response.ok) throw new Error(`could not fetch ${path}`);
        await cache.put(path, response);
      }));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) if (name.startsWith('todo-shell-') && name !== SHELL) await caches.delete(name);
      await self.clients.claim();
    })(),
  );
});

async function fromShell(path) {
  const cache = await caches.open(SHELL);
  return cache.match(path);
}

/** Which design the list was last opened in on this device, so the home address can open it offline. */
async function lastDesign(demo, set) {
  const meta = await caches.open(META);
  const key = `${demo ? '/demo' : ''}/__design`;
  if (set) return meta.put(key, new Response(set));
  const hit = await meta.match(key);
  return hit ? hit.text() : null;
}

async function openPage(event, url, path, demo) {
  const prefix = demo ? '/demo' : '';
  if (path === '/' && !url.searchParams.has('pick')) {
    // The home address forwards to your design. This device remembers which, so it needs no connection.
    const design = await lastDesign(demo);
    if (design) return Response.redirect(`${prefix}/${design}/${url.hash}`, 302);
    try {
      return await fetch(event.request);
    } catch {
      return (await fromShell('/index.html')) ?? Response.error();
    }
  }
  const file = path.endsWith('/') ? `${path}index.html` : path;
  if (!FILES.has(file)) return fetch(event.request);
  if (DESIGN.test(path)) event.waitUntil(lastDesign(demo, DESIGN.exec(path)[1]));
  return (await fromShell(file)) ?? fetch(event.request);
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // The sample list at /demo/ is the same app over other data: one copy of the files serves both.
  const demo = url.pathname === '/demo/' || url.pathname.startsWith('/demo/');
  const path = demo ? url.pathname.slice('/demo'.length) : url.pathname;
  // Data always comes from the server; the page keeps its own copy of the list for offline use.
  if (path.startsWith('/api/') || path === '/mcp' || path === '/healthz' || path === '/sw.js') return;
  if (request.mode === 'navigate') {
    event.respondWith(openPage(event, url, path, demo));
    return;
  }
  if (!FILES.has(path)) return;
  event.respondWith(fromShell(path).then((hit) => hit ?? fetch(request)));
});

const TIMER_TAG = 'timer-running';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function optionsFor(data) {
  return {
    body: data.body || '',
    // The same tag replaces an older notification of that kind instead of stacking up.
    tag: data.tag || undefined,
    renotify: !!data.tag && !data.quiet,
    silent: !!data.quiet,
    // "sticky" notifications stay until dealt with; used while a timer runs.
    requireInteraction: !!data.sticky,
    // Android shows how long ago this was, so a running timer reads "25m" without any updates.
    timestamp: data.startedAt || undefined,
    actions: data.actions || [],
    icon: '/icon-192.png',
    badge: '/badge.png',
    data: { url: data.url || '/', kind: data.kind || '', taskId: data.taskId || null, startedAt: data.startedAt || 0, title: data.title || 'Duo', body: data.body || '', actions: data.actions || [], askId: data.askId || null, option: data.option || '' },
  };
}

async function showTimerStopped(data) {
  const [current] = await self.registration.getNotifications({ tag: TIMER_TAG });
  // Messages can arrive out of order. If a newer timer is already pinned, this "stopped" is
  // about an older one: keep the newer one exactly as it is.
  if (current && current.data && current.data.kind === 'timer-running' && current.data.startedAt > (data.startedAt || 0)) {
    const kept = current.data;
    return self.registration.showNotification(kept.title, optionsFor({ ...kept, tag: TIMER_TAG, sticky: true, quiet: true }));
  }
  await self.registration.showNotification(data.title || 'Timer stopped', optionsFor(data));
  // Say it stopped, briefly, then clear it away.
  await wait(4000);
  for (const note of await self.registration.getNotifications({ tag: TIMER_TAG })) {
    if (note.data && note.data.kind === 'timer-stopped') note.close();
  }
  return undefined;
}

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  event.waitUntil(data.kind === 'timer-stopped' ? showTimerStopped(data) : self.registration.showNotification(data.title || 'Duo', optionsFor(data)));
});

async function send(method, path, body) {
  const response = await fetch(path, { method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  if (!response.ok) throw new Error(`server answered ${response.status}`);
}

async function openApp(target) {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  // Reuse the app if it is already open on the real list; otherwise open it.
  const open = windows.find((client) => {
    const url = new URL(client.url);
    return url.origin === target.origin && !url.pathname.startsWith('/demo/');
  });
  if (open) {
    await open.focus();
    open.postMessage({ type: 'open-task', hash: target.hash });
    return;
  }
  await self.clients.openWindow(target.href);
}

/**
 * Keep a change on this phone for the app to send later: the same queue the app itself uses
 * when it is offline (see public/shared/offline.js). The app sends it the next time it is
 * opened with the server in reach, and the server applies it as made at this moment.
 */
function keepForLater(change) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('todo', 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const tx = request.result.transaction('outbox', 'readwrite');
      const id = self.crypto.randomUUID ? self.crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}-${Math.random().toString(36).slice(2, 12)}`;
      tx.objectStore('outbox').add({ id, at: new Date().toISOString(), base: null, ...change });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    };
  });
}

self.addEventListener('notificationclick', (event) => {
  const note = event.notification;
  const info = note.data || {};
  const target = new URL(info.url || '/', self.location.origin);

  // Stop and Done on the pinned timer act straight from the notification, without opening the app.
  if ((event.action === 'stop' || event.action === 'done') && info.taskId) {
    const change = event.action === 'stop'
      ? { method: 'POST', path: '/timer/stop', body: null, local: { task_id: info.taskId, label: 'Stopping the timer' } }
      : { method: 'PATCH', path: `/tasks/${info.taskId}`, body: { status: 'done' }, local: { label: `Completing “${info.title || 'a task'}”` } };
    event.waitUntil(
      (async () => {
        try {
          await send(change.method, `/api${change.path}`, change.body);
          note.close();
          return;
        } catch { /* no connection: keep it on the phone instead */ }
        try {
          await keepForLater(change);
          note.close();
          await self.registration.showNotification(event.action === 'stop' ? 'Timer stopped' : 'Marked done', { body: 'Saved on this phone. It is sent the next time you open the app with a connection.', tag: 'timer-error', icon: '/icon-192.png', badge: '/badge.png', data: { url: info.url || '/' } });
        } catch {
          // Not even that worked. Keep the timer notification and say why.
          await self.registration.showNotification('Could not reach your list', { body: 'Check your connection and try again. The timer is still running.', tag: 'timer-error', icon: '/icon-192.png', badge: '/badge.png', data: { url: info.url || '/' } });
        }
      })(),
    );
    return;
  }

  // Approve on a question an agent asked: answered straight from the notification. Only a
  // question that is not locked ever carries this button. In the app the answer can still be
  // taken back for a few seconds, as with any answer.
  if (event.action === 'approve' && info.askId && info.option) {
    const change = { method: 'POST', path: `/asks/${info.askId}/answer`, body: { option: info.option }, local: { ask_id: info.askId, label: `Answering “${info.title || 'a question'}”` } };
    const say = (title, body) => self.registration.showNotification(title, { body, tag: 'asks', icon: '/icon-192.png', badge: '/badge.png', data: { url: info.url || '/' } });
    event.waitUntil(
      (async () => {
        let response = null;
        try {
          response = await fetch(`/api${change.path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(change.body) });
        } catch { /* no connection: keep it on the phone instead */ }
        note.close();
        if (response && response.ok) return;
        if (response) {
          // The list said no: it was answered already, or the agent withdrew the question.
          const reason = await response.json().then((data) => data.error).catch(() => '');
          await say('Not answered', reason || 'That question can no longer be answered. Open the app to see why.');
          return;
        }
        try {
          await keepForLater(change);
          await say('Answer saved on this phone', 'It is sent the next time you open the app with a connection.');
        } catch {
          await say('Could not reach your list', 'Your answer was not sent. Open the app to answer when you are back online.');
        }
      })(),
    );
    return;
  }

  note.close();
  event.waitUntil(openApp(target));
});
