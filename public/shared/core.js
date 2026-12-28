// Shared data layer for every design: talks to the API, holds the list in memory, and exposes
// the same selectors and actions so the four designs differ only in how they draw.
import { kvGet, kvSet, kvDel, outboxAll, outboxAdd, outboxPut, outboxRemove } from './offline.js';
import { applyLocal, derive, todayIn, compare, compareByDue, bottom, placeBeside } from './rules.js';

export const isDemo = location.pathname.startsWith('/demo/');
export const BASE = isDemo ? '/demo' : '';
export const URGENCIES = [
  { id: 'now', label: 'Now', hint: 'Today, or already overdue' },
  { id: 'soon', label: 'Soon', hint: 'This week' },
  { id: 'later', label: 'Later', hint: 'No pressure yet' },
  { id: 'someday', label: 'Someday', hint: 'Might do, not committed' },
];
export const URGENCY_LABEL = Object.fromEntries(URGENCIES.map((u) => [u.id, u.label]));
const ACTIVE = ['inbox', 'open', 'waiting'];

// On a weak signal a request can hang instead of failing. Past this long it counts as "no connection".
const TIMEOUT_MS = 12000;

/** Errors marked `network` mean the server was not reached at all, as opposed to it saying no. */
export async function api(method, path, body, headers = {}) {
  let res;
  const control = new AbortController();
  const timer = setTimeout(() => control.abort(), TIMEOUT_MS);
  try {
    res = await fetch(`${BASE}/api${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json', ...headers } : headers,
      body: body ? JSON.stringify(body) : undefined,
      // A change you just made still reaches the server if you close the app right after.
      keepalive: method !== 'GET',
      signal: control.signal,
    });
  } catch {
    throw Object.assign(new Error('Cannot reach the list. Check your connection.'), { network: true });
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status}).`), { status: res.status, data });
  return data;
}

/**
 * Read something from the server and keep a copy on this device. With no connection the copy is
 * returned instead (marked `offlineCopy`), so screens you have opened before still open.
 */
async function cachedGet(path) {
  try {
    const data = await api('GET', path);
    kvSet(`get:${path}`, data);
    return data;
  } catch (error) {
    if (!error.network) throw error;
    const copy = await kvGet(`get:${path}`);
    if (!copy) throw error;
    return { ...copy, offlineCopy: true };
  }
}

// ---- state ----

export const state = {
  loaded: false,
  error: null,
  today: '',
  timeZone: 'America/Los_Angeles',
  // No connection to the server right now: the list on screen is this device's own copy.
  offline: false,
  syncedAt: 0, // when the list on screen was last confirmed with the server (ms)
  pending: 0, // changes made on this device that the server has not confirmed yet
  syncError: null, // why waiting changes could not be sent, when it was not the connection
  problems: [], // changes made offline that the server refused: [{ label, error }]
  updateReady: false, // a newer version of the app has been fetched; reloading shows it
  design: null,
  tasks: [], // active tasks only: inbox, open and waiting
  categories: [],
  timer: null, // your running timer: { id, task_id, ref, title, started_at, seconds }
  review: [], // timers that stopped themselves and need their length checked
  asks: [], // questions agents have put to you: open ones, and ones you answered a moment ago
  lock: { ready: false, method: 'pin', locked_for: 0, tries_left: 5, set_at: null, message: '' }, // the PIN on locked questions: set or not, and any pause (never the PIN)
  filter: readFilter(), // 'all' or a category id
  who: 'all', // whose tasks show: 'mine', 'agents' or 'all'. A design that offers the choice sets it (setWho).
};

function readFilter() {
  const raw = localStorage.getItem('todo.filter');
  return raw && raw !== 'all' ? Number(raw) : 'all';
}

const listeners = new Set();
export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function notify() {
  for (const fn of listeners) fn(state);
}

export function setFilter(value) {
  state.filter = value === 'all' ? 'all' : Number(value);
  localStorage.setItem('todo.filter', String(state.filter));
  notify();
}

/** Show your own tasks ('mine'), the ones handed to agents ('agents'), or both ('all'). */
export function setWho(value) {
  state.who = value === 'mine' || value === 'agents' ? value : 'all';
  notify();
}

// ---- this device's copy of the list ----
//
// `base` is the server's last answer. `pending` holds the changes made here that the server has
// not confirmed: each is the request it will be sent, kept in the browser's database so it
// survives closing the app. What is on screen is always `base` with `pending` applied on top by
// the rules in rules.js, so a change shows at once, and nothing is lost or doubled when the
// server's answer arrives.
let base = null;
let pending = [];
let closedLocal = []; // tasks finished or dropped by pending changes, for the Done list
let flushing = null;
let inFlight = [];
let epoch = 0; // goes up when waiting changes are sent, so an older answer is never shown over a newer one
const resolved = new Map(); // stand-in id of a task added offline -> the id the server gave it
const sentActivity = new Map(); // a change's own id -> its entry in the server's log, once sent
const knownEntries = new Map(); // log entry id -> { task, changes }, so an undo can be worked out offline
const syncListeners = new Set();

/** The id a task has now: one added offline is renumbered by the server when it is sent. */
export const realId = (id) => resolved.get(id) ?? id;
/** Told after waiting changes are sent: { sent, failed: [{ label, error }], setAside: [{ task_id, label }] }. */
export function onSync(fn) {
  syncListeners.add(fn);
  return () => syncListeners.delete(fn);
}

const elapsedSince = (iso) => Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));

/** Work out the list on screen from the server's last answer and the changes waiting to be sent. */
function rebuild({ fresh = false } = {}) {
  if (!base) return;
  const timeZone = base.time_zone ?? state.timeZone;
  // The server's date, unless this device has been offline past midnight.
  const here = todayIn(timeZone);
  const today = here > base.today ? here : base.today;
  let tasks = [...base.tasks];
  let timer = base.timer ?? null;
  let asks = base.asks ?? [];
  closedLocal = [];
  if (pending.length || today !== base.today) {
    const list = { tasks: structuredClone(base.tasks), categories: base.categories, timer: timer ? { ...timer } : null, closed: [], asks: structuredClone(asks) };
    for (const op of pending) {
      try {
        applyLocal(list, op);
      } catch { /* it no longer fits the list as it is now; the server decides when it is sent */ }
    }
    derive(list.tasks, today);
    ({ tasks, timer, asks } = list);
    closedLocal = list.closed;
  }
  Object.assign(state, { loaded: true, error: null, today, timeZone, design: base.design, tasks, categories: base.categories, review: base.review ?? [], asks, lock: base.lock ?? state.lock, pending: pending.length });
  // A fresh answer says how long the timer has run. Otherwise keep the clock already on screen
  // going, or, when the app has just opened, count from when the timer started.
  const onScreen = timer && state.timer && state.timer.task_id === timer.task_id;
  setTimer(timer && !fresh && !onScreen && timer.started_at ? { ...timer, seconds: elapsedSince(timer.started_at) } : timer);
  if (state.filter !== 'all' && !state.categories.some((c) => c.id === state.filter)) state.filter = 'all';
}

function accept(data) {
  base = data;
  state.syncedAt = Date.now();
  state.offline = false;
  kvSet('snapshot', { at: state.syncedAt, data });
  noteGrace(data.asks);
  notePause(data.lock);
  rebuild({ fresh: true });
}

let started = false;
let loading = null;
let again = false; // something changed while the list was already being fetched
export function load() {
  // Collapse bursts of reload requests (several changes arriving together) into one fetch. A
  // request that arrives while a fetch is on its way may be about a change that fetch was too
  // early to see, so it is followed by one more.
  if (loading) {
    again = true;
    return loading;
  }
  loading = (async () => {
    do {
      again = false;
      await loadOnce();
      if (again) notify();
    } while (again);
  })().finally(() => {
    loading = null;
    notify();
  });
  return loading;
}

async function loadOnce() {
  // Opening the app shows this device's copy at once; the server's answer follows.
  if (!started) {
    started = true;
    const [kept, queued, problems] = await Promise.all([kvGet('snapshot'), outboxAll(), kvGet('problems')]);
    pending = queued;
    state.problems = problems ?? [];
    if (kept && !base) {
      base = kept.data;
      state.syncedAt = kept.at;
      rebuild();
      notify();
    }
  }
  if (flushing) await flushing;
  const mine = epoch;
  try {
    const data = await api('GET', '/state');
    if (mine === epoch) accept(data);
  } catch (error) {
    if (error.network && base) {
      state.offline = true;
      rebuild();
    } else {
      state.error = error.message;
    }
  }
  if (pending.length && !state.offline) flush();
}

// ---- changes made here, waiting to be sent ----

const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}-${Math.random().toString(36).slice(2, 12)}`);
/** A stand-in id for a task added before the server has numbered it. Always negative. */
const localId = () => -(Math.floor(Math.random() * 9e8) + 1e8);

/** The task a queued change is about, or null. */
function opTaskId(op) {
  if (op.local?.id) return op.local.id;
  if (op.local?.task_id) return op.local.task_id;
  const match = /^\/tasks\/(-?\d+)/.exec(op.path);
  return match ? Number(match[1]) : null;
}
const touches = (op, taskId) => opTaskId(op) === taskId || (op.local?.ids ?? []).includes(taskId);

/** Swap ids inside a queued change, in every place that names a task. Returns true if anything changed. */
function swapIds(op, swap) {
  const before = JSON.stringify([op.path, op.body, op.base, op.local?.task_id]);
  const fields = (body) => {
    if (!body) return body;
    const out = { ...body };
    if (Array.isArray(out.blocked_by)) out.blocked_by = out.blocked_by.map(swap);
    for (const key of ['after', 'task_id']) if (out[key] !== undefined && out[key] !== null) out[key] = swap(out[key]);
    if (out.move) out.move = { after: out.move.after == null ? null : swap(out.move.after), before: out.move.before == null ? null : swap(out.move.before) };
    return out;
  };
  op.path = op.path.replace(/\/(-\d+)(?=\/|$)/g, (whole, id) => `/${swap(Number(id))}`);
  op.body = fields(op.body);
  op.base = fields(op.base);
  if (op.local?.task_id) op.local.task_id = swap(op.local.task_id);
  return JSON.stringify([op.path, op.body, op.base, op.local?.task_id]) !== before;
}

/** A queued change as the server is sent it: stand-in ids become names the server can follow. */
function wire(op) {
  const sent = structuredClone({ id: op.id, at: op.at, method: op.method, path: op.path, body: op.body, base: op.base });
  swapIds(sent, (id) => {
    if (typeof id !== 'number' || id >= 0) return id;
    for (const other of pending) {
      if (other.local?.id === id) return `tmp-${other.id}`;
      const index = (other.local?.ids ?? []).indexOf(id);
      if (index >= 0) return `tmp-${other.id}-${index}`;
    }
    return id;
  });
  return sent;
}

/** A queued change as a line in a task's history, until the server has logged it. */
function pendingEntry(op) {
  const creating = op.method === 'POST' && (op.path === '/tasks' || op.path === '/chains');
  const noting = /\/comments$/.test(op.path);
  return { id: `op:${op.id}`, at: op.at, actor: 'you', kind: creating ? 'create' : noting ? 'comment' : 'update', changes: op.local?.changes ?? null, text: String(op.body?.text ?? op.body?.comment ?? ''), reverted_by: null, pending: true };
}
const pendingActivity = (taskId) => pending.filter((op) => touches(op, taskId) && !op.path.startsWith('/timer/') && !op.path.endsWith('/time')).map(pendingEntry).reverse();

/** Time logged on a task by changes still waiting here, as entries for its Time section. */
function pendingTime(taskId) {
  return pending
    .filter((op) => op.path === `/tasks/${taskId}/time`)
    .map((op) => {
      const timed = !!op.body.started_at;
      const seconds = timed ? Math.round((Date.parse(op.body.ended_at) - Date.parse(op.body.started_at)) / 1000) : Math.round(Number(op.body.minutes)) * 60;
      const ended = timed ? op.body.ended_at : op.at;
      return { id: `op:${op.id}`, task_id: taskId, who: 'you', started_at: new Date(Date.parse(ended) - seconds * 1000).toISOString(), ended_at: ended, running: false, seconds, source: timed ? 'timer' : 'manual', note: op.body.note ?? '', flag: '', pending: true };
    })
    .reverse();
}

function remember(task) {
  for (const entry of task?.activity ?? []) {
    if (typeof entry.id === 'number' && entry.kind === 'update') knownEntries.set(entry.id, { task: { ...task, activity: undefined, time: undefined }, changes: entry.changes });
  }
  return task;
}

/** Keep a change on this device and show its effect now. Throws if it breaks a rule. */
async function enqueue(op) {
  if (!base) throw Object.assign(new Error('Cannot reach the list. Check your connection.'), { network: true });
  // Tried on a copy first: a change the rules refuse is refused here, before it is kept.
  const list = { tasks: structuredClone(state.tasks), categories: state.categories, timer: state.timer ? { ...state.timer } : null, closed: structuredClone(closedLocal), asks: structuredClone(state.asks) };
  const out = applyLocal(list, op, {});
  op.local = { ...op.local, changes: out.changes ?? null };
  const seq = await outboxAdd(op);
  if (seq === null) throw new Error('This browser cannot keep changes for later. Reconnect, then try again.');
  op.seq = seq;
  pending.push(op);
  rebuild();
  notify();
  if (!state.offline) flush();
  return out;
}

/**
 * Make a change: send it now when the server is reachable and nothing is waiting ahead of it;
 * otherwise keep it here to be sent in order. Returns { data } (the server's answer) or
 * { queued, op } (what the change did to this device's copy).
 */
async function change(method, path, body, { seen = null, local = {} } = {}) {
  const op = { id: newId(), at: new Date().toISOString(), method, path, body: body ?? null, base: seen, local };
  if (!state.offline && !pending.length && !flushing) {
    try {
      // The id travels with it: if the answer is lost and it is sent again later, it is applied once.
      return { data: await api(method, path, body, { 'x-op-id': op.id }) };
    } catch (error) {
      if (!error.network || !base) throw error;
      state.offline = true;
      rebuild(); // drop anything drawn ahead of the answer; the queued change redraws it
    }
  }
  return { queued: await enqueue(op), op };
}

/** Send everything that is waiting, oldest first. Safe to call at any time. */
export function flush() {
  flushing ??= (async () => {
    pending = await outboxAll(); // another tab, or a notification button, may have added to it
    while (pending.length) {
      const batch = pending.slice(0, 100);
      inFlight = batch;
      let answer;
      epoch += 1;
      try {
        answer = await api('POST', '/sync', { ops: batch.map(wire) });
      } catch (error) {
        if (error.network) state.offline = true;
        else state.syncError = error.message;
        return;
      } finally {
        inFlight = [];
      }
      epoch += 1;
      state.syncError = null;
      const report = { sent: 0, failed: [], setAside: [] };
      const renumbered = new Map();
      answer.results.forEach((result, index) => {
        const op = batch[index];
        if (op.local?.id && result.task_id) renumbered.set(op.local.id, result.task_id);
        (op.local?.ids ?? []).forEach((id, step) => { if (result.tasks?.[step]) renumbered.set(id, result.tasks[step]); });
        if (result.activity_id) sentActivity.set(op.id, result.activity_id);
        if (result.error) report.failed.push({ label: op.local?.label ?? 'A change', error: result.error });
        else report.sent += 1;
        if (result.overridden) report.setAside.push({ task_id: result.task_id, label: op.local?.label ?? 'A change' });
      });
      await outboxRemove(batch.map((op) => op.seq));
      pending = pending.filter((op) => !batch.includes(op));
      // Changes made since, that named a new task by its stand-in id, now use its real one.
      for (const [from, to] of renumbered) resolved.set(from, to);
      for (const op of pending) if (swapIds(op, (id) => renumbered.get(id) ?? id)) await outboxPut(op);
      if (report.failed.length) {
        state.problems = [...state.problems, ...report.failed].slice(-20);
        kvSet('problems', state.problems);
      }
      accept(answer.state);
      notify();
      for (const fn of syncListeners) fn(report);
    }
  })().finally(() => {
    flushing = null;
    notify();
  });
  return flushing;
}

export function dismissProblems() {
  state.problems = [];
  kvSet('problems', []);
  notify();
}

/** Keep the page current: reload when anyone changes the list, and when the page is reopened. */
export function connect() {
  let source;
  const open = () => {
    source?.close();
    source = new EventSource(`${BASE}/api/events`);
    source.addEventListener('changed', () => load());
    // The live connection coming back is the first sign that the server is reachable again.
    source.addEventListener('open', () => { if (state.offline) load(); });
  };
  open();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    // Changes kept by another tab or a notification button are picked up and sent from here too.
    load().then(() => flush());
    if (source.readyState === EventSource.CLOSED) open();
  });
  // The date rolls over while the page sits open; refresh so "due today" stays true.
  setInterval(() => load(), 10 * 60 * 1000);
  // While offline, keep trying quietly so the app catches up as soon as the server is back.
  setInterval(() => { if (state.offline && document.visibilityState === 'visible') load(); }, 20 * 1000);
  window.addEventListener('online', () => load());
  keepAppCurrent();
}

/**
 * The service worker keeps the app's files on this device so it opens offline. When it has
 * fetched a newer version, say so; if nobody is looking, just switch to it.
 */
function keepAppCurrent() {
  if (!('serviceWorker' in navigator)) return;
  const hadWorker = !!navigator.serviceWorker.controller;
  const registered = navigator.serviceWorker.register('/sw.js').catch(() => null);
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadWorker) return; // the very first install: these files are already the current ones
    if (document.visibilityState === 'hidden') return location.reload();
    state.updateReady = true;
    return notify();
  });
  // An installed app can stay open for days: look for a new version each time it comes back.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (state.updateReady) return location.reload();
    registered.then((registration) => registration?.update().catch(() => {}));
    return undefined;
  });
}

// ---- the running timer ----

// The server says how long the timer had run when it answered; from there this device counts
// on its own steady clock. That way a phone whose clock is a little off still shows the right time.
let timerBase = null; // { seconds, at }
function setTimer(timer) {
  // A fresh answer about the timer already on screen must never wind its clock back: the server
  // rounds to whole seconds, and this device has been counting in between.
  const same = timer && state.timer && state.timer.task_id === timer.task_id && (!state.timer.id || !timer.id || state.timer.id === timer.id);
  const seconds = timer ? Math.max(timer.seconds ?? 0, same ? timerSeconds() : 0) : 0;
  state.timer = timer;
  timerBase = timer ? { seconds, at: performance.now() } : null;
}

/** Seconds the running timer has been going, or 0 when none is running. */
export function timerSeconds() {
  return timerBase ? Math.floor(timerBase.seconds + (performance.now() - timerBase.at) / 1000) : 0;
}

/** "1h 20m", "45m", "under 1m". For totals. */
export function fmtDuration(seconds) {
  const minutes = Math.round(seconds / 60);
  if (seconds > 0 && minutes < 1) return 'under 1m';
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ''}` : `${minutes}m`;
}

/** "12:34" or "1:02:03". For a clock that is counting. */
export function fmtClock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const pad = (n) => String(n).padStart(2, '0');
  const hours = Math.floor(s / 3600);
  return hours ? `${hours}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

// Anything marked data-timer shows the running clock. One ticker keeps them all in step, and
// the text never goes through a redraw, so a counting clock costs nothing.
export function tickTimers() {
  const text = fmtClock(timerSeconds());
  for (const node of document.querySelectorAll('[data-timer]')) if (node.textContent !== text) node.textContent = text;
}
// Checked four times a second, so the display turns over within a quarter second of the real
// second, whenever the timer happened to start. It only touches the page when the text changes.
setInterval(tickTimers, 250);

// ---- questions from agents ----
//
// An agent can put a question on a task; you answer it with a tap. For a few seconds after
// answering you can take the answer back: the server says how long is left, and from there this
// device counts on its own steady clock, as it does for the timer.

const undoUntil = new Map(); // question id -> when, on this device's clock, Undo stops working
let graceTimer;

function noteGrace(asks) {
  for (const ask of asks ?? []) {
    if (ask.answer?.retract_ms > 0) undoUntil.set(ask.id, performance.now() + ask.answer.retract_ms);
    else undoUntil.delete(ask.id);
  }
  clearTimeout(graceTimer);
  const next = Math.min(...undoUntil.values());
  // When the time is up the card goes away by itself.
  if (Number.isFinite(next)) graceTimer = setTimeout(() => { noteGraceOver(); notify(); }, Math.max(60, next - performance.now() + 40));
}

function noteGraceOver() {
  const now = performance.now();
  for (const [id, until] of undoUntil) if (until <= now) undoUntil.delete(id);
  noteGrace([]);
}

/** Can this answer still be taken back? Yes while it waits on this device, and for a moment after it is sent. */
export const canUndoAnswer = (ask) => !!ask.answer && (!!ask.answer.unsent || (undoUntil.get(ask.id) ?? 0) > performance.now());

/** A question that still belongs on screen: open, being sent, or answered so recently that it can be undone. */
const askShowing = (ask) => ask.status === 'open' || !!ask.answer?.sending || canUndoAnswer(ask);

/** The question showing on a task, or null. */
export function askFor(taskId) {
  return state.asks.find((ask) => ask.task_id === taskId && askShowing(ask)) ?? null;
}

/**
 * What needs you, in the order of the list (what is due first, then Now, then Soon, and so on),
 * whoever the task belongs to: a question from an agent is yours to answer even when the task is theirs.
 * `decide` are choices that are yours to make, `approve` is work an agent is ready to do.
 * `open` counts the ones not answered yet, and `elsewhere` those in categories not showing.
 */
export function needsYou(tasks = inCategory()) {
  const all = new Map(state.tasks.map((task) => [task.id, task]));
  const showing = new Set(tasks.map((task) => task.id));
  const items = state.asks.filter(askShowing).map((ask) => ({ ask, task: all.get(ask.task_id) })).filter((item) => item.task);
  const here = items.filter((item) => showing.has(item.task.id)).sort((a, b) => compare(a.task, b.task) || a.ask.id - b.ask.id);
  return {
    decide: here.filter((item) => item.ask.kind === 'choice'),
    approve: here.filter((item) => item.ask.kind === 'approve'),
    open: here.filter((item) => item.ask.status === 'open').length,
    elsewhere: items.filter((item) => !showing.has(item.task.id) && item.ask.status === 'open').length,
  };
}

/** Put a question on screen as the server has it now. */
// ---- the PIN on locked questions ----
//
// A locked question is answered with your PIN, typed for that one answer. This device never
// keeps it: it goes to the server with the answer and is forgotten. After five wrong tries the
// server pauses locked answering for a while; it says how long is left, and from there this
// device counts on its own steady clock.

let pauseUntil = 0;
let pauseTimer;

function notePause(lock) {
  clearTimeout(pauseTimer);
  pauseUntil = lock?.locked_for > 0 ? performance.now() + lock.locked_for * 1000 : 0;
  if (pauseUntil) tickPause();
}

function tickPause() {
  clearTimeout(pauseTimer);
  const left = pauseUntil - performance.now();
  // When the pause is over, ask the server: it is the one that decides.
  if (left <= 0) { pauseUntil = 0; load(); return; }
  // Until then, keep "try again in 12 minutes" on the cards up to date.
  pauseTimer = setTimeout(() => { notify(); tickPause(); }, Math.min(left + 300, 20_000));
}

/** Seconds until locked questions can be answered again; 0 when they are not paused. */
export const lockPause = () => (pauseUntil ? Math.max(0, Math.ceil((pauseUntil - performance.now()) / 1000)) : 0);

/** The server's latest word on the lock, from a reply that carried it. */
function putLock(lock) {
  if (!lock) return;
  if (base) base.lock = lock;
  state.lock = lock;
  notePause(lock);
}

const isPin = (value) => /^\d{6}$/.test(String(value ?? ''));

function putAsk(ask) {
  for (const list of [base?.asks, state.asks]) {
    if (!list) continue;
    const index = list.findIndex((other) => other.id === ask.id);
    if (index >= 0) list[index] = ask;
    else list.push(ask);
  }
  noteGrace([ask]);
}

// ---- selectors ----

export function categoryById(id) {
  return state.categories.find((c) => c.id === id) ?? null;
}

/** Tasks in the chosen category. Unsorted inbox items have no category yet, so they always show. */
export function inCategory() {
  if (state.filter === 'all') return state.tasks;
  return state.tasks.filter((t) => t.category_id === state.filter || (t.status === 'inbox' && t.category_id === null));
}

/**
 * Does this task belong in the view chosen with setWho? Yours, or the ones handed to an agent.
 * Inbox items show either way: sorting them is yours to do, whoever is to do the work.
 */
export const inWho = (task) => state.who === 'all' || task.status === 'inbox' || (task.owner === 'agent') === (state.who === 'agents');

/** The tasks on screen: the chosen category, narrowed to yours or the agents' when that is chosen. */
export function visible() {
  const tasks = inCategory();
  return state.who === 'all' ? tasks : tasks.filter(inWho);
}

/** How many unfinished tasks in the chosen category are yours, and how many are with agents. */
export function whoCounts() {
  const out = { mine: 0, agents: 0 };
  for (const task of inCategory()) if (task.status !== 'inbox') out[task.owner === 'agent' ? 'agents' : 'mine'] += 1;
  return out;
}

// `compare` is the list's order: the group, what is due first, then where you put each task.
// `compareByDue` is date order, for the views where your own order does not apply.
export { compare, compareByDue };

/** Open tasks under their urgency heading: { now: [...], soon: [...], later: [...], someday: [...] }. */
export function groups(tasks = visible()) {
  const out = { now: [], soon: [], later: [], someday: [] };
  // A task still waiting for another one is kept off the list (see blocked()) unless it is due.
  for (const task of tasks) if (task.status === 'open' && !task.held) out[task.effective_urgency].push(task);
  for (const list of Object.values(out)) list.sort(compare);
  return out;
}

export const inbox = (tasks = visible()) => tasks.filter((t) => t.status === 'inbox').sort((a, b) => b.id - a.id);
export const waiting = (tasks = visible()) => tasks.filter((t) => t.status === 'waiting').sort(compareByDue);
/** Sorted tasks held back until another task is finished. They return to the list by themselves. */
export const blocked = (tasks = visible()) => tasks.filter((t) => t.status === 'open' && t.held).sort(compareByDue);
/** Everything that is not yours to act on yet: waiting on someone, then waiting on another task. */
export const parked = (tasks = visible()) => [...waiting(tasks), ...blocked(tasks)];
/** The tasks one task still waits for. */
export const unfinished = (task) => (task.blocked_by ?? []).filter((b) => ACTIVE.includes(b.status));
/** How many unfinished tasks wait for this one. */
export const freesCount = (task) => (task.blocks ?? []).filter((b) => ACTIVE.includes(b.status)).length;

/** Why a task shows under Now when it was given another level, or '' when it does not. */
export function nowReason(task) {
  if (task.status !== 'open' || task.urgency === task.effective_urgency) return '';
  if (task.due_date && task.due_date <= state.today) return 'it is due';
  if (task.needed_for) return `${task.needed_for.ref}, which waits for it, is due`;
  return 'it is due';
}

/** Same rule the agents use: the list's own order, Now then Soon, leaving out what cannot be started. */
export function upNext(tasks = visible()) {
  return tasks
    .filter((t) => t.status === 'open' && !t.deferred && !t.blocked && (t.effective_urgency === 'now' || t.effective_urgency === 'soon'))
    .sort(compare);
}

export function counts(tasks = visible()) {
  const g = groups(tasks);
  return {
    now: g.now.length, soon: g.soon.length, later: g.later.length, someday: g.someday.length,
    open: g.now.length + g.soon.length + g.later.length + g.someday.length,
    inbox: inbox(tasks).length,
    waiting: waiting(tasks).length,
    blocked: blocked(tasks).length,
  };
}

// ---- actions ----

// Due, or needed for something due: such a task shows at the top of Now whatever its level.
function localPinned(task) {
  const dueNow = task.status === 'open' && task.due_date && task.due_date <= state.today;
  const pressed = task.status === 'open' && task.needed_for && !task.blocked;
  return !!(dueNow || pressed);
}
const localEffective = (task) => (localPinned(task) ? 'now' : task.urgency);

function put(tasks, task) {
  const index = tasks.findIndex((t) => t.id === task.id);
  const active = ['inbox', 'open', 'waiting'].includes(task.status);
  if (index >= 0 && active) tasks[index] = task;
  else if (index >= 0) tasks.splice(index, 1);
  else if (active) tasks.push(task);
}

/** Put a task on screen. `saved`: it is the server's own answer, so it also joins this device's copy. */
function replaceTask(task, { saved = true } = {}) {
  put(state.tasks, task);
  if (saved && base) put(base.tasks, task);
  if (saved) remember(task);
}

// Finished tasks deleted for good from this device. Kept so that a list this device saved
// earlier (the Done list, or a copy read with no connection) never shows one again.
const removed = new Set();

/** Drop any deleted task from a list kept on this device. */
export const prune = (list) => (Array.isArray(list) ? list.filter((task) => !removed.has(task.id)) : list);

/** A task as it is on screen now (with everything worked out), wherever it ended up. */
const shown = (id) => state.tasks.find((t) => t.id === id) ?? closedLocal.find((t) => t.id === id) ?? null;
const brief = (task) => ({ id: task.id, ref: task.ref, title: task.title, status: task.status });

/**
 * Answer a locked question. The PIN goes to the server with this one request and nowhere else:
 * not into the list of changes waiting to be sent, not into this device's storage. Nothing is
 * shown as answered until the server has checked it.
 */
async function answerLocked(ask, body, pin) {
  if (!state.lock?.ready) throw new Error('This question is locked. Set a PIN to answer it.');
  if (lockPause()) throw new Error(pauseNote());
  if (!isPin(pin)) throw Object.assign(new Error('Type your 6-digit PIN, then choose.'), { needsPin: true });
  let data;
  try {
    data = await api('POST', `/asks/${ask.id}/answer`, { ...body, pin });
  } catch (error) {
    if (error.network) throw new Error('This question is locked, so answering it needs a connection.');
    putLock(error.data?.lock);
    notify();
    // Anything else (answered elsewhere, withdrawn): show the list as it really is.
    if (!error.data?.lock) await load();
    throw error;
  }
  putLock(data.lock);
  putAsk(data.ask);
  notify();
  load();
  return undefined;
}

/** "Try again in 12 minutes", for a card or a refusal while locked answering is paused. */
export function pauseNote() {
  const minutes = Math.max(1, Math.ceil(lockPause() / 60));
  return `Locked questions are paused after 5 wrong PIN tries. Try again in ${minutes === 1 ? '1 minute' : `${minutes} minutes`}.`;
}

export const actions = {
  realId,

  /** `move`: where to put it, { after, before } naming the task to sit right below or right above. */
  async add(input, { move } = {}) {
    const body = move ? { ...input, move: { after: move.after == null ? null : realId(move.after), before: move.before == null ? null : realId(move.before) } } : input;
    const { data, queued } = await change('POST', '/tasks', body, { local: { id: localId(), label: `Adding “${input.title}”` } });
    if (queued) return shown(queued.task.id);
    replaceTask(data.task);
    notify();
    return data.task;
  },

  /** Several tasks at once, each waiting for the one before. `after`: an existing task the first waits for. */
  async addChain(titles, shared = {}, { after } = {}) {
    const follows = after === undefined ? undefined : realId(after);
    const { data, queued } = await change('POST', '/chains', { ...shared, titles, after: follows }, { local: { ids: titles.map(localId), label: `Adding ${titles.length} steps` } });
    if (queued) return queued.tasks.map((task) => shown(task.id));
    for (const task of data.tasks) replaceTask(task);
    notify();
    if (after) load(); // the task they follow now lists them
    return data.tasks;
  },

  /**
   * Apply the change on screen at once, then confirm with the server. Returns the saved task;
   * its `released` lists any tasks that were waiting only for this one and have come off hold.
   * With no connection the change is kept on this device and the result is worked out here.
   * `move` puts the task at a place in the list: { after, before } are the tasks to sit right
   * below, or right above.
   */
  async update(idLike, fields, { comment, move } = {}) {
    const id = realId(idLike);
    const current = state.tasks.find((t) => t.id === id);
    const beside = move ? { after: move.after == null ? null : realId(move.after), before: move.before == null ? null : realId(move.before) } : null;
    // What this device saw before the change. If it is sent late, the server uses this to tell
    // whether the task was changed elsewhere in the meantime.
    const seen = {};
    for (const key of Object.keys(fields)) if (current) seen[key] = key === 'blocked_by' ? (current.blocked_by ?? []).map((b) => b.id) : current[key] ?? null;
    const waiting = state.offline || pending.length > 0;
    if (current && !waiting) {
      // What a task waits for is worked out by the server; everything else shows at once.
      const { blocked_by: ignored, ...shownFields } = fields;
      const draft = { ...current, ...shownFields };
      if ('category' in fields) {
        const category = state.categories.find((c) => c.name === fields.category) ?? null;
        draft.category_id = category?.id ?? null;
        draft.category = category?.name ?? null;
      }
      if (draft.status === 'inbox' && draft.category_id !== null && draft.urgency) draft.status = 'open';
      // Its place: where it was put, or the bottom of a group it has just joined.
      const regrouped = (draft.urgency ?? null) !== (current.urgency ?? null) && !!draft.urgency;
      if (beside) draft.position = placeBeside(state.tasks, id, beside) ?? (regrouped ? bottom(state.tasks) : current.position);
      else if (regrouped) draft.position = bottom(state.tasks);
      // Finishing or dropping the task being timed stops the clock; the server does the same.
      if (['done', 'dropped'].includes(draft.status) && state.timer?.task_id === id) setTimer(null);
      draft.effective_urgency = localEffective(draft);
      draft.pinned = localPinned(draft);
      replaceTask(draft, { saved: false });
      notify();
    }
    try {
      // A finished task is not on the list; to reopen it offline the change carries it along.
      const carried = current ? undefined : closedLocal.find((t) => t.id === id) ?? (waiting ? (await kvGet(`get:/tasks/${id}`))?.task : undefined);
      const local = { label: `${beside && !Object.keys(fields).length ? 'Moving' : 'Changing'} “${current?.title ?? carried?.title ?? 'a task'}”`, task: carried ? { ...carried, activity: undefined, time: undefined } : undefined };
      const body = { ...fields, ...(comment ? { comment } : {}), ...(beside ? { move: beside } : {}) };
      const { data, queued, op } = await change('PATCH', `/tasks/${id}`, body, { seen: current ? seen : null, local });
      if (queued) {
        const task = shown(id) ?? queued.task;
        return { ...task, released: (queued.released ?? []).map((other) => brief(shown(other.id) ?? other)), activity: [pendingEntry(op)], unsaved: true };
      }
      const { task, released = [] } = data;
      replaceTask(task);
      notify();
      // Other tasks changed too: the ones this released, or the ones on the other end of a link.
      if (released.length || 'blocked_by' in fields) load();
      return Object.assign(task, { released });
    } catch (error) {
      if (!waiting) await load();
      throw error;
    }
  },

  complete: (id) => actions.update(id, { status: 'done' }),
  drop: (id) => actions.update(id, { status: 'dropped' }),
  reopen: (id) => actions.update(id, { status: 'open' }),
  setUrgency: (id, urgency) => actions.update(id, { urgency }),

  /** Back to date order for the tasks showing: earliest due date first. Needs the server. */
  async sortByDue() {
    const category = state.filter === 'all' ? undefined : categoryById(state.filter)?.name;
    const { data } = await change('POST', '/order/by-due', { category });
    await load();
    return data?.sorted ?? 0;
  },

  async comment(idLike, text) {
    const id = realId(idLike);
    const { data, queued } = await change('POST', `/tasks/${id}/comments`, { text }, { local: { label: 'Adding a note' } });
    return queued ? actions.fetchTask(id) : remember(data.task);
  },

  /**
   * Undo a logged change. One still waiting on this device (its id starts "op:") is simply
   * taken back out of the queue when nothing later depends on it.
   */
  async revert(activityId) {
    if (String(activityId).startsWith('op:')) {
      const opId = String(activityId).slice(3);
      const index = pending.findIndex((op) => op.id === opId);
      if (index < 0) {
        if (!sentActivity.has(opId)) throw new Error('That change has been sent since. Open the task to undo it from its history.');
        return actions.revert(sentActivity.get(opId));
      }
      const op = pending[index];
      const taskId = opTaskId(op);
      const builtOn = pending.slice(index + 1).some((other) => touches(other, taskId));
      if (!builtOn && !inFlight.includes(op) && op.method === 'PATCH') {
        await outboxRemove([op.seq]);
        pending = pending.filter((other) => other !== op);
        rebuild();
        notify();
        return shown(taskId);
      }
      // Otherwise put the old values back with a change of their own.
      const input = {};
      for (const [key, [before]] of Object.entries(op.local?.changes ?? {})) {
        input[key] = key === 'blocked_by' ? String(before ?? '').split(',').map((ref) => Number(ref.replace(/\D/g, ''))).filter(Boolean) : before;
      }
      if (!Object.keys(input).length) throw new Error('That change cannot be undone here.');
      return actions.update(taskId, input);
    }
    const known = knownEntries.get(Number(activityId));
    const local = known ? { task_id: known.task.id, task: known.task, changes: known.changes, label: 'Undoing a change' } : { label: 'Undoing a change' };
    const { data, queued } = await change('POST', `/activity/${activityId}/revert`, null, { local });
    if (queued) return shown(queued.task.id) ?? queued.task;
    replaceTask(data.task);
    notify();
    return data.task;
  },

  /**
   * One task with its history. Offline, the history is the copy kept from the last time the
   * task was opened (`historyMissing` when there is none), under the task as the list has it
   * now. Changes still waiting on this device are shown at the top of the history.
   */
  async fetchTask(idLike) {
    const id = realId(idLike);
    const listed = () => shown(id);
    const waiting = pendingActivity(id);
    // Added on this device and not sent yet: all there is to know about it is here.
    const timed = pendingTime(id);
    if (id < 0) {
      if (!listed()) throw new Error('That task is no longer on this device.');
      return { ...listed(), activity: waiting, time: timed, offlineCopy: true };
    }
    try {
      const data = await cachedGet(`/tasks/${id}`);
      if (!data.offlineCopy && !waiting.length && !timed.length) return remember(data.task);
      return { ...data.task, ...(listed() ?? {}), activity: [...waiting, ...(data.task.activity ?? [])], time: [...timed, ...(data.task.time ?? []).filter((entry) => !entry.running)], offlineCopy: !!data.offlineCopy };
    } catch (error) {
      if (!error.network || !listed()) throw error;
      return { ...listed(), activity: waiting, time: timed, offlineCopy: true, historyMissing: true };
    }
  },

  /**
   * Erase a finished task for good: the task, its history and the time logged on it. There is
   * no undo; the nightly backup keeps a copy for 30 days. Needs a connection, so that a delete
   * can never be applied to a task that has changed since.
   */
  async deleteTask(idLike) {
    const id = realId(idLike);
    if (id < 0) throw new Error('This task has not reached the server yet. Reconnect, then try again.');
    const { deleted } = await api('DELETE', `/tasks/${id}`);
    removed.add(id);
    closedLocal = prune(closedLocal);
    if (base) base.tasks = prune(base.tasks);
    state.tasks = prune(state.tasks);
    // Everything this device kept about it goes too: its saved copy and its undoable changes.
    kvDel(`get:/tasks/${id}`);
    for (const [entryId, known] of knownEntries) if (known.task?.id === id) knownEntries.delete(entryId);
    notify();
    await load();
    return deleted;
  },

  async fetchClosed(status = 'done') {
    const params = new URLSearchParams({ status });
    const category = state.filter === 'all' ? null : categoryById(state.filter);
    if (category) params.set('category', category.name);
    const { tasks } = await cachedGet(`/tasks?${params}`).catch((error) => {
      if (!error.network) throw error;
      return { tasks: [] };
    });
    // Tasks closed or reopened by changes still waiting here are not in the server's list yet.
    const mine = closedLocal.filter((t) => t.status === status && (!category || t.category_id === category.id));
    const moved = new Set([...mine, ...state.tasks].map((t) => t.id));
    return prune([...mine, ...tasks.filter((t) => !moved.has(t.id))]);
  },

  /** Start timing a task. Shows as running at once; the server stops any other timer. */
  async startTimer(idLike) {
    const id = realId(idLike);
    const task = state.tasks.find((t) => t.id === id);
    const waiting = state.offline || pending.length > 0;
    if (!waiting) {
      setTimer({ id: null, task_id: id, ref: task?.ref ?? `T-${id}`, title: task?.title ?? '', seconds: 0 });
      notify();
    }
    try {
      const { data } = await change('POST', '/timer/start', { task_id: id }, { local: { task_id: id, label: `Starting the timer on “${task?.title ?? 'a task'}”` } });
      if (!data) return;
      setTimer(data.timer);
      await load(); // the task that was being timed before now has a new total
    } catch (error) {
      if (!waiting) await load();
      throw error;
    }
  },

  async stopTimer() {
    const running = state.timer;
    const waiting = state.offline || pending.length > 0;
    if (!waiting) {
      setTimer(null);
      notify();
    }
    try {
      // Started and stopped without ever reaching the server: send it as one finished stretch.
      const start = running && [...pending].reverse().find((op) => op.path.startsWith('/timer/'));
      if (start && start.path === '/timer/start' && start.body.task_id === running.task_id && !inFlight.includes(start) && !pending.slice(pending.indexOf(start) + 1).some((op) => touches(op, running.task_id))) {
        const ended = new Date().toISOString();
        await outboxRemove([start.seq]);
        pending = pending.filter((op) => op !== start);
        rebuild();
        if (Date.parse(ended) - Date.parse(start.at) >= 5000) {
          await enqueue({ id: newId(), at: ended, method: 'POST', path: `/tasks/${running.task_id}/time`, body: { started_at: start.at, ended_at: ended }, base: null, local: { label: `Time on “${running.title}”` } });
        }
        notify();
        return null;
      }
      const { data } = await change('POST', '/timer/stop', null, { local: { task_id: running?.task_id, label: 'Stopping the timer' } });
      if (!data) return null;
      await load();
      return data.stopped;
    } catch (error) {
      if (!waiting) await load();
      throw error;
    }
  },

  async addTime(idLike, entry) {
    const id = realId(idLike);
    const { data } = await change('POST', `/tasks/${id}/time`, entry, { local: { label: 'Adding time' } });
    if (!data) return actions.fetchTask(id);
    replaceTask(data.task);
    notify();
    return data.task;
  },

  async updateTime(entryId, fields) {
    const { task } = await api('PATCH', `/time/${entryId}`, fields);
    replaceTask(task);
    await load(); // clears the "needs checking" notice if this was the entry behind it
    return task;
  },

  async deleteTime(entryId) {
    const { task } = await api('DELETE', `/time/${entryId}`);
    replaceTask(task);
    await load();
    return task;
  },

  fetchTimeSummary: (days = 7) => cachedGet(`/time/summary?days=${days}`),

  /**
   * Answer a question an agent asked: one of its options, your own words, or both. It shows as
   * answered at once. With no connection the answer is kept on this device and sent later,
   * except for a locked question: that one takes your PIN and is only ever answered live.
   */
  async answerAsk(askId, { option = null, text = '', standing = false, pin = '' } = {}) {
    const ask = state.asks.find((other) => other.id === askId);
    if (!ask || ask.status !== 'open') throw new Error('That question is no longer open.');
    const words = String(text ?? '').trim();
    if (!option && !words) throw new Error('Pick one of the choices, or write what you want done.');
    const body = { option: option || null, text: words, standing: !!standing };
    if (ask.protected) return answerLocked(ask, body, pin);
    const picked = ask.options.find((item) => item.id === option);
    const waiting = state.offline || pending.length > 0;
    if (!waiting) {
      // Shown at once, ahead of the server's answer.
      const index = state.asks.indexOf(ask);
      state.asks = state.asks.with(index, { ...ask, status: 'answered', answer: { option: body.option, option_label: picked?.label ?? null, text: words, standing: body.standing, verified: false, answered_at: new Date().toISOString(), sending: true } });
      notify();
    }
    try {
      const { data } = await change('POST', `/asks/${askId}/answer`, body, { local: { ask_id: askId, label: `Answering “${ask.question}”` } });
      if (data) {
        putAsk(data.ask);
        notify();
      }
    } catch (error) {
      if (!waiting) { rebuild(); notify(); await load(); }
      throw error;
    }
    return undefined;
  },

  /**
   * Set the PIN for locked questions, or change it (which takes the current one). There is no
   * clearing it from the app: a forgotten PIN is reset on the machine that runs the list.
   */
  async setPin({ pin, current = '' }) {
    if (!isPin(pin)) throw new Error('A PIN is exactly 6 digits.');
    try {
      const data = await api('POST', '/lock/pin', current ? { pin, current } : { pin });
      putLock(data.lock);
      notify();
      return data;
    } catch (error) {
      if (error.network) throw new Error('Setting a PIN needs a connection. Try again when you are back online.');
      putLock(error.data?.lock);
      notify();
      throw error;
    }
  },

  /** Take an answer back. One not sent yet simply leaves this device's queue. */
  async retractAnswer(askId) {
    const op = pending.find((other) => other.path === `/asks/${askId}/answer`);
    if (op && !inFlight.includes(op)) {
      await outboxRemove([op.seq]);
      pending = pending.filter((other) => other !== op);
      rebuild();
      notify();
      return;
    }
    const ask = state.asks.find((other) => other.id === askId);
    const { data } = await change('POST', `/asks/${askId}/retract`, null, { local: { ask_id: askId, label: `Taking back the answer to “${ask?.question ?? 'a question'}”` } });
    if (data) {
      putAsk(data.ask);
      notify();
    }
  },

  async addCategory(name) {
    const { category } = await api('POST', '/categories', { name });
    await load();
    return category;
  },

  async updateCategory(id, fields) {
    await api('PATCH', `/categories/${id}`, fields);
    await load();
  },

  async setDesign(design) {
    await api('PUT', '/settings', { design });
    state.design = design;
  },

  resetDemo: () => api('POST', '/reset').then(load),
};

// ---- quick add ----

/**
 * Pull optional shortcuts out of typed text: "#work" picks a category, "!now" an urgency and
 * "@agent" hands the task to an agent. Anything else is the title.
 */
export function parseQuickAdd(text) {
  const input = {};
  const words = [];
  for (const word of text.trim().split(/\s+/)) {
    const tag = word.slice(1).toLowerCase();
    if (word[0] === '#' && tag) {
      const category = state.categories.find((c) => c.name.toLowerCase() === tag || c.name.toLowerCase().startsWith(tag));
      if (category) { input.category = category.name; continue; }
    }
    if (word[0] === '!' && URGENCY_LABEL[tag]) { input.urgency = tag; continue; }
    if (word === '@agent') { input.owner = 'agent'; continue; }
    words.push(word);
  }
  input.title = words.join(' ');
  return input;
}

/** "Sign it > Send it > File it" is three steps, each waiting for the one before. */
export function splitChain(text) {
  return String(text).split(/\s+>\s+/).map((step) => step.trim()).filter(Boolean);
}

/** Defaults for a new task from where you are: the chosen category, plus any group you add into. */
export function withContext(input, urgency) {
  const out = { ...input };
  if (!out.category && state.filter !== 'all') out.category = categoryById(state.filter)?.name;
  if (!out.urgency && urgency) out.urgency = urgency;
  // Added while looking at the agents' tasks: it is one of theirs.
  if (!out.owner && state.who === 'agents') out.owner = 'agent';
  return out;
}

// ---- formatting ----

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ESC[ch]);

function dayDiff(from, to) {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400000);
}

export function shortDate(date) {
  const d = new Date(`${date}T12:00:00Z`);
  const sameYear = date.slice(0, 4) === state.today.slice(0, 4);
  return d.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
}

/** { text, tone } for a due date; tone is overdue, today, near or far. */
export function dueInfo(task) {
  if (!task.due_date) return null;
  const diff = dayDiff(state.today, task.due_date);
  if (diff < 0) return { text: diff === -1 ? 'Due yesterday' : `${-diff} days overdue`, tone: 'overdue' };
  if (diff === 0) return { text: 'Due today', tone: 'today' };
  if (diff === 1) return { text: 'Due tomorrow', tone: 'near' };
  if (diff < 7) {
    const weekday = new Date(`${task.due_date}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long' });
    return { text: `Due ${weekday}`, tone: 'near' };
  }
  return { text: `Due ${shortDate(task.due_date)}`, tone: 'far' };
}

export function addDays(date, days) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function timeAgo(iso) {
  const seconds = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 7 * 86400) return `${Math.floor(seconds / 86400)}d ago`;
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export const actorName = (actor) => (actor === 'you' ? 'You' : actor);
