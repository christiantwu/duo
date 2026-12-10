// Logo concepts for the app icon. Writes each as an SVG in design/logo-ideas/ and renders a
// presentation card per concept, plus an overview, into gallery/logos/ for the Previews gallery.
// Usage: node tools/logos.mjs
import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync } from 'node:fs';

const C = { cream: '#f6f1e7', paper: '#fffdf8', ink: '#2a251f', clay: '#b4532a', clayDeep: '#95401f', now: '#c2402c', soon: '#d08a1e', later: '#40698d', someday: '#9a9184' };
const svg = (body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">${body}</svg>`;
const check = (points, color, width) => `<path d="M${points[0]}L${points[1]}L${points[2]}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`;

// An arc of the ring in concept E, from angle a to b (degrees, 0 = top, clockwise).
function arc(a, b, r, color, width) {
  const point = (deg) => { const t = ((deg - 90) * Math.PI) / 180; return `${(256 + r * Math.cos(t)).toFixed(1)} ${(256 + r * Math.sin(t)).toFixed(1)}`; };
  return `<path d="M${point(a)}A${r} ${r} 0 0 1 ${point(b)}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round"/>`;
}

export const LOGOS = [
  {
    id: 'bars', name: 'Bars', line: 'Three tasks, most urgent on top, and a tick. The current icon, redrawn in the warm palette.',
    why: 'Says "list" at a glance and uses the same Now, Soon and Later colors as the app.',
    svg: svg(`<rect width="512" height="512" fill="${C.cream}"/>
      <rect x="126" y="146" width="260" height="46" rx="23" fill="${C.now}"/>
      <rect x="126" y="224" width="196" height="46" rx="23" fill="${C.soon}"/>
      <rect x="126" y="302" width="124" height="46" rx="23" fill="${C.later}"/>
      ${check(['282 322', '320 360', '394 262'], C.ink, 36)}`),
  },
  {
    id: 'cards', name: 'Two cards', line: 'The list behind, the one next task in front. A picture of Duo itself.',
    why: 'The only concept that is about this app in particular: Focus on top of List.',
    svg: svg(`<rect width="512" height="512" fill="${C.clay}"/>
      <g transform="rotate(-9 256 256)">
        <rect x="118" y="150" width="200" height="232" rx="30" fill="${C.cream}" opacity="0.55"/>
        <rect x="148" y="196" width="104" height="16" rx="8" fill="${C.clayDeep}" opacity="0.55"/>
        <rect x="148" y="236" width="80" height="16" rx="8" fill="${C.clayDeep}" opacity="0.4"/>
        <rect x="148" y="276" width="92" height="16" rx="8" fill="${C.clayDeep}" opacity="0.3"/>
      </g>
      <g transform="rotate(6 256 256)">
        <rect x="190" y="134" width="210" height="244" rx="32" fill="${C.clayDeep}" opacity="0.35" transform="translate(6 10)"/>
        <rect x="190" y="134" width="210" height="244" rx="32" fill="${C.paper}"/>
        ${check(['240 262', '280 302', '354 212'], C.clay, 34)}
      </g>`),
  },
  {
    id: 'sunrise', name: 'Sunrise', line: 'A sun coming up with a tick in it. Each day starts with what matters now.',
    why: 'Ties to the morning summary and the Now group; the warmest and friendliest of the five.',
    svg: svg(`<rect width="512" height="512" fill="${C.cream}"/>
      <path d="M118 352A138 138 0 0 1 394 352Z" fill="${C.clay}" transform="translate(0 -14)"/>
      ${check(['200 282', '238 318', '312 236'], C.paper, 30)}
      <path d="M256 150V112M160 190L132 162M352 190L380 162" fill="none" stroke="${C.soon}" stroke-width="22" stroke-linecap="round"/>
      <path d="M96 338H416" fill="none" stroke="${C.ink}" stroke-width="22" stroke-linecap="round"/>`),
  },
  {
    id: 'card', name: 'Focus card', line: 'The next-task card from the Focus tab, with its colored top edge.',
    why: 'Matches what you see when you open the app. Strong and simple on a dark background.',
    svg: svg(`<rect width="512" height="512" fill="${C.ink}"/>
      <rect x="112" y="138" width="288" height="236" rx="36" fill="${C.cream}"/>
      <path d="M112 174a36 36 0 0 1 36-36h216a36 36 0 0 1 36 36v-12H112Z" fill="${C.clay}"/>
      <path d="M112 162H400V174A36 36 0 0 0 364 138H148A36 36 0 0 0 112 174Z" fill="${C.clay}"/>
      ${check(['190 266', '238 312', '330 208'], C.ink, 38)}`),
  },
  {
    id: 'ring', name: 'Ring', line: 'Four arcs for Now, Soon, Later and Someday around one tick.',
    why: 'The most abstract. Reads as a mark rather than a picture, and shows all four groups.',
    svg: svg(`<rect width="512" height="512" fill="${C.paper}"/>
      ${arc(10, 80, 148, C.now, 40)}${arc(100, 170, 148, C.soon, 40)}${arc(190, 260, 148, C.later, 40)}${arc(280, 350, 148, C.someday, 40)}
      ${check(['204 262', '240 298', '312 218'], C.ink, 34)}`),
  },
];

const dataUri = (source) => `data:image/svg+xml;base64,${Buffer.from(source).toString('base64')}`;

function cardHtml(logo, letter) {
  const src = dataUri(logo.svg);
  const home = (shape, wallpaper) => `<div class="home" style="background:${wallpaper}"><div class="app"><img src="${src}" style="border-radius:${shape}"><span>Duo</span></div></div>`;
  return `<body><div class="page">
    <div class="big"><img src="${src}"></div>
    <div class="info">
      <p class="kicker">Idea ${letter}</p>
      <h1>${logo.name}</h1>
      <p class="line">${logo.line}</p>
      <p class="why">${logo.why}</p>
      <p class="label">On a home screen</p>
      <div class="homes">${home('50%', 'linear-gradient(135deg,#31475a,#1d2733)')}${home('28%', 'linear-gradient(135deg,#e9dfcf,#cdbfa8)')}${home('50%', 'linear-gradient(135deg,#5b3d2e,#2b1d17)')}</div>
      <p class="label">Small sizes</p>
      <div class="sizes"><img src="${src}" width="72"><img src="${src}" width="48"><img src="${src}" width="32"><img src="${src}" width="20"></div>
    </div>
  </div></body>`;
}

const STYLE = `<style>
  body { margin: 0; background: #efe9dc; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #2a251f; }
  .page { width: 1200px; height: 720px; display: flex; align-items: center; gap: 64px; padding: 0 72px; box-sizing: border-box; }
  .big img { width: 400px; height: 400px; border-radius: 22%; display: block; box-shadow: 0 30px 70px rgba(60,40,15,.28), 0 2px 0 rgba(60,40,15,.08); }
  .kicker { margin: 0; font-size: 15px; font-weight: 700; letter-spacing: .12em; text-transform: uppercase; color: #b4532a; }
  h1 { margin: 4px 0 10px; font: 500 54px/1.05 "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif; }
  .line { margin: 0 0 8px; font-size: 21px; line-height: 1.4; max-width: 560px; }
  .why { margin: 0 0 26px; font-size: 17px; line-height: 1.45; color: #6f6557; max-width: 560px; }
  .label { margin: 0 0 10px; font-size: 12px; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; color: #6f6557; }
  .homes { display: flex; gap: 14px; margin-bottom: 24px; }
  .home { width: 148px; height: 138px; border-radius: 18px; display: grid; place-items: center; }
  .app { display: flex; flex-direction: column; align-items: center; gap: 7px; }
  .app img { width: 76px; height: 76px; display: block; box-shadow: 0 4px 10px rgba(0,0,0,.25); }
  .app span { font-size: 13px; color: #fff; text-shadow: 0 1px 3px rgba(0,0,0,.6); }
  .sizes { display: flex; align-items: flex-end; gap: 18px; }
  .sizes img { border-radius: 22%; display: block; box-shadow: 0 1px 4px rgba(60,40,15,.25); }
  .grid { width: 1500px; padding: 56px 60px 60px; box-sizing: border-box; }
  .grid h1 { margin: 0 0 30px; }
  .row { display: grid; grid-template-columns: repeat(5, 1fr); gap: 36px; }
  .cell { text-align: center; }
  .cell img { width: 100%; border-radius: 22%; display: block; box-shadow: 0 18px 40px rgba(60,40,15,.24); }
  .cell b { display: block; margin-top: 4px; font: 500 28px/1.1 "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif; }
  .cell span { display: block; margin-top: 30px; font-size: 13px; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; color: #b4532a; }
  .minis { display: grid; grid-template-columns: repeat(5, 1fr); gap: 36px; margin-top: 30px; }
  .mini { display: flex; justify-content: center; align-items: center; gap: 14px; padding: 16px 0; border-radius: 16px; background: linear-gradient(135deg,#31475a,#1d2733); }
  .mini img { border-radius: 50%; display: block; }
</style>`;

if (import.meta.url === `file://${process.argv[1]}`) {
  mkdirSync('design/logo-ideas', { recursive: true });
  mkdirSync('gallery/logos', { recursive: true });
  for (const logo of LOGOS) writeFileSync(`design/logo-ideas/${logo.id}.svg`, `${logo.svg}\n`);
  const browser = await chromium.launch();
  const letters = 'ABCDE';
  for (const [index, logo] of LOGOS.entries()) {
    const page = await browser.newPage({ viewport: { width: 1200, height: 720 }, deviceScaleFactor: 2 });
    await page.setContent(`<!doctype html><meta charset="utf-8">${STYLE}${cardHtml(logo, letters[index])}`);
    await page.screenshot({ path: `gallery/logos/${logo.id}.png` });
    await page.close();
  }
  const page = await browser.newPage({ viewport: { width: 1500, height: 600 }, deviceScaleFactor: 1.5 });
  await page.setContent(`<!doctype html><meta charset="utf-8">${STYLE}<body><div class="grid"><h1>Logo ideas</h1>
    <div class="row">${LOGOS.map((logo, i) => `<div class="cell"><img src="${dataUri(logo.svg)}"><span>Idea ${letters[i]}</span><b>${logo.name}</b></div>`).join('')}</div>
    <div class="minis">${LOGOS.map((logo) => `<div class="mini"><img src="${dataUri(logo.svg)}" width="56"><img src="${dataUri(logo.svg)}" width="36"><img src="${dataUri(logo.svg)}" width="22"></div>`).join('')}</div>
  </div></body>`);
  await page.screenshot({ path: 'gallery/logos/overview.png', fullPage: true });
  await browser.close();
  console.log('wrote', LOGOS.map((logo) => logo.id).join(', '));
}
