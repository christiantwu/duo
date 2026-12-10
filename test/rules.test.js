// The device's own copy of the rules (public/shared/rules.js) must agree with the server's
// (src/store.js). These tests run the same list and the same changes through both.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store, addDays } from '../src/store.js';
import { applyLocal, derive } from '../public/shared/rules.js';

const NOW = new Date('2026-12-08T20:00:00Z');
const TODAY = '2026-12-08';
const DERIVED = ['effective_urgency', 'pinned', 'overdue', 'deferred', 'blocked', 'held', 'needed_for'];

function sample() {
  const store = new Store(':memory:', { now: () => NOW });
  const add = (input) => store.addTask(input);
  const a = add({ title: 'Sign the contract', category: 'Work', urgency: 'soon' });
  const b = add({ title: 'Request the certificate', category: 'Work', urgency: 'later', blocked_by: [a.id] });
  const c = add({ title: 'Add the job', category: 'Work', urgency: 'later', blocked_by: [b.id], due_date: TODAY });
  const d = add({ title: 'Choose paint', category: 'Personal', urgency: 'later' });
  add({ title: 'Buy paint', category: 'Personal', urgency: 'later', blocked_by: [d.id] });
  add({ title: 'Paint the hall', category: 'Personal', urgency: 'someday', blocked_by: [d.id, a.id] });
  add({ title: 'Overdue thing', category: 'Work', urgency: 'someday', due_date: addDays(TODAY, -2) });
  add({ title: 'Not yet', category: 'Work', urgency: 'now', not_before: addDays(TODAY, 3) });
  add({ title: 'Unsorted' });
  add({ title: 'Half sorted', category: 'Work' });
  add({ title: 'Parked', category: 'Work', urgency: 'soon', waiting_on: 'the broker' });
  const done = add({ title: 'Finished blocker', category: 'Work', urgency: 'now' });
  add({ title: 'Was waiting for a finished one', category: 'Work', urgency: 'soon', blocked_by: [done.id] });
  store.updateTask(done.id, { status: 'done' });
  return { store, ids: { a: a.id, b: b.id, c: c.id, d: d.id } };
}

const strip = (task) => Object.fromEntries(Object.entries(task).filter(([key]) => !DERIVED.includes(key)));
const byId = (tasks) => [...tasks].sort((x, y) => x.id - y.id);

test('this device works out the same facts about every task as the server does', () => {
  const { store } = sample();
  for (const status of ['active', 'all']) {
    const server = byId(store.listTasks({ status }));
    const local = derive(structuredClone(server.map(strip)), TODAY);
    assert.deepEqual(byId(local), server, `listing ${status} tasks`);
  }
  // And on another day: what was due tomorrow is due, what was not startable is.
  for (const days of [1, 3, 10]) {
    const later = new Store(':memory:', { now: () => new Date(NOW.getTime() + days * 86400000) });
    later.addTask({ title: 'Tomorrow', category: 'Work', urgency: 'later', due_date: addDays(TODAY, 1) });
    later.addTask({ title: 'Later start', category: 'Work', urgency: 'soon', not_before: addDays(TODAY, 3) });
    const server = byId(later.listTasks());
    assert.deepEqual(byId(derive(structuredClone(server.map(strip)), addDays(TODAY, days))), server);
  }
});

/** Run one change through the server and through the device's rules, and compare the lists. */
function both(store, list, op, local = {}) {
  const segments = op.path.split('/').filter(Boolean);
  let made = [];
  if (op.method === 'POST' && segments[0] === 'tasks' && segments.length === 1) made = [store.addTask(op.body)];
  else if (op.method === 'POST' && segments[0] === 'chains') {
    const { titles, after, ...shared } = op.body;
    made = store.addChain(titles, shared, 'you', { after });
  } else if (op.method === 'PATCH') {
    const { move, ...fields } = op.body;
    store.updateTask(segments[1], fields, 'you', { move });
  }
  // New tasks get the server's ids here, so the two lists can be compared directly.
  const out = applyLocal(list, { at: NOW.toISOString(), ...op, local: { ...local, id: made[0]?.id, ids: made.map((task) => task.id) } });
  derive(list.tasks, TODAY);
  const tidy = (task) => {
    const { unsent, ...rest } = task;
    return { ...rest, ref: `T-${task.id}`, blocked_by: task.blocked_by.map((link) => ({ ...link, ref: `T-${link.id}` })), blocks: task.blocks.map((link) => ({ ...link, ref: `T-${link.id}` })), needed_for: task.needed_for ? { ...task.needed_for, ref: `T-${task.needed_for.id}` } : null };
  };
  assert.deepEqual(byId(list.tasks.map(tidy)), byId(store.listTasks()), `${op.method} ${op.path} ${JSON.stringify(op.body)}`);
  return out;
}

test('a change applied on this device gives the same list as the server applying it', () => {
  const { store, ids } = sample();
  const list = { tasks: structuredClone(store.listTasks()), categories: store.categories(), timer: null, closed: [] };
  const patch = (id, body) => both(store, list, { method: 'PATCH', path: `/tasks/${id}`, body });
  const inbox = store.listTasks({ status: 'inbox' });
  const unsorted = inbox.find((task) => task.title === 'Unsorted').id;
  const parked = store.listTasks({ status: 'waiting' })[0].id;

  // Plain edits, and the Inbox rule in both directions.
  patch(ids.a, { title: '  Sign   the contract today ', notes: ' with the blue pen ' });
  patch(unsorted, { category: 'Personal' });
  patch(unsorted, { urgency: 'soon' });
  patch(unsorted, { urgency: null });
  patch(unsorted, { urgency: 'later', due_date: TODAY, owner: 'agent' });
  // Waiting on someone, and back.
  patch(ids.d, { waiting_on: 'the painter' });
  patch(ids.d, { status: 'open' });
  patch(parked, { status: 'open' });
  patch(parked, { status: 'waiting' });
  // New tasks, alone, waiting for another, and as a chain.
  both(store, list, { method: 'POST', path: '/tasks', body: { title: 'Loose thought' } });
  both(store, list, { method: 'POST', path: '/tasks', body: { title: 'After paint', category: 'Personal', urgency: 'soon', blocked_by: [ids.d] } });
  both(store, list, { method: 'POST', path: '/tasks', body: { title: 'Chase it', category: 'Work', urgency: 'soon', waiting_on: 'the bank' } });
  both(store, list, { method: 'POST', path: '/chains', body: { titles: ['One', 'Two', 'Three'], category: 'Work', urgency: 'later', due_date: addDays(TODAY, 4) } });
  both(store, list, { method: 'POST', path: '/chains', body: { titles: ['Next', 'Last'], category: 'Work', urgency: 'later', after: ids.c } });
  // Links: add one, remove one.
  patch(parked, { blocked_by: [ids.a, ids.d] });
  patch(parked, { blocked_by: [ids.d] });
  // Finishing a blocker frees what waited only for it; the chain's due date pulls the next one into Now.
  const finished = patch(ids.a, { status: 'done' });
  assert.deepEqual(finished.released.map((task) => task.id), [ids.b]);
  patch(ids.b, { status: 'done' });
  // Dropping one sends what it freed back to the Inbox.
  const dropped = patch(ids.d, { status: 'dropped' });
  assert.ok(dropped.released.length >= 2);
  assert.ok(dropped.released.filter((task) => task.title === 'Buy paint').every((task) => task.status === 'inbox'));
});

test('this device refuses what the server would refuse', () => {
  const { store, ids } = sample();
  const list = { tasks: structuredClone(store.listTasks()), categories: store.categories(), timer: null, closed: [] };
  const attempt = (op) => () => applyLocal(structuredClone(list), { at: NOW.toISOString(), local: { id: -1 }, ...op });
  assert.throws(attempt({ method: 'POST', path: '/tasks', body: { title: '   ' } }), /needs a title/);
  assert.throws(attempt({ method: 'PATCH', path: `/tasks/${ids.a}`, body: { blocked_by: [ids.c] } }), /That would be a loop/);
  assert.throws(attempt({ method: 'PATCH', path: `/tasks/${ids.a}`, body: { blocked_by: [ids.a] } }), /cannot wait for itself/);
  assert.throws(attempt({ method: 'PATCH', path: `/tasks/${ids.a}`, body: { category: 'Nope' } }), /No category/);
  assert.throws(attempt({ method: 'POST', path: '/categories', body: { name: 'Home' } }), /needs a connection/);
  assert.throws(attempt({ method: 'PATCH', path: '/tasks/99999', body: { urgency: 'now' } }), /no longer on this device/);
});
