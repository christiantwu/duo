import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store, TodoError, addDays, parseTaskId, todayIn } from '../src/store.js';

const NOW = new Date('2026-11-26T18:00:00Z'); // 10:00 on 26 Nov in Los Angeles
const fresh = () => new Store(':memory:', { now: () => NOW });

test('today follows the owner time zone, not UTC', () => {
  assert.equal(todayIn('America/Los_Angeles', new Date('2026-11-27T05:30:00Z')), '2026-11-26');
  assert.equal(todayIn('America/Los_Angeles', new Date('2026-11-27T09:30:00Z')), '2026-11-27');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
});

test('task refs parse in the forms people and agents type', () => {
  assert.equal(parseTaskId('T-12'), 12);
  assert.equal(parseTaskId('t12'), 12);
  assert.equal(parseTaskId(12), 12);
  assert.throws(() => parseTaskId('twelve'), TodoError);
});

test('starts with Work and Personal', () => {
  assert.deepEqual(fresh().categories().map((c) => c.name), ['Work', 'Personal']);
});

test('a new task stays in the inbox until it has a category and an urgency', () => {
  const store = fresh();
  const bare = store.addTask({ title: '  Buy   milk ' });
  assert.equal(bare.title, 'Buy milk');
  assert.equal(bare.status, 'inbox');
  assert.equal(bare.ref, 'T-1');

  const half = store.updateTask(bare.id, { category: 'personal' }).task;
  assert.equal(half.status, 'inbox');
  assert.equal(half.category, 'Personal');

  const sorted = store.updateTask(bare.id, { urgency: 'soon' }).task;
  assert.equal(sorted.status, 'open');

  const unsorted = store.updateTask(bare.id, { urgency: null }).task;
  assert.equal(unsorted.status, 'inbox');

  assert.equal(store.addTask({ title: 'Sorted at once', category: 'Work', urgency: 'later' }).status, 'open');
});

test('due today or overdue shows under Now whatever level was set', () => {
  const store = fresh();
  const today = store.today();
  const due = store.addTask({ title: 'Due today', category: 'Work', urgency: 'someday', due_date: today });
  const late = store.addTask({ title: 'Late', category: 'Work', urgency: 'later', due_date: addDays(today, -3) });
  const future = store.addTask({ title: 'Future', category: 'Work', urgency: 'later', due_date: addDays(today, 3) });
  assert.equal(due.effective_urgency, 'now');
  assert.equal(due.urgency, 'someday');
  assert.equal(due.overdue, false);
  assert.equal(late.effective_urgency, 'now');
  assert.equal(late.overdue, true);
  assert.equal(future.effective_urgency, 'later');
  assert.equal(due.pinned, true);
  assert.equal(future.pinned, false);
  // Among themselves, due tasks keep the order they were put in.
  assert.deepEqual(store.listTasks({ urgency: 'now' }).map((t) => t.title), ['Due today', 'Late']);
  // A task that is in Now only because of its level sits below everything that is due, even
  // one dragged to the very top.
  const plain = store.addTask({ title: 'Plain now', category: 'Work', urgency: 'now' });
  store.updateTask(plain.id, {}, 'you', { move: { before: due.id } });
  assert.deepEqual(store.listTasks({ urgency: 'now' }).map((t) => t.title), ['Due today', 'Late', 'Plain now']);
});

test('validation refuses bad input with a readable message', () => {
  const store = fresh();
  assert.throws(() => store.addTask({ title: '   ' }), /needs a title/);
  assert.throws(() => store.addTask({ title: 'x', urgency: 'urgent' }), /Urgency must be one of/);
  assert.throws(() => store.addTask({ title: 'x', due_date: '2026-02-30' }), /must be a date/);
  assert.throws(() => store.addTask({ title: 'x', category: 'Hobby' }), /Categories are: Work, Personal/);
  assert.throws(() => store.addTask({ title: 'x', id: 5 }), /cannot be set/);
  assert.throws(() => store.getTask('T-99'), /no task T-99/);
});

test('every change is logged with who made it', () => {
  const store = fresh();
  const task = store.addTask({ title: 'Call supplier', category: 'Work', urgency: 'later' });
  store.updateTask(task.id, { urgency: 'now', due_date: '2026-12-01' }, 'claude (laptop)', { comment: 'Supplier closes Friday' });
  store.addComment(task.id, 'Left a voicemail', 'codex');
  const [comment, update, create] = store.getTask(task.id, { withActivity: true }).activity;
  assert.deepEqual([create.kind, create.actor], ['create', 'you']);
  assert.equal(update.actor, 'claude (laptop)');
  assert.deepEqual(update.changes, { urgency: ['later', 'now'], due_date: [null, '2026-12-01'] });
  assert.equal(update.text, 'Supplier closes Friday');
  assert.deepEqual([comment.kind, comment.actor, comment.text], ['comment', 'codex', 'Left a voicemail']);
});

test('an update that changes nothing writes no log entry', () => {
  const store = fresh();
  const task = store.addTask({ title: 'Same', category: 'Work', urgency: 'later' });
  const result = store.updateTask(task.id, { urgency: 'later', title: 'Same' });
  assert.equal(result.changed, false);
  assert.equal(store.activity(task.id).length, 1);
});

test('an agent change can be undone, and the undo is itself logged', () => {
  const store = fresh();
  const task = store.addTask({ title: 'Sort me' });
  store.updateTask(task.id, { category: 'Work', urgency: 'now' }, 'claude');
  assert.equal(store.getTask(task.id).status, 'open');
  const entry = store.activity(task.id)[0];

  const undone = store.revertActivity(entry.id).task;
  assert.equal(undone.status, 'inbox');
  assert.equal(undone.category, null);
  assert.equal(undone.urgency, null);
  const log = store.activity(task.id);
  assert.equal(log[0].text, 'Undid a change by claude');
  assert.equal(log[1].reverted_by, log[0].id);
  assert.throws(() => store.revertActivity(entry.id), /already undone/);
});

test('undo refuses when the field has changed again since', () => {
  const store = fresh();
  const task = store.addTask({ title: 'Twice', category: 'Work', urgency: 'later' });
  store.updateTask(task.id, { urgency: 'soon' }, 'claude');
  const first = store.activity(task.id)[0];
  store.updateTask(task.id, { urgency: 'now' });
  assert.throws(() => store.revertActivity(first.id), /changed again/);
  assert.equal(store.getTask(task.id).urgency, 'now');
});

test('completing, undoing a completion and reopening', () => {
  const store = fresh();
  const task = store.addTask({ title: 'Finish', category: 'Work', urgency: 'now' });
  const done = store.updateTask(task.id, { status: 'done' }, 'claude').task;
  assert.equal(done.status, 'done');
  assert.ok(done.completed_at);
  assert.equal(store.listTasks().length, 0);
  assert.equal(store.listTasks({ status: 'done' }).length, 1);
  const back = store.revertActivity(store.activity(task.id)[0].id).task;
  assert.equal(back.status, 'open');
  assert.equal(back.completed_at, null);
});

test('a finished task can be deleted for good; one still on the list cannot', () => {
  const store = fresh();
  const spare = store.addTask({ title: 'Added twice by mistake', category: 'Work', urgency: 'soon' });
  const keep = store.addTask({ title: 'Real work', category: 'Work', urgency: 'soon' });
  store.updateTask(keep.id, { blocked_by: [spare.id] });
  store.addComment(spare.id, 'a note on it');
  store.addTimeEntry(spare.id, { minutes: 30 });
  assert.equal(store.timeSummary(7).you, 1800);

  // Only a finished task: nothing on the list can disappear by accident.
  assert.throws(() => store.deleteTask(spare.id), /still on the list/);
  store.updateTask(spare.id, { status: 'done' });

  const gone = store.deleteTask(spare.id);
  assert.equal(gone.ref, 'T-1');
  assert.equal(gone.title, 'Added twice by mistake');
  assert.equal(gone.seconds, 1800);
  assert.equal(gone.entries, 1);
  assert.deepEqual(gone.unlinked.map((t) => t.ref), ['T-2']);
  assert.throws(() => store.getTask(spare.id), /no task T-1/);
  assert.throws(() => store.deleteTask(spare.id), /no task T-1/);
  // Nothing of it is left behind.
  for (const [table, column] of [['activity', 'task_id'], ['time_entries', 'task_id'], ['tasks', 'id']]) {
    assert.equal(store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).get(spare.id).n, 0, table);
  }
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM task_links').get().n, 0);
  // The task that waited for it stays, and simply stops listing it.
  const left = store.getTask(keep.id);
  assert.equal(left.status, 'open');
  assert.deepEqual(left.blocked_by, []);
  assert.equal(left.held, false);
  // The time goes with it, so the totals drop; the number is retired, not reused.
  assert.equal(store.timeSummary(7).you, 0);
  assert.equal(store.addTask({ title: 'Later task' }).ref, 'T-3');
});

test('waiting carries a waiting-on line that clears when the task resumes', () => {
  const store = fresh();
  const task = store.addTask({ title: 'COI', category: 'Work', urgency: 'soon' });
  const waiting = store.updateTask(task.id, { waiting_on: 'the broker' }).task;
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.waiting_on, 'the broker');
  const resumed = store.updateTask(task.id, { status: 'open' }).task;
  assert.equal(resumed.status, 'open');
  assert.equal(resumed.waiting_on, '');
  assert.equal(store.addTask({ title: 'Parked', waiting_on: 'someone' }).status, 'waiting');
});

test('next task: Now, then Soon, in the order of the list; skips waiting, inbox and deferred', () => {
  const store = fresh();
  const today = store.today();
  assert.equal(store.nextTask(), null);
  store.addTask({ title: 'Later thing', category: 'Work', urgency: 'later' });
  assert.equal(store.nextTask(), null, 'Later is never offered');
  store.addTask({ title: 'Soon old', category: 'Work', urgency: 'soon' });
  store.addTask({ title: 'Soon due', category: 'Personal', urgency: 'soon', due_date: addDays(today, 2) });
  assert.equal(store.nextTask().title, 'Soon old', 'a due date that has not arrived does not jump the queue');
  const soonDue = store.listTasks().find((task) => task.title === 'Soon due');
  store.updateTask(soonDue.id, {}, 'you', { move: { before: store.nextTask().id } });
  assert.equal(store.nextTask().title, 'Soon due', 'dragging it to the top does');
  store.addTask({ title: 'Now plain', category: 'Personal', urgency: 'now' });
  store.addTask({ title: 'Overdue someday', category: 'Work', urgency: 'someday', due_date: addDays(today, -1) });
  store.addTask({ title: 'Now but deferred', category: 'Work', urgency: 'now', not_before: addDays(today, 5) });
  store.addTask({ title: 'Now but waiting', category: 'Work', urgency: 'now', waiting_on: 'x' });
  store.addTask({ title: 'Inbox item' });
  assert.equal(store.nextTask().title, 'Overdue someday');
  assert.equal(store.nextTask({ category: 'Personal' }).title, 'Now plain');
  assert.equal(store.nextTask({ category: 'Work' }).title, 'Overdue someday');
  assert.equal(store.nextTask({ owner: 'agent' }), null);
});

test('filters: category, owner, text and status', () => {
  const store = fresh();
  store.addTask({ title: 'Order gloves', category: 'Work', urgency: 'soon', owner: 'agent', notes: 'size L' });
  store.addTask({ title: 'Dentist', category: 'Personal', urgency: 'soon' });
  store.addTask({ title: '50% deposit', category: 'Work', urgency: 'later' });
  assert.deepEqual(store.listTasks({ category: 'Work' }).map((t) => t.title), ['Order gloves', '50% deposit']);
  assert.deepEqual(store.listTasks({ owner: 'agent' }).map((t) => t.title), ['Order gloves']);
  assert.deepEqual(store.listTasks({ query: 'size l' }).map((t) => t.title), ['Order gloves']);
  assert.deepEqual(store.listTasks({ query: '50%' }).map((t) => t.title), ['50% deposit']);
  assert.equal(store.listTasks({ query: '%' }).length, 1, 'wildcards are matched literally');
  assert.deepEqual(store.counts(), { inbox: 0, waiting: 0, blocked: 0, now: 0, soon: 2, later: 1, someday: 0, overdue: 0 });
});

test('categories can be added, renamed and archived only when empty', () => {
  const store = fresh();
  const home = store.addCategory({ name: 'Home' });
  assert.equal(home.name, 'Home');
  assert.throws(() => store.addCategory({ name: 'home' }), /already a category/);
  const task = store.addTask({ title: 'Fix gate', category: 'Home', urgency: 'later' });
  assert.throws(() => store.updateCategory(home.id, { archived: true }), /still has 1 open task/);
  store.updateTask(task.id, { status: 'done' });
  store.updateCategory(home.id, { archived: true });
  assert.deepEqual(store.categories().map((c) => c.name), ['Work', 'Personal']);
  assert.equal(store.updateCategory(1, { name: 'Business' }).name, 'Business');
  assert.equal(store.getTask(task.id).category, 'Home', 'history keeps the archived name');
});

test('change listeners fire on writes', () => {
  const store = fresh();
  let fired = 0;
  store.onChange(() => (fired += 1));
  const task = store.addTask({ title: 'x' });
  store.updateTask(task.id, { title: 'y' });
  store.updateTask(task.id, { title: 'y' });
  store.addComment(task.id, 'note');
  assert.equal(fired, 3);
});
