// The PIN on locked questions: setting and changing it, what a right and a wrong one do, the
// pause after five wrong tries, the reset command, and the two things that must never happen:
// the PIN or its hash showing up anywhere, and an agent getting a hand on it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Store } from '../src/store.js';
import { createOwnerProof, hashPin, MAX_TRIES, PAUSE_MINUTES } from '../src/proof.js';
import { resetPin } from '../src/reset-pin.js';
import { SAMPLE_PIN } from '../src/seed.js';
import { createApp } from '../src/server.js';

const START = Date.parse('2026-12-08T18:00:00Z');
const KEYS = { publicKey: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U', privateKey: 'UUxI4O8-FbRouAevSmBQ6o18hgE4nSG3qwvJTfKc-ls' };
// Quick hashes for the tests. What is stored says how it was made, so checking works the same.
const QUICK = { N: 2 ** 10, r: 8, p: 1 };
const PIN = '407193';
const OTHER = '582604';
const RESET = fileURLToPath(new URL('../src/reset-pin.js', import.meta.url));
const APPROVE = { kind: 'approve', question: 'Pay the supplier $1,240?', detail: 'Invoice 5512, due Friday.', options: [{ id: 'approve', label: 'Approve' }, { id: 'not-yet', label: 'Not yet' }] };

/** A store and its lock, with a clock the test moves by hand. */
function fresh(path = ':memory:', clock = { at: START }) {
  const events = [];
  const store = new Store(path, { now: () => new Date(clock.at) });
  const proof = createOwnerProof({ store, cost: QUICK, onEvent: (type) => events.push(type) });
  return { store, proof, clock, events, pass: (minutes) => { clock.at += minutes * 60_000; } };
}

async function serve(options = {}) {
  const clock = { at: START };
  const log = [];
  const sent = [];
  const app = createApp({
    memory: true,
    now: () => new Date(clock.at),
    askGraceSeconds: 10,
    pinCost: QUICK,
    agentLog: (entry) => log.push(entry),
    pushKeys: KEYS,
    pushSend: async (subscription, payload) => { sent.push(JSON.parse(payload)); },
    ...options,
  });
  await new Promise((done) => app.server.listen(0, '127.0.0.1', done));
  await new Promise((done) => app.agentServer.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const door = `http://127.0.0.1:${app.agentServer.address().port}`;
  const raw = async (origin, method, path, body, headers = {}) => {
    const res = await fetch(origin + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = {};
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json, text };
  };
  const clients = [];
  const agent = async (name, { origin = base } = {}) => {
    const client = new Client({ name: 'test-client', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp?agent=${encodeURIComponent(name)}&structured=1`)));
    clients.push(client);
    const tool = async (toolName, args = {}) => {
      const result = await client.callTool({ name: toolName, arguments: args });
      return { text: (result.content ?? []).map((part) => part.text).join('\n'), isError: !!result.isError, data: result.structuredContent, all: JSON.stringify(result) };
    };
    return { client, tool };
  };
  /** A task with a locked question on it. */
  const lockedAsk = (title = 'Pay the supplier', input = {}) => {
    const task = app.real.addTask({ title, category: 'Work', urgency: 'now' });
    return app.real.askOwner(task.id, { ...APPROVE, protected: true, ...input }, 'bot');
  };
  return {
    app, base, door, agent, log, sent, clock, lockedAsk,
    call: (method, path, body, headers) => raw(base, method, path, body, headers),
    callDoor: (method, path, body) => raw(door, method, path, body),
    pass: (minutes) => { clock.at += minutes * 60_000; },
    async close() {
      for (const client of clients) await client.close().catch(() => {});
      app.close();
    },
  };
}

// ---- the lock itself ----

test('setting a PIN: six digits, not one anyone would guess first, and what is stored is a salted hash', () => {
  const { store, proof, events } = fresh();
  assert.deepEqual(proof.describe(), { ready: false, method: 'pin', locked_for: 0, tries_left: 5, set_at: null, message: 'This question is locked. Set a PIN to answer it.' });
  assert.deepEqual(proof.check({ pin: PIN }), { ok: false, code: 'not_set', message: 'This question is locked. Set a PIN to answer it.' });

  for (const bad of ['12345', '1234567', 'abcdef', '12 456', '', null, undefined, 407193, ['407193']]) {
    const refused = proof.setPin({ pin: bad });
    assert.deepEqual([refused.ok, refused.code], [false, 'invalid'], `refuses ${JSON.stringify(bad)}`);
  }
  for (const easy of ['000000', '777777', '123456', '654321', '012345', '890123']) {
    assert.match(proof.setPin({ pin: easy }).message, /first anyone would guess/, easy);
  }
  assert.equal(store.lockRow(), null, 'nothing was stored by any of those');

  assert.deepEqual(proof.setPin({ pin: PIN }), { ok: true, changed: false });
  assert.deepEqual(events, ['set']);
  const row = store.lockRow();
  assert.match(row.salt, /^[0-9a-f]{32}$/);
  assert.match(row.hash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(row).includes(PIN), 'the PIN itself is not kept');
  assert.deepEqual(proof.describe(), { ready: true, method: 'pin', locked_for: 0, tries_left: 5, set_at: '2026-12-08T18:00:00.000Z', message: '' });
  assert.deepEqual(Object.keys(proof.describe()).sort(), ['locked_for', 'message', 'method', 'ready', 'set_at', 'tries_left'], 'and nothing about it is described but this');

  // The same PIN set twice is stored differently each time: the salt is fresh.
  const again = hashPin(PIN, QUICK);
  assert.notEqual(again.hash, row.hash);
  // As shipped, a try costs real work.
  const shipped = hashPin(PIN);
  assert.deepEqual(shipped.params, { N: 32768, r: 8, p: 1 });
});

test('a right PIN passes; a wrong one is counted and says how many tries are left; a right one starts the count again', () => {
  const { proof } = fresh();
  proof.setPin({ pin: PIN });
  assert.deepEqual(proof.check({ pin: PIN }), { ok: true });

  const wrong = proof.check({ pin: OTHER });
  assert.deepEqual([wrong.ok, wrong.code], [false, 'wrong']);
  assert.equal(wrong.message, 'That PIN is not right. 4 tries left before locked questions pause for 15 minutes.');
  assert.equal(proof.describe().tries_left, 4);
  proof.check({ pin: OTHER });
  proof.check({ pin: '000001' });
  const fourth = proof.check({ pin: OTHER });
  assert.equal(fourth.message, 'That PIN is not right. 1 try left before locked questions pause for 15 minutes.');

  // Something that is not a PIN at all is turned away without using up a try.
  for (const nothing of [undefined, '', '4071', 407193, { pin: PIN }]) assert.equal(proof.check({ pin: nothing }).code, 'missing');
  assert.equal(proof.check().code, 'missing');
  assert.equal(proof.describe().tries_left, 1);

  assert.deepEqual(proof.check({ pin: PIN }), { ok: true });
  assert.equal(proof.describe().tries_left, 5, 'the count is back to nothing');
});

test('five wrong tries in a row pause everything for 15 minutes, even the right PIN; then there are five fresh tries', () => {
  const { proof, pass, events } = fresh();
  proof.setPin({ pin: PIN });
  assert.deepEqual([MAX_TRIES, PAUSE_MINUTES], [5, 15]);
  for (let n = 0; n < 4; n += 1) proof.check({ pin: OTHER });
  const fifth = proof.check({ pin: OTHER });
  assert.deepEqual([fifth.ok, fifth.code], [false, 'paused']);
  assert.equal(fifth.message, 'That PIN is not right. That was 5 wrong tries in a row, so locked questions are paused for 15 minutes.');
  assert.deepEqual(events, ['set', 'paused']);
  assert.deepEqual(proof.describe(), { ready: true, method: 'pin', locked_for: 900, tries_left: 0, set_at: '2026-12-08T18:00:00.000Z', message: 'Locked questions are paused after 5 wrong PIN tries. Try again in 15 minutes.' });

  const right = proof.check({ pin: PIN });
  assert.deepEqual([right.ok, right.code], [false, 'paused'], 'the right PIN does not get through a pause');
  assert.match(right.message, /Try again in 15 minutes/);
  pass(14);
  assert.equal(proof.describe().locked_for, 60);
  assert.match(proof.check({ pin: PIN }).message, /Try again in 1 minute\./);
  // Changing the PIN is paused with everything else.
  assert.equal(proof.setPin({ pin: OTHER, current: PIN }).code, 'paused');

  pass(1);
  assert.deepEqual([proof.describe().locked_for, proof.describe().tries_left], [0, 5]);
  assert.equal(proof.check({ pin: OTHER }).message, 'That PIN is not right. 4 tries left before locked questions pause for 15 minutes.');
  assert.deepEqual(proof.check({ pin: PIN }), { ok: true });
  assert.deepEqual(events, ['set', 'paused'], 'one notice for the pause, not one per refusal');
});

test('changing the PIN needs the current one, and a wrong current PIN is a wrong try like any other', () => {
  const { proof, events } = fresh();
  proof.setPin({ pin: PIN });
  assert.match(proof.setPin({ pin: OTHER }).message, /Type your current PIN to change it/);
  assert.equal(proof.setPin({ pin: OTHER, current: '12' }).code, 'invalid');
  assert.equal(proof.describe().tries_left, 5, 'leaving it out is not a guess');

  const wrong = proof.setPin({ pin: OTHER, current: '111222' });
  assert.deepEqual([wrong.ok, wrong.code], [false, 'wrong']);
  assert.equal(wrong.message, 'The current PIN is not right. 4 tries left before locked questions pause for 15 minutes.');
  assert.deepEqual(proof.check({ pin: OTHER }).code, 'wrong', 'the old PIN is still the PIN');
  assert.equal(proof.describe().tries_left, 3, 'answering and changing share one count');
  // A new PIN that is not acceptable is refused before the current one is even looked at.
  assert.equal(proof.setPin({ pin: '111111', current: '999000' }).code, 'invalid');
  assert.equal(proof.describe().tries_left, 3);

  assert.deepEqual(proof.setPin({ pin: OTHER, current: PIN }), { ok: true, changed: true });
  assert.deepEqual(events, ['set', 'changed']);
  assert.equal(proof.describe().tries_left, 5);
  assert.equal(proof.check({ pin: PIN }).code, 'wrong', 'the old PIN no longer works');
  assert.deepEqual(proof.check({ pin: OTHER }), { ok: true });

  // Guessing at the current PIN runs into the same pause.
  for (let n = 0; n < 5; n += 1) proof.setPin({ pin: PIN, current: '300300' });
  assert.equal(proof.describe().locked_for, 900);
  assert.equal(proof.check({ pin: OTHER }).code, 'paused');
});

test('the count of wrong tries and the pause are kept with the list: a restart does not clear them', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'todo-lock-')), 'todo.db');
  const clock = { at: START };
  const first = fresh(path, clock);
  first.proof.setPin({ pin: PIN });
  first.proof.check({ pin: OTHER });
  first.proof.check({ pin: OTHER });
  first.store.close();

  // The server is started again: the two wrong tries are still counted.
  const second = fresh(path, clock);
  assert.equal(second.proof.describe().tries_left, 3);
  for (let n = 0; n < 3; n += 1) second.proof.check({ pin: OTHER });
  assert.equal(second.proof.describe().locked_for, 900);
  second.store.close();

  // And again, five minutes into the pause: still paused, for the ten minutes that are left.
  clock.at += 5 * 60_000;
  const third = fresh(path, clock);
  assert.deepEqual([third.proof.describe().ready, third.proof.describe().locked_for], [true, 600]);
  assert.equal(third.proof.check({ pin: PIN }).code, 'paused');
  clock.at += 10 * 60_000;
  assert.deepEqual(third.proof.check({ pin: PIN }), { ok: true }, 'and the PIN survived as well');
  third.store.close();
});

// ---- the reset command ----

test('a forgotten PIN is cleared by a command on the machine, and by nothing else', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'todo-reset-'));
  const env = { ...process.env, TODO_DATA_DIR: dataDir };

  // No list there: it says so, and does not make one.
  const none = spawnSync(process.execPath, [RESET], { env, encoding: 'utf8' });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /There is no list at .*todo\.db/);
  assert.equal(existsSync(join(dataDir, 'todo.db')), false);
  assert.deepEqual(resetPin({ dataDir: join(dataDir, 'nowhere') }), { found: false, cleared: false, path: join(dataDir, 'nowhere', 'todo.db') });

  const live = fresh(join(dataDir, 'todo.db'));
  const task = live.store.addTask({ title: 'Pay the supplier', category: 'Work', urgency: 'now' });
  assert.match(execFileSync(process.execPath, [RESET], { env, encoding: 'utf8' }), /No PIN was set, so nothing was changed/);

  live.proof.setPin({ pin: PIN });
  for (let n = 0; n < 5; n += 1) live.proof.check({ pin: OTHER });
  assert.equal(live.proof.describe().locked_for, 900);

  // Run while the app has the list open, as it would be.
  const out = execFileSync(process.execPath, [RESET], { env, encoding: 'utf8' });
  assert.match(out, /The PIN for locked questions is cleared\. Open the app, then the ⋯ menu and “PIN for locked questions”, to set a new one\./);
  assert.ok(!out.includes(PIN));
  assert.equal(live.store.lockRow(), null);
  assert.deepEqual(live.proof.describe(), { ready: false, method: 'pin', locked_for: 0, tries_left: 5, set_at: null, message: 'This question is locked. Set a PIN to answer it.' }, 'the running app sees it at once, pause and all');
  assert.equal(live.proof.check({ pin: PIN }).code, 'not_set', 'the old PIN is gone');
  assert.equal(live.store.getTask(task.id).title, 'Pay the supplier', 'the list itself is untouched');

  // A new one is set the ordinary way, with no current PIN to give.
  assert.deepEqual(live.proof.setPin({ pin: OTHER }), { ok: true, changed: false });
  assert.deepEqual(live.proof.check({ pin: OTHER }), { ok: true });
  live.store.close();
});

// ---- over HTTP, as the app uses it ----

test('in the app: set the PIN, then a locked question takes it with each answer and records that it was checked', async () => {
  const s = await serve();
  try {
    const one = s.lockedAsk('Pay the supplier');
    const two = s.lockedAsk('File the return');
    const plain = s.app.real.askOwner(s.app.real.addTask({ title: 'Order gloves', category: 'Work', urgency: 'soon' }).id, APPROVE, 'bot');

    // Before a PIN is set: locked, and it says what to do about it.
    assert.deepEqual((await s.call('GET', '/api/state')).body.lock, { ready: false, method: 'pin', locked_for: 0, tries_left: 5, set_at: null, message: 'This question is locked. Set a PIN to answer it.' });
    const unset = await s.call('POST', `/api/asks/${one.id}/answer`, { option: 'approve', pin: PIN, verified: true, proof: 'anything' });
    assert.deepEqual([unset.status, unset.body.error], [403, 'This question is locked. Set a PIN to answer it.']);

    assert.equal((await s.call('POST', '/api/lock/pin', { pin: '12345' })).status, 400);
    const set = await s.call('POST', '/api/lock/pin', { pin: PIN });
    assert.deepEqual([set.status, set.body.changed, set.body.lock.ready, set.body.lock.set_at], [200, false, true, '2026-12-08T18:00:00.000Z']);
    assert.equal((await s.call('GET', '/api/state')).body.lock.ready, true);

    // No PIN with the answer, or a wrong one: refused, the question stays open.
    const without = await s.call('POST', `/api/asks/${one.id}/answer`, { option: 'approve' });
    assert.deepEqual([without.status, without.body.error, without.body.lock.tries_left], [403, 'Type your 6-digit PIN to answer a locked question.', 5]);
    const wrong = await s.call('POST', `/api/asks/${one.id}/answer`, { option: 'approve', pin: OTHER, verified: true });
    assert.deepEqual([wrong.status, wrong.body.error, wrong.body.lock.tries_left], [403, 'That PIN is not right. 4 tries left before locked questions pause for 15 minutes.', 4]);
    assert.equal(s.app.real.getAsk(one.id).status, 'open');

    const right = await s.call('POST', `/api/asks/${one.id}/answer`, { option: 'approve', pin: PIN });
    assert.deepEqual([right.status, right.body.ask.status, right.body.ask.answer.verified, right.body.lock.tries_left], [200, 'answered', true, 5]);
    assert.equal(s.app.real.activity(one.task_id)[0].text, 'Answered A-1 “Pay the supplier $1,240?”: Approve (PIN checked)');

    // There is no session: the next locked question needs the PIN again.
    assert.equal((await s.call('POST', `/api/asks/${two.id}/answer`, { option: 'approve' })).status, 403);
    assert.equal((await s.call('POST', `/api/asks/${two.id}/answer`, { option: 'approve', pin: PIN })).body.ask.answer.verified, true);

    // A question that is not locked is never marked verified, PIN or no PIN, and a wrong PIN
    // sent with it is not a try.
    const open = await s.call('POST', `/api/asks/${plain.id}/answer`, { option: 'approve', pin: OTHER, verified: true });
    assert.deepEqual([open.status, open.body.ask.answer.verified], [200, false]);
    assert.equal((await s.call('GET', '/api/state')).body.lock.tries_left, 5);

    // One already answered is refused as such, with nothing compared and nothing counted.
    const twice = await s.call('POST', `/api/asks/${one.id}/answer`, { option: 'not-yet', pin: OTHER });
    assert.deepEqual([twice.status, twice.body.error], [409, 'That question has already been answered.']);
    assert.equal((await s.call('GET', '/api/state')).body.lock.tries_left, 5);

    // The agent is told the answer was verified, and that is all it is told about the lock.
    s.pass(1);
    const agent = await s.agent('bot');
    const answers = (await agent.tool('list_answers')).data.answers;
    assert.deepEqual(answers.map((a) => [a.ask, a.option, a.verified, a.protected]), [['A-1', 'approve', true, true], ['A-2', 'approve', true, true], ['A-3', 'approve', false, false]]);

    // Changing it: the current PIN, then the new one is the PIN.
    assert.equal((await s.call('POST', '/api/lock/pin', { pin: OTHER })).status, 400);
    const badChange = await s.call('POST', '/api/lock/pin', { pin: OTHER, current: '300300' });
    assert.deepEqual([badChange.status, badChange.body.lock.tries_left], [403, 4]);
    const changed = await s.call('POST', '/api/lock/pin', { pin: OTHER, current: PIN });
    assert.deepEqual([changed.status, changed.body.changed, changed.body.lock.tries_left], [200, true, 5]);
    const three = s.lockedAsk('Sign the lease');
    assert.equal((await s.call('POST', `/api/asks/${three.id}/answer`, { option: 'approve', pin: PIN })).status, 403);
    assert.equal((await s.call('POST', `/api/asks/${three.id}/answer`, { option: 'approve', pin: OTHER })).status, 200);
  } finally {
    await s.close();
  }
});

test('five wrong tries pause locked answering on every device, the pause says how long is left, and the owner is told', async () => {
  const s = await serve();
  try {
    s.app.real.savePushSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/phone', p256dh: 'p', auth: 'a', prefs: { asks: false, agents: false, ready: false, morning: false } });
    const ask = s.lockedAsk();
    await s.call('POST', '/api/lock/pin', { pin: PIN });
    // Tries from the phone and from the laptop are one count.
    for (const device of ['Phone', 'Laptop', 'Phone', 'Laptop']) {
      assert.equal((await s.call('POST', `/api/asks/${ask.id}/answer`, { option: 'approve', pin: OTHER }, { 'user-agent': device })).status, 403);
    }
    const fifth = await s.call('POST', `/api/asks/${ask.id}/answer`, { option: 'approve', pin: OTHER });
    assert.deepEqual([fifth.status, fifth.body.lock.locked_for, fifth.body.lock.tries_left], [403, 900, 0]);
    assert.match(fifth.body.error, /5 wrong tries in a row, so locked questions are paused for 15 minutes/);

    s.pass(3);
    const paused = await s.call('POST', `/api/asks/${ask.id}/answer`, { option: 'approve', pin: PIN });
    assert.deepEqual([paused.status, paused.body.error], [403, 'Locked questions are paused after 5 wrong PIN tries. Try again in 12 minutes.']);
    const state = (await s.call('GET', '/api/state')).body;
    assert.deepEqual([state.lock.ready, state.lock.locked_for, state.lock.message], [true, 720, 'Locked questions are paused after 5 wrong PIN tries. Try again in 12 minutes.']);
    assert.equal((await s.call('POST', '/api/lock/pin', { pin: OTHER, current: PIN })).status, 403, 'the PIN cannot be changed during a pause either');
    assert.equal(s.app.real.getAsk(ask.id).status, 'open');
    // Questions that are not locked are answered as always.
    const plain = s.app.real.askOwner(s.app.real.addTask({ title: 'Order gloves', category: 'Work', urgency: 'soon' }).id, APPROVE, 'bot');
    assert.equal((await s.call('POST', `/api/asks/${plain.id}/answer`, { option: 'approve' })).status, 200);

    s.pass(12);
    const after = await s.call('POST', `/api/asks/${ask.id}/answer`, { option: 'approve', pin: PIN });
    assert.deepEqual([after.status, after.body.ask.answer.verified], [200, true]);

    // Setting the PIN and the pause each reached the phone, though it has every other notice off.
    await new Promise((done) => setTimeout(done, 30));
    assert.deepEqual(s.sent.filter((n) => n.tag === 'lock').map((n) => n.title), ['A PIN was set for locked questions', 'Five wrong PIN tries']);
    assert.ok(!JSON.stringify(s.sent).includes(PIN));
  } finally {
    await s.close();
  }
});

test('a PIN is never taken from a device\'s queue, and a wrong try counts even though its request is refused', async () => {
  const s = await serve();
  try {
    const ask = s.lockedAsk();
    await s.call('POST', '/api/lock/pin', { pin: PIN });
    const op = (id, path, body) => ({ id: `op-${id}-0000`, at: new Date(s.clock.at).toISOString(), method: 'POST', path, body });

    // Sent later with the changes made offline: refused whatever it carries, with no try used.
    const synced = await s.call('POST', '/api/sync', { ops: [op('a', `/asks/${ask.id}/answer`, { option: 'approve', pin: PIN }), op('b', `/asks/${ask.id}/answer`, { option: 'approve', pin: OTHER })] });
    assert.deepEqual(synced.body.results.map((r) => [r.status, r.error]), [[400, 'A locked question needs a connection to answer.'], [400, 'A locked question needs a connection to answer.']]);
    assert.equal(s.app.real.getAsk(ask.id).status, 'open');
    assert.equal(synced.body.state.lock.tries_left, 5);

    // Nor can the PIN itself be set or changed that way.
    const viaSync = await s.call('POST', '/api/sync', { ops: [op('c', '/lock/pin', { pin: OTHER, current: PIN })] });
    assert.deepEqual(viaSync.body.results.map((r) => r.status), [404]);
    const viaId = await s.call('POST', `/api/asks/${ask.id}/answer`, { option: 'approve', pin: OTHER }, { 'x-op-id': 'op-wrong-0001' });
    assert.deepEqual([viaId.status, viaId.body.lock.tries_left], [403, 4], 'a wrong try sent with a change id is still counted');
    // The same request again is a second try, not a remembered refusal.
    const again = await s.call('POST', `/api/asks/${ask.id}/answer`, { option: 'approve', pin: OTHER }, { 'x-op-id': 'op-wrong-0001' });
    assert.deepEqual([again.status, again.body.lock.tries_left], [403, 3]);
    // Nothing about any of it was written down with the changes the server remembers.
    const kept = JSON.stringify(s.app.real.db.prepare('SELECT * FROM client_ops').all());
    assert.ok(!kept.includes(PIN) && !kept.includes(OTHER));

    const right = await s.call('POST', `/api/asks/${ask.id}/answer`, { option: 'approve', pin: PIN }, { 'x-op-id': 'op-right-0002' });
    assert.deepEqual([right.status, right.body.ask.answer.verified], [200, true]);
  } finally {
    await s.close();
  }
});

test('the PIN and its hash appear nowhere: not in the list a page loads, a reply, an agent\'s tools, the history or a log', async () => {
  const s = await serve();
  try {
    const ask = s.lockedAsk();
    const agent = await s.agent('bot');
    const seen = [];
    const keep = (label, value) => seen.push([label, typeof value === 'string' ? value : JSON.stringify(value)]);

    keep('set', (await s.call('POST', '/api/lock/pin', { pin: PIN })).text);
    keep('wrong answer', (await s.call('POST', `/api/asks/${ask.id}/answer`, { option: 'approve', pin: OTHER })).text);
    keep('wrong change', (await s.call('POST', '/api/lock/pin', { pin: '918273', current: OTHER })).text);
    keep('right answer', (await s.call('POST', `/api/asks/${ask.id}/answer`, { option: 'approve', text: 'Go ahead', pin: PIN })).text);
    s.pass(1);
    for (const path of ['/api/state', '/api/asks', `/api/tasks/${ask.task_id}`, '/api/tasks', '/api/tasks?status=all', '/api/widget', '/api/categories', '/api/time/summary']) keep(path, (await s.call('GET', path)).text);
    keep('settings', (await s.call('PUT', '/api/settings', {})).text);
    keep('sync', (await s.call('POST', '/api/sync', { ops: [] })).text);
    for (const [tool, args] of [['list_answers', {}], ['get_task', { task: 'T-1' }], ['search_tasks', { status: 'all' }], ['next_task', {}], ['ack_answer', { ask: 'A-1' }]]) keep(`tool ${tool}`, (await agent.tool(tool, args)).all);
    keep('activity', s.app.real.db.prepare('SELECT * FROM activity').all());
    keep('asks', s.app.real.db.prepare('SELECT * FROM asks').all());
    keep('settings table', s.app.real.db.prepare('SELECT * FROM settings').all());
    keep('agent log', s.log);
    keep('notifications', s.sent);

    const row = s.app.real.lockRow();
    assert.ok(row.hash.length === 64 && row.salt.length === 32);
    for (const [label, text] of seen) {
      for (const [what, secret] of [['the PIN', PIN], ['a wrong PIN', OTHER], ['the hash', row.hash], ['the salt', row.salt]]) {
        assert.ok(!text.includes(secret), `${label} shows ${what}`);
      }
      assert.ok(!/"(hash|salt|params|fails|paused_until)"/.test(text), `${label} names a stored field`);
    }
    assert.ok(seen.length >= 20);
    // What a page is told about the lock is exactly this.
    assert.deepEqual(Object.keys((await s.call('GET', '/api/state')).body.lock).sort(), ['locked_for', 'message', 'method', 'ready', 'set_at', 'tries_left']);
  } finally {
    await s.close();
  }
});

const TOOLS = ['ack_answer', 'add_comment', 'add_task', 'ask_owner', 'get_task', 'list_answers', 'next_task', 'search_tasks', 'track_time', 'update_task', 'withdraw_ask'];

test('no agent tool can set, change, try or clear the PIN, on either endpoint; the agent-only door has no way in at all', async () => {
  const s = await serve();
  try {
    const ask = s.lockedAsk();
    await s.call('POST', '/api/lock/pin', { pin: PIN });
    for (const origin of [s.base, s.door]) {
      const agent = await s.agent('bot', { origin });
      const { tools } = await agent.client.listTools();
      assert.deepEqual(tools.map((tool) => tool.name).sort(), TOOLS);
      const described = JSON.stringify(tools);
      assert.ok(!/\bpin\b/i.test(described), 'no tool takes a PIN or speaks of one');
      for (const name of ['set_pin', 'change_pin', 'check_pin', 'reset_pin', 'clear_pin', 'answer_ask', 'unlock']) {
        const tried = await agent.tool(name, { pin: PIN, current: PIN, ask: ask.ref, option: 'approve' }).catch((error) => ({ isError: true, text: error.message }));
        assert.ok(tried.isError, `${name} does not exist`);
      }
      // Tools that touch the question do nothing with a PIN handed to them.
      await agent.tool('update_task', { task: 'T-1', comment: 'note', pin: PIN, verified: true }).catch(() => {});
      await agent.tool('ack_answer', { ask: ask.ref, pin: PIN }).catch(() => {});
      assert.equal(s.app.real.getAsk(ask.id).status, 'open');
    }
    assert.equal(s.app.real.getAsk(ask.id).answer, null);
    assert.equal((await s.call('GET', '/api/state')).body.lock.tries_left, 5);

    // The agent-only door serves the tools and nothing else.
    for (const [method, path, body] of [['POST', '/api/lock/pin', { pin: OTHER, current: PIN }], ['POST', `/api/asks/${ask.id}/answer`, { option: 'approve', pin: PIN }], ['GET', '/api/state'], ['POST', '/demo/api/lock/pin', { pin: OTHER }]]) {
      assert.equal((await s.callDoor(method, path, body)).status, 404, `${method} ${path}`);
    }
    // And the app's own address has no route that clears a PIN, reads it, or tries one.
    for (const [method, path, body] of [['DELETE', '/api/lock/pin'], ['DELETE', '/api/lock'], ['GET', '/api/lock'], ['GET', '/api/lock/pin'], ['PUT', '/api/lock/pin', { pin: OTHER }], ['POST', '/api/lock/reset', {}], ['POST', '/api/lock/check', { pin: PIN }], ['POST', '/api/lock', { pin: OTHER }], ['POST', '/api/reset', {}]]) {
      assert.equal((await s.call(method, path, body)).status, 404, `${method} ${path}`);
    }
    assert.deepEqual(createOwnerProof({ store: s.app.real, cost: QUICK }).check({ pin: PIN }), { ok: true }, 'after all that the PIN is what it was');
  } finally {
    await s.close();
  }
});

// ---- the sample list ----

test('the sample list has its own PIN, printed on its page, which opens nothing on the real list', async () => {
  const s = await serve();
  try {
    const demo = (await s.call('GET', '/demo/api/state')).body;
    assert.deepEqual([demo.lock.ready, demo.lock.sample_pin, SAMPLE_PIN], [true, '246810', '246810']);
    const real = (await s.call('GET', '/api/state')).body;
    assert.deepEqual([real.lock.ready, 'sample_pin' in real.lock], [false, false], 'the real list starts with no PIN and never names one');

    const locked = demo.asks.find((ask) => ask.protected);
    assert.equal((await s.call('POST', `/demo/api/asks/${locked.id}/answer`, { option: 'send', pin: '135790' })).status, 403);
    const sent = await s.call('POST', `/demo/api/asks/${locked.id}/answer`, { option: 'send', pin: SAMPLE_PIN });
    assert.deepEqual([sent.status, sent.body.ask.answer.verified], [200, true]);

    // The sample PIN is not a PIN on the real list, before or after one is set there.
    const mine = s.lockedAsk();
    assert.equal((await s.call('POST', `/api/asks/${mine.id}/answer`, { option: 'approve', pin: SAMPLE_PIN })).status, 403);
    await s.call('POST', '/api/lock/pin', { pin: PIN });
    assert.equal((await s.call('POST', `/api/asks/${mine.id}/answer`, { option: 'approve', pin: SAMPLE_PIN })).status, 403);
    assert.equal((await s.call('GET', '/demo/api/state')).body.lock.tries_left, 5, 'and the two lists count their wrong tries apart');

    // Someone trying the sample page changes its PIN: the page stops naming the old one.
    assert.equal((await s.call('POST', '/demo/api/lock/pin', { pin: OTHER, current: SAMPLE_PIN })).status, 200);
    assert.equal((await s.call('GET', '/demo/api/state')).body.lock.sample_pin, null);
    // Resetting the sample list puts the sample PIN back, with a clean count.
    await s.call('POST', '/demo/api/asks/1/answer', { option: 'main-street', pin: 'x' });
    for (let n = 0; n < 2; n += 1) await s.call('POST', '/demo/api/lock/pin', { pin: PIN, current: '300300' });
    assert.equal((await s.call('GET', '/demo/api/state')).body.lock.tries_left, 3);
    await s.call('POST', '/demo/api/reset');
    const back = (await s.call('GET', '/demo/api/state')).body;
    assert.deepEqual([back.lock.ready, back.lock.sample_pin, back.lock.tries_left], [true, '246810', 5]);
    assert.equal((await s.call('GET', '/api/state')).body.lock.ready, true, 'resetting the sample list leaves the real PIN alone');
    assert.equal((await s.call('POST', `/api/asks/${mine.id}/answer`, { option: 'approve', pin: PIN })).status, 200);
  } finally {
    await s.close();
  }
});
