// The owner's own order: where a task sits inside its group is where it was put or dragged to.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store, addDays } from '../src/store.js';
import { applyLocal, derive, compare } from '../public/shared/rules.js';

const NOW = new Date('2026-12-08T20:00:00Z');
const TODAY = '2026-12-08';
const fresh = () => new Store(':memory:', { now: () => NOW });
const titles = (store, filter) => store.listTasks(filter).map((task) => task.title);

function three(store, urgency = 'soon') {
  return ['A', 'B', 'C'].map((title) => store.addTask({ title, category: 'Work', urgency }));
}

test('a new task goes to the bottom of its group, and a task that changes group to the bottom of the new one', () => {
  const store = fresh();
  const [a] = three(store);
  store.addTask({ title: 'L1', category: 'Work', urgency: 'later' });
  store.addTask({ title: 'D', category: 'Work', urgency: 'soon', due_date: addDays(TODAY, 1) });
  assert.deepEqual(titles(store), ['A', 'B', 'C', 'D', 'L1'], 'a due date in the future does not move it up');
  store.updateTask(a.id, { urgency: 'later' });
  assert.deepEqual(titles(store), ['B', 'C', 'D', 'L1', 'A']);
  store.updateTask(a.id, { urgency: 'soon' });
  assert.deepEqual(titles(store), ['B', 'C', 'D', 'A', 'L1']);
});

test('a task can be put right below or right above another, and stays there', () => {
  const store = fresh();
  const [a, b, c] = three(store);
  const move = (task, place, fields = {}) => store.updateTask(task.id, fields, 'you', { move: place });
  assert.equal(move(c, { before: a.id }).moved, true);
  assert.deepEqual(titles(store), ['C', 'A', 'B']);
  move(c, { after: a.id, before: b.id });
  assert.deepEqual(titles(store), ['A', 'C', 'B']);
  move(a, { after: b.id });
  assert.deepEqual(titles(store), ['C', 'B', 'A']);
  // Nothing about the task itself changed, so nothing is logged and there is nothing to undo.
  assert.deepEqual(store.getTask(a.id, { withActivity: true }).activity.map((entry) => entry.kind), ['create']);
  // Editing a task, finishing it and taking that back all leave it where it was.
  store.updateTask(b.id, { title: 'B again', due_date: addDays(TODAY, 9) });
  store.updateTask(b.id, { status: 'done' });
  store.updateTask(b.id, { status: 'open' });
  assert.deepEqual(titles(store), ['C', 'B again', 'A']);
});

test('dropped into a place in another group, it takes that place and that level', () => {
  const store = fresh();
  const [a, b] = three(store);
  const [x, y] = ['X', 'Y'].map((title) => store.addTask({ title, category: 'Work', urgency: 'later' }));
  const result = store.updateTask(a.id, { urgency: 'later' }, 'you', { move: { after: x.id, before: y.id } });
  assert.equal(result.task.urgency, 'later');
  assert.deepEqual(titles(store), ['B', 'C', 'X', 'A', 'Y']);
  // A neighbour that is gone is ignored; the other one still places it.
  store.updateTask(x.id, { status: 'done' });
  store.updateTask(b.id, { urgency: 'later' }, 'you', { move: { after: x.id, before: y.id } });
  assert.deepEqual(titles(store), ['C', 'A', 'B', 'Y']);
  // With neither neighbour left, it goes to the bottom of the group it joins,
  store.updateTask(y.id, { urgency: 'soon' }, 'you', { move: { after: 9999 } });
  assert.deepEqual(titles(store), ['C', 'Y', 'A', 'B']);
  // and stays where it is when it joins none.
  assert.equal(store.updateTask(a.id, {}, 'you', { move: { after: 9999 } }).moved, false);
  assert.throws(() => store.updateTask(a.id, {}, 'you', { move: { after: 'nonsense' } }), /not a task ID/);
});

test('a new task can be put at a place as it is added', () => {
  const store = fresh();
  const [a, b] = three(store);
  store.addTask({ title: 'First', category: 'Work', urgency: 'soon' }, 'you', { move: { before: a.id } });
  store.addTask({ title: 'Between', category: 'Work', urgency: 'soon' }, 'you', { move: { after: a.id, before: b.id } });
  store.addTask({ title: 'Nowhere known', category: 'Work', urgency: 'soon' }, 'you', { move: { before: 9999 } });
  assert.deepEqual(titles(store), ['First', 'A', 'Between', 'B', 'C', 'Nowhere known']);
});

test('putting tasks between the same two over and over never runs out of room', () => {
  const store = fresh();
  const [a, b, c] = three(store);
  for (let turn = 0; turn < 120; turn += 1) {
    const mover = turn % 2 ? b : c;
    store.updateTask(mover.id, {}, 'you', { move: { after: a.id } });
    assert.deepEqual(titles(store), turn % 2 ? ['A', 'B', 'C'] : ['A', 'C', 'B'], `turn ${turn}`);
  }
  const places = store.listTasks().map((task) => task.position);
  assert.equal(new Set(places).size, 3);
});

test('back to date order, for one category, without disturbing the other', () => {
  const store = fresh();
  const add = (title, category, due) => store.addTask({ title, category, urgency: 'soon', due_date: due ? addDays(TODAY, due) : undefined });
  add('W none', 'Work');
  add('P late', 'Personal', 9);
  add('W late', 'Work', 8);
  add('P early', 'Personal', 2);
  add('W early', 'Work', 1);
  assert.deepEqual(titles(store), ['W none', 'P late', 'W late', 'P early', 'W early']);
  assert.equal(store.sortByDue({ category: 'Work' }), 3);
  assert.deepEqual(titles(store, { category: 'Work' }), ['W early', 'W late', 'W none']);
  assert.deepEqual(titles(store, { category: 'Personal' }), ['P late', 'P early'], 'left as it was');
  store.sortByDue();
  assert.deepEqual(titles(store), ['W early', 'P early', 'W late', 'P late', 'W none']);
});

test('a list from before tasks had places opens in the order it was already in', () => {
  const dir = mkdtempSync(join(tmpdir(), 'todo-order-'));
  const path = join(dir, 'todo.db');
  try {
    const before = new Store(path, { now: () => NOW });
    before.addTask({ title: 'Soon, no date', category: 'Work', urgency: 'soon' });
    before.addTask({ title: 'Soon, due later', category: 'Work', urgency: 'soon', due_date: addDays(TODAY, 5) });
    before.addTask({ title: 'Soon, due sooner', category: 'Work', urgency: 'soon', due_date: addDays(TODAY, 2) });
    before.addTask({ title: 'Now', category: 'Work', urgency: 'now' });
    before.addTask({ title: 'Later but overdue', category: 'Work', urgency: 'later', due_date: addDays(TODAY, -1) });
    const done = before.addTask({ title: 'Finished', category: 'Work', urgency: 'now' });
    before.updateTask(done.id, { status: 'done' });
    before.close();
    // Take the database back to how it was before this change.
    const raw = new DatabaseSync(path);
    raw.exec('ALTER TABLE tasks DROP COLUMN position');
    raw.close();

    const after = new Store(path, { now: () => NOW });
    assert.deepEqual(titles(after), ['Later but overdue', 'Now', 'Soon, due sooner', 'Soon, due later', 'Soon, no date']);
    assert.equal(new Set(after.listTasks({ status: 'all' }).map((task) => task.position)).size, 6, 'every task has its own place');
    after.updateTask(done.id, { status: 'open' });
    assert.deepEqual(titles(after, { urgency: 'now' }), ['Later but overdue', 'Now', 'Finished']);
    after.close();
    // Opening it again changes nothing.
    const again = new Store(path, { now: () => NOW });
    assert.deepEqual(titles(again, { urgency: 'soon' }), ['Soon, due sooner', 'Soon, due later', 'Soon, no date']);
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('this device puts tasks in the same places as the server does', () => {
  const store = fresh();
  const [a, b, c] = three(store);
  const [x, y] = ['X', 'Y'].map((title) => store.addTask({ title, category: 'Personal', urgency: 'later' }));
  const due = store.addTask({ title: 'Due', category: 'Work', urgency: 'someday', due_date: TODAY });
  const list = { tasks: structuredClone(store.listTasks()), categories: store.categories(), timer: null, closed: [] };
  let made = 0;
  const same = (label) => {
    derive(list.tasks, TODAY);
    const local = [...list.tasks].sort(compare).map((task) => [task.title, task.position, task.pinned]);
    assert.deepEqual(local, store.listTasks().map((task) => [task.title, task.position, task.pinned]), label);
  };
  const patch = (task, body) => {
    const { move, ...fields } = body;
    store.updateTask(task.id, fields, 'you', { move });
    applyLocal(list, { at: NOW.toISOString(), method: 'PATCH', path: `/tasks/${task.id}`, body, local: {} });
    same(`${task.title} ${JSON.stringify(body)}`);
  };
  const add = (body) => {
    const { move, ...fields } = body;
    const task = store.addTask(fields, 'you', { move });
    applyLocal(list, { at: NOW.toISOString(), method: 'POST', path: '/tasks', body, local: { id: task.id } });
    made += 1;
    same(`adding ${body.title}`);
    return task;
  };
  same('to begin with');
  patch(c, { move: { before: a.id } });
  patch(a, { move: { after: b.id, before: null } });
  patch(b, { urgency: 'later', move: { after: x.id, before: y.id } });
  patch(x, { urgency: 'now' });
  patch(y, { urgency: 'soon', move: { after: 424242, before: 434343 } });
  patch(due, { move: { before: x.id } });
  const fresh1 = add({ title: 'New one', category: 'Work', urgency: 'soon' });
  patch(fresh1, { move: { before: c.id } });
  patch(c, { status: 'done' });
  add({ title: 'After a finish', category: 'Work', urgency: 'soon' });
  add({ title: 'Put first', category: 'Work', urgency: 'soon', move: { before: a.id } });
  add({ title: 'Put after', category: 'Personal', urgency: 'later', move: { after: b.id, before: null } });
  // Many moves into the same gap: both sides spread the list out again at the same moment.
  for (let turn = 0; turn < 60; turn += 1) patch(turn % 2 ? a : fresh1, { move: { after: y.id } });
  assert.equal(made, 4);
});
