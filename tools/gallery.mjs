// Build one static comparison page per design (screenshots plus a link to the live sample list)
// for the Previews gallery. Usage: node tools/gallery.mjs <local origin> <public origin>
import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync } from 'node:fs';

const origin = process.argv[2] ?? 'http://127.0.0.1:8790';
const publicOrigin = process.argv[3] ?? process.env.TODO_PUBLIC_URL ?? 'http://127.0.0.1:8790';
const DESIGNS = {
  duo: {
    name: 'Standard', tagline: 'Daylight and Focus together, in the warm Focus look',
    points: ['A Focus tab leads with the single next thing to do, with Done and Not now.', 'A List tab shows the four urgency groups stacked, laid out as in Daylight.', 'The add bar at the bottom works on every tab: type, then tap the group.', 'On the laptop the Focus card and the full list sit side by side. It reopens on the tab you used last.', 'Five color schemes, switched from the ⋯ menu under Theme: Paper (the warm default), Daylight, Sage, Ember and Night.'],
    third: ['The List tab', async (page) => { await page.tap('[data-tab="list"]'); }],
    themes: [['paper', 'Paper'], ['daylight', 'Daylight'], ['sage', 'Sage'], ['ember', 'Ember'], ['night', 'Night']],
  },
  daylight: {
    name: 'Daylight', tagline: 'A calm single list',
    points: ['The four urgency groups are stacked top to bottom; Someday starts folded away.', 'Type a task in the bar at the bottom, then tap the group it belongs in.', 'Move a task with the ⇅ button, or press and hold to drag it to another group.', 'Inbox, Waiting and Done are tabs across the top.'],
    third: ['Sorting the Inbox', async (page) => { await page.tap('[data-tab="inbox"]'); await page.fill('#add-input', 'Buy stamps'); }],
  },
  board: {
    name: 'Board', tagline: 'Four columns, dark theme',
    points: ['One column per urgency group, all visible at once on a laptop.', 'Drag cards between columns. On the phone, swipe between columns or drop a card onto the strip at the bottom.', 'Each column has its own + to add straight into it.', 'Inbox, Waiting and Done open as a panel beside the columns.'],
    third: ['Inbox panel', async (page) => { await page.tap('[data-tray="inbox"]'); }],
  },
  focus: {
    name: 'Focus', tagline: 'One task at a time',
    points: ['Leads with the single next thing to do, picked by the same rule agents use.', 'Done moves to the next one. Not now lets you skip it, push it back or park it as waiting.', 'The full list, grouped by urgency, is one tap away under Everything.', 'The + button opens a composer where you choose category and urgency as you add.'],
    third: ['Everything', async (page) => { await page.tap('#nav [data-go="all"]'); }],
  },
  ledger: {
    name: 'Ledger', tagline: 'Everything on one dense page',
    points: ['Inbox, the four urgency groups and Waiting on a single scrolling page.', 'One command line adds tasks (with shortcuts like #work !soon) and searches when you type /.', 'On the laptop: arrow keys to move, x to complete, 1 to 4 to change urgency, Enter to open.', 'On the phone, the letter at the right of each row moves it to another group.'],
    third: ['Searching', async (page) => { await page.fill('#cmd-input', '/insurance'); }],
  },
};

await fetch(`${origin}/demo/api/reset`, { method: 'POST' });
const browser = await chromium.launch();
const only = process.argv[4];
for (const [id, d] of Object.entries(DESIGNS)) {
  if (only && only !== id) continue;
  const dir = `gallery/${id}`;
  mkdirSync(dir, { recursive: true });
  const shot = async (file, { phone, act }) => {
    const context = await browser.newContext({ viewport: phone ? { width: 412, height: 860 } : { width: 1280, height: 800 }, deviceScaleFactor: phone ? 2 : 1, isMobile: !!phone, hasTouch: !!phone, timezoneId: 'America/Los_Angeles' });
    const page = await context.newPage();
    await page.goto(`${origin}/demo/${id}/`);
    await page.waitForSelector('[data-task]');
    await page.evaluate(() => document.querySelector('#banner')?.remove());
    if (act) await act(page);
    await page.waitForTimeout(450);
    await page.screenshot({ path: `${dir}/${file}` });
    await context.close();
  };
  await shot('laptop.png', {});
  await shot('phone.png', { phone: true });
  await shot('phone-editor.png', { phone: true, act: async (page) => { await page.locator('[data-task] [data-act="open"]').nth(1).tap(); await page.waitForSelector('.sheet-wrap.is-in'); } });
  await shot('phone-third.png', { phone: true, act: d.third[1] });
  for (const [themeId] of d.themes ?? []) {
    await shot(`theme-${themeId}.png`, { phone: true, act: async (page) => { await page.evaluate((id) => { document.documentElement.dataset.theme = id; }, themeId); } });
  }
  const live = `${publicOrigin}/demo/${id}/`;
  writeFileSync(`${dir}/index.html`, `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Duo · ${d.name}</title>
<style>
  body { margin: 0; background: #f3f4f7; color: #161a22; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 1100px; margin: 0 auto; padding: 28px 18px 48px; }
  h1 { margin: 0; font-size: 30px; letter-spacing: -0.02em; }
  .tag { margin: 2px 0 14px; color: #646d7e; font-size: 18px; }
  ul { margin: 0 0 18px; padding-left: 20px; max-width: 720px; }
  li { margin: 4px 0; }
  .live { display: inline-block; margin: 0 0 24px; padding: 12px 18px; border-radius: 10px; background: #2f6fed; color: #fff; font-weight: 650; text-decoration: none; }
  .note { color: #646d7e; font-size: 14px; margin: -14px 0 24px; }
  h2 { font-size: 14px; letter-spacing: 0.07em; text-transform: uppercase; color: #646d7e; margin: 26px 0 10px; }
  img { display: block; width: 100%; border-radius: 12px; border: 1px solid #d5dae3; box-shadow: 0 6px 24px rgba(20, 26, 38, 0.1); }
  .phones { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 18px; }
  .themes { grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); }
  figure { margin: 0; } figcaption { margin-top: 8px; font-size: 14px; color: #646d7e; text-align: center; }
</style></head><body><main>
  <h1>${d.name}</h1>
  <p class="tag">${d.tagline}</p>
  <ul>${d.points.map((p) => `<li>${p}</li>`).join('')}</ul>
  <a class="live" href="${live}">Open ${d.name} with sample tasks</a>
  <p class="note">Works on your phone and laptop. The sample list is separate from your real list.</p>
  <h2>On the phone</h2>
  <div class="phones">
    <figure><img src="phone.png" alt="${d.name} on a phone"><figcaption>Main view</figcaption></figure>
    <figure><img src="phone-third.png" alt=""><figcaption>${d.third[0]}</figcaption></figure>
    <figure><img src="phone-editor.png" alt=""><figcaption>Editing a task</figcaption></figure>
  </div>
  ${d.themes ? `<h2>Color schemes</h2>
  <div class="phones themes">${d.themes.map(([themeId, themeName]) => `<figure><img src="theme-${themeId}.png" alt="${themeName} color scheme"><figcaption>${themeName}</figcaption></figure>`).join('')}</div>` : ''}
  <h2>On the laptop</h2>
  <img src="laptop.png" alt="${d.name} on a laptop">
</main></body></html>`);
  console.log('built', dir);
}
await fetch(`${origin}/demo/api/reset`, { method: 'POST' });
await browser.close();
