// Notifications: who gets what, what it says, and that nothing leaks to the wrong place.
// A fake sender stands in for the push service, so no test touches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Store, addDays } from '../src/store.js';
import { buildMorningNotification, createActivityNotifier, createPusher, describeAgentActivity, isPushEndpoint, loadVapidKeys, timerRunningNotification } from '../src/push.js';
import { createApp } from '../src/server.js';

const NOW = new Date('2026-11-26T18:00:00Z');
const KEYS = { publicKey: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U', privateKey: 'UUxI4O8-FbRouAevSmBQ6o18hgE4nSG3qwvJTfKc-ls' };
const phone = (n = 1) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`, p256dh: 'p256dh-key', auth: 'auth-key' });
const tick = (ms = 30) => new Promise((done) => setTimeout(done, ms));

function fakeSender() {
  const sent = [];
  const send = async (subscription, payload, options) => {
    if (subscription.endpoint.endsWith('device-gone')) throw Object.assign(new Error('gone'), { statusCode: 410 });
    if (subscription.endpoint.endsWith('device-down')) throw Object.assign(new Error('boom'), { statusCode: 500 });
    sent.push({ endpoint: subscription.endpoint, keys: subscription.keys, payload: JSON.parse(payload), options });
  };
  return { sent, send };
}

test('only real push services are accepted as delivery addresses', () => {
  assert.equal(isPushEndpoint('https://fcm.googleapis.com/fcm/send/abc'), true);
  assert.equal(isPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/abc'), true);
  for (const bad of ['http://fcm.googleapis.com/fcm/send/abc', 'https://127.0.0.1:8790/api/reset', 'https://evil.example/fcm.googleapis.com', 'https://fcm.googleapis.com.evil.example/x', 'not a url', '']) {
    assert.equal(isPushEndpoint(bad), false, bad);
  }
});

test('the server key pair is created once and kept private', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'todo-vapid-')), 'config');
  const first = loadVapidKeys(dir);
  assert.ok(first.publicKey.length > 80 && first.privateKey.length > 40);
  assert.deepEqual(loadVapidKeys(dir), first);
  assert.equal(statSync(join(dir, 'vapid.json')).mode & 0o077, 0, 'key file must not be readable by others');
});

test('devices are remembered with their choices, updated in place and forgotten on request', () => {
  const store = new Store(':memory:', { now: () => NOW });
  assert.deepEqual(store.savePushSubscription(phone()).prefs, { morning: true, agents: true, timer: true, ready: true, asks: true });
  store.savePushSubscription({ ...phone(), prefs: { morning: false } });
  assert.equal(store.pushSubscriptions().length, 1);
  assert.deepEqual(store.getPushSubscription(phone().endpoint).prefs, { morning: false, agents: true, timer: true, ready: true, asks: true });
  assert.equal(store.removePushSubscription(phone().endpoint), true);
  assert.equal(store.pushSubscriptions().length, 0);
});

test('sending respects each device\'s choices, forgets dead devices and survives a failing one', async () => {
  const store = new Store(':memory:', { now: () => NOW });
  store.savePushSubscription(phone(1));
  store.savePushSubscription({ ...phone(2), prefs: { agents: false } });
  store.savePushSubscription({ ...phone('gone') });
  store.savePushSubscription({ ...phone('down') });
  const { sent, send } = fakeSender();
  const pusher = createPusher({ store, keys: KEYS, send, log: () => {} });
  const result = await pusher.notify({ title: 'Hello', body: 'World' }, (prefs) => prefs.agents);
  assert.deepEqual(result, { sent: 1, removed: 1, failed: 1 });
  assert.deepEqual(sent.map((s) => s.endpoint), [phone(1).endpoint]);
  assert.deepEqual(sent[0].payload, { title: 'Hello', body: 'World' });
  assert.deepEqual(sent[0].keys, { p256dh: 'p256dh-key', auth: 'auth-key' });
  assert.equal(sent[0].options.vapidDetails.publicKey, KEYS.publicKey);
  assert.doesNotMatch(sent[0].options.vapidDetails.subject, /@|aibook|ts\.net/, 'no personal contact details go to the push service');
  assert.deepEqual(store.pushSubscriptions().map((s) => s.endpoint.split('/').pop()), ['device-1', 'device-2', 'device-down']);
  assert.ok(store.getPushSubscription(phone(1).endpoint).last_ok_at);
});

test('agent activity reads naturally, for one change and for a burst', () => {
  const task = (id, title) => ({ id, ref: `T-${id}`, title });
  assert.deepEqual(describeAgentActivity('claude (dev)', [{ kind: 'update', task: task(3, 'Approve Friday payroll'), changes: { status: ['open', 'done'] }, text: 'Submitted in Gusto' }]), {
    title: 'claude (dev) completed a task', body: '“Approve Friday payroll”: Submitted in Gusto', url: '/#T-3', tag: 'agent:claude (dev)',
  });
  assert.equal(describeAgentActivity('codex', [{ kind: 'update', task: task(4, 'Call the bank'), changes: { urgency: ['later', 'now'] }, text: '' }]).title, 'codex moved into Now a task');
  const burst = describeAgentActivity('claude (dev)', [
    { kind: 'create', task: task(10, 'Order gloves'), changes: null, text: '' },
    { kind: 'update', task: task(11, 'Renew license'), changes: { category: [null, 'Work'], urgency: [null, 'soon'] }, text: '' },
    { kind: 'update', task: task(12, 'Tire quotes'), changes: { status: ['open', 'done'] }, text: '' },
    { kind: 'comment', task: task(12, 'Tire quotes'), changes: null, text: 'Third quote in' },
    { kind: 'update', task: task(13, 'Fuel cards'), changes: { urgency: ['later', 'someday'] }, text: '' },
    { kind: 'update', task: task(14, 'Capability statement'), changes: { urgency: ['later', 'soon'] }, text: '' },
  ]);
  assert.equal(burst.title, 'claude (dev) made 6 changes');
  assert.equal(burst.body, 'Added 1, updated 3, completed 1, commented on 1. “Order gloves”, “Renew license”, “Tire quotes” and 2 more');
  assert.equal(burst.url, '/');
});

test('a burst of agent changes becomes one notification, and your own changes none', async () => {
  const store = new Store(':memory:', { now: () => NOW });
  store.savePushSubscription(phone(1));
  store.savePushSubscription({ ...phone(2), prefs: { agents: false } });
  const { sent, send } = fakeSender();
  const notifier = createActivityNotifier({ pusher: createPusher({ store, keys: KEYS, send }), quietMs: 20 });
  store.onActivity((event) => notifier.record(event));

  const mine = store.addTask({ title: 'My own task', category: 'Work', urgency: 'soon' });
  store.updateTask(mine.id, { urgency: 'now' });
  await tick(60);
  assert.equal(sent.length, 0, 'nothing is sent for changes you make yourself');

  const a = store.addTask({ title: 'Order gloves', category: 'Work', urgency: 'soon' }, 'claude (dev)');
  store.addComment(a.id, 'Supplier has them in stock', 'claude (dev)');
  store.updateTask(mine.id, { status: 'done' }, 'claude (dev)');
  store.addComment(mine.id, 'Different agent', 'codex');
  assert.equal(sent.length, 0, 'held back while the agent is still working');
  await tick(80);
  assert.equal(sent.length, 2, 'one per agent');
  const byTitle = Object.fromEntries(sent.map((s) => [s.payload.title, s]));
  assert.ok(byTitle['claude (dev) made 3 changes']);
  assert.equal(byTitle['codex commented on a task'].payload.body, '“My own task”: Different agent');
  assert.ok(sent.every((s) => s.endpoint === phone(1).endpoint), 'the device that turned agent news off gets none');
});

test('the morning notification summarises Now, and stays quiet when there is nothing to say', () => {
  const store = new Store(':memory:', { now: () => NOW });
  assert.equal(buildMorningNotification(store), null);
  const today = store.today();
  store.addTask({ title: 'Approve payroll', category: 'Work', urgency: 'soon', due_date: addDays(today, -1) });
  store.addTask({ title: 'Call the bank', category: 'Work', urgency: 'now' });
  store.addTask({ title: 'Pick up prescription', category: 'Personal', urgency: 'now' });
  store.addTask({ title: 'Not yet', category: 'Work', urgency: 'now', not_before: addDays(today, 3) });
  store.addTask({ title: 'COI', category: 'Work', urgency: 'soon', waiting_on: 'broker', due_date: today });
  store.addTask({ title: 'Unsorted' });
  assert.deepEqual(buildMorningNotification(store), {
    title: 'Today: 3 in Now (2 Work, 1 Personal)',
    body: 'Approve payroll · Call the bank · Pick up prescription\n1 waiting item due · 1 in the Inbox to sort',
    url: '/',
    tag: 'morning',
  });
});

test('over HTTP: a device subscribes, sets its choices, gets a test and an agent notification, then leaves', async () => {
  const { sent, send } = fakeSender();
  const app = createApp({ memory: true, pushSend: send, pushQuietMs: 15, pushLog: () => {}, agentCategories: [], agentLog: () => {} });
  await new Promise((done) => app.server.listen(0, '127.0.0.1', done));
  await new Promise((done) => app.agentServer.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = async (path, body) => {
    const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (Linux; Android 16) Chrome/140.0 Mobile' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  try {
    const key = await (await fetch(`${base}/api/push/key`)).json();
    assert.ok(key.publicKey.length > 80);
    assert.equal(Object.keys(key).join(), 'publicKey', 'the private key is never served');

    const subscription = { endpoint: phone(1).endpoint, keys: { p256dh: 'p', auth: 'a' } };
    assert.equal((await post('/api/push/subscribe', { subscription: { endpoint: 'https://127.0.0.1/x', keys: subscription.keys } })).status, 400);
    assert.equal((await post('/api/push/subscribe', { subscription: { endpoint: subscription.endpoint } })).status, 400);
    assert.deepEqual((await post('/api/push/subscribe', { subscription })).body, { subscribed: true, prefs: { morning: true, agents: true, timer: true, ready: true, asks: true } });
    assert.equal(app.real.pushSubscriptions()[0].label, 'Chrome on Android');
    assert.deepEqual((await post('/api/push/subscribe', { subscription, prefs: { morning: false, agents: true } })).body.prefs, { morning: false, agents: true, timer: true, ready: true, asks: true });
    assert.deepEqual((await post('/api/push/lookup', { endpoint: subscription.endpoint })).body, { subscribed: true, prefs: { morning: false, agents: true, timer: true, ready: true, asks: true } });
    assert.deepEqual((await post('/api/push/lookup', { endpoint: phone(9).endpoint })).body, { subscribed: false, prefs: null });

    assert.equal((await post('/api/push/test', { endpoint: subscription.endpoint })).status, 200);
    assert.equal(sent.at(-1).payload.body, 'Notifications are working on this device.');
    assert.equal((await post('/api/push/test', { endpoint: phone(9).endpoint })).status, 502);

    // An agent working through the agent-only door triggers a notification to the phone.
    const client = new Client({ name: 'test-client', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${app.agentServer.address().port}/mcp?agent=claude%20(dev)`)));
    await client.callTool({ name: 'add_task', arguments: { title: 'Book the lift', category: 'Work', urgency: 'now' } });
    await client.close();
    await tick(80);
    assert.deepEqual(sent.at(-1).payload, { title: 'claude (dev) added a task', body: '“Book the lift”', url: '/#T-1', tag: 'agent:claude (dev)' });

    // Adding from the app itself (you) does not notify.
    const before = sent.length;
    await post('/api/tasks', { title: 'Added by me' });
    await tick(60);
    assert.equal(sent.length, before);

    assert.equal((await post('/demo/api/push/subscribe', { subscription })).status, 404, 'the sample list has no notifications of its own');
    assert.deepEqual((await post('/api/push/unsubscribe', { endpoint: subscription.endpoint })).body, { subscribed: false });
    assert.equal(app.real.pushSubscriptions().length, 0);
  } finally {
    app.close();
  }
});

test('the service worker shows what it is sent, and a tap opens the app at the task', async () => {
  const handlers = {};
  const shown = [];
  const opened = [];
  const posted = [];
  let windows = [];
  const self = {
    location: { origin: 'https://todo.example.ts.net:8790' },
    addEventListener: (name, fn) => { handlers[name] = fn; },
    skipWaiting: () => {},
    registration: { showNotification: async (title, options) => { shown.push({ title, options }); } },
    clients: { claim: async () => {}, matchAll: async () => windows, openWindow: async (url) => { opened.push(url); } },
  };
  vm.runInNewContext(`const BUILD = { version: 'test', files: [] };\n${readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8')}`, { self, URL });
  const run = async (name, event) => { let pending; handlers[name]({ ...event, waitUntil: (p) => { pending = p; } }); await pending; };

  await run('push', { data: { json: () => ({ title: 'claude (dev) completed a task', body: '“Approve payroll”', url: '/#T-3', tag: 'agent:claude (dev)' }) } });
  assert.equal(shown[0].title, 'claude (dev) completed a task');
  assert.equal(shown[0].options.body, '“Approve payroll”');
  assert.equal(shown[0].options.tag, 'agent:claude (dev)');
  assert.equal(shown[0].options.data.url, '/#T-3');
  await run('push', { data: { json: () => { throw new Error('not json'); }, text: () => 'plain words' } });
  assert.equal(shown[1].title, 'Duo');
  assert.equal(shown[1].options.body, 'plain words');

  const notification = { data: { url: '/#T-3' }, close: () => {} };
  await run('notificationclick', { notification });
  assert.deepEqual(opened, ['https://todo.example.ts.net:8790/#T-3'], 'opens the app when it is closed');

  windows = [
    { url: 'https://todo.example.ts.net:8790/demo/duo/', focus: async () => { throw new Error('must not reuse the sample list'); }, postMessage: () => {} },
    { url: 'https://todo.example.ts.net:8790/duo/', focus: async () => {}, postMessage: (message) => posted.push(message) },
  ];
  await run('notificationclick', { notification });
  assert.equal(opened.length, 1, 'reuses the open app instead of opening another');
  assert.equal(posted.length, 1);
  assert.equal(posted[0].type, 'open-task');
  assert.equal(posted[0].hash, '#T-3');
});

test('a real message is encrypted and signed before it leaves, with nothing readable in it', async () => {
  const webpush = await import('web-push');
  const { createECDH, randomBytes } = await import('node:crypto');
  // A device's keys, as a real browser would supply them.
  const device = createECDH('prime256v1');
  device.generateKeys();
  const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc123', keys: { p256dh: device.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') } };
  let captured;
  const store = new Store(':memory:', { now: () => NOW });
  store.savePushSubscription({ endpoint: subscription.endpoint, ...subscription.keys });
  const keys = webpush.generateVAPIDKeys();
  const pusher = createPusher({ store, keys, send: async (sub, payload, options) => { captured = webpush.generateRequestDetails(sub, payload, options); } });
  const result = await pusher.notifyOne(subscription.endpoint, { title: 'Secret task title', body: 'Private details' });
  assert.equal(result.ok, true);
  assert.equal(captured.endpoint, subscription.endpoint);
  assert.equal(captured.headers['Content-Encoding'], 'aes128gcm');
  assert.match(captured.headers.Authorization, /^vapid t=.+, k=.+/);
  assert.ok(Number(captured.headers.TTL) > 0);
  assert.ok(Buffer.isBuffer(captured.body) && captured.body.length > 50);
  assert.equal(captured.body.includes('Secret task title'), false, 'the title must not be readable by the relay');
  assert.equal(captured.body.includes('Private details'), false);
});

// ---- the pinned timer notification ----

test('starting your timer pins a notification with Stop and Done; stopping it sends the clearing one', async () => {
  let now = Date.parse('2026-11-27T22:15:00Z'); // 2:15 PM in Los Angeles
  const { sent, send } = fakeSender();
  const app = createApp({ memory: true, now: () => new Date(now), pushSend: send, pushLog: () => {} });
  const store = app.real;
  try {
    store.savePushSubscription(phone(1));
    store.savePushSubscription({ ...phone(2), prefs: { timer: false } });
    const a = store.addTask({ title: 'Write the bid', category: 'Work', urgency: 'now' });
    const b = store.addTask({ title: 'Call the bank', category: 'Work', urgency: 'soon' });

    store.startTimer(a.id);
    await tick();
    assert.equal(sent.length, 1, 'only the device with timer notifications on');
    assert.equal(sent[0].endpoint, phone(1).endpoint);
    assert.deepEqual(sent[0].payload, {
      kind: 'timer-running', title: 'Write the bid', body: 'Timer running since 2:15 PM', tag: 'timer-running', url: '/#T-1', taskId: 1,
      startedAt: now, sticky: true, quiet: true, actions: [{ action: 'stop', title: 'Stop' }, { action: 'done', title: 'Done' }],
    });

    // Moving to another task sends one message, for the new task, not a "stopped" for the old.
    now += 20 * 60000;
    store.startTimer(b.id);
    await tick();
    assert.equal(sent.length, 2);
    assert.deepEqual([sent[1].payload.kind, sent[1].payload.title, sent[1].payload.taskId], ['timer-running', 'Call the bank', 2]);

    now += 25 * 60000;
    store.stopTimers({ who: 'you' });
    await tick();
    assert.deepEqual(sent[2].payload, { kind: 'timer-stopped', title: 'Timer stopped', body: '25m on “Call the bank”', tag: 'timer-running', url: '/#T-2', taskId: 2, startedAt: now - 25 * 60000, quiet: true });

    // Completing the task being timed also clears it.
    store.startTimer(a.id);
    now += 61 * 60000;
    store.updateTask(a.id, { status: 'done' });
    await tick();
    assert.deepEqual([sent.at(-1).payload.kind, sent.at(-1).payload.body], ['timer-stopped', '1h 1m on “Write the bid”']);

    // An agent logging its own time is not your timer and pins nothing.
    const before = sent.length;
    store.addTimeEntry(b.id, { minutes: 10, who: 'claude (dev)', source: 'agent' });
    await tick();
    assert.equal(sent.length, before);
  } finally {
    app.close();
  }
});

function loadWorker({ fetchImpl, storage = false } = {}) {
  const handlers = {};
  const shown = []; // every showNotification call
  let live = []; // notifications currently on screen
  const opened = [];
  const requests = [];
  const self = {
    location: { origin: 'https://todo.example.ts.net:8790' },
    addEventListener: (name, fn) => { handlers[name] = fn; },
    skipWaiting: () => {},
    registration: {
      showNotification: async (title, options) => {
        const note = { title, ...options, close() { live = live.filter((n) => n !== note); } };
        shown.push(note);
        live = live.filter((n) => !options.tag || n.tag !== options.tag);
        live.push(note);
      },
      getNotifications: async ({ tag } = {}) => live.filter((n) => !tag || n.tag === tag),
    },
    clients: { claim: async () => {}, matchAll: async () => [], openWindow: async (url) => { opened.push(url); } },
  };
  const fetch = fetchImpl ?? (async (path, init) => { requests.push({ path, method: init.method, body: init.body ? JSON.parse(init.body) : null }); return { ok: true, status: 200 }; });
  // The server puts the list of app files above the worker's own code; here it is an empty one.
  const source = `const BUILD = { version: 'test', files: [] };\n${readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8')}`;
  // A stand-in for the browser's database, just enough for the worker to add to its queue.
  const kept = [];
  const indexedDB = {
    open() {
      const request = {};
      const db = { objectStoreNames: { contains: () => true }, transaction: () => { const tx = { objectStore: () => ({ add: (value) => kept.push(value) }) }; setTimeout(() => tx.oncomplete(), 1); return tx; } };
      setTimeout(() => { request.result = db; request.onsuccess(); }, 1);
      return request;
    },
  };
  self.crypto = globalThis.crypto;
  vm.runInNewContext(source, { self, URL, fetch, setTimeout: (fn) => setTimeout(fn, 5), ...(storage ? { indexedDB } : {}) });
  const run = async (name, event) => { let pending; handlers[name]({ ...event, waitUntil: (p) => { pending = p; } }); await pending; };
  const push = (payload) => run('push', { data: { json: () => payload } });
  return { run, push, shown, opened, requests, kept, liveNotes: () => live };
}

test('on the phone: the timer notification stays put, shows elapsed time, and its buttons work without opening the app', async () => {
  const store = new Store(':memory:', { now: () => new Date('2026-11-27T22:15:00Z') });
  const task = store.addTask({ title: 'Write the bid', category: 'Work', urgency: 'now' });
  const running = timerRunningNotification({ ...store.startTimer(task.id) }, 'America/Los_Angeles');
  const worker = loadWorker();

  await worker.push(running);
  const [note] = worker.liveNotes();
  assert.equal(note.title, 'Write the bid');
  assert.equal(note.requireInteraction, true, 'it must not time out on its own');
  assert.equal(note.silent, true);
  assert.equal(note.timestamp, running.startedAt, 'Android counts up from the start time');
  assert.deepEqual(note.actions.map((a) => a.action), ['stop', 'done']);

  await worker.run('notificationclick', { action: 'stop', notification: note });
  assert.deepEqual(worker.requests.map((r) => [r.method, r.path]), [['POST', '/api/timer/stop']]);
  assert.equal(worker.liveNotes().length, 0, 'cleared once the server confirms');
  assert.equal(worker.opened.length, 0, 'the app is not opened for a button press');

  await worker.push(running);
  await worker.run('notificationclick', { action: 'done', notification: worker.liveNotes()[0] });
  assert.equal(worker.requests.at(-1).path, '/api/tasks/1');
  assert.equal(worker.requests.at(-1).method, 'PATCH');
  assert.equal(worker.requests.at(-1).body.status, 'done');

  // Tapping the body, not a button, opens the task.
  await worker.push(running);
  await worker.run('notificationclick', { action: '', notification: worker.liveNotes()[0] });
  assert.deepEqual(worker.opened, ['https://todo.example.ts.net:8790/#T-1']);
});

test('on the phone: with no connection, Stop and Done are kept on the phone to send later', async () => {
  const worker = loadWorker({ storage: true, fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });
  const running = { kind: 'timer-running', title: 'Write the bid', body: 'Timer running since 2:15 PM', tag: 'timer-running', url: '/#T-7', taskId: 7, startedAt: 1000, sticky: true, quiet: true, actions: [{ action: 'stop', title: 'Stop' }, { action: 'done', title: 'Done' }] };
  await worker.push(running);
  const before = Date.now();
  await worker.run('notificationclick', { action: 'stop', notification: worker.liveNotes()[0] });
  // The timer notification goes, and a short one says what happened.
  assert.deepEqual(worker.liveNotes().map((n) => n.title), ['Timer stopped']);
  assert.match(worker.liveNotes()[0].body, /Saved on this phone/);
  await worker.push(running);
  await worker.run('notificationclick', { action: 'done', notification: worker.liveNotes().find((n) => n.tag === 'timer-running') });
  assert.deepEqual(worker.liveNotes().map((n) => n.title), ['Marked done']);
  // What was kept is exactly what the app's own offline queue holds: the request, an id and the time.
  assert.deepEqual(JSON.parse(JSON.stringify(worker.kept.map((op) => [op.method, op.path, op.body]))), [['POST', '/timer/stop', null], ['PATCH', '/tasks/7', { status: 'done' }]]);
  for (const op of worker.kept) {
    assert.match(op.id, /^[\w-]{8,64}$/);
    assert.ok(Date.parse(op.at) >= before && Date.parse(op.at) <= Date.now());
    assert.equal(op.base, null);
  }
  assert.equal(worker.kept[0].local.task_id, 7);
});

test('on the phone: with no connection and no storage, Stop keeps the timer notification and explains', async () => {
  const worker = loadWorker({ fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });
  await worker.push({ kind: 'timer-running', title: 'Write the bid', body: 'Timer running since 2:15 PM', tag: 'timer-running', url: '/#T-1', taskId: 1, startedAt: 1000, sticky: true, quiet: true, actions: [{ action: 'stop', title: 'Stop' }] });
  await worker.run('notificationclick', { action: 'stop', notification: worker.liveNotes()[0] });
  const titles = worker.liveNotes().map((n) => n.title);
  assert.deepEqual(titles, ['Write the bid', 'Could not reach your list']);
});

test('on the phone: a stopped timer clears itself, and a late "stopped" never wipes a newer timer', async () => {
  const worker = loadWorker();
  const older = { kind: 'timer-running', title: 'First task', body: 'Timer running since 2:15 PM', tag: 'timer-running', url: '/#T-1', taskId: 1, startedAt: 1000, sticky: true, quiet: true, actions: [{ action: 'stop', title: 'Stop' }] };
  await worker.push(older);
  await worker.push({ kind: 'timer-stopped', title: 'Timer stopped', body: '25m on “First task”', tag: 'timer-running', url: '/#T-1', taskId: 1, startedAt: 1000, quiet: true });
  assert.equal(worker.shown.at(-1).title, 'Timer stopped', 'it says so briefly');
  assert.equal(worker.liveNotes().length, 0, 'then goes away');

  // The timer moves to a second task, but the "stopped" for the first arrives afterwards.
  const newer = { ...older, title: 'Second task', taskId: 2, url: '/#T-2', startedAt: 5000 };
  await worker.push(newer);
  await worker.push({ kind: 'timer-stopped', title: 'Timer stopped', body: '1m on “First task”', tag: 'timer-running', url: '/#T-1', taskId: 1, startedAt: 1000, quiet: true });
  const [kept] = worker.liveNotes();
  assert.equal(worker.liveNotes().length, 1);
  assert.deepEqual([kept.title, kept.requireInteraction, kept.data.taskId, kept.data.kind], ['Second task', true, 2, 'timer-running']);
  assert.deepEqual(kept.actions.map((a) => a.action), ['stop']);
});

// ---- a question from an agent, answered from the notification ----

const ASK_NOTE = { kind: 'ask', title: 'Order the gloves?', body: 'Ready for your OK on “Order gloves”', url: '/#T-4', tag: 'asks', askId: 7, option: 'approve', actions: [{ action: 'approve', title: 'Approve' }] };

test('on the phone: Approve on a question answers it without opening the app; a tap on the rest opens the task', async () => {
  const worker = loadWorker();
  await worker.push(ASK_NOTE);
  const [note] = worker.liveNotes();
  assert.deepEqual([note.title, note.tag, note.actions.map((a) => a.title)], ['Order the gloves?', 'asks', ['Approve']]);
  await worker.run('notificationclick', { action: 'approve', notification: note });
  assert.deepEqual(worker.requests, [{ path: '/api/asks/7/answer', method: 'POST', body: { option: 'approve' } }]);
  assert.equal(worker.liveNotes().length, 0, 'cleared once the server has the answer');
  assert.equal(worker.opened.length, 0);

  await worker.push(ASK_NOTE);
  await worker.run('notificationclick', { action: '', notification: worker.liveNotes()[0] });
  assert.deepEqual(worker.opened, ['https://todo.example.ts.net:8790/#T-4']);
  assert.equal(worker.requests.length, 1, 'opening it answers nothing');

  // Several questions at once come as a count with no button: it only opens the app.
  await worker.push({ kind: 'asks', title: '6 things need you', body: '2 to decide · 4 ready for your OK', url: '/', tag: 'asks' });
  assert.equal(worker.liveNotes()[0].actions.length, 0);
  await worker.run('notificationclick', { action: 'approve', notification: worker.liveNotes()[0] });
  assert.equal(worker.requests.length, 1, 'a count can never be approved');
});

test('on the phone: an Approve the list refuses says why, and one made with no connection is kept to send later', async () => {
  const refused = loadWorker({ fetchImpl: async () => ({ ok: false, status: 409, json: async () => ({ error: 'That question was withdrawn by claude: no longer needed' }) }) });
  await refused.push(ASK_NOTE);
  await refused.run('notificationclick', { action: 'approve', notification: refused.liveNotes()[0] });
  assert.deepEqual(refused.liveNotes().map((n) => [n.title, n.body]), [['Not answered', 'That question was withdrawn by claude: no longer needed']]);
  assert.equal(refused.kept.length, 0, 'a refusal is final, not something to try again later');

  const offline = loadWorker({ storage: true, fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });
  await offline.push(ASK_NOTE);
  await offline.run('notificationclick', { action: 'approve', notification: offline.liveNotes()[0] });
  assert.deepEqual(offline.liveNotes().map((n) => n.title), ['Answer saved on this phone']);
  assert.deepEqual(JSON.parse(JSON.stringify(offline.kept.map((op) => [op.method, op.path, op.body, op.local.ask_id]))), [['POST', '/asks/7/answer', { option: 'approve' }, 7]]);
  assert.match(offline.kept[0].id, /^[\w-]{8,64}$/);

  const nowhere = loadWorker({ fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });
  await nowhere.push(ASK_NOTE);
  await nowhere.run('notificationclick', { action: 'approve', notification: nowhere.liveNotes()[0] });
  assert.deepEqual(nowhere.liveNotes().map((n) => n.title), ['Could not reach your list']);
});
