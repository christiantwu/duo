// Daylight: one calm column. Urgency groups stacked top to bottom, add bar under your thumb.
import { state, subscribe, load, connect, setFilter, groups, inbox, parked, counts, actions, URGENCIES, esc } from '../shared/core.js';
import { bindTaskActions, enableDrag, dropOnGroup, quickAdd, appMenu, mountBanner, filterSwitch, meta, showError } from '../shared/ui.js';

const view = document.querySelector('#view');
const tabs = document.querySelector('#tabs');
const filter = document.querySelector('#filter');
const addInput = document.querySelector('#add-input');
const addGroups = document.querySelector('#add-groups');

let tab = sessionStorage.getItem('daylight.tab') || 'list';
let collapsed = new Set(JSON.parse(localStorage.getItem('daylight.collapsed') || '["someday"]'));
let closed = null; // done tasks, fetched when that tab is open

function row(task, { sort = false } = {}) {
  const sortChips = sort
    ? `<div class="sort">
        <button type="button" class="pill ${task.category ? 'is-set' : ''}" data-act="category">${esc(task.category ?? 'Category')}</button>
        <button type="button" class="pill" data-act="urgency">Urgency</button>
      </div>`
    : '';
  return `
    <li class="task" data-task="${task.id}">
      <button type="button" class="check" data-act="complete" aria-label="Complete ${esc(task.title)}"></button>
      <div class="task-main" data-act="open" role="button" tabindex="0">
        <div class="task-title">${esc(task.title)}</div>
        <div class="task-meta">${meta(task, sort ? { category: false } : undefined)}</div>
        ${sortChips}
      </div>
      ${sort ? '' : '<button type="button" class="move" data-act="urgency" aria-label="Move to another group">⇅</button>'}
    </li>`;
}

function listView() {
  const g = groups();
  const total = URGENCIES.reduce((sum, u) => sum + g[u.id].length, 0);
  if (!total && !inbox().length && !parked().length) {
    return '<div class="blank"><h2>Nothing on the list</h2><p>Add your first task below. Pick a group as you add it, or sort it later from the Inbox.</p></div>';
  }
  return URGENCIES.map((u) => {
    const tasks = g[u.id];
    const isCollapsed = collapsed.has(u.id);
    return `
      <section class="group ${isCollapsed ? 'is-collapsed' : ''}" data-drop="${u.id}" style="--u: var(--u-${u.id})">
        <button type="button" class="group-head" data-toggle="${u.id}" aria-expanded="${!isCollapsed}">
          <span class="group-name">${u.label}</span>
          <span class="group-count">${tasks.length}</span>
          <span class="group-hint">${u.hint}</span>
          <span class="chev" aria-hidden="true">›</span>
        </button>
        ${isCollapsed ? '' : tasks.length ? `<ul class="tasks">${tasks.map((t) => row(t)).join('')}</ul>` : '<p class="group-empty">Nothing here. Drag a task in, or use ⇅ on any task.</p>'}
      </section>`;
  }).join('');
}

function simpleView(tasks, emptyText, options) {
  return tasks.length ? `<ul class="tasks tasks-plain">${tasks.map((t) => row(t, options)).join('')}</ul>` : `<p class="empty">${emptyText}</p>`;
}

function doneView() {
  if (!closed) return '<p class="empty">Loading…</p>';
  if (!closed.length) return '<p class="empty">Nothing completed yet.</p>';
  return `<ul class="tasks tasks-plain">${closed
    .map((t) => `
      <li class="task is-done" data-task="${t.id}">
        <span class="check is-checked" aria-hidden="true"></span>
        <div class="task-main" data-act="open" role="button" tabindex="0">
          <div class="task-title">${esc(t.title)}</div>
          <div class="task-meta"><span>${esc(t.category ?? '')}</span><span>Completed ${esc(new Date(t.completed_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }))}</span></div>
        </div>
      </li>`)
    .join('')}</ul>`;
}

function render() {
  filter.innerHTML = filterSwitch();
  const c = counts();
  const tabList = [
    ['list', 'List', c.open],
    ['inbox', 'Inbox', c.inbox],
    ['waiting', 'Waiting', c.waiting + c.blocked],
    ['done', 'Done', null],
  ];
  tabs.innerHTML = tabList
    .map(([id, label, count]) => `<button type="button" data-tab="${id}" class="${tab === id ? 'is-on' : ''}" aria-current="${tab === id ? 'page' : 'false'}">${label}${count ? `<span class="badge ${id === 'inbox' ? 'badge-hot' : ''}">${count}</span>` : ''}</button>`)
    .join('');
  if (state.error && !state.loaded) view.innerHTML = `<p class="empty">${esc(state.error)}</p>`;
  else if (!state.loaded) view.innerHTML = '';
  else if (tab === 'list') view.innerHTML = listView();
  else if (tab === 'inbox') view.innerHTML = `<p class="view-note">New tasks wait here until they have a category and an urgency.</p>${simpleView(inbox(), 'Inbox is empty.', { sort: true })}`;
  else if (tab === 'waiting') view.innerHTML = `<p class="view-note">Parked until someone else acts, or until another task is finished.</p>${simpleView(parked(), 'Nothing is waiting on anyone.')}`;
  else view.innerHTML = doneView();
  renderAddGroups();
}

function renderAddGroups() {
  const show = addInput.value.trim().length > 0;
  addGroups.hidden = !show;
  if (show && !addGroups.childElementCount) {
    addGroups.innerHTML = `${URGENCIES.map((u) => `<button type="button" data-add="${u.id}" style="--u: var(--u-${u.id})">${u.label}</button>`).join('')}<button type="button" data-add="">Inbox</button>`;
  }
}

async function refreshClosed() {
  if (tab !== 'done') return;
  closed = await actions.fetchClosed('done').catch((error) => (showError(error), []));
  render();
}

function selectTab(next) {
  tab = next;
  sessionStorage.setItem('daylight.tab', tab);
  window.scrollTo(0, 0);
  render();
  refreshClosed();
}

async function submitAdd(urgency) {
  const text = addInput.value;
  if (!text.trim()) return;
  addInput.value = '';
  renderAddGroups();
  const task = await quickAdd(text, { urgency: urgency || undefined });
  if (!task) addInput.value = text;
  else if (task.status === 'open' && collapsed.has(task.effective_urgency)) toggle(task.effective_urgency);
}

function toggle(id) {
  if (collapsed.has(id)) collapsed.delete(id); else collapsed.add(id);
  localStorage.setItem('daylight.collapsed', JSON.stringify([...collapsed]));
  render();
}

tabs.addEventListener('click', (event) => {
  const button = event.target.closest('[data-tab]');
  if (button) selectTab(button.dataset.tab);
});
filter.addEventListener('click', (event) => {
  const button = event.target.closest('[data-filter]');
  if (button) { setFilter(button.dataset.filter); refreshClosed(); }
});
view.addEventListener('click', (event) => {
  const head = event.target.closest('[data-toggle]');
  if (head) toggle(head.dataset.toggle);
});
view.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && event.target.matches('.task-main')) event.target.click();
});
document.querySelector('#more').addEventListener('click', (event) => appMenu(event.currentTarget));
document.querySelector('#add').addEventListener('submit', (event) => {
  event.preventDefault();
  submitAdd();
});
addInput.addEventListener('input', renderAddGroups);
addGroups.addEventListener('click', (event) => {
  const button = event.target.closest('[data-add]');
  if (button) submitAdd(button.dataset.add);
});

bindTaskActions(view);
enableDrag(view, { onDrop: dropOnGroup, reorder: true });
mountBanner();
subscribe(() => {
  render();
  if (tab === 'done') clearTimeout(refreshClosed.timer), (refreshClosed.timer = setTimeout(refreshClosed, 300));
});
render();
load().then(refreshClosed);
connect();
