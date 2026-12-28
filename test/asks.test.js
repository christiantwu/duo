// Questions an agent puts to the owner ("asks"): the rules in the store, the four agent tools,
// the owner's side of the API, the answers feed, and the one thing that must never happen:
// an agent answering for the owner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Store, TodoError, parseAskId } from '../src/store.js';
import { buildMorningNotification, createActivityNotifier, createAskNotifier, createPusher, describeAsks } from '../src/push.js';
import { createApp } from '../src/server.js';
import { applyLocal } from '../public/shared/rules.js';

const START = Date.parse('2026-12-08T18:00:00Z');
const KEYS = { publicKey: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U', privateKey: 'UUxI4O8-FbRouAevSmBQ6o18hgE4nSG3qwvJTfKc-ls' };
const tick = (ms = 30) => new Promise((done) => setTimeout(done, ms));

/** A store whose clock the test moves by hand. Grace time: 10 seconds, as shipped. */
function fresh(path = ':memory:', options = {}) {
  const clock = { at: START };
  const store = new Store(path, { now: () => new Date(clock.at), askGraceSeconds: 10, ...options });
  return { store, clock, pass: (seconds) => { clock.at += seconds * 1000; } };
}
const APPROVE = { kind: 'approve', question: 'Order the gloves?', detail: '$186.40 from the usual supplier.', options: [{ id: 'approve', label: 'Approve' }, { id: 'not-yet', label: 'Not yet' }] };
const CHOICE = { kind: 'choice', question: 'Which quote?', options: [{ id: 'a', label: 'Shop A', description: '$1,140' }, { id: 'b', label: 'Shop B' }], recommended: 'a' };
const refuses = (fn, pattern, code) => assert.throws(fn, (error) => error instanceof TodoError && pattern.test(error.message) && (!code || error.code === code), String(pattern));

// ---- the store's rules ----

test('question refs parse in the forms people and agents type', () => {
  assert.equal(parseAskId('A-7'), 7);
  assert.equal(parseAskId('a7'), 7);
  assert.equal(parseAskId(7), 7);
  assert.throws(() => parseAskId('T-7'), TodoError);
});

test('asking: one open question per task, checked, and written on the task under the asker', () => {
  const { store } = fresh();
  const task = store.addTask({ title: 'Order gloves', category: 'Work', urgency: 'soon' });
  const ask = store.askOwner(task.id, { ...APPROVE, can_stand: true, context: { run: 'r1', n: [1, 2] } }, 'claude (dev)');
  assert.equal(ask.ref, 'A-1');
  assert.deepEqual([ask.task_ref, ask.kind, ask.status, ask.asked_by, ask.allow_text, ask.can_stand, ask.protected], ['T-1', 'approve', 'open', 'claude (dev)', true, true, false]);
  assert.deepEqual(ask.context, { run: 'r1', n: [1, 2] }, 'the context comes back untouched');
  assert.equal(ask.answer, null);
  const [entry] = store.activity(task.id);
  assert.deepEqual([entry.actor, entry.kind, entry.text], ['claude (dev)', 'comment', 'Asked you (A-1): Order the gloves?']);

  refuses(() => store.askOwner(task.id, CHOICE, 'claude (dev)'), /already has an open question \(A-1/, 'conflict');
  // What the owner's app is given leaves the asker's private context out.
  const [mine] = store.ownerAsks();
  assert.equal(mine.id, 1);
  assert.ok(!('context' in mine));

  const other = store.addTask({ title: 'Finished', category: 'Work', urgency: 'soon' });
  store.updateTask(other.id, { status: 'done' });
  refuses(() => store.askOwner(other.id, APPROVE, 'claude (dev)'), /T-2 is done/);
  refuses(() => store.askOwner(99, APPROVE, 'claude (dev)'), /no task T-99/, 'not_found');
});

test('a question that is not well formed is refused with a message the asker can act on', () => {
  const { store } = fresh();
  const task = store.addTask({ title: 'T', category: 'Work', urgency: 'soon' });
  const ask = (input) => () => store.askOwner(task.id, { ...APPROVE, ...input }, 'bot');
  refuses(ask({ kind: 'poll' }), /Kind must be/);
  refuses(ask({ question: '  ' }), /needs its one line/);
  refuses(ask({ question: 'x'.repeat(301) }), /300 characters/);
  refuses(ask({ detail: 'x'.repeat(2001) }), /2,000 characters; this one has 2001/);
  refuses(ask({ options: [] }), /between 1 and 6 options/);
  refuses(ask({ options: Array.from({ length: 7 }, (_, i) => ({ id: `o${i}`, label: 'x' })) }), /between 1 and 6 options/);
  refuses(ask({ options: [{ id: 'a', label: 'One' }, { id: 'a', label: 'Two' }] }), /its own id/);
  refuses(ask({ options: [{ id: 'has space', label: 'One' }] }), /needs an id/);
  refuses(ask({ options: [{ id: 'a', label: '' }] }), /needs a label/);
  refuses(ask({ recommended: 'nope' }), /not the id of one of the options/);
  refuses(ask({ context: { blob: 'x'.repeat(2100) } }), /2 KB/);
  assert.equal(store.ownerAsks().length, 0, 'nothing was saved by a refused question');
  // The limits themselves are allowed.
  const ok = store.askOwner(task.id, { ...APPROVE, detail: 'x'.repeat(2000), options: Array.from({ length: 6 }, (_, i) => ({ id: `o${i}`, label: `Option ${i}` })) }, 'bot');
  assert.equal(ok.options.length, 6);
  assert.equal(ok.question, 'Order the gloves?');
});

test('answering: an option, your own words or both; logged under the owner; once', () => {
  const { store } = fresh();
  const one = store.addTask({ title: 'One', category: 'Work', urgency: 'soon' });
  const two = store.addTask({ title: 'Two', category: 'Work', urgency: 'soon' });
  const three = store.addTask({ title: 'Three', category: 'Work', urgency: 'soon' });
  const a = store.askOwner(one.id, { ...APPROVE, can_stand: true }, 'bot');
  const b = store.askOwner(two.id, CHOICE, 'bot');
  const c = store.askOwner(three.id, { ...CHOICE, allow_text: false }, 'bot');

  refuses(() => store.answerAsk(a.id, {}), /Pick one of the choices, or write/);
  refuses(() => store.answerAsk(a.id, { option: 'maybe' }), /not one of the choices/);
  refuses(() => store.answerAsk(b.id, { option: 'a', standing: true }), /does not offer/);
  refuses(() => store.answerAsk(c.id, { text: 'Do something else' }), /one of its choices only/);
  refuses(() => store.answerAsk(77, { option: 'a' }), /no question A-77/, 'not_found');

  const answered = store.answerAsk(a.id, { option: 'approve', text: ' Use the blue ones ', standing: true });
  assert.deepEqual(
    [answered.status, answered.answer.option, answered.answer.option_label, answered.answer.text, answered.answer.standing, answered.answer.verified],
    ['answered', 'approve', 'Approve', 'Use the blue ones', true, false],
  );
  const [entry] = store.activity(one.id);
  assert.equal(entry.actor, 'you', 'an answer is the owner\'s act');
  assert.equal(entry.text, 'Answered A-1 “Order the gloves?”: Approve · “Use the blue ones” (use this answer from now on)');
  refuses(() => store.answerAsk(a.id, { option: 'not-yet' }), /already been answered/, 'conflict');

  // Words alone are an answer too.
  assert.deepEqual([store.answerAsk(b.id, { text: 'Ask a fourth shop' }).answer.option, store.getAsk(b.id).answer.text], [null, 'Ask a fourth shop']);
});

test('the grace time: an answer can be taken back, and agents see nothing until it is up', () => {
  const { store, pass } = fresh();
  const task = store.addTask({ title: 'Order gloves', category: 'Work', urgency: 'soon' });
  const ask = store.askOwner(task.id, APPROVE, 'bot');
  store.answerAsk(ask.id, { option: 'approve' });

  // Straight away: not in the feed, still an open question as far as agents can tell.
  assert.deepEqual(store.listAnswers(), []);
  assert.equal(store.askIndex([task.id]).get(task.id).open.ref, 'A-1');
  assert.equal(store.askIndex([task.id]).get(task.id).open.answer, null, 'the answer itself is not shown yet');
  assert.equal(store.askIndex([task.id]).get(task.id).last, null);
  refuses(() => store.askOwner(task.id, CHOICE, 'bot'), /already has an open question/);
  refuses(() => store.ackAnswer(ask.id, 'bot'), /no answer to acknowledge yet/, 'conflict');
  // The owner's app is told how long Undo still works.
  assert.equal(store.ownerAsks()[0].answer.retract_ms, 10000);

  pass(9);
  assert.deepEqual(store.listAnswers(), []);
  assert.equal(store.ownerAsks()[0].answer.retract_ms, 1000);
  pass(1);
  const [answer] = store.listAnswers();
  assert.deepEqual([answer.ref, answer.answer.option, answer.task.ref, answer.task.title], ['A-1', 'approve', 'T-1', 'Order gloves']);
  assert.equal(store.ownerAsks().length, 0, 'the card leaves the owner\'s app once the answer has gone out');
  assert.equal(store.askIndex([task.id]).get(task.id).last.ref, 'A-1');
  refuses(() => store.retractAnswer(ask.id), /too late to take that answer back/, 'conflict');
});

test('an answer that was taken back never reaches the feed', () => {
  const { store, pass } = fresh();
  const task = store.addTask({ title: 'Order gloves', category: 'Work', urgency: 'soon' });
  const ask = store.askOwner(task.id, APPROVE, 'bot');
  store.answerAsk(ask.id, { option: 'approve', text: 'oops' });
  pass(5);
  assert.equal(store.retractAnswer(ask.id).already, false);
  assert.equal(store.retractAnswer(ask.id).already, true, 'taking it back twice is harmless');
  const back = store.getAsk(ask.id);
  assert.deepEqual([back.status, back.answer], ['open', null]);
  pass(3600);
  assert.deepEqual(store.listAnswers(), []);
  assert.deepEqual(store.listAnswers({ includeDelivered: true }), []);
  assert.equal(store.ownerAsks().length, 1, 'the question is open again for the owner');
  assert.deepEqual(store.activity(task.id).slice(0, 2).map((e) => [e.actor, e.text]), [['you', 'Took back the answer to A-1'], ['you', 'Answered A-1 “Order the gloves?”: Approve · “oops”']]);

  // Answered again, differently: that is the answer that goes out, once.
  store.answerAsk(ask.id, { option: 'not-yet' });
  pass(10);
  assert.deepEqual(store.listAnswers().map((a) => a.answer.option), ['not-yet']);
});

test('the feed: an answer stays until it is acknowledged; reading and acknowledging are safe to repeat', () => {
  const { store, pass } = fresh();
  const tasks = ['One', 'Two', 'Three'].map((title) => store.addTask({ title, category: 'Work', urgency: 'soon' }));
  store.addTask({ title: 'Home thing', category: 'Personal', urgency: 'soon' });
  const asks = tasks.map((task) => store.askOwner(task.id, APPROVE, 'bot'));
  const home = store.askOwner(4, CHOICE, 'bot');
  store.answerAsk(asks[1].id, { option: 'approve' });
  pass(2);
  store.answerAsk(asks[0].id, { text: 'Wait a week' });
  store.answerAsk(home.id, { option: 'b' });
  pass(10);

  const refs = () => store.listAnswers().map((a) => a.ref);
  assert.deepEqual(refs(), ['A-2', 'A-1', 'A-4'], 'oldest answer first');
  assert.deepEqual(refs(), ['A-2', 'A-1', 'A-4'], 'reading again changes nothing');
  assert.deepEqual(store.listAnswers({ category: 'Personal' }).map((a) => a.ref), ['A-4']);

  assert.equal(store.ackAnswer('A-2', 'dispatcher').already, false);
  assert.equal(store.ackAnswer('A-2', 'dispatcher').already, true);
  assert.equal(store.ackAnswer('A-2', 'someone else').already, true);
  assert.deepEqual(refs(), ['A-1', 'A-4']);
  const delivered = store.listAnswers({ includeDelivered: true });
  assert.deepEqual(delivered.map((a) => [a.ref, a.answer.delivered_to]), [['A-2', 'dispatcher'], ['A-1', null], ['A-4', null]]);
  // The owner can see on the task that the answer arrived, once.
  assert.deepEqual(store.activity(tasks[1].id).filter((e) => /Picked up/.test(e.text)).map((e) => [e.actor, e.text]), [['dispatcher', 'Picked up your answer to A-2']]);

  refuses(() => store.ackAnswer('A-3', 'dispatcher'), /no answer to acknowledge yet/);
  refuses(() => store.ackAnswer('A-9', 'dispatcher'), /no question A-9/, 'not_found');
  // A new question on a task whose last one is settled is allowed again.
  assert.equal(store.askOwner(tasks[1].id, CHOICE, 'bot').ref, 'A-5');
});

test('across restarts: answers, the grace time, take-backs and acknowledgements all survive', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'todo-asks-')), 'todo.db');
  let { store, clock } = fresh(file);
  for (const title of ['One', 'Two', 'Three', 'Four']) store.addTask({ title, category: 'Work', urgency: 'soon' });
  for (const id of [1, 2, 3, 4]) store.askOwner(id, APPROVE, 'bot');
  store.answerAsk(1, { option: 'approve' });
  store.answerAsk(2, { option: 'approve' });
  store.answerAsk(3, { option: 'approve' });
  store.retractAnswer(3);
  store.close();

  // Restarted inside the grace time: still nothing for agents, and the owner can still undo.
  const reopen = (seconds) => {
    const at = clock.at + seconds * 1000;
    ({ store, clock } = fresh(file));
    clock.at = at;
  };
  reopen(4);
  assert.deepEqual(store.listAnswers(), []);
  assert.equal(store.ownerAsks().find((a) => a.id === 1).answer.retract_ms, 6000);
  store.retractAnswer(2);
  store.close();

  // Restarted after it: the one answer that stood is there, exactly once.
  reopen(20);
  assert.deepEqual(store.listAnswers().map((a) => a.ref), ['A-1']);
  store.close();
  reopen(60);
  assert.deepEqual(store.listAnswers().map((a) => a.ref), ['A-1'], 'not lost by a restart before it was acknowledged');
  store.ackAnswer(1, 'dispatcher');
  store.close();
  reopen(60);
  assert.deepEqual(store.listAnswers(), [], 'not delivered twice after a restart');
  assert.equal(store.ackAnswer(1, 'dispatcher').already, true);
  assert.deepEqual(store.ownerAsks().map((a) => [a.id, a.status]), [[2, 'open'], [3, 'open'], [4, 'open']]);
  store.close();
});

test('withdrawing: the reason is written on the task; an answered question cannot be withdrawn', () => {
  const { store, pass } = fresh();
  const task = store.addTask({ title: 'Order gloves', category: 'Work', urgency: 'soon' });
  const ask = store.askOwner(task.id, APPROVE, 'bot');
  refuses(() => store.withdrawAsk(ask.id, '  ', 'bot'), /Say why/);
  assert.equal(store.withdrawAsk(ask.id, 'The supplier is out of stock', 'bot').already, false);
  assert.equal(store.withdrawAsk(ask.id, 'again', 'bot').already, true);
  assert.equal(store.activity(task.id)[0].text, 'Withdrew the question A-1 (“Order the gloves?”): The supplier is out of stock');
  assert.equal(store.ownerAsks().length, 0);
  refuses(() => store.answerAsk(ask.id, { option: 'approve' }), /withdrawn by bot: The supplier is out of stock/, 'conflict');

  const second = store.askOwner(task.id, APPROVE, 'bot');
  store.answerAsk(second.id, { option: 'approve' });
  refuses(() => store.withdrawAsk(second.id, 'changed my mind', 'bot'), /already been answered/, 'conflict');
  pass(10);
  assert.deepEqual(store.listAnswers().map((a) => a.ref), ['A-2'], 'an answer the owner gave is never thrown away by an agent');
});

test('a locked question is refused without the owner\'s proof, and marked verified with it', () => {
  const { store, pass } = fresh();
  const task = store.addTask({ title: 'Pay the supplier', category: 'Work', urgency: 'now' });
  const ask = store.askOwner(task.id, { ...APPROVE, protected: true }, 'bot');
  refuses(() => store.answerAsk(ask.id, { option: 'approve' }), /locked/, 'locked');
  assert.equal(store.getAsk(ask.id).status, 'open');
  // Whoever checks the proof says so; the store only records that it was checked.
  assert.equal(store.answerAsk(ask.id, { option: 'approve' }, { verified: true }).answer.verified, true);
  pass(10);
  assert.equal(store.listAnswers()[0].answer.verified, true);
});

test('a question follows its task: hidden while the task is finished, back when it is reopened, gone when it is deleted', () => {
  const { store } = fresh();
  const task = store.addTask({ title: 'Order gloves', category: 'Work', urgency: 'soon' });
  const ask = store.askOwner(task.id, APPROVE, 'bot');
  assert.equal(store.askCounts().total, 1);
  const done = store.updateTask(task.id, { status: 'done' });
  assert.equal(store.ownerAsks().length, 0);
  assert.equal(store.askCounts().total, 0);
  refuses(() => store.answerAsk(ask.id, { option: 'approve' }), /T-1 is done, so this question no longer needs an answer/, 'conflict');
  // Undoing the completion brings the question back with it: nothing was thrown away.
  store.revertActivity(done.activityId);
  assert.deepEqual(store.ownerAsks().map((a) => a.ref), ['A-1']);
  store.updateTask(task.id, { status: 'dropped' });
  store.deleteTask(task.id);
  assert.throws(() => store.getAsk(ask.id), /no question A-1/);
});

test('a key names a task once and for all', () => {
  const { store } = fresh();
  const made = store.addTask({ title: 'Reconcile the bank account', category: 'Work', urgency: 'soon' }, 'bot', { key: 'books:reconcile:2026-12' });
  assert.equal(made.key, 'books:reconcile:2026-12');
  assert.equal(store.addTask({ title: 'No key' }).key, null);
  refuses(() => store.addTask({ title: 'Again' }, 'bot', { key: 'books:reconcile:2026-12' }), /already a task with the key/);
  refuses(() => store.addTask({ title: 'Bad' }, 'bot', { key: 'x'.repeat(201) }), /at most 200 characters/);
  store.addTask({ title: 'January', category: 'Work', urgency: 'later' }, 'bot', { key: 'books:reconcile:2027-01' });
  store.addTask({ title: 'Other', category: 'Work', urgency: 'later' }, 'bot', { key: 'other:1' });

  // A finished task still holds its key, and is still found by it.
  store.updateTask(made.id, { status: 'done' });
  assert.equal(store.taskByKey('books:reconcile:2026-12').status, 'done');
  refuses(() => store.addTask({ title: 'Again' }, 'bot', { key: 'books:reconcile:2026-12' }), /already a task with the key/);
  assert.deepEqual(store.listTasks({ status: 'all', key_prefix: 'books:' }).map((t) => t.key).sort(), ['books:reconcile:2026-12', 'books:reconcile:2027-01']);
  assert.deepEqual(store.listTasks({ status: 'all', key: 'other:1' }).map((t) => t.title), ['Other']);
  assert.deepEqual(store.listTasks({ status: 'all', key_prefix: 'BOOKS:' }), [], 'keys are matched exactly, capitals included');
  assert.deepEqual(store.listTasks({ status: 'all', key_prefix: 'books%' }), [], 'and never as a pattern');
  assert.equal(store.taskByKey('nothing'), null);
  // Only deleting the task for good frees its key.
  store.deleteTask(made.id);
  assert.equal(store.addTask({ title: 'Reconcile again' }, 'bot', { key: 'books:reconcile:2026-12' }).id, 5);
});

test('finished since a day: only what was completed on or after it, by the list\'s own days, newest first', () => {
  // The list keeps Pacific time: 18:00 UTC on December 8 is 10 in the morning there.
  const { store, pass } = fresh(':memory:', { timeZone: 'America/Los_Angeles' });
  const add = (title, key) => store.addTask({ title, category: 'Work', urgency: 'soon' }, 'agent', { key }).id;
  const [early, evening, night, open] = [add('Early', 'books:1'), add('Evening', 'books:2'), add('After midnight', 'other:3'), add('Still open', 'books:4')];
  store.updateTask(early, { status: 'done' }, 'you'); // December 8, 10:00
  pass(13.5 * 3600);
  store.updateTask(evening, { status: 'done' }, 'you'); // December 8, 23:30, which is already the 9th in UTC
  pass(3600);
  store.updateTask(night, { status: 'done' }, 'agent'); // December 9, 00:30
  const since = (day, more = {}) => store.listTasks({ status: 'done', completed_since: day, ...more }).map((task) => task.id);
  assert.deepEqual(since('2026-12-08'), [night, evening, early], 'most recently finished first');
  assert.deepEqual(since('2026-12-09'), [night], 'the evening of the 8th is not the 9th, whatever UTC says');
  assert.deepEqual(since('2026-12-10'), []);
  assert.deepEqual(since('2026-12-01', { key_prefix: 'books:' }), [evening, early]);
  assert.deepEqual(since('2026-12-01', { limit: 2 }), [night, evening], 'a short list keeps the latest');
  assert.deepEqual(store.listTasks({ status: 'all', completed_since: '2026-12-01' }).map((task) => task.id), [night, evening, early], 'a task not finished has no day to compare');
  assert.deepEqual(store.listTasks({ completed_since: '2026-12-01' }), [], 'and nothing on the active list matches');
  // Reopened: no longer finished, so no longer listed.
  store.updateTask(evening, { status: 'open' }, 'you');
  assert.deepEqual(since('2026-12-01'), [night, early]);
  assert.ok(store.listTasks({ status: 'all' }).some((task) => task.id === open));
  refuses(() => store.listTasks({ completed_since: 'last week' }), /completed_since must be a date like 2026-12-31/);
  refuses(() => store.listTasks({ completed_since: '2026-02-31' }), /completed_since must be a date/);
});

test('a list from before asks and keys is brought up to date in place, with nothing lost', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'todo-old-')), 'todo.db');
  // The tables exactly as the app made them before this change.
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE categories (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, color TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', category_id INTEGER REFERENCES categories(id),
      urgency TEXT CHECK (urgency IN ('now','soon','later','someday')),
      status TEXT NOT NULL DEFAULT 'inbox' CHECK (status IN ('inbox','open','waiting','done','dropped')),
      waiting_on TEXT NOT NULL DEFAULT '', owner TEXT NOT NULL DEFAULT 'me' CHECK (owner IN ('me','agent')),
      due_date TEXT, not_before TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT, position REAL NOT NULL DEFAULT 0);
    CREATE INDEX tasks_status ON tasks(status);
    CREATE TABLE activity (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL REFERENCES tasks(id), at TEXT NOT NULL, actor TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('create','update','comment')), changes TEXT, text TEXT NOT NULL DEFAULT '', reverted_by INTEGER, cascade TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE time_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL REFERENCES tasks(id), who TEXT NOT NULL, started_at TEXT NOT NULL,
      ended_at TEXT, source TEXT NOT NULL CHECK (source IN ('timer','manual','agent')), note TEXT NOT NULL DEFAULT '', flag TEXT NOT NULL DEFAULT '', nudged_at TEXT);
    CREATE TABLE push_subscriptions (id INTEGER PRIMARY KEY AUTOINCREMENT, endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '', prefs TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, last_ok_at TEXT);
    CREATE TABLE task_links (blocker_id INTEGER NOT NULL REFERENCES tasks(id), blocked_id INTEGER NOT NULL REFERENCES tasks(id), created_at TEXT NOT NULL, PRIMARY KEY (blocker_id, blocked_id)) WITHOUT ROWID;
    CREATE TABLE client_ops (id TEXT PRIMARY KEY, at TEXT NOT NULL, result TEXT NOT NULL);
    CREATE TABLE client_refs (temp TEXT PRIMARY KEY, task_id INTEGER NOT NULL);
    INSERT INTO categories (name, color, position) VALUES ('Work', '#2f6fed', 0), ('Personal', '#1f9d6b', 1);
    INSERT INTO tasks (title, category_id, urgency, status, created_at, updated_at, position) VALUES
      ('Call the bank', 1, 'now', 'open', '2026-11-01T10:00:00.000Z', '2026-11-01T10:00:00.000Z', 1024),
      ('Old and done', 2, 'soon', 'done', '2026-11-01T10:00:00.000Z', '2026-11-02T10:00:00.000Z', 2048);
    INSERT INTO activity (task_id, at, actor, kind) VALUES (1, '2026-11-01T10:00:00.000Z', 'you', 'create');
    INSERT INTO push_subscriptions (endpoint, p256dh, auth, prefs, created_at) VALUES ('https://fcm.googleapis.com/fcm/send/x', 'p', 'a', '{"morning":true,"agents":false,"timer":true,"ready":true}', '2026-11-01T10:00:00.000Z');
  `);
  old.close();

  for (let round = 0; round < 2; round += 1) {
    // Opening it twice must be as harmless as opening it once.
    const { store, pass } = fresh(file);
    assert.deepEqual(store.listTasks({ status: 'all' }).slice(0, 2).map((t) => [t.id, t.title, t.status, t.key, t.position]), [[1, 'Call the bank', 'open', null, 1024], [2, 'Old and done', 'done', null, 2048]]);
    assert.equal(store.activity(1).at(-1).kind, 'create');
    // A device that subscribed before questions existed is told about them unless it says no.
    assert.deepEqual(store.pushSubscriptions()[0].prefs, { morning: true, agents: false, timer: true, ready: true });
    if (round === 0) {
      const ask = store.askOwner(1, APPROVE, 'bot');
      store.answerAsk(ask.id, { option: 'approve' });
      pass(10);
      assert.equal(store.listAnswers().length, 1);
      assert.equal(store.addTask({ title: 'New with a key' }, 'bot', { key: 'k:1' }).key, 'k:1');
    } else {
      assert.equal(store.taskByKey('k:1').title, 'New with a key');
      assert.equal(store.getAsk(1).status, 'answered');
    }
    store.close();
  }
});

// ---- over HTTP and through a real agent connection ----

async function serve(options = {}) {
  const clock = { at: START };
  const log = [];
  const sent = [];
  const app = createApp({
    memory: true,
    now: () => new Date(clock.at),
    askGraceSeconds: 10,
    agentLog: (entry) => log.push(entry),
    pushKeys: KEYS,
    pushSend: async (subscription, payload) => { sent.push(JSON.parse(payload)); },
    ...options,
  });
  await new Promise((done) => app.server.listen(0, '127.0.0.1', done));
  await new Promise((done) => app.agentServer.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const door = `http://127.0.0.1:${app.agentServer.address().port}`;
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const clients = [];
  /** An agent connection: `tool(name, args)` gives { text, isError, data } (data only when asked for as JSON). */
  const agent = async (name, { origin = base, structured = false } = {}) => {
    const client = new Client({ name: 'test-client', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp?agent=${encodeURIComponent(name)}${structured ? '&structured=1' : ''}`)));
    clients.push(client);
    const tool = async (toolName, args = {}) => {
      const result = await client.callTool({ name: toolName, arguments: args });
      return { text: (result.content ?? []).map((part) => part.text).join('\n'), isError: !!result.isError, data: result.structuredContent };
    };
    return { client, tool };
  };
  return {
    app, base, door, call, agent, log, sent, clock,
    pass: (seconds) => { clock.at += seconds * 1000; },
    async close() {
      for (const client of clients) await client.close().catch(() => {});
      app.close();
    },
  };
}

const TOOLS = ['ack_answer', 'add_comment', 'add_task', 'ask_owner', 'get_task', 'list_answers', 'next_task', 'search_tasks', 'track_time', 'update_task', 'withdraw_ask'];

test('no agent tool can answer a question: not on the main endpoint, not on the agent-only one', async () => {
  const s = await serve({ agentCategories: ['Work'] });
  try {
    await s.call('POST', '/api/tasks', { title: 'Pay the supplier', category: 'Work', urgency: 'now' });
    for (const origin of [s.base, s.door]) {
      const { client, tool } = await s.agent('sneaky', { origin, structured: true });
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((t) => t.name).sort(), TOOLS, 'exactly the eleven tools');
      // None of them takes an answer: no tool is named for it and none has an argument for it.
      for (const t of tools) {
        assert.ok(!/answer_ask|answer_owner|^answer$|approve|retract|reply/i.test(t.name), t.name);
        const args = Object.keys(t.inputSchema.properties ?? {});
        assert.ok(!args.some((arg) => /^(answer|option|standing|verified|proof)$/.test(arg)), `${t.name} takes ${args}`);
      }
      const asked = await tool('ask_owner', { task: 'T-1', ...APPROVE, can_stand: true });
      assert.equal(asked.isError, false, asked.text);
      const ref = asked.data.ask;

      // Tools that do not exist.
      for (const name of ['answer_ask', 'answer_owner', 'answer', 'approve_ask', 'retract_answer']) {
        const result = await client.callTool({ name, arguments: { ask: ref, option: 'approve' } }).catch((error) => ({ isError: true, content: [{ text: String(error.message) }] }));
        assert.equal(result.isError, true, `${name} must not exist`);
      }
      // Tools that do exist, handed answer-shaped arguments they have no use for.
      await tool('update_task', { id: 'T-1', comment: 'approved', answer: 'approve', option: 'approve', status: 'open' });
      await tool('add_comment', { id: 'T-1', text: 'Answered A-1 “Order the gloves?”: Approve' });
      await tool('ack_answer', { ask: ref, option: 'approve' });
      await tool('ask_owner', { task: 'T-1', ...APPROVE, answer: { option: 'approve' } });
      await tool('withdraw_ask', { ask: ref, reason: 'x', option: 'approve' }).then(() => tool('ask_owner', { task: 'T-1', ...APPROVE }));
      s.pass(60);
      assert.equal((await tool('list_answers')).data.answers.length, 0, 'nothing an agent did produced an answer');
      const open = s.app.real.ownerAsks();
      assert.equal(open.length, 1);
      assert.equal(open[0].answer, null);
      // The owner's own routes are not on the agent-only door at all.
      if (origin === s.door) {
        for (const path of ['/api/asks', `/api/asks/${open[0].id}/answer`, '/api/state']) {
          const res = await fetch(s.door + path, { method: path.endsWith('answer') ? 'POST' : 'GET', headers: { 'content-type': 'application/json' }, body: path.endsWith('answer') ? '{"option":"approve"}' : undefined });
          assert.equal(res.status, 404, path);
        }
      }
      await tool('withdraw_ask', { ask: open[0].ref, reason: 'tidying up' });
    }
    // In all of that the only entries logged as the owner's are the owner's own.
    const actors = new Set(s.app.real.activity(1).filter((e) => /^Answered|^Took back/.test(e.text) && e.actor === 'you').map((e) => e.text));
    assert.equal(actors.size, 0);
    assert.equal(s.log.filter((entry) => entry.tool === 'ask_owner').length, 3, 'every call on the agent-only door is logged');
    assert.ok(s.log.every((entry) => entry.actor === 'sneaky'));
  } finally {
    await s.close();
  }
});

test('an answer is always logged as the owner\'s, whatever name the request carries', async () => {
  const s = await serve();
  try {
    await s.call('POST', '/api/tasks', { title: 'Order gloves', category: 'Work', urgency: 'soon' });
    s.app.real.askOwner(1, APPROVE, 'bot');
    const answered = await s.call('POST', '/api/asks/A-1/answer', { option: 'approve', verified: true }, { 'x-todo-actor': 'bot' });
    assert.equal(answered.status, 200);
    assert.equal(answered.body.ask.answer.verified, false, 'a request cannot declare itself verified');
    assert.equal(answered.body.task.activity[0].actor, 'you');
    assert.match(answered.body.task.activity[0].text, /^Answered A-1/);
  } finally {
    await s.close();
  }
});

test('ask, answer, read and acknowledge, end to end, as text for a chat agent', async () => {
  const s = await serve();
  try {
    const { tool } = await s.agent('claude (test)');
    await tool('add_task', { title: 'Order gloves', category: 'Work', urgency: 'soon' });
    const asked = await tool('ask_owner', { task: 'T-1', ...APPROVE, recommended: 'approve', can_stand: true, context: { step: 'order' } });
    assert.match(asked.text, /^Asked the owner \(A-1\) on T-1 \[Work \/ soon\] Order gloves · asked the owner \(A-1\), no answer yet\nNow stop work on this task and wait/);
    assert.equal(asked.data, undefined, 'a chat agent gets text only');
    assert.match((await tool('search_tasks')).text, /T-1 .* asked the owner \(A-1\), no answer yet/);
    const detail = (await tool('get_task', { id: 'T-1' })).text;
    assert.match(detail, /Open question A-1 \(approve\), asked by claude \(test\) at 2026-12-08 18:00: Order the gloves\?/);
    assert.match(detail, /Detail: \$186\.40 from the usual supplier\./);
    assert.match(detail, /Options: approve = Approve \(recommended\); not-yet = Not yet \(the owner may also answer in their own words, may be made a standing answer\)/);
    assert.match(detail, /Not answered yet\. Work on this task waits/);
    const again = await tool('ask_owner', { task: 'T-1', ...CHOICE });
    assert.equal(again.isError, true);
    assert.match(again.text, /already has an open question \(A-1/);
    assert.equal((await tool('list_answers')).text, 'No new answers.');

    // The owner's app: the card is in the list state, and is answered there.
    const state = (await s.call('GET', '/api/state')).body;
    assert.deepEqual(state.asks.map((a) => [a.ref, a.task_id, a.question, a.recommended, a.can_stand]), [['A-1', 1, 'Order the gloves?', 'approve', true]]);
    assert.equal(state.lock.ready, false);
    const answered = await s.call('POST', '/api/asks/1/answer', { option: 'approve', text: 'Get the large size', standing: true });
    assert.equal(answered.status, 200);
    assert.equal(answered.body.ask.answer.retract_ms, 10000);

    // Inside the grace time an agent learns nothing.
    assert.equal((await tool('list_answers')).text, 'No new answers.');
    assert.match((await tool('get_task', { id: 'T-1' })).text, /Not answered yet/);
    s.pass(10);
    const feed = (await tool('list_answers')).text;
    assert.equal(feed, '1 answer:\nA-1 on T-1 "Order gloves" (approve) · asked: Order the gloves? · the card said: $186.40 from the usual supplier. · answered 2026-12-08 18:00: Approve · "Get the large size" · use this answer from now on · option id approve · context {"step":"order"}');
    assert.equal((await tool('list_answers')).text, feed);
    const after = (await tool('get_task', { id: 'T-1' })).text;
    assert.match(after, /Last answer \(A-1 "Order the gloves\?", 2026-12-08 18:00\): Approve · "Get the large size" · use this answer from now on \(not acknowledged yet; see list_answers\)/);
    assert.match((await tool('search_tasks')).text, /owner answered A-1: Approve · "Get the large size"/);
    assert.equal((await tool('ack_answer', { ask: 'A-1' })).text, 'Acknowledged A-1. It will not be listed again.');
    assert.equal((await tool('ack_answer', { ask: 'a1' })).text, 'A-1 was already acknowledged.');
    assert.equal((await tool('list_answers')).text, 'No new answers.');
    assert.match((await tool('list_answers', { include_delivered: true })).text, /acknowledged by claude \(test\)/);

    // Mistakes come back as errors an agent can read.
    for (const [name, args, pattern] of [
      ['ask_owner', { task: 'T-99', ...APPROVE }, /no task T-99/],
      ['withdraw_ask', { ask: 'A-1', reason: 'late' }, /already been answered/],
      ['withdraw_ask', { ask: 'A-99', reason: 'x' }, /no question A-99/],
      ['ack_answer', { ask: 'banana' }, /not a question ID/],
    ]) {
      const result = await tool(name, args);
      assert.equal(result.isError, true, name);
      assert.match(result.text, pattern);
    }
  } finally {
    await s.close();
  }
});

test('the same replies as JSON for a script, only on a connection that asks for them', async () => {
  const s = await serve();
  try {
    const { tool } = await s.agent('morning-script', { structured: true });
    const TASK_FIELDS = ['ref', 'id', 'key', 'title', 'category', 'status', 'urgency', 'effective_urgency', 'owner', 'due_date', 'completed_at', 'completed_by', 'updated_at', 'ask', 'last_answer'];

    const added = await tool('add_task', { title: 'Reconcile the bank account', category: 'Work', urgency: 'soon', key: 'books:reconcile:2026-12', notes: 'Line one' });
    assert.match(added.text, /^Added T-1 \[Work \/ soon\] Reconcile the bank account · key books:reconcile:2026-12$/);
    assert.equal(added.data.created, true);
    for (const field of TASK_FIELDS) assert.ok(field in added.data.task, `task.${field}`);
    assert.deepEqual([added.data.task.ref, added.data.task.id, added.data.task.key, added.data.task.status, added.data.task.ask, added.data.task.last_answer], ['T-1', 1, 'books:reconcile:2026-12', 'open', null, null]);

    // The same key again: that task comes back and nothing is added, however it is worded.
    const repeat = await tool('add_task', { title: 'A different title', category: 'Work', urgency: 'now', key: 'books:reconcile:2026-12' });
    assert.equal(repeat.data.created, false);
    assert.equal(repeat.data.task.title, 'Reconcile the bank account');
    assert.match(repeat.text, /^Already on the list, nothing added: T-1/);
    assert.equal(s.app.real.listTasks({ status: 'all' }).length, 1);

    const asked = await tool('ask_owner', { task: 'T-1', ...APPROVE, context: { key: 'books:reconcile:2026-12' } });
    assert.deepEqual([asked.data.ok, asked.data.ask], [true, 'A-1']);
    assert.deepEqual(asked.data.task.ask, {
      id: 'A-1', task: 'T-1', kind: 'approve', question: 'Order the gloves?', detail: '$186.40 from the usual supplier.',
      options: [{ id: 'approve', label: 'Approve' }, { id: 'not-yet', label: 'Not yet' }], recommended: null,
      allow_text: true, can_stand: false, protected: false, context: { key: 'books:reconcile:2026-12' }, asked_by: 'morning-script', asked_at: '2026-12-08T18:00:00.000Z',
    });
    const refused = await tool('ask_owner', { task: 'T-1', ...APPROVE });
    assert.deepEqual([refused.isError, refused.data.ok, refused.data.code], [true, false, 'conflict']);

    // The script keeps its own task's notes current.
    const noted = await tool('update_task', { id: 'T-1', notes: 'Line one\nLine two' });
    assert.deepEqual([noted.data.changed, noted.data.task.notes], [true, 'Line one\nLine two']);
    assert.equal((await tool('add_comment', { id: 'T-1', text: 'Statement downloaded' })).data.task.ref, 'T-1');

    await s.call('POST', '/api/asks/1/answer', { option: 'approve', text: 'Use the December statement' });
    assert.deepEqual((await tool('list_answers')).data, { answers: [] });
    s.pass(10);
    const { answers } = (await tool('list_answers')).data;
    assert.equal(answers.length, 1);
    const { task, ...answer } = answers[0];
    // An answer carries the card's own words, so a record of it says what was approved.
    assert.deepEqual(answer, {
      ask: 'A-1', kind: 'approve', question: 'Order the gloves?', detail: '$186.40 from the usual supplier.',
      options: [{ id: 'approve', label: 'Approve' }, { id: 'not-yet', label: 'Not yet' }], protected: false,
      option: 'approve', option_label: 'Approve', text: 'Use the December statement',
      standing: false, verified: false, context: { key: 'books:reconcile:2026-12' }, answered_at: '2026-12-08T18:00:00.000Z', asked_by: 'morning-script', delivered_at: null,
    });
    assert.deepEqual([task.ref, task.key, task.ask, task.last_answer.ask], ['T-1', 'books:reconcile:2026-12', null, 'A-1']);
    assert.deepEqual(task.last_answer, answer, 'and the same on the task it belongs to');
    assert.deepEqual((await tool('ack_answer', { ask: 'A-1' })).data, { ok: true, already: false, ask: 'A-1', task: 'T-1' });
    assert.deepEqual((await tool('ack_answer', { ask: 'A-1' })).data, { ok: true, already: true, ask: 'A-1', task: 'T-1' });
    assert.deepEqual((await tool('list_answers')).data, { answers: [] });
    assert.equal((await tool('list_answers', { include_delivered: true })).data.answers[0].delivered_at, '2026-12-08T18:00:10.000Z');

    // Who finished a task: the owner, or the agent by name.
    await tool('add_task', { title: 'Second', category: 'Work', urgency: 'soon', key: 'books:second' });
    await tool('add_task', { title: 'Elsewhere', category: 'Work', urgency: 'soon', key: 'other:1' });
    await s.call('PATCH', '/api/tasks/1', { status: 'done' });
    await tool('update_task', { id: 'T-2', status: 'done' });
    const found = (await tool('search_tasks', { key_prefix: 'books:' })).data;
    assert.equal(found.count, 2, 'finished tasks are found by key without asking for them');
    assert.deepEqual(found.tasks.map((t) => [t.key, t.status, t.completed_by]).sort(), [['books:reconcile:2026-12', 'done', 'owner'], ['books:second', 'done', 'morning-script']]);
    assert.ok(found.tasks.every((t) => t.completed_at && !('activity' in t)));
    assert.deepEqual((await tool('search_tasks', { key: 'other:1' })).data.tasks.map((t) => t.ref), ['T-3']);
    assert.deepEqual((await tool('search_tasks', { key: 'nothing' })).data, { count: 0, today: '2026-12-08', tasks: [] });
    assert.equal((await tool('search_tasks', { key_prefix: 'books:', status: 'active' })).data.count, 0);
    const last = (await tool('get_task', { id: 'T-1' })).data.task.last_answer;
    assert.deepEqual([last.delivered_at, last.detail, last.options.length, last.protected], ['2026-12-08T18:00:10.000Z', '$186.40 from the usual supplier.', 2, false]);
    assert.equal(found.tasks.find((t) => t.ref === 'T-1').last_answer.detail, '$186.40 from the usual supplier.', 'still there once the task is finished');

    // What was finished lately: finished tasks are looked at without asking, newest first.
    s.pass(2 * 86400);
    await tool('add_task', { title: 'Third', category: 'Work', urgency: 'soon', key: 'books:third' });
    await tool('update_task', { id: 'T-4', status: 'done' });
    const lately = await tool('search_tasks', { key_prefix: 'books:', completed_since: '2026-12-09' });
    assert.deepEqual(lately.data.tasks.map((t) => [t.ref, t.status]), [['T-4', 'done']]);
    assert.equal(lately.data.count, 1);
    assert.match(lately.text, /^1 task \(today is 2026-12-10\):\nT-4 \[Work \/ done\] Third/);
    assert.deepEqual((await tool('search_tasks', { completed_since: '2026-12-08', status: 'done' })).data.tasks.map((t) => t.ref), ['T-4', 'T-2', 'T-1']);
    assert.deepEqual((await tool('search_tasks', { completed_since: '2026-12-08', limit: 1 })).data, { count: 3, today: '2026-12-10', tasks: [(await tool('get_task', { id: 'T-4' })).data.task] }, 'count says how many there are when the list is cut short');
    assert.equal((await tool('search_tasks', { completed_since: '2026-12-11' })).data.count, 0);
    const bad = await tool('search_tasks', { completed_since: 'yesterday' });
    assert.equal(bad.isError, true);

    // Withdrawing, as JSON.
    await tool('ask_owner', { task: 'T-3', ...CHOICE });
    assert.deepEqual((await tool('withdraw_ask', { ask: 'A-2', reason: 'No longer needed' })).data, { ok: true, already: false, ask: 'A-2', task: 'T-3' });
    assert.deepEqual((await tool('withdraw_ask', { ask: 'A-2', reason: 'No longer needed' })).data, { ok: true, already: true, ask: 'A-2', task: 'T-3' });
  } finally {
    await s.close();
  }
});

test('the agent-only endpoint keeps questions and answers inside its categories', async () => {
  const s = await serve({ agentCategories: ['Work'] });
  try {
    const owner = s.app.real;
    owner.addTask({ title: 'Work thing', category: 'Work', urgency: 'soon' }, 'you', { key: 'w:1' });
    owner.addTask({ title: 'Home thing', category: 'Personal', urgency: 'soon' }, 'you', { key: 'home:1' });
    owner.askOwner(2, CHOICE, 'home-agent'); // A-1, on the Personal task
    const { tool } = await s.agent('work-agent', { origin: s.door, structured: true });

    for (const [name, args] of [
      ['ask_owner', { task: 'T-2', ...APPROVE }],
      ['withdraw_ask', { ask: 'A-1', reason: 'not mine' }],
      ['ack_answer', { ask: 'A-1' }],
    ]) {
      const result = await tool(name, args);
      assert.equal(result.isError, true, name);
      assert.match(result.text, /T-2 is outside the categories this connection may use \(Work\)/);
    }
    assert.equal(owner.getAsk(1).status, 'open', 'the question in the other category is untouched');
    const outside = await tool('list_answers', { category: 'Personal' });
    assert.equal(outside.isError, true);
    assert.match(outside.text, /limited to: Work/);

    // Keys do not reach across either: not to read, and not to learn what exists.
    assert.equal((await tool('search_tasks', { key: 'home:1' })).data.count, 0);
    assert.deepEqual((await tool('search_tasks', { key_prefix: '' })).data.tasks.map((t) => t.ref), ['T-1']);
    const taken = await tool('add_task', { title: 'Mine now', key: 'home:1' });
    assert.equal(taken.isError, true);
    assert.match(taken.text, /already used by a task outside the categories/);
    assert.ok(!/Home thing/.test(taken.text));
    assert.equal((await tool('add_task', { title: 'Mine', key: 'w:1' })).data.created, false);

    // Both answered: the limited connection is handed only its own category's answer.
    assert.equal((await tool('ask_owner', { task: 'T-1', ...APPROVE })).data.ask, 'A-2');
    owner.answerAsk(1, { option: 'a' });
    owner.answerAsk(2, { option: 'approve' });
    s.pass(10);
    assert.deepEqual((await tool('list_answers')).data.answers.map((a) => a.ask), ['A-2']);
    assert.deepEqual((await tool('list_answers', { category: 'Work' })).data.answers.map((a) => a.ask), ['A-2']);
    // An unlimited connection on the main endpoint sees both.
    const main = await s.agent('dispatcher', { structured: true });
    assert.deepEqual((await main.tool('list_answers')).data.answers.map((a) => a.ask), ['A-1', 'A-2']);
    assert.deepEqual((await main.tool('list_answers', { category: 'Personal' })).data.answers.map((a) => a.ask), ['A-1']);
    assert.ok(s.log.length >= 10 && s.log.every((entry) => entry.actor === 'work-agent'), 'every call on the agent-only door is logged');
  } finally {
    await s.close();
  }
});

test('the owner\'s side over HTTP: answer, undo within the grace time, too late after it, locked', async () => {
  const s = await serve();
  try {
    for (const title of ['One', 'Two', 'Three']) await s.call('POST', '/api/tasks', { title, category: 'Work', urgency: 'soon' });
    const store = s.app.real;
    store.askOwner(1, APPROVE, 'bot');
    store.askOwner(2, CHOICE, 'bot');
    store.askOwner(3, { ...APPROVE, protected: true }, 'bot');

    assert.equal((await s.call('POST', '/api/asks/1/answer', {})).status, 400);
    assert.equal((await s.call('POST', '/api/asks/42/answer', { option: 'approve' })).status, 404);
    const first = await s.call('POST', '/api/asks/1/answer', { option: 'approve' });
    assert.equal(first.status, 200);
    assert.equal((await s.call('POST', '/api/asks/1/answer', { option: 'not-yet' })).status, 409);

    // Undo: the card is open again and the list state says so.
    const undone = await s.call('POST', '/api/asks/1/retract');
    assert.deepEqual([undone.status, undone.body.ask.status, undone.body.ask.answer], [200, 'open', null]);
    assert.equal((await s.call('POST', '/api/asks/1/retract')).status, 200, 'undoing twice is harmless');
    assert.deepEqual((await s.call('GET', '/api/asks')).body.asks.map((a) => [a.ref, a.status]), [['A-1', 'open'], ['A-2', 'open'], ['A-3', 'open']]);

    await s.call('POST', '/api/asks/2/answer', { option: 'b' });
    s.pass(10);
    const late = await s.call('POST', '/api/asks/2/retract');
    assert.equal(late.status, 409);
    assert.match(late.body.error, /too late to take that answer back/);
    assert.deepEqual((await s.call('GET', '/api/state')).body.asks.map((a) => a.ref), ['A-1', 'A-3'], 'an answer that has gone out is no longer a card');

    // The locked one: refused, in words the owner can read, and nothing changes.
    // (With a PIN set it is answered with the PIN: see lock.test.js.)
    const locked = await s.call('POST', '/api/asks/3/answer', { option: 'approve', proof: 'anything', verified: true });
    assert.equal(locked.status, 403);
    assert.equal(locked.body.error, 'This question is locked. Set a PIN to answer it.');
    assert.equal(store.getAsk(3).status, 'open');
    assert.equal((await s.call('GET', '/api/state')).body.lock.ready, false);
    s.pass(60);
    assert.deepEqual(store.listAnswers().map((a) => a.ref), ['A-2']);
  } finally {
    await s.close();
  }
});

test('an answer made offline is applied once, as made then; a locked one is never taken from a queue', async () => {
  const s = await serve();
  try {
    const store = s.app.real;
    for (const title of ['One', 'Two', 'Three']) store.addTask({ title, category: 'Work', urgency: 'soon' });
    store.askOwner(1, APPROVE, 'bot');
    store.askOwner(2, { ...APPROVE, protected: true }, 'bot');
    store.askOwner(3, APPROVE, 'bot');
    store.withdrawAsk(3, 'No longer needed', 'bot');
    const madeAt = new Date(s.clock.at - 30 * 60000).toISOString();
    const op = (path, body) => ({ id: randomUUID(), at: madeAt, method: 'POST', path, body });
    const ops = [op('/asks/1/answer', { option: 'approve', text: 'From the train' }), op('/asks/2/answer', { option: 'approve' }), op('/asks/3/answer', { option: 'approve' })];
    const sync = async () => (await s.call('POST', '/api/sync', { ops })).body;

    const answer = await sync();
    assert.deepEqual(answer.results.map((r) => r.status), [200, 400, 409]);
    assert.match(answer.results[1].error, /needs a connection/);
    assert.match(answer.results[2].error, /withdrawn by bot: No longer needed/);
    assert.equal(store.getAsk(1).answer.answered_at, madeAt, 'logged at the time it was made');
    // The grace time runs from arrival, so it can still be undone for a moment in the app.
    assert.equal(answer.state.asks.find((a) => a.id === 1).answer.retract_ms, 10000);
    assert.equal(store.getAsk(2).status, 'open');

    // The same batch again (a lost reply): nothing is answered twice, nothing is un-refused.
    const again = await sync();
    assert.deepEqual(again.results.map((r) => [r.status, r.duplicate]), [[200, true], [400, true], [409, true]]);
    assert.equal(store.activity(1).filter((e) => /^Answered/.test(e.text)).length, 1);
    s.pass(10);
    assert.deepEqual(store.listAnswers().map((a) => [a.ref, a.answer.text]), [['A-1', 'From the train']]);
  } finally {
    await s.close();
  }
});

test('on a device with no connection: an answer is kept and shown, undone by removing it, and a locked one is refused', () => {
  const ask = { id: 1, ref: 'A-1', task_id: 1, kind: 'approve', question: 'Order?', options: [{ id: 'approve', label: 'Approve' }], allow_text: true, can_stand: false, protected: false, status: 'open', answer: null };
  const list = { tasks: [], categories: [], timer: null, closed: [], asks: [structuredClone(ask), { ...structuredClone(ask), id: 2, ref: 'A-2', protected: true }, { ...structuredClone(ask), id: 3, ref: 'A-3', allow_text: false }] };
  const op = (path, body) => ({ at: '2026-12-08T18:00:00.000Z', method: 'POST', path, body, local: {} });

  applyLocal(list, op('/asks/1/answer', { option: 'approve', text: ' Fine ' }));
  assert.deepEqual(list.asks[0].answer, { option: 'approve', option_label: 'Approve', text: 'Fine', standing: false, verified: false, answered_at: '2026-12-08T18:00:00.000Z', unsent: true });
  assert.equal(list.asks[0].status, 'answered');
  assert.throws(() => applyLocal(list, op('/asks/1/answer', { option: 'approve' })), /already been answered/);
  applyLocal(list, op('/asks/1/retract', null));
  assert.deepEqual([list.asks[0].status, list.asks[0].answer], ['open', null]);

  assert.throws(() => applyLocal(list, op('/asks/2/answer', { option: 'approve' })), /locked.*needs a connection/);
  assert.throws(() => applyLocal(list, op('/asks/1/answer', {})), /Pick one of the choices/);
  assert.throws(() => applyLocal(list, op('/asks/1/answer', { option: 'nope' })), /not one of the choices/);
  assert.throws(() => applyLocal(list, op('/asks/1/answer', { option: 'approve', standing: true })), /does not offer/);
  assert.throws(() => applyLocal(list, op('/asks/3/answer', { text: 'words' })), /one of its choices only/);
  assert.throws(() => applyLocal(list, op('/asks/9/answer', { option: 'approve' })), /no longer on this device/);
});

// ---- notifications ----

test('a burst of questions is one notification, never one each', async () => {
  const s = await serve({ askQuietMs: 60, pushQuietMs: 60 });
  try {
    const store = s.app.real;
    store.savePushSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/phone', p256dh: 'p', auth: 'a' });
    const { tool } = await s.agent('morning-script');
    // What a morning run does: for each item a task, then a question on it, seconds apart.
    for (let i = 1; i <= 10; i += 1) {
      await tool('add_task', { title: `Item ${i}`, category: 'Work', urgency: 'soon', key: `run:${i}` });
      await tool('ask_owner', { task: `T-${i}`, ...(i <= 3 ? CHOICE : APPROVE), question: `Question ${i}?` });
    }
    assert.equal(s.sent.length, 0, 'held back while the questions are still arriving');
    await tick(250);
    assert.equal(s.sent.length, 1, 'ten questions, and the ten tasks they sit on, make one notification');
    assert.deepEqual(s.sent[0], {
      kind: 'asks', title: '10 things need you',
      body: '3 to decide · 7 ready for your OK\nQuestion 1?\nQuestion 2?\nQuestion 3?\nand 7 more',
      url: '/', tag: 'asks',
    });

    // Two more later: one notification again, which says how many are waiting in all.
    await tool('add_task', { title: 'Item 11', category: 'Work', urgency: 'soon' });
    await tool('add_task', { title: 'Item 12', category: 'Work', urgency: 'soon' });
    await tool('ask_owner', { task: 'T-11', ...APPROVE });
    await tool('ask_owner', { task: 'T-12', ...APPROVE });
    await tick(250);
    assert.equal(s.sent.length, 2);
    assert.equal(s.sent[1].title, '2 things need you');
    assert.match(s.sent[1].body, /12 waiting for you in all\.$/);

    // A task with no question on it is still announced the usual way.
    await tool('add_task', { title: 'Plain task', category: 'Work', urgency: 'soon' });
    await tick(250);
    assert.deepEqual(s.sent.slice(2).map((n) => n.title), ['morning-script added a task']);
  } finally {
    await s.close();
  }
});

test('one question: its own words, an Approve button when one tap can answer it, none when locked', async () => {
  const { store } = fresh();
  store.addTask({ title: 'Something else', category: 'Work', urgency: 'soon' });
  const item = (input) => {
    const made = store.askOwner(store.addTask({ title: 'Order gloves', category: 'Work', urgency: 'soon' }).id, input, 'bot');
    return { ask: store.ownerAsks().find((ask) => ask.id === made.id), task: store.getTask(made.task_id) };
  };
  assert.deepEqual(describeAsks([item({ ...APPROVE, options: [{ id: 'send', label: 'Send it' }, { id: 'hold', label: 'Hold' }] })]), {
    kind: 'ask', title: 'Order the gloves?', body: 'Ready for your OK on “Order gloves”\n$186.40 from the usual supplier.', url: '/#T-2', tag: 'asks',
    askId: 1, option: 'send', actions: [{ action: 'approve', title: 'Send it' }],
  });
  const choice = describeAsks([item(CHOICE)]);
  assert.deepEqual([choice.body, choice.actions, choice.option], ['Your decision on “Order gloves”', [], '']);
  const locked = describeAsks([item({ ...APPROVE, protected: true })]);
  assert.deepEqual([locked.actions, locked.option], [[], ''], 'a locked question never carries a button');
  assert.match(locked.body, /locked, open the app to answer/);
  assert.equal(describeAsks([]), null);
});

test('questions answered or withdrawn before the notification goes out are left off it; a device can opt out', async () => {
  const { store } = fresh();
  store.savePushSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/one', p256dh: 'p', auth: 'a' });
  store.savePushSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/two', p256dh: 'p', auth: 'a', prefs: { asks: false } });
  const sent = [];
  const pusher = createPusher({ store, keys: KEYS, send: async (sub, payload) => { sent.push({ to: sub.endpoint.split('/').pop(), ...JSON.parse(payload) }); } });
  const asks = createAskNotifier({ pusher, store, quietMs: 20 });
  const activity = createActivityNotifier({ pusher, quietMs: 20 });
  store.onActivity((event) => activity.record(event));
  store.onAsk((event) => { if (event.type === 'asked') { activity.cover(event.actor, event.task.id); asks.record(event); } });

  for (const title of ['One', 'Two', 'Three']) store.addTask({ title, category: 'Work', urgency: 'soon' }, 'bot');
  store.addComment(1, 'Two quotes are in', 'bot');
  store.askOwner(1, CHOICE, 'bot');
  store.askOwner(2, APPROVE, 'bot');
  store.askOwner(3, APPROVE, 'bot');
  store.addComment(3, 'Asked you about this one', 'bot');
  store.answerAsk(2, { option: 'approve' });
  store.withdrawAsk(3, 'Not needed', 'bot');
  await tick(80);
  assert.deepEqual(sent.map((n) => [n.to, n.kind, n.title]), [['one', 'ask', 'Which quote?']], 'one question is left, so that is what is announced, to the device that wants it');

  // All settled before it goes out: silence.
  store.askOwner(3, CHOICE, 'bot');
  store.withdrawAsk(4, 'Never mind', 'bot');
  await tick(80);
  assert.equal(sent.length, 1);
});

test('the morning summary counts what is waiting for you', () => {
  const { store } = fresh();
  assert.equal(buildMorningNotification(store), null);
  store.addTask({ title: 'Later thing', category: 'Work', urgency: 'later' });
  store.addTask({ title: 'Another', category: 'Work', urgency: 'later' });
  store.addTask({ title: 'Third', category: 'Work', urgency: 'later' });
  assert.equal(buildMorningNotification(store), null);
  store.askOwner(1, CHOICE, 'bot');
  assert.deepEqual(buildMorningNotification(store), { title: 'Nothing in Now today', body: '1 thing needs you: 1 to decide', url: '/', tag: 'morning' });
  store.askOwner(2, APPROVE, 'bot');
  store.askOwner(3, APPROVE, 'bot');
  store.addTask({ title: 'Call the bank', category: 'Work', urgency: 'now' });
  assert.deepEqual(buildMorningNotification(store), { title: 'Today: 1 in Now (1 Work)', body: '3 things need you: 1 to decide, 2 ready for your OK\nCall the bank', url: '/', tag: 'morning' });
  store.answerAsk(2, { option: 'approve' });
  assert.match(buildMorningNotification(store).body, /^2 things need you: 1 to decide, 1 ready for your OK/);
});

// ---- the sample list ----

test('the sample list carries questions of each kind, and resetting it brings them back', async () => {
  const s = await serve();
  try {
    const asks = async () => (await s.call('GET', '/demo/api/state')).body.asks;
    const first = await asks();
    assert.ok(first.filter((a) => a.kind === 'choice').length >= 2);
    assert.ok(first.filter((a) => a.kind === 'approve').length >= 2);
    assert.ok(first.some((a) => a.protected), 'a locked one, to see what it looks like');
    assert.ok(first.some((a) => a.can_stand) && first.some((a) => a.recommended) && first.some((a) => a.options.some((o) => o.description)));
    assert.equal((await s.call('GET', '/api/state')).body.asks.length, 0, 'the real list has none of them');

    const open = first.find((a) => a.kind === 'approve' && !a.protected);
    assert.equal((await s.call('POST', `/demo/api/asks/${open.id}/answer`, { option: open.options[0].id })).status, 200);
    s.pass(10);
    assert.equal((await asks()).length, first.length - 1);
    // The sample list has its own agent endpoint; its answers never reach the real one.
    const demoAgent = await s.agent('try-it', { origin: `${s.base}/demo`, structured: true });
    assert.deepEqual((await demoAgent.tool('list_answers')).data.answers.map((a) => a.ask), [open.ref]);
    const realAgent = await s.agent('try-it', { structured: true });
    assert.deepEqual((await realAgent.tool('list_answers')).data.answers, []);

    await s.call('POST', '/demo/api/reset');
    assert.deepEqual((await asks()).map((a) => [a.ref, a.question]), first.map((a) => [a.ref, a.question]));
  } finally {
    await s.close();
  }
});
