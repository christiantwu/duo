// Time tracking: the timer, entries and totals, the forgotten-timer check, and the agent tool.
// A movable clock stands in for real time, so hours pass in an instant.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Store, addDays } from '../src/store.js';
import { checkTimers } from '../src/timers.js';
import { createApp } from '../src/server.js';

function clock(start = '2026-11-27T18:00:00Z') {
  let now = Date.parse(start);
  return { now: () => new Date(now), pass: (minutes) => { now += minutes * 60000; }, seconds: (s) => { now += s * 1000; } };
}
function setup() {
  const time = clock();
  const store = new Store(':memory:', { now: time.now });
  const a = store.addTask({ title: 'Approve payroll', category: 'Work', urgency: 'now' });
  const b = store.addTask({ title: 'Call the bank', category: 'Work', urgency: 'soon' });
  return { time, store, a, b };
}

test('a timer records one stretch of work, and the total is the sum of the stretches', () => {
  const { time, store, a } = setup();
  assert.equal(store.runningTimer(), null);
  const started = store.startTimer(a.id);
  assert.equal(started.running, true);
  assert.equal(started.title, 'Approve payroll');
  time.pass(25);
  assert.equal(store.runningTimer().seconds, 25 * 60);
  assert.equal(store.getTask(a.id).time_you, 0, 'a running timer is not in the total until it stops');
  const [stopped] = store.stopTimers({ who: 'you' });
  assert.equal(stopped.seconds, 25 * 60);
  assert.equal(store.runningTimer(), null);
  store.startTimer(a.id);
  time.pass(10);
  store.stopTimers({ who: 'you' });
  assert.equal(store.getTask(a.id).time_you, 35 * 60);
  assert.equal(store.listTasks().find((t) => t.id === a.id).time_you, 35 * 60);
  assert.deepEqual(store.getTask(a.id, { withActivity: true }).time.map((e) => [e.seconds, e.source, e.who]), [[600, 'timer', 'you'], [1500, 'timer', 'you']]);
});

test('only one timer runs at a time: starting another task stops the first', () => {
  const { time, store, a, b } = setup();
  store.startTimer(a.id);
  time.pass(20);
  store.startTimer(b.id);
  assert.equal(store.runningTimer().task_id, b.id);
  assert.equal(store.getTask(a.id).time_you, 20 * 60);
  time.pass(5);
  assert.equal(store.startTimer(b.id).seconds, 300, 'starting the task already being timed changes nothing');
  assert.equal(store.runningTimers().length, 1);
});

test('a mis-tap of under five seconds is not recorded', () => {
  const { time, store, a } = setup();
  store.startTimer(a.id);
  time.seconds(3);
  assert.deepEqual(store.stopTimers({ who: 'you' }), []);
  assert.equal(store.timeEntries(a.id).length, 0);
});

test('completing or dropping a task stops its timer; a finished task cannot be timed', () => {
  const { time, store, a, b } = setup();
  store.startTimer(a.id);
  time.pass(40);
  store.updateTask(a.id, { status: 'done' });
  assert.equal(store.runningTimer(), null);
  assert.equal(store.getTask(a.id).time_you, 40 * 60);
  assert.throws(() => store.startTimer(a.id), /Reopen it before timing/);
  store.startTimer(b.id);
  time.pass(5);
  store.updateTask(b.id, { status: 'dropped' });
  assert.equal(store.runningTimer(), null);
});

test('time can be added by hand, corrected and deleted', () => {
  const { store, a } = setup();
  const entry = store.addTimeEntry(a.id, { minutes: 45, note: 'Did it on paper' });
  assert.deepEqual([entry.seconds, entry.source, entry.note, entry.running], [2700, 'manual', 'Did it on paper', false]);
  assert.equal(store.updateTimeEntry(entry.id, { minutes: 30 }).seconds, 1800);
  assert.equal(store.getTask(a.id).time_you, 1800);
  const earlier = store.addTimeEntry(a.id, { minutes: 20, date: addDays(store.today(), -2) });
  assert.equal(earlier.started_at.slice(0, 10), addDays(store.today(), -2));
  store.deleteTimeEntry(entry.id);
  assert.equal(store.getTask(a.id).time_you, 1200);
  for (const bad of [0, -5, 2000, 'lots']) assert.throws(() => store.addTimeEntry(a.id, { minutes: bad }), /between 1 and 1440/);
  assert.throws(() => store.addTimeEntry(a.id, { minutes: 5, date: addDays(store.today(), 1) }), /not happened yet/);
  assert.throws(() => store.addTimeEntry('T-99', { minutes: 5 }), /no task T-99/);
  store.startTimer(a.id);
  assert.throws(() => store.updateTimeEntry(store.runningTimer().id, { minutes: 5 }), /Stop the timer/);
});

test('your time and agents\' time are kept apart', () => {
  const { store, a } = setup();
  store.addTimeEntry(a.id, { minutes: 30 });
  store.addTimeEntry(a.id, { minutes: 15, who: 'claude (dev)', source: 'agent' });
  store.addTimeEntry(a.id, { minutes: 10, who: 'codex (dev)', source: 'agent' });
  const task = store.getTask(a.id);
  assert.deepEqual([task.time_you, task.time_agents], [1800, 1500]);
});

test('a forgotten timer is nudged once at 90 minutes and stopped at 8 hours, marked for checking', async () => {
  const { time, store, a } = setup();
  store.savePushSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/on', p256dh: 'p', auth: 'a' });
  store.savePushSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/off', p256dh: 'p', auth: 'a', prefs: { timer: false } });
  const sent = [];
  const pusher = { notify: async (payload, wants) => { sent.push({ payload, to: store.pushSubscriptions().filter((s) => wants(s.prefs)).map((s) => s.endpoint.split('/').pop()) }); } };
  store.startTimer(a.id);
  time.pass(89);
  assert.deepEqual(await checkTimers(store, pusher), { nudged: 0, stopped: 0 });
  time.pass(1);
  assert.deepEqual(await checkTimers(store, pusher), { nudged: 1, stopped: 0 });
  assert.equal(sent[0].payload.title, 'Still working on this?');
  assert.match(sent[0].payload.body, /Approve payroll/);
  assert.equal(sent[0].payload.url, '/#T-1');
  assert.deepEqual(sent[0].to, ['on'], 'a device with timer reminders off is left alone');
  time.pass(60);
  assert.deepEqual(await checkTimers(store, pusher), { nudged: 0, stopped: 0 }, 'one reminder, not one a minute');
  assert.equal(store.runningTimer().nudged, true);

  time.pass(6 * 60 + 45); // 9h15m after starting; the check ran late
  assert.deepEqual(await checkTimers(store, pusher), { nudged: 0, stopped: 1 });
  assert.equal(store.runningTimer(), null);
  const [entry] = store.timeEntries(a.id);
  assert.equal(entry.seconds, 8 * 3600, 'stopped at the 8-hour mark, not when the check happened to run');
  assert.equal(entry.flag, 'auto_stopped');
  assert.equal(sent[1].payload.title, 'Timer stopped after 8 hours');
  assert.deepEqual(store.timeToReview().map((e) => [e.ref, e.title]), [['T-1', 'Approve payroll']]);

  // Correcting the length clears the flag.
  store.updateTimeEntry(entry.id, { minutes: 50 });
  assert.equal(store.timeToReview().length, 0);
  assert.equal(store.getTask(a.id).time_you, 3000);
});

test('the week summary adds up by day and by category in the owner\'s time zone', () => {
  const { store, a } = setup();
  const personal = store.addTask({ title: 'Dentist', category: 'Personal', urgency: 'soon' });
  const today = store.today();
  store.addTimeEntry(a.id, { minutes: 60 });
  store.addTimeEntry(a.id, { minutes: 30, date: addDays(today, -1) });
  store.addTimeEntry(a.id, { minutes: 20, who: 'claude (dev)', source: 'agent' });
  store.addTimeEntry(personal.id, { minutes: 15 });
  store.addTimeEntry(a.id, { minutes: 500, date: addDays(today, -20) }); // outside the week
  const week = store.timeSummary(7);
  assert.deepEqual([week.from, week.to, week.days.length], [addDays(today, -6), today, 7]);
  assert.deepEqual([week.you, week.agents], [105 * 60, 20 * 60]);
  assert.deepEqual(week.days.at(-1), { date: today, you: 75 * 60, agents: 20 * 60 });
  assert.deepEqual(week.days.at(-2), { date: addDays(today, -1), you: 30 * 60, agents: 0 });
  assert.deepEqual(week.categories, [{ category: 'Work', you: 90 * 60, agents: 20 * 60 }, { category: 'Personal', you: 15 * 60, agents: 0 }]);
  assert.deepEqual(week.tasks.map((t) => [t.ref, t.you, t.agents]), [['T-1', 5400, 1200], ['T-3', 900, 0]]);
});

test('over HTTP: start, see it in the list state, stop, add, correct, delete, summary', async () => {
  const time = clock();
  const app = createApp({ memory: true, now: time.now, pushSend: async () => {}, pushLog: () => {} });
  await new Promise((done) => app.server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  try {
    const { task } = (await call('POST', '/api/tasks', { title: 'Write the bid', category: 'Work', urgency: 'now' })).body;
    assert.equal((await call('GET', '/api/state')).body.timer, null);
    assert.equal((await call('POST', '/api/timer/start', { task_id: task.id })).body.timer.task_id, task.id);
    time.pass(30);
    const state = (await call('GET', '/api/state')).body;
    assert.deepEqual([state.timer.ref, state.timer.title, state.timer.seconds], ['T-1', 'Write the bid', 1800]);
    assert.deepEqual(state.review, []);
    assert.equal((await call('POST', '/api/timer/stop')).body.stopped.seconds, 1800);
    assert.equal((await call('POST', '/api/timer/stop')).body.stopped, null, 'stopping when nothing runs is harmless');

    const added = (await call('POST', `/api/tasks/${task.id}/time`, { minutes: 15, note: 'Phone call' })).body.task;
    assert.equal(added.time_you, 2700);
    assert.equal(added.time.length, 2);
    const manual = added.time.find((e) => e.source === 'manual');
    assert.equal((await call('PATCH', `/api/time/${manual.id}`, { minutes: 20 })).body.task.time_you, 3000);
    assert.equal((await call('DELETE', `/api/time/${manual.id}`)).body.task.time_you, 1800);
    assert.equal((await call('POST', `/api/tasks/${task.id}/time`, { minutes: 0 })).status, 400);
    assert.equal((await call('PATCH', '/api/time/999', { minutes: 5 })).status, 404);
    assert.equal((await call('POST', '/api/timer/start', { task_id: 999 })).status, 404);
    assert.equal((await call('GET', '/api/time/summary?days=7')).body.you, 1800);

    // The server's own once-a-minute check catches a forgotten timer.
    await call('POST', '/api/timer/start', { task_id: task.id });
    time.pass(8 * 60 + 5);
    assert.deepEqual(await app.runTimerCheck(), { nudged: 0, stopped: 1 });
    const after = (await call('GET', '/api/state')).body;
    assert.equal(after.timer, null);
    assert.deepEqual(after.review.map((e) => [e.ref, e.flag, e.seconds]), [['T-1', 'auto_stopped', 28800]]);

    // The home-screen widget's one-call summary.
    const idle = (await call('GET', '/api/widget')).body;
    assert.equal(idle.timer, null);
    assert.deepEqual([idle.next.ref, idle.next.title, idle.next.detail], ['T-1', 'Write the bid', 'Work']);
    assert.deepEqual(idle.counts, { now: 1, soon: 0, inbox: 0 });
    // For the list widget: Now and Soon in the list's order, and the category names quick add can match.
    assert.deepEqual(idle.list, [{ task_id: 1, ref: 'T-1', title: 'Write the bid', group: 'now', detail: 'Work', startable: true }]);
    assert.deepEqual(idle.categories, ['Work', 'Personal']);
    await call('PATCH', '/api/tasks/1', { due_date: '2026-11-01' });
    await call('POST', '/api/timer/start', { task_id: task.id });
    time.pass(7);
    const busy = (await call('GET', '/api/widget')).body;
    assert.deepEqual(busy.timer, { task_id: 1, ref: 'T-1', title: 'Write the bid', seconds: 420, detail: 'Work · overdue' });
    assert.equal(busy.next, null);
    await call('POST', '/api/timer/stop');

    // The sample list has its own timer and never touches the real one.
    const demoTask = (await call('GET', '/demo/api/state')).body.tasks[0];
    await call('POST', '/demo/api/timer/start', { task_id: demoTask.id });
    assert.equal((await call('GET', '/demo/api/state')).body.timer.task_id, demoTask.id);
    assert.equal((await call('GET', '/api/state')).body.timer, null);
    assert.equal((await call('POST', '/demo/api/reset')).status, 200);
    assert.equal((await call('GET', '/demo/api/state')).body.timer, null);
  } finally {
    app.close();
  }
});

test('an agent logs its own time and starts or stops the owner\'s timer, within its limits', async () => {
  const time = clock();
  const log = [];
  const app = createApp({ memory: true, now: time.now, pushSend: async () => {}, pushLog: () => {}, agentCategories: ['Work'], agentLog: (entry) => log.push(entry) });
  await new Promise((done) => app.agentServer.listen(0, '127.0.0.1', done));
  const store = app.real;
  const work = store.addTask({ title: 'Get tire quotes', category: 'Work', urgency: 'soon' });
  const personal = store.addTask({ title: 'Plan the party', category: 'Personal', urgency: 'soon' });
  const client = new Client({ name: 'test-client', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${app.agentServer.address().port}/mcp?agent=claude%20(dev)`)));
  const tool = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    return { text: result.content.map((part) => part.text).join('\n'), isError: !!result.isError };
  };
  try {
    assert.match((await tool('track_time', { id: work.ref, action: 'log', minutes: 35, note: 'Called three shops' })).text, /Logged 35m of your time on T-1\. Time spent: owner 0m · agents 35m/);
    const [entry] = store.timeEntries(work.id);
    assert.deepEqual([entry.who, entry.source, entry.seconds, entry.note], ['claude (dev)', 'agent', 2100, 'Called three shops']);
    assert.equal((await tool('track_time', { id: work.ref, action: 'log' })).isError, true);

    assert.match((await tool('track_time', { id: work.ref, action: 'start' })).text, /Started the owner's timer on T-1/);
    assert.equal(store.runningTimer('you').task_id, work.id);
    assert.match((await tool('track_time', { id: work.ref, action: 'start' })).text, /already running/);
    time.pass(50);
    assert.match((await tool('get_task', { id: work.ref })).text, /Time spent: owner 0m · agents 35m · the owner's timer is running \(50m so far\)/);
    assert.match((await tool('track_time', { id: work.ref, action: 'stop' })).text, /Stopped the owner's timer on T-1 after 50m/);
    assert.match((await tool('track_time', { id: work.ref, action: 'stop' })).text, /not running on T-1\. Nothing was stopped/);
    assert.deepEqual([store.getTask(work.id).time_you, store.getTask(work.id).time_agents], [3000, 2100]);

    // Outside its categories it can do nothing, including to a timer the owner started there.
    store.startTimer(personal.id);
    for (const action of ['log', 'start', 'stop']) assert.equal((await tool('track_time', { id: personal.ref, action, minutes: 5 })).isError, true);
    assert.equal(store.runningTimer('you').task_id, personal.id);
    assert.equal(store.timeEntries(personal.id).length, 1);
    assert.ok(log.some((entry) => entry.tool === 'track_time' && entry.ok === false));
  } finally {
    await client.close();
    app.close();
  }
});
