// Measurements behind the UI audit of Duo: layout stability, tap targets, and whether actions
// animate. Usage: node tools/audit.mjs [origin]   (uses the sample list)
import { chromium } from 'playwright-core';
const origin = process.argv[2] ?? 'http://127.0.0.1:8792';
await fetch(`${origin}/demo/api/reset`, { method: 'POST' });
const browser = await chromium.launch();
const TABS = ['focus', 'list', 'inbox', 'waiting', 'done'];
const box = (page, selector) => page.evaluate((s) => { const el = document.querySelector(s); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width) }; }, selector);

// ---- laptop: does anything move when switching tabs or opening a task? ----
{
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  await page.goto(`${origin}/demo/duo/`);
  await page.waitForSelector('[data-task]');
  console.log('LAPTOP 1280x800: position of header parts on each tab');
  const seen = {};
  for (const tab of TABS) {
    const button = page.locator(`#tabs button[data-tab="${tab}"]`);
    if (!(await button.count()) || !(await button.isVisible())) { console.log(`  ${tab.padEnd(8)} (no tab on this screen size)`); continue; }
    await button.click();
    await page.waitForTimeout(700);
    const row = { date: await box(page, '#date'), filter: await box(page, '#filter'), firstTab: await box(page, '#tabs button'), more: await box(page, '#more'), addBar: await box(page, '.add-row'), pageWidth: await page.evaluate(() => document.documentElement.clientWidth) };
    seen[tab] = row;
    console.log(`  ${tab.padEnd(8)} date x=${row.date.x}  filter x=${row.filter.x}  first tab x=${row.firstTab.x}  menu x=${row.more.x}  add bar x=${row.addBar.x}  usable width=${row.pageWidth}`);
  }
  const spread = (key) => { const xs = Object.values(seen).map((r) => r[key].x); return Math.max(...xs) - Math.min(...xs); };
  console.log(`  => header shifts by up to ${Math.max(spread('date'), spread('filter'), spread('firstTab'), spread('more'))}px between tabs; add bar by ${spread('addBar')}px`);
  await page.locator('#tabs button[data-tab="list"]').click();
  await page.waitForTimeout(500);
  const before = await box(page, '#filter');
  await page.locator('[data-task] [data-act="open"]').first().click();
  await page.waitForSelector('.sheet-wrap.is-in');
  await page.waitForTimeout(400);
  const during = await box(page, '#filter');
  console.log(`  opening a task moves the page behind it by ${Math.abs(during.x - before.x)}px`);
  await page.keyboard.press('Escape');
  await page.context().close();
}

// ---- phone: tap targets and animation ----
{
  const ctx = await browser.newContext({ viewport: { width: 412, height: 880 }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await page.goto(`${origin}/demo/duo/`);
  await page.waitForSelector('[data-task]');
  console.log('\nPHONE 412x880: tap targets smaller than 40px in either direction');
  for (const tab of TABS) {
    const button = page.locator(`#tabs button[data-tab="${tab}"]`);
    if (!(await button.count()) || !(await button.isVisible())) continue;
    await button.tap();
    await page.waitForTimeout(600);
    const small = await page.evaluate(() => [...document.querySelectorAll('button, a, input, [role="button"]')].filter((el) => el.offsetParent !== null).map((el) => { const r = el.getBoundingClientRect(); return { name: (el.getAttribute('aria-label') || el.textContent || el.placeholder || el.className).trim().slice(0, 28), w: Math.round(r.width), h: Math.round(r.height) }; }).filter((t) => t.w < 40 || t.h < 40));
    const unique = [...new Map(small.map((t) => [`${t.name}|${t.w}x${t.h}`, t])).values()];
    console.log(`  ${tab.padEnd(8)} ${unique.length ? unique.map((t) => `"${t.name}" ${t.w}x${t.h}`).join('; ') : 'none'}`);
  }
  console.log('\nPHONE: is a change animated? (animations running 60ms after the action)');
  const running = () => page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').length);
  await page.locator('#tabs button[data-tab="focus"]').tap();
  await page.waitForTimeout(700);
  for (const [label, act] of [
    ['switch tab', () => page.locator('#tabs button[data-tab="list"]').tap()],
    ['complete a task', () => page.locator('[data-drop="soon"] [data-act="complete"]').first().tap()],
    ['fold a group', () => page.locator('[data-toggle="later"]').tap()],
    ['open a task', () => page.locator('[data-drop="now"] [data-act="open"]').first().tap()],
    ['close the task', () => page.keyboard.press('Escape')],
    ['open the menu', () => page.locator('#more').tap()],
  ]) {
    await act();
    await page.waitForTimeout(60);
    console.log(`  ${label.padEnd(16)} ${await running()} running`);
    await page.waitForTimeout(700);
  }
  await ctx.close();
}
await browser.close();
