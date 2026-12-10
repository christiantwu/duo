// Screenshot a page at phone and laptop sizes and report console errors.
// Usage: node tools/shoot.mjs <url> <name> [phone|laptop|both] [js to run before the shot]
import { chromium } from 'playwright-core';
const [url, name, which = 'both', script] = process.argv.slice(2);
const sizes = { phone: { width: 412, height: 880, isMobile: true, hasTouch: true }, laptop: { width: 1280, height: 800 } };
const browser = await chromium.launch();
for (const [label, size] of Object.entries(sizes)) {
  if (which !== 'both' && which !== label) continue;
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, isMobile: !!size.isMobile, hasTouch: !!size.hasTouch, deviceScaleFactor: 1, timezoneId: 'America/Los_Angeles' });
  const page = await context.newPage();
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForTimeout(500);
  if (script) { await page.evaluate(script); await page.waitForTimeout(500); }
  await page.screenshot({ path: `shots/${name}-${label}.png` });
  console.log(`${name}-${label}: ${errors.length ? 'ERRORS ' + errors.join(' | ') : 'ok'}`);
  await context.close();
}
await browser.close();
