// Browser checks for all four designs against a throwaway server: the things you would do by
// hand on a phone and a laptop, verified against the API. Usage: node tools/e2e.mjs [design]
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';

const only = process.argv[2];
// The server's clock can be moved forward, so a check can let hours pass in an instant.
let clockOffset = 0;
// An answer to an agent's question can be taken back for this long, then it is passed on.
const GRACE_SECONDS = 4;
const app = createApp({ memory: true, now: () => new Date(Date.now() + clockOffset), askGraceSeconds: GRACE_SECONDS });
const passMinutes = (minutes) => { clockOffset += minutes * 60000; };
await new Promise((done) => app.server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${app.server.address().port}`;
const api = async (method, path, body) => {
  const res = await fetch(`${origin}/demo/api${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  return res.json();
};
const tasks = async (status = 'active') => (await api('GET', `/tasks?status=${status}`)).tasks;
const task = async (id) => (await api('GET', `/tasks/${id}`)).task;
const byTitle = async (title, status = 'all') => (await tasks(status)).find((t) => t.title === title);
// Questions agents have put to the owner, as the app gets them, and one of them by its first words.
const asks = async () => (await api('GET', '/asks')).asks;
const askAbout = async (words) => (await asks()).find((ask) => ask.question.startsWith(words));

const browser = await chromium.launch();
let failures = 0;
// A wrong PIN is refused by the server on purpose, and the browser notes every refused request
// in its console. After a check has had one refused, it takes those notes off the list of errors.
const forgetRefusals = (errors) => { for (let i = errors.length - 1; i >= 0; i -= 1) if (/status of 403/.test(errors[i])) errors.splice(i, 1); };

async function open(design, { phone = false, height } = {}) {
  await api('POST', '/reset');
  const context = await browser.newContext({
    viewport: phone ? { width: 412, height: height ?? 880 } : { width: 1280, height: height ?? 900 },
    isMobile: phone, hasTouch: phone, timezoneId: 'America/Los_Angeles',
  });
  // Duo shows your own tasks unless told otherwise. Most checks are about the whole list (its
  // order, dragging, what the server keeps), so they look at everyone's tasks; the checks of the
  // Mine / Agents / All switch open the app the way a first visit does.
  await context.addInitScript(() => { if (!localStorage.getItem('duo.who')) localStorage.setItem('duo.who', 'all'); });
  const page = await context.newPage();
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`${origin}/demo/${design}/`);
  await page.waitForSelector('[data-task]');
  return { page, context, errors };
}

// Wait until nothing is mid-animation, as a person would before starting a careful drag.
async function settle(page) {
  await page.waitForFunction(() => !document.getAnimations().some((a) => String(a.effect?.pseudoElement).startsWith('::view-transition')), null, { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(60);
}

async function check(name, fn) {
  try {
    await fn();
    console.log(`  ok    ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL  ${name}\n        ${String(error.message).split('\n').join('\n        ')}`);
  }
}

// How each design reaches a view that shows the four urgency groups with tasks in them.
const showGroups = {
  duo: async (page) => { await page.click('#tabs [data-tab="list"]'); await page.waitForSelector('[data-drop="soon"]'); },
  daylight: async () => {},
  board: async () => {},
  focus: async (page) => { await page.click('#nav [data-go="all"]'); await page.waitForSelector('[data-drop="soon"]'); },
  ledger: async () => {},
};
const add = {
  duo: async (page, title) => { await page.fill('#add-input', title); await page.click('[data-add-cat="Work"]'); await page.click('[data-add-group="soon"]'); await page.keyboard.press('Enter'); },
  daylight: async (page, title) => { await page.fill('#add-input', title); await page.click('[data-add="soon"]'); },
  board: async (page, title) => { await page.click('[data-add="soon"]'); await page.fill('.col-add textarea', title); await page.keyboard.press('Enter'); },
  focus: async (page, title) => { await page.click('#compose'); await page.fill('.composer textarea', title); if (!(await page.locator('.composer [data-pick="category"][data-value="Work"].is-on').count())) await page.click('.composer [data-pick="category"][data-value="Work"]'); await page.click('.composer [data-pick="urgency"][data-value="soon"]'); await page.click('.composer button[type="submit"]'); await page.click('.composer [data-close]'); },
  ledger: async (page, title) => { await page.fill('#cmd-input', `${title} #work !soon`); await page.keyboard.press('Enter'); },
};
const taskIn = (group, nth = 0) => `[data-drop="${group}"] [data-task] >> nth=${nth}`;
// How each design shows the finished tasks.
const showDone = {
  duo: (page) => page.click('#tabs [data-tab="done"]'),
  daylight: (page) => page.click('[data-tab="done"]'),
  board: (page) => page.click('[data-tray="done"]'),
  focus: (page) => page.click('#nav [data-go="done"]'),
  ledger: (page) => page.click('.sec-done [data-done], .show-done'),
};
// And back to the list afterwards, so the next check starts where it expects to.
const hideDone = {
  duo: (page) => page.click('#tabs [data-tab="list"]'),
  daylight: (page) => page.click('[data-tab="list"]'),
  board: (page) => page.click('[data-tray="done"]'),
  focus: (page) => page.click('#nav [data-go="all"]'),
  ledger: (page) => page.click('.sec-done [data-done]'),
};

async function touchDrag(page, from, to, { top = false } = {}) {
  const client = await page.context().newCDPSession(page);
  const point = (box) => ({ x: Math.round(box.x + box.width / 2), y: Math.round(box.y + Math.min(box.height / 2, 30)) });
  const start = point(await from.boundingBox());
  const end = point(await to.boundingBox());
  if (top) end.y = Math.round((await to.boundingBox()).y + 3); // just inside its top edge: above it
  const touch = (type, p) => client.send('Input.dispatchTouchEvent', { type, touchPoints: p ? [{ x: p.x, y: p.y, id: 1 }] : [] });
  await touch('touchStart', start);
  await page.waitForTimeout(450); // press and hold
  for (let i = 1; i <= 12; i += 1) {
    await touch('touchMove', { x: start.x + ((end.x - start.x) * i) / 12, y: start.y + ((end.y - start.y) * i) / 12 });
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(80);
  await touch('touchEnd');
}

for (const design of ['duo', 'daylight', 'board', 'focus', 'ledger']) {
  if (only && only !== design) continue;
  console.log(`\n${design}`);

  // ---------- laptop ----------
  // In duo the "Needs you" cards sit above the list, so the page is taller there.
  let { page, context, errors } = await open(design, { height: design === 'board' ? 900 : design === 'duo' ? 3200 : 1700 });

  await check('loads the sample list with no script errors', async () => {
    assert.ok((await page.locator('[data-task]').count()) >= 5);
    assert.deepEqual(errors, []);
  });

  await check('Work / Personal / Both switch narrows every view', async () => {
    await showGroups[design](page);
    const personal = new Set((await tasks()).filter((t) => t.category === 'Personal' || (t.status === 'inbox' && !t.category)).map((t) => String(t.id)));
    await page.click('[data-filter]:has-text("Personal")');
    await page.waitForTimeout(150);
    const shown = await page.locator('[data-task]').evaluateAll((nodes) => nodes.map((n) => n.dataset.task));
    assert.ok(shown.length > 0);
    for (const id of shown) assert.ok(personal.has(id), `task ${id} is not Personal`);
    await page.click('[data-filter="all"]');
  });

  await check('adding a task with a group puts it straight in that group', async () => {
    await page.click('[data-filter]:has-text("Work")');
    if (design === 'focus') await page.click('#nav [data-go="focus"]');
    await add[design](page, 'Order new hard hats');
    await page.waitForTimeout(300);
    const added = await byTitle('Order new hard hats');
    assert.ok(added, 'task was not created');
    assert.equal(added.status, 'open');
    assert.equal(added.category, 'Work');
    assert.equal(added.urgency, 'soon');
    await page.click('[data-filter="all"]');
    await showGroups[design](page);
    await page.waitForSelector(`[data-task="${added.id}"]`);
  });

  await check('ticking a task completes it, and Undo brings it back', async () => {
    await showGroups[design](page);
    const row = page.locator(taskIn('soon'));
    const id = await row.getAttribute('data-task');
    await row.locator('[data-act="complete"]').click();
    await page.waitForSelector('.toast button');
    assert.equal((await task(id)).status, 'done');
    await page.click('.toast button');
    await page.waitForSelector(`[data-task="${id}"]`);
    assert.equal((await task(id)).status, 'open');
  });

  await check('dragging with the mouse moves a task to another group', async () => {
    await page.waitForSelector('.toast', { state: 'detached', timeout: 8000 }).catch(() => {});
    await settle(page);
    const row = page.locator(taskIn('soon'));
    const id = await row.getAttribute('data-task');
    const from = await row.boundingBox();
    const to = await page.locator('[data-drop="later"]').first().boundingBox();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + from.width / 2 + 12, from.y + from.height / 2 + 12, { steps: 3 });
    await page.mouse.move(to.x + to.width / 2, to.y + 24, { steps: 10 });
    assert.ok(await page.locator('.drag-ghost').count(), 'no drag in progress');
    await page.mouse.up();
    await page.waitForTimeout(250);
    assert.equal((await task(id)).urgency, 'later');
    assert.equal(await page.locator('.sheet-wrap').count(), 0, 'the drop also opened the editor');
  });

  // The order of a group as the page shows it, and as the server keeps it.
  const shownIn = (group) => page.locator(`[data-drop="${group}"] [data-task]`).evaluateAll((nodes) => nodes.map((n) => Number(n.dataset.task)));
  const keptIn = async (group) => (await tasks()).filter((t) => t.status === 'open' && !t.held && t.effective_urgency === group).map((t) => t.id);
  const mouseDrag = async (from, x, y) => {
    const box = await from.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 10, box.y + box.height / 2 + 10, { steps: 3 });
    await page.mouse.move(x, y, { steps: 12 });
  };

  await check('dragging a task up or down inside its group puts it there, and it stays', async () => {
    await api('POST', '/reset');
    await page.reload();
    await page.waitForSelector('[data-task]');
    await showGroups[design](page);
    await settle(page);
    const before = await keptIn('later');
    assert.ok(before.length >= 3, 'the sample list needs three tasks under Later');
    assert.deepEqual(await shownIn('later'), before);
    // The last one, to above the first.
    const first = await page.locator(`[data-drop="later"] [data-task="${before[0]}"]`).boundingBox();
    await mouseDrag(page.locator(`[data-drop="later"] [data-task="${before.at(-1)}"]`), first.x + first.width / 2, first.y + 3);
    assert.ok(await page.locator('.drop-line:not([hidden])').count(), 'no line showing where it will land');
    await page.mouse.up();
    await page.waitForTimeout(350);
    const moved = [before.at(-1), ...before.slice(0, -1)];
    assert.deepEqual(await keptIn('later'), moved);
    assert.deepEqual(await shownIn('later'), moved);
    assert.equal(await page.locator('.drop-line').count(), 0, 'the line was left behind');
    assert.equal(await page.locator('.sheet-wrap').count(), 0, 'the drop also opened the editor');
    // The first one, to between the last two.
    await settle(page);
    const second = await page.locator(`[data-drop="later"] [data-task="${moved.at(-2)}"]`).boundingBox();
    await mouseDrag(page.locator(`[data-drop="later"] [data-task="${moved[0]}"]`), second.x + second.width / 2, second.y + second.height - 3);
    await page.mouse.up();
    await page.waitForTimeout(350);
    const again = [...moved.slice(1, -1), moved[0], moved.at(-1)];
    assert.deepEqual(await keptIn('later'), again);
    assert.deepEqual(await shownIn('later'), again);
    // Still so after loading the page afresh, and nothing about the tasks themselves was logged.
    await page.reload();
    await page.waitForSelector('[data-task]');
    await showGroups[design](page);
    assert.deepEqual(await shownIn('later'), again);
    assert.deepEqual((await task(moved[0])).activity.filter((entry) => entry.kind === 'update'), []);
  });

  await check('dropping a task at a place in another group gives it that place and that level', async () => {
    await settle(page);
    const later = await keptIn('later');
    const soon = await keptIn('soon');
    const id = soon.at(-1);
    const target = await page.locator(`[data-drop="later"] [data-task="${later[1]}"]`).boundingBox();
    await mouseDrag(page.locator(`[data-drop="soon"] [data-task="${id}"]`), target.x + target.width / 2, target.y + 3);
    await page.mouse.up();
    await page.waitForTimeout(350);
    assert.equal((await task(id)).urgency, 'later');
    const expected = [later[0], id, ...later.slice(1)];
    assert.deepEqual(await keptIn('later'), expected);
    assert.deepEqual(await shownIn('later'), expected);
  });

  await check('a task that is due stays at the top of Now, and nothing can be dragged above it', async () => {
    await settle(page);
    const now = (await tasks()).filter((t) => t.status === 'open' && !t.held && t.effective_urgency === 'now');
    const due = now.filter((t) => t.pinned);
    const plain = now.filter((t) => !t.pinned);
    assert.ok(due.length >= 1 && plain.length >= 2, 'the sample list needs a due task and two others under Now');
    assert.deepEqual(now.map((t) => t.pinned), [...due.map(() => true), ...plain.map(() => false)]);
    const top = await page.locator(`[data-drop="now"] [data-task="${due[0].id}"]`).boundingBox();
    // The last plain task, dropped above the first due one: it goes as high as it may.
    await mouseDrag(page.locator(`[data-drop="now"] [data-task="${plain.at(-1).id}"]`), top.x + top.width / 2, top.y + 3);
    await page.mouse.up();
    await page.waitForTimeout(350);
    assert.deepEqual(await keptIn('now'), [...due.map((t) => t.id), plain.at(-1).id, ...plain.slice(0, -1).map((t) => t.id)]);
    // And again from there: it cannot go higher, and the page says why.
    await settle(page);
    await mouseDrag(page.locator(`[data-drop="now"] [data-task="${plain.at(-1).id}"]`), top.x + top.width / 2, top.y + 3);
    await page.mouse.up();
    await page.waitForSelector('.toast:has-text("stay at the top of Now")');
    assert.deepEqual(await keptIn('now'), [...due.map((t) => t.id), plain.at(-1).id, ...plain.slice(0, -1).map((t) => t.id)]);
    await page.waitForSelector('.toast', { state: 'detached', timeout: 8000 }).catch(() => {});
  });

  await check('a task can be set to wait for a new task, typed into the wait-for pop-up', async () => {
    await api('POST', '/reset');
    await page.reload();
    await page.waitForSelector('[data-task]');
    await showGroups[design](page);
    await settle(page);
    const before = await keptIn('later');
    const id = before[1];
    const held = await task(id);
    await page.locator(`[data-drop="later"] [data-task="${id}"] [data-act="open"]`).first().click();
    await page.waitForSelector('.sheet-wrap.is-in');
    await page.click('.sheet [data-do="link"]');
    await page.waitForSelector('.dialog-pick');
    assert.equal(await page.locator('.dialog-pick [data-create]').count(), 0, 'nothing typed yet, so nothing to add');
    await page.fill('.dialog-pick input', 'quote');
    assert.ok(await page.locator('.dialog-pick [data-pick]').count(), 'tasks that match are still offered');
    await page.fill('.dialog-pick input', '  Measure the   back wall ');
    await page.click('.dialog-pick [data-create]:has-text("Add “Measure the back wall” as a new task")');
    await page.waitForSelector('.toast:has-text("This task now waits for it")');
    const added = await byTitle('Measure the back wall');
    assert.ok(added, 'the new task was not created');
    assert.equal(added.category, held.category);
    assert.equal(added.urgency, held.urgency);
    assert.equal(added.status, 'open');
    const now = await task(id);
    assert.deepEqual(now.blocked_by.map((b) => b.id), [added.id]);
    assert.equal(now.held, true);
    // The new task takes the place of the one that now waits for it.
    assert.deepEqual(await keptIn('later'), before.map((other) => (other === id ? added.id : other)));
    await page.waitForSelector(`.sheet .link-list:has-text("Measure the back wall")`);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.sheet-wrap', { state: 'detached' });
    await settle(page);
    assert.deepEqual(await shownIn('later'), await keptIn('later'));
    // With the keyboard: Enter adds what was typed when nothing matches it.
    await page.locator(`[data-drop="later"] [data-task="${added.id}"] [data-act="open"]`).first().click();
    await page.waitForSelector('.sheet-wrap.is-in');
    await page.click('.sheet [data-do="link"]');
    await page.fill('.dialog-pick input', 'Find the tape measure');
    await page.press('.dialog-pick input', 'Enter');
    await page.waitForSelector('.toast:has-text("Added “Find the tape measure”")');
    assert.deepEqual((await task(added.id)).blocked_by.map((b) => b.title), ['Find the tape measure']);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.sheet-wrap', { state: 'detached' });
    await page.waitForSelector('.toast', { state: 'detached', timeout: 8000 }).catch(() => {});
  });

  await check('a finished task can be deleted for good, after a confirm step that warns about logged time', async () => {
    // A task with time logged on it and another task waiting for it, then finished. All of that
    // before the page is loaded afresh, so it starts from this state and nothing races.
    await api('POST', '/reset');
    const id = (await keptIn('later'))[0];
    await api('POST', `/tasks/${id}/time`, { minutes: 25 });
    const waiter = (await api('POST', '/tasks', { title: 'Delete me check', category: 'Work', urgency: 'later', blocked_by: [id] })).task;
    await api('PATCH', `/tasks/${id}`, { status: 'done' });
    const week = (await api('GET', '/time/summary?days=7')).you;
    await page.reload();
    await page.waitForSelector('[data-task]');
    await settle(page);

    await showDone[design](page);
    await page.waitForSelector(`.is-done[data-task="${id}"]`);
    await page.locator(`.is-done[data-task="${id}"] [data-act="open"]`).first().click();
    await page.waitForSelector('.sheet-wrap.is-in');
    await page.click('.sheet [data-do="delete"]');
    await page.waitForSelector('.dialog-ask');
    const asked = await page.locator('.ask-body').innerText();
    assert.match(asked, /25m/, 'the time logged on it is not mentioned');
    assert.match(asked, new RegExp(`T-${waiter.id}`), 'the task linked to it is not mentioned');
    assert.match(asked, /no Undo/i);
    // Thinking better of it leaves everything as it was.
    await page.click('.dialog-ask [data-cancel]');
    await page.waitForSelector('.dialog-ask', { state: 'detached' });
    assert.equal((await task(id)).status, 'done');

    await page.click('.sheet [data-do="delete"]');
    await page.waitForSelector('.dialog-ask');
    await page.click('.dialog-ask [data-confirm]');
    await page.waitForSelector('.toast:has-text("Deleted")');
    await page.waitForSelector('.sheet-wrap', { state: 'detached' });
    assert.equal((await api('GET', `/tasks/${id}`)).error ? 'gone' : 'still here', 'gone');
    await page.waitForSelector(`[data-task="${id}"]`, { state: 'detached' }); // it leaves the Done list by itself
    // The time goes with it, and the task that waited for it stays, without the link.
    assert.equal((await api('GET', '/time/summary?days=7')).you, week - 1500);
    const left = await task(waiter.id);
    assert.deepEqual(left.blocked_by, []);
    assert.equal(left.status, 'open');
    // A task still on the list has no Delete button at all.
    await hideDone[design](page);
    await showGroups[design](page);
    await settle(page);
    await page.locator(taskIn('later')).locator('[data-act="open"]').first().click();
    await page.waitForSelector('.sheet-wrap.is-in');
    assert.equal(await page.locator('.sheet [data-do="delete"]').count(), 0, 'an unfinished task offers Delete');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.sheet-wrap', { state: 'detached' });
    await page.waitForSelector('.toast', { state: 'detached', timeout: 8000 }).catch(() => {});
  });

  if (design === 'duo') {
    await check('the ⇅ menu sends a task to the top or bottom of its group, and Sort by due date undoes the lot', async () => {
      await settle(page);
      const before = await keptIn('soon');
      await page.locator(`[data-drop="soon"] [data-task="${before.at(-1)}"] [data-act="urgency"]`).click();
      await page.click('.menu button:has-text("Top of Soon")');
      await page.waitForTimeout(350);
      assert.deepEqual(await keptIn('soon'), [before.at(-1), ...before.slice(0, -1)]);
      assert.deepEqual(await shownIn('soon'), await keptIn('soon'));
      await page.locator(`[data-drop="soon"] [data-task="${before.at(-1)}"] [data-act="urgency"]`).click();
      assert.equal(await page.locator('.menu button:has-text("Top of Soon")').count(), 0, 'already at the top');
      await page.click('.menu button:has-text("Bottom of Soon")');
      await page.waitForTimeout(350);
      assert.deepEqual(await keptIn('soon'), before);
      // Back to date order, after saying yes to the question.
      page.once('dialog', (dialog) => dialog.accept());
      await page.click('#more');
      await page.click('.menu button:has-text("Sort by due date")');
      await page.waitForSelector('.toast:has-text("Sorted by due date")');
      await settle(page); // the rows glide to their new places
      await page.waitForTimeout(300);
      const byDate = (list) => [...list].sort((a, b) => (a.due_date ?? '9999').localeCompare(b.due_date ?? '9999') || a.created_at.localeCompare(b.created_at) || a.id - b.id).map((t) => t.id);
      for (const group of ['soon', 'later', 'someday']) {
        const list = (await tasks()).filter((t) => t.status === 'open' && !t.held && t.effective_urgency === group);
        assert.deepEqual(list.map((t) => t.id), byDate(list), `${group} is in date order`);
        if (await page.locator(`[data-drop="${group}"] [data-task]`).count()) assert.deepEqual(await shownIn(group), list.map((t) => t.id));
      }
      await page.waitForSelector('.toast', { state: 'detached', timeout: 8000 }).catch(() => {});
    });
  }
  // The checks that follow expect the sample list as it starts out.
  await api('POST', '/reset');
  await page.reload();
  await page.waitForSelector('[data-task]');
  await showGroups[design](page);
  await settle(page);

  await check('the task editor edits, comments and shows who did what', async () => {
    const row = page.locator(taskIn('now', 3)); // "Call the bank…", not due, so Now is its own level
    const id = await row.getAttribute('data-task');
    await row.locator('[data-act="open"]').first().click();
    await page.waitForSelector('.sheet-wrap.is-in');
    await page.click('.sheet [data-set="urgency"][data-value="soon"]');
    await page.waitForSelector('.sheet [data-set="urgency"][data-value="soon"].is-on');
    await page.click('.sheet [data-set="owner"][data-value="agent"]');
    await page.fill('.sheet-title', 'Call the bank about limits');
    await page.fill('.sheet-notes', 'Ask for the business desk.');
    await page.fill('.comment-form input', 'Tried at 9, on hold too long');
    await page.click('.comment-form button');
    await page.waitForSelector('.activity .comment:has-text("on hold too long")');
    const saved = await task(id);
    assert.equal(saved.urgency, 'soon');
    assert.equal(saved.owner, 'agent');
    assert.equal(saved.title, 'Call the bank about limits');
    assert.equal(saved.notes, 'Ask for the business desk.');
    assert.equal(saved.activity[0].text, 'Tried at 9, on hold too long');
    // Undo one change from the activity list.
    const before = (await page.locator('.activity [data-undo]').count());
    await page.locator('.activity [data-undo]').last().click();
    await page.waitForFunction((n) => document.querySelectorAll('.activity .undone').length >= 1 && n > 0, before);
    assert.equal((await task(id)).urgency, 'now');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.sheet-wrap', { state: 'detached' });
  });

  await check('waiting, resume and drop from the editor', async () => {
    const row = page.locator(taskIn('later'));
    const id = await row.getAttribute('data-task');
    await row.locator('[data-act="open"]').first().click();
    await page.waitForSelector('.sheet-wrap.is-in');
    await page.click('.sheet [data-do="wait"]');
    await page.waitForSelector('.sheet [data-field="waiting_on"]:focus');
    await page.keyboard.type('the supplier');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(250);
    let saved = await task(id);
    assert.equal(saved.status, 'waiting');
    assert.equal(saved.waiting_on, 'the supplier');
    await page.click('.sheet [data-do="resume"]');
    await page.waitForSelector('.sheet [data-do="wait"]');
    assert.equal((await task(id)).status, 'open');
    await page.click('.sheet [data-do="drop"]');
    await page.waitForSelector('.sheet-wrap', { state: 'detached' });
    assert.equal((await task(id)).status, 'dropped');
    await page.click('.toast button');
    await page.waitForTimeout(250);
    assert.equal((await task(id)).status, 'open');
  });

  await check('a question from an agent shows in the task editor, and is answered and taken back there', async () => {
    await api('POST', '/reset');
    await page.reload();
    await page.waitForSelector('[data-task]');
    await showGroups[design](page);
    const ask = await askAbout('Which tire quote');
    const row = page.locator(`[data-drop] [data-task="${ask.task_id}"]`).first();
    assert.match(await row.textContent(), /needs you/i, 'the task says on the list that it needs you');
    await row.locator('[data-act="open"]').first().click();
    await page.waitForSelector('.sheet-wrap.is-in');
    const card = page.locator(`.sheet [data-ask="${ask.id}"]`);
    assert.match(await card.textContent(), /Your decision/);
    assert.match(await card.textContent(), /Which tire quote should I book\?/);
    assert.match(await card.locator('.ask-option.is-suggested').textContent(), /Main Street Tire.*Suggested/s);
    assert.equal(await card.locator('[data-ask-option]').count(), 3);
    await card.locator('[data-ask-option="valley"]').click();
    await page.waitForSelector(`.sheet [data-ask="${ask.id}"].is-answered [data-ask-undo]`);
    assert.match(await card.textContent(), /Answered: Valley Tire/);
    let saved = (await asks()).find((other) => other.id === ask.id);
    assert.deepEqual([saved.status, saved.answer.option, saved.answer.verified], ['answered', 'valley', false]);
    assert.equal(app.demo.listAnswers().length, 0, 'no agent sees the answer while it can still be taken back');
    await card.locator('[data-ask-undo]').click();
    await page.waitForSelector(`.sheet [data-ask="${ask.id}"]:not(.is-answered) [data-ask-option="valley"]`);
    saved = (await asks()).find((other) => other.id === ask.id);
    assert.equal(saved.status, 'open');
    assert.equal(app.demo.listAnswers().length, 0);
    // The history says who asked and who answered.
    await page.waitForSelector('.sheet .activity li:has-text("Took back the answer")');
    assert.match(await page.locator('.sheet .activity').textContent(), /claude \(laptop\).*Asked you/s);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.sheet-wrap', { state: 'detached' });
  });

  await check('a locked question in the task editor takes your PIN with the answer: none or a wrong one is refused, the right one is recorded as checked', async () => {
    await api('POST', '/reset');
    await page.reload();
    await page.waitForSelector('[data-task]');
    await showGroups[design](page);
    const ask = await askAbout('Send the signed renewal');
    assert.equal(ask.protected, true);
    await page.locator(`[data-drop] [data-task="${ask.task_id}"]`).first().locator('[data-act="open"]').first().click();
    await page.waitForSelector('.sheet-wrap.is-in');
    const card = page.locator(`.sheet [data-ask="${ask.id}"]`);
    const pin = card.locator('[data-ask-pin]');
    assert.match(await card.locator('.ask-pin').textContent(), /Your PIN.*This question is locked: type your PIN, then choose\. On this sample list the PIN is 246810\./s);
    // No PIN: nothing is sent, and the cursor goes to the box.
    await card.locator('[data-ask-option="send"]').click();
    await page.waitForSelector('.toast:has-text("Type your 6-digit PIN, then choose.")');
    assert.equal(await pin.evaluate((node) => node === document.activeElement), true);
    assert.deepEqual([(await askAbout('Send the signed renewal')).status, (await api('GET', '/state')).lock.tries_left], ['open', 5]);
    // A wrong one: refused, counted, and the box is empty again.
    await pin.fill('135790');
    await card.locator('[data-ask-option="send"]').click();
    await page.waitForSelector('.toast:has-text("That PIN is not right. 4 tries left before locked questions pause for 15 minutes.")');
    await page.waitForSelector(`.sheet [data-ask="${ask.id}"] .ask-pin-tries:has-text("4 tries left")`);
    forgetRefusals(errors);
    assert.equal(await pin.inputValue(), '');
    assert.equal((await askAbout('Send the signed renewal')).status, 'open');
    // The right one.
    await pin.fill('246810');
    await card.locator('[data-ask-option="send"]').click();
    await page.waitForSelector(`.sheet [data-ask="${ask.id}"].is-answered [data-ask-undo]`);
    assert.match(await card.textContent(), /Answered: Send it · PIN checked/);
    const saved = (await asks()).find((other) => other.id === ask.id);
    assert.deepEqual([saved.status, saved.answer.option, saved.answer.verified], ['answered', 'send', true]);
    assert.equal((await api('GET', '/state')).lock.tries_left, 5, 'a right PIN clears the count');
    await page.waitForSelector('.sheet .activity li:has-text("Send it (PIN checked)")');
    assert.ok(!(await page.locator('.sheet .activity').textContent()).includes('246810'), 'the history never shows the PIN');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.sheet-wrap', { state: 'detached' });
  });

  await check('a change made by an agent appears without reloading', async () => {
    await api('POST', '/tasks', { title: 'Added by an agent just now', category: 'Work', urgency: 'now' });
    await showGroups[design](page);
    await page.waitForSelector('[data-task]:has-text("Added by an agent just now")', { timeout: 4000 });
  });

  if (design === 'duo') {
    const needs = (id) => page.locator(`#needs [data-ask="${id}"]`);
    const shownAsks = (kind) => page.locator(`#needs [data-needs-group="${kind}"] [data-ask]`).evaluateAll((nodes) => nodes.map((n) => Number(n.dataset.ask)));
    await check('Needs you: decisions first, then what is ready for your OK, each in the order of the list', async () => {
      await api('POST', '/reset');
      await page.reload();
      await page.waitForSelector('#needs [data-ask]');
      const all = await asks();
      const list = await tasks();
      // The order of the list: Now (with what is due), then Soon, Later and Someday.
      const rank = { now: 0, soon: 1, later: 2, someday: 3 };
      for (const kind of ['choice', 'approve']) {
        const shown = await shownAsks(kind);
        assert.deepEqual([...shown].sort((a, b) => a - b), all.filter((ask) => ask.kind === kind).map((ask) => ask.id), `every ${kind} question is there`);
        const groups = shown.map((id) => rank[list.find((t) => t.id === all.find((ask) => ask.id === id).task_id).effective_urgency]);
        assert.deepEqual(groups, [...groups].sort((a, b) => a - b), `${kind}: Now before Soon before Later`);
      }
      assert.deepEqual(await page.locator('#needs .needs-group > h3').evaluateAll((nodes) => nodes.map((n) => n.firstChild.textContent)), ['Your decision', 'Ready for your OK']);
      assert.equal(await page.locator('#needs .needs-count').textContent(), String(all.length));
      assert.equal(await page.locator('#needs .needs-hint').textContent(), '2 to decide · 3 ready for your OK');
      // A card names its task, says who asked, and leads an OK with its first option.
      const gear = await askAbout('Order 12 safety glasses');
      assert.match(await needs(gear.id).textContent(), /claude \(laptop\) asked/);
      assert.match(await needs(gear.id).locator('.ask-task').textContent(), /T-\d+\s*Order safety glasses and gloves for the crew/);
      assert.equal(await needs(gear.id).locator('.ask-option.is-main').getAttribute('data-ask-option'), 'approve');
      // The cards are above the list and the card for the next task, never over them.
      const bottom = (await page.locator('#needs').boundingBox());
      const view = await page.locator('#view').boundingBox();
      assert.ok(bottom.y + bottom.height <= view.y + 1, 'the list starts below the cards');
    });
    await check('Needs you: one tap answers, Undo takes it back, and a few seconds later the agent can pick the answer up, once', async () => {
      const ask = await askAbout('Which tire quote');
      await needs(ask.id).locator('[data-ask-option="main-street"]').click();
      await page.waitForSelector(`#needs [data-ask="${ask.id}"].is-answered [data-ask-undo]`);
      assert.match(await needs(ask.id).textContent(), /Answered: Main Street Tire · \$1,140/);
      assert.equal(await page.locator('#needs .needs-count').textContent(), '4', 'one fewer waits for you');
      assert.equal(app.demo.listAnswers().length, 0, 'not passed on while Undo is still offered');
      await needs(ask.id).locator('[data-ask-undo]').click();
      await page.waitForSelector(`#needs [data-ask="${ask.id}"]:not(.is-answered)`);
      assert.equal((await askAbout('Which tire quote')).status, 'open');
      // Again, and this time let it stand.
      await needs(ask.id).locator('[data-ask-option="northside"]').click();
      await page.waitForSelector(`#needs [data-ask="${ask.id}"].is-answered`);
      await page.waitForSelector(`#needs [data-ask="${ask.id}"]`, { state: 'detached', timeout: (GRACE_SECONDS + 4) * 1000 });
      const feed = app.demo.listAnswers();
      assert.equal(feed.length, 1);
      assert.deepEqual([feed[0].id, feed[0].answer.option, feed[0].answer.option_label, feed[0].answer.standing, feed[0].task.id], [ask.id, 'northside', 'Northside Auto · $1,290', false, ask.task_id]);
      assert.equal(app.demo.listAnswers().length, 1, 'still there until the agent says it has it');
      app.demo.ackAnswer(ask.id, 'e2e agent');
      app.demo.ackAnswer(ask.id, 'e2e agent');
      assert.equal(app.demo.listAnswers().length, 0, 'and gone once it has');
      await page.click('#tabs [data-tab="list"]');
      await page.waitForFunction((id) => { const row = document.querySelector(`#view [data-task="${id}"]`); return row && !/Needs you/.test(row.textContent); }, ask.task_id);
      await api('POST', `/asks/${ask.id}/retract`).then((out) => assert.match(out.error, /too late/i));
    });
    await check('Needs you: your own words instead of a choice, kept while the list changes under you', async () => {
      const ask = await askAbout('Which dentist appointment');
      const box = needs(ask.id).locator('[data-ask-text]');
      await box.click();
      await page.keyboard.type('Neither. Ask for a Friday');
      // An agent changes the list while you are typing: what you typed stays, and so does the cursor.
      await api('POST', '/tasks', { title: 'Added while you were typing', category: 'Work', urgency: 'later' });
      await page.waitForSelector('#view [data-task]:has-text("Added while you were typing")');
      assert.equal(await box.inputValue(), 'Neither. Ask for a Friday');
      assert.ok(await box.evaluate((node) => node === document.activeElement), 'the text box kept the keyboard');
      await page.keyboard.type(' morning');
      await page.keyboard.press('Enter');
      await page.waitForSelector(`#needs [data-ask="${ask.id}"].is-answered`);
      assert.match(await needs(ask.id).textContent(), /Answered: “Neither\. Ask for a Friday morning”/);
      const saved = (await asks()).find((other) => other.id === ask.id);
      assert.deepEqual([saved.answer.option, saved.answer.text], [null, 'Neither. Ask for a Friday morning']);
      // An empty answer is not an answer.
      const other = await askAbout('Fill in the registration renewal');
      await needs(other.id).locator('.ask-own button[type="submit"]').click();
      await page.waitForSelector('.toast:has-text("Pick one of the choices, or write what you want done.")');
      assert.equal((await askAbout('Fill in the registration renewal')).status, 'open');
    });
    await check('Needs you: "Use this answer from now on" travels with the answer, only where the agent offered it', async () => {
      const ask = await askAbout('Order 12 safety glasses');
      assert.equal(await needs((await askAbout('Send the signed renewal')).id).locator('[data-ask-standing]').count(), 0);
      await needs(ask.id).locator('[data-ask-standing]').check();
      await needs(ask.id).locator('[data-ask-text]').fill('Up to $250 a time');
      await needs(ask.id).locator('[data-ask-option="approve"]').click();
      await page.waitForSelector(`#needs [data-ask="${ask.id}"].is-answered`);
      assert.match(await needs(ask.id).textContent(), /Answered: Approve · “Up to \$250 a time” · from now on/);
      const saved = (await asks()).find((other) => other.id === ask.id);
      assert.deepEqual([saved.answer.option, saved.answer.text, saved.answer.standing], ['approve', 'Up to $250 a time', true]);
    });
    await check('Needs you: a locked question is answered with your PIN and a tap; without the PIN the server refuses it', async () => {
      const ask = await askAbout('Send the signed renewal');
      assert.equal(ask.protected, true);
      const card = needs(ask.id);
      assert.match(await card.locator('.ask-pin-hint').textContent(), /This question is locked: type your PIN, then choose\. On this sample list the PIN is 246810\./);
      // Straight to the server, as something other than the app might try it.
      for (const body of [{ option: 'send', verified: true, proof: 'me' }, { option: 'send', pin: '135790', verified: true }]) {
        const res = await fetch(`${origin}/demo/api/asks/${ask.id}/answer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        assert.equal(res.status, 403);
      }
      assert.equal((await askAbout('Send the signed renewal')).status, 'open');
      await card.locator('[data-ask-pin]').fill('246810');
      await card.locator('[data-ask-option="send"]').click();
      await page.waitForSelector(`#needs [data-ask="${ask.id}"].is-answered`);
      assert.match(await needs(ask.id).textContent(), /Answered: Send it · PIN checked/);
      const saved = (await asks()).find((other) => other.id === ask.id);
      assert.deepEqual([saved.answer.option, saved.answer.verified], ['send', true]);
      // The one beside it, which is not locked, was never marked as checked.
      assert.equal((await asks()).find((other) => other.question.startsWith('Order 12 safety glasses')).answer.verified, false);
    });
    await check('Needs you: a new question appears without reloading, a withdrawn one goes, and a finished task takes its question with it', async () => {
      const target = await byTitle('Compare fuel card programs');
      const asked = app.demo.askOwner(target.id, { kind: 'approve', question: 'Apply for the fuel card with the lowest fee?', options: [{ id: 'yes', label: 'Apply' }, { id: 'no', label: 'Leave it' }] }, 'e2e agent');
      await page.waitForSelector(`#needs [data-needs-group="approve"] [data-ask="${asked.id}"]`, { timeout: 4000 });
      assert.match(await needs(asked.id).textContent(), /e2e agent asked/);
      app.demo.withdrawAsk(asked.id, 'Found the answer in your notes', 'e2e agent');
      await page.waitForSelector(`#needs [data-ask="${asked.id}"]`, { state: 'detached', timeout: 4000 });
      const again = app.demo.askOwner(target.id, { kind: 'choice', question: 'Which fuel card?', options: [{ id: 'a', label: 'The first' }, { id: 'b', label: 'The second' }] }, 'e2e agent');
      await page.waitForSelector(`#needs [data-needs-group="choice"] [data-ask="${again.id}"]`, { timeout: 4000 });
      await api('PATCH', `/tasks/${target.id}`, { status: 'done' });
      await page.waitForSelector(`#needs [data-ask="${again.id}"]`, { state: 'detached', timeout: 4000 });
    });
    await check('Needs you: the category switch narrows it and says what is in the other list', async () => {
      await api('POST', '/reset');
      await page.reload();
      await page.waitForSelector('#needs [data-ask]');
      const all = await asks();
      const list = await tasks();
      const personal = all.filter((ask) => list.find((t) => t.id === ask.task_id).category === 'Personal').map((ask) => ask.id);
      assert.ok(personal.length > 0 && personal.length < all.length, 'the sample list has questions in both lists');
      await page.click('[data-filter]:has-text("Personal")');
      await page.waitForFunction((count) => document.querySelectorAll('#needs [data-ask]').length === count, personal.length);
      assert.deepEqual((await page.locator('#needs [data-ask]').evaluateAll((nodes) => nodes.map((n) => Number(n.dataset.ask)))).sort((a, b) => a - b), personal);
      assert.match(await page.locator('#needs .needs-else').textContent(), new RegExp(`And ${all.length - personal.length} more in your other list\\.`));
      await page.click('#needs [data-needs-all]');
      await page.waitForFunction((count) => document.querySelectorAll('#needs [data-ask]').length === count, all.length);
      assert.equal(await page.locator('#filter [data-filter="all"].is-on').count(), 1);
    });
    await check('Needs you: folds down to its heading, stays folded on the next visit, and is gone when nothing needs you', async () => {
      await page.click('#needs [data-needs-toggle]');
      await page.waitForSelector('#needs [data-ask]', { state: 'detached' });
      assert.equal(await page.locator('#needs .needs-count').textContent(), '5', 'the heading still says how many');
      await page.reload();
      await page.waitForSelector('[data-task]');
      await page.waitForSelector('#needs .needs.is-collapsed');
      assert.equal(await page.locator('#needs [data-ask]').count(), 0);
      await page.click('#needs [data-needs-toggle]');
      await page.waitForSelector('#needs [data-ask]');
      for (const ask of await asks()) app.demo.withdrawAsk(ask.id, 'No longer needed', 'e2e agent');
      await page.waitForSelector('#needs .needs', { state: 'detached', timeout: 4000 });
      assert.equal((await page.locator('#needs').boundingBox()), null, 'it takes no room at all');
      assert.equal(await page.locator('#view [data-task]:has-text("Needs you")').count(), 0);
    });
    // ---- whose tasks: Mine / Agents / All ----
    {
      await api('POST', '/reset');
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 3200 }, timezoneId: 'America/Los_Angeles' });
      const p = await ctx.newPage();
      const pageErrors = [];
      p.on('pageerror', (e) => pageErrors.push(String(e)));
      const byId = (a, b) => a - b;
      // What the list shows under its open headings (Someday starts folded), and what it should.
      const shown = async () => (await p.locator('#view [data-drop] [data-task]').evaluateAll((nodes) => nodes.map((n) => Number(n.dataset.task)))).sort(byId);
      const listed = async (keep) => (await tasks()).filter((t) => t.status === 'open' && !t.held && t.effective_urgency !== 'someday' && keep(t)).map((t) => t.id).sort(byId);
      const showing = async (keep) => { const want = await listed(keep); await p.waitForFunction((ids) => JSON.stringify([...document.querySelectorAll('#view [data-drop] [data-task]')].map((n) => Number(n.dataset.task)).sort((a, b) => a - b)) === JSON.stringify(ids), want, { timeout: 4000 }).catch(() => {}); assert.deepEqual(await shown(), want); return want; };
      const mineOnly = (t) => t.owner === 'me';
      const theirsOnly = (t) => t.owner === 'agent';
      await check('whose tasks: a first visit shows your own; the agents\' tasks are one tap away, and the choice is remembered', async () => {
        await p.goto(`${origin}/demo/duo/`);
        await p.waitForSelector('[data-task]');
        const theirs = (await tasks()).filter((t) => t.owner === 'agent' && t.status !== 'inbox').map((t) => t.id);
        assert.ok(theirs.length >= 2, 'the sample list has tasks handed to agents');
        assert.equal(await p.locator('#who [data-who="mine"].is-on[aria-pressed="true"]').count(), 1);
        assert.equal(await p.locator('#who-line').isVisible(), false, 'a laptop has the switch in the top row only');
        const mine = await showing(mineOnly);
        assert.ok(mine.length > 0 && !mine.some((id) => theirs.includes(id)));
        assert.ok(!theirs.includes(Number(await p.locator('#pane .hero').getAttribute('data-task'))), 'the next task is one of yours');
        assert.equal((await p.locator('#who [data-who="agents"] .badge').textContent()).trim(), String(theirs.length), 'the switch says how many agents have');
        // Whatever agents need from you is still there, including a question on a task of theirs.
        const tire = await askAbout('Which tire quote');
        assert.ok(theirs.includes(tire.task_id));
        assert.equal(await p.locator('#needs [data-ask]').count(), (await asks()).length);
        assert.equal(await p.locator(`#needs [data-ask="${tire.id}"]`).count(), 1);
        // The Inbox is yours to sort whoever will do the work, so it does not change.
        const inboxCount = (await tasks()).filter((t) => t.status === 'inbox').length;
        assert.equal((await p.locator('#tabs [data-tab="inbox"] .badge').textContent()).trim(), String(inboxCount));

        await p.click('#who [data-who="agents"]');
        const agents = await showing(theirsOnly);
        assert.ok(agents.length > 0 && agents.every((id) => theirs.includes(id)));
        assert.ok(theirs.includes(Number(await p.locator('#pane .hero').getAttribute('data-task'))));
        assert.equal((await p.locator('#tabs [data-tab="inbox"] .badge').textContent()).trim(), String(inboxCount));
        await p.reload();
        await p.waitForSelector('[data-task]');
        assert.equal(await p.locator('#who [data-who="agents"].is-on').count(), 1, 'remembered on the next visit');
        await showing(theirsOnly);
        await p.click('#who [data-who="all"]');
        const all = await showing(() => true);
        assert.deepEqual(all, [...mine, ...agents].sort(byId));
      });
      await check('whose tasks: one added while the agents\' tasks are showing is theirs, and the add bar says so first', async () => {
        await p.click('#who [data-who="agents"]');
        await p.fill('#add-input', 'Price the trailer hitch');
        await p.click('[data-add-cat="Work"]');
        await p.click('[data-add-group="soon"]');
        assert.match(await p.locator('#add-where').textContent(), /^Goes to Soon in Work, for an agent to do\./);
        await p.keyboard.press('Enter');
        await p.waitForSelector('#view [data-drop="soon"] [data-task]:has-text("Price the trailer hitch")');
        const added = await byTitle('Price the trailer hitch');
        assert.deepEqual([added.owner, added.status, added.urgency], ['agent', 'open', 'soon']);
        await p.locator('#add-input').blur();
        await p.click('#who [data-who="mine"]');
        await p.waitForSelector('#view [data-task]:has-text("Price the trailer hitch")', { state: 'detached' });
        await p.fill('#add-input', 'Call the hitch shop myself');
        assert.match(await p.locator('#add-where').textContent(), /^Goes to Soon in Work\./);
        await p.keyboard.press('Enter');
        await p.waitForSelector('#view [data-drop="soon"] [data-task]:has-text("Call the hitch shop myself")');
        assert.equal((await byTitle('Call the hitch shop myself')).owner, 'me');
        await p.locator('#add-input').blur();
      });
      await check('whose tasks: handing a task over in the editor takes it off your list and says where it went', async () => {
        await p.waitForSelector('.toast', { state: 'detached', timeout: 8000 }).catch(() => {});
        const mine = await byTitle('Call the hitch shop myself');
        const badge = Number((await p.locator('#who [data-who="agents"] .badge').textContent()).trim());
        await p.locator(`#view [data-drop] [data-task="${mine.id}"] [data-act="open"]`).first().click();
        await p.waitForSelector('.sheet-wrap.is-in');
        await p.click('.sheet [data-set="owner"][data-value="agent"]');
        await p.waitForSelector('.toast:has-text("Handed to an agent. It is under Agents now.")');
        await p.keyboard.press('Escape');
        await p.waitForSelector('.sheet-wrap', { state: 'detached' });
        await p.waitForSelector(`#view [data-task="${mine.id}"]`, { state: 'detached' });
        assert.equal((await task(mine.id)).owner, 'agent');
        assert.equal(Number((await p.locator('#who [data-who="agents"] .badge').textContent()).trim()), badge + 1);
        // And back again, from the agents' side.
        await p.click('#who [data-who="agents"]');
        await p.locator(`#view [data-drop] [data-task="${mine.id}"] [data-act="open"]`).first().click();
        await p.waitForSelector('.sheet-wrap.is-in');
        await p.click('.sheet [data-set="owner"][data-value="me"]');
        await p.waitForSelector('.toast:has-text("Yours again. It is under Mine now.")');
        await p.keyboard.press('Escape');
        await p.waitForSelector(`#view [data-task="${mine.id}"]`, { state: 'detached' });
        assert.equal((await task(mine.id)).owner, 'me');
        // Where everything shows, a task that changes hands stays put, so there is nothing to say.
        await p.click('#who [data-who="all"]');
        await p.waitForSelector('.toast', { state: 'detached', timeout: 8000 }).catch(() => {});
        await p.locator(`#view [data-drop] [data-task="${mine.id}"] [data-act="open"]`).first().click();
        await p.waitForSelector('.sheet-wrap.is-in');
        await p.click('.sheet [data-set="owner"][data-value="agent"]');
        await p.waitForSelector('.sheet [data-set="owner"][data-value="agent"].is-on');
        await p.waitForTimeout(300);
        assert.equal(await p.locator('.toast').count(), 0);
        await p.keyboard.press('Escape');
        await p.waitForSelector('.sheet-wrap', { state: 'detached' });
        assert.equal(await p.locator(`#view [data-task="${mine.id}"]`).count() > 0, true);
      });
      await check('whose tasks: with nothing of that kind the list says so, and moving a task to the top puts it above the ones showing', async () => {
        // Move the last of yours in Soon to the top while an agent's task, not showing, heads the group.
        await p.click('#who [data-who="mine"]');
        const soon = async () => (await tasks()).filter((t) => t.status === 'open' && !t.held && t.effective_urgency === 'soon');
        const before = (await soon()).filter(mineOnly).map((t) => t.id);
        await p.waitForSelector(`#view [data-drop="soon"] [data-task="${before.at(-1)}"]`);
        await p.locator(`#view [data-drop="soon"] [data-task="${before.at(-1)}"] [data-act="urgency"]`).click();
        await p.click('.menu button:has-text("Top of Soon")');
        await p.waitForFunction((id) => Number(document.querySelector('#view [data-drop="soon"] [data-task]')?.dataset.task) === id, before.at(-1));
        assert.deepEqual((await soon()).filter(mineOnly).map((t) => t.id), [before.at(-1), ...before.slice(0, -1)], 'your own order is what changed');
        assert.deepEqual((await soon()).filter(theirsOnly).map((t) => t.id).sort(byId), (await tasks()).filter((t) => theirsOnly(t) && t.status === 'open' && t.effective_urgency === 'soon').map((t) => t.id).sort(byId));
        // Take everything back from the agents: their side then says it is empty, in plain words.
        for (const t of (await tasks()).filter((other) => other.owner === 'agent')) await api('PATCH', `/tasks/${t.id}`, { owner: 'me' });
        await p.click('#who [data-who="agents"]');
        await p.waitForSelector('#view .blank:has-text("Nothing with agents")');
        assert.equal(await p.locator('#who [data-who="agents"] .badge').count(), 0);
        assert.deepEqual(pageErrors, []);
      });
      await ctx.close();
    }

    await check('Focus tab: the card shows the next task, Done completes it and the next one appears', async () => {
      await api('POST', '/reset');
      await page.click('#tabs [data-tab="list"]');
      const expected = (await api('GET', '/next')).task;
      await page.waitForSelector(`#pane .hero[data-task="${expected.id}"]`);
      assert.equal(await page.locator('#tabs [data-tab="focus"]').count(), 0, 'a laptop has no Focus tab: the card is always there');
      assert.ok(await page.locator('#view [data-drop="later"]').count(), 'the full list should sit beside the card on a wide screen');
      await page.click('.hero [data-hero="done"]');
      await page.waitForSelector('.toast button');
      assert.equal((await task(expected.id)).status, 'done');
      const following = (await api('GET', '/next')).task;
      await page.waitForSelector(`.hero[data-task="${following.id}"]`);
      await page.click('.toast button'); // undo
      await page.waitForSelector(`.hero[data-task="${expected.id}"]`);
    });
    await check('Focus tab: Not now can skip a task or move it out of the way', async () => {
      const first = await page.locator('.hero').getAttribute('data-task');
      await page.click('.hero [data-hero="defer"]');
      await page.click('.menu button:has-text("Skip for now")');
      await page.waitForFunction((id) => document.querySelector('.hero')?.dataset.task !== id, first);
      assert.equal((await task(first)).status, 'open', 'skipping must not change the task');
      // Find a task that is not due, so it can be moved to Later.
      for (let i = 0; i < 8; i += 1) {
        const id = await page.locator('.hero').getAttribute('data-task');
        await page.click('.hero [data-hero="defer"]');
        if (await page.locator('.menu button:has-text("Move to Later")').count()) {
          await page.click('.menu button:has-text("Move to Later")');
          await page.waitForFunction((x) => document.querySelector('.hero')?.dataset.task !== x, id);
          // The card moves on at once, ahead of the server's answer; the server has it a moment later.
          for (let tries = 0; tries < 40 && (await task(id)).urgency !== 'later'; tries += 1) await page.waitForTimeout(50);
          assert.equal((await task(id)).urgency, 'later');
          return;
        }
        await page.click('.menu button:has-text("Skip for now")');
        // Wait for the card to show the next task, so the next press is on the task just read.
        await page.waitForFunction((x) => document.querySelector('.hero')?.dataset.task !== x, id, { timeout: 3000 }).catch(() => {});
        await settle(page);
      }
      assert.fail('no task offered a move');
    });
    await check('laptop: nothing moves when switching tabs, and the card stays put', async () => {
      const where = () => page.evaluate(() => Object.fromEntries(['#date', '#filter', '#tabs button', '#more', '#pane .hero', '.add-row'].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return [s, `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)}`]; })));
      await page.click('#tabs [data-tab="list"]');
      await page.waitForTimeout(500);
      await page.evaluate(() => window.scrollTo(0, 0));
      const base = await where();
      for (const tabName of ['inbox', 'waiting', 'done', 'list']) {
        await page.click(`#tabs [data-tab="${tabName}"]`);
        await page.waitForTimeout(500);
        assert.deepEqual(await where(), base, `layout moved on the ${tabName} tab`);
      }
      const row = page.locator(taskIn('now'));
      await row.locator('[data-act="open"]').first().click();
      await page.waitForSelector('.sheet-wrap.is-in');
      assert.deepEqual(await where(), base, 'layout moved when a task was opened');
      await page.keyboard.press('Escape');
      await page.waitForSelector('.sheet-wrap', { state: 'detached' });
    });
    await check('adding: the task goes where the chips say, and the choice is remembered', async () => {
      await page.click('[data-filter="all"]');
      await page.fill('#add-input', 'Buy a birthday card');
      await page.waitForSelector('.add-tray.is-open');
      await page.click('[data-add-cat="Personal"]');
      await page.click('[data-add-group="now"]');
      assert.match(await page.locator('#add-where').textContent(), /^Goes to Now in Personal\./);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'add-input', 'choosing a chip must not take the cursor out of the text box');
      await page.keyboard.press('Enter');
      await page.waitForSelector('.toast:has-text("Added to Now")');
      let added = await byTitle('Buy a birthday card');
      assert.deepEqual([added.status, added.category, added.urgency], ['open', 'Personal', 'now']);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'add-input', 'the text box stays ready for the next task');

      // The same choices apply to the next one without touching the chips.
      await page.keyboard.type('Wrap the present');
      await page.click('.add-btn');
      await page.waitForFunction(() => document.querySelector('#add-input').value === '');
      await page.waitForTimeout(250);
      added = await byTitle('Wrap the present');
      assert.deepEqual([added.status, added.category, added.urgency], ['open', 'Personal', 'now']);

      // Inbox is a deliberate choice, and still files under the chosen list.
      await page.keyboard.type('Decide later');
      await page.click('[data-add-group=""]');
      assert.match(await page.locator('#add-where').textContent(), /Goes to the Inbox under Personal/);
      await page.keyboard.press('Enter');
      await page.waitForTimeout(250);
      added = await byTitle('Decide later');
      assert.deepEqual([added.status, added.category, added.urgency], ['inbox', 'Personal', null]);

      await page.reload();
      await page.waitForSelector('[data-task]');
      await page.focus('#add-input');
      await page.waitForSelector('[data-add-cat="Personal"].is-on');
      await page.waitForSelector('[data-add-group=""].is-on');
      await page.click('[data-add-cat="Work"]');
      await page.click('[data-add-group="soon"]');
      await page.keyboard.press('Escape');
      await page.waitForSelector('.add-tray:not(.is-open)');
    });
    await check('adding while looking at one list files it in that list', async () => {
      await page.click('#filter [data-filter]:has-text("Personal")');
      await page.fill('#add-input', 'Water the plants');
      await page.waitForSelector('[data-add-cat="Personal"].is-on');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(250);
      const added = await byTitle('Water the plants');
      assert.deepEqual([added.status, added.category, added.urgency], ['open', 'Personal', 'soon']);
      await page.click('[data-filter="all"]');
      await page.keyboard.press('Escape');
    });
    await check('motion: tab changes, completing, folding and the editor all animate, with no glitches reported', async () => {
      const warnings = [];
      const onConsole = (m) => { if (/view.?transition|duplicate/i.test(m.text())) warnings.push(m.text()); };
      page.on('console', onConsole);
      const moving = () => page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').map((a) => a.effect?.pseudoElement || a.animationName || a.transitionProperty || 'css'));
      const sample = async (label, act, expectPseudo, after = 130) => {
        await page.waitForTimeout(450);
        await act();
        await page.waitForTimeout(after);
        const running = await moving();
        assert.ok(running.length > 0, `${label}: nothing was animating`);
        if (expectPseudo) assert.ok(running.some((name) => String(name).startsWith('::view-transition')), `${label}: the change was not animated as a move (${running.slice(0, 4)})`);
      };
      await page.click('#tabs [data-tab="list"]');
      await sample('switching tab', () => page.click('#tabs [data-tab="inbox"]'), true);
      await sample('switching back', () => page.click('#tabs [data-tab="list"]'), true);
      await sample('folding a group', () => page.click('[data-toggle="later"]'), true);
      await sample('unfolding a group', () => page.click('[data-toggle="later"]'), true);
      await sample('switching list', () => page.click('#filter [data-filter]:has-text("Work")'), true);
      await sample('switching back to both', () => page.click('[data-filter="all"]'), true);
      await sample('opening the menu', () => page.click('#more'), false, 40);
      await sample('closing the menu', () => page.keyboard.press('Escape'), false, 30);
      await sample('opening a task', () => page.locator(taskIn('now')).locator('[data-act="open"]').first().click(), false);
      await sample('closing a task', () => page.keyboard.press('Escape'), false);
      await page.waitForSelector('.sheet-wrap', { state: 'detached' });
      page.off('console', onConsole);
      assert.deepEqual(warnings, []);
    });
    await check('ticking several in a row: rows stay put while you tick, then leave together with one Undo', async () => {
      await api('POST', '/reset');
      await page.click('#tabs [data-tab="list"]');
      await page.waitForSelector('.toast', { state: 'detached', timeout: 8000 }).catch(() => {});
      await settle(page);
      const rows = page.locator('[data-drop="soon"] [data-task]');
      const ids = await rows.evaluateAll((nodes) => nodes.slice(0, 3).map((n) => n.dataset.task));
      const spot = async (id) => { const b = await page.locator(`#view [data-task="${id}"] [data-act="complete"]`).boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
      const spots = [await spot(ids[0]), await spot(ids[1]), await spot(ids[2])];
      // Raw clicks at the positions seen at the start: if the list moved, these would hit the wrong rows.
      await page.mouse.click(...spots[0]);
      await page.waitForTimeout(220);
      await page.mouse.click(...spots[1]);
      await page.waitForTimeout(220);
      await page.mouse.click(...spots[2]);
      await page.waitForTimeout(150);
      assert.deepEqual(await rows.evaluateAll((nodes) => nodes.slice(0, 3).map((n) => `${n.dataset.task}:${n.classList.contains('is-completing')}`)), ids.map((id) => `${id}:true`), 'ticked rows should stay in place, shown ticked');
      for (const id of ids) assert.equal((await task(id)).status, 'done', 'each tick is saved straight away');
      // Change your mind about the middle one before they leave.
      await page.mouse.click(...spots[1]);
      await page.waitForSelector('.toast:has-text("Completed 2 tasks")', { timeout: 5000 });
      assert.equal((await task(ids[1])).status, 'open');
      assert.equal(await page.locator(`#view [data-task="${ids[0]}"]`).count(), 0);
      assert.equal(await page.locator(`#view [data-task="${ids[1]}"]`).count(), 1);
      await page.click('.toast button');
      await page.waitForSelector(`#view [data-task="${ids[2]}"]`);
      await page.waitForTimeout(300);
      assert.deepEqual(await Promise.all(ids.map(async (id) => (await task(id)).status)), ['open', 'open', 'open']);
    });
    await check('a tap while the list is moving is never applied to the wrong task', async () => {
      await settle(page);
      const before = JSON.stringify((await tasks('all')).map((t) => [t.id, t.status]));
      const row = page.locator('[data-drop="soon"] [data-task]').first();
      const box = await row.locator('[data-act="complete"]').boundingBox();
      await page.click('[data-toggle="now"]'); // folding Now slides everything below it upwards
      await page.waitForTimeout(120);
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2); // where that tick box used to be
      await page.waitForTimeout(1500);
      assert.equal(JSON.stringify((await tasks('all')).map((t) => [t.id, t.status])), before, 'a different task was changed');
      assert.equal(await page.locator('.sheet-wrap').count(), 0);
      await page.click('[data-toggle="now"]');
      await settle(page);
    });
    await check('a tap during an animation still works when nothing moved under it', async () => {
      await page.click('[data-toggle="someday"]'); // changes a group far below; rows above stay put
      // The browser takes a moment to set the animation up, longer on a tall page: wait for it to be under way.
      const moving = await page.waitForFunction(() => document.getAnimations().some((a) => String(a.effect?.pseudoElement).startsWith('::view-transition')), null, { polling: 'raf', timeout: 2000 }).then(() => true, () => false);
      assert.ok(moving, 'expected an animation to be running');
      const row = page.locator('[data-drop="now"] [data-task]').first();
      const id = await row.getAttribute('data-task');
      const box = await row.locator('.task-title').boundingBox();
      await page.mouse.click(box.x + 40, box.y + box.height / 2);
      await page.waitForSelector('.sheet-wrap.is-in', { timeout: 3000 });
      assert.equal((await page.locator('.sheet .sheet-ref').textContent()).trim(), `T-${id}`);
      await page.keyboard.press('Escape');
      await page.waitForSelector('.sheet-wrap', { state: 'detached' });
      await page.click('[data-toggle="someday"]');
      await settle(page);
    });
    await check('the editor opens at once, even when the server is slow to send the history', async () => {
      await settle(page);
      // The server takes 1.5 seconds to answer; the editor must not wait for it.
      await page.route('**/demo/api/tasks/*', async (route) => { if (route.request().method() === 'GET') await new Promise((done) => setTimeout(done, 1500)); await route.continue(); });
      try {
        const row = page.locator(taskIn('now'));
        const title = (await row.locator('.task-title').textContent()).trim();
        const started = Date.now();
        await row.locator('[data-act="open"]').first().click();
        await page.waitForSelector('.sheet-wrap.is-in');
        const elapsed = Date.now() - started;
        assert.ok(elapsed < 1000, `took ${elapsed}ms to appear, so it waited for the server`);
        assert.equal(await page.locator('.sheet-title').inputValue(), title);
        await page.waitForSelector('.activity-loading');
        await page.waitForSelector('.activity li:has-text("added this task")', { timeout: 6000 });
      } finally {
        await page.unroute('**/demo/api/tasks/*');
        await page.keyboard.press('Escape');
        await page.waitForSelector('.sheet-wrap', { state: 'detached' });
      }
    });
    await check('theme: the ⋯ menu switches the color scheme, and the choice is remembered', async () => {
      await page.click('#more');
      await page.click('.menu button:has-text("Theme")');
      await page.waitForSelector('.theme-option');
      assert.equal(await page.locator('.theme-option').count(), 5);
      await page.click('.theme-option[data-theme-id="daylight"]');
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'daylight');
      await settle(page);
      assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(244, 246, 251)');
      assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.btn-primary, .add-btn')).backgroundColor), 'rgb(47, 111, 237)');
      await page.waitForSelector('.theme-option[data-theme-id="daylight"].is-on');
      await page.click('.theme-option[data-theme-id="night"]');
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'night');
      await settle(page);
      assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(15, 18, 24)');
      await page.keyboard.press('Escape');
      await page.waitForSelector('.dialog-wrap', { state: 'detached' });
      await page.reload();
      await page.waitForSelector('[data-task]');
      assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'night');
      assert.equal(await page.evaluate(() => document.querySelector('meta[name="theme-color"]').content), '#0f1218');
      const tasksBefore = (await tasks()).length;
      await page.evaluate(() => localStorage.setItem('todo.theme', 'paper'));
      assert.equal((await tasks()).length, tasksBefore);
      await page.reload();
      await page.waitForSelector('[data-task]');
      assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'paper');
    });
    await check('theme: every color scheme keeps text readable', async () => {
      const lum = (hex) => { const n = parseInt(hex.slice(1), 16); const c = [n >> 16, (n >> 8) & 255, n & 255].map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
      const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
      const problems = [];
      for (const theme of ['paper', 'daylight', 'sage', 'ember', 'night']) {
        const v = await page.evaluate((id) => {
          document.documentElement.dataset.theme = id;
          const style = getComputedStyle(document.documentElement);
          const get = (name) => style.getPropertyValue(name).trim();
          return { bg: get('--bg'), surface: get('--surface'), surface2: get('--surface-2'), text: get('--text'), soft: get('--text-soft'), muted: get('--muted'), accent: get('--accent'), accentText: get('--accent-text'), now: get('--u-now'), soon: get('--u-soon'), later: get('--u-later'), someday: get('--u-someday') };
        }, theme);
        for (const value of Object.values(v)) assert.match(value, /^#[0-9a-f]{6}$/i, `${theme} has a color that is not a plain hex value: "${value}"`);
        const need = [
          ['text on page', v.text, v.bg, 7], ['text on cards', v.text, v.surface, 7], ['notes on cards', v.soft, v.surface, 4.5],
          ['small print on page', v.muted, v.bg, 4.5], ['small print on cards', v.muted, v.surface, 4.5], ['small print on badges', v.muted, v.surface2, 4.5],
          ['button label', v.accentText, v.accent, 4.5], ['links on page', v.accent, v.bg, 4],
          ['Now on cards', v.now, v.surface, 4.5], ['Soon on cards', v.soon, v.surface, 4.5], ['Later on cards', v.later, v.surface, 4.5], ['Someday on cards', v.someday, v.surface, 4.5],
        ];
        for (const [what, fg, bgc, min] of need) {
          const r = ratio(fg, bgc);
          if (r < min) problems.push(`${theme}: ${what} is ${r.toFixed(2)}:1, needs ${min}:1`);
        }
      }
      await page.evaluate(() => { document.documentElement.dataset.theme = 'paper'; });
      assert.deepEqual(problems, []);
    });
    await check('timer: start it on the card, watch it count, stop it from the bar', async () => {
      await api('POST', '/reset');
      await page.click('#tabs [data-tab="list"]');
      await page.waitForSelector('#pane [data-hero="start"]');
      await settle(page);
      const id = Number(await page.locator('#pane .hero').getAttribute('data-task'));
      await page.click('#pane [data-hero="start"]');
      await page.waitForSelector('.timer-bar');
      await page.waitForSelector('#pane [data-hero="stop"]');
      await page.waitForSelector(`#view [data-task="${id}"] .m-running`);
      const first = await page.locator('.timer-clock').textContent();
      await page.waitForTimeout(1300);
      assert.notEqual(await page.locator('.timer-clock').textContent(), first, 'the clock should be counting');
      assert.equal(await page.locator('#pane [data-hero="stop"] [data-timer]').textContent(), await page.locator('.timer-clock').textContent(), 'every clock shows the same time');
      assert.equal((await api('GET', '/state')).timer.task_id, id);
      passMinutes(12);
      await page.click('[data-timer-stop]');
      await page.waitForSelector('.timer-bar', { state: 'detached' });
      await page.waitForSelector('#pane .time-total:has-text("You 12m so far")');
      const saved = await task(id);
      assert.ok(Math.abs(saved.time_you - 720) <= 6, `expected about 12 minutes, got ${saved.time_you}s`);
      await page.waitForSelector(`#view [data-task="${id}"] .m-time:has-text("12m")`);
    });
    await check('timer: starting another task moves it there, and completing a task stops it', async () => {
      await settle(page);
      const heroId = Number(await page.locator('#pane .hero').getAttribute('data-task'));
      await page.click('#pane [data-hero="start"]');
      await page.waitForSelector('.timer-bar');
      passMinutes(5);
      const other = page.locator('[data-drop="soon"] [data-task]').first();
      const otherId = Number(await other.getAttribute('data-task'));
      const already = (await task(otherId)).time_you; // the sample list has time on some tasks
      await other.locator('[data-act="open"]').first().click();
      await page.waitForSelector('.sheet-wrap.is-in');
      await page.click('.sheet [data-time="start"]');
      await page.waitForSelector('.sheet [data-time="stop"]');
      assert.equal((await api('GET', '/state')).timer.task_id, otherId);
      assert.ok(Math.abs((await task(heroId)).time_you - 720 - 300) <= 8, 'the first task keeps the five minutes it was timed for');
      passMinutes(3);
      await page.click('.sheet [data-do="complete"]');
      await page.waitForSelector('.sheet-wrap', { state: 'detached' });
      await page.waitForSelector('.timer-bar', { state: 'detached' });
      assert.equal((await api('GET', '/state')).timer, null);
      const done = await task(otherId);
      assert.equal(done.status, 'done');
      assert.ok(Math.abs(done.time_you - already - 180) <= 6, `expected about 3 minutes more, got ${done.time_you - already}s`);
      await page.waitForSelector('.toast', { state: 'detached', timeout: 8000 }).catch(() => {});
    });
    await check('time: add, change and delete an entry by hand in the editor', async () => {
      await settle(page);
      const row = page.locator('[data-drop="later"] [data-task]').first();
      const id = Number(await row.getAttribute('data-task'));
      await row.locator('[data-act="open"]').first().click();
      await page.waitForSelector('.sheet-wrap.is-in');
      await page.fill('.time-add input[name="minutes"]', '25');
      await page.fill('.time-add input[name="note"]', 'Read the brochure');
      await page.click('.time-add button');
      await page.waitForSelector('.time-list li:has-text("25m")');
      assert.match(await page.locator('.sheet .time-total').textContent(), /You 25m/);
      assert.match(await page.locator('.time-list li').textContent(), /Read the brochure/);
      await page.click('.time-list [data-time="edit"]');
      await page.fill('.time-edit input[name="minutes"]', '40');
      await page.click('.time-edit button[type="submit"]');
      await page.waitForSelector('.time-list li:has-text("40m")');
      assert.equal((await task(id)).time_you, 2400);
      await page.click('.time-list [data-time="edit"]');
      await page.click('.time-edit [data-time="delete"]');
      await page.waitForSelector('.time-list', { state: 'detached' });
      assert.equal((await task(id)).time_you, 0);
      await page.keyboard.press('Escape');
      await page.waitForSelector('.sheet-wrap', { state: 'detached' });
    });
    await check('time this week adds it up by day, list and task', async () => {
      await page.click('#more');
      await page.click('.menu button:has-text("Time this week")');
      await page.waitForSelector('.week-total');
      assert.match(await page.locator('.week-total').textContent(), /by you/);
      assert.equal(await page.locator('.week-days li').count(), 7);
      assert.ok((await page.locator('.week-list li').count()) >= 2);
      await page.keyboard.press('Escape');
      await page.waitForSelector('.dialog-wrap', { state: 'detached' });
    });
    await check('a timer left running stops itself at 8 hours, says so, and is easy to correct', async () => {
      await settle(page);
      const id = Number(await page.locator('#pane .hero').getAttribute('data-task'));
      const beforeTotal = (await task(id)).time_you;
      await page.click('#pane [data-hero="start"]');
      await page.waitForSelector('.timer-bar');
      passMinutes(8 * 60 + 10);
      assert.deepEqual(await app.runTimerCheck(), { nudged: 0, stopped: 0 }, 'the real list has no timer; this check is about the sample list');
      await page.waitForSelector('.review-bar', { timeout: 6000 });
      await page.waitForSelector('.timer-bar', { state: 'detached' });
      assert.equal((await task(id)).time_you, beforeTotal + 8 * 3600);
      await page.click('.review-bar button');
      await page.waitForSelector('.sheet-wrap.is-in');
      await page.waitForSelector('.time-list li.is-flagged .time-edit');
      await page.fill('.time-list li.is-flagged input[name="minutes"]', '45');
      await page.click('.time-list li.is-flagged button[type="submit"]');
      await page.waitForSelector('.review-bar', { state: 'detached' });
      assert.equal((await task(id)).time_you, beforeTotal + 45 * 60);
      assert.equal(await page.locator('.time-list li.is-flagged').count(), 0);
      await page.keyboard.press('Escape');
      await page.waitForSelector('.sheet-wrap', { state: 'detached' });
    });
    await check('notifications: turn on, change what you get, turn off (browser push service simulated)', async () => {
      const ctx = await browser.newContext({ viewport: { width: 412, height: 880 }, isMobile: true, hasTouch: true, permissions: ['notifications'] });
      // The test browser has no push service, so stand in for it; everything else is the real app and server.
      await ctx.addInitScript(() => {
        let current = null;
        const fake = { endpoint: 'https://fcm.googleapis.com/fcm/send/e2e-device', options: {}, toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/e2e-device', keys: { p256dh: 'p', auth: 'a' } }), unsubscribe: async () => { current = null; return true; } };
        // Headless browsers always report notifications as denied, so stand in for the permission too.
        Object.defineProperty(Notification, 'permission', { get: () => 'granted' });
        Notification.requestPermission = async () => 'granted';
        PushManager.prototype.getSubscription = async () => current;
        PushManager.prototype.subscribe = async () => (current = fake);
      });
      const p = await ctx.newPage();
      const pageErrors = [];
      p.on('pageerror', (e) => pageErrors.push(String(e)));
      await p.goto(`${origin}/demo/duo/`);
      await p.waitForSelector('[data-task]');
      const lookup = async () => (await (await fetch(`${origin}/api/push/lookup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: 'https://fcm.googleapis.com/fcm/send/e2e-device' }) })).json());
      await p.tap('#more');
      await p.tap('.menu button:has-text("Notifications")');
      await p.waitForSelector('[data-do="on"]');
      await p.tap('[data-do="on"]');
      await p.waitForSelector('[data-pref="agents"]');
      assert.deepEqual(await lookup(), { subscribed: true, prefs: { morning: true, agents: true, asks: true, timer: true, ready: true } });
      await p.tap('[data-pref="agents"]');
      await p.waitForSelector('.notify-message:has-text("Saved")');
      assert.deepEqual((await lookup()).prefs, { morning: true, agents: false, asks: true, timer: true, ready: true });
      // Questions from agents have a switch of their own.
      assert.equal(await p.locator('[data-pref="asks"]').isChecked(), true);
      await p.tap('[data-pref="asks"]');
      await p.waitForFunction(() => document.querySelector('[data-pref="asks"]')?.checked === false && /Saved/.test(document.querySelector('.notify-message')?.textContent ?? ''));
      assert.deepEqual((await lookup()).prefs, { morning: true, agents: false, asks: false, timer: true, ready: true });
      assert.equal(await p.locator('[data-pref="timer"]').isChecked(), true);
      assert.equal(await p.locator('[data-pref="agents"]').isChecked(), false);
      assert.equal(await p.locator('[data-pref="morning"]').isChecked(), true);
      await p.tap('[data-do="off"]');
      await p.waitForSelector('[data-do="on"]');
      assert.equal((await lookup()).subscribed, false);
      assert.deepEqual(pageErrors, []);
      await ctx.close();
    });
    await check('notifications: a browser that blocks them gets an explanation, not an error', async () => {
      await page.click('#more');
      await page.click('.menu button:has-text("Notifications")');
      await page.waitForSelector('.notify-text:has-text("blocked")');
      await page.keyboard.press('Escape');
      await page.waitForSelector('.dialog-wrap', { state: 'detached' });
    });
    await check('a link to a task, as a tapped notification uses, opens that task', async () => {
      const target = (await tasks())[0];
      await page.goto(`${origin}/demo/duo/#${target.ref}`);
      await page.waitForSelector('.sheet-wrap.is-in');
      assert.equal((await page.locator('.sheet-ref').textContent()).trim(), target.ref);
      assert.ok(!page.url().includes('#'), 'the link marker should be cleared so a reload does not reopen it');
      await page.keyboard.press('Escape');
      await page.waitForSelector('.sheet-wrap', { state: 'detached' });
    });
    await check('the tab you used last is remembered on the next visit', async () => {
      await page.click('#tabs [data-tab="waiting"]');
      await page.reload();
      await page.waitForSelector('#tabs [data-tab="waiting"].is-on');
      await page.click('#tabs [data-tab="list"]');
    });

    // ---- tasks that wait for other tasks ----
    let steps;
    const row = (id) => `#view [data-task="${id}"]`;
    await check('blocked: a step that waits for another is off the list and under Blocked, naming what it waits for', async () => {
      steps = (await api('POST', '/chains', { titles: ['E2E first step', 'E2E second step', 'E2E third step'], category: 'Work', urgency: 'later' })).tasks;
      await page.click('#tabs [data-tab="list"]');
      await page.waitForSelector(`[data-drop="later"] [data-task="${steps[0].id}"]`);
      assert.equal(await page.locator(row(steps[1].id)).count(), 0);
      assert.match(await page.locator(row(steps[0].id)).textContent(), /1 waiting for this/);
      const badge = Number(await page.locator('#tabs [data-tab="blocked"] .badge').textContent());
      assert.ok(badge >= 2, `Blocked tab should count the held steps, got ${badge}`);
      await page.click('#tabs [data-tab="blocked"]');
      await page.waitForSelector(row(steps[1].id));
      assert.match(await page.locator(`${row(steps[1].id)} .m-block`).textContent(), new RegExp(`After ${steps[0].ref} · E2E first step`));
      assert.match(await page.locator(`${row(steps[2].id)} .m-block`).textContent(), new RegExp(`After ${steps[1].ref} · E2E second step`));
      await settle(page);
    });
    await check('blocked: finishing a step brings the next one onto the list and says so; Undo holds it again', async () => {
      await page.click('#tabs [data-tab="list"]');
      await page.waitForSelector(row(steps[0].id));
      await settle(page);
      await page.click(`${row(steps[0].id)} [data-act="complete"]`);
      await page.waitForSelector('.toast:has-text("“E2E second step” is ready")');
      await page.waitForSelector(`[data-drop="later"] [data-task="${steps[1].id}"]`);
      assert.equal((await task(steps[1].id)).held, false);
      assert.equal((await task(steps[2].id)).held, true);
      await page.click('.toast button');
      await page.waitForSelector(`[data-drop="later"] [data-task="${steps[0].id}"]`);
      await page.waitForSelector(row(steps[1].id), { state: 'detached' });
      assert.equal((await task(steps[1].id)).held, true);
      await api('PATCH', `/tasks/${steps[0].id}`, { status: 'done' });
      await page.waitForSelector(`[data-drop="later"] [data-task="${steps[1].id}"]`);
      await settle(page);
    });
    await check('blocked: a due date wins. The due step stays in Now, and the step it waits for is pulled there', async () => {
      const today = (await api('GET', '/state')).today;
      await api('PATCH', `/tasks/${steps[2].id}`, { due_date: today });
      await page.waitForSelector(`[data-drop="now"] [data-task="${steps[2].id}"]`);
      await page.waitForSelector(`[data-drop="now"] [data-task="${steps[1].id}"]`);
      assert.match(await page.locator(`${row(steps[2].id)} .m-block`).textContent(), new RegExp(`Blocked by ${steps[1].ref}`));
      assert.match(await page.locator(`${row(steps[1].id)} .m-need`).textContent(), new RegExp(`Needed for ${steps[2].ref} · due today`));
      // The Focus card offers the step that can be done, never the blocked one.
      const next = (await api('GET', '/next?category=Work')).task;
      assert.notEqual(next.id, steps[2].id);
      await api('PATCH', `/tasks/${steps[2].id}`, { due_date: null });
      await page.waitForSelector(`[data-drop="later"] [data-task="${steps[1].id}"]`);
      await settle(page);
    });
    await check('blocked: the editor adds and removes what a task waits for, and adds next steps', async () => {
      const other = (await api('POST', '/tasks', { title: 'E2E other errand', category: 'Personal', urgency: 'later' })).task;
      await page.click(`${row(steps[1].id)} [data-act="open"]`);
      await page.waitForSelector('.sheet-wrap.is-in');
      await page.waitForSelector('.sheet [data-part="links"] .link-list li.is-closed:has-text("E2E first step")');
      await page.click('.sheet [data-do="link"]');
      await page.waitForSelector('.pick-wrap');
      // Escape closes the chooser only; the editor stays.
      await page.keyboard.press('Escape');
      await page.waitForSelector('.pick-wrap', { state: 'detached' });
      assert.equal(await page.locator('.sheet-wrap').count(), 1);
      await page.click('.sheet [data-do="link"]');
      await page.fill('.pick-wrap input', 'e2e');
      // Itself, what it already waits for and what waits for it cannot be chosen.
      assert.deepEqual(await page.locator('.pick-wrap [data-pick] .pick-title').allTextContents(), ['E2E other errand']);
      await page.click(`.pick-wrap [data-pick="${other.id}"]`);
      await page.waitForSelector('.sheet [data-part="links"] .link-list li:has-text("E2E other errand")');
      await page.waitForFunction(() => document.querySelector('.sheet-state')?.textContent === 'Blocked');
      assert.deepEqual((await task(steps[1].id)).blocked_by.map((b) => b.id), [steps[0].id, other.id]);
      assert.equal((await task(steps[1].id)).held, true);
      await page.click(`.sheet [data-unlink="${other.id}"]`);
      await page.waitForSelector('.sheet [data-part="links"] .link-list li:has-text("E2E other errand")', { state: 'detached' });
      assert.equal((await task(steps[1].id)).held, false);
      await page.fill('.sheet .next-form input', 'E2E fourth step > E2E fifth step');
      await page.click('.sheet .next-form button');
      await page.waitForSelector('.sheet [data-part="links"] .link-list li:has-text("E2E fourth step")');
      const fourth = await byTitle('E2E fourth step');
      const fifth = await byTitle('E2E fifth step');
      assert.deepEqual(fourth.blocked_by.map((b) => b.id), [steps[1].id]);
      assert.deepEqual(fifth.blocked_by.map((b) => b.id), [fourth.id]);
      assert.equal(fourth.category, 'Work');
      // A linked task opens in place, and one Back (here Escape) still closes the editor.
      await page.click(`.sheet [data-open-link="${fourth.id}"]`);
      await page.waitForFunction((ref) => document.querySelector('.sheet-wrap:not(.is-leaving) .sheet-ref')?.textContent === ref, fourth.ref);
      await page.keyboard.press('Escape');
      await page.waitForSelector('.sheet-wrap', { state: 'detached' });
      await settle(page);
    });
    await check('blocked: dropping a task sends what waited for it to the Inbox, and Undo puts both back', async () => {
      const fourth = await byTitle('E2E fourth step');
      await page.click(`${row(steps[1].id)} [data-act="open"]`);
      await page.waitForSelector('.sheet-wrap.is-in');
      await page.click('.sheet [data-do="drop"]');
      // Both the third step and the fourth were waiting only for this one.
      await page.waitForSelector('.toast:has-text("2 tasks are back in the Inbox to check")');
      assert.equal((await task(fourth.id)).status, 'inbox');
      assert.equal((await task(steps[2].id)).status, 'inbox');
      await page.click('.toast button');
      await page.waitForFunction(async (id) => (await (await fetch(`/demo/api/tasks/${id}`)).json()).task.status === 'open', fourth.id);
      assert.equal((await task(steps[1].id)).status, 'open');
      assert.equal((await task(fourth.id)).held, true);
      assert.equal((await task(steps[2].id)).held, true);
      await settle(page);
    });
    await check('chain: steps typed with > in the add bar go in as a chain, and the bar says so first', async () => {
      await page.fill('#add-input', 'E2E alpha > E2E beta > E2E gamma');
      await page.waitForFunction(() => /Adds 3 steps/.test(document.querySelector('#add-where').textContent));
      await page.click('[data-add-cat="Work"]');
      await page.click('[data-add-group="soon"]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('.toast:has-text("Added 3 steps as a chain")');
      const [alpha, beta, gamma] = [await byTitle('E2E alpha'), await byTitle('E2E beta'), await byTitle('E2E gamma')];
      assert.deepEqual([alpha.held, beta.held, gamma.held], [false, true, true]);
      assert.deepEqual(beta.blocked_by.map((b) => b.id), [alpha.id]);
      assert.deepEqual(gamma.blocked_by.map((b) => b.id), [beta.id]);
      assert.deepEqual([alpha.category, gamma.urgency], ['Work', 'soon']);
      await page.waitForSelector(`[data-drop="soon"] [data-task="${alpha.id}"]`);
      assert.equal(await page.locator(row(beta.id)).count(), 0);
      await page.keyboard.press('Escape');
      await settle(page);
    });
  }

  await check('no script errors after all of that', async () => assert.deepEqual(errors, []));
  await context.close();

  // ---------- phone ----------
  ({ page, context, errors } = await open(design, { phone: true, height: design === 'board' ? 880 : design === 'duo' ? 4600 : 2400 }));

  await check('phone: press, hold and drag moves a task to another group', async () => {
    await showGroups[design](page);
    if (design === 'board') { await page.tap('#lanes [data-lane="soon"]'); await page.waitForTimeout(700); }
    await settle(page);
    const row = page.locator(taskIn('soon'));
    const id = await row.getAttribute('data-task');
    const target = design === 'board' ? page.locator('#lanes [data-drop="later"]') : page.locator('[data-drop="later"]').first();
    await touchDrag(page, row, target);
    await page.waitForTimeout(300);
    assert.equal((await task(id)).urgency, 'later');
    assert.equal(await page.locator('.sheet-wrap').count(), 0, 'the drop also opened the editor');
  });

  await check('phone: press, hold and drag moves a task up inside its group', async () => {
    await api('POST', '/reset');
    await page.reload();
    await page.waitForSelector('[data-task]');
    await showGroups[design](page);
    if (design === 'board') { await page.tap('#lanes [data-lane="later"]'); await page.waitForTimeout(700); }
    await settle(page);
    const kept = async () => (await tasks()).filter((t) => t.status === 'open' && !t.held && t.effective_urgency === 'later').map((t) => t.id);
    const before = await kept();
    await page.locator(`[data-drop="later"] [data-task="${before.at(-1)}"]`).scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
    await touchDrag(page, page.locator(`[data-drop="later"] [data-task="${before.at(-1)}"]`), page.locator(`[data-drop="later"] [data-task="${before[0]}"]`), { top: true });
    await page.waitForTimeout(350);
    const moved = [before.at(-1), ...before.slice(0, -1)];
    assert.deepEqual(await kept(), moved);
    assert.deepEqual(await page.locator('[data-drop="later"] [data-task]').evaluateAll((nodes) => nodes.map((n) => Number(n.dataset.task))), moved);
    assert.equal(await page.locator('.sheet-wrap').count(), 0, 'the drop also opened the editor');
  });

  if (design === 'duo') {
    await check('phone: Needs you leads the Focus and List tabs, its cards fit the screen, and a tap answers', async () => {
      await api('POST', '/reset');
      await page.reload();
      await page.waitForSelector('[data-task]');
      await page.tap('#tabs [data-tab="focus"]');
      await page.waitForSelector('#needs [data-ask]');
      const width = page.viewportSize().width;
      const needs = await page.locator('#needs').boundingBox();
      const hero = await page.locator('#view .hero').boundingBox();
      assert.ok(needs.y + needs.height <= hero.y + 1, 'the cards come before the next task');
      for (const box of await page.locator('#needs .ask, #needs .ask-option, #needs .ask-own .input').evaluateAll((nodes) => nodes.map((n) => { const r = n.getBoundingClientRect(); return [r.left, r.right]; }))) {
        assert.ok(box[0] >= 0 && box[1] <= width, `a card or a button runs off the screen: ${box}`);
      }
      // Buttons big enough for a thumb.
      for (const height of await page.locator('#needs .ask-option').evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect().height))) assert.ok(height >= 44, `a choice is only ${height}px tall`);
      const ask = await askAbout('Fill in the registration renewal');
      await page.tap(`#needs [data-ask="${ask.id}"] [data-ask-option="go"]`);
      await page.waitForSelector(`#needs [data-ask="${ask.id}"].is-answered [data-ask-undo]`);
      assert.equal((await askAbout('Fill in the registration renewal')).answer.option, 'go');
      await page.tap(`#needs [data-ask="${ask.id}"] [data-ask-undo]`);
      await page.waitForSelector(`#needs [data-ask="${ask.id}"]:not(.is-answered)`);
      assert.equal((await askAbout('Fill in the registration renewal')).status, 'open');
      // The task behind a card is one tap away.
      await page.tap(`#needs [data-ask="${ask.id}"] .ask-task`);
      await page.waitForSelector(`.sheet-wrap.is-in .sheet [data-ask="${ask.id}"]`);
      await page.goBack();
      await page.waitForSelector('.sheet-wrap', { state: 'detached' });
      await page.tap('#tabs [data-tab="list"]');
      await page.waitForSelector('[data-drop="soon"]');
      assert.equal(await page.locator('#needs [data-ask]').count(), 5);
      // The other tabs are for sorting and looking back, so the cards stay out of the way there.
      await page.tap('#tabs [data-tab="inbox"]');
      await page.waitForSelector('#needs [data-ask]', { state: 'detached' });
      await page.tap('#tabs [data-tab="list"]');
      await page.waitForSelector('#needs [data-ask]');
    });
    await check('phone: the Mine / Agents / All switch has a line of its own above the list, and fits', async () => {
      await api('POST', '/reset');
      const ctx = await browser.newContext({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, timezoneId: 'America/Los_Angeles' });
      const p = await ctx.newPage();
      await p.goto(`${origin}/demo/duo/`);
      await p.waitForSelector('[data-task]');
      assert.equal(await p.locator('#who').isVisible(), false, 'the top row is left to the date and the category switch');
      assert.equal(await p.locator('#who-line [data-who="mine"].is-on').count(), 1);
      const line = await p.locator('#who-line').boundingBox();
      const needs = await p.locator('#needs').boundingBox();
      assert.ok(line.y + line.height <= needs.y + 1, 'it comes before the questions and the list');
      for (const box of await p.locator('#who-line button').evaluateAll((nodes) => nodes.map((n) => { const r = n.getBoundingClientRect(); return [r.left, r.right, r.height]; }))) {
        assert.ok(box[0] >= 0 && box[1] <= 360, `a button runs off the screen: ${box}`);
        assert.ok(box[2] >= 36, `a button is only ${box[2]}px tall`);
      }
      assert.ok((await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)) <= 1, 'nothing spills past the screen edge');
      const theirs = (await tasks()).filter((t) => t.owner === 'agent' && t.status === 'open' && !t.held && (t.effective_urgency === 'now' || t.effective_urgency === 'soon')).map((t) => t.id);
      assert.ok(!theirs.includes(Number(await p.locator('#view .hero').getAttribute('data-task'))));
      await p.tap('#who-line [data-who="agents"]');
      await p.waitForFunction((ids) => ids.includes(Number(document.querySelector('#view .hero')?.dataset.task)), theirs);
      assert.equal(await p.locator('#who-line [data-who="agents"].is-on').count(), 1);
      // It is there on every tab, since it narrows every tab.
      await p.tap('#tabs [data-tab="waiting"]');
      await p.waitForSelector('#tabs [data-tab="waiting"].is-on');
      assert.equal(await p.locator('#who-line').isVisible(), true);
      await ctx.close();
    });
    // ---- the PIN on locked questions, at phone size ----
    {
      await api('POST', '/reset');
      const ctx = await browser.newContext({ viewport: { width: 412, height: 880 }, isMobile: true, hasTouch: true, timezoneId: 'America/Los_Angeles' });
      await ctx.addInitScript(() => localStorage.setItem('duo.who', 'all'));
      const p = await ctx.newPage();
      const pageErrors = [];
      p.on('pageerror', (e) => pageErrors.push(String(e)));
      await p.goto(`${origin}/demo/duo/`);
      await p.waitForSelector('#needs [data-ask]');
      const locked = async () => askAbout('Send the signed renewal');
      const lockNow = async () => (await api('GET', '/state')).lock;
      const cardOf = (id) => p.locator(`#needs [data-ask="${id}"]`);
      const tryPin = async (id, digits) => {
        await cardOf(id).locator('[data-ask-pin]').fill(digits);
        await cardOf(id).locator('.ask-option.is-main').tap();
      };
      // Everything this device has kept: its settings, and its copy of the list and waiting changes.
      const keptOnDevice = () => p.evaluate(async () => {
        let text = JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage });
        for (const { name } of await indexedDB.databases()) {
          const db = await new Promise((done, fail) => { const request = indexedDB.open(name); request.onsuccess = () => done(request.result); request.onerror = () => fail(request.error); });
          for (const store of db.objectStoreNames) {
            text += JSON.stringify(await new Promise((done) => { const request = db.transaction(store).objectStore(store).getAll(); request.onsuccess = () => done(request.result); }));
          }
          db.close();
        }
        return text;
      });

      await check('phone: a locked card has a PIN box above its main button; a wrong PIN is counted, the right one answers', async () => {
        const ask = await locked();
        const card = cardOf(ask.id);
        await card.scrollIntoViewIfNeeded();
        const pin = card.locator('[data-ask-pin]');
        const box = await pin.boundingBox();
        const main = await card.locator('.ask-option.is-main').boundingBox();
        assert.ok(box.height >= 44, `the PIN box is only ${box.height}px tall`);
        assert.ok(box.x >= 0 && box.x + box.width <= 412 && main.x + main.width <= 412, 'it fits the screen');
        assert.ok(box.y + box.height <= main.y, 'the PIN comes before the button it goes with');
        assert.equal(await pin.getAttribute('inputmode'), 'numeric', 'the phone offers its number pad');
        assert.equal(await pin.getAttribute('autocomplete'), 'off');
        assert.match(await card.textContent(), /On this sample list the PIN is 246810\./);
        assert.ok((await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)) <= 1, 'nothing spills past the screen edge');

        await card.locator('.ask-option.is-main').tap();
        await p.waitForSelector('.toast:has-text("Type your 6-digit PIN, then choose.")');
        assert.deepEqual([(await locked()).status, (await lockNow()).tries_left], ['open', 5], 'nothing was sent');
        // Only digits go in, six at most, and they show as dots.
        await pin.tap();
        await pin.pressSequentially('1a3 5-7b9.04');
        assert.equal(await pin.inputValue(), '135790');
        assert.equal(await pin.evaluate((node) => getComputedStyle(node).webkitTextSecurity), 'disc');
        await card.locator('.ask-option.is-main').tap();
        await p.waitForSelector('.toast:has-text("That PIN is not right. 4 tries left before locked questions pause for 15 minutes.")');
        await p.waitForSelector(`#needs [data-ask="${ask.id}"] .ask-pin-tries:has-text("4 tries left before locked questions pause for 15 minutes.")`);
        assert.equal(await pin.inputValue(), '', 'the PIN is typed again each time');
        assert.equal((await locked()).status, 'open');

        await tryPin(ask.id, '246810');
        await p.waitForSelector(`#needs [data-ask="${ask.id}"].is-answered [data-ask-undo]`);
        assert.match(await card.textContent(), /Answered: Send it · PIN checked/);
        assert.equal((await locked()).answer.verified, true);
        // Taking it back needs no PIN; answering again does.
        await card.locator('[data-ask-undo]').tap();
        await p.waitForSelector(`#needs [data-ask="${ask.id}"] [data-ask-pin]`);
        assert.equal(await card.locator('[data-ask-pin]').inputValue(), '');
        assert.deepEqual([(await locked()).status, (await locked()).answer], ['open', null]);
      });

      await check('phone: with no PIN set, the locked card offers to set one, and the PIN is set from there', async () => {
        const ask = await locked();
        const card = cardOf(ask.id);
        // As after the reset command has been run on the machine.
        app.demo.clearLock();
        app.demo.emit();
        await p.waitForSelector(`#needs [data-ask="${ask.id}"] [data-ask-setpin]`);
        assert.match(await card.locator('.ask-lock').textContent(), /This question is locked\. Answering it needs a PIN, and none is set yet\./);
        assert.equal(await card.locator('[data-ask-setpin]').textContent(), 'Set a PIN to answer locked questions');
        assert.equal(await card.locator('[data-ask-option]:not(:disabled), .ask-own :not(:disabled), [data-ask-pin]').count(), 0, 'until then nothing on it can be pressed');
        await card.locator('[data-ask-setpin]').tap();
        await p.waitForSelector('.dialog-pin');
        const dialog = p.locator('.dialog-pin');
        assert.match(await dialog.textContent(), /Some questions from agents are locked.*typed each time.*cannot be reset from the app.*node src\/reset-pin\.js/s);
        assert.equal(await dialog.locator('.pin-box').count(), 2, 'no current PIN to give');
        const within = await dialog.boundingBox();
        assert.ok(within.x >= 0 && within.x + within.width <= 412 && within.y >= 0 && within.y + within.height <= 880, 'the whole dialog is on the screen');
        const fillBoth = async (first, second = first) => { await dialog.locator('[name="pin"]').fill(first); await dialog.locator('[name="again"]').fill(second); await dialog.locator('[type="submit"]').tap(); };
        await fillBoth('40719');
        await p.waitForSelector('.pin-problem:has-text("A PIN is exactly 6 digits.")');
        await fillBoth('407193', '407194');
        await p.waitForSelector('.pin-problem:has-text("The two do not match.")');
        await fillBoth('123456');
        await p.waitForSelector('.pin-problem:has-text("one of the first anyone would guess")');
        assert.equal((await lockNow()).ready, false);
        await fillBoth('407193');
        await p.waitForSelector('.toast:has-text("PIN set. You will type it for each locked question.")');
        await p.waitForSelector('.dialog-pin', { state: 'detached' });
        await p.waitForSelector(`#needs [data-ask="${ask.id}"] [data-ask-pin]`);
        assert.deepEqual([(await lockNow()).ready, (await lockNow()).sample_pin], [true, null]);
        assert.ok(!(await card.textContent()).includes('sample list the PIN'), 'the card no longer names a PIN that is not the PIN');
      });

      await check('phone: five wrong tries pause locked questions; the card says how long is left, and afterwards the right PIN answers', async () => {
        const ask = await locked();
        const card = cardOf(ask.id);
        for (const left of [4, 3, 2, 1]) {
          await tryPin(ask.id, '135790');
          await p.waitForSelector(`#needs [data-ask="${ask.id}"] .ask-pin-tries:has-text("${left === 1 ? '1 try' : `${left} tries`} left")`);
        }
        await tryPin(ask.id, '135790');
        await p.waitForSelector('.toast:has-text("That was 5 wrong tries in a row, so locked questions are paused for 15 minutes.")');
        await p.waitForSelector(`#needs [data-ask="${ask.id}"].is-locked .ask-lock:has-text("Locked questions are paused after 5 wrong PIN tries. Try again in 15 minutes.")`);
        assert.equal(await card.locator('[data-ask-option]:not(:disabled), .ask-own :not(:disabled), [data-ask-pin]').count(), 0, 'nothing on it can be pressed, and there is no PIN box');
        // The server holds the pause, whatever a device sends: even the right PIN waits.
        const during = await fetch(`${origin}/demo/api/asks/${ask.id}/answer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ option: 'send', pin: '407193' }) });
        assert.deepEqual([during.status, (await during.json()).error], [403, 'Locked questions are paused after 5 wrong PIN tries. Try again in 15 minutes.']);
        assert.equal((await locked()).status, 'open');
        // The other questions are answered as always.
        const dentist = await askAbout('Which dentist appointment');
        await cardOf(dentist.id).locator('[data-ask-option="thu"]').tap();
        await p.waitForSelector(`#needs [data-ask="${dentist.id}"].is-answered`);
        // The place where the PIN is changed says the same, and offers nothing to type into.
        await p.tap('#more');
        await p.tap('.menu button:has-text("PIN for locked questions")');
        await p.waitForSelector('.dialog-pin .ask-lock:has-text("Try again in 15 minutes.")');
        assert.equal(await p.locator('.dialog-pin .pin-box, .dialog-pin [type="submit"]').count(), 0);
        await p.tap('.dialog-pin .ask-actions [data-close]');
        await p.waitForSelector('.dialog-pin', { state: 'detached' });

        passMinutes(14);
        app.demo.emit();
        await p.waitForSelector(`#needs [data-ask="${ask.id}"] .ask-lock:has-text("Try again in 1 minute.")`);
        passMinutes(1);
        app.demo.emit();
        await p.waitForSelector(`#needs [data-ask="${ask.id}"] [data-ask-pin]`);
        assert.equal(await card.locator('.ask-pin-tries').count(), 0, 'five fresh tries');
        await tryPin(ask.id, '407193');
        await p.waitForSelector(`#needs [data-ask="${ask.id}"].is-answered`);
        assert.deepEqual([(await locked()).answer.option, (await locked()).answer.verified], ['send', true]);
        // The PIN went to the server with the answer and was kept nowhere on the phone.
        const kept = await keptOnDevice();
        assert.ok(kept.includes('Send the signed renewal'), 'this device does keep its copy of the list');
        assert.ok(!kept.includes('407193') && !kept.includes('135790'), 'but never a PIN');
      });

      await check('phone: the ⋯ menu changes the PIN, which takes the current one', async () => {
        await p.waitForSelector('.toast', { state: 'detached', timeout: 8000 }).catch(() => {});
        await p.tap('#more');
        assert.match(await p.locator('.menu button:has-text("PIN for locked questions")').textContent(), /Change it/);
        await p.tap('.menu button:has-text("PIN for locked questions")');
        await p.waitForSelector('.dialog-pin');
        const dialog = p.locator('.dialog-pin');
        assert.match(await dialog.textContent(), /A PIN is set.*To change it, type the current PIN and then the new one\..*Forgotten it\? It cannot be reset from the app\./s);
        assert.equal(await dialog.locator('.pin-box').count(), 3);
        await dialog.locator('[name="current"]').fill('300300');
        await dialog.locator('[name="pin"]').fill('582604');
        await dialog.locator('[name="again"]').fill('582604');
        await dialog.locator('[type="submit"]').tap();
        await p.waitForSelector('.pin-problem:has-text("The current PIN is not right. 4 tries left before locked questions pause for 15 minutes.")');
        assert.deepEqual([await dialog.locator('[name="current"]').inputValue(), await dialog.locator('[name="pin"]').inputValue()], ['', '582604'], 'the current PIN is typed again; the new one is kept');
        await dialog.locator('[name="current"]').fill('407193');
        await dialog.locator('[type="submit"]').tap();
        await p.waitForSelector('.toast:has-text("PIN changed. Use the new one from now on.")');
        await p.waitForSelector('.dialog-pin', { state: 'detached' });
        // A new locked question: the old PIN is refused, the new one answers.
        const target = await byTitle('Approve Friday payroll');
        const asked = app.demo.askOwner(target.id, { kind: 'approve', question: 'Release Friday payroll, $8,412.60?', detail: 'Six people, from the payroll account, to arrive Friday.', options: [{ id: 'release', label: 'Release it' }, { id: 'hold', label: 'Hold' }], protected: true }, 'e2e agent');
        await p.waitForSelector(`#needs [data-ask="${asked.id}"] [data-ask-pin]`);
        await tryPin(asked.id, '407193');
        await p.waitForSelector(`#needs [data-ask="${asked.id}"] .ask-pin-tries:has-text("4 tries left")`);
        await tryPin(asked.id, '582604');
        await p.waitForSelector(`#needs [data-ask="${asked.id}"].is-answered`);
        assert.equal((await asks()).find((other) => other.id === asked.id).answer.verified, true);
        assert.ok(!(await keptOnDevice()).includes('582604'));
        assert.deepEqual(pageErrors, []);
      });
      await ctx.close();
    }
    await check('phone: Focus tab shows the card with a short queue and a link to the whole list', async () => {
      await page.tap('#tabs [data-tab="focus"]');
      await page.waitForSelector('.hero[data-task]');
      assert.equal(await page.locator('#pane .hero').count(), 0, 'a phone shows the card in the Focus tab, not beside the list');
      assert.ok((await page.locator('.after [data-task]').count()) >= 3);
      await page.tap('.after .more-link');
      await page.waitForSelector('#tabs [data-tab="list"].is-on');
      await page.waitForSelector('[data-drop="soon"]');
    });
  }

  if (design === 'duo') {
    await check('phone: the date at the top is shown in full, even on a narrow phone', async () => {
      const size = page.viewportSize();
      for (const width of [412, 360, 320]) {
        await page.setViewportSize({ width, height: size.height });
        await page.waitForTimeout(150);
        const date = await page.evaluate(() => { const d = document.querySelector('#date'); return { text: d.textContent, cut: d.scrollWidth - d.clientWidth, right: d.getBoundingClientRect().right, next: document.querySelector('#filter').getBoundingClientRect().left, page: document.documentElement.scrollWidth - window.innerWidth }; });
        assert.match(date.text, /^\w{3}, \w{3} \d+$/);
        assert.ok(date.cut <= 0, `at ${width} wide the date is cut off by ${date.cut}px`);
        assert.ok(date.right <= date.next, `at ${width} wide the category switch covers the date`);
        assert.ok(date.page <= 0, `at ${width} wide the page scrolls sideways`);
        // The switch gives way instead; the category in use stays in sight.
        const on = await page.evaluate(() => { const b = document.querySelector('#filter .is-on').getBoundingClientRect(); const f = document.querySelector('#filter').getBoundingClientRect(); return b.left >= f.left - 1 && b.right <= f.right + 1; });
        assert.ok(on, `at ${width} wide the category in use is out of sight`);
      }
      await page.setViewportSize(size);
    });
    await check('phone: tasks can be dragged up and down in the Focus tab, under the card', async () => {
      await api('POST', '/reset');
      await page.reload();
      await page.waitForSelector('[data-task]');
      await page.tap('#tabs [data-tab="focus"]');
      await page.waitForSelector('.after [data-drop="queue"] [data-task]');
      await settle(page);
      const after = () => page.locator('.after [data-task]').evaluateAll((nodes) => nodes.map((n) => Number(n.dataset.task)));
      const row = (id) => page.locator(`.after [data-task="${id}"]`);
      const queue = async () => (await tasks()).filter((t) => t.status === 'open' && !t.blocked && !t.deferred && ['now', 'soon'].includes(t.effective_urgency));
      let list = await queue();
      const lead = Number(await page.locator('.hero').getAttribute('data-task'));
      assert.equal(lead, list[0].id);
      assert.deepEqual(await after(), list.slice(1, 7).map((t) => t.id));
      // Two plain Now tasks, one after the other: the lower one, to above the upper one.
      const plain = list.filter((t) => t.effective_urgency === 'now' && !t.pinned);
      assert.ok(plain.length >= 2, 'the sample list needs two plain tasks under Now');
      await row(plain[1].id).scrollIntoViewIfNeeded();
      await touchDrag(page, row(plain[1].id), row(plain[0].id), { top: true });
      await page.waitForTimeout(400);
      list = await queue();
      const swapped = list.filter((t) => t.effective_urgency === 'now' && !t.pinned).map((t) => t.id);
      assert.deepEqual(swapped.slice(0, 2), [plain[1].id, plain[0].id]);
      assert.deepEqual(await after(), list.slice(1, 7).map((t) => t.id));
      assert.equal((await task(plain[1].id)).urgency, 'now', 'it stayed in its group');
      // A Soon task, dragged up between those two: it becomes a Now task, there, and says so.
      await settle(page);
      const soon = list.find((t) => t.effective_urgency === 'soon');
      await row(soon.id).scrollIntoViewIfNeeded();
      await touchDrag(page, row(soon.id), row(plain[0].id), { top: true });
      await page.waitForSelector('.toast:has-text("Moved up to Now")');
      assert.equal((await task(soon.id)).urgency, 'now');
      list = await queue();
      assert.deepEqual(list.filter((t) => t.effective_urgency === 'now' && !t.pinned).map((t) => t.id).slice(0, 3), [plain[1].id, soon.id, plain[0].id]);
      await page.waitForTimeout(400);
      assert.deepEqual(await after(), list.slice(1, 7).map((t) => t.id));
      assert.equal(await page.locator('.sheet-wrap').count(), 0, 'a drop also opened the editor');
      // Dropped on the card, a task that is due goes first.
      await page.waitForSelector('.toast', { state: 'detached', timeout: 8000 }).catch(() => {});
      await settle(page);
      const due = list.filter((t) => t.pinned);
      assert.ok(due.length >= 2, 'the sample list needs two due tasks');
      await row(due[1].id).scrollIntoViewIfNeeded();
      await touchDrag(page, row(due[1].id), page.locator('.hero'));
      await page.waitForFunction((id) => document.querySelector('.hero')?.dataset.task === String(id), due[1].id);
      assert.equal((await queue())[0].id, due[1].id);
    });
    // The checks that follow expect the sample list as it starts out, on the List tab.
    await api('POST', '/reset');
    await page.reload();
    await page.waitForSelector('[data-task]');
    await showGroups[design](page);
    await settle(page);
  }

  await check('phone: a swipe over the list scrolls instead of dragging a task', async () => {
    if (design === 'board') { await page.tap('#lanes [data-lane="now"]'); await page.waitForTimeout(700); }
    await settle(page);
    const before = JSON.stringify((await tasks()).map((t) => [t.id, t.urgency]));
    const client = await page.context().newCDPSession(page);
    const box = await page.locator(taskIn('now')).boundingBox();
    const x = box.x + box.width / 2;
    const touch = (type, y) => client.send('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x, y, id: 1 }] });
    await touch('touchStart', box.y + 20);
    for (let i = 1; i <= 8; i += 1) { await touch('touchMove', box.y + 20 + i * 25); await page.waitForTimeout(16); }
    await touch('touchEnd');
    await page.waitForTimeout(500);
    assert.equal(await page.locator('.drag-ghost').count(), 0);
    assert.equal(await page.locator('.sheet-wrap').count(), 0, 'a swipe opened the editor');
    assert.equal(JSON.stringify((await tasks()).map((t) => [t.id, t.urgency])), before);
  });

  await check('phone: a plain tap opens the editor and Back closes it', async () => {
    await page.locator(taskIn('now')).locator('[data-act="open"]').first().tap();
    await page.waitForSelector('.sheet-wrap.is-in');
    await page.goBack();
    await page.waitForSelector('.sheet-wrap', { state: 'detached' });
    assert.ok(page.url().endsWith(`/demo/${design}/`), 'Back left the app');
  });

  await check('phone: sorting an Inbox task with two taps', async () => {
    if (design === 'daylight' || design === 'duo') await page.tap('[data-tab="inbox"]');
    if (design === 'board') await page.tap('[data-tray="inbox"]');
    if (design === 'focus') await page.tap('#nav [data-go="inbox"]');
    const target = await byTitle('Gift idea for the anniversary');
    const row = page.locator(`[data-task="${target.id}"]`);
    await row.locator('[data-act="category"]').tap();
    await page.locator('.menu button:has-text("Personal")').tap();
    await page.waitForTimeout(200);
    await row.locator('[data-act="urgency"]').tap();
    await page.locator('.menu button:has-text("Someday")').tap();
    await page.waitForTimeout(250);
    const saved = await task(target.id);
    assert.equal(saved.status, 'open');
    assert.equal(saved.category, 'Personal');
    assert.equal(saved.urgency, 'someday');
  });

  await check('phone: nothing spills past the screen edge', async () => {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `page is ${overflow}px wider than the screen`);
  });

  await check('phone: no script errors', async () => assert.deepEqual(errors, []));
  await context.close();
}

await browser.close();
app.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
