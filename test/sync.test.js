// Changes made on a device while it could not reach the server, sent later through /api/sync:
// each applied exactly once, in order, as made at the time the device made it; and where the
// task was changed elsewhere in the meantime, the more recent change wins.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createApp } from '../src/server.js';
import { systemTimeZone } from '../src/store.js';

let app;
let base;
let clock = Date.parse('2026-12-08T18:00:00Z');
const at = (minutes) => new Date(clock + minutes * 60000).toISOString();

before(async () => {
  app = createApp({ memory: true, now: () => new Date(clock) });
  await new Promise((done) => app.server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(() => app.close());

async function call(method, path, body, headers = {}) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
}
const sync = async (ops) => (await call('POST', '/sync', { ops })).body;
const op = (method, path, body, extra = {}) => ({ id: randomUUID(), at: at(0), method, path, body, ...extra });
const add = async (input) => (await call('POST', '/tasks', input)).body.task;
const get = async (id) => (await call('GET', `/tasks/${id}`)).body.task;

test('a batch is applied in order, and tasks added offline can be used by later changes in it', async () => {
  const first = op('POST', '/tasks', { title: 'Measure the wall', category: 'Work', urgency: 'soon' });
  const second = op('POST', '/tasks', { title: 'Order the panels', category: 'Work', urgency: 'soon', blocked_by: [`tmp-${first.id}`] });
  const chain = op('POST', '/chains', { titles: ['Unload', 'Install'], category: 'Work', urgency: 'later', after: `tmp-${second.id}` });
  const edit = op('PATCH', `/tasks/tmp-${chain.id}-1`, { title: 'Install the panels' });
  const answer = await sync([first, second, chain, edit]);
  assert.deepEqual(answer.results.map((r) => r.status), [201, 201, 201, 200]);
  const [measure, order] = [await get(answer.results[0].task_id), await get(answer.results[1].task_id)];
  assert.deepEqual(order.blocked_by.map((b) => b.id), [measure.id]);
  const [unload, install] = await Promise.all(answer.results[2].tasks.map(get));
  assert.deepEqual(unload.blocked_by.map((b) => b.id), [order.id]);
  assert.equal(install.title, 'Install the panels');
  assert.equal(answer.results[3].task_id, install.id);
  // The answer carries the whole list, so the device needs no second request.
  assert.ok(answer.state.tasks.some((task) => task.id === install.id));
  assert.equal(answer.state.time_zone, systemTimeZone());

  // A later batch can still use the stand-in name.
  const later = await sync([op('PATCH', `/tasks/tmp-${first.id}`, { status: 'done' })]);
  assert.equal(later.results[0].status, 200);
  assert.equal((await get(measure.id)).status, 'done');
});

test('a change that arrives twice is applied once', async () => {
  const adding = op('POST', '/tasks', { title: 'Only one of me', category: 'Work', urgency: 'now' });
  const one = await sync([adding]);
  const two = await sync([adding]);
  assert.equal(two.results[0].duplicate, true);
  assert.equal(two.results[0].task_id, one.results[0].task_id, 'the device is told what became of it the first time');
  const all = (await call('GET', '/tasks?status=all')).body.tasks.filter((task) => task.title === 'Only one of me');
  assert.equal(all.length, 1);

  // The same holds when the first attempt was sent on its own and its answer was lost.
  const id = randomUUID();
  const direct = await call('POST', '/tasks', { title: 'Sent directly', category: 'Work', urgency: 'now' }, { 'x-op-id': id });
  assert.equal(direct.status, 201);
  const retry = await sync([{ id, at: at(0), method: 'POST', path: '/tasks', body: { title: 'Sent directly', category: 'Work', urgency: 'now' } }]);
  assert.equal(retry.results[0].duplicate, true);
  assert.equal(retry.results[0].task_id, direct.body.task.id);
  assert.equal((await call('GET', '/tasks?status=all')).body.tasks.filter((task) => task.title === 'Sent directly').length, 1);
  // A task added that way is also known by its stand-in name.
  assert.equal((await sync([op('PATCH', `/tasks/tmp-${id}`, { urgency: 'later' })])).results[0].status, 200);
  // Sending it on its own a second time is refused rather than repeated.
  assert.equal((await call('POST', '/tasks', { title: 'Sent directly' }, { 'x-op-id': id })).status, 409);
});

test('a change the rules refuse is reported once and does not hold up the rest', async () => {
  const task = await add({ title: 'Stays as it is', category: 'Work', urgency: 'soon' });
  const bad = op('PATCH', `/tasks/${task.id}`, { blocked_by: [task.id] });
  const gone = op('PATCH', '/tasks/999999', { urgency: 'now' });
  const orphan = op('PATCH', '/tasks/tmp-never-saved', { urgency: 'now' });
  const good = op('PATCH', `/tasks/${task.id}`, { urgency: 'now' });
  const answer = await sync([bad, gone, orphan, good]);
  assert.deepEqual(answer.results.map((r) => r.status), [400, 404, 404, 200]);
  assert.match(answer.results[0].error, /cannot wait for itself/);
  assert.match(answer.results[2].error, /added offline and could not be saved/);
  assert.equal((await get(task.id)).urgency, 'now');
  assert.equal((await sync([bad])).results[0].duplicate, true);
  assert.equal((await call('POST', '/sync', { ops: [{ id: 'x', method: 'PATCH', path: '/tasks/1', body: {} }] })).status, 400);
  assert.equal((await call('POST', '/sync', { ops: [op('GET', '/state')] })).status, 400);
});

test('offline changes are logged at the time they were made', async () => {
  const task = await add({ title: 'Done on the road', category: 'Work', urgency: 'soon' });
  clock += 3 * 3600000; // the device reconnects three hours later
  const answer = await sync([{ ...op('PATCH', `/tasks/${task.id}`, { status: 'done' }, { base: { status: 'open' } }), at: at(-120) }]);
  const saved = await get(task.id);
  assert.equal(saved.status, 'done');
  assert.equal(saved.completed_at, at(-120));
  assert.equal(saved.activity.find((entry) => entry.id === answer.results[0].activity_id).at, at(-120));
  // A device whose clock runs ahead cannot put a change in the future.
  const ahead = await add({ title: 'From the future', category: 'Work', urgency: 'soon' });
  await sync([{ ...op('PATCH', `/tasks/${ahead.id}`, { urgency: 'now' }), at: at(600) }]);
  assert.equal((await get(ahead.id)).updated_at, at(0));
});

test('when a task was changed in two places, the more recent change wins, field by field', async () => {
  const task = await add({ title: 'Call the supplier', category: 'Work', urgency: 'soon' });
  const seen = { urgency: 'soon', title: 'Call the supplier', due_date: null };
  // 10:00 on the phone, offline: urgency to Later, and a new title.
  const phoneAt = at(0);
  // 10:30 at the desk: urgency to Now. (The title is not touched there.)
  clock += 30 * 60000;
  await call('PATCH', `/tasks/${task.id}`, { urgency: 'now' }, { 'x-todo-actor': 'claude' });
  // 11:00: the phone reconnects.
  clock += 30 * 60000;
  const answer = await sync([{ id: randomUUID(), at: phoneAt, method: 'PATCH', path: `/tasks/${task.id}`, body: { urgency: 'later', title: 'Call the supplier back' }, base: seen }]);
  let saved = await get(task.id);
  assert.equal(saved.urgency, 'now', 'the desk change is newer, so it stays');
  assert.equal(saved.title, 'Call the supplier back', 'nobody else touched the title, so the phone change applies');
  assert.deepEqual(answer.results[0].overridden, { urgency: ['now', 'later'] });
  // What was set aside is in the history with its values, so it can be applied after all.
  const aside = saved.activity.find((entry) => entry.kind === 'comment' && entry.changes);
  assert.deepEqual(aside.changes, { urgency: ['now', 'later'] });
  assert.match(aside.text, /Changed offline on Dec 8, .* and set aside: a newer change was already here\./);

  // The other way round: the desk changed it first, the phone (not knowing) changed it later.
  await call('PATCH', `/tasks/${task.id}`, { due_date: '2026-12-20' });
  clock += 10 * 60000;
  const later = await sync([op('PATCH', `/tasks/${task.id}`, { due_date: '2026-12-15' }, { base: { due_date: null } })]);
  saved = await get(task.id);
  assert.equal(saved.due_date, '2026-12-15', 'the phone change is the more recent one');
  assert.equal(later.results[0].overridden, undefined);
  // That is an ordinary logged change: undoing it puts the desk's date back.
  await call('POST', `/activity/${later.results[0].activity_id}/revert`);
  assert.equal((await get(task.id)).due_date, '2026-12-20');

  // Both made the same change: nothing to set aside.
  const same = await sync([{ ...op('PATCH', `/tasks/${task.id}`, { urgency: 'now' }, { base: { urgency: 'soon' } }), at: at(-600) }]);
  assert.equal(same.results[0].overridden, undefined);
});

test('completing a task always sticks', async () => {
  // Completed on the phone at 10:00; moved to Waiting at the desk at 10:30; the phone syncs at 11:00.
  const one = await add({ title: 'Completed on the phone', category: 'Work', urgency: 'soon' });
  const phoneAt = at(0);
  clock += 30 * 60000;
  await call('PATCH', `/tasks/${one.id}`, { status: 'waiting', waiting_on: 'the bank' });
  clock += 30 * 60000;
  const first = await sync([{ id: randomUUID(), at: phoneAt, method: 'PATCH', path: `/tasks/${one.id}`, body: { status: 'done' }, base: { status: 'open' } }]);
  assert.equal((await get(one.id)).status, 'done');
  assert.equal(first.results[0].overridden, undefined);

  // Completed at the desk; the phone, not knowing, parks it later. It stays done.
  const two = await add({ title: 'Completed at the desk', category: 'Work', urgency: 'soon' });
  await call('PATCH', `/tasks/${two.id}`, { status: 'done' });
  clock += 30 * 60000;
  const second = await sync([op('PATCH', `/tasks/${two.id}`, { status: 'waiting', notes: 'ask again Friday' }, { base: { status: 'open', notes: '' } })]);
  const saved = await get(two.id);
  assert.equal(saved.status, 'done');
  assert.equal(saved.notes, 'ask again Friday', 'the rest of the change still applies');
  assert.deepEqual(second.results[0].overridden, { status: ['done', 'waiting'] });
  assert.match(saved.activity.find((entry) => entry.kind === 'comment' && entry.changes).text, /the task had already been completed/);

  // Reopening a task the phone knew was done is a real decision and goes through.
  clock += 30 * 60000;
  await sync([op('PATCH', `/tasks/${two.id}`, { status: 'open' }, { base: { status: 'done' } })]);
  assert.equal((await get(two.id)).status, 'open');
});

test('what a task waits for follows the same rule', async () => {
  const a = await add({ title: 'Blocker A', category: 'Work', urgency: 'soon' });
  const b = await add({ title: 'Blocker B', category: 'Work', urgency: 'soon' });
  const task = await add({ title: 'Waits for something', category: 'Work', urgency: 'soon' });
  const phoneAt = at(0);
  clock += 10 * 60000;
  await call('PATCH', `/tasks/${task.id}`, { blocked_by: [a.id] });
  clock += 10 * 60000;
  const answer = await sync([{ id: randomUUID(), at: phoneAt, method: 'PATCH', path: `/tasks/${task.id}`, body: { blocked_by: [b.id] }, base: { blocked_by: [] } }]);
  assert.deepEqual((await get(task.id)).blocked_by.map((link) => link.id), [a.id]);
  assert.deepEqual(answer.results[0].overridden, { blocked_by: [`T-${a.id}`, `T-${b.id}`] });
  // Applying it after all is one ordinary change with those values.
  await call('PATCH', `/tasks/${task.id}`, { blocked_by: `T-${b.id}` });
  assert.deepEqual((await get(task.id)).blocked_by.map((link) => link.id), [b.id]);
});

test('the sample list syncs separately from the real one', async () => {
  const adding = op('POST', '/tasks', { title: 'Only in the sample list' });
  const res = await fetch(`${base}/demo/api/sync`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ops: [adding] }) });
  const answer = await res.json();
  assert.equal(answer.results[0].status, 201);
  assert.equal(answer.state.demo, true);
  assert.ok(!(await call('GET', '/tasks?status=all')).body.tasks.some((task) => task.title === 'Only in the sample list'));
});

test('time tracked offline arrives with its real times', async () => {
  const task = await add({ title: 'Timed on the road', category: 'Work', urgency: 'soon' });
  const other = await add({ title: 'Timed at the desk', category: 'Work', urgency: 'soon' });
  clock += 4 * 3600000;
  // Started and stopped offline: one finished stretch, 40 minutes long, two hours ago.
  const stretch = await sync([{ ...op('POST', `/tasks/${task.id}/time`, { started_at: at(-160), ended_at: at(-120) }), at: at(-120) }]);
  assert.equal(stretch.results[0].status, 201);
  let saved = await get(task.id);
  assert.equal(saved.time_you, 40 * 60);
  assert.equal(saved.time[0].source, 'timer');
  assert.equal(saved.time[0].started_at, at(-160));
  // Minutes added by hand offline end when they were added, not when they arrived.
  await sync([{ ...op('POST', `/tasks/${task.id}/time`, { minutes: 15, note: 'phone call' }), at: at(-60) }]);
  saved = await get(task.id);
  assert.equal(saved.time_you, 55 * 60);
  assert.equal(saved.time.find((entry) => entry.note === 'phone call').ended_at, at(-60));
  // A stretch cannot end in the future or run backwards.
  assert.equal((await sync([op('POST', `/tasks/${task.id}/time`, { started_at: at(10), ended_at: at(500) })])).results[0].status, 400);
  assert.equal((await sync([op('POST', `/tasks/${task.id}/time`, { started_at: at(-10), ended_at: at(-20) })])).results[0].status, 400);

  // A timer started offline 30 minutes ago and still running: it shows as running since then.
  await sync([{ ...op('POST', '/timer/start', { task_id: task.id }), at: at(-30) }]);
  let state = (await call('GET', '/state')).body;
  assert.equal(state.timer.task_id, task.id);
  assert.equal(state.timer.started_at, at(-30));
  assert.equal(state.timer.seconds, 30 * 60);
  // Stopped offline 10 minutes ago: 20 minutes are recorded, not 30.
  await sync([{ ...op('POST', '/timer/stop', null), at: at(-10) }]);
  saved = await get(task.id);
  assert.equal(saved.time_you, 75 * 60);
  assert.equal((await call('GET', '/state')).body.timer, null);

  // A timer started at the desk since then is the newer one: an older offline start does not
  // replace it, and an older offline stop does not stop it.
  await call('POST', '/timer/start', { task_id: other.id });
  clock += 20 * 60000;
  await sync([{ ...op('POST', '/timer/start', { task_id: task.id }), at: at(-45) }, { ...op('POST', '/timer/stop', null), at: at(-30) }]);
  state = (await call('GET', '/state')).body;
  assert.equal(state.timer.task_id, other.id, 'the desk timer keeps running');
  saved = await get(task.id);
  assert.equal(saved.time_you, (75 + 25) * 60, 'the offline stretch is recorded up to when the desk timer began');
  // Completing the task offline stops a timer running on it as of that moment.
  await call('POST', '/timer/start', { task_id: task.id });
  clock += 30 * 60000;
  await sync([{ ...op('PATCH', `/tasks/${task.id}`, { status: 'done' }, { base: { status: 'open' } }), at: at(-10) }]);
  saved = await get(task.id);
  assert.equal(saved.status, 'done');
  assert.equal(saved.time_you, (100 + 20) * 60);
});

test('tasks moved while offline land where they were put, even beside tasks added offline', async () => {
  const titles = async () => (await call('GET', '/tasks?category=Personal')).body.tasks.map((task) => task.title);
  const top = await add({ title: 'Top', category: 'Personal', urgency: 'someday' });
  const end = await add({ title: 'End', category: 'Personal', urgency: 'someday' });
  const fresh = op('POST', '/tasks', { title: 'Added offline', category: 'Personal', urgency: 'someday' });
  const second = op('POST', '/tasks', { title: 'Added second', category: 'Personal', urgency: 'later' });
  const answer = await sync([
    fresh,
    second,
    // Dragged above a task the server knows, then another dragged below the one it has never seen.
    op('PATCH', `/tasks/tmp-${fresh.id}`, { move: { after: null, before: top.id } }, { base: {} }),
    op('PATCH', `/tasks/tmp-${second.id}`, { urgency: 'someday', move: { after: `tmp-${fresh.id}`, before: top.id } }, { base: { urgency: 'later' } }),
    // Its neighbours never reached the server: it stays where it is, and nothing is refused.
    op('PATCH', `/tasks/${end.id}`, { move: { after: 'tmp-never-sent-0000', before: null } }, { base: {} }),
  ]);
  assert.deepEqual(answer.results.map((r) => r.status), [201, 201, 200, 200, 200]);
  assert.deepEqual(await titles(), ['Added offline', 'Added second', 'Top', 'End']);
  assert.deepEqual(answer.state.tasks.filter((task) => task.category === 'Personal').map((task) => task.title), await titles());

  // A task added offline straight into a place, and another task set to wait for it.
  const needed = op('POST', '/tasks', { title: 'Needed first', category: 'Personal', urgency: 'someday', move: { after: null, before: end.id } });
  const linked = await sync([needed, op('PATCH', `/tasks/${end.id}`, { blocked_by: [`tmp-${needed.id}`] }, { base: { blocked_by: [] } })]);
  assert.deepEqual(linked.results.map((r) => r.status), [201, 200]);
  assert.deepEqual((await get(end.id)).blocked_by.map((b) => b.title), ['Needed first']);
  assert.deepEqual(await titles(), ['Added offline', 'Added second', 'Top', 'Needed first', 'End']);
  await call('PATCH', `/tasks/${linked.results[0].task_id}`, { status: 'done' });

  // Online, one at a time: the answer says whether it moved. Date order is one request.
  const moved = await call('PATCH', `/tasks/${end.id}`, { move: { before: top.id } });
  assert.equal(moved.body.moved, true);
  assert.equal(moved.body.changed, false);
  assert.deepEqual(await titles(), ['Added offline', 'Added second', 'End', 'Top']);
  await call('PATCH', `/tasks/${top.id}`, { due_date: '2027-01-05' });
  const sorted = await call('POST', '/order/by-due', { category: 'Personal' });
  assert.equal(sorted.status, 200);
  assert.equal(sorted.body.sorted, 4);
  assert.equal((await titles())[0], 'Top');
});

test('deleting a task is never applied from a device queue: it needs a connection', async () => {
  const task = await add({ title: 'Finished and gone', category: 'Work', urgency: 'soon' });
  await call('PATCH', `/tasks/${task.id}`, { status: 'done' });
  const answer = await sync([op('DELETE', `/tasks/${task.id}`, null)]);
  assert.equal(answer.results[0].status, 400);
  assert.match(answer.results[0].error, /needs a connection/);
  // Still there, and a direct delete (which only happens with a connection) does erase it.
  assert.equal((await call('GET', `/tasks/${task.id}`)).status, 200);
  assert.equal((await call('DELETE', `/tasks/${task.id}`)).status, 200);
  assert.equal((await call('GET', `/tasks/${task.id}`)).status, 404);
});
