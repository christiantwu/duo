// Build the app's icons from the chosen logo (Loop: an open ring with a tick passing through
// the gap): the browser icon, the home-screen icons and the small white notification icon.
// Usage: node tools/icons.mjs
import { chromium } from 'playwright-core';
import { writeFileSync } from 'node:fs';

const on = (deg, r) => { const t = ((deg - 90) * Math.PI) / 180; return `${(256 + r * Math.cos(t)).toFixed(1)} ${(256 + r * Math.sin(t)).toFixed(1)}`; };
const stroke = (d, color, width) => `<path d="${d}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`;
const RING = `M${on(74, 138)}A138 138 0 1 1 ${on(372, 138)}`;
const TICK = 'M194 262L242 310L368 152';
const loop = (line, accent, ringWidth = 30, tickWidth = 34) => `${stroke(RING, line, ringWidth)}${stroke(TICK, accent, tickWidth)}`;
const wrap = (body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">${body}</svg>`;

const PAPER = '#f6f1e7';
const mark = loop('#2a251f', '#b4532a');
const rounded = wrap(`<rect width="512" height="512" rx="112" fill="${PAPER}"/>${mark}`); // browser tab, "any" icons
const fullBleed = wrap(`<rect width="512" height="512" fill="${PAPER}"/>${mark}`); // Android crops this to its own shape
const badge = wrap(loop('#fff', '#fff', 38, 44)); // status bar: white on clear

writeFileSync('public/icon.svg', `${rounded}\n`);
const browser = await chromium.launch();
for (const [file, source, size] of [['icon-192.png', rounded, 192], ['icon-512.png', rounded, 512], ['icon-maskable.png', fullBleed, 512], ['badge.png', badge, 96]]) {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  await page.setContent(`<body style="margin:0;background:transparent"><div style="width:${size}px;height:${size}px">${source.replace('<svg ', `<svg width="${size}" height="${size}" `)}</div></body>`);
  await page.screenshot({ path: `public/${file}`, omitBackground: true });
  await page.close();
}
await browser.close();
console.log('icons written');
