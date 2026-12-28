// Task store: SQLite schema plus every business rule. The HTTP API and the MCP tools are thin
// wrappers around this file, so a rule written here holds for you and for agents alike.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const URGENCIES = ['now', 'soon', 'later', 'someday'];
export const STATUSES = ['inbox', 'open', 'waiting', 'done', 'dropped'];
export const ACTIVE_STATUSES = ['inbox', 'open', 'waiting'];
export const OWNERS = ['me', 'agent'];
const URGENCY_RANK = { now: 0, soon: 1, later: 2, someday: 3 };
// The room left between two tasks' places in the list, so one can be put between them.
const GAP = 1024;
const EDITABLE = ['title', 'notes', 'category', 'urgency', 'status', 'waiting_on', 'owner', 'due_date', 'not_before', 'blocked_by'];
const DEFAULT_CATEGORIES = [
  ['Work', '#2f6fed'],
  ['Personal', '#1f9d6b'],
];
const PALETTE = ['#2f6fed', '#1f9d6b', '#c2571a', '#8b46c9', '#c43d6b', '#0f8ea3', '#8a7a12'];

export class TodoError extends Error {
  constructor(message, code = 'invalid') {
    super(message);
    this.code = code;
  }
}

/** Today's date (YYYY-MM-DD) in the owner's time zone. */
/** The machine's own time zone, used when nothing sets TODO_TZ. */
export function systemTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function todayIn(timeZone, at = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

export function addDays(date, days) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** Accepts 7, "7", "A-7" or "a7". */
export function parseAskId(value) {
  const match = /^\s*(?:a-?)?(\d+)\s*$/i.exec(String(value ?? ''));
  if (!match) throw new TodoError(`"${value}" is not a question ID. Use the form A-7.`);
  return Number(match[1]);
}

/** Accepts 12, "12", "T-12" or "t12". */
export function parseTaskId(value) {
  const match = /^\s*(?:t-?)?(\d+)\s*$/i.exec(String(value ?? ''));
  if (!match) throw new TodoError(`"${value}" is not a task ID. Use the form T-12.`);
  return Number(match[1]);
}

export class Store {
  /**
   * @param {string} path SQLite file, or ":memory:".
   * @param {{timeZone?: string, now?: () => Date}} [options]
   */
  constructor(path, options = {}) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.path = path;
    this.timeZone = options.timeZone ?? systemTimeZone();
    this.now = options.now ?? (() => new Date());
    this.listeners = new Set();
    this.activityListeners = new Set();
    this.timerListeners = new Set();
    this.releaseListeners = new Set();
    this.askListeners = new Set();
    // How long the owner can take an answer back. Only after that do agents get to see it.
    const grace = Number(options.askGraceSeconds ?? process.env.TODO_ASK_GRACE_SECONDS ?? 10);
    this.askGraceMs = (Number.isFinite(grace) && grace >= 0 ? Math.min(grace, 3600) : 10) * 1000;
    this.depth = 0;
    this.madeAt = null; // set while applying a change that was made earlier, on a device that was offline
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS categories (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        color TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        category_id INTEGER REFERENCES categories(id),
        urgency TEXT CHECK (urgency IN ('now','soon','later','someday')),
        status TEXT NOT NULL DEFAULT 'inbox' CHECK (status IN ('inbox','open','waiting','done','dropped')),
        waiting_on TEXT NOT NULL DEFAULT '',
        owner TEXT NOT NULL DEFAULT 'me' CHECK (owner IN ('me','agent')),
        due_date TEXT,
        not_before TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        -- Where the task sits in the list: lower is higher up. The order inside a group is
        -- the owner's own, set by dragging.
        position REAL NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status);
      CREATE TABLE IF NOT EXISTS activity (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER NOT NULL REFERENCES tasks(id),
        at TEXT NOT NULL,
        actor TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('create','update','comment')),
        changes TEXT,
        text TEXT NOT NULL DEFAULT '',
        reverted_by INTEGER
      );
      CREATE INDEX IF NOT EXISTS activity_task ON activity(task_id);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      -- The PIN for locked questions (see proof.js): at most one row. Kept apart from settings
      -- so that nothing which reads or clears settings ever touches it.
      CREATE TABLE IF NOT EXISTS owner_lock (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        salt TEXT NOT NULL,
        hash TEXT NOT NULL,
        params TEXT NOT NULL,
        set_at TEXT NOT NULL,
        fails INTEGER NOT NULL DEFAULT 0,
        paused_until TEXT
      );
      CREATE TABLE IF NOT EXISTS time_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER NOT NULL REFERENCES tasks(id),
        who TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        source TEXT NOT NULL CHECK (source IN ('timer','manual','agent')),
        note TEXT NOT NULL DEFAULT '',
        flag TEXT NOT NULL DEFAULT '',
        nudged_at TEXT
      );
      CREATE INDEX IF NOT EXISTS time_entries_task ON time_entries(task_id);
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        prefs TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        last_ok_at TEXT
      );
      -- "blocked waits for blocker": one row per dependency between two tasks.
      CREATE TABLE IF NOT EXISTS task_links (
        blocker_id INTEGER NOT NULL REFERENCES tasks(id),
        blocked_id INTEGER NOT NULL REFERENCES tasks(id),
        created_at TEXT NOT NULL,
        PRIMARY KEY (blocker_id, blocked_id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS task_links_blocked ON task_links(blocked_id);
      -- Changes sent by a device, by the id the device gave each one. A change that arrives
      -- twice (a retry after a lost answer, or after being offline) is applied once.
      CREATE TABLE IF NOT EXISTS client_ops (id TEXT PRIMARY KEY, at TEXT NOT NULL, result TEXT NOT NULL);
      -- Tasks created on a device before it could reach the server: its stand-in name for each,
      -- and the task it became, so later changes that use the stand-in still find it.
      CREATE TABLE IF NOT EXISTS client_refs (temp TEXT PRIMARY KEY, task_id INTEGER NOT NULL);
      -- A question an agent has put to the owner on a task, and the owner's answer to it.
      CREATE TABLE IF NOT EXISTS asks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER NOT NULL REFERENCES tasks(id),
        kind TEXT NOT NULL CHECK (kind IN ('approve','choice')),
        question TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        options TEXT NOT NULL,
        recommended TEXT,
        allow_text INTEGER NOT NULL DEFAULT 1,
        can_stand INTEGER NOT NULL DEFAULT 0,
        protected INTEGER NOT NULL DEFAULT 0,
        context TEXT,
        asked_by TEXT NOT NULL,
        asked_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','withdrawn')),
        answer_option TEXT,
        answer_text TEXT NOT NULL DEFAULT '',
        standing INTEGER NOT NULL DEFAULT 0,
        verified INTEGER NOT NULL DEFAULT 0,
        answered_at TEXT,
        -- Until this moment the owner can take the answer back; from it on, agents can read it.
        release_at TEXT,
        -- Set when an agent confirms it has the answer, so it is not handed out again.
        delivered_at TEXT,
        delivered_to TEXT,
        withdrawn_at TEXT,
        withdrawn_by TEXT,
        withdraw_reason TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS asks_task ON asks(task_id);
      CREATE UNIQUE INDEX IF NOT EXISTS asks_one_open ON asks(task_id) WHERE status = 'open';
    `);
    // A caller's own stable name for a task, so a script can find the task it made last time.
    if (!this.db.prepare('PRAGMA table_info(tasks)').all().some((column) => column.name === 'key')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN key TEXT');
    }
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS tasks_key ON tasks(key) WHERE key IS NOT NULL');
    // Changes made to other tasks as a consequence of this one, so one Undo takes them all back.
    if (!this.db.prepare('PRAGMA table_info(activity)').all().some((column) => column.name === 'cascade')) {
      this.db.exec('ALTER TABLE activity ADD COLUMN cascade TEXT');
    }
    // The owner's own order. A list from before there was one starts in the order it was
    // already shown in (group, then due date, then oldest), so nothing moves on the day.
    if (!this.db.prepare('PRAGMA table_info(tasks)').all().some((column) => column.name === 'position')) {
      this.transaction(() => {
        this.db.exec('ALTER TABLE tasks ADD COLUMN position REAL NOT NULL DEFAULT 0');
        const place = this.db.prepare('UPDATE tasks SET position = ? WHERE id = ?');
        // Finished tasks too, so one that is reopened comes back where it would have been.
        this.listTasks({ status: 'all' }).sort(compareByDue).forEach((task, index) => place.run((index + 1) * GAP, task.id));
      });
    }
    const count = this.db.prepare('SELECT COUNT(*) AS n FROM categories').get().n;
    if (count === 0) {
      const insert = this.db.prepare('INSERT INTO categories (name, color, position) VALUES (?, ?, ?)');
      DEFAULT_CATEGORIES.forEach(([name, color], index) => insert.run(name, color, index));
    }
  }

  close() {
    this.db.close();
  }

  onChange(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit() {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        /* a broken listener must not fail a write */
      }
    }
  }

  /** Told about each logged action: { kind, actor, task, changes, text }. Used for notifications. */
  onActivity(listener) {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  }

  emitActivity(event) {
    for (const listener of this.activityListeners) {
      try {
        listener(event);
      } catch {
        /* a broken listener must not fail a write */
      }
    }
  }

  /** Told when a timer starts or stops: { type: 'start' | 'stop', entry }. Used for the pinned notification. */
  onTimer(listener) {
    this.timerListeners.add(listener);
    return () => this.timerListeners.delete(listener);
  }

  emitTimer(event) {
    for (const listener of this.timerListeners) {
      try {
        listener(event);
      } catch {
        /* a broken listener must not fail a write */
      }
    }
  }

  /**
   * Told when tasks stop waiting for another task: { reason: 'done' | 'dropped', actor, blocker,
   * released: [tasks] }. Used for the "now ready" notification.
   */
  onRelease(listener) {
    this.releaseListeners.add(listener);
    return () => this.releaseListeners.delete(listener);
  }

  emitRelease(event) {
    for (const listener of this.releaseListeners) {
      try {
        listener(event);
      } catch {
        /* a broken listener must not fail a write */
      }
    }
  }

  /**
   * Told when a question is put to the owner, answered, taken back or withdrawn:
   * { type: 'asked' | 'answered' | 'retracted' | 'withdrawn', actor, ask, task }.
   */
  onAsk(listener) {
    this.askListeners.add(listener);
    return () => this.askListeners.delete(listener);
  }

  emitAsk(event) {
    for (const listener of this.askListeners) {
      try {
        listener(event);
      } catch {
        /* a broken listener must not fail a write */
      }
    }
  }

  today() {
    return todayIn(this.timeZone, this.now());
  }

  /**
   * The moment a change counts as made: now, or, for a change being applied on behalf of a
   * device that made it while offline, the time it was made there.
   */
  stamp() {
    return this.madeAt ?? this.now().toISOString();
  }

  /** Apply changes as made at `at` (never later than now). Derived facts such as "due today" still use the real clock. */
  withTime(at, fn) {
    const given = new Date(at ?? NaN);
    const now = this.now();
    const before = this.madeAt;
    this.madeAt = Number.isNaN(given.getTime()) || given > now ? now.toISOString() : given.toISOString();
    try {
      return fn();
    } finally {
      this.madeAt = before;
    }
  }

  // ---- changes sent by devices ----

  /** What happened to a device's change the first time it arrived, or null if it never has. */
  opResult(id) {
    const row = this.db.prepare('SELECT result FROM client_ops WHERE id = ?').get(String(id));
    return row ? JSON.parse(row.result) : null;
  }

  recordOp(id, result) {
    const at = this.now();
    this.db.prepare('INSERT OR REPLACE INTO client_ops (id, at, result) VALUES (?, ?, ?)').run(String(id), at.toISOString(), JSON.stringify(result));
    // A device that has been away longer than this has long since been told the outcome.
    this.db.prepare('DELETE FROM client_ops WHERE at < ?').run(new Date(at.getTime() - 90 * 86400000).toISOString());
  }

  recordRef(temp, taskId) {
    this.db.prepare('INSERT OR REPLACE INTO client_refs (temp, task_id) VALUES (?, ?)').run(String(temp), taskId);
  }

  /** A device's stand-in name ("tmp-…") for a task it created offline becomes that task's id. */
  resolveRef(value) {
    if (typeof value !== 'string' || !value.startsWith('tmp-')) return value;
    const row = this.db.prepare('SELECT task_id FROM client_refs WHERE temp = ?').get(value);
    if (!row) throw new TodoError('This change is for a task that was added offline and could not be saved.', 'not_found');
    return row.task_id;
  }

  /** When a field of a task was last changed, from the log; null if it never was. */
  fieldChangedAt(id, key) {
    let latest = null;
    for (const row of this.db.prepare("SELECT at, changes FROM activity WHERE task_id = ? AND kind = 'update' AND changes IS NOT NULL").all(id)) {
      if (key in JSON.parse(row.changes) && (!latest || row.at > latest)) latest = row.at;
    }
    return latest;
  }

  /** All or nothing. A transaction started inside another simply joins it. */
  transaction(fn) {
    if (this.depth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.depth += 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.depth -= 1;
    }
  }

  // ---- the lock on protected questions ----
  //
  // Only the stored row is kept here. What counts as a right PIN, how many wrong tries are
  // allowed and how long the pause lasts are decided in proof.js, the one place that reads this.
  // Nothing in this file hands the row to a task, a question, a setting or an agent tool.

  /** @returns {{salt: string, hash: string, params: string, set_at: string, fails: number, paused_until: string|null}|null} */
  lockRow() {
    return this.db.prepare('SELECT salt, hash, params, set_at, fails, paused_until FROM owner_lock WHERE id = 1').get() ?? null;
  }

  /** Store a new PIN's salt and hash. Wrong tries and any pause start again from nothing. */
  saveLock({ salt, hash, params }, { quiet = false } = {}) {
    this.db
      .prepare('INSERT INTO owner_lock (id, salt, hash, params, set_at, fails, paused_until) VALUES (1, ?, ?, ?, ?, 0, NULL) ON CONFLICT(id) DO UPDATE SET salt = excluded.salt, hash = excluded.hash, params = excluded.params, set_at = excluded.set_at, fails = 0, paused_until = NULL')
      .run(salt, hash, JSON.stringify(params), this.now().toISOString());
    if (!quiet) this.emit();
  }

  /** Record how the count of wrong tries stands, and until when answering is paused, if it is. */
  noteLockTries(fails, pausedUntil = null) {
    this.db.prepare('UPDATE owner_lock SET fails = ?, paused_until = ? WHERE id = 1').run(fails, pausedUntil);
    this.emit();
  }

  /** Forget the PIN. Reached only from the reset command run on this machine, never from the app. */
  clearLock() {
    return this.db.prepare('DELETE FROM owner_lock').run().changes > 0;
  }

  // ---- settings ----

  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? JSON.parse(row.value) : fallback;
  }

  setSetting(key, value) {
    this.db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
    this.emit();
  }

  // ---- categories ----

  categories({ includeArchived = false } = {}) {
    const rows = this.db.prepare('SELECT id, name, color, position, archived FROM categories ORDER BY position, id').all();
    return rows.filter((row) => includeArchived || !row.archived).map((row) => ({ ...row, archived: !!row.archived }));
  }

  /** Resolve a category given by name or id. Returns null for an empty value. */
  resolveCategory(value) {
    if (value === null || value === undefined || value === '') return null;
    const all = this.categories();
    const found =
      typeof value === 'number'
        ? all.find((category) => category.id === value)
        : all.find((category) => category.name.toLowerCase() === String(value).trim().toLowerCase());
    if (!found) {
      throw new TodoError(`No category "${value}". Categories are: ${all.map((category) => category.name).join(', ')}.`);
    }
    return found;
  }

  addCategory({ name, color }) {
    const clean = String(name ?? '').trim();
    if (!clean) throw new TodoError('A category needs a name.');
    if (clean.length > 40) throw new TodoError('Keep category names under 40 characters.');
    const existing = this.db.prepare('SELECT id, archived FROM categories WHERE name = ?').get(clean);
    if (existing && !existing.archived) throw new TodoError(`There is already a category called "${clean}".`);
    if (existing) {
      this.db.prepare('UPDATE categories SET archived = 0 WHERE id = ?').run(existing.id);
    } else {
      const position = this.db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM categories').get().p;
      const pick = color || PALETTE[position % PALETTE.length];
      this.db.prepare('INSERT INTO categories (name, color, position) VALUES (?, ?, ?)').run(clean, pick, position);
    }
    this.emit();
    return this.resolveCategory(clean);
  }

  updateCategory(id, { name, color, archived }) {
    const row = this.db.prepare('SELECT * FROM categories WHERE id = ?').get(Number(id));
    if (!row) throw new TodoError('No such category.', 'not_found');
    const next = { name: row.name, color: row.color, archived: row.archived };
    if (name !== undefined) {
      const clean = String(name).trim();
      if (!clean) throw new TodoError('A category needs a name.');
      const clash = this.db.prepare('SELECT id FROM categories WHERE name = ? AND id != ?').get(clean, row.id);
      if (clash) throw new TodoError(`There is already a category called "${clean}".`);
      next.name = clean;
    }
    if (color !== undefined) next.color = String(color);
    if (archived !== undefined) {
      if (archived) {
        const inUse = this.db
          .prepare("SELECT COUNT(*) AS n FROM tasks WHERE category_id = ? AND status IN ('inbox','open','waiting')")
          .get(row.id).n;
        if (inUse) throw new TodoError(`"${row.name}" still has ${inUse} open task${inUse === 1 ? '' : 's'}. Move or finish them first.`);
      }
      next.archived = archived ? 1 : 0;
    }
    this.db.prepare('UPDATE categories SET name = ?, color = ?, archived = ? WHERE id = ?').run(next.name, next.color, next.archived, row.id);
    this.emit();
    return this.categories({ includeArchived: true }).find((category) => category.id === row.id);
  }

  // ---- tasks ----

  /** Shape a row for the API, adding the derived fields every client needs. */
  present(row, today = this.today(), totals = this.timeTotals(row.id), links = this.linkIndex(today)) {
    const dueNow = row.status === 'open' && !!row.due_date && row.due_date <= today;
    const time = totals.get(row.id);
    const active = ACTIVE_STATUSES.includes(row.status);
    const blockedBy = links.blockers.get(row.id) ?? [];
    const blocked = active && blockedBy.some((blocker) => ACTIVE_STATUSES.includes(blocker.status));
    // A due task is waiting for this one: this one is what has to happen today.
    const neededFor = active ? links.pressed.get(row.id) ?? null : null;
    const pressed = row.status === 'open' && !blocked && !!neededFor;
    return {
      id: row.id,
      ref: `T-${row.id}`,
      // The name its maker gave it, if any; see addTask.
      key: row.key ?? null,
      title: row.title,
      notes: row.notes,
      category_id: row.category_id,
      category: row.category_name ?? null,
      urgency: row.urgency,
      // Anything due today or overdue shows under Now, whatever level it was given.
      // So does a task that something due today is waiting for.
      effective_urgency: dueNow || pressed ? 'now' : row.urgency,
      // Due, or needed for something due: kept at the top of Now, above the tasks that are
      // there only because of their level.
      pinned: dueNow || pressed,
      // Its place in the list; see compareTasks.
      position: row.position,
      status: row.status,
      waiting_on: row.waiting_on,
      owner: row.owner,
      due_date: row.due_date,
      not_before: row.not_before,
      overdue: ACTIVE_STATUSES.includes(row.status) && !!row.due_date && row.due_date < today,
      // "Not before" a future date: still listed, but skipped by next_task and the digest.
      deferred: row.status === 'open' && !dueNow && !pressed && !!row.not_before && row.not_before > today,
      // Tasks this one waits for, finished ones included, and the tasks that wait for it.
      blocked_by: blockedBy,
      blocks: links.dependents.get(row.id) ?? [],
      // Still waiting for at least one unfinished task: never offered as the next task.
      blocked,
      // Blocked and not yet due: kept out of the main list, shown under Blocked. A blocked task
      // that is due today or overdue stays in Now, so a dependency can never hide a deadline.
      held: row.status === 'open' && blocked && !dueNow,
      needed_for: neededFor,
      // Seconds of finished work, yours and agents' kept apart. A running timer is not included.
      time_you: time?.you ?? 0,
      time_agents: time?.agents ?? 0,
      created_at: row.created_at,
      updated_at: row.updated_at,
      completed_at: row.completed_at,
    };
  }

  /**
   * Every dependency in one pass: for each task, what it waits for and what waits for it, plus
   * which unfinished tasks are holding up something that is due today or overdue.
   */
  linkIndex(today = this.today()) {
    const rows = this.db
      .prepare(
        `SELECT l.blocker_id, l.blocked_id,
           b.title AS blocker_title, b.status AS blocker_status, b.completed_at AS blocker_completed, bc.name AS blocker_category,
           d.title AS blocked_title, d.status AS blocked_status, d.due_date AS blocked_due, dc.name AS blocked_category
         FROM task_links l JOIN tasks b ON b.id = l.blocker_id JOIN tasks d ON d.id = l.blocked_id
         LEFT JOIN categories bc ON bc.id = b.category_id LEFT JOIN categories dc ON dc.id = d.category_id
         ORDER BY l.blocker_id, l.blocked_id`,
      )
      .all();
    const blockers = new Map();
    const dependents = new Map();
    const push = (map, key, value) => (map.get(key) ?? map.set(key, []).get(key)).push(value);
    for (const row of rows) {
      push(blockers, row.blocked_id, { id: row.blocker_id, ref: `T-${row.blocker_id}`, title: row.blocker_title, status: row.blocker_status, category: row.blocker_category ?? null, completed_at: row.blocker_completed });
      push(dependents, row.blocker_id, { id: row.blocked_id, ref: `T-${row.blocked_id}`, title: row.blocked_title, status: row.blocked_status, category: row.blocked_category ?? null });
    }
    // Walk up from each due task through its unfinished blockers; the earliest due date wins.
    const pressed = new Map();
    const due = new Map();
    for (const row of rows) {
      if (row.blocked_status === 'open' && row.blocked_due && row.blocked_due <= today) {
        due.set(row.blocked_id, { id: row.blocked_id, ref: `T-${row.blocked_id}`, title: row.blocked_title, due_date: row.blocked_due, category: row.blocked_category ?? null });
      }
    }
    for (const target of [...due.values()].sort((a, b) => a.due_date.localeCompare(b.due_date) || a.id - b.id)) {
      const seen = new Set([target.id]);
      const stack = [target.id];
      while (stack.length) {
        for (const blocker of blockers.get(stack.pop()) ?? []) {
          if (seen.has(blocker.id) || !ACTIVE_STATUSES.includes(blocker.status)) continue;
          seen.add(blocker.id);
          if (!pressed.has(blocker.id)) pressed.set(blocker.id, target);
          stack.push(blocker.id);
        }
      }
    }
    return { blockers, dependents, pressed };
  }

  blockerIds(id) {
    return this.db.prepare('SELECT blocker_id FROM task_links WHERE blocked_id = ? ORDER BY blocker_id').all(id).map((row) => row.blocker_id);
  }

  /**
   * Replace what a task waits for. Refuses a task waiting for itself, a missing task, a loop,
   * and (unless restoring an earlier state) a new link to a task that is already finished.
   */
  setBlockers(id, blockerIds, { allowFinished = false } = {}) {
    const current = new Set(this.blockerIds(id));
    const wanted = new Set(blockerIds);
    const at = this.stamp();
    for (const blockerId of wanted) {
      if (current.has(blockerId)) continue;
      if (blockerId === id) throw new TodoError('A task cannot wait for itself.');
      const blocker = this.rawTask(blockerId);
      if (!blocker) throw new TodoError(`There is no task T-${blockerId}.`, 'not_found');
      if (!allowFinished && !ACTIVE_STATUSES.includes(blocker.status)) {
        throw new TodoError(`T-${blockerId} is already ${blocker.status}, so nothing needs to wait for it.`);
      }
      const path = this.pathBetween(blockerId, id);
      if (path) {
        const via = path.slice(1, -1).map((step) => `T-${step}`);
        throw new TodoError(`T-${blockerId} already waits for T-${id}${via.length ? ` (through ${via.join(', ')})` : ''}, so T-${id} cannot wait for T-${blockerId}. That would be a loop.`);
      }
      this.db.prepare('INSERT INTO task_links (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)').run(blockerId, id, at);
    }
    for (const blockerId of current) {
      if (!wanted.has(blockerId)) this.db.prepare('DELETE FROM task_links WHERE blocker_id = ? AND blocked_id = ?').run(blockerId, id);
    }
  }

  /** The chain of tasks from `from` up to `to` if `from` waits for `to`, directly or not; else null. */
  pathBetween(from, to) {
    const cameFrom = new Map([[from, null]]);
    const queue = [from];
    while (queue.length) {
      const at = queue.shift();
      if (at === to) {
        const path = [];
        for (let step = at; step !== null; step = cameFrom.get(step)) path.unshift(step);
        return path;
      }
      for (const next of this.blockerIds(at)) {
        if (!cameFrom.has(next)) {
          cameFrom.set(next, at);
          queue.push(next);
        }
      }
    }
    return null;
  }

  /** Active tasks that wait for `id` and for nothing else unfinished: finishing `id` frees them. */
  heldOnlyBy(id) {
    return this.db
      .prepare(
        `SELECT l.blocked_id AS id FROM task_links l JOIN tasks d ON d.id = l.blocked_id
         WHERE l.blocker_id = ? AND d.status IN ('inbox','open','waiting')
           AND NOT EXISTS (SELECT 1 FROM task_links o JOIN tasks b ON b.id = o.blocker_id
                           WHERE o.blocked_id = l.blocked_id AND o.blocker_id != l.blocker_id AND b.status IN ('inbox','open','waiting'))
         ORDER BY l.blocked_id`,
      )
      .all(id)
      .map((row) => row.id);
  }

  /** Open tasks that stopped waiting within the last `hours`: their last blocker was finished then. */
  recentlyReady(hours = 24) {
    const since = new Date(this.now().getTime() - hours * 3600 * 1000).toISOString();
    return this.listTasks({ status: 'open' }).filter(
      (task) => !task.blocked && task.blocked_by.some((blocker) => blocker.status === 'done' && blocker.completed_at && blocker.completed_at >= since),
    );
  }

  rawTask(id) {
    return this.db
      .prepare('SELECT t.*, c.name AS category_name FROM tasks t LEFT JOIN categories c ON c.id = t.category_id WHERE t.id = ?')
      .get(id);
  }

  getTask(idLike, { withActivity = false } = {}) {
    const id = parseTaskId(idLike);
    const row = this.rawTask(id);
    if (!row) throw new TodoError(`There is no task T-${id}.`, 'not_found');
    const task = this.present(row);
    if (withActivity) {
      task.activity = this.activity(id);
      task.time = this.timeEntries(id);
    }
    return task;
  }

  activity(taskId) {
    return this.db
      .prepare('SELECT id, task_id, at, actor, kind, changes, text, reverted_by FROM activity WHERE task_id = ? ORDER BY id DESC')
      .all(taskId)
      .map((row) => ({ ...row, changes: row.changes ? JSON.parse(row.changes) : null }));
  }

  /**
   * @param {{status?: string, category?: string|number, urgency?: string, owner?: string,
   *   query?: string, due_before?: string, key?: string, key_prefix?: string, limit?: number}} [filter]
   *   status: one of STATUSES, "active" (default: inbox, open and waiting) or "all".
   *   urgency matches the effective level, so overdue tasks are found under "now".
   */
  listTasks(filter = {}) {
    const today = this.today();
    const where = [];
    const params = [];
    const status = filter.status ?? 'active';
    if (status === 'active') where.push("t.status IN ('inbox','open','waiting')");
    else if (status !== 'all') {
      if (!STATUSES.includes(status)) throw new TodoError(`Status must be one of: active, all, ${STATUSES.join(', ')}.`);
      where.push('t.status = ?');
      params.push(status);
    }
    if (filter.category !== undefined && filter.category !== null && filter.category !== '' && filter.category !== 'all') {
      if (filter.category === 'none') where.push('t.category_id IS NULL');
      else {
        where.push('t.category_id = ?');
        params.push(this.resolveCategory(filter.category).id);
      }
    }
    if (filter.owner) {
      if (!OWNERS.includes(filter.owner)) throw new TodoError(`Owner must be one of: ${OWNERS.join(', ')}.`);
      where.push('t.owner = ?');
      params.push(filter.owner);
    }
    if (filter.query) {
      where.push("(t.title LIKE ? ESCAPE '\\' OR t.notes LIKE ? ESCAPE '\\' OR t.waiting_on LIKE ? ESCAPE '\\')");
      const like = `%${String(filter.query).replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
      params.push(like, like, like);
    }
    if (filter.key !== undefined && filter.key !== null && filter.key !== '') {
      where.push('t.key = ?');
      params.push(String(filter.key).trim());
    }
    if (filter.key_prefix !== undefined && filter.key_prefix !== null && filter.key_prefix !== '') {
      where.push('t.key IS NOT NULL AND substr(t.key, 1, length(?)) = ?');
      params.push(String(filter.key_prefix), String(filter.key_prefix));
    }
    if (filter.due_before) {
      if (!isDate(filter.due_before)) throw new TodoError('due_before must be a date like 2026-12-31.');
      where.push('t.due_date IS NOT NULL AND t.due_date <= ?');
      params.push(filter.due_before);
    }
    if (filter.completed_since) {
      if (!isDate(filter.completed_since)) throw new TodoError('completed_since must be a date like 2026-12-31.');
      // Days are the list's own, in its time zone: narrowed roughly here, exactly below.
      where.push('t.completed_at IS NOT NULL AND t.completed_at >= ?');
      params.push(`${addDays(filter.completed_since, -1)}T00:00:00.000Z`);
    }
    if (filter.urgency && !URGENCIES.includes(filter.urgency)) {
      throw new TodoError(`Urgency must be one of: ${URGENCIES.join(', ')}.`);
    }
    const rows = this.db
      .prepare(
        `SELECT t.*, c.name AS category_name FROM tasks t LEFT JOIN categories c ON c.id = t.category_id
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`,
      )
      .all(...params);
    const totals = this.timeTotals();
    const links = this.linkIndex(today);
    let tasks = rows.map((row) => this.present(row, today, totals, links));
    if (filter.urgency) tasks = tasks.filter((task) => task.effective_urgency === filter.urgency);
    tasks.sort(compareTasks);
    if (filter.completed_since) {
      // What was finished lately, newest first, so that a short list keeps the latest.
      tasks = tasks
        .filter((task) => todayIn(this.timeZone, new Date(task.completed_at)) >= filter.completed_since)
        .sort((a, b) => b.completed_at.localeCompare(a.completed_at) || b.id - a.id);
    }
    return filter.limit ? tasks.slice(0, filter.limit) : tasks;
  }

  /** Validate and normalise the editable fields present in `input`. */
  clean(input) {
    const out = {};
    for (const key of Object.keys(input)) {
      if (input[key] === undefined) continue;
      if (!EDITABLE.includes(key)) throw new TodoError(`"${key}" cannot be set. Fields are: ${EDITABLE.join(', ')}.`);
    }
    if (input.title !== undefined) {
      const title = String(input.title ?? '').replace(/\s+/g, ' ').trim();
      if (!title) throw new TodoError('A task needs a title.');
      if (title.length > 300) throw new TodoError('Keep the title under 300 characters; put detail in the notes.');
      out.title = title;
    }
    if (input.notes !== undefined) out.notes = String(input.notes ?? '').trim().slice(0, 20000);
    if (input.waiting_on !== undefined) out.waiting_on = String(input.waiting_on ?? '').trim().slice(0, 300);
    if (input.category !== undefined) out.category_id = this.resolveCategory(input.category)?.id ?? null;
    if (input.urgency !== undefined) {
      const urgency = input.urgency === null || input.urgency === '' ? null : String(input.urgency).toLowerCase();
      if (urgency !== null && !URGENCIES.includes(urgency)) throw new TodoError(`Urgency must be one of: ${URGENCIES.join(', ')}.`);
      out.urgency = urgency;
    }
    if (input.status !== undefined) {
      const status = String(input.status).toLowerCase();
      if (!STATUSES.includes(status)) throw new TodoError(`Status must be one of: ${STATUSES.join(', ')}.`);
      out.status = status;
    }
    if (input.owner !== undefined) {
      const owner = String(input.owner).toLowerCase();
      if (!OWNERS.includes(owner)) throw new TodoError(`Owner must be one of: ${OWNERS.join(', ')}.`);
      out.owner = owner;
    }
    for (const key of ['due_date', 'not_before']) {
      if (input[key] === undefined) continue;
      const value = input[key] === null || input[key] === '' ? null : String(input[key]);
      if (value !== null && !isDate(value)) throw new TodoError(`${key} must be a date like 2026-12-31.`);
      out[key] = value;
    }
    if (input.blocked_by !== undefined) {
      // A list of refs, or the same as text ("T-9, T-14"). Empty means it waits for nothing.
      const list = Array.isArray(input.blocked_by) ? input.blocked_by : String(input.blocked_by ?? '').split(',');
      const ids = list.map((value) => String(value ?? '').trim()).filter(Boolean).map(parseTaskId);
      if (ids.length > 50) throw new TodoError('A task can wait for at most 50 others.');
      out.blocked_by = [...new Set(ids)].sort((a, b) => a - b);
    }
    return out;
  }

  /**
   * Inbox rule: a task leaves the Inbox once it has both a category and an urgency level, and
   * cannot be Open without them.
   */
  settleStatus(task) {
    const sorted = task.category_id !== null && task.category_id !== undefined && !!task.urgency;
    if (task.status === 'inbox' && sorted) return 'open';
    if (task.status === 'open' && !sorted) return 'inbox';
    return task.status;
  }

  /** A caller's own name for a task: any short text without line breaks. */
  cleanKey(value) {
    const key = String(value ?? '').trim();
    if (!key) throw new TodoError('A key cannot be empty.');
    if (key.length > 200 || /[\u0000-\u001f]/.test(key)) throw new TodoError('Keep a key to one line of at most 200 characters.');
    return key;
  }

  /** The task carrying this key, finished or not, or null. */
  taskByKey(key) {
    const row = this.db.prepare('SELECT id FROM tasks WHERE key = ?').get(this.cleanKey(key));
    return row ? this.getTask(row.id) : null;
  }

  /**
   * `move`: where to put it in the list, as in updateTask; without it, the bottom of its group.
   * `key`: the caller's own stable name for the task, unique across the whole list, finished
   * tasks included. It is set once, here, and is how a script finds its task again.
   */
  addTask(input, actor = 'you', { move = null, key = null } = {}) {
    if (input.title === undefined) throw new TodoError('A task needs a title.');
    const named = key === null || key === undefined || key === '' ? null : this.cleanKey(key);
    if (named && this.db.prepare('SELECT 1 FROM tasks WHERE key = ?').get(named)) throw new TodoError(`There is already a task with the key "${named}".`);
    const fields = this.clean(input);
    const beside = move ? this.cleanMove(move) : null;
    const at = this.stamp();
    const task = {
      title: fields.title,
      notes: fields.notes ?? '',
      category_id: fields.category_id ?? null,
      urgency: fields.urgency ?? null,
      status: fields.status ?? 'inbox',
      waiting_on: fields.waiting_on ?? '',
      owner: fields.owner ?? 'me',
      due_date: fields.due_date ?? null,
      not_before: fields.not_before ?? null,
    };
    if (task.waiting_on && fields.status === undefined) task.status = 'waiting';
    task.status = this.settleStatus(task);
    const id = this.transaction(() => {
      const result = this.db
        .prepare(
          `INSERT INTO tasks (title, notes, category_id, urgency, status, waiting_on, owner, due_date, not_before,
             created_at, updated_at, completed_at, position, key)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          task.title, task.notes, task.category_id, task.urgency, task.status, task.waiting_on, task.owner,
          task.due_date, task.not_before, at, at, task.status === 'done' ? at : null,
          (beside && this.placeBeside(0, beside)) ?? this.bottom(), named,
        );
      const newId = Number(result.lastInsertRowid);
      this.db.prepare("INSERT INTO activity (task_id, at, actor, kind) VALUES (?, ?, ?, 'create')").run(newId, at, actor);
      if (fields.blocked_by?.length) this.setBlockers(newId, fields.blocked_by);
      return newId;
    });
    this.emit();
    const created = this.getTask(id);
    this.emitActivity({ kind: 'create', actor, task: created, changes: null, text: '' });
    return created;
  }

  /**
   * Change fields on a task. Every changed field is logged as [old, new] with the actor, which
   * is what makes a change reviewable and undoable.
   *
   * `move` puts the task at a place in the list: { after, before } name the task it should sit
   * right below, or right above. Where a task sits is not a field and is not logged. Without
   * `move`, a task whose level changes goes to the bottom of its new group.
   */
  updateTask(idLike, input, actor = 'you', { comment = '', revertOf = null, base = null, move = null } = {}) {
    const id = parseTaskId(idLike);
    const cleaned = this.clean(input);
    const beside = move ? this.cleanMove(move) : null;
    let wanted = cleaned.blocked_by;
    const { blocked_by: ignored, ...fields } = cleaned;
    const result = this.transaction(() => {
      const row = this.rawTask(id);
      if (!row) throw new TodoError(`There is no task T-${id}.`, 'not_found');
      // A change made on a device that was offline says what the device saw before (`base`).
      // Where the task has since been changed differently, the more recent change wins.
      const overridden = base ? this.setAside(row, fields, wanted, base) : {};
      if ('blocked_by' in overridden) wanted = undefined;
      const next = { ...row, ...fields };
      if (fields.status === 'waiting' || (fields.waiting_on && fields.status === undefined && row.status !== 'waiting' && ACTIVE_STATUSES.includes(row.status))) {
        next.status = 'waiting';
      }
      if (next.status !== 'waiting' && row.status === 'waiting' && fields.waiting_on === undefined) next.waiting_on = '';
      next.status = this.settleStatus(next);
      const at = this.stamp();
      next.completed_at = next.status === 'done' ? (row.status === 'done' ? row.completed_at : at) : null;

      const names = new Map(this.categories({ includeArchived: true }).map((category) => [category.id, category.name]));
      const changes = {};
      for (const key of ['title', 'notes', 'urgency', 'status', 'waiting_on', 'owner', 'due_date', 'not_before']) {
        if (next[key] !== row[key]) changes[key] = [row[key], next[key]];
      }
      if (next.category_id !== row.category_id) {
        changes.category = [names.get(row.category_id) ?? null, names.get(next.category_id) ?? null];
      }
      if (wanted) {
        const before = this.blockerIds(id);
        if (before.join() !== wanted.join()) {
          // Undoing a change may put back a link to a task that has since been finished.
          this.setBlockers(id, wanted, { allowFinished: !!revertOf });
          changes.blocked_by = [refList(before), refList(wanted)];
        }
      }
      // Its place in the list. A level that was set aside leaves the task where it was.
      const regrouped = next.urgency !== row.urgency && next.urgency !== null;
      let position = row.position;
      if (beside && !('urgency' in overridden)) position = this.placeBeside(id, beside) ?? (regrouped ? this.bottom() : row.position);
      else if (regrouped) position = this.bottom();
      const moved = position !== row.position;
      const text = String(comment ?? '').trim().slice(0, 4000);
      // What was set aside is logged with the values, so it can be seen and applied after all.
      const logSetAside = () => {
        if (!Object.keys(overridden).length) return;
        const when = new Date(at).toLocaleString('en-US', { timeZone: this.timeZone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
        const why = 'status' in overridden && row.status === 'done' ? 'the task had already been completed' : 'a newer change was already here';
        this.db
          .prepare("INSERT INTO activity (task_id, at, actor, kind, changes, text) VALUES (?, ?, ?, 'comment', ?, ?)")
          .run(id, this.now().toISOString(), actor, JSON.stringify(overridden), `Changed offline on ${when} and set aside: ${why}.`);
      };
      if (Object.keys(changes).length === 0) {
        if (text) this.db.prepare("INSERT INTO activity (task_id, at, actor, kind, text) VALUES (?, ?, ?, 'comment', ?)").run(id, at, actor, text);
        if (moved) this.db.prepare('UPDATE tasks SET position = ? WHERE id = ?').run(position, id);
        logSetAside();
        return { changed: false, moved, commented: !!text || Object.keys(overridden).length > 0, overridden };
      }
      // Finishing or abandoning a task frees whatever was waiting only for it.
      const closing = ACTIVE_STATUSES.includes(row.status) && ['done', 'dropped'].includes(next.status);
      const freed = closing ? this.heldOnlyBy(id) : [];
      this.db
        .prepare(
          `UPDATE tasks SET title = ?, notes = ?, category_id = ?, urgency = ?, status = ?, waiting_on = ?, owner = ?,
             due_date = ?, not_before = ?, updated_at = ?, completed_at = ?, position = ? WHERE id = ?`,
        )
        .run(
          next.title, next.notes, next.category_id, next.urgency, next.status, next.waiting_on, next.owner,
          next.due_date, next.not_before, at, next.completed_at, position, id,
        );
      const entry = this.db
        .prepare("INSERT INTO activity (task_id, at, actor, kind, changes, text) VALUES (?, ?, ?, 'update', ?, ?)")
        .run(id, at, actor, JSON.stringify(changes), text);
      const activityId = Number(entry.lastInsertRowid);
      if (revertOf) this.db.prepare('UPDATE activity SET reverted_by = ? WHERE id = ?').run(activityId, revertOf);
      // A dropped task usually means the plan changed. What waited for it goes back to the Inbox
      // for a look, by clearing its urgency; those changes are tied to this one so that undoing
      // the drop undoes them too.
      if (next.status === 'dropped' && freed.length) {
        const cascade = [];
        for (const dependentId of freed) {
          if (this.rawTask(dependentId).status !== 'open') continue;
          const moved = this.updateTask(dependentId, { urgency: null }, actor, {
            comment: `Back in the Inbox to check: T-${id} “${row.title}”, which this was waiting for, was dropped.`,
          });
          if (moved.activityId) cascade.push(moved.activityId);
        }
        if (cascade.length) this.db.prepare('UPDATE activity SET cascade = ? WHERE id = ?').run(JSON.stringify(cascade), activityId);
      }
      logSetAside();
      return { changed: true, moved, changes, activityId, freed, closedAs: closing ? next.status : null, overridden };
    });
    // A task that is finished or abandoned is no longer being worked on: stop its timer.
    if (result.changed && ['done', 'dropped'].includes(result.changes.status?.[1])) this.stopTimers({ taskId: id });
    if (result.changed || result.commented || result.moved) this.emit();
    const task = this.getTask(id);
    const note = String(comment ?? '').trim();
    if (result.changed) this.emitActivity({ kind: 'update', actor, task, changes: result.changes, text: note });
    else if (result.commented) this.emitActivity({ kind: 'comment', actor, task, changes: null, text: note });
    const { freed = [], closedAs = null, ...rest } = result;
    const released = freed.map((dependentId) => this.getTask(dependentId));
    if (released.length) this.emitRelease({ reason: closedAs, actor, blocker: task, released });
    return { task, ...rest, released };
  }

  // ---- the owner's own order ----
  //
  // Every task has a place, a number: lower is higher up the list. Places are spread out so
  // that a task can be put between two others without touching either.

  /** The place below every task on the list: where a new task goes, and one that changes group. */
  bottom() {
    return this.db.prepare("SELECT COALESCE(MAX(position), 0) AS p FROM tasks WHERE status IN ('inbox','open','waiting')").get().p + GAP;
  }

  cleanMove(move) {
    const ref = (value) => (value === null || value === undefined || value === '' ? null : parseTaskId(value));
    return { after: ref(move.after), before: ref(move.before) };
  }

  /**
   * A place right below the task `after`, or failing that right above the task `before`.
   * Null when neither is on the list any more.
   */
  placeBeside(id, { after = null, before = null }) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const others = this.db
        .prepare("SELECT id, position FROM tasks WHERE status IN ('inbox','open','waiting') AND id != ? ORDER BY position, created_at, id")
        .all(id);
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
      // No room left between those two: spread every task out again, keeping the order.
      this.respace();
    }
    return null;
  }

  respace() {
    const rows = this.db.prepare("SELECT id FROM tasks WHERE status IN ('inbox','open','waiting') ORDER BY position, created_at, id").all();
    const place = this.db.prepare('UPDATE tasks SET position = ? WHERE id = ?');
    rows.forEach((row, index) => place.run((index + 1) * GAP, row.id));
  }

  /**
   * Put tasks back in date order: earliest due date first, then oldest. Only the tasks named
   * by the filter change places, and they trade places only with each other, so the rest of
   * the list stays as it was. Returns how many tasks were sorted.
   * @param {{category?: string|number, urgency?: string}} [filter]
   */
  sortByDue({ category, urgency } = {}) {
    const count = this.transaction(() => {
      this.respace();
      const tasks = this.listTasks({ category, urgency: urgency || undefined });
      const places = tasks.map((task) => task.position).sort((x, y) => x - y);
      const place = this.db.prepare('UPDATE tasks SET position = ? WHERE id = ?');
      [...tasks].sort(compareByDue).forEach((task, index) => place.run(places[index], task.id));
      return tasks.length;
    });
    this.emit();
    return count;
  }

  /**
   * For a change made offline: drop the fields where the task has since been changed
   * differently and more recently. Returns what was dropped as { field: [value kept, value asked] }.
   * Two rules sit above the clock: completing a task always goes through, and a task completed
   * in the meantime is not un-completed by a device that did not know.
   */
  setAside(row, fields, wanted, base) {
    const names = new Map(this.categories({ includeArchived: true }).map((category) => [category.id, category.name]));
    const same = (a, b) => String(a ?? '') === String(b ?? '');
    const ids = (list) => refList([...new Set((Array.isArray(list) ? list : []).map((value) => Number(value)).filter(Number.isInteger))].sort((a, b) => a - b));
    const asked = { ...fields };
    if ('category_id' in asked) {
      asked.category = names.get(asked.category_id) ?? null;
      delete asked.category_id;
    }
    if (wanted) asked.blocked_by = refList(wanted);
    const current = { ...row, category: names.get(row.category_id) ?? null, blocked_by: refList(this.blockerIds(row.id)) };
    const at = this.stamp();
    const overridden = {};
    for (const [key, value] of Object.entries(asked)) {
      if (!(key in base)) continue;
      const seen = key === 'blocked_by' ? ids(base.blocked_by) : base[key];
      if (same(current[key], seen) || same(current[key], value)) continue; // untouched since, or already so
      if (key === 'status' && value === 'done') continue;
      const completedSince = key === 'status' && row.status === 'done';
      if (!completedSince && (this.fieldChangedAt(row.id, key) ?? row.updated_at) <= at) continue;
      overridden[key] = [current[key], value];
      if (key === 'category') delete fields.category_id;
      else delete fields[key];
    }
    return overridden;
  }

  /**
   * Add several tasks as a chain: each step waits for the one before it. `shared` fields
   * (category, urgency, owner, notes) apply to every step, except a due date, which belongs to
   * the last step: that is when the whole chain is due. `after` makes the first step wait for
   * an existing task.
   */
  addChain(titles, shared = {}, actor = 'you', { after } = {}) {
    if (!Array.isArray(titles) || titles.length < 2) throw new TodoError('A chain needs at least two steps.');
    if (titles.length > 30) throw new TodoError('Keep a chain to 30 steps or fewer.');
    const { title: ignored, blocked_by: firstWaitsFor, due_date: dueDate, ...rest } = shared;
    // Check every step before saving any, so a bad one cannot leave half a chain behind.
    for (const title of titles) this.clean({ ...rest, title, due_date: dueDate });
    const ids = this.transaction(() => {
      let previous = after === undefined || after === null || after === '' ? firstWaitsFor : [after];
      return titles.map((title, index) => {
        const last = index === titles.length - 1;
        const task = this.addTask({ ...rest, title, blocked_by: previous, due_date: last ? dueDate : undefined }, actor);
        previous = [task.id];
        return task.id;
      });
    });
    return ids.map((id) => this.getTask(id));
  }

  addComment(idLike, text, actor = 'you') {
    const id = parseTaskId(idLike);
    const clean = String(text ?? '').trim().slice(0, 4000);
    if (!clean) throw new TodoError('The comment is empty.');
    if (!this.rawTask(id)) throw new TodoError(`There is no task T-${id}.`, 'not_found');
    this.db
      .prepare("INSERT INTO activity (task_id, at, actor, kind, text) VALUES (?, ?, ?, 'comment', ?)")
      .run(id, this.stamp(), actor, clean);
    this.emit();
    const task = this.getTask(id);
    this.emitActivity({ kind: 'comment', actor, task, changes: null, text: clean });
    return task;
  }

  /**
   * Erase a finished task for good: the task, its history, its logged time and its links to
   * other tasks. Only a task that is done or dropped can go, so nothing on the list disappears
   * by accident, and it is the owner's doing only — agents have no tool for this.
   *
   * Other tasks are never deleted with it. One that waited for this one simply stops listing
   * it; since only an unfinished task can hold another back, nothing comes off hold either.
   * The number (T-12) is retired with the task and never given to a new one. The only way back
   * is the nightly backup, which keeps 30 days.
   */
  deleteTask(idLike, actor = 'you') {
    const id = parseTaskId(idLike);
    const row = this.rawTask(id);
    if (!row) throw new TodoError(`There is no task T-${id}.`, 'not_found');
    if (ACTIVE_STATUSES.includes(row.status)) {
      throw new TodoError(`T-${id} is still on the list. Complete or drop it first; only a finished task can be deleted.`);
    }
    const totals = this.timeTotals(id).get(id) ?? { you: 0, agents: 0 };
    const links = this.linkIndex();
    const gone = {
      id,
      ref: `T-${id}`,
      title: row.title,
      status: row.status,
      category: row.category_name ?? null,
      seconds: (totals.you ?? 0) + (totals.agents ?? 0),
      entries: this.db.prepare('SELECT COUNT(*) AS n FROM time_entries WHERE task_id = ?').get(id).n,
      history: this.db.prepare('SELECT COUNT(*) AS n FROM activity WHERE task_id = ?').get(id).n,
      // Tasks that listed this one, either way round: their link goes, they stay.
      unlinked: [...(links.dependents.get(id) ?? []), ...(links.blockers.get(id) ?? [])]
        .map((other) => ({ id: other.id, ref: other.ref, title: other.title, status: other.status })),
      deleted_at: this.stamp(),
      deleted_by: actor,
    };
    this.transaction(() => {
      this.db.prepare('DELETE FROM time_entries WHERE task_id = ?').run(id);
      // Questions asked on it go with it, answered or not: the task they were about is finished.
      this.db.prepare('DELETE FROM asks WHERE task_id = ?').run(id);
      this.db.prepare('DELETE FROM activity WHERE task_id = ?').run(id);
      this.db.prepare('DELETE FROM task_links WHERE blocker_id = ? OR blocked_id = ?').run(id, id);
      // A device's stand-in name for it, kept so late changes could still find it: no longer needed.
      this.db.prepare('DELETE FROM client_refs WHERE task_id = ?').run(id);
      this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
    });
    this.emit();
    return gone;
  }

  /**
   * Undo one logged change by putting the old values back. Refuses when a later change touched
   * the same field, so an undo never silently discards newer work.
   */
  revertActivity(activityId, actor = 'you') {
    const entry = this.db.prepare('SELECT * FROM activity WHERE id = ?').get(Number(activityId));
    if (!entry) throw new TodoError('That change no longer exists.', 'not_found');
    if (entry.kind !== 'update') throw new TodoError('Only field changes can be undone.');
    if (entry.reverted_by) throw new TodoError('That change was already undone.');
    const changes = JSON.parse(entry.changes);
    const task = this.getTask(entry.task_id);
    const input = {};
    for (const [key, [before, after]] of Object.entries(changes)) {
      const current = key === 'category' ? task.category : key === 'blocked_by' ? refList(task.blocked_by.map((blocker) => blocker.id)) : task[key];
      if (current !== after) {
        throw new TodoError(`"${label(key)}" has changed again since then, so this cannot be undone automatically.`);
      }
      input[key] = before;
    }
    // Status follows category and urgency through the Inbox rule; restore it last and explicitly.
    const result = this.updateTask(entry.task_id, input, actor, { comment: `Undid a change by ${entry.actor}`, revertOf: entry.id });
    // Changes this one caused on other tasks go back too, unless they have been changed again since.
    for (const cascadeId of entry.cascade ? JSON.parse(entry.cascade) : []) {
      try {
        this.revertActivity(cascadeId, actor);
      } catch (error) {
        if (!(error instanceof TodoError)) throw error;
      }
    }
    return result;
  }

  /**
   * The single task to tackle now: the first one on the list that can be started. That is Now
   * before Soon, what is due before the rest, and otherwise the order the owner put them in.
   * Waiting, Inbox and not-yet-startable tasks are never offered, and neither is a task that
   * still waits for another one.
   */
  nextTask({ category, owner } = {}) {
    const candidates = this.listTasks({ status: 'open', category, owner }).filter(
      (task) => !task.deferred && !task.blocked && (task.effective_urgency === 'now' || task.effective_urgency === 'soon'),
    );
    return candidates[0] ?? null;
  }

  // ---- time tracking ----
  //
  // Every stretch of work is one entry with a start and an end. Totals are always added up from
  // the entries, never stored, so correcting an entry corrects every total. "you" has at most
  // one running timer (an entry with no end yet); agents log finished stretches.

  presentEntry(row, now = this.now()) {
    const end = row.ended_at ? Date.parse(row.ended_at) : now.getTime();
    return {
      id: row.id,
      task_id: row.task_id,
      who: row.who,
      started_at: row.started_at,
      ended_at: row.ended_at,
      running: !row.ended_at,
      seconds: Math.max(0, Math.round((end - Date.parse(row.started_at)) / 1000)),
      source: row.source,
      note: row.note,
      // "auto_stopped": the timer was left running and stopped itself; the length needs checking.
      flag: row.flag,
      nudged: !!row.nudged_at,
    };
  }

  /** Map of task id -> { you, agents } in seconds, counting finished entries only. */
  timeTotals(taskId) {
    const rows = this.db
      .prepare(
        `SELECT task_id,
           SUM(CASE WHEN who = 'you' THEN secs ELSE 0 END) AS you,
           SUM(CASE WHEN who != 'you' THEN secs ELSE 0 END) AS agents
         FROM (SELECT task_id, who, CAST(ROUND((julianday(ended_at) - julianday(started_at)) * 86400) AS INTEGER) AS secs
               FROM time_entries WHERE ended_at IS NOT NULL ${taskId ? 'AND task_id = ?' : ''})
         GROUP BY task_id`,
      )
      .all(...(taskId ? [taskId] : []));
    return new Map(rows.map((row) => [row.task_id, { you: row.you, agents: row.agents }]));
  }

  timeEntries(taskId) {
    return this.db
      .prepare('SELECT * FROM time_entries WHERE task_id = ? ORDER BY started_at DESC, id DESC')
      .all(taskId)
      .map((row) => this.presentEntry(row));
  }

  getTimeEntry(id) {
    const row = this.db.prepare('SELECT * FROM time_entries WHERE id = ?').get(Number(id));
    if (!row) throw new TodoError('That time entry no longer exists.', 'not_found');
    return row;
  }

  /** The running timer for one person, with its task's ref and title, or null. */
  runningTimer(who = 'you') {
    const row = this.db
      .prepare('SELECT e.*, t.title AS task_title FROM time_entries e JOIN tasks t ON t.id = e.task_id WHERE e.who = ? AND e.ended_at IS NULL ORDER BY e.id DESC')
      .get(who);
    return row ? { ...this.presentEntry(row), ref: `T-${row.task_id}`, title: row.task_title } : null;
  }

  runningTimers() {
    return this.db
      .prepare('SELECT e.*, t.title AS task_title FROM time_entries e JOIN tasks t ON t.id = e.task_id WHERE e.ended_at IS NULL ORDER BY e.id')
      .all()
      .map((row) => ({ ...this.presentEntry(row), ref: `T-${row.task_id}`, title: row.task_title }));
  }

  /** Entries that stopped themselves and still need their length checked. */
  timeToReview(who = 'you') {
    return this.db
      .prepare("SELECT e.*, t.title AS task_title FROM time_entries e JOIN tasks t ON t.id = e.task_id WHERE e.who = ? AND e.flag = 'auto_stopped' ORDER BY e.id")
      .all(who)
      .map((row) => ({ ...this.presentEntry(row), ref: `T-${row.task_id}`, title: row.task_title }));
  }

  /** Start the timer on a task. Any timer already running for that person stops first. */
  startTimer(idLike, who = 'you') {
    const task = this.getTask(idLike);
    if (!ACTIVE_STATUSES.includes(task.status)) throw new TodoError(`${task.ref} is ${task.status}. Reopen it before timing more work on it.`);
    const running = this.runningTimer(who);
    if (running?.task_id === task.id) return running;
    const at = this.stamp();
    // A start made offline, before the timer that is running now: the newer one keeps running,
    // and the older stretch is recorded as having lasted until the newer one began.
    if (running && running.started_at > at) {
      if (Date.parse(running.started_at) - Date.parse(at) >= 5000) {
        this.db.prepare("INSERT INTO time_entries (task_id, who, started_at, ended_at, source) VALUES (?, ?, ?, ?, 'timer')").run(task.id, who, at, running.started_at);
        this.emit();
      }
      return running;
    }
    this.transaction(() => {
      this.stopTimers({ who, quiet: true });
      this.db.prepare("INSERT INTO time_entries (task_id, who, started_at, source) VALUES (?, ?, ?, 'timer')").run(task.id, who, at);
    });
    this.emit();
    const started = this.runningTimer(who);
    // Moving the timer from one task to another is one event, a start; the stop inside it is silent.
    this.emitTimer({ type: 'start', entry: started });
    return started;
  }

  /**
   * Stop running timers: one person's, one task's, or both. A stretch of under five seconds is
   * treated as a mis-tap and discarded. Returns the entries that were stopped and kept.
   */
  stopTimers({ who, taskId, quiet = false } = {}) {
    const where = ['ended_at IS NULL'];
    const params = [];
    if (who) { where.push('who = ?'); params.push(who); }
    if (taskId) { where.push('task_id = ?'); params.push(taskId); }
    const rows = this.db.prepare(`SELECT * FROM time_entries WHERE ${where.join(' AND ')}`).all(...params);
    const made = new Date(this.stamp());
    const kept = [];
    const events = [];
    for (const row of rows) {
      let now = made;
      if (Date.parse(row.started_at) > made.getTime()) {
        // This timer was started after the (offline) moment being applied. A plain "stop" from
        // back then was about an earlier timer; a task being closed does end this one, as of now.
        if (!taskId) continue;
        now = this.now();
      }
      const title = this.rawTask(row.task_id)?.title ?? '';
      if (now.getTime() - Date.parse(row.started_at) < 5000) {
        this.db.prepare('DELETE FROM time_entries WHERE id = ?').run(row.id);
        events.push({ ...this.presentEntry({ ...row, ended_at: now.toISOString() }), ref: `T-${row.task_id}`, title, discarded: true });
      } else {
        this.db.prepare('UPDATE time_entries SET ended_at = ? WHERE id = ?').run(now.toISOString(), row.id);
        const entry = this.presentEntry({ ...row, ended_at: now.toISOString() });
        kept.push(entry);
        events.push({ ...entry, ref: `T-${row.task_id}`, title });
      }
    }
    if (events.length && !quiet) {
      this.emit();
      for (const entry of events) this.emitTimer({ type: 'stop', entry });
    }
    return kept;
  }

  /** Record a finished stretch by hand: so many minutes, ending now or on a given day. */
  addTimeEntry(idLike, { minutes, note = '', date, who = 'you', source = 'manual', started_at: startedAt, ended_at: endedAt } = {}) {
    const task = this.getTask(idLike);
    // A stretch timed on a device while it was offline arrives whole, with its real start and end.
    if (startedAt !== undefined || endedAt !== undefined) {
      const [from, to] = [new Date(startedAt ?? NaN), new Date(endedAt ?? NaN)];
      const seconds = (to - from) / 1000;
      if (Number.isNaN(seconds) || seconds <= 0 || seconds > 24 * 3600 || to.getTime() > this.now().getTime() + 60000) {
        throw new TodoError('A timed stretch needs a start and a later end, no more than a day apart and not in the future.');
      }
      const added = this.db
        .prepare('INSERT INTO time_entries (task_id, who, started_at, ended_at, source, note) VALUES (?, ?, ?, ?, ?, ?)')
        .run(task.id, who, from.toISOString(), to.toISOString(), source === 'manual' ? 'timer' : source, String(note ?? '').trim().slice(0, 300));
      this.emit();
      return this.presentEntry(this.getTimeEntry(added.lastInsertRowid));
    }
    const length = Number(minutes);
    if (!Number.isFinite(length) || length < 1 || length > 24 * 60) throw new TodoError('Give the time in minutes, between 1 and 1440.');
    let end = new Date(this.stamp());
    if (date !== undefined && date !== null && date !== '') {
      if (!isDate(date)) throw new TodoError('The date must look like 2026-12-31.');
      if (date > this.today()) throw new TodoError('Time cannot be logged for a day that has not happened yet.');
      // An entry for an earlier day is placed at midday of that day; only its length matters.
      if (date !== this.today()) end = new Date(`${date}T20:00:00Z`);
    }
    const start = new Date(end.getTime() - Math.round(length) * 60000);
    const result = this.db
      .prepare('INSERT INTO time_entries (task_id, who, started_at, ended_at, source, note) VALUES (?, ?, ?, ?, ?, ?)')
      .run(task.id, who, start.toISOString(), end.toISOString(), source, String(note ?? '').trim().slice(0, 300));
    this.emit();
    return this.presentEntry(this.getTimeEntry(result.lastInsertRowid));
  }

  /** Correct an entry: change its length (the start stays put) or its note. Clears any flag. */
  updateTimeEntry(id, { minutes, note } = {}) {
    const row = this.getTimeEntry(id);
    if (!row.ended_at) throw new TodoError('Stop the timer before changing its length.');
    let ended = row.ended_at;
    if (minutes !== undefined) {
      const length = Number(minutes);
      if (!Number.isFinite(length) || length < 1 || length > 24 * 60) throw new TodoError('Give the time in minutes, between 1 and 1440.');
      ended = new Date(Date.parse(row.started_at) + Math.round(length) * 60000).toISOString();
    }
    const text = note === undefined ? row.note : String(note ?? '').trim().slice(0, 300);
    this.db.prepare("UPDATE time_entries SET ended_at = ?, note = ?, flag = '' WHERE id = ?").run(ended, text, row.id);
    this.emit();
    return this.presentEntry(this.getTimeEntry(row.id));
  }

  deleteTimeEntry(id) {
    const row = this.getTimeEntry(id);
    this.db.prepare('DELETE FROM time_entries WHERE id = ?').run(row.id);
    this.emit();
    return row.task_id;
  }

  /** Used by the forgotten-timer check. */
  markTimerNudged(id) {
    this.db.prepare('UPDATE time_entries SET nudged_at = ? WHERE id = ?').run(this.now().toISOString(), Number(id));
  }

  autoStopTimer(id, endedAt) {
    this.db.prepare("UPDATE time_entries SET ended_at = ?, flag = 'auto_stopped' WHERE id = ? AND ended_at IS NULL").run(endedAt, Number(id));
    this.emit();
  }

  /**
   * Time worked per day and per category over the last `days` days (today included), in the
   * owner's time zone, yours and agents' apart. A stretch counts toward the day it started.
   */
  timeSummary(days = 7) {
    const span = Math.max(1, Math.min(60, Number(days) || 7));
    const today = this.today();
    const first = addDays(today, -(span - 1));
    const rows = this.db
      .prepare(
        `SELECT e.*, t.title AS task_title, c.name AS category FROM time_entries e
         JOIN tasks t ON t.id = e.task_id LEFT JOIN categories c ON c.id = t.category_id
         WHERE e.ended_at IS NOT NULL AND e.started_at >= ?`,
      )
      .all(new Date(Date.parse(`${first}T00:00:00Z`) - 36 * 3600 * 1000).toISOString());
    const byDay = new Map(Array.from({ length: span }, (_, i) => [addDays(first, i), { date: addDays(first, i), you: 0, agents: 0 }]));
    const byCategory = new Map();
    const byTask = new Map();
    for (const row of rows) {
      const day = todayIn(this.timeZone, new Date(row.started_at));
      const bucket = byDay.get(day);
      if (!bucket) continue;
      const secs = Math.max(0, Math.round((Date.parse(row.ended_at) - Date.parse(row.started_at)) / 1000));
      const side = row.who === 'you' ? 'you' : 'agents';
      bucket[side] += secs;
      const name = row.category ?? 'No category';
      const category = byCategory.get(name) ?? { category: name, you: 0, agents: 0 };
      category[side] += secs;
      byCategory.set(name, category);
      const task = byTask.get(row.task_id) ?? { id: row.task_id, ref: `T-${row.task_id}`, title: row.task_title, you: 0, agents: 0 };
      task[side] += secs;
      byTask.set(row.task_id, task);
    }
    const sum = (list, side) => list.reduce((total, item) => total + item[side], 0);
    const dayList = [...byDay.values()];
    return {
      from: first,
      to: today,
      you: sum(dayList, 'you'),
      agents: sum(dayList, 'agents'),
      days: dayList,
      categories: [...byCategory.values()].sort((a, b) => b.you + b.agents - (a.you + a.agents)),
      tasks: [...byTask.values()].sort((a, b) => b.you + b.agents - (a.you + a.agents)).slice(0, 8),
    };
  }

  // ---- questions for the owner ("asks") ----
  //
  // An agent puts a question on a task and stops; the owner answers it in the app; the answer
  // is then handed to agents through a feed. Three rules hold everything together:
  //
  //   - Only the owner answers. answerAsk is reached from the owner's side of the server and
  //     from nowhere else; no agent tool calls it.
  //   - For a short grace time after answering, the owner can take the answer back. Until that
  //     time is up, agents see the question as still open, so nothing is acted on too early.
  //   - An answer stays in the feed until an agent acknowledges it. All of this is plain rows
  //     in the database, worked out again on every read, so a restart loses nothing.

  rawAsk(id) {
    return this.db.prepare('SELECT * FROM asks WHERE id = ?').get(id);
  }

  /** Shape a question for the API. `answer` is null until the owner has answered. */
  presentAsk(row, now = this.now()) {
    const options = JSON.parse(row.options);
    const answered = row.status === 'answered';
    const released = answered && row.release_at <= now.toISOString();
    return {
      id: row.id,
      ref: `A-${row.id}`,
      task_id: row.task_id,
      task_ref: `T-${row.task_id}`,
      kind: row.kind,
      question: row.question,
      detail: row.detail,
      options,
      recommended: row.recommended,
      allow_text: !!row.allow_text,
      can_stand: !!row.can_stand,
      protected: !!row.protected,
      context: row.context === null ? null : JSON.parse(row.context),
      asked_by: row.asked_by,
      asked_at: row.asked_at,
      status: row.status,
      // Still waiting as far as agents can tell: open, or answered within the grace time.
      pending: row.status === 'open' || (answered && !released),
      answer: answered
        ? {
            option: row.answer_option,
            option_label: options.find((option) => option.id === row.answer_option)?.label ?? null,
            text: row.answer_text,
            standing: !!row.standing,
            verified: !!row.verified,
            answered_at: row.answered_at,
            released,
            // How much longer the owner can take it back, in milliseconds.
            retract_ms: released ? 0 : Math.max(0, Date.parse(row.release_at) - now.getTime()),
            delivered_at: row.delivered_at,
            delivered_to: row.delivered_to,
          }
        : null,
      withdrawn: row.status === 'withdrawn' ? { at: row.withdrawn_at, by: row.withdrawn_by, reason: row.withdraw_reason } : null,
    };
  }

  getAsk(idLike) {
    const id = parseAskId(idLike);
    const row = this.rawAsk(id);
    if (!row) throw new TodoError(`There is no question A-${id}.`, 'not_found');
    return this.presentAsk(row);
  }

  /** A line in the task's history. Not announced like a comment: questions have their own notice. */
  note(taskId, actor, text, at = this.stamp()) {
    this.db.prepare("INSERT INTO activity (task_id, at, actor, kind, text) VALUES (?, ?, ?, 'comment', ?)").run(taskId, at, actor, String(text).slice(0, 4000));
  }

  /** The question a task is still waiting on, as a raw row: open, or answered within the grace time. */
  pendingAskRow(taskId) {
    return this.db
      .prepare("SELECT * FROM asks WHERE task_id = ? AND (status = 'open' OR (status = 'answered' AND release_at > ?)) ORDER BY id DESC")
      .get(taskId, this.now().toISOString());
  }

  /** Validate and normalise a new question. */
  cleanAsk(input) {
    const line = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
    const kind = String(input.kind ?? '').toLowerCase();
    if (!['approve', 'choice'].includes(kind)) throw new TodoError('Kind must be "approve" (the first option is the main button) or "choice".');
    const question = line(input.question);
    if (!question) throw new TodoError('A question needs its one line of text.');
    if (question.length > 300) throw new TodoError('Keep the question to one line of at most 300 characters; put the rest in the detail.');
    const detail = String(input.detail ?? '').trim();
    if (detail.length > 2000) throw new TodoError(`Keep the detail to 2,000 characters; this one has ${detail.length}.`);
    if (!Array.isArray(input.options) || input.options.length < 1 || input.options.length > 6) throw new TodoError('Give between 1 and 6 options, each { id, label }.');
    const options = input.options.map((option) => {
      const id = String(option?.id ?? '').trim();
      const label = line(option?.label);
      const description = line(option?.description);
      if (!/^[\w.-]{1,40}$/.test(id)) throw new TodoError('Each option needs an id of 1 to 40 letters, digits, dots, dashes or underscores.');
      if (!label || label.length > 80) throw new TodoError('Each option needs a label of at most 80 characters.');
      if (description.length > 300) throw new TodoError('Keep an option description to 300 characters.');
      return description ? { id, label, description } : { id, label };
    });
    if (new Set(options.map((option) => option.id)).size !== options.length) throw new TodoError('Each option needs its own id.');
    let recommended = null;
    if (input.recommended !== undefined && input.recommended !== null && input.recommended !== '') {
      recommended = String(input.recommended).trim();
      if (!options.some((option) => option.id === recommended)) throw new TodoError(`"${recommended}" is not the id of one of the options, so it cannot be the recommended one.`);
    }
    let context = null;
    if (input.context !== undefined && input.context !== null) {
      context = JSON.stringify(input.context);
      if (context === undefined) throw new TodoError('The context must be plain JSON.');
      if (Buffer.byteLength(context) > 2048) throw new TodoError('Keep the context to 2 KB of JSON.');
    }
    return {
      kind, question, detail, options, recommended, context,
      allow_text: input.allow_text === undefined || input.allow_text === null ? true : !!input.allow_text,
      can_stand: !!input.can_stand,
      protected: !!input.protected,
    };
  }

  /**
   * Put a question to the owner on a task. One at a time per task: refused while the task has
   * a question that is still open.
   * @param {{kind: 'approve'|'choice', question: string, detail?: string,
   *   options: {id: string, label: string, description?: string}[], recommended?: string,
   *   allow_text?: boolean, can_stand?: boolean, protected?: boolean, context?: any}} input
   */
  askOwner(taskIdLike, input = {}, actor = 'agent') {
    const task = this.getTask(taskIdLike);
    if (!ACTIVE_STATUSES.includes(task.status)) throw new TodoError(`${task.ref} is ${task.status}. Reopen it before asking about it.`);
    const fields = this.cleanAsk(input);
    const at = this.stamp();
    const id = this.transaction(() => {
      const open = this.pendingAskRow(task.id);
      if (open) throw new TodoError(`${task.ref} already has an open question (A-${open.id}: “${open.question}”). Wait for its answer, or withdraw it first.`, 'conflict');
      const result = this.db
        .prepare(
          `INSERT INTO asks (task_id, kind, question, detail, options, recommended, allow_text, can_stand, protected, context, asked_by, asked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          task.id, fields.kind, fields.question, fields.detail, JSON.stringify(fields.options), fields.recommended,
          fields.allow_text ? 1 : 0, fields.can_stand ? 1 : 0, fields.protected ? 1 : 0, fields.context, actor, at,
        );
      const newId = Number(result.lastInsertRowid);
      this.note(task.id, actor, `Asked you (A-${newId}): ${fields.question}`, at);
      return newId;
    });
    this.emit();
    const ask = this.getAsk(id);
    this.emitAsk({ type: 'asked', actor, ask, task });
    return ask;
  }

  /** The asker takes its question back. The reason is written on the task for the owner. Safe to repeat. */
  withdrawAsk(idLike, reason, actor = 'agent') {
    const id = parseAskId(idLike);
    const why = String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!why) throw new TodoError('Say why the question is withdrawn; the reason is shown to the owner.');
    const already = this.transaction(() => {
      const row = this.rawAsk(id);
      if (!row) throw new TodoError(`There is no question A-${id}.`, 'not_found');
      if (row.status === 'withdrawn') return true;
      // An answer the owner has given is never thrown away by an agent.
      if (row.status === 'answered') throw new TodoError(`A-${id} has already been answered, so it cannot be withdrawn. Read the answer in the answers feed.`, 'conflict');
      const at = this.stamp();
      this.db.prepare("UPDATE asks SET status = 'withdrawn', withdrawn_at = ?, withdrawn_by = ?, withdraw_reason = ? WHERE id = ?").run(at, actor, why, id);
      this.note(row.task_id, actor, `Withdrew the question A-${id} (“${row.question}”): ${why}`, at);
      return false;
    });
    const ask = this.getAsk(id);
    if (!already) {
      this.emit();
      this.emitAsk({ type: 'withdrawn', actor, ask, task: this.getTask(ask.task_id) });
    }
    return { ask, already };
  }

  /**
   * The owner's answer: one of the options, their own words, or both. Logged under the owner.
   * `verified` says the owner's proof was checked for this answer; a protected question is
   * refused without it. Whoever calls this decides `verified`; it is never read from a request.
   */
  answerAsk(idLike, { option = null, text = '', standing = false } = {}, { verified = false } = {}) {
    const id = parseAskId(idLike);
    this.transaction(() => {
      const row = this.rawAsk(id);
      if (!row) throw new TodoError(`There is no question A-${id}.`, 'not_found');
      if (row.status === 'withdrawn') throw new TodoError(`That question was withdrawn by ${row.withdrawn_by}: ${row.withdraw_reason}`, 'conflict');
      if (row.status === 'answered') throw new TodoError('That question has already been answered.', 'conflict');
      const task = this.rawTask(row.task_id);
      if (!ACTIVE_STATUSES.includes(task.status)) throw new TodoError(`T-${task.id} is ${task.status}, so this question no longer needs an answer. Reopen the task to answer it.`, 'conflict');
      if (row.protected && !verified) throw new TodoError('This question is locked. Answering it needs your PIN.', 'locked');
      const options = JSON.parse(row.options);
      const picked = option === null || option === undefined || option === '' ? null : options.find((item) => item.id === String(option));
      if (!picked && option !== null && option !== undefined && option !== '') throw new TodoError('That is not one of the choices for this question.');
      const words = String(text ?? '').trim();
      if (words.length > 4000) throw new TodoError('Keep your instructions under 4,000 characters.');
      if (words && !row.allow_text) throw new TodoError('This question takes one of its choices only, not your own words.');
      if (!picked && !words) throw new TodoError('Pick one of the choices, or write what you want done.');
      if (standing && !row.can_stand) throw new TodoError('This question does not offer “use this answer from now on”.');
      const at = this.stamp();
      // The grace time runs from when the answer reached the server, so an answer made offline
      // can still be taken back for a moment once it arrives.
      const release = new Date(this.now().getTime() + this.askGraceMs).toISOString();
      this.db
        .prepare("UPDATE asks SET status = 'answered', answer_option = ?, answer_text = ?, standing = ?, verified = ?, answered_at = ?, release_at = ? WHERE id = ?")
        .run(picked?.id ?? null, words, standing ? 1 : 0, verified ? 1 : 0, at, release, id);
      const said = [picked?.label, words ? `“${words}”` : ''].filter(Boolean).join(' · ');
      // The history says that the PIN was checked for this answer. It never says what the PIN is.
      this.note(row.task_id, 'you', `Answered A-${id} “${row.question}”: ${said}${standing ? ' (use this answer from now on)' : ''}${row.protected ? ' (PIN checked)' : ''}`, at);
    });
    this.emit();
    const ask = this.getAsk(id);
    this.emitAsk({ type: 'answered', actor: 'you', ask, task: this.getTask(ask.task_id) });
    return ask;
  }

  /** The owner takes an answer back. Possible only during the grace time, before any agent has seen it. */
  retractAnswer(idLike) {
    const id = parseAskId(idLike);
    const already = this.transaction(() => {
      const row = this.rawAsk(id);
      if (!row) throw new TodoError(`There is no question A-${id}.`, 'not_found');
      if (row.status === 'open') return true;
      if (row.status === 'withdrawn') throw new TodoError('That question has been withdrawn.', 'conflict');
      if (row.release_at <= this.now().toISOString()) throw new TodoError('It is too late to take that answer back: it has been passed on to the agent that asked.', 'conflict');
      this.db
        .prepare("UPDATE asks SET status = 'open', answer_option = NULL, answer_text = '', standing = 0, verified = 0, answered_at = NULL, release_at = NULL WHERE id = ?")
        .run(id);
      this.note(row.task_id, 'you', `Took back the answer to A-${id}`);
      return false;
    });
    const ask = this.getAsk(id);
    if (!already) {
      this.emit();
      this.emitAsk({ type: 'retracted', actor: 'you', ask, task: this.getTask(ask.task_id) });
    }
    return { ask, already };
  }

  /**
   * The answers feed: answers past their grace time that no agent has acknowledged yet, oldest
   * first, each with its task. An answer that was taken back is never here. Reading changes
   * nothing, so it is safe to read again after a crash. `includeDelivered` adds the acknowledged
   * ones too (the most recent 200 answers in all).
   */
  listAnswers({ category, includeDelivered = false } = {}) {
    const where = ["a.status = 'answered'", 'a.release_at <= ?'];
    const params = [this.now().toISOString()];
    if (!includeDelivered) where.push('a.delivered_at IS NULL');
    if (category !== undefined && category !== null && category !== '' && category !== 'all') {
      where.push('t.category_id = ?');
      params.push(this.resolveCategory(category).id);
    }
    const rows = this.db
      .prepare(`SELECT a.* FROM asks a JOIN tasks t ON t.id = a.task_id WHERE ${where.join(' AND ')} ORDER BY a.answered_at DESC, a.id DESC LIMIT 200`)
      .all(...params)
      .reverse();
    const now = this.now();
    return rows.map((row) => ({ ...this.presentAsk(row, now), task: this.getTask(row.task_id) }));
  }

  /** An agent confirms it has an answer, so the feed stops listing it. Safe to repeat. */
  ackAnswer(idLike, actor = 'agent') {
    const id = parseAskId(idLike);
    const already = this.transaction(() => {
      const row = this.rawAsk(id);
      if (!row) throw new TodoError(`There is no question A-${id}.`, 'not_found');
      if (row.status !== 'answered' || row.release_at > this.now().toISOString()) throw new TodoError(`A-${id} has no answer to acknowledge yet.`, 'conflict');
      if (row.delivered_at) return true;
      this.db.prepare('UPDATE asks SET delivered_at = ?, delivered_to = ? WHERE id = ?').run(this.now().toISOString(), actor, id);
      // So the owner can see that what they said arrived.
      this.note(row.task_id, actor, `Picked up your answer to A-${id}`, this.now().toISOString());
      return false;
    });
    if (!already) this.emit();
    return { ask: this.getAsk(id), already };
  }

  /**
   * What the owner's app shows: questions still open on tasks that are on the list, and those
   * answered a moment ago, which can still be taken back. The asker's private context is left out.
   */
  ownerAsks() {
    const now = this.now();
    return this.db
      .prepare(
        `SELECT a.* FROM asks a JOIN tasks t ON t.id = a.task_id
         WHERE t.status IN ('inbox','open','waiting') AND (a.status = 'open' OR (a.status = 'answered' AND a.release_at > ?))
         ORDER BY a.id`,
      )
      .all(now.toISOString())
      .map((row) => this.forOwner(this.presentAsk(row, now)));
  }

  /** A question as the owner's app gets it: without the asker's private context. */
  forOwner(ask) {
    const { context, pending, withdrawn, ...rest } = ask;
    return rest;
  }

  /** How many questions are waiting for the owner, by kind. */
  askCounts() {
    const rows = this.db
      .prepare("SELECT a.kind, COUNT(*) AS n FROM asks a JOIN tasks t ON t.id = a.task_id WHERE a.status = 'open' AND t.status IN ('inbox','open','waiting') GROUP BY a.kind")
      .all();
    const counts = { choice: 0, approve: 0 };
    for (const row of rows) counts[row.kind] = row.n;
    return { ...counts, total: counts.choice + counts.approve };
  }

  /**
   * For each task, as agents may see it: `open`, the question it is waiting on, and `last`,
   * the most recent answer that is past its grace time. An answer the owner could still take
   * back shows as a question that is still open.
   * @returns {Map<number, {open: object|null, last: object|null}>}
   */
  askIndex(taskIds = null) {
    const now = this.now();
    const wanted = taskIds ? new Set(taskIds) : null;
    const rows = wanted && wanted.size <= 20
      ? [...wanted].flatMap((id) => this.db.prepare("SELECT * FROM asks WHERE task_id = ? AND status != 'withdrawn' ORDER BY id").all(id))
      : this.db.prepare("SELECT * FROM asks WHERE status != 'withdrawn' ORDER BY id").all();
    const index = new Map();
    for (const row of rows) {
      if (wanted && !wanted.has(row.task_id)) continue;
      const ask = this.presentAsk(row, now);
      const entry = index.get(row.task_id) ?? { open: null, last: null };
      if (ask.pending) entry.open = { ...ask, status: 'open', answer: null };
      else if (!entry.last || ask.answer.answered_at >= entry.last.answer.answered_at) entry.last = ask;
      index.set(row.task_id, entry);
    }
    return index;
  }

  /** Who set each finished task done: the actor's name from the log ("you" is the owner). */
  completedBy(taskIds) {
    const out = new Map();
    for (const id of taskIds) {
      const rows = this.db.prepare("SELECT actor, kind, changes FROM activity WHERE task_id = ? AND kind IN ('create','update') ORDER BY id").all(id);
      for (const row of rows) {
        if (row.kind === 'create') { if (!out.has(id)) out.set(id, row.actor); continue; }
        if (row.changes && JSON.parse(row.changes).status?.[1] === 'done') out.set(id, row.actor);
      }
    }
    return out;
  }

  // ---- devices that receive push notifications ----

  pushSubscriptions() {
    return this.db
      .prepare('SELECT endpoint, p256dh, auth, label, prefs, created_at, last_ok_at FROM push_subscriptions ORDER BY id')
      .all()
      .map((row) => ({ ...row, prefs: JSON.parse(row.prefs) }));
  }

  getPushSubscription(endpoint) {
    return this.pushSubscriptions().find((sub) => sub.endpoint === endpoint) ?? null;
  }

  savePushSubscription({ endpoint, p256dh, auth, label = '', prefs = {} }) {
    const clean = { morning: prefs.morning !== false, agents: prefs.agents !== false, timer: prefs.timer !== false, ready: prefs.ready !== false, asks: prefs.asks !== false };
    this.db
      .prepare(
        `INSERT INTO push_subscriptions (endpoint, p256dh, auth, label, prefs, created_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label, prefs = excluded.prefs`,
      )
      .run(endpoint, p256dh, auth, String(label).slice(0, 120), JSON.stringify(clean), this.now().toISOString());
    return this.getPushSubscription(endpoint);
  }

  removePushSubscription(endpoint) {
    return this.db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint).changes > 0;
  }

  markPushDelivered(endpoint) {
    this.db.prepare('UPDATE push_subscriptions SET last_ok_at = ? WHERE endpoint = ?').run(this.now().toISOString(), endpoint);
  }

  counts({ category } = {}) {
    const tasks = this.listTasks({ category });
    const counts = { inbox: 0, waiting: 0, blocked: 0, now: 0, soon: 0, later: 0, someday: 0, overdue: 0 };
    for (const task of tasks) {
      if (task.status === 'inbox') counts.inbox += 1;
      else if (task.status === 'waiting') counts.waiting += 1;
      else if (task.held) counts.blocked += 1;
      else counts[task.effective_urgency] += 1;
      if (task.overdue) counts.overdue += 1;
    }
    return counts;
  }
}

function label(key) {
  return { due_date: 'due date', not_before: 'start date', waiting_on: 'waiting on', blocked_by: 'waits for' }[key] ?? key;
}

/** "T-9, T-14" for a list of ids; empty text for none. */
const refList = (ids) => ids.map((id) => `T-${id}`).join(', ');

/** A task's own due date, or the earlier date of a due task that is waiting for it. */
function deadline(task) {
  const own = task.due_date ?? '9999-12-31';
  const inherited = task.needed_for && !task.blocked ? task.needed_for.due_date : own;
  return inherited < own ? inherited : own;
}

const rank = (task) => (task.effective_urgency ? URGENCY_RANK[task.effective_urgency] : 9);

/**
 * The list's order: urgency group; within Now, what is due comes first; then the owner's own
 * order, which is where each task was put or dragged to.
 */
export function compareTasks(a, b) {
  return (
    rank(a) - rank(b) ||
    Number(b.pinned) - Number(a.pinned) ||
    a.position - b.position ||
    a.created_at.localeCompare(b.created_at) ||
    a.id - b.id
  );
}

/** Date order: urgency group, then earliest due date, then oldest first. */
export function compareByDue(a, b) {
  return (
    rank(a) - rank(b) ||
    deadline(a).localeCompare(deadline(b)) ||
    a.created_at.localeCompare(b.created_at) ||
    a.id - b.id
  );
}
