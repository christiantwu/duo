// Second round of logo concepts: clean and minimal. One or two shapes, one accent color, lots
// of space. Each mark is drawn from three colors (background, line, accent) so it can be shown
// in more than one colorway. Writes SVGs to design/logo-ideas/minimal/ and presentation cards
// to gallery/logos-minimal/. Usage: node tools/logos-minimal.mjs
import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync } from 'node:fs';

const WAYS = {
  paper: { bg: '#f6f1e7', line: '#2a251f', accent: '#b4532a' }, // the app's own look
  clay: { bg: '#b4532a', line: '#fffaf3', accent: '#fffaf3' }, // one color on terracotta
  ink: { bg: '#231f1a', line: '#f1e8da', accent: '#e58a5c' }, // dark
};
const svg = (body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">${body}</svg>`;
const stroke = (d, color, width) => `<path d="${d}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`;
// Point on a circle around the centre; 0 degrees is the top, going clockwise.
const on = (deg, r) => { const t = ((deg - 90) * Math.PI) / 180; return `${(256 + r * Math.cos(t)).toFixed(1)} ${(256 + r * Math.sin(t)).toFixed(1)}`; };
const arc = (from, to, r) => `M${on(from, r)}A${r} ${r} 0 ${to - from > 180 ? 1 : 0} 1 ${on(to, r)}`;

export const MINIMAL = [
  {
    id: 'tick', name: 'Tick', line: 'One tick and nothing else.',
    why: 'The simplest possible mark. Bold at any size, and the terracotta version stands out on a home screen.',
    best: 'clay',
    draw: (c) => `<rect width="512" height="512" fill="${c.bg}"/>${stroke('M150 266L226 342L366 174', c.accent, 46)}`,
  },
  {
    id: 'loop', name: 'Loop', line: 'A ring left open, with the tick passing through the gap.',
    why: 'Keeps the idea of the Ring you picked, reduced to one line and one tick.',
    best: 'paper',
    draw: (c) => `<rect width="512" height="512" fill="${c.bg}"/>${stroke(arc(74, 372, 138), c.line, 30)}${stroke('M194 262L242 310L368 152', c.accent, 34)}`,
  },
  {
    id: 'dot', name: 'Dot', line: 'A ring with one dot in the middle: the one thing to do next.',
    why: 'No tick at all. Says "focus" rather than "checklist", which is what the app leads with.',
    best: 'paper',
    draw: (c) => `<rect width="512" height="512" fill="${c.bg}"/><circle cx="256" cy="256" r="132" fill="none" stroke="${c.line}" stroke-width="30"/><circle cx="256" cy="256" r="40" fill="${c.accent}"/>`,
  },
  {
    id: 'lines', name: 'Lines', line: 'Two lines and a tick: a list, with the next thing done.',
    why: 'Reads as a list at a glance, in three strokes.',
    best: 'paper',
    draw: (c) => `<rect width="512" height="512" fill="${c.bg}"/>${stroke('M154 166H358', c.line, 36)}${stroke('M154 244H306', c.line, 36)}${stroke('M154 332L186 364L246 294', c.accent, 36)}`,
  },
  {
    id: 'quarter', name: 'Quarter', line: 'A quiet ring with one quarter lit: Now, out of the four groups.',
    why: 'The closest to the current Ring, with three of its four colors taken away.',
    best: 'paper',
    draw: (c) => `<rect width="512" height="512" fill="${c.bg}"/><circle cx="256" cy="256" r="138" fill="none" stroke="${c.line}" stroke-width="30" opacity="0.16"/>${stroke(arc(8, 82, 138), c.accent, 30)}${stroke('M206 262L242 298L310 220', c.line, 30)}`,
  },
  {
    id: 'box', name: 'Box', line: 'A tick box with the tick breaking out of it.',
    why: 'The most familiar symbol for a to-do, drawn as lightly as it can be.',
    best: 'ink',
    draw: (c) => `<rect width="512" height="512" fill="${c.bg}"/><rect x="142" y="150" width="222" height="222" rx="54" fill="none" stroke="${c.line}" stroke-width="30"/>${stroke('M204 264L250 310L384 148', c.bg, 70)}${stroke('M204 264L250 310L384 148', c.accent, 34)}`,
  },
];

const dataUri = (source) => `data:image/svg+xml;base64,${Buffer.from(source).toString('base64')}`;
const render = (logo, way) => svg(logo.draw(WAYS[way]));

const STYLE = `<style>
  body { margin: 0; background: #efe9dc; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #2a251f; }
  .page { width: 1200px; height: 720px; display: flex; align-items: center; gap: 64px; padding: 0 72px; box-sizing: border-box; }
  .big img { width: 400px; height: 400px; border-radius: 22%; display: block; box-shadow: 0 30px 70px rgba(60,40,15,.28), 0 2px 0 rgba(60,40,15,.08); }
  .kicker { margin: 0; font-size: 15px; font-weight: 700; letter-spacing: .12em; text-transform: uppercase; color: #b4532a; }
  h1 { margin: 4px 0 10px; font: 500 54px/1.05 "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif; }
  .line { margin: 0 0 8px; font-size: 21px; line-height: 1.4; max-width: 560px; }
  .why { margin: 0 0 24px; font-size: 17px; line-height: 1.45; color: #6f6557; max-width: 560px; }
  .label { margin: 0 0 10px; font-size: 12px; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; color: #6f6557; }
  .ways { display: flex; gap: 14px; margin-bottom: 22px; }
  .ways img { width: 96px; height: 96px; border-radius: 22%; display: block; box-shadow: 0 4px 12px rgba(60,40,15,.2); }
  .homes { display: flex; gap: 14px; align-items: flex-end; }
  .home { width: 132px; height: 122px; border-radius: 16px; display: grid; place-items: center; }
  .app { display: flex; flex-direction: column; align-items: center; gap: 6px; }
  .app img { width: 68px; height: 68px; border-radius: 50%; display: block; box-shadow: 0 4px 10px rgba(0,0,0,.25); }
  .app span { font-size: 12px; color: #fff; text-shadow: 0 1px 3px rgba(0,0,0,.6); }
  .sizes { display: flex; align-items: flex-end; gap: 14px; margin-left: 10px; }
  .sizes img { border-radius: 22%; display: block; box-shadow: 0 1px 4px rgba(60,40,15,.25); }
  .grid { width: 1500px; padding: 56px 60px 60px; box-sizing: border-box; }
  .grid h1 { margin: 0 0 6px; }
  .grid .sub { margin: 0 0 30px; font-size: 18px; color: #6f6557; }
  .row { display: grid; grid-template-columns: repeat(6, 1fr); gap: 30px; }
  .cell { text-align: center; }
  .cell > img { width: 100%; border-radius: 22%; display: block; box-shadow: 0 16px 36px rgba(60,40,15,.22); }
  .cell span { display: block; margin-top: 26px; font-size: 12px; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; color: #b4532a; }
  .cell b { display: block; margin-top: 2px; font: 500 26px/1.1 "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif; }
  .alts { display: flex; justify-content: center; gap: 10px; margin-top: 16px; }
  .alts img { width: 46px; height: 46px; border-radius: 22%; display: block; box-shadow: 0 2px 6px rgba(60,40,15,.2); }
  .alts img.tiny { width: 24px; height: 24px; align-self: flex-end; }
</style>`;

function cardHtml(logo, letter) {
  const main = dataUri(render(logo, logo.best));
  const others = Object.keys(WAYS).filter((way) => way !== logo.best);
  const home = (way, wallpaper) => `<div class="home" style="background:${wallpaper}"><div class="app"><img src="${dataUri(render(logo, way))}"><span>Duo</span></div></div>`;
  return `<body><div class="page">
    <div class="big"><img src="${main}"></div>
    <div class="info">
      <p class="kicker">Idea ${letter}</p>
      <h1>${logo.name}</h1>
      <p class="line">${logo.line}</p>
      <p class="why">${logo.why}</p>
      <p class="label">Other colorways</p>
      <div class="ways">${others.map((way) => `<img src="${dataUri(render(logo, way))}">`).join('')}</div>
      <p class="label">On a home screen, and small</p>
      <div class="homes">${home(logo.best, 'linear-gradient(135deg,#31475a,#1d2733)')}${home(logo.best, 'linear-gradient(135deg,#e9dfcf,#cdbfa8)')}
        <div class="sizes"><img src="${main}" width="56"><img src="${main}" width="36"><img src="${main}" width="22"></div></div>
    </div>
  </div></body>`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  mkdirSync('design/logo-ideas/minimal', { recursive: true });
  mkdirSync('gallery/logos-minimal', { recursive: true });
  for (const logo of MINIMAL) for (const way of Object.keys(WAYS)) writeFileSync(`design/logo-ideas/minimal/${logo.id}-${way}.svg`, `${render(logo, way)}\n`);
  const browser = await chromium.launch();
  const letters = 'FGHIJK';
  for (const [index, logo] of MINIMAL.entries()) {
    const page = await browser.newPage({ viewport: { width: 1200, height: 720 }, deviceScaleFactor: 2 });
    await page.setContent(`<!doctype html><meta charset="utf-8">${STYLE}${cardHtml(logo, letters[index])}`);
    await page.screenshot({ path: `gallery/logos-minimal/${logo.id}.png` });
    await page.close();
  }
  const page = await browser.newPage({ viewport: { width: 1500, height: 600 }, deviceScaleFactor: 1.5 });
  await page.setContent(`<!doctype html><meta charset="utf-8">${STYLE}<body><div class="grid"><h1>Logo ideas, round two</h1><p class="sub">Clean and minimal. Each shown in its best colorway, with the other two and a small size beneath.</p>
    <div class="row">${MINIMAL.map((logo, i) => `<div class="cell"><img src="${dataUri(render(logo, logo.best))}"><span>Idea ${letters[i]}</span><b>${logo.name}</b>
      <div class="alts">${Object.keys(WAYS).filter((way) => way !== logo.best).map((way) => `<img src="${dataUri(render(logo, way))}">`).join('')}<img class="tiny" src="${dataUri(render(logo, logo.best))}"></div></div>`).join('')}</div>
  </div></body>`);
  await page.screenshot({ path: 'gallery/logos-minimal/overview.png', fullPage: true });
  await browser.close();
  console.log('wrote', MINIMAL.map((logo) => logo.id).join(', '));
}
