// Ledger: the whole list on one dense page, built for a keyboard on the laptop and for
// scanning on the phone. One command line both adds tasks and searches them.
import { state, subscribe, load, connect, setFilter, groups, inbox, parked, unfinished, counts, actions, askFor, URGENCIES, URGENCY_LABEL, esc, dueInfo, shortDate, categoryById } from '../shared/core.js';
import { bindTaskActions, enableDrag, dropOnGroup, completeWithUndo, openSheet, quickAdd, appMenu, mountBanner, filterSwitch, showError } from '../shared/ui.js';

const view = document.querySelector('#view');
const filter = document.querySelector('#filter');
const summary = document.querySelector('#summary');
const input = document.querySelector('#cmd-input');
const keys = document.querySelector('#keys');

let selected = null; // task id under the keyboard cursor
let search = '';
let showDone = false;
let closed = null;
let folded = new Set(JSON.parse(localStorage.getItem('ledger.folded') || '[]'));

const matches = (task) => !search || `${task.title} ${task.notes} ${task.waiting_on} ${task.ref} ${task.category ?? ''}`.toLowerCase().includes(search);

function row(task) {
  const cat = categoryById(task.category_id);
  const due = dueInfo(task);
  const letter = task.status === 'open' ? URGENCY_LABEL[task.effective_urgency][0] : task.status === 'waiting' ? 'W' : '?';
  const side = [];
  if (askFor(task.id)?.status === 'open') side.push('<span class="c-ask">needs you</span>');
  if (task.status === 'waiting') side.push(`<span class="c-wait">on ${esc(task.waiting_on || 'someone')}</span>`);
  if (task.deferred) side.push(`<span class="c-defer">from ${esc(shortDate(task.not_before))}</span>`);
  if (unfinished(task).length) side.push(`<span class="c-wait">after ${esc(unfinished(task).map((b) => b.ref).join(', '))}</span>`);
  if (task.owner === 'agent') side.push('<span class="c-agent">agent</span>');
  if (task.notes) side.push('<span class="c-notes" title="Has notes">+notes</span>');
  return `
    <li class="row ${selected === task.id ? 'is-selected' : ''}" data-task="${task.id}">
      <button type="button" class="box" data-act="complete" aria-label="Complete ${esc(task.title)}"></button>
      <span class="c-ref">${esc(task.ref)}</span>
      <span class="c-title" data-act="open" role="button" tabindex="-1">${esc(task.title)}<span class="c-side">${side.join('')}</span></span>
      <span class="c-cat" ${cat ? `style="color:${esc(cat.color)}"` : ''}>${task.status === 'inbox' ? `<button type="button" class="set" data-act="category">${esc(cat?.name ?? 'category?')}</button>` : esc(cat?.name ?? '')}</span>
      <span class="c-due ${due ? `due-${due.tone}` : ''}">${due ? esc(due.text.replace(/^Due /, '')) : ''}</span>
      <button type="button" class="c-urg" data-act="urgency" style="--u: var(--u-${task.effective_urgency ?? 'someday'})" aria-label="Move to another group" title="Move to another group">${letter}</button>
    </li>`;
}

function section(id, label, tasks, { hint = '', drop = true, always = false } = {}) {
  const shown = tasks.filter(matches);
  if (!always && !shown.length) return '';
  const isFolded = folded.has(id) && !search;
  return `
    <section class="sec" data-sec="${id}" ${drop ? `data-drop="${id}"` : ''} style="--u: var(--u-${URGENCY_LABEL[id] ? id : 'someday'})">
      <button type="button" class="sec-head" data-fold="${id}" aria-expanded="${!isFolded}">
        <span class="sec-name">${label}</span><span class="sec-rule"></span><span class="sec-hint">${hint}</span><span class="sec-count">${shown.length}</span>
      </button>
      ${isFolded ? '' : shown.length ? `<ul class="rows">${shown.map(row).join('')}</ul>` : `<p class="sec-empty">${search ? 'no matches' : 'empty'}</p>`}
    </section>`;
}

function doneSection() {
  if (!showDone) return '<button type="button" class="show-done" data-done>show completed</button>';
  const list = (closed ?? []).filter(matches);
  return `
    <section class="sec sec-done">
      <button type="button" class="sec-head" data-done><span class="sec-name">Completed</span><span class="sec-rule"></span><span class="sec-hint">hide</span><span class="sec-count">${closed ? list.length : '…'}</span></button>
      <ul class="rows">${list.map((t) => `
        <li class="row is-done" data-task="${t.id}">
          <span class="box is-checked" aria-hidden="true"></span>
          <span class="c-ref">${esc(t.ref)}</span>
          <span class="c-title" data-act="open" role="button" tabindex="-1">${esc(t.title)}</span>
          <span class="c-cat">${esc(t.category ?? '')}</span>
          <span class="c-due">${esc(shortDate(t.completed_at.slice(0, 10)))}</span>
          <span class="c-urg-none"></span>
        </li>`).join('')}</ul>
    </section>`;
}

function render() {
  filter.innerHTML = filterSwitch();
  const c = counts();
  summary.textContent = state.loaded ? `${c.open} open · ${c.inbox} inbox · ${c.waiting + c.blocked} waiting` : '';
  if (state.error && !state.loaded) { view.innerHTML = `<p class="sec-empty">${esc(state.error)}</p>`; return; }
  if (!state.loaded) return;
  const g = groups();
  const body = [
    section('inbox', 'Inbox', inbox(), { hint: 'needs a category and an urgency', drop: false }),
    ...URGENCIES.map((u) => section(u.id, u.label, g[u.id], { hint: u.hint.toLowerCase(), always: !search })),
    section('waiting', 'Waiting', parked(), { hint: 'parked until someone else acts or another task is finished', drop: false }),
  ].join('');
  view.innerHTML = (body || `<p class="sec-empty">no matches for “${esc(search)}”</p>`) + doneSection();
  keys.innerHTML = '<span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>x</kbd> complete</span><span><kbd>1</kbd>–<kbd>4</kbd> now / soon / later / someday</span><span><kbd>Enter</kbd> open</span><span><kbd>n</kbd> new</span><span><kbd>/</kbd> search</span><span><kbd>w</kbd> <kbd>p</kbd> <kbd>b</kbd> category</span>';
}

const visibleIds = () => [...view.querySelectorAll('.row[data-task]:not(.is-done)')].map((node) => Number(node.dataset.task));

function select(id, { scroll = true } = {}) {
  selected = id;
  for (const node of view.querySelectorAll('.row.is-selected')) node.classList.remove('is-selected');
  const node = view.querySelector(`.row[data-task="${id}"]`);
  node?.classList.add('is-selected');
  if (scroll) node?.scrollIntoView({ block: 'nearest' });
}

function moveSelection(step) {
  const ids = visibleIds();
  if (!ids.length) return;
  const index = ids.indexOf(selected);
  select(ids[Math.max(0, Math.min(ids.length - 1, index === -1 ? (step > 0 ? 0 : ids.length - 1) : index + step))]);
}

async function toggleDone() {
  showDone = !showDone;
  render();
  if (showDone) {
    closed = await actions.fetchClosed('done').catch((error) => (showError(error), []));
    render();
  }
}

// ---- command line ----

input.addEventListener('input', () => {
  const next = input.value.startsWith('/') ? input.value.slice(1).trim().toLowerCase() : '';
  if (next !== search) { search = next; render(); }
  document.querySelector('.cmd-go').textContent = input.value.startsWith('/') ? 'Clear' : 'Add';
});
document.querySelector('#cmd').addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = input.value;
  if (text.startsWith('/')) {
    input.value = '';
    input.dispatchEvent(new Event('input'));
    return;
  }
  if (!text.trim()) return;
  input.value = '';
  const task = await quickAdd(text);
  if (!task) input.value = text;
  else select(task.id);
});
input.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    input.value = '';
    input.dispatchEvent(new Event('input'));
    input.blur();
  } else if (event.key === 'ArrowDown') {
    event.preventDefault();
    input.blur();
    moveSelection(1);
  }
});

// ---- keyboard ----

document.addEventListener('keydown', (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.target.closest('input, textarea, select, .sheet-wrap, .dialog-wrap, .menu') || document.querySelector('.sheet-wrap, .dialog-wrap, .menu')) return;
  const task = state.tasks.find((t) => t.id === selected);
  const key = event.key;
  if (key === 'ArrowDown' || key === 'j') { event.preventDefault(); moveSelection(1); }
  else if (key === 'ArrowUp' || key === 'k') { event.preventDefault(); moveSelection(-1); }
  else if (key === 'n') { event.preventDefault(); input.focus(); }
  else if (key === '/') { event.preventDefault(); input.value = '/'; input.focus(); }
  else if (key === 'w' || key === 'p' || key === 'b') {
    const category = key === 'b' ? 'all' : state.categories.find((c) => c.name.toLowerCase().startsWith(key))?.id;
    if (category !== undefined) setFilter(category);
  } else if (task && key === 'x') {
    const ids = visibleIds();
    const next = ids[ids.indexOf(task.id) + 1] ?? ids[ids.indexOf(task.id) - 1] ?? null;
    completeWithUndo(task.id);
    selected = next;
  } else if (task && ['1', '2', '3', '4'].includes(key)) {
    dropOnGroup(task.id, URGENCIES[Number(key) - 1].id).catch(showError);
  } else if (task && (key === 'Enter' || key === 'e')) {
    event.preventDefault();
    openSheet(task.id);
  }
});

// ---- clicks ----

view.addEventListener('click', (event) => {
  if (event.target.closest('[data-done]')) return void toggleDone();
  const fold = event.target.closest('[data-fold]');
  if (fold) {
    const id = fold.dataset.fold;
    if (folded.has(id)) folded.delete(id); else folded.add(id);
    localStorage.setItem('ledger.folded', JSON.stringify([...folded]));
    return void render();
  }
  const holder = event.target.closest('.row[data-task]');
  if (holder) select(Number(holder.dataset.task), { scroll: false });
  return undefined;
});
filter.addEventListener('click', (event) => {
  const button = event.target.closest('[data-filter]');
  if (button) setFilter(button.dataset.filter);
});
document.querySelector('#more').addEventListener('click', (event) => appMenu(event.currentTarget));

bindTaskActions(view);
enableDrag(view, { onDrop: dropOnGroup, reorder: true });
mountBanner();
subscribe(async () => {
  render();
  if (showDone) {
    closed = await actions.fetchClosed('done').catch(() => closed);
    render();
  }
});
render();
load();
connect();
