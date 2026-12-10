// Board: four columns, one per urgency. Drag cards between them; on a phone, swipe between
// columns or drag a card onto the strip at the bottom.
import { state, subscribe, load, connect, setFilter, groups, inbox, parked, counts, actions, prune, URGENCIES, esc, categoryById } from '../shared/core.js';
import { bindTaskActions, enableDrag, dropOnGroup, quickAdd, appMenu, mountBanner, filterSwitch, meta, showError } from '../shared/ui.js';

const app = document.querySelector('#app');
const board = document.querySelector('#board');
const lanes = document.querySelector('#lanes');
const filter = document.querySelector('#filter');
const trays = document.querySelector('#trays');
const tray = document.querySelector('#tray');

let adding = null; // urgency id of the column whose add form is open
let openTray = null; // 'inbox' | 'waiting' | 'done'
let closed = null;
let addCategory = localStorage.getItem('board.category') || '';

function card(task) {
  return `
    <article class="card" data-task="${task.id}">
      <button type="button" class="check" data-act="complete" aria-label="Complete ${esc(task.title)}"></button>
      <div class="card-main" data-act="open" role="button" tabindex="0">
        <div class="card-title">${esc(task.title)}</div>
        <div class="card-meta">${meta(task)}</div>
      </div>
    </article>`;
}

function addForm(urgency) {
  const needCategory = state.filter === 'all';
  if (needCategory && !state.categories.some((c) => c.name === addCategory)) addCategory = state.categories[0]?.name ?? '';
  return `
    <form class="col-add" data-add-form="${urgency}" autocomplete="off">
      <textarea name="title" rows="2" placeholder="What needs doing?" maxlength="300" aria-label="New task"></textarea>
      ${needCategory ? `<div class="col-add-cats">${state.categories.map((c) => `<button type="button" data-pick-category="${esc(c.name)}" class="${addCategory === c.name ? 'is-on' : ''}" style="--chip:${esc(c.color)}">${esc(c.name)}</button>`).join('')}</div>` : ''}
      <div class="col-add-row"><button type="submit" class="btn btn-primary">Add</button><button type="button" class="btn btn-quiet" data-cancel-add>Cancel</button></div>
    </form>`;
}

function renderBoard() {
  if (state.error && !state.loaded) { board.innerHTML = `<p class="empty">${esc(state.error)}</p>`; return; }
  if (!state.loaded) return;
  // Leave a column alone while you are typing in its add form.
  const typing = board.querySelector('.col-add textarea');
  const draft = typing ? { value: typing.value, focused: document.activeElement === typing } : null;
  const g = groups();
  const scroll = Object.fromEntries([...board.querySelectorAll('.col-body')].map((node) => [node.dataset.body, node.scrollTop]));
  board.innerHTML = URGENCIES.map((u) => `
    <section class="col" data-drop="${u.id}" data-col="${u.id}" style="--u: var(--u-${u.id})">
      <header class="col-head">
        <h2>${u.label}</h2><span class="col-count">${g[u.id].length}</span>
        <span class="col-hint">${u.hint}</span>
        <button type="button" class="col-plus" data-add="${u.id}" aria-label="Add to ${u.label}">+</button>
      </header>
      <div class="col-body" data-body="${u.id}" data-drag-scroll="y">
        ${adding === u.id ? addForm(u.id) : ''}
        ${g[u.id].map(card).join('')}
        ${!g[u.id].length && adding !== u.id ? '<p class="col-empty">Drop a card here</p>' : ''}
      </div>
    </section>`).join('');
  for (const node of board.querySelectorAll('.col-body')) node.scrollTop = scroll[node.dataset.body] ?? 0;
  if (draft) {
    const area = board.querySelector('.col-add textarea');
    if (area) { area.value = draft.value; if (draft.focused) area.focus(); }
  }
}

function renderChrome() {
  filter.innerHTML = filterSwitch();
  const c = counts();
  trays.innerHTML = `
    <button type="button" class="tray-btn ${openTray === 'inbox' ? 'is-on' : ''}" data-tray="inbox">Inbox${c.inbox ? `<b class="hot">${c.inbox}</b>` : ''}</button>
    <button type="button" class="tray-btn ${openTray === 'waiting' ? 'is-on' : ''}" data-tray="waiting">Waiting${c.waiting + c.blocked ? `<b>${c.waiting + c.blocked}</b>` : ''}</button>
    <button type="button" class="tray-btn ${openTray === 'done' ? 'is-on' : ''}" data-tray="done">Done</button>
    <button type="button" class="icon-btn" id="more" aria-label="More">⋯</button>`;
  lanes.innerHTML = URGENCIES.map((u) => `<button type="button" data-lane="${u.id}" data-drop="${u.id}" style="--u: var(--u-${u.id})"><i></i>${u.label}<b>${c[u.id]}</b></button>`).join('');
  markLane();
}

function trayRow(task) {
  const sort = task.status === 'inbox'
    ? `<div class="sort"><button type="button" class="pill ${task.category ? 'is-set' : ''}" data-act="category">${esc(task.category ?? 'Category')}</button><button type="button" class="pill" data-act="urgency">Urgency</button></div>`
    : '';
  return `
    <article class="card ${task.status === 'done' ? 'is-done' : ''}" data-task="${task.id}">
      ${task.status === 'done' ? '<span class="check is-checked" aria-hidden="true"></span>' : `<button type="button" class="check" data-act="complete" aria-label="Complete ${esc(task.title)}"></button>`}
      <div class="card-main" data-act="open" role="button" tabindex="0">
        <div class="card-title">${esc(task.title)}</div>
        <div class="card-meta">${task.status === 'done' ? `<span>${esc(task.category ?? '')}</span><span>Completed ${esc(new Date(task.completed_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }))}</span>` : meta(task, task.status === 'inbox' ? { category: false } : undefined)}</div>
        ${sort}
      </div>
    </article>`;
}

function renderTray() {
  tray.hidden = !openTray;
  app.classList.toggle('has-tray', !!openTray);
  if (!openTray) return;
  const config = {
    inbox: ['Inbox', 'New tasks wait here until they have a category and an urgency. Sort them here, or drag them onto a column.', inbox(), 'Inbox is empty.'],
    waiting: ['Waiting', 'Parked until someone else acts, or until another task is finished.', parked(), 'Nothing is waiting on anyone.'],
    done: ['Done', '', closed ?? [], closed ? 'Nothing completed yet.' : 'Loading…'],
  }[openTray];
  const [title, note, tasks, empty] = config;
  const scrollTop = tray.querySelector('.tray-body')?.scrollTop ?? 0;
  tray.innerHTML = `
    <header class="tray-head"><h2>${title}</h2><button type="button" class="icon-btn" data-tray-close aria-label="Close">✕</button></header>
    <div class="tray-body" data-drag-scroll="y">
      ${note ? `<p class="tray-note">${note}</p>` : ''}
      ${tasks.length ? tasks.map(trayRow).join('') : `<p class="col-empty">${empty}</p>`}
    </div>`;
  tray.querySelector('.tray-body').scrollTop = scrollTop;
}

function render() {
  renderChrome();
  renderBoard();
  renderTray();
}

// Highlight the column in view on a phone, where one column fills the screen.
function markLane() {
  const cols = [...board.querySelectorAll('.col')];
  if (!cols.length) return;
  const centre = board.scrollLeft + board.clientWidth / 2;
  const current = cols.reduce((best, col) => (Math.abs(col.offsetLeft + col.offsetWidth / 2 - centre) < Math.abs(best.offsetLeft + best.offsetWidth / 2 - centre) ? col : best));
  for (const button of lanes.children) button.classList.toggle('is-on', button.dataset.lane === current.dataset.col);
}

async function setTray(next) {
  openTray = openTray === next ? null : next;
  render();
  if (openTray === 'done') {
    closed = await actions.fetchClosed('done').catch((error) => (showError(error), []));
    renderTray();
  }
}

board.addEventListener('scroll', () => requestAnimationFrame(markLane), { passive: true });
lanes.addEventListener('click', (event) => {
  const button = event.target.closest('[data-lane]');
  if (!button) return;
  const col = board.querySelector(`[data-col="${button.dataset.lane}"]`);
  board.scrollTo({ left: col.offsetLeft - (board.clientWidth - col.offsetWidth) / 2, behavior: 'smooth' });
});
filter.addEventListener('click', (event) => {
  const button = event.target.closest('[data-filter]');
  if (button) { setFilter(button.dataset.filter); if (openTray === 'done') { openTray = null; setTray('done'); } }
});
trays.addEventListener('click', (event) => {
  if (event.target.closest('#more')) return appMenu(event.target.closest('#more'));
  const button = event.target.closest('[data-tray]');
  if (button) setTray(button.dataset.tray);
  return undefined;
});
tray.addEventListener('click', (event) => {
  if (event.target.closest('[data-tray-close]')) setTray(openTray);
});

board.addEventListener('click', (event) => {
  const plus = event.target.closest('[data-add]');
  if (plus) {
    adding = adding === plus.dataset.add ? null : plus.dataset.add;
    renderBoard();
    board.querySelector('.col-add textarea')?.focus();
    return;
  }
  if (event.target.closest('[data-cancel-add]')) { adding = null; renderBoard(); return; }
  const pick = event.target.closest('[data-pick-category]');
  if (pick) {
    addCategory = pick.dataset.pickCategory;
    localStorage.setItem('board.category', addCategory);
    for (const button of pick.parentElement.children) button.classList.toggle('is-on', button === pick);
    board.querySelector('.col-add textarea')?.focus();
  }
});
async function submitAdd(form) {
  const area = form.elements.title;
  const text = area.value.trim();
  if (!text) return;
  area.value = '';
  const input = state.filter === 'all' && addCategory ? `${text} #${addCategory.toLowerCase()}` : text;
  const task = await quickAdd(input, { urgency: form.dataset.addForm });
  if (!task) area.value = text;
  board.querySelector('.col-add textarea')?.focus();
}
board.addEventListener('submit', (event) => {
  event.preventDefault();
  submitAdd(event.target);
});
board.addEventListener('keydown', (event) => {
  if (event.target.matches('.col-add textarea')) {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submitAdd(event.target.form); }
    if (event.key === 'Escape') { adding = null; renderBoard(); }
  } else if (event.key === 'Enter' && event.target.matches('.card-main')) event.target.click();
});

bindTaskActions(app);
enableDrag(app, {
  reorder: true,
  onDrop: async (id, target, zone, place) => {
    await dropOnGroup(id, target, zone, place);
    const task = state.tasks.find((t) => t.id === id);
    if (task?.status === 'open' && openTray && openTray !== 'done') renderTray();
  },
});
mountBanner();
subscribe(() => {
  closed = prune(closed); // a task deleted for good leaves the Done tray at once
  render();
});
render();
load();
connect();
void categoryById;
