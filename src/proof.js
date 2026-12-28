// The lock on protected questions: the one check that an answer really comes from the owner.
//
// A question an agent marks `protected` (a payment, a filing, a signature) must not be answerable
// by a stray tap, nor by whoever else can open the app. Answering one needs the owner's PIN: six
// digits they choose, typed again for every such answer. This file is the only place that judges
// it, and the only one that reads what is stored about it:
//
//   describe()               what the app may show: is a PIN set, is answering paused, tries left
//   check({ pin })           is this the PIN? Counts a wrong try; five in a row pause everything
//   setPin({ pin, current }) set the first PIN, or change it (which needs the current one)
//
// What is kept is a salted scrypt hash, in the list's own database (the owner_lock table), with
// the count of wrong tries and the end of any pause beside it. So the count is one count for
// every device, and it survives a restart. The PIN and its hash never leave this file: not in
// the list a page loads, not in a reply, not in a log line, not in a task's history.
//
// There is deliberately no way here to clear a forgotten PIN. That is reset-pin.js, a command
// run on the machine itself.
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export const MAX_TRIES = 5;
export const PAUSE_MINUTES = 15;

// A noticeable fraction of a second per try on an ordinary machine. A six-digit PIN has only a
// million possibilities, so this slows someone holding a copy of the file; it cannot stop them.
const COST = { N: 2 ** 15, r: 8, p: 1 };
const KEY_BYTES = 32;

const NOT_SET = 'This question is locked. Set a PIN to answer it.';
const PIN_SHAPE = 'A PIN is exactly 6 digits.';

function derive(pin, salt, { N, r, p }) {
  return scryptSync(pin, salt, KEY_BYTES, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 });
}

/** The salted hash to store for a PIN. `cost` is only ever lowered for sample data and tests. */
export function hashPin(pin, cost = COST) {
  const params = { N: cost.N, r: cost.r, p: cost.p };
  const salt = randomBytes(16);
  return { salt: salt.toString('hex'), hash: derive(pin, salt, params).toString('hex'), params };
}

function matches(pin, row) {
  let params;
  try {
    params = JSON.parse(row.params);
  } catch {
    return false;
  }
  // Refuse stored settings no version of this file would have written.
  if (![params.N, params.r, params.p].every(Number.isInteger) || params.N < 2 || params.N > 2 ** 20 || params.r > 32 || params.p > 8) return false;
  const stored = Buffer.from(row.hash, 'hex');
  const given = derive(pin, Buffer.from(row.salt, 'hex'), params);
  return stored.length === given.length && timingSafeEqual(stored, given);
}

const isPin = (value) => typeof value === 'string' && /^\d{6}$/.test(value);

/** 111111, 123456, 654321 and the like: the first things anyone would try. */
function tooEasy(pin) {
  const digits = [...pin].map(Number);
  const steps = new Set(digits.slice(1).map((digit, index) => (digit - digits[index] + 10) % 10));
  return steps.size === 1 && [0, 1, 9].includes([...steps][0]);
}

const minutes = (seconds) => {
  const n = Math.max(1, Math.ceil(seconds / 60));
  return n === 1 ? '1 minute' : `${n} minutes`;
};
const tries = (n) => (n === 1 ? '1 try' : `${n} tries`);

/**
 * @param {{store: import('./store.js').Store, cost?: {N: number, r: number, p: number}, onEvent?: (type: 'set'|'changed'|'paused') => void}} options
 */
export function createOwnerProof({ store, cost = COST, onEvent = () => {} }) {
  /** Seconds of pause still to run, by the server's clock. */
  const pauseLeft = (row) => {
    if (!row?.paused_until) return 0;
    return Math.max(0, Math.ceil((Date.parse(row.paused_until) - store.now().getTime()) / 1000));
  };
  const pausedMessage = (seconds) => `Locked questions are paused after ${MAX_TRIES} wrong PIN tries. Try again in ${minutes(seconds)}.`;
  const tell = (type) => {
    try {
      onEvent(type);
    } catch {
      /* a notice that could not be sent must not undo the change */
    }
  };

  /**
   * Try a PIN against the stored one. A wrong one is counted; the fifth in a row starts the pause.
   * `what` names the PIN in the refusal: the same counting serves answering and changing.
   */
  function attempt(pin, what = 'That PIN') {
    const row = store.lockRow();
    if (!row) return { ok: false, code: 'not_set', message: NOT_SET };
    const paused = pauseLeft(row);
    // While paused nothing is compared at all, so a pause cannot be used to keep guessing.
    if (paused) return { ok: false, code: 'paused', message: pausedMessage(paused) };
    if (!isPin(pin)) return { ok: false, code: 'missing', message: 'Type your 6-digit PIN to answer a locked question.' };
    if (matches(pin, row)) {
      if (row.fails || row.paused_until) store.noteLockTries(0, null);
      return { ok: true };
    }
    // A pause that has run out leaves a fresh five tries.
    const fails = row.fails + 1;
    if (fails >= MAX_TRIES) {
      store.noteLockTries(0, new Date(store.now().getTime() + PAUSE_MINUTES * 60_000).toISOString());
      tell('paused');
      return { ok: false, code: 'paused', message: `${what} is not right. That was ${MAX_TRIES} wrong tries in a row, so locked questions are paused for ${PAUSE_MINUTES} minutes.` };
    }
    store.noteLockTries(fails, null);
    return { ok: false, code: 'wrong', message: `${what} is not right. ${tries(MAX_TRIES - fails)} left before locked questions pause for ${PAUSE_MINUTES} minutes.` };
  }

  return {
    /**
     * What a page may know about the lock. Never the PIN, its hash or its salt.
     * @returns {{ready: boolean, method: 'pin', locked_for: number, tries_left: number, set_at: string|null, message: string}}
     */
    describe() {
      const row = store.lockRow();
      if (!row) return { ready: false, method: 'pin', locked_for: 0, tries_left: MAX_TRIES, set_at: null, message: NOT_SET };
      const paused = pauseLeft(row);
      return {
        ready: true,
        method: 'pin',
        locked_for: paused, // seconds until locked questions can be answered again; 0 when not paused
        tries_left: paused ? 0 : MAX_TRIES - row.fails,
        set_at: row.set_at,
        message: paused ? pausedMessage(paused) : '',
      };
    },

    /**
     * Is this the owner's PIN? Called once for each answer to a locked question.
     * @param {{pin?: unknown}} proof what the owner's device sent along with that one answer
     * @returns {{ok: boolean, code?: string, message?: string}}
     */
    check(proof) {
      return attempt(proof?.pin);
    },

    /**
     * Set the first PIN, or change it. Changing needs the current PIN, and a wrong one counts
     * as a wrong try like any other. There is no clearing it from here.
     * @param {{pin?: unknown, current?: unknown}} input
     * @returns {{ok: boolean, changed?: boolean, code?: string, message?: string}}
     */
    setPin({ pin, current } = {}) {
      if (!isPin(pin)) return { ok: false, code: 'invalid', message: PIN_SHAPE };
      if (tooEasy(pin)) return { ok: false, code: 'invalid', message: 'That PIN is one of the first anyone would guess. Pick six digits that are not all the same and do not simply count up or down.' };
      const had = !!store.lockRow();
      if (had) {
        if (current === undefined || current === null || current === '') return { ok: false, code: 'invalid', message: 'Type your current PIN to change it.' };
        if (!isPin(current)) return { ok: false, code: 'invalid', message: `Your current PIN is 6 digits. ${PIN_SHAPE}` };
        const checked = attempt(current, 'The current PIN');
        if (!checked.ok) return checked;
      }
      store.saveLock(hashPin(pin, cost));
      tell(had ? 'changed' : 'set');
      return { ok: true, changed: had };
    },
  };
}
