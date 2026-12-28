// The list's rules, as this device applies them on its own while it cannot reach the server:
// what a change does to a task, and everything the server works out from the tasks (which group
// a task shows under, what is blocked, what has become ready). The server remains the judge:
// when the device reconnects it sends the changes themselves, not these results.
//
// Nothing here touches the page, the network or storage, so the same code is checked against
// the server's own rules in test/rules.test.js.

export const ACTIVE = ['inbox', 'open', 'waiting'];
export const URGENCY_IDS = ['now', 'soon', 'later', 'someday'];
const isActive = (status) => ACTIVE.includes(status);
const FIELDS = ['title', 'notes', 'urgency', 'status', 'waiting_on', 'owner', 'due_date', 'not_before'];

/** Today's date (YYYY-MM-DD) in a time zone. */
export function todayIn(timeZone, at = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

/** Inbox rule: a task leaves the Inbox once it has a category and an urgency, and cannot be Open without them. */
export function settleStatus(task) {
  const sorted = task.category_id !== null && task.category_id !== undefined && !!task.urgency;
  if (task.status === 'inbox' && sorted) return 'open';
  if (task.status === 'open' && !sorted) return 'inbox';
  return task.status;
}

// Tasks added on this device before the server has numbered them have negative ids; they sort last.
const byId = (a, b) => (a.id < 0) - (b.id < 0) || Math.abs(a.id) - Math.abs(b.id);
export const refList = (ids) => ids.map((id) => (id < 0 ? 'New' : `T-${id}`)).join(', ');

/**
 * Work out, for every task, the facts the server derives: the group it shows under, whether it
 * is blocked or held back, and whether something due is waiting for it. Changes `tasks` in place.
 */
export function derive(tasks, today) {
  const have = new Map(tasks.map((task) => [task.id, task]));
  for (const task of tasks) {
    // Each link carries a little about the task on its other end; keep that current.
    task.blocked_by = (task.blocked_by ?? []).map((link) => {
      const live = have.get(link.id);
      return live ? { ...link, title: live.title, status: live.status, category: live.category ?? null, completed_at: live.completed_at ?? null } : link;
    }).sort(byId);
    task.blocks = (task.blocks ?? []).map((link) => {
      const live = have.get(link.id);
      return live ? { ...link, title: live.title, status: live.status, category: live.category ?? null } : link;
    }).sort(byId);
  }
  // Walk up from each due task through its unfinished blockers: those are what has to happen
  // today. Where two due tasks wait for the same one, the earlier date counts.
  const pressed = new Map();
  const due = tasks
    .filter((task) => task.status === 'open' && task.due_date && task.due_date <= today && task.blocked_by.length)
    .sort((a, b) => a.due_date.localeCompare(b.due_date) || a.id - b.id);
  for (const target of due) {
    const seen = new Set([target.id]);
    const stack = [target.id];
    while (stack.length) {
      for (const blocker of have.get(stack.pop())?.blocked_by ?? []) {
        if (seen.has(blocker.id) || !isActive(blocker.status)) continue;
        seen.add(blocker.id);
        if (!pressed.has(blocker.id)) pressed.set(blocker.id, { id: target.id, ref: target.ref, title: target.title, due_date: target.due_date, category: target.category ?? null });
        stack.push(blocker.id);
      }
    }
  }
  for (const task of tasks) {
    const active = isActive(task.status);
    const dueNow = task.status === 'open' && !!task.due_date && task.due_date <= today;
    const blocked = active && task.blocked_by.some((blocker) => isActive(blocker.status));
    const neededFor = active ? pressed.get(task.id) ?? null : null;
    const isPressed = task.status === 'open' && !blocked && !!neededFor;
    task.effective_urgency = dueNow || isPressed ? 'now' : task.urgency;
    task.pinned = dueNow || isPressed;
    task.overdue = active && !!task.due_date && task.due_date < today;
    task.deferred = task.status === 'open' && !dueNow && !isPressed && !!task.not_before && task.not_before > today;
    task.blocked = blocked;
    task.held = task.status === 'open' && blocked && !dueNow;
    task.needed_for = neededFor;
  }
  return tasks;
}

// ---- the owner's own order ----
//
// Every task has a place, a number: lower is higher up the list. Places are spread out so that
// a task can be put between two others without touching either. The same sums as the server's.

const GAP = 1024;
const RANK = { now: 0, soon: 1, later: 2, someday: 3 };
const rank = (task) => (task.effective_urgency ? RANK[task.effective_urgency] : 9);
const byPlace = (a, b) => a.position - b.position || a.created_at.localeCompare(b.created_at) || a.id - b.id;

/** The list's order: urgency group; within Now, what is due first; then the owner's own order. */
export function compare(a, b) {
  return rank(a) - rank(b) || Number(!!b.pinned) - Number(!!a.pinned) || byPlace(a, b);
}

// A task's own due date, or the earlier date of a due task that is waiting for it.
function deadline(task) {
  const own = task.due_date ?? '9999-12-31';
  const inherited = task.needed_for && !task.blocked ? task.needed_for.due_date : own;
  return inherited < own ? inherited : own;
}

/** Date order: urgency group, then earliest due date, then oldest first. */
export function compareByDue(a, b) {
  return rank(a) - rank(b) || deadline(a).localeCompare(deadline(b)) || a.created_at.localeCompare(b.created_at) || a.id - b.id;
}

/** The place below every task on the list: where a new task goes, and one that changes group. */
export function bottom(tasks) {
  return tasks.reduce((most, task) => Math.max(most, task.position ?? 0), 0) + GAP;
}

/**
 * A place right below the task `after`, or failing that right above the task `before`.
 * Null when neither is on the list. May spread every task out again to make room.
 */
export function placeBeside(tasks, id, { after = null, before = null } = {}) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const others = tasks.filter((task) => task.id !== id).sort(byPlace);
    const above = after === null ? -1 : others.findIndex((task) => task.id === after);
    const below = before === null ? -1 : others.findIndex((task) => task.id === before);
    let low;
    let high;
    if (above >= 0) {
      low = others[above].position;
      high = others[above + 1]?.position ?? low + 2 * GAP;
    } else if (below >= 0) {
      high = others[below].position;
      low = others[below - 1]?.position ?? high - 2 * GAP;
    } else return null;
    if (high - low > 1e-6) return (low + high) / 2;
    [...tasks].sort(byPlace).forEach((task, index) => { task.position = (index + 1) * GAP; });
  }
  return null;
}

const anchor = (value) => (value === null || value === undefined || value === '' ? null : Number(value));

// ---- applying one change to this device's copy of the list ----

class RuleError extends Error {}

function cleanTitle(value) {
  const title = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!title) throw new RuleError('A task needs a title.');
  if (title.length > 300) throw new RuleError('Keep the title under 300 characters; put detail in the notes.');
  return title;
}

function categoryOf(list, name) {
  if (name === null || name === undefined || name === '') return null;
  const found = list.categories.find((category) => category.name.toLowerCase() === String(name).trim().toLowerCase());
  if (!found) throw new RuleError(`No category "${name}". Categories are: ${list.categories.map((category) => category.name).join(', ')}.`);
  return found;
}

const linkTo = (task) => ({ id: task.id, ref: task.ref, title: task.title, status: task.status, category: task.category ?? null, completed_at: task.completed_at ?? null });
const linkFrom = (task) => ({ id: task.id, ref: task.ref, title: task.title, status: task.status, category: task.category ?? null });

/** Does `from` wait for `to`, directly or through other tasks? */
function waitsFor(list, from, to, seen = new Set()) {
  if (from === to) return true;
  if (seen.has(from)) return false;
  seen.add(from);
  const task = list.tasks.find((t) => t.id === from);
  return (task?.blocked_by ?? []).some((link) => waitsFor(list, link.id, to, seen));
}

/** Replace what a task waits for, keeping both ends of every link in step. */
function setLinks(list, task, ids) {
  const wanted = [...new Set(ids.map(Number))];
  const current = new Map((task.blocked_by ?? []).map((link) => [link.id, link]));
  const next = [];
  for (const id of wanted) {
    if (current.has(id)) { next.push(current.get(id)); continue; }
    if (id === task.id) throw new RuleError('A task cannot wait for itself.');
    const blocker = list.tasks.find((t) => t.id === id);
    if (!blocker) throw new RuleError(`${refList([id])} is not an open task on this device, so nothing can be set to wait for it while offline.`);
    if (waitsFor(list, id, task.id)) throw new RuleError(`${blocker.ref} already waits for ${task.ref}, so ${task.ref} cannot wait for ${blocker.ref}. That would be a loop.`);
    next.push(linkTo(blocker));
  }
  for (const other of list.tasks) {
    const linked = wanted.includes(other.id);
    const has = (other.blocks ?? []).some((link) => link.id === task.id);
    if (linked && !has) other.blocks = [...(other.blocks ?? []), linkFrom(task)];
    if (!linked && has) other.blocks = other.blocks.filter((link) => link.id !== task.id);
  }
  task.blocked_by = next.sort(byId);
}

function newTask(list, input, id, at) {
  const category = categoryOf(list, input.category);
  const task = {
    id, ref: 'New', key: null, title: cleanTitle(input.title), notes: String(input.notes ?? '').trim(),
    category_id: category?.id ?? null, category: category?.name ?? null,
    urgency: input.urgency || null, status: input.status ?? 'inbox', waiting_on: String(input.waiting_on ?? '').trim(),
    owner: input.owner ?? 'me', due_date: input.due_date || null, not_before: input.not_before || null,
    blocked_by: [], blocks: [], time_you: 0, time_agents: 0,
    created_at: at, updated_at: at, completed_at: null,
    position: (input.move && placeBeside(list.tasks, id, { after: anchor(input.move.after), before: anchor(input.move.before) })) ?? bottom(list.tasks),
    // Not yet known to the server: it has no T-number until this device reconnects.
    unsent: true,
  };
  if (task.waiting_on && input.status === undefined) task.status = 'waiting';
  task.status = settleStatus(task);
  list.tasks.push(task);
  if (input.blocked_by?.length) setLinks(list, task, input.blocked_by);
  return task;
}

/** The fields a change altered, as { field: [before, after] }, the way the server logs them. */
function diff(before, after) {
  const changes = {};
  for (const key of FIELDS) if ((before[key] ?? null) !== (after[key] ?? null)) changes[key] = [before[key] ?? null, after[key] ?? null];
  if ((before.category ?? null) !== (after.category ?? null)) changes.category = [before.category ?? null, after.category ?? null];
  const was = refList((before.blocked_by ?? []).map((link) => link.id));
  const now = refList((after.blocked_by ?? []).map((link) => link.id));
  if (was !== now) changes.blocked_by = [was, now];
  return changes;
}

function updateTask(list, task, input, at, out) {
  const before = { ...task, blocked_by: [...(task.blocked_by ?? [])] };
  const { blocked_by: links, category, comment, move, ...fields } = input;
  const active = list.tasks.filter((other) => isActive(other.status));
  if (fields.title !== undefined) fields.title = cleanTitle(fields.title);
  if (fields.notes !== undefined) fields.notes = String(fields.notes ?? '').trim();
  if (fields.waiting_on !== undefined) fields.waiting_on = String(fields.waiting_on ?? '').trim();
  for (const key of ['urgency', 'due_date', 'not_before']) if (fields[key] === '') fields[key] = null;
  Object.assign(task, fields);
  if (category !== undefined) {
    const found = categoryOf(list, category);
    task.category_id = found?.id ?? null;
    task.category = found?.name ?? null;
  }
  if (fields.status === 'waiting' || (fields.waiting_on && fields.status === undefined && before.status !== 'waiting' && isActive(before.status))) task.status = 'waiting';
  if (task.status !== 'waiting' && before.status === 'waiting' && fields.waiting_on === undefined) task.waiting_on = '';
  task.status = settleStatus(task);
  task.completed_at = task.status === 'done' ? (before.status === 'done' ? before.completed_at : at) : null;
  if (links !== undefined) setLinks(list, task, links);
  // Its place in the list: where it was put, or the bottom of a group it has just joined.
  const regrouped = (task.urgency ?? null) !== (before.urgency ?? null) && !!task.urgency;
  if (move) task.position = placeBeside(active, task.id, { after: anchor(move.after), before: anchor(move.before) }) ?? (regrouped ? bottom(active) : before.position);
  else if (regrouped) task.position = bottom(active);
  out.moved = task.position !== before.position;
  const changes = diff(before, task);
  out.changes = changes;
  out.task = task;
  out.released = [];
  if (!Object.keys(changes).length) return;
  task.updated_at = at;

  const closing = isActive(before.status) && !isActive(task.status);
  const reopening = !isActive(before.status) && isActive(task.status);
  if (closing) {
    // Whatever waited only for this task is free. Finishing it makes them ready; dropping it
    // sends the sorted ones back to the Inbox for a look, as the server does.
    const freed = list.tasks.filter((other) => isActive(other.status)
      && (other.blocked_by ?? []).some((link) => link.id === task.id)
      && !(other.blocked_by ?? []).some((link) => link.id !== task.id && isActive(link.status)));
    for (const other of list.tasks) {
      other.blocked_by = (other.blocked_by ?? []).map((link) => (link.id === task.id ? { ...link, status: task.status, completed_at: task.completed_at } : link));
      other.blocks = (other.blocks ?? []).map((link) => (link.id === task.id ? { ...link, status: task.status } : link));
    }
    if (task.status === 'dropped') {
      for (const other of freed) {
        if (other.status !== 'open') continue;
        other.urgency = null;
        other.status = settleStatus(other);
        other.updated_at = at;
      }
    }
    out.released = freed;
    if (list.timer?.task_id === task.id) list.timer = null;
    list.tasks = list.tasks.filter((other) => other.id !== task.id);
    list.closed = [task, ...(list.closed ?? []).filter((other) => other.id !== task.id)];
  } else if (reopening) {
    list.closed = (list.closed ?? []).filter((other) => other.id !== task.id);
    if (!list.tasks.includes(task)) list.tasks.push(task);
    for (const other of list.tasks) {
      other.blocked_by = (other.blocked_by ?? []).map((link) => (link.id === task.id ? { ...link, status: task.status, completed_at: null } : link));
      other.blocks = (other.blocks ?? []).map((link) => (link.id === task.id ? { ...link, status: task.status } : link));
    }
  }
}

/**
 * Apply one queued change to this device's copy of the list: `list` is { tasks, categories,
 * timer, closed } and is changed in place. `op` is the request the server will be sent,
 * { at, method, path, body, local }; `local` holds what only this device knows, such as the
 * stand-in ids of tasks it has added. `out` receives what the caller may want to show.
 * Throws when the change breaks a rule the device can check for itself.
 */
export function applyLocal(list, op, out = {}) {
  const segments = op.path.split('?')[0].split('/').filter(Boolean);
  const body = op.body ?? {};
  const local = op.local ?? {};
  const find = (value) => {
    const id = Number(value);
    return list.tasks.find((task) => task.id === id) ?? (list.closed ?? []).find((task) => task.id === id) ?? null;
  };
  if (op.method === 'POST' && segments[0] === 'tasks' && segments.length === 1) {
    out.task = newTask(list, body, local.id, op.at);
    out.changes = null;
    return out;
  }
  if (op.method === 'POST' && segments[0] === 'chains') {
    const { titles, after, title: ignored, blocked_by: firstWaitsFor, due_date: dueDate, ...shared } = body;
    if (!Array.isArray(titles) || titles.length < 2) throw new RuleError('A chain needs at least two steps.');
    if (titles.length > 30) throw new RuleError('Keep a chain to 30 steps or fewer.');
    let previous = after === undefined || after === null || after === '' ? firstWaitsFor : [after];
    out.tasks = titles.map((title, index) => {
      const task = newTask(list, { ...shared, title, blocked_by: previous, due_date: index === titles.length - 1 ? dueDate : undefined }, local.ids[index], op.at);
      previous = [task.id];
      return task;
    });
    return out;
  }
  if (op.method === 'PATCH' && segments[0] === 'tasks' && segments.length === 2) {
    // A finished task being reopened is not on the list; the change carries it along.
    const task = find(segments[1]) ?? (local.task ? { ...local.task } : null);
    if (!task) throw new RuleError('That task is no longer on this device.');
    updateTask(list, task, body, op.at, out);
    return out;
  }
  if (op.method === 'POST' && segments[0] === 'tasks' && segments[2] === 'comments') {
    if (!String(body.text ?? '').trim()) throw new RuleError('The comment is empty.');
    out.task = find(segments[1]);
    return out;
  }
  if (op.method === 'POST' && segments[0] === 'activity' && segments[2] === 'revert') {
    // Undoing a logged change puts the old values back; the change carries what they were.
    const task = find(local.task_id) ?? (local.task ? { ...local.task } : null);
    if (!task || !local.changes) throw new RuleError('That change cannot be undone while offline.');
    const input = {};
    for (const [key, [before]] of Object.entries(local.changes)) {
      if (key === 'blocked_by') input.blocked_by = String(before ?? '').split(',').map((ref) => Number(ref.replace(/\D/g, ''))).filter(Boolean);
      else input[key] = before;
    }
    updateTask(list, task, input, op.at, out);
    return out;
  }
  // ---- questions from agents ----
  if (op.method === 'POST' && segments[0] === 'asks' && (segments[2] === 'answer' || segments[2] === 'retract')) {
    const ask = (list.asks ?? []).find((item) => item.id === Number(segments[1]));
    if (!ask) throw new RuleError('That question is no longer on this device.');
    out.ask = ask;
    if (segments[2] === 'retract') {
      ask.status = 'open';
      ask.answer = null;
      return out;
    }
    if (ask.status !== 'open') throw new RuleError('That question has already been answered.');
    // A locked question is answered live, with proof that it is you; it is never kept for later.
    if (ask.protected) throw new RuleError('This question is locked, so answering it needs a connection.');
    const given = body.option !== null && body.option !== undefined && body.option !== '';
    const picked = given ? ask.options.find((option) => option.id === String(body.option)) : null;
    if (given && !picked) throw new RuleError('That is not one of the choices for this question.');
    const words = String(body.text ?? '').trim();
    if (words && !ask.allow_text) throw new RuleError('This question takes one of its choices only, not your own words.');
    if (!picked && !words) throw new RuleError('Pick one of the choices, or write what you want done.');
    if (body.standing && !ask.can_stand) throw new RuleError('This question does not offer “use this answer from now on”.');
    ask.status = 'answered';
    ask.answer = { option: picked?.id ?? null, option_label: picked?.label ?? null, text: words, standing: !!body.standing, verified: false, answered_at: op.at, unsent: true };
    return out;
  }
  // ---- time ----
  const spend = (taskId, from, to) => {
    const seconds = Math.round((Date.parse(to) - Date.parse(from)) / 1000);
    const task = find(taskId);
    // Under five seconds is a mis-tap, as on the server.
    if (task && seconds >= 5) task.time_you = (task.time_you ?? 0) + seconds;
  };
  if (op.method === 'POST' && segments[0] === 'timer' && segments[1] === 'start') {
    const task = find(body.task_id);
    if (!task) throw new RuleError('That task is no longer on this device.');
    if (!ACTIVE.includes(task.status)) throw new RuleError(`${task.ref} is ${task.status}. Reopen it before timing more work on it.`);
    if (list.timer?.task_id === task.id) return out;
    // Only one timer runs at a time: starting this one ends the other.
    if (list.timer) spend(list.timer.task_id, list.timer.started_at, op.at);
    list.timer = { id: null, task_id: task.id, ref: task.ref, title: task.title, started_at: op.at, seconds: 0 };
    return out;
  }
  if (op.method === 'POST' && segments[0] === 'timer' && segments[1] === 'stop') {
    if (list.timer) spend(list.timer.task_id, list.timer.started_at, op.at);
    list.timer = null;
    return out;
  }
  if (op.method === 'POST' && segments[0] === 'tasks' && segments[2] === 'time') {
    const task = find(segments[1]);
    if (!task) throw new RuleError('That task is no longer on this device.');
    if (body.started_at && body.ended_at) spend(task.id, body.started_at, body.ended_at);
    else {
      const minutes = Number(body.minutes);
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > 24 * 60) throw new RuleError('Give the time in minutes, between 1 and 1440.');
      task.time_you = (task.time_you ?? 0) + Math.round(minutes) * 60;
    }
    out.task = task;
    return out;
  }
  throw new RuleError('This needs a connection. You are offline.');
}
