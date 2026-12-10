// Color schemes for Duo. The choice is kept on this device (it is the same for your real list
// and the sample list) and applied before the page paints by a small script in index.html.
import { esc } from '../shared/core.js';
import { leave } from '../shared/ui.js';
import { transition } from './motion.js';

export const THEMES = [
  { id: 'paper', name: 'Paper', hint: 'Warm cream, serif headings', bg: '#f6f1e7', text: '#2a251f', accent: '#b4532a', second: '#40698d' },
  { id: 'daylight', name: 'Daylight', hint: 'Cool and light, blue accent', bg: '#f4f6fb', text: '#141a26', accent: '#2f6fed', second: '#d93a40' },
  { id: 'sage', name: 'Sage', hint: 'Soft green, serif headings', bg: '#f0f3ec', text: '#1f2a22', accent: '#2f7453', second: '#a2660c' },
  { id: 'ember', name: 'Ember', hint: 'Warm and dark, for evenings', bg: '#1b1713', text: '#f1e8da', accent: '#e58a5c', second: '#f0b057' },
  { id: 'night', name: 'Night', hint: 'Cool and dark', bg: '#0f1218', text: '#e9edf4', accent: '#7aa2ff', second: '#ff6b6b' },
];
const KEY = 'todo.theme';
const DEFAULT = 'paper';

export function currentTheme() {
  const saved = localStorage.getItem(KEY);
  return THEMES.some((t) => t.id === saved) ? saved : DEFAULT;
}

export function applyTheme(id, { save = true } = {}) {
  const theme = THEMES.find((t) => t.id === id) ?? THEMES[0];
  document.documentElement.dataset.theme = theme.id;
  // Matches the phone's status bar to the page.
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme.bg);
  if (save) localStorage.setItem(KEY, theme.id);
  return theme;
}

export function openThemePicker() {
  document.querySelector('.dialog-wrap:not(.is-leaving)')?.remove();
  const wrap = document.createElement('div');
  wrap.className = 'dialog-wrap';
  const draw = () => {
    const active = currentTheme();
    wrap.innerHTML = `
      <div class="sheet-backdrop" data-close></div>
      <section class="dialog" role="dialog" aria-modal="true" aria-label="Theme">
        <header class="sheet-head"><span class="sheet-ref">Theme</span><span class="sheet-state"></span><button type="button" class="icon-btn" data-close aria-label="Close">✕</button></header>
        <ul class="theme-list">${THEMES.map((t) => `
          <li><button type="button" class="theme-option ${t.id === active ? 'is-on' : ''}" data-theme-id="${t.id}" aria-pressed="${t.id === active}">
            <span class="theme-chip" style="background:${t.bg};color:${t.text}">Aa<i style="background:${t.accent}"></i><i style="background:${t.second}"></i></span>
            <span class="theme-name">${esc(t.name)}<small>${esc(t.hint)}</small></span>
            ${t.id === active ? '<span class="theme-tick" aria-hidden="true">✓</span>' : ''}
          </button></li>`).join('')}</ul>
        <p class="theme-note">Saved on this device. Your tasks are not affected.</p>
      </section>`;
  };
  draw();
  const onKey = (event) => {
    if (event.key === 'Escape') close();
  };
  const close = () => {
    document.removeEventListener('keydown', onKey);
    leave(wrap);
  };
  wrap.addEventListener('click', (event) => {
    if (event.target.closest('[data-close]')) return close();
    const option = event.target.closest('[data-theme-id]');
    if (option && option.dataset.themeId !== currentTheme()) {
      // The whole page cross-fades to the new colors; the picker stays open for comparing.
      transition(() => {
        applyTheme(option.dataset.themeId);
        draw();
      }, { motion: 'theme', force: true });
    }
    return undefined;
  });
  document.addEventListener('keydown', onKey);
  document.body.append(wrap);
}

// Apply the saved scheme, and follow a change made in another tab of the same browser.
applyTheme(currentTheme(), { save: false });
window.addEventListener('storage', (event) => {
  if (event.key === KEY) applyTheme(currentTheme(), { save: false });
});
