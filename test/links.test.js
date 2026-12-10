// Dependencies: a task that waits for another one stays off the list until that one is finished.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Store, TodoError, addDays } from '../src/store.js';
import { buildMorningNotification, describeReleases } from '../src/push.js';
import { createApp } from '../src/server.js';

const START = new Date('2026-12-08T18:00:00Z'); // 10:00 on 8 Dec in Los Angeles
function fresh() {
  const clock = { now: START };
  const store = new Store(':memory:', { now: () => clock.now });
  return { store, clock };
}
const work = (store, title, extra = {}) => store.addTask({ title, category: 'Work', urgency: 'soon', ...extra });
const tick = (ms = 30) => new Promise((done) => setTimeout(done, ms));

test('a task that waits for another is blocked, held off the list, and skipped as the next task', () => {
  const { store } = fresh();
  const sign = work(store, 'Return the signed contract');
  const coi = work(store, 'Request the certificate', { blocked_by: [sign.ref] });
  const task = store.getTask(coi.id);
  assert.equal(task.status, 'open');
  assert.equal(task.blocked, true);
  assert.equal(task.held, true);
  assert.deepEqual(task.blocked_by.map((b) => [b.ref, b.title, b.status]), [['T-1', 'Return the signed contract', 'open']]);
  assert.deepEqual(store.getTask(sign.id).blocks.map((b) => b.ref), ['T-2']);
  assert.equal(store.getTask(sign.id).blocked, false);
  assert.equal(store.nextTask().id, sign.id);
  assert.deepEqual(store.counts(), { inbox: 0, waiting: 0, blocked: 1, now: 0, soon: 1, later: 0, someday: 0, overdue: 0 });
});

test('finishing the blocker releases the task and says so; reopening it holds the task again', () => {
  const { store } = fresh();
  const events = [];
  store.onRelease((event) => events.push(event));
  const sign = work(store, 'Return the signed contract');
  const coi = work(store, 'Request the certificate', { blocked_by: [sign.id] });
  const result = store.updateTask(sign.id, { status: 'done' });
  assert.deepEqual(result.released.map((t) => t.ref), ['T-2']);
  assert.equal(store.getTask(coi.id).blocked, false);
  assert.equal(store.getTask(coi.id).held, false);
  assert.equal(store.nextTask().id, coi.id);
  assert.equal(events.length, 1);
  assert.equal(events[0].reason, 'done');
  assert.equal(events[0].blocker.ref, 'T-1');
  // The link is kept as history, so undoing the completion puts the hold back.
  store.revertActivity(result.task.activity?.[0]?.id ?? store.activity(sign.id)[0].id);
  assert.equal(store.getTask(coi.id).held, true);
  assert.equal(events.length, 1);
});

test('a task waiting for several is released only when the last one is finished', () => {
  const { store } = fresh();
  const a = work(store, 'A');
  const b = work(store, 'B');
  const c = work(store, 'C', { blocked_by: [a.ref, b.ref] });
  assert.deepEqual(store.updateTask(a.id, { status: 'done' }).released, []);
  assert.equal(store.getTask(c.id).held, true);
  assert.deepEqual(store.updateTask(b.id, { status: 'done' }).released.map((t) => t.ref), ['T-3']);
  assert.equal(store.getTask(c.id).held, false);
});

test('one blocker can release several tasks at once', () => {
  const { store } = fresh();
  const a = work(store, 'A');
  work(store, 'B', { blocked_by: [a.id] });
  work(store, 'C', { blocked_by: [a.id] });
  assert.deepEqual(store.updateTask(a.id, { status: 'done' }).released.map((t) => t.ref), ['T-2', 'T-3']);
});

test('loops are refused, directly and through other tasks, with the path named', () => {
  const { store } = fresh();
  const a = work(store, 'A');
  const b = work(store, 'B', { blocked_by: [a.id] });
  const c = work(store, 'C', { blocked_by: [b.id] });
  assert.throws(() => store.updateTask(a.id, { blocked_by: [a.id] }), /cannot wait for itself/);
  assert.throws(() => store.updateTask(a.id, { blocked_by: [b.id] }), /T-2 already waits for T-1, so T-1 cannot wait for T-2/);
  assert.throws(() => store.updateTask(a.id, { blocked_by: [c.id] }), /T-3 already waits for T-1 \(through T-2\)/);
  assert.throws(() => store.updateTask(a.id, { blocked_by: ['T-99'] }), /no task T-99/);
  // A refused change leaves nothing behind.
  assert.deepEqual(store.getTask(a.id).blocked_by, []);
  assert.equal(store.activity(a.id).length, 1);
});

test('a new link to a finished task is refused: there is nothing to wait for', () => {
  const { store } = fresh();
  const a = work(store, 'A');
  store.updateTask(a.id, { status: 'done' });
  assert.throws(() => work(store, 'B', { blocked_by: [a.id] }), /already done/);
  assert.equal(store.listTasks({ status: 'all' }).length, 1);
});

test('links are logged, can be changed as text or a list, and can be undone', () => {
  const { store } = fresh();
  const a = work(store, 'A');
  const b = work(store, 'B');
  const c = work(store, 'C');
  const result = store.updateTask(c.id, { blocked_by: 'T-1, t2' }, 'claude (test)');
  assert.deepEqual(result.changes, { blocked_by: ['', 'T-1, T-2'] });
  assert.equal(store.updateTask(c.id, { blocked_by: [b.id, a.id] }).changed, false);
  store.updateTask(c.id, { blocked_by: [a.id] });
  assert.deepEqual(store.getTask(c.id).blocked_by.map((x) => x.ref), ['T-1']);
  store.revertActivity(store.activity(c.id)[0].id);
  assert.deepEqual(store.getTask(c.id).blocked_by.map((x) => x.ref), ['T-1', 'T-2']);
  store.updateTask(c.id, { blocked_by: [] });
  assert.equal(store.getTask(c.id).blocked, false);
  // Undo still works after one of the tasks it waited for has been finished.
  store.updateTask(a.id, { status: 'done' });
  store.revertActivity(store.activity(c.id)[0].id);
  assert.deepEqual(store.getTask(c.id).blocked_by.map((x) => [x.ref, x.status]), [['T-1', 'done'], ['T-2', 'open']]);
});

test('dropping a blocker sends what waited for it back to the Inbox, and undoing the drop undoes that', () => {
  const { store } = fresh();
  const events = [];
  store.onRelease((event) => events.push(event));
  const a = work(store, 'Get the permit');
  const b = work(store, 'Schedule the crew', { blocked_by: [a.id], urgency: 'later' });
  const other = work(store, 'Unrelated blocker');
  const c = work(store, 'Order materials', { blocked_by: [a.id, other.id] });
  store.updateTask(a.id, { status: 'dropped' }, 'claude (test)');
  const moved = store.getTask(b.id, { withActivity: true });
  assert.equal(moved.status, 'inbox');
  assert.equal(moved.urgency, null);
  assert.match(moved.activity[0].text, /T-1 “Get the permit”, which this was waiting for, was dropped/);
  assert.equal(moved.activity[0].actor, 'claude (test)');
  // Still waiting for something else: stays held, untouched.
  assert.equal(store.getTask(c.id).held, true);
  assert.equal(store.getTask(c.id).urgency, 'soon');
  assert.equal(events[0].reason, 'dropped');
  assert.deepEqual(events[0].released.map((t) => [t.ref, t.status]), [['T-2', 'inbox']]);
  // One undo on the dropped task restores both.
  store.revertActivity(store.activity(a.id)[0].id);
  assert.equal(store.getTask(a.id).status, 'open');
  const back = store.getTask(b.id);
  assert.equal(back.status, 'open');
  assert.equal(back.urgency, 'later');
  assert.equal(back.held, true);
});

test('a due date beats a dependency: the blocked task shows in Now and its blocker is pulled there too', () => {
  const { store, clock } = fresh();
  const today = store.today();
  const a = work(store, 'First step', { urgency: 'later', not_before: addDays(today, 5) });
  const b = work(store, 'Middle step', { urgency: 'later', blocked_by: [a.id] });
  const c = work(store, 'Last step', { urgency: 'later', blocked_by: [b.id], due_date: addDays(today, 1) });
  // Not due yet: nothing is pressed, everything behaves as set.
  assert.equal(store.getTask(a.id).effective_urgency, 'later');
  assert.equal(store.getTask(a.id).deferred, true);
  assert.equal(store.getTask(c.id).held, true);
  assert.equal(store.nextTask(), null);
  clock.now = new Date(START.getTime() + 24 * 3600 * 1000);
  const first = store.getTask(a.id);
  const middle = store.getTask(b.id);
  const last = store.getTask(c.id);
  // The due task is not hidden, though it still cannot be started.
  assert.equal(last.effective_urgency, 'now');
  assert.equal(last.blocked, true);
  assert.equal(last.held, false);
  // The step in between is still waiting, so it stays held.
  assert.equal(middle.held, true);
  assert.equal(middle.needed_for.ref, 'T-3');
  // The step that can actually be done is what surfaces, start date or not.
  assert.equal(first.effective_urgency, 'now');
  assert.equal(first.deferred, false);
  assert.deepEqual(first.needed_for, { id: c.id, ref: 'T-3', title: 'Last step', due_date: addDays(today, 1), category: 'Work' });
  assert.equal(store.nextTask().id, a.id);
  // It sorts by the deadline it inherits, ahead of the task that cannot be started yet.
  assert.deepEqual(store.listTasks({ urgency: 'now' }).map((t) => t.ref), ['T-1', 'T-3']);
  const counts = store.counts();
  assert.equal(counts.now, 2);
  assert.equal(counts.blocked, 1);
  assert.equal(counts.overdue, 0);
});

test('a chain makes each step wait for the one before; the due date belongs to the last step', () => {
  const { store } = fresh();
  const today = store.today();
  const start = work(store, 'Sign the contract');
  const chain = store.addChain(['Return it', 'Request the COI', 'Add the project entry'], { category: 'Work', urgency: 'soon', due_date: addDays(today, 7) }, 'you', { after: start.ref });
  assert.deepEqual(chain.map((t) => [t.ref, t.blocked_by.map((b) => b.ref), t.due_date]), [
    ['T-2', ['T-1'], null],
    ['T-3', ['T-2'], null],
    ['T-4', ['T-3'], addDays(today, 7)],
  ]);
  assert.deepEqual(chain.map((t) => t.held), [true, true, true]);
  // Working down the chain surfaces one step at a time.
  for (const id of [1, 2, 3, 4]) {
    assert.equal(store.nextTask().id, id);
    store.updateTask(id, { status: 'done' });
  }
  assert.equal(store.nextTask(), null);
  assert.throws(() => store.addChain(['Only one'], { category: 'Work' }), /at least two steps/);
  // One bad step saves nothing.
  assert.throws(() => store.addChain(['Fine', ''], { category: 'Work', urgency: 'soon' }), TodoError);
  assert.equal(store.listTasks({ status: 'all' }).length, 4);
});

test('the morning summary leaves held tasks out and names the ones that became ready', () => {
  const { store, clock } = fresh();
  const a = store.addTask({ title: 'Return the contract', category: 'Work', urgency: 'now' });
  store.addTask({ title: 'Request the COI', category: 'Work', urgency: 'now', blocked_by: [a.id] });
  assert.equal(buildMorningNotification(store).title, 'Today: 1 in Now (1 Work)');
  assert.equal(buildMorningNotification(store).body, 'Return the contract');
  store.updateTask(a.id, { status: 'done' });
  clock.now = new Date(START.getTime() + 13 * 3600 * 1000);
  assert.deepEqual(buildMorningNotification(store), { title: 'Today: 1 in Now (1 Work)', body: 'Request the COI\nNewly ready: Request the COI', url: '/', tag: 'morning' });
  // Two days on it is old news.
  clock.now = new Date(START.getTime() + 49 * 3600 * 1000);
  assert.equal(buildMorningNotification(store).body, 'Request the COI');
});

test('release notices read naturally for one task, several, and a dropped blocker', () => {
  const task = (id, title, status = 'open') => ({ id, ref: `T-${id}`, title, status });
  assert.deepEqual(describeReleases([{ reason: 'done', blocker: task(1, 'Return the contract', 'done'), released: [task(2, 'Request the COI')] }]), [
    { title: 'Ready now: Request the COI', body: '“Return the contract” is done.', url: '/#T-2', tag: 'ready' },
  ]);
  const several = describeReleases([
    { reason: 'done', blocker: task(1, 'A', 'done'), released: [task(2, 'B'), task(3, 'C'), task(9, 'Parked', 'waiting')] },
    { reason: 'dropped', blocker: task(4, 'Get the permit', 'dropped'), released: [task(5, 'Schedule the crew', 'inbox')] },
  ]);
  assert.deepEqual(several[0], { title: '2 tasks are ready', body: '“B”, “C”', url: '/', tag: 'ready' });
  assert.equal(several[1].title, 'Back in the Inbox: Schedule the crew');
  assert.match(several[1].body, /“Get the permit”, which was dropped/);
  assert.deepEqual(describeReleases([{ reason: 'done', blocker: task(1, 'A', 'done'), released: [task(9, 'Parked', 'waiting')] }]), []);
});

test('over HTTP and for agents: links, chains, the ready notice, and limits by category', async () => {
  const sent = [];
  const send = async (subscription, payload) => { sent.push(JSON.parse(payload)); };
  const app = createApp({ memory: true, pushSend: send, pushQuietMs: 15, readyQuietMs: 15, pushLog: () => {}, agentCategories: ['Work'], agentLog: () => {} });
  await new Promise((done) => app.server.listen(0, '127.0.0.1', done));
  await new Promise((done) => app.agentServer.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const connect = async (url) => {
    const client = new Client({ name: 'test-client', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    return async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      return { text: result.content.map((part) => part.text).join('\n'), isError: !!result.isError };
    };
  };
  try {
    app.real.savePushSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/phone', p256dh: 'k', auth: 'a' });
    app.real.savePushSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/quiet', p256dh: 'k', auth: 'a', prefs: { ready: false, agents: false } });

    const chain = await call('POST', '/api/chains', { titles: ['Return the contract', 'Request the COI', 'Add the project'], category: 'Work', urgency: 'soon' });
    assert.equal(chain.status, 201);
    assert.deepEqual(chain.body.tasks.map((t) => [t.ref, t.held]), [['T-1', false], ['T-2', true], ['T-3', true]]);
    assert.equal((await call('POST', '/api/chains', { titles: ['One'] })).status, 400);
    const loop = await call('PATCH', '/api/tasks/1', { blocked_by: ['T-3'] });
    assert.equal(loop.status, 400);
    assert.match(loop.body.error, /That would be a loop/);

    const state = (await call('GET', '/api/state')).body;
    assert.deepEqual(state.tasks.map((t) => [t.ref, t.blocked]), [['T-1', false], ['T-2', true], ['T-3', true]]);
    assert.equal((await call('GET', '/api/widget')).body.next.ref, 'T-1');

    // You finish the first step in the app: the reply names what came off hold, and devices are told once.
    const done = await call('PATCH', '/api/tasks/1', { status: 'done' });
    assert.deepEqual(done.body.released, [{ id: 2, ref: 'T-2', title: 'Request the COI', status: 'open' }]);
    await tick(60);
    assert.deepEqual(sent, [{ title: 'Ready now: Request the COI', body: '“Return the contract” is done.', url: '/#T-2', tag: 'ready' }]);

    // An agent sees the links, is never offered a blocked task, and is told what its change released.
    const tool = await connect(`${base}/mcp?agent=${encodeURIComponent('claude (test)')}`);
    const personal = app.real.addTask({ title: 'Book the flights', category: 'Personal', urgency: 'now' });
    assert.match((await tool('search_tasks', { category: 'Work' })).text, /T-3 \[Work \/ soon\] Add the project · blocked by T-2/);
    assert.match((await tool('next_task', { category: 'Work' })).text, /^T-2 /);
    const detail = (await tool('get_task', { id: 'T-3' })).text;
    assert.match(detail, /Waits for: T-2 "Request the COI" \(open\)/);
    assert.match((await tool('get_task', { id: 'T-2' })).text, /Waits for: T-1 "Return the contract" \(done\) — all finished, so this is ready\nWaiting for this: T-3 "Add the project" \(open\)/);
    const added = await tool('add_task', { title: 'File the paperwork', category: 'Work', urgency: 'soon', blocked_by: ['T-3'] });
    assert.match(added.text, /Added T-5 .* blocked by T-3/);
    const refused = await tool('update_task', { id: 'T-2', blocked_by: ['T-5'] });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /T-5 already waits for T-2 \(through T-3\)/);
    const finished = await tool('update_task', { id: 'T-2', status: 'done', comment: 'COI requested from the broker.' });
    assert.match(finished.text, /No longer blocked: T-3/);
    assert.match((await tool('next_task', { category: 'Work' })).text, /^T-3 /);

    // A connection limited to Work cannot link to, or learn the title of, a Personal task.
    const limited = await connect(`http://127.0.0.1:${app.agentServer.address().port}/mcp?agent=${encodeURIComponent('claude (dev)')}`);
    const outside = await limited('update_task', { id: 'T-3', blocked_by: [personal.ref] });
    assert.equal(outside.isError, true);
    assert.match(outside.text, /outside the categories/);
    app.real.updateTask(3, { blocked_by: [personal.id] });
    const seen = (await limited('get_task', { id: 'T-3' })).text;
    assert.match(seen, /blocked by T-4/);
    assert.match(seen, /Waits for: T-4 \(open\)/);
    assert.doesNotMatch(seen, /Book the flights/);
    assert.match((await limited('next_task')).text, /Nothing in now or soon in Work/);
  } finally {
    app.close();
  }
});
