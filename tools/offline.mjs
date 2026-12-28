// Browser checks for working with no connection, in both browser engines (Chrome's and
// Firefox's), against a throwaway server and the sample list.
// Usage: node tools/offline.mjs [chromium|firefox]
import { chromium, firefox } from 'playwright-core';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';

const only = process.argv[2];
let tag = 'a';
const app = createApp({ memory: true, shellTag: () => tag });
await new Promise((done) => app.server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${app.server.address().port}`;
const api = async (method, path, body) => {
  const res = await fetch(`${origin}/demo/api${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  return res.json();
};
const tasks = async (status = 'active') => (await api('GET', `/tasks?status=${status}`)).tasks;
const byTitle = async (title, status = 'all') => (await tasks(status)).find((t) => t.title === title);
const task = async (id) => (await api('GET', `/tasks/${id}`)).task;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  ok    ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL  ${name}\n        ${String(error.message).split('\n').join('\n        ')}`);
  }
}

/** Open the sample list and wait until the app's files and the list are kept on the device. */
async function ready(page) {
  await page.goto(`${origin}/demo/duo/`);
  await page.waitForSelector('[data-task]');
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) await new Promise((done) => navigator.serviceWorker.addEventListener('controllerchange', done, { once: true }));
  });
  await page.waitForTimeout(300);
}

for (const [name, engine] of [['chromium', chromium], ['firefox', firefox]]) {
  if (only && only !== name) continue;
  console.log(`\n${name}`);
  const browser = await engine.launch();
  await api('POST', '/reset');
  // Tall enough to show the questions from agents and the list under them without scrolling.
  const context = await browser.newContext({ viewport: { width: 412, height: 4400 }, timezoneId: 'America/Los_Angeles' });
  // These checks follow the whole list, so they look at everyone's tasks, not only the owner's.
  await context.addInitScript(() => { if (!localStorage.getItem('duo.who')) localStorage.setItem('duo.who', 'all'); });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await ready(page);

  await check('online: no offline notice, and the app is kept on the device', async () => {
    assert.equal(await page.locator('.status-offline').count(), 0);
    const kept = await page.evaluate(async () => (await caches.keys()).filter((key) => key.startsWith('todo-shell-')).length);
    assert.equal(kept, 1);
  });

  const seen = await byTitle('Renew car registration');
  await check('opening a task keeps its history on the device', async () => {
    await page.click('#tabs [data-tab="list"]');
    await page.locator(`[data-task="${seen.id}"] [data-act="open"]`).first().click();
    await page.waitForSelector('.activity li:has-text("added this task")');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.sheet-wrap', { state: 'detached' });
  });

  await context.setOffline(true);
  await check('offline: the app opens and shows the list as it was', async () => {
    await page.reload();
    await page.waitForSelector('[data-task]', { timeout: 8000 });
    await page.waitForSelector('.status-offline', { timeout: 8000 });
    assert.match(await page.locator('.status-offline').textContent(), /Offline\. Showing your list as of \d+:\d\d [AP]M\. Changes are saved here and sent when you reconnect\./);
    assert.ok(await page.locator(`[data-task="${seen.id}"]`).count(), 'the list is there');
  });
  await check('offline: the home address opens the design you use', async () => {
    await page.goto(`${origin}/demo/`);
    await page.waitForSelector('[data-task]', { timeout: 8000 });
    assert.equal(new URL(page.url()).pathname, '/demo/duo/');
  });
  await check('offline: a task opened before shows its kept history; another says it has none yet', async () => {
    await page.click('#tabs [data-tab="list"]');
    await page.locator(`[data-task="${seen.id}"] [data-act="open"]`).first().click();
    await page.waitForSelector('.activity li:has-text("added this task")');
    assert.match(await page.locator('.activity').textContent(), /Offline: this is the history as it was/);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.sheet-wrap', { state: 'detached' });
    const other = page.locator(`[data-task]:not([data-task="${seen.id}"]) [data-act="open"]`).first();
    await other.click();
    await page.waitForSelector('.activity li:has-text("not on this device yet")');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.sheet-wrap', { state: 'detached' });
  });

  // ---- changing the list with no connection ----
  const row = (title) => page.locator('#view .task', { hasText: title });
  const paint = await byTitle('Choose paint colors for the hallway');
  const car = await byTitle('Renew car registration');
  const dentist = await byTitle('Book dentist appointment');
  // Before the phone touches it, the dentist task is changed at the desk. The phone cannot know.
  await api('PATCH', `/tasks/${dentist.id}`, { urgency: 'someday' });

  await check('offline: a new task appears at once and is kept on the device', async () => {
    await page.fill('#add-input', 'Offline idea');
    await page.press('#add-input', 'Enter');
    await page.locator('#add-input').blur(); // closes the add box, which would cover the list
    await row('Offline idea').waitFor();
    assert.match(await row('Offline idea').textContent(), /Not sent yet/);
    assert.equal(await byTitle('Offline idea'), undefined, 'the server has not heard of it');
    await page.waitForFunction(() => /1 change saved on this device/.test(document.querySelector('.status-offline')?.textContent ?? ''));
  });
  await check('offline: finishing a task frees the one that was waiting for it, and Undo takes it back', async () => {
    assert.equal(await row('Buy paint and rollers').count(), 0, 'blocked, so off the list');
    await row('Choose paint colors for the hallway').locator('[data-act="complete"]').click();
    await page.waitForSelector('.toast:has-text("“Buy paint and rollers” is ready")', { timeout: 5000 });
    await row('Buy paint and rollers').waitFor();
    await page.click('.toast button:has-text("Undo")');
    await row('Choose paint colors for the hallway').waitFor();
    await row('Buy paint and rollers').waitFor({ state: 'detached' });
    await page.waitForFunction(() => /1 change saved/.test(document.querySelector('.status-offline')?.textContent ?? ''));
    // And for real this time.
    await row('Choose paint colors for the hallway').locator('[data-act="complete"]').click();
    await row('Buy paint and rollers').waitFor();
    await page.waitForSelector('.toast', { state: 'detached', timeout: 9000 });
  });
  await check('offline: editing a task in its editor', async () => {
    for (const [title, urgency] of [['Renew car registration', 'later'], ['Book dentist appointment', 'now']]) {
      await row(title).locator('[data-act="open"]').first().click();
      await page.waitForSelector('.sheet-wrap.is-in');
      await page.click(`.sheet [data-set="urgency"][data-value="${urgency}"]`);
      await page.waitForSelector(`.sheet [data-set="urgency"][data-value="${urgency}"].is-on`);
      await page.waitForSelector('.activity li.is-unsent');
      await page.keyboard.press('Escape');
      await page.waitForSelector('.sheet-wrap', { state: 'detached' });
    }
    assert.ok(await page.locator('[data-drop="later"] .task', { hasText: 'Renew car registration' }).count());
    assert.ok(await page.locator('[data-drop="now"] .task', { hasText: 'Book dentist appointment' }).count());
  });
  await check('offline: steps that follow one another', async () => {
    await page.fill('#add-input', 'Offline first > Offline second');
    await page.press('#add-input', 'Enter');
    await page.locator('#add-input').blur();
    await page.waitForSelector('.toast:has-text("Added 2 steps as a chain")');
    await row('Offline first').waitFor();
    assert.equal(await row('Offline second').count(), 0, 'the second step waits for the first');
    // A task added offline can be edited offline too.
    await row('Offline first').locator('[data-act="open"]').first().click();
    await page.waitForSelector('.sheet-wrap.is-in');
    assert.match(await page.locator('.activity').textContent(), /Added on this device and not sent yet/);
    await page.fill('.sheet-title', 'Offline first, renamed');
    await page.locator('.sheet-notes').click();
    await page.keyboard.press('Escape');
    await page.waitForSelector('.sheet-wrap', { state: 'detached' });
    await row('Offline first, renamed').waitFor();
  });
  const timed = await byTitle('Call the bank about the wire transfer limit');
  await check('offline: a timer can be started and stopped, and time added by hand', async () => {
    await row('Call the bank about the wire transfer limit').locator('[data-act="open"]').first().click();
    await page.waitForSelector('.sheet-wrap.is-in');
    await page.click('.sheet [data-time="start"]');
    await page.waitForSelector('.sheet [data-time="stop"]');
    await page.waitForSelector('.timer-bar');
    await pause(6200); // under five seconds would count as a mis-tap
    await page.click('.sheet [data-time="stop"]');
    await page.waitForSelector('.sheet [data-time="start"]');
    await page.waitForSelector('.time-list li:has-text("not sent yet")');
    await page.fill('.time-add input[name="minutes"]', '25');
    await page.fill('.time-add input[name="note"]', 'on hold');
    await page.click('.time-add button[type="submit"]');
    await page.waitForFunction(() => document.querySelectorAll('.time-list li').length === 2);
    assert.match(await page.locator('.time-total').first().textContent(), /You 25m/);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.sheet-wrap', { state: 'detached' });
    assert.equal((await task(timed.id)).time_you, 0, 'nothing has reached the server yet');
    // A timer left running when the phone reconnects keeps running, from when it was started.
    await row('Pick up prescription').locator('[data-act="open"]').first().click();
    await page.waitForSelector('.sheet-wrap.is-in');
    await page.click('.sheet [data-time="start"]');
    await page.waitForSelector('.sheet [data-time="stop"]');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.sheet-wrap', { state: 'detached' });
  });
  let above = null; // the task "Offline idea" was dragged above
  await check('offline: a task added offline can be dragged to the top of its group', async () => {
    await page.waitForSelector('.toast', { state: 'detached', timeout: 9000 }).catch(() => {});
    const soon = () => page.locator('[data-drop="soon"] [data-task]').evaluateAll((nodes) => nodes.map((n) => n.querySelector('.task-title').textContent));
    const before = await soon();
    assert.ok(before.indexOf('Offline idea') > 0, 'it starts below other tasks');
    above = before[0];
    const from = await row('Offline idea').boundingBox();
    const to = await row(above).boundingBox();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + from.width / 2 + 10, from.y + from.height / 2 - 10, { steps: 3 });
    await page.mouse.move(to.x + to.width / 2, to.y + 3, { steps: 12 });
    await page.waitForSelector('.drop-line:not([hidden])');
    await page.mouse.up();
    await page.waitForFunction(() => document.querySelector('[data-drop="soon"] [data-task] .task-title')?.textContent === 'Offline idea');
    assert.deepEqual(await soon(), ['Offline idea', ...before.filter((title) => title !== 'Offline idea')]);
    await page.waitForFunction(() => /10 changes saved on this device/.test(document.querySelector('.status-offline')?.textContent ?? ''));
  });
  await check('offline: a task can be set to wait for a new task typed into the wait-for pop-up', async () => {
    await page.waitForSelector('.toast', { state: 'detached', timeout: 9000 }).catch(() => {});
    await row('Clean out the garage').locator('[data-act="open"]').first().click();
    await page.waitForSelector('.sheet-wrap.is-in');
    await page.click('.sheet [data-do="link"]');
    await page.fill('.dialog-pick input', 'Rent a skip');
    await page.click('.dialog-pick [data-create]');
    await page.waitForSelector('.toast:has-text("Added “Rent a skip”. This task now waits for it.")');
    await page.waitForSelector('.sheet .link-list:has-text("Rent a skip")');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.sheet-wrap', { state: 'detached' });
    await row('Rent a skip').waitFor();
    await row('Clean out the garage').waitFor({ state: 'detached' }); // held back until the new one is done
    assert.equal(await byTitle('Rent a skip'), undefined, 'the server has not heard of it');
    await page.waitForFunction(() => /12 changes saved on this device/.test(document.querySelector('.status-offline')?.textContent ?? ''));
  });
  await check('offline: deleting a finished task is refused until there is a connection', async () => {
    await page.waitForSelector('.toast', { state: 'detached', timeout: 9000 }).catch(() => {});
    await page.click('#tabs [data-tab="done"]');
    await page.locator('.task.is-done', { hasText: 'Choose paint colors for the hallway' }).locator('[data-act="open"]').first().click();
    await page.waitForSelector('.sheet-wrap.is-in');
    await page.click('.sheet [data-do="delete"]');
    await page.waitForSelector('.toast:has-text("Deleting needs a connection")');
    assert.equal(await page.locator('.dialog-ask').count(), 0, 'it asked to confirm instead of saying it cannot');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.sheet-wrap', { state: 'detached' });
    await page.click('#tabs [data-tab="list"]');
    await page.waitForFunction(() => /12 changes saved on this device/.test(document.querySelector('.status-offline')?.textContent ?? ''));
  });
  const question = (await api('GET', '/asks')).asks.find((ask) => ask.question.startsWith('Which dentist appointment'));
  const card = page.locator(`#needs [data-ask="${question.id}"]`);
  await check('offline: a question from an agent can be answered, the answer waits on the device, and Undo takes it back', async () => {
    await page.waitForSelector('.toast', { state: 'detached', timeout: 9000 }).catch(() => {});
    await card.locator('[data-ask-option="thu"]').click();
    await page.waitForSelector(`#needs [data-ask="${question.id}"].is-answered`);
    assert.match(await card.textContent(), /Answered: Thursday 4:30 pm/);
    assert.match(await card.textContent(), /Kept on this device\. It is sent when you are back online\./);
    await page.waitForFunction(() => /13 changes saved on this device/.test(document.querySelector('.status-offline')?.textContent ?? ''));
    // Undo, while it is still only on this device, simply takes it out of the queue.
    await card.locator('[data-ask-undo]').click();
    await page.waitForSelector(`#needs [data-ask="${question.id}"]:not(.is-answered)`);
    await page.waitForFunction(() => /12 changes saved on this device/.test(document.querySelector('.status-offline')?.textContent ?? ''));
    // Answer again, this time with a few words as well.
    await card.locator('[data-ask-text]').fill('After 5 if they can');
    await card.locator('[data-ask-option="thu"]').click();
    await page.waitForSelector(`#needs [data-ask="${question.id}"].is-answered`);
    assert.match(await card.textContent(), /Answered: Thursday 4:30 pm · “After 5 if they can”/);
    await page.waitForFunction(() => /13 changes saved on this device/.test(document.querySelector('.status-offline')?.textContent ?? ''));
    assert.equal((await api('GET', '/asks')).asks.find((ask) => ask.id === question.id).status, 'open', 'the server has not heard of it');
    assert.equal(app.demo.listAnswers().length, 0, 'and neither has any agent');
  });
  await check('offline: a locked question is not answered and its PIN is not kept; it waits for a connection', async () => {
    const locked = (await api('GET', '/asks')).asks.find((ask) => ask.protected);
    const lockedCard = page.locator(`#needs [data-ask="${locked.id}"]`);
    await lockedCard.locator('[data-ask-pin]').fill('246810');
    await lockedCard.locator('.ask-option.is-main').click();
    await page.waitForSelector('.toast:has-text("This question is locked, so answering it needs a connection.")');
    assert.equal(await lockedCard.locator('.is-answered, [data-ask-undo]').count(), 0, 'it does not show as answered');
    assert.equal(await lockedCard.locator('[data-ask-pin]').inputValue(), '');
    assert.match(await page.locator('.status-offline').textContent(), /13 changes saved on this device/, 'nothing was added to what waits to be sent');
    const kept = await page.evaluate(async () => {
      let text = '';
      for (const { name } of await indexedDB.databases()) {
        const db = await new Promise((done, fail) => { const request = indexedDB.open(name); request.onsuccess = () => done(request.result); request.onerror = () => fail(request.error); });
        for (const store of db.objectStoreNames) {
          if (store === 'kv') continue; // this device's copy of the list, where the sample page's own PIN is printed
          text += JSON.stringify(await new Promise((done) => { const request = db.transaction(store).objectStore(store).getAll(); request.onsuccess = () => done(request.result); }));
        }
        db.close();
      }
      return text;
    });
    assert.ok(kept.includes('/asks/') && !kept.includes('246810') && !/"pin"/.test(kept), 'the waiting changes hold the earlier answer and no PIN');
    assert.equal((await api('GET', '/asks')).asks.find((ask) => ask.id === locked.id).status, 'open');
  });
  await check('offline: everything is still there after closing and reopening the app', async () => {
    await page.reload();
    await page.waitForSelector('[data-task]', { timeout: 8000 });
    await page.click('#tabs [data-tab="list"]');
    await row('Offline idea').waitFor();
    await row('Offline first, renamed').waitFor();
    await row('Buy paint and rollers').waitFor();
    assert.equal(await row('Choose paint colors for the hallway').count(), 0);
    assert.equal(await page.locator('[data-drop="soon"] [data-task] .task-title').first().textContent(), 'Offline idea', 'where it was dragged to');
    await page.waitForFunction(() => /13 changes saved on this device/.test(document.querySelector('.status-offline')?.textContent ?? ''));
    assert.match(await card.textContent(), /Answered: Thursday 4:30 pm · “After 5 if they can”/, 'the answer given offline is still showing');
    assert.equal((await task(paint.id)).status, 'open', 'nothing has reached the server yet');
  });

  // Meanwhile, at the desk, after the phone's change: the car registration moves to Now.
  await pause(1100);
  await api('PATCH', `/tasks/${car.id}`, { urgency: 'now' });

  await context.setOffline(false);
  await check('back online: the changes are sent by themselves and the notice goes away', async () => {
    await page.waitForSelector('.toast:has-text("Sent 13 changes made offline. One was set aside because a newer change was already there.")', { timeout: 30000 });
    await page.waitForSelector('.status-offline', { state: 'detached', timeout: 5000 });
    const idea = await byTitle('Offline idea');
    assert.equal(idea.status, 'open');
    assert.equal(idea.urgency, 'soon');
    assert.ok(idea.position < (await byTitle(above)).position, 'the server put it where it was dragged to');
    const kept = (await tasks()).filter((t) => t.status === 'open' && !t.held && t.effective_urgency === 'soon').map((t) => t.title);
    assert.equal(kept[0], 'Offline idea');
    const [skip, garage] = [await byTitle('Rent a skip'), await byTitle('Clean out the garage shelves')];
    assert.deepEqual(garage.blocked_by.map((b) => b.id), [skip.id]);
    assert.equal(skip.urgency, garage.urgency);
    assert.equal(skip.category, garage.category);
    assert.ok(skip.position < garage.position, 'the new task took its place in the list');
    assert.equal((await task(paint.id)).status, 'done');
    assert.equal((await byTitle('Buy paint and rollers')).blocked, false);
    const [first, second] = [await byTitle('Offline first, renamed'), await byTitle('Offline second')];
    assert.deepEqual(second.blocked_by.map((b) => b.id), [first.id]);
    // The answer given offline arrived as the owner's, word for word. It is passed on to the
    // agent a few seconds after it arrives, not before.
    const answered = app.demo.getAsk(question.id);
    assert.equal(answered.status, 'answered');
    assert.deepEqual([answered.answer.option, answered.answer.text, answered.answer.standing, answered.answer.verified], ['thu', 'After 5 if they can', false, false]);
    await page.waitForFunction((ref) => [...document.querySelectorAll('#view .task')].some((node) => node.textContent.includes('Offline idea') && !node.textContent.includes('Not sent yet')), null);
  });
  await check('time tracked offline arrived with its real length, and the running timer is still running', async () => {
    const saved = await task(timed.id);
    assert.ok(saved.time_you >= 25 * 60 + 6 && saved.time_you < 25 * 60 + 30, `time is ${saved.time_you}s`);
    assert.deepEqual(saved.time.map((entry) => entry.source).sort(), ['manual', 'timer']);
    const state = await api('GET', '/state');
    assert.equal(state.timer.title, 'Pick up prescription');
    assert.ok(state.timer.seconds >= 2, 'it has been running since it was started offline');
    await page.waitForSelector('.timer-bar:has-text("Pick up prescription")');
    await api('POST', '/timer/stop');
  });
  await check('a clash: the more recent change won each time, and the one set aside can still be used', async () => {
    assert.equal((await task(dentist.id)).urgency, 'now', 'the phone changed it after the desk did');
    assert.equal((await task(car.id)).urgency, 'now', 'the desk changed it after the phone did');
    await page.click('.toast button:has-text("Show")');
    await page.waitForSelector('.sheet-wrap.is-in');
    assert.equal(await page.locator('.sheet-title').inputValue(), 'Renew car registration');
    await page.waitForSelector('.activity li:has-text("set aside")');
    assert.match(await page.locator('.activity li:has-text("set aside")').textContent(), /urgency: you chose Later, kept Now/);
    await page.click('[data-apply]');
    await page.waitForFunction(() => !document.querySelector('[data-apply]'));
    assert.equal((await task(car.id)).urgency, 'later');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.sheet-wrap', { state: 'detached' });
  });
  await check('each change reached the server exactly once', async () => {
    await page.reload();
    await page.waitForSelector('[data-task]');
    await pause(500);
    const all = await tasks('all');
    for (const title of ['Offline idea', 'Offline first, renamed', 'Offline second', 'Rent a skip']) assert.equal(all.filter((t) => t.title === title).length, 1, title);
    const notes = (await task(question.task_id)).activity.filter((entry) => entry.text.startsWith(`Answered A-${question.id}`));
    assert.equal(notes.length, 1, 'the answer given offline was recorded once');
    assert.equal(notes[0].actor, 'you');
    assert.equal(await page.locator('.status-bar').count(), 0);
    const left = await page.evaluate(() => new Promise((done) => { const open = indexedDB.open('todo-demo'); open.onsuccess = () => { const all = open.result.transaction('outbox').objectStore('outbox').getAll(); all.onsuccess = () => done(all.result.length); }; }));
    assert.equal(left, 0, 'nothing is left waiting on the device');
  });
  await check('a new version: the app says so and Reload switches to it', async () => {
    tag = `b-${name}`;
    await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update());
    await page.waitForSelector('.status-bar [data-reload]', { timeout: 15000 });
    await page.click('.status-bar [data-reload]');
    await page.waitForSelector('[data-task]');
    const kept = await page.evaluate(async () => (await caches.keys()).filter((key) => key.startsWith('todo-shell-')));
    assert.equal(kept.length, 1, 'the old copy of the app is cleared away');
    assert.ok(kept[0].endsWith(`b-${name}`));
    assert.equal(await page.locator('.status-bar [data-reload]').count(), 0);
  });
  await check('no script errors', async () => assert.deepEqual(errors, []));
  await context.close();
  await browser.close();
}

app.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nall offline checks passed');
process.exit(failures ? 1 : 0);
