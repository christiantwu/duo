// One process: the web app, its JSON API, and the MCP endpoint for agents.
//
//   /            real list            /demo/...   same app over a sample list
//   /api/...     JSON API             /mcp        MCP (Streamable HTTP, stateless)
//
// It binds to loopback only; `tailscale serve` puts HTTPS in front of it for the tailnet.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Store, TodoError, systemTimeZone } from './store.js';
import { buildMcpServer } from './mcp.js';
import { resetDemo, seedDemo, sampleLock, SAMPLE_PIN } from './seed.js';
import * as webpush from 'web-push';
import { createActivityNotifier, createAskNotifier, createPusher, createReadyNotifier, isPushEndpoint, loadVapidKeys, timerRunningNotification, timerStoppedNotification } from './push.js';
import { createOwnerProof } from './proof.js';
import { checkTimers } from './timers.js';

const PUBLIC_DIR = resolve(fileURLToPath(new URL('../public', import.meta.url)));
export const DESIGNS = ['duo', 'daylight', 'board', 'focus', 'ledger'];
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.apk': 'application/vnd.android.package-archive',
  '.ico': 'image/x-icon',
  '.py': 'text/plain; charset=utf-8',
};

// The app's own files, which the service worker keeps on the device so it opens with no
// connection. Pictures for the design chooser, the install pages for the Android widget and the
// Linux tray icon, and downloads are left out: they are only useful online.
const SHELL_SKIP = /^\/(sw\.js$|previews\/|downloads\/|widget\/|linux\/)/;
let shellMemo = { signature: '', build: null };

/** { version, files }: every file of the app shell, and a version that changes when any of them does. */
export function shellBuild(dir = PUBLIC_DIR) {
  const files = [];
  const walk = (folder, prefix) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(join(folder, entry.name), path);
      else if (!SHELL_SKIP.test(path) && TYPES[extname(entry.name)]) files.push(path);
    }
  };
  walk(dir, '');
  files.sort();
  const stats = [statSync(join(dir, 'sw.js')), ...files.map((path) => statSync(join(dir, path)))];
  const signature = files.join('|') + stats.map((info) => `${info.size}:${info.mtimeMs}`).join('|');
  if (shellMemo.signature !== signature) {
    const hash = createHash('sha256');
    for (const path of ['/sw.js', ...files]) hash.update(path).update(readFileSync(join(dir, path)));
    shellMemo = { signature, build: { version: hash.digest('hex').slice(0, 16), files } };
  }
  return shellMemo.build;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(payload);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new HttpError(413, 'Request too large.');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON.');
  }
}

function cleanActor(value, fallback) {
  const actor = String(value ?? '').replace(/[^\w .:@()/-]/g, '').trim().slice(0, 40);
  return actor || fallback;
}

/** An agent may pick its own name for the log, but never the owner's. */
function agentName(value) {
  const name = cleanActor(value, 'agent');
  return /^(you|me|owner)$/i.test(name) ? 'agent' : name;
}

/** Keep log lines small: long text is cut, nothing else is dropped. */
function summarise(args) {
  const short = (value) => {
    if (typeof value === 'string') return value.length > 120 ? `${value.slice(0, 117)}...` : value;
    if (value && typeof value === 'object' && JSON.stringify(value).length > 400) return `${JSON.stringify(value).slice(0, 397)}...`;
    return value;
  };
  return Object.fromEntries(Object.entries(args).map(([key, value]) => [key, short(value)]));
}

/** The HTTP status for a rule that said no. */
const refusal = (error) => ({ not_found: 404, conflict: 409, locked: 403 })[error.code] ?? 400;

/**
 * Only answer requests addressed to this machine or its tailnet name, and only accept writes
 * that come from our own pages. This stops another website open in a browser on the tailnet
 * from reading or changing the list.
 */
function checkOrigin(req, allowedHosts) {
  const host = String(req.headers.host ?? '').toLowerCase();
  const hostname = host.replace(/:\d+$/, '');
  const ok = hostname === 'localhost' || hostname === '127.0.0.1' || hostname.endsWith('.ts.net') || allowedHosts.includes(hostname);
  if (!ok) throw new HttpError(403, 'This address is not allowed.');
  const origin = req.headers.origin;
  if (origin && req.method !== 'GET' && req.method !== 'HEAD') {
    let originHost = '';
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      /* fall through to the refusal below */
    }
    if (originHost !== host) throw new HttpError(403, 'Cross-site requests are not allowed.');
  }
}

export function createApp(options = {}) {
  const dataDir = options.dataDir ?? process.env.TODO_DATA_DIR ?? join(homedir(), '.local/share/todo');
  const timeZone = options.timeZone ?? process.env.TODO_TZ ?? systemTimeZone();
  const demoOnly = options.demoOnly ?? process.env.TODO_MODE === 'demo';
  const memory = options.memory ?? false;
  const allowedHosts = (options.allowedHosts ?? process.env.TODO_ALLOWED_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  // A managed preview tells us the exact address it is served from; accept that one too.
  try {
    if (process.env.PASEO_PREVIEW_ORIGIN) allowedHosts.push(new URL(process.env.PASEO_PREVIEW_ORIGIN).hostname.toLowerCase());
  } catch { /* ignore a malformed value */ }
  const storeOptions = { timeZone, now: options.now, askGraceSeconds: options.askGraceSeconds };

  const demo = new Store(memory ? ':memory:' : join(dataDir, 'demo.db'), storeOptions);
  if (demo.listTasks({ status: 'all' }).length === 0) seedDemo(demo);
  // A sample list from before there was a PIN gets the sample one, so its locked question can be tried.
  if (!demo.lockRow()) demo.saveLock(sampleLock(), { quiet: true });
  const real = demoOnly ? null : new Store(memory ? ':memory:' : join(dataDir, 'todo.db'), storeOptions);

  // Push notifications, for the real list only. Agent activity is gathered into short bursts.
  let pusher = null;
  // The lock on protected questions (see proof.js): each list has its own PIN, so the sample
  // list's PIN, which is printed on its page, opens nothing on the real one. A PIN being set or
  // changed, and a run of wrong tries, are told to every device that takes notifications,
  // whatever else it has switched off: if it was not you, you want to know.
  const LOCK_NOTICES = {
    set: { title: 'A PIN was set for locked questions', body: 'If that was not you, reset it on the machine that runs your list.' },
    changed: { title: 'The PIN for locked questions was changed', body: 'If that was not you, reset it on the machine that runs your list.' },
    paused: { title: 'Five wrong PIN tries', body: 'Locked questions are paused for 15 minutes. If that was not you, someone else tried to answer one.' },
  };
  const proofs = new Map([[demo, createOwnerProof({ store: demo, cost: options.pinCost })]]);
  if (real) {
    proofs.set(real, createOwnerProof({
      store: real,
      cost: options.pinCost,
      onEvent: (type) => pusher?.notify({ ...LOCK_NOTICES[type], url: '/', tag: 'lock' }).catch(() => {}),
    }));
  }
  /** What a page may know about a list's lock. The sample list also says its PIN while it is still the sample one. */
  const lockOf = (store) => {
    const lock = proofs.get(store).describe();
    if (store === demo) lock.sample_pin = store.lockRow()?.hash === sampleLock().hash ? SAMPLE_PIN : null;
    return lock;
  };
  let notifier = null;
  let readyNotifier = null;
  let askNotifier = null;
  if (real) {
    const configDir = options.configDir ?? process.env.TODO_CONFIG_DIR ?? join(homedir(), '.config/todo');
    const keys = options.pushKeys ?? (memory ? webpush.generateVAPIDKeys() : loadVapidKeys(configDir));
    pusher = createPusher({ store: real, keys, contact: process.env.TODO_PUSH_CONTACT || undefined, send: options.pushSend, log: options.pushLog });
    notifier = createActivityNotifier({ pusher, quietMs: options.pushQuietMs });
    real.onActivity((event) => notifier.record(event));
    // A task that was waiting for another one is hidden until then, so its release is announced.
    readyNotifier = createReadyNotifier({ pusher, quietMs: options.readyQuietMs });
    real.onRelease((event) => readyNotifier.record(event));
    // Questions for you get one notice of their own, however many an agent asks together. The
    // task a question sits on is not announced a second time as "an agent changed a task".
    askNotifier = createAskNotifier({ pusher, store: real, quietMs: options.askQuietMs });
    real.onAsk((event) => {
      if (event.type !== 'asked') return;
      notifier.cover(event.actor, event.task.id);
      askNotifier.record(event);
    });
    // Your timer starting or stopping pins or clears a notification on devices that want it.
    real.onTimer(({ type, entry }) => {
      if (entry.who !== 'you') return;
      const payload = type === 'start' ? timerRunningNotification(entry, timeZone) : timerStoppedNotification(entry);
      pusher.notify(payload, (prefs) => prefs.timer !== false).catch(() => {});
    });
  }

  function deviceLabel(req) {
    const agent = String(req.headers['user-agent'] ?? '');
    const system = /Android/.test(agent) ? 'Android' : /iPhone|iPad/.test(agent) ? 'iOS' : /Windows/.test(agent) ? 'Windows' : /Mac OS X/.test(agent) ? 'Mac' : /Linux/.test(agent) ? 'Linux' : 'a device';
    const browser = /Firefox\//.test(agent) ? 'Firefox' : /Edg\//.test(agent) ? 'Edge' : /Chrome\//.test(agent) ? 'Chrome' : /Safari\//.test(agent) ? 'Safari' : 'browser';
    return `${browser} on ${system}`;
  }

  async function pushApi(req, res, action) {
    if (action === 'key' && req.method === 'GET') return sendJson(res, 200, { publicKey: pusher.publicKey });
    if (req.method !== 'POST') throw new HttpError(404, 'Not found.');
    const body = await readJson(req);
    const endpoint = String(body.endpoint ?? body.subscription?.endpoint ?? '');
    if (!isPushEndpoint(endpoint)) throw new TodoError('That is not a push address this app can deliver to.');
    if (action === 'subscribe') {
      const keys = body.subscription?.keys ?? {};
      if (typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') throw new TodoError('The browser did not supply its notification keys.');
      const saved = real.savePushSubscription({ endpoint, p256dh: keys.p256dh, auth: keys.auth, label: deviceLabel(req), prefs: body.prefs ?? {} });
      return sendJson(res, 200, { subscribed: true, prefs: saved.prefs });
    }
    if (action === 'lookup') {
      const sub = real.getPushSubscription(endpoint);
      return sendJson(res, 200, { subscribed: !!sub, prefs: sub?.prefs ?? null });
    }
    if (action === 'unsubscribe') {
      real.removePushSubscription(endpoint);
      return sendJson(res, 200, { subscribed: false });
    }
    if (action === 'test') {
      const result = await pusher.notifyOne(endpoint, { title: 'Duo', body: 'Notifications are working on this device.', url: '/', tag: 'test' });
      if (result.ok) return sendJson(res, 200, { ok: true });
      return sendJson(res, 502, { error: result.gone ? 'This device is no longer subscribed. Turn notifications on again.' : `The test could not be sent: ${result.reason}.` });
    }
    throw new HttpError(404, 'Not found.');
  }

  // Server-sent events: every open page reloads its list when anyone, you or an agent, changes it.
  const streams = new Map([[demo, new Set()]]);
  if (real) streams.set(real, new Set());
  for (const [store, clients] of streams) {
    store.onChange(() => {
      for (const res of clients) res.write('event: changed\ndata: {}\n\n');
    });
  }
  // Once a minute, look for a timer that was left running (see timers.js).
  const runTimerCheck = async () => {
    const results = [];
    if (real) results.push(await checkTimers(real, pusher));
    results.push(await checkTimers(demo, null));
    return results[0];
  };
  const timerCheck = setInterval(() => runTimerCheck().catch((error) => console.error('timer check failed', error)), 60_000);
  timerCheck.unref();

  const heartbeat = setInterval(() => {
    for (const clients of streams.values()) for (const res of clients) res.write(': ping\n\n');
  }, 25_000);
  heartbeat.unref();

  function stateOf(store, isDemo) {
    return {
      today: store.today(),
      // So a device that is offline overnight can still tell which day it is for you.
      time_zone: timeZone,
      demo: isDemo,
      design: store.getSetting('design'),
      designs: DESIGNS,
      categories: store.categories(),
      tasks: store.listTasks(),
      timer: store.runningTimer('you'),
      review: store.timeToReview('you'),
      // Questions agents have put to you, and whether locked ones can be answered here yet.
      asks: store.ownerAsks(),
      lock: lockOf(store),
    };
  }

  /**
   * Every JSON route, as a plain function of the request: returns [status, body]. The web app
   * calls these one at a time over HTTP; a device that was offline sends a batch of them to
   * /api/sync, and each is run through here exactly as if it had arrived on its own.
   */
  function route({ method, segments, query, body, actor, store, isDemo, base = null, replay = false, verified = false }) {
    const [first, second, third] = segments;

    if (first === 'state' && method === 'GET') return [200, stateOf(store, isDemo)];
    // Questions agents have put to you. Answering one is done here, from your own app, and
    // nowhere else: the agent tools have no way to do it. It is always logged as yours,
    // whatever name the request carries.
    if (first === 'asks') {
      if (!second && method === 'GET') return [200, { asks: store.ownerAsks(), lock: lockOf(store) }];
      if (second && third === 'answer' && method === 'POST') {
        const ask = store.getAsk(second);
        // A locked question is answered live, with the PIN, never from a device's queue. The PIN
        // is checked before this point (see lockedAnswer); `verified` says that it was, for this
        // very answer. Without it the store refuses. An answer to a question that is not locked
        // is never marked verified, whatever was sent with it.
        if (ask.protected && replay) throw new HttpError(400, 'A locked question needs a connection to answer.');
        const answered = store.answerAsk(second, { option: body.option, text: body.text, standing: body.standing === true }, { verified: verified && ask.protected });
        return [200, { ask: store.forOwner(answered), task: store.getTask(answered.task_id, { withActivity: true }) }];
      }
      if (second && third === 'retract' && method === 'POST') {
        const { ask } = store.retractAnswer(second);
        return [200, { ask: store.forOwner(ask), task: store.getTask(ask.task_id, { withActivity: true }) }];
      }
    }
    if (first === 'tasks' && !second) {
      if (method === 'GET') {
        const filter = Object.fromEntries(query);
        if (filter.limit) filter.limit = Number(filter.limit);
        let tasks = store.listTasks(filter);
        if (filter.status === 'done' || filter.status === 'dropped') {
          tasks = tasks.sort((a, b) => (b.completed_at ?? b.updated_at).localeCompare(a.completed_at ?? a.updated_at)).slice(0, 200);
        }
        return [200, { tasks }];
      }
      if (method === 'POST') {
        const { move, ...fields } = body;
        return [201, { task: store.addTask(fields, actor, { move }) }];
      }
    }
    // Back to date order: the tasks showing (one category, or all) trade places among themselves.
    if (first === 'order' && second === 'by-due' && method === 'POST') {
      return [200, { sorted: store.sortByDue({ category: body.category, urgency: body.urgency }) }];
    }
    // Several tasks at once, each waiting for the one before it.
    if (first === 'chains' && !second && method === 'POST') {
      const { titles, after, ...shared } = body;
      return [201, { tasks: store.addChain(titles, shared, actor, { after }) }];
    }
    if (first === 'tasks' && second) {
      if (!third && method === 'GET') return [200, { task: store.getTask(second, { withActivity: true }) }];
      if (!third && method === 'PATCH') {
        // `move`: where to put it in the list, { after, before } naming the task above or below.
        const { comment, move, ...fields } = body;
        const result = store.updateTask(second, fields, actor, { comment, base, move });
        // `released`: tasks that were waiting only for this one and have just come off hold.
        const released = result.released.map((task) => ({ id: task.id, ref: task.ref, title: task.title, status: task.status }));
        return [200, { task: store.getTask(result.task.id, { withActivity: true }), changed: result.changed, moved: !!result.moved, released, activity_id: result.activityId ?? null, overridden: result.overridden ?? {} }];
      }
      // Erase a finished task for good. Needs a connection: it is never queued on a device,
      // so it can never be applied to a task that has changed in the meantime.
      if (!third && method === 'DELETE') return [200, { deleted: store.deleteTask(second, actor) }];
      if (third === 'comments' && method === 'POST') {
        store.addComment(second, body.text, actor);
        return [201, { task: store.getTask(second, { withActivity: true }) }];
      }
    }
    if (first === 'activity' && third === 'revert' && method === 'POST') {
      const result = store.revertActivity(second, actor);
      return [200, { task: store.getTask(result.task.id, { withActivity: true }) }];
    }
    if (first === 'next' && method === 'GET') {
      return [200, { task: store.nextTask({ category: query.get('category') || undefined, owner: query.get('owner') || undefined }) }];
    }
    if (first === 'categories') {
      if (!second && method === 'GET') return [200, { categories: store.categories({ includeArchived: true }) }];
      if (!second && method === 'POST') return [201, { category: store.addCategory(body) }];
      if (second && method === 'PATCH') return [200, { category: store.updateCategory(second, body) }];
    }
    if (first === 'settings' && method === 'PUT') {
      if (body.design !== undefined) {
        if (body.design !== null && !DESIGNS.includes(body.design)) throw new TodoError(`Design must be one of: ${DESIGNS.join(', ')}.`);
        store.setSetting('design', body.design);
      }
      return [200, { design: store.getSetting('design') }];
    }
    // One small answer for the home-screen widget: what you are timing, or else what is next.
    if (first === 'widget' && method === 'GET') {
      const timer = store.runningTimer('you');
      const describe = (task) => {
        const bits = [];
        if (task.category) bits.push(task.category);
        if (task.due_date) bits.push(task.overdue ? 'overdue' : task.due_date === store.today() ? 'due today' : `due ${task.due_date}`);
        return bits.join(' · ');
      };
      const timed = timer ? store.getTask(timer.task_id) : null;
      const next = timer ? null : store.nextTask();
      const counts = store.counts();
      // For the list widget: what is on the list under Now and Soon, in the list's own order.
      // Tasks held back by another task are left out, as they are in the app.
      const list = store.listTasks({ status: 'open' })
        .filter((task) => !task.held && (task.effective_urgency === 'now' || task.effective_urgency === 'soon'))
        .slice(0, 40)
        .map((task) => ({ task_id: task.id, ref: task.ref, title: task.title, group: task.effective_urgency, detail: describe(task), startable: !task.blocked && !task.deferred }));
      return [200, {
        timer: timer ? { task_id: timer.task_id, ref: timer.ref, title: timer.title, seconds: timer.seconds, detail: describe(timed) } : null,
        next: next ? { task_id: next.id, ref: next.ref, title: next.title, detail: describe(next) } : null,
        counts: { now: counts.now, soon: counts.soon, inbox: counts.inbox },
        list,
        // Quick add on the widget understands "#work": these are the names it can match.
        categories: store.categories().map((category) => category.name),
      }];
    }
    if (first === 'timer' && method === 'POST' && !third) {
      if (second === 'start') return [200, { timer: store.startTimer(body.task_id, 'you') }];
      if (second === 'stop') {
        const [stopped] = store.stopTimers({ who: 'you' });
        return [200, { timer: null, stopped: stopped ?? null }];
      }
    }
    if (first === 'tasks' && second && third === 'time' && method === 'POST') {
      store.addTimeEntry(second, { minutes: body.minutes, note: body.note, date: body.date, started_at: body.started_at, ended_at: body.ended_at });
      return [201, { task: store.getTask(second, { withActivity: true }) }];
    }
    if (first === 'time' && second === 'summary' && method === 'GET') return [200, store.timeSummary(query.get('days') ?? 7)];
    if (first === 'time' && second && !third) {
      if (method === 'PATCH') {
        const entry = store.updateTimeEntry(second, { minutes: body.minutes, note: body.note });
        return [200, { task: store.getTask(entry.task_id, { withActivity: true }) }];
      }
      if (method === 'DELETE') {
        const taskId = store.deleteTimeEntry(second);
        return [200, { task: store.getTask(taskId, { withActivity: true }) }];
      }
    }
    if (first === 'reset' && method === 'POST' && isDemo) {
      resetDemo(store);
      return [200, { ok: true }];
    }
    throw new HttpError(404, 'Not found.');
  }

  /** The short record kept of a device's change: enough to tell the device what became of it. */
  function opSummary(op, status, payload) {
    const summary = { id: op.id, status };
    if (payload.error) summary.error = payload.error;
    if (payload.task) summary.task_id = payload.task.id;
    if (payload.tasks) summary.tasks = payload.tasks.map((task) => task.id);
    if (payload.activity_id) summary.activity_id = payload.activity_id;
    if (payload.overridden && Object.keys(payload.overridden).length) summary.overridden = payload.overridden;
    return summary;
  }

  /** Swap a device's stand-in names ("tmp-…") for the tasks they became, in the fields that name tasks. */
  function resolveRefs(store, body) {
    const out = { ...body };
    for (const key of ['after', 'task_id']) if (key in out) out[key] = store.resolveRef(out[key]);
    if (Array.isArray(out.blocked_by)) out.blocked_by = out.blocked_by.map((value) => store.resolveRef(value));
    if (out.move && typeof out.move === 'object') {
      // The task it was put beside may itself have been added offline. One that never arrived
      // is simply not there to be put beside.
      const beside = (value) => { try { return store.resolveRef(value); } catch { return null; } };
      out.move = { after: beside(out.move.after), before: beside(out.move.before) };
    }
    return out;
  }

  /**
   * Apply one change exactly once. `op.id` is the device's own id for it: a second arrival gets
   * the first one's outcome back and changes nothing. With `replay`, the change was made earlier
   * on a device that was offline, so it is applied as made at `op.at`, and where the task has
   * since been changed differently the more recent change wins (see Store.setAside).
   */
  function applyOp(store, isDemo, op, actor, { replay = false } = {}) {
    const id = String(op?.id ?? '');
    if (!/^[\w-]{8,64}$/.test(id)) throw new HttpError(400, 'Each change needs an id.');
    const seen = store.opResult(id);
    if (seen) return { ...seen, duplicate: true };
    const method = String(op.method ?? '').toUpperCase();
    if (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(method)) throw new HttpError(400, 'Only changes can be sent this way.');
    try {
      return store.transaction(() => {
        const url = new URL(String(op.path ?? ''), 'http://local');
        const segments = url.pathname.split('/').filter(Boolean).map((segment) => store.resolveRef(segment));
        if (segments[0] === 'sync' || segments[0] === 'push' || segments[0] === 'events' || segments[0] === 'lock') throw new HttpError(404, 'Not found.');
        // Deleting a task is never kept on a device for later: a delete made before the task
        // changed elsewhere must not be applied to it now.
        if (replay && method === 'DELETE' && segments[0] === 'tasks' && segments.length === 2) {
          throw new HttpError(400, 'Deleting a task needs a connection.');
        }
        const request = { method, segments, query: url.searchParams, body: resolveRefs(store, op.body ?? {}), actor, store, isDemo, replay, base: replay && op.base ? resolveRefs(store, op.base) : null };
        const [status, payload] = replay ? store.withTime(op.at, () => route(request)) : route(request);
        // A task added offline was known to the device by a stand-in name: remember what it became.
        if (segments[0] === 'tasks' && segments.length === 1 && payload.task) store.recordRef(`tmp-${id}`, payload.task.id);
        if (segments[0] === 'chains' && payload.tasks) payload.tasks.forEach((task, index) => store.recordRef(`tmp-${id}-${index}`, task.id));
        const summary = opSummary(op, status, payload);
        store.recordOp(id, summary);
        return { ...summary, payload };
      });
    } catch (error) {
      // Refused for good (a rule says no, or the task is gone): record that, so it is not tried again.
      if (!(error instanceof TodoError) && !(error instanceof HttpError && error.status < 500)) throw error;
      const status = error instanceof HttpError ? error.status : refusal(error);
      const summary = opSummary(op, status, { error: error.message });
      store.recordOp(id, summary);
      return summary;
    }
  }

  /**
   * The PIN, set or changed. This and an answer to a locked question are the only requests that
   * carry a PIN. Both are handled on their own, outside the machinery for changes a device made
   * offline: a PIN is never queued, never replayed, never recorded with a change's id, and a
   * wrong try is counted even though the request it came with is refused.
   */
  function setPin(res, store, body) {
    const proof = proofs.get(store);
    const result = proof.setPin({ pin: body.pin, current: body.current });
    if (!result.ok) return sendJson(res, result.code === 'invalid' ? 400 : 403, { error: result.message, lock: lockOf(store) });
    return sendJson(res, 200, { changed: result.changed, lock: lockOf(store) });
  }

  /** An answer to a locked question: the PIN that came with it is checked, for this answer only. */
  function lockedAnswer(res, store, isDemo, { segments, url, body, actor }) {
    const checked = proofs.get(store).check({ pin: body.pin });
    if (!checked.ok) return sendJson(res, 403, { error: checked.message, lock: lockOf(store) });
    const { pin, ...answer } = body;
    const [status, payload] = route({ method: 'POST', segments, query: url.searchParams, body: answer, actor, store, isDemo, verified: true });
    return sendJson(res, status, { ...payload, lock: lockOf(store) });
  }

  async function api(req, res, store, isDemo, path, url) {
    const method = req.method;
    const actor = cleanActor(req.headers['x-todo-actor'], 'you');
    const segments = path.split('/').filter(Boolean); // after "api"
    const [first, second, third] = segments;

    if (first === 'events' && method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      res.write('retry: 3000\n\n');
      const clients = streams.get(store);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return undefined;
    }
    if (first === 'push' && second && !third && !isDemo && pusher) return pushApi(req, res, second);
    const body = method === 'GET' || method === 'HEAD' ? {} : await readJson(req);
    // Changes made while a device could not reach the server, sent together and in order.
    if (first === 'sync' && !second && method === 'POST') {
      const ops = Array.isArray(body.ops) ? body.ops : null;
      if (!ops || ops.length > 500) throw new HttpError(400, 'Send the changes as a list of at most 500.');
      const results = ops.map((op) => {
        const { payload, ...summary } = applyOp(store, isDemo, op, actor, { replay: true });
        return summary;
      });
      return sendJson(res, 200, { results, state: stateOf(store, isDemo) });
    }
    if (first === 'lock') {
      if (second === 'pin' && !third && method === 'POST') return setPin(res, store, body);
      throw new HttpError(404, 'Not found.');
    }
    // An open locked question takes its PIN here. One already answered or withdrawn goes the
    // ordinary way and is refused there, with nothing compared and nothing counted.
    if (first === 'asks' && second && third === 'answer' && method === 'POST') {
      const ask = store.getAsk(second);
      if (ask.protected && ask.status === 'open') return lockedAnswer(res, store, isDemo, { segments, url, body, actor });
    }
    // A change sent on its own carries the device's id for it, so that if the answer is lost
    // and the device sends it again later with the rest, it is not applied twice.
    const opId = req.headers['x-op-id'];
    if (opId && method !== 'GET') {
      const result = applyOp(store, isDemo, { id: opId, method, path: `${path}${url.search}`, body }, actor);
      if (result.duplicate) return sendJson(res, 409, { error: 'That change was already saved.', duplicate: true });
      if (result.error) return sendJson(res, result.status, { error: result.error });
      return sendJson(res, result.status, result.payload);
    }
    const [status, payload] = route({ method, segments, query: url.searchParams, body, actor, store, isDemo });
    return sendJson(res, status, payload);
  }

  async function mcp(req, res, store, url, mcpOptions = {}) {
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' });
      return res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }));
    }
    const actor = agentName(url.searchParams.get('agent') ?? req.headers['x-agent']);
    const body = await readJson(req);
    // Stateless: a fresh server and transport per request, nothing kept between calls.
    // A script adds ?structured=1 to get each reply as JSON as well as text.
    const structured = /^(1|true|yes)$/i.test(String(url.searchParams.get('structured') ?? req.headers['x-todo-structured'] ?? ''));
    const server = buildMcpServer(store, actor, {
      categories: mcpOptions.categories,
      structured,
      onCall: mcpOptions.log ? (call) => mcpOptions.log({ at: new Date().toISOString(), actor, tool: call.tool, ok: call.ok, args: summarise(call.args) }) : undefined,
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    return transport.handleRequest(req, res, body);
  }

  async function serveStatic(req, res, path, store) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
    let relative = decodeURIComponent(path);
    if (relative === '/' || relative === '') {
      const design = store.getSetting('design');
      relative = '/index.html';
      // Once you have picked a design, the home address opens it directly; /?pick shows the chooser.
      if (design && !new URL(req.url, 'http://x').searchParams.has('pick')) {
        res.writeHead(302, { location: `${design}/`, 'cache-control': 'no-store' });
        return res.end();
      }
    }
    if (relative.endsWith('/')) relative += 'index.html';
    const file = normalize(join(PUBLIC_DIR, relative));
    if (!file.startsWith(PUBLIC_DIR)) throw new HttpError(403, 'Forbidden.');
    let info;
    try {
      info = await stat(file);
    } catch {
      throw new HttpError(404, 'Not found.');
    }
    if (info.isDirectory()) {
      res.writeHead(302, { location: `${path.split('/').pop()}/` });
      return res.end();
    }
    let body = await readFile(file);
    // The service worker is told which files make up the app and their version. A new version
    // changes this file, which is how a device learns there is an update to fetch.
    if (relative === '/sw.js') {
      const build = shellBuild();
      // `shellTag` lets a test pretend a new version was deployed.
      const version = options.shellTag ? `${build.version}-${options.shellTag()}` : build.version;
      body = Buffer.concat([Buffer.from(`const BUILD = ${JSON.stringify({ ...build, version })};\n`), body]);
    }
    // The Linux status bar icon is downloaded and then run on another machine, so the copy that
    // leaves here is told where this list is. Without a public address it keeps its own default.
    if (relative === '/linux/todo-tray.py' && publicUrl) {
      body = Buffer.from(String(body).replace(/^DEFAULT_URL = .*$/m, `DEFAULT_URL = ${JSON.stringify(publicUrl)}`));
    }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
    return res.end(req.method === 'HEAD' ? undefined : body);
  }

  async function handle(req, res) {
    checkOrigin(req, allowedHosts);
    const url = new URL(req.url, 'http://local');
    let path = url.pathname;
    let store = real;
    let isDemo = false;
    if (path === '/demo' || path.startsWith('/demo/')) {
      if (path === '/demo') {
        res.writeHead(302, { location: 'demo/' });
        return res.end();
      }
      path = path.slice('/demo'.length);
      store = demo;
      isDemo = true;
    }
    if (path === '/healthz') return sendJson(res, 200, { ok: true });
    if (!store) {
      // Demo-only mode (used for previews): there is no real list here.
      res.writeHead(302, { location: `/demo${path}${url.search}` });
      return res.end();
    }
    if (path === '/api' || path.startsWith('/api/')) return api(req, res, store, isDemo, path.slice('/api'.length), url);
    if (path === '/mcp') return mcp(req, res, store, url);
    return serveStatic(req, res, path, store);
  }

  const fail = (res, error) => {
    if (res.headersSent) return res.end();
    if (error instanceof TodoError) return sendJson(res, refusal(error), { error: error.message });
    if (error instanceof HttpError) return sendJson(res, error.status, { error: error.message });
    console.error(error);
    return sendJson(res, 500, { error: 'Something went wrong on the server.' });
  };

  // The agent-only door: nothing but the agent tools over the real list, optionally limited to some
  // categories, with every call logged. It has no web app, no raw API, no settings and no sample
  // list, so it is safe to put behind a route for less-trusted agents.
  const agentCategories = options.agentCategories ?? (process.env.TODO_AGENT_CATEGORIES ?? '').split(',').map((c) => c.trim()).filter(Boolean);
  const agentLog = options.agentLog ?? ((entry) => {
    if (memory) return;
    const dir = join(dataDir, 'logs');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(join(dir, 'agent-requests.jsonl'), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  });
  const agentServer = real
    ? createServer((req, res) => {
        (async () => {
          checkOrigin(req, allowedHosts);
          const url = new URL(req.url, 'http://local');
          if (url.pathname === '/healthz') return sendJson(res, 200, { ok: true, categories: agentCategories });
          if (url.pathname !== '/mcp') throw new HttpError(404, 'Not found.');
          return mcp(req, res, real, url, { categories: agentCategories, log: agentLog });
        })().catch((error) => fail(res, error));
      })
    : null;

  // The shortcut door: plain http://<machine>/todo forwards to the app's real address. It serves no
  // data of its own, only a redirect, so it answers whatever name it was reached by.
  const publicUrl = String(options.publicUrl ?? process.env.TODO_PUBLIC_URL ?? '').replace(/\/+$/, '');
  const shortcutServer = createServer((req, res) => {
    const url = new URL(req.url, 'http://local');
    const match = /^\/todo(\/.*)?$/.exec(url.pathname);
    if (match && publicUrl) {
      res.writeHead(302, { location: `${publicUrl}${match[1] ?? '/'}${url.search}`, 'cache-control': 'no-store' });
      return res.end();
    }
    if (url.pathname === '/' && publicUrl) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      // Named after whatever name the browser used to get here, so it suits any machine.
      // Anything that is not a plain host name is ignored rather than put on the page.
      const asked = String(req.headers.host ?? '').split(':')[0];
      const here = /^[a-zA-Z0-9.-]{1,253}$/.test(asked) ? asked : 'this machine';
      return res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${here}</title><body style="font:16px/1.5 system-ui,sans-serif;max-width:480px;margin:48px auto;padding:0 20px;color:#2a251f;background:#f6f1e7"><h1 style="font:500 28px Georgia,serif">${here}</h1><p>Shortcuts on this machine:</p><p><a href="/todo" style="color:#b4532a;font-weight:700">${here}/todo</a> opens the todo list.</p></body>`);
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Nothing here. Try /todo\n');
  });

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (res.headersSent) return res.end();
      if (error instanceof TodoError) return sendJson(res, refusal(error), { error: error.message });
      if (error instanceof HttpError) return sendJson(res, error.status, { error: error.message });
      console.error(error);
      return sendJson(res, 500, { error: 'Something went wrong on the server.' });
    });
  });

  return {
    server,
    agentServer,
    shortcutServer,
    real,
    demo,
    pusher,
    notifier,
    readyNotifier,
    askNotifier,
    runTimerCheck,
    close() {
      clearInterval(heartbeat);
      clearInterval(timerCheck);
      for (const clients of streams.values()) for (const res of clients) res.end();
      server.close();
      server.closeAllConnections?.();
      agentServer?.close();
      agentServer?.closeAllConnections?.();
      shortcutServer.close();
      shortcutServer.closeAllConnections?.();
      real?.close();
      demo.close();
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? process.env.PASEO_PORT ?? 8790);
  const host = process.env.HOST ?? '127.0.0.1';
  const app = createApp();
  app.server.listen(port, host, () => {
    console.log(`todo listening on http://${host}:${port}${app.real ? '' : ' (demo only)'}`);
  });
  if (process.env.TODO_SHORTCUT_PORT && process.env.TODO_PUBLIC_URL) {
    const shortcutPort = Number(process.env.TODO_SHORTCUT_PORT);
    app.shortcutServer.listen(shortcutPort, host, () => {
      console.log(`todo shortcut on http://${host}:${shortcutPort}/todo -> ${process.env.TODO_PUBLIC_URL}`);
    });
  }
  if (process.env.TODO_AGENT_PORT && app.agentServer) {
    const agentPort = Number(process.env.TODO_AGENT_PORT);
    app.agentServer.listen(agentPort, host, () => {
      console.log(`todo agent-only endpoint on http://${host}:${agentPort}/mcp (categories: ${process.env.TODO_AGENT_CATEGORIES || 'all'})`);
    });
  }
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      app.close();
      process.exit(0);
    });
  }
}
