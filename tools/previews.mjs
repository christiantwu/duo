// Regenerate the design thumbnails shown on the chooser page. Usage: node tools/previews.mjs <origin>
import { chromium } from 'playwright-core';
const origin = process.argv[2] ?? 'http://127.0.0.1:8791';
await fetch(`${origin}/demo/api/reset`, { method: 'POST' });
const browser = await chromium.launch();
for (const design of ['duo', 'daylight', 'board', 'focus', 'ledger']) {
  const context = await browser.newContext({ viewport: { width: 412, height: 520 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, timezoneId: 'America/Los_Angeles' });
  const page = await context.newPage();
  await page.goto(`${origin}/demo/${design}/`);
  await page.waitForSelector('[data-task]');
  await page.evaluate(() => document.querySelector('#banner')?.remove());
  await page.waitForTimeout(200);
  await page.screenshot({ path: `public/previews/${design}.png` });
  await context.close();
}
await browser.close();
