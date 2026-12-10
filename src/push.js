// Push notifications to the devices that asked for them (Web Push, which is what Chrome on
// Android uses). The message is encrypted for the device before it leaves this machine, so the
// push service that relays it (Google's, for Chrome) cannot read task titles.
import * as webpush from 'web-push';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Devices hand us the address to deliver to. Only real push services are accepted, so this
// server can never be pointed at an arbitrary address.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/, /^web\.push\.apple\.com$/, /\.push\.apple\.com$/];

export function isPushEndpoint(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && PUSH_HOSTS.some((host) => host.test(url.hostname));
  } catch {
    return false;
  }
}

/** The key pair that identifies this server to push services. Created once, kept private. */
export function loadVapidKeys(configDir) {
  const file = join(configDir, 'vapid.json');
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  const keys = webpush.generateVAPIDKeys();
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(keys, null, 2)}\n`, { mode: 0o600 });
  return keys;
}

/**
 * @param {{store: import('./store.js').Store, keys: {publicKey: string, privateKey: string},
 *   contact?: string, send?: Function, log?: Function}} options
 *   send is replaceable so tests never touch the network.
 */
export function createPusher({ store, keys, contact = 'https://todo.invalid/contact', send = webpush.sendNotification, log = console.error }) {
  const options = { vapidDetails: { subject: contact, publicKey: keys.publicKey, privateKey: keys.privateKey }, TTL: 12 * 3600, urgency: 'normal', timeout: 15000 };

  async function deliver(sub, payload) {
    try {
      await send({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, JSON.stringify(payload), options);
      store.markPushDelivered(sub.endpoint);
      return { ok: true };
    } catch (error) {
      const status = error?.statusCode ?? 0;
      // 404 and 410 mean the device has unsubscribed or been reset; forget it.
      if (status === 404 || status === 410) {
        store.removePushSubscription(sub.endpoint);
        return { ok: false, gone: true, status };
      }
      log(`push to ${sub.label || 'a device'} failed: ${status || error?.code || error?.message}`);
      return { ok: false, gone: false, status, reason: status ? `the push service answered ${status}` : 'the push service could not be reached' };
    }
  }

  return {
    publicKey: keys.publicKey,
    /** Send to every device whose settings pass `wants`. Returns counts. */
    async notify(payload, wants = () => true) {
      const targets = store.pushSubscriptions().filter((sub) => wants(sub.prefs));
      const results = await Promise.all(targets.map((sub) => deliver(sub, payload)));
      return { sent: results.filter((r) => r.ok).length, removed: results.filter((r) => r.gone).length, failed: results.filter((r) => !r.ok && !r.gone).length };
    },
    async notifyOne(endpoint, payload) {
      const sub = store.getPushSubscription(endpoint);
      if (!sub) return { ok: false, reason: 'this device is not subscribed' };
      return deliver(sub, payload);
    },
  };
}

// ---- what gets said ----

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const quote = (title) => `“${title.length > 70 ? `${title.slice(0, 67)}…` : title}”`;

function verb(event) {
  if (event.kind === 'create') return 'added';
  if (event.kind === 'comment') return 'commented on';
  const status = event.changes?.status?.[1];
  if (status === 'done') return 'completed';
  if (status === 'waiting') return 'parked as waiting';
  if (status === 'dropped') return 'dropped';
  if (event.changes?.urgency?.[1] === 'now') return 'moved into Now';
  return 'updated';
}

/** One notification for everything one agent did in a short burst. */
export function describeAgentActivity(actor, events) {
  if (events.length === 1) {
    const [event] = events;
    const detail = event.text ? `: ${event.text.length > 140 ? `${event.text.slice(0, 137)}…` : event.text}` : '';
    return { title: `${actor} ${verb(event)} a task`, body: `${quote(event.task.title)}${detail}`, url: `/#${event.task.ref}`, tag: `agent:${actor}` };
  }
  const counts = new Map();
  for (const event of events) counts.set(verb(event), (counts.get(verb(event)) ?? 0) + 1);
  const tasks = [...new Map(events.map((event) => [event.task.id, event.task])).values()];
  const summary = [...counts].map(([what, n]) => `${what} ${n}`).join(', ');
  const names = tasks.slice(0, 3).map((task) => quote(task.title)).join(', ');
  return {
    title: `${actor} made ${plural(events.length, 'change')}`,
    body: `${summary[0].toUpperCase()}${summary.slice(1)}. ${names}${tasks.length > 3 ? ` and ${tasks.length - 3} more` : ''}`,
    url: tasks.length === 1 ? `/#${tasks[0].ref}` : '/',
    tag: `agent:${actor}`,
  };
}

/**
 * Collects what agents do and sends one notification per agent once it has been quiet for a
 * moment, so an agent sorting twenty tasks produces one notification, not twenty.
 */
export function createActivityNotifier({ pusher, quietMs = 45_000, maxWaitMs = 180_000 }) {
  const pending = new Map(); // actor -> { events, timer, first }

  async function flush(actor) {
    const batch = pending.get(actor);
    if (!batch) return null;
    clearTimeout(batch.timer);
    pending.delete(actor);
    return pusher.notify(describeAgentActivity(actor, batch.events), (prefs) => prefs.agents);
  }

  return {
    record(event) {
      if (event.actor === 'you') return; // your own changes are not news to you
      const batch = pending.get(event.actor) ?? { events: [], first: Date.now(), timer: null };
      batch.events.push(event);
      clearTimeout(batch.timer);
      const wait = Math.max(0, Math.min(quietMs, batch.first + maxWaitMs - Date.now()));
      batch.timer = setTimeout(() => flush(event.actor).catch(() => {}), wait);
      batch.timer.unref?.();
      pending.set(event.actor, batch);
    },
    flush,
    flushAll: () => Promise.all([...pending.keys()].map(flush)),
  };
}

/** The morning summary as a notification, or null when there is nothing worth a buzz. */
export function buildMorningNotification(store) {
  const today = store.today();
  // Tasks still waiting for another task stay out, unless they are due: a deadline always shows.
  const now = store.listTasks({ status: 'open', urgency: 'now' }).filter((task) => !task.deferred && !task.held);
  const waitingDue = store.listTasks({ status: 'waiting' }).filter((task) => task.due_date && task.due_date <= today);
  const inbox = store.counts().inbox;
  // Tasks that came off hold since yesterday morning, so none reappears unannounced.
  const ready = store.recentlyReady(24);
  if (!now.length && !waitingDue.length && !inbox && !ready.length) return null;
  const perCategory = store.categories()
    .map((category) => [category.name, now.filter((task) => task.category_id === category.id).length])
    .filter(([, n]) => n > 0)
    .map(([name, n]) => `${n} ${name}`);
  const lines = [];
  if (now.length) lines.push(now.slice(0, 4).map((task) => task.title).join(' · ') + (now.length > 4 ? ` · and ${now.length - 4} more` : ''));
  const extras = [];
  if (waitingDue.length) extras.push(`${plural(waitingDue.length, 'waiting item')} due`);
  if (inbox) extras.push(`${inbox} in the Inbox to sort`);
  if (extras.length) lines.push(extras.join(' · '));
  if (ready.length) lines.push(`Newly ready: ${ready.slice(0, 3).map((task) => task.title).join(' · ')}${ready.length > 3 ? ` · and ${ready.length - 3} more` : ''}`);
  return {
    title: now.length ? `Today: ${now.length} in Now${perCategory.length ? ` (${perCategory.join(', ')})` : ''}` : 'Nothing in Now today',
    body: lines.join('\n'),
    url: '/',
    tag: 'morning',
  };
}

// ---- tasks that stopped waiting for another task ----

/**
 * What to say when tasks come off hold. Finishing a blocker makes its tasks ready; dropping one
 * sends them back to the Inbox for a look. Returns zero, one or two notifications.
 */
export function describeReleases(events) {
  const out = [];
  const collect = (reason, wanted) => {
    const pairs = events.filter((event) => event.reason === reason).flatMap((event) => event.released.filter(wanted).map((task) => ({ task, blocker: event.blocker })));
    return [...new Map(pairs.map((pair) => [pair.task.id, pair])).values()];
  };
  const names = (pairs) => `${pairs.slice(0, 3).map((pair) => quote(pair.task.title)).join(', ')}${pairs.length > 3 ? ` and ${pairs.length - 3} more` : ''}`;
  const ready = collect('done', (task) => task.status === 'open');
  if (ready.length === 1) {
    out.push({ title: `Ready now: ${clip(ready[0].task.title)}`, body: `${quote(ready[0].blocker.title)} is done.`, url: `/#${ready[0].task.ref}`, tag: 'ready' });
  } else if (ready.length) {
    out.push({ title: `${ready.length} tasks are ready`, body: names(ready), url: '/', tag: 'ready' });
  }
  const check = collect('dropped', (task) => task.status === 'inbox');
  if (check.length === 1) {
    out.push({ title: `Back in the Inbox: ${clip(check[0].task.title)}`, body: `It was waiting for ${quote(check[0].blocker.title)}, which was dropped. Check whether it is still needed.`, url: `/#${check[0].task.ref}`, tag: 'ready-check' });
  } else if (check.length) {
    out.push({ title: `${check.length} tasks are back in the Inbox`, body: `What they were waiting for was dropped. ${names(check)}`, url: '/', tag: 'ready-check' });
  }
  return out;
}

/** Gathers releases for a moment, so finishing several blockers in a row sends one notification. */
export function createReadyNotifier({ pusher, quietMs = 4000 }) {
  let events = [];
  let timer = null;
  async function flush() {
    clearTimeout(timer);
    timer = null;
    const batch = events;
    events = [];
    return Promise.all(describeReleases(batch).map((payload) => pusher.notify(payload, (prefs) => prefs.ready !== false)));
  }
  return {
    record(event) {
      events.push(event);
      clearTimeout(timer);
      timer = setTimeout(() => flush().catch(() => {}), quietMs);
      timer.unref?.();
    },
    flush,
  };
}

// ---- the pinned timer notification ----

const clip = (title) => (title.length > 80 ? `${title.slice(0, 77)}…` : title);

/**
 * Shown for as long as your timer runs: the task, when it started, and Stop and Done buttons.
 * It stays until the timer stops, makes no sound, and replaces itself when the timer moves to
 * another task.
 */
export function timerRunningNotification(entry, timeZone) {
  const started = new Date(entry.started_at);
  const clock = started.toLocaleTimeString('en-US', { timeZone, hour: 'numeric', minute: '2-digit' });
  return {
    kind: 'timer-running',
    title: clip(entry.title),
    body: `Timer running since ${clock}`,
    tag: 'timer-running',
    url: `/#${entry.ref}`,
    taskId: entry.task_id,
    startedAt: started.getTime(),
    sticky: true,
    quiet: true,
    actions: [{ action: 'stop', title: 'Stop' }, { action: 'done', title: 'Done' }],
  };
}

/** Replaces the pinned notification briefly, then the device clears it. */
export function timerStoppedNotification(entry) {
  const minutes = Math.round(entry.seconds / 60);
  const length = entry.discarded ? 'under five seconds, not recorded' : minutes < 1 ? 'under a minute' : minutes >= 60 ? `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ''}` : `${minutes}m`;
  return {
    kind: 'timer-stopped',
    title: 'Timer stopped',
    body: `${length} on “${clip(entry.title)}”`,
    tag: 'timer-running',
    url: `/#${entry.ref}`,
    taskId: entry.task_id,
    startedAt: Date.parse(entry.started_at),
    quiet: true,
  };
}
