// Duo: Daylight and Focus in one design. Phone: a Focus tab leads with the single next task and a
// List tab shows the four urgency groups. Laptop: the next-task card stays on the left and the
// tabs change only the right-hand side, so nothing jumps around.
import { state, subscribe, load, connect, setFilter, visible, groups, inbox, waiting, blocked, counts, upNext, actions, URGENCIES, URGENCY_LABEL, esc, addDays, categoryById, dueInfo, fmtDuration, tickTimers, splitChain, freesCount, nowReason, needsYou, askFor, setWho, inWho, whoCounts } from '../shared/core.js';
import { openTimeSummary } from './time.js';
import { THEMES, currentTheme, openThemePicker } from './theme.js';
import { openNotifications, registerWorker } from './notify.js';
import { bindTaskActions, enableDrag, dropOnGroup, completeWithUndo, openSheet, quickAdd, menu, toast, appMenu, mountBanner, meta, showError, releaseNote, openPin } from '../shared/ui.js';
import { askCard, bindAsks, restoreAskDrafts, writingAnswer, ASK_GROUPS } from '../shared/asks.js';
import { transition } from './motion.js';

const regions = {
  // Whose tasks show. One switch, drawn in two places: beside the category switch where the top
  // row has room for it, and on a line of its own above the list on a phone. CSS shows one.
  who: document.querySelector('#who'),
  whoLine: document.querySelector('#who-line'),
  filter: document.querySelector('#filter'),
  tabs: document.querySelector('#tabs'),
  needs: document.querySelector('#needs'),
  pane: document.querySelector('#pane'),
  view: document.querySelector('#view'),
  notice: document.querySelector('#notice'),
};
const view = regions.view;
const shell = document.querySelector('.shell');
const dateLine = document.querySelector('#date');
const addInput = document.querySelector('#add-input');
const addTray = document.querySelector('#add-tray');
const wide = matchMedia('(min-width: 1000px)');
const narrow = matchMedia('(max-width: 560px)');

// The tab is remembered between visits, so the app opens the way you last used it.
let tab = localStorage.getItem('duo.tab') || 'focus';
// Your own tasks unless you chose otherwise: what agents are handling stays out of your way, one
// tap off. Anything they need from you is under "Needs you" whichever is showing.
setWho(localStorage.getItem('duo.who') || 'mine');
let collapsed = new Set(JSON.parse(localStorage.getItem('duo.collapsed') || '["someday"]'));
let needsClosed = localStorage.getItem('duo.needs') === 'closed'; // "Needs you" folded down to its heading
let skipped = new Set(); // "skip for now": passed over until the page is reloaded
let closed = null; // done tasks; kept between visits to the tab so it never flashes "Loading"
const scrollByTab = {};

// On a laptop the Focus card is always visible, so there is no Focus tab there.
const shownTab = () => (wide.matches && tab === 'focus' ? 'list' : tab);

// A task you tick is saved as done at once, but its row stays where it is, ticked, until you
// pause. That way the list never moves under your finger while you tick several in a row.
const lingering = new Map(); // task id -> { task: the row as it was, done: promise of the saved task }
let lingerTimer;
function pool() {
  const real = visible();
  if (!lingering.size) return real;
  const have = new Set(real.map((t) => t.id));
  const extra = [...lingering.values()].map((entry) => entry.task).filter((t) => !have.has(t.id) && (state.filter === 'all' || t.category_id === state.filter) && inWho(t));
  return extra.length ? [...real, ...extra] : real;
}

// ---- pieces of the page, as HTML ----

// Each task and card carries a name the browser uses to animate it from where it was to where
// it is going. Names must be unique on the page, which is why the Focus card has its own.
const named = (name, kind) => `style="view-transition-name: ${name}; view-transition-class: ${kind}"`;

function row(task, { sort = false } = {}) {
  const sortChips = sort
    ? `<div class="sort">
        <button type="button" class="pill ${task.category ? 'is-set' : ''}" data-act="category">${esc(task.category ?? 'Category')}</button>
        <button type="button" class="pill" data-act="urgency">Urgency</button>
      </div>`
    : '';
  const ticked = lingering.has(task.id);
  return `
    <li class="task${ticked ? ' is-completing' : ''}" data-task="${task.id}" ${named(`t${task.id}`, 'row')}>
      <button type="button" class="check${ticked ? ' is-checked' : ''}" data-act="complete" aria-label="${ticked ? 'Undo completing' : 'Complete'} ${esc(task.title)}"></button>
      <div class="task-main" data-act="open" role="button" tabindex="0">
        <div class="task-title">${esc(task.title)}</div>
        <div class="task-meta">${meta(task, sort ? { category: false } : undefined)}</div>
        ${sortChips}
      </div>
      ${sort ? '' : '<button type="button" class="move" data-act="urgency" aria-label="Move to another group">⇅</button>'}
    </li>`;
}

function groupsView() {
  const g = groups(pool());
  return URGENCIES.map((u) => {
    const tasks = g[u.id];
    const isCollapsed = collapsed.has(u.id);
    return `
      <section class="group ${isCollapsed ? 'is-collapsed' : ''}" data-drop="${u.id}" style="--u: var(--u-${u.id}); view-transition-name: g-${u.id}; view-transition-class: card">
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

// What an empty list says depends on whose tasks are showing.
function blank() {
  const { agents } = whoCounts();
  if (state.who === 'agents') return '<div class="blank"><h2>Nothing with agents</h2><p>Tasks you hand to an agent show here. Add one below, or open a task and set its owner to Agent.</p></div>';
  if (state.who === 'mine' && agents) return `<div class="blank"><h2>Nothing of yours on the list</h2><p>${agents === 1 ? 'One task is' : `${agents} tasks are`} with agents. Add a task of your own below.</p></div>`;
  return '<div class="blank"><h2>Nothing on the list</h2><p>Add your first task below and choose where it goes.</p></div>';
}
const isEmpty = () => {
  // The agents' side is empty when agents have nothing, whatever is waiting in the Inbox to be sorted.
  if (state.who === 'agents' && !whoCounts().agents && !lingering.size) return true;
  const c = counts(pool());
  return !c.open && !c.inbox && !c.waiting && !c.blocked;
};

// Tasks to focus on, in the order agents would take them. Skipped ones go to the back.
function queue() {
  const all = upNext(pool());
  const fresh = all.filter((t) => !skipped.has(t.id));
  const list = fresh.length ? fresh : all;
  // The card never shows a task you have just ticked; those stay in the queue below it.
  const lead = list.find((t) => !lingering.has(t.id));
  return lead ? [lead, ...list.filter((t) => t !== lead)] : [];
}

function hero() {
  const list = queue();
  const c = counts();
  if (!list.length) {
    const more = c.later + c.someday;
    return {
      rest: [],
      html: `
        <section class="hero hero-clear" ${named('hero', 'card')}>
          <p class="eyebrow">All clear</p>
          <h2>Nothing in Now or Soon.</h2>
          <p class="hero-notes">${c.inbox ? `${c.inbox} in the Inbox to sort. ` : ''}${more ? `${more} in Later and Someday.` : c.inbox ? '' : 'Add a task below.'}</p>
          <div class="hero-actions">
            ${c.inbox ? '<button type="button" class="btn btn-primary btn-big" data-tab="inbox">Sort the Inbox</button>' : ''}
            ${more && !wide.matches ? '<button type="button" class="btn btn-big" data-tab="list">See the list</button>' : ''}
          </div>
        </section>`,
    };
  }
  const [task, ...rest] = list;
  const total = upNext(pool()).length; // counts ticked rows until they leave, so it does not flicker
  const due = dueInfo(task);
  const cat = categoryById(task.category_id);
  // Something due is waiting for this task: say so, since that is why it is here.
  const need = task.needed_for ? dueInfo(task.needed_for) : null;
  const frees = freesCount(task);
  return {
    rest,
    html: `
      <section class="hero" data-task="${task.id}" data-drop="lead" style="--u: var(--u-${task.effective_urgency}); view-transition-name: hero; view-transition-class: card">
        <p class="eyebrow"><span class="eyebrow-u">${URGENCY_LABEL[task.effective_urgency]}</span>${cat ? `<span class="eyebrow-cat"><i class="swatch" style="background:${esc(cat.color)}"></i>${esc(cat.name)}</span>` : ''}${task.owner === 'agent' ? '<span class="m-agent">Agent</span>' : ''}${askFor(task.id)?.status === 'open' ? '<span class="m-ask">Needs you</span>' : ''}</p>
        <h2 data-act="open" role="button" tabindex="0">${esc(task.title)}</h2>
        ${due ? `<p class="hero-due due due-${due.tone}">${esc(due.text)}</p>` : ''}
        ${need ? `<p class="hero-due due due-${need.tone}">Needed for <button type="button" class="hero-link" data-open-task="${task.needed_for.id}">${esc(task.needed_for.title)}</button>, ${esc(need.text.replace(/^Due/, 'due'))}</p>` : ''}
        ${task.notes ? `<p class="hero-notes">${esc(task.notes.length > 220 ? `${task.notes.slice(0, 217)}…` : task.notes)}</p>` : ''}
        <div class="hero-timer">
          ${state.timer?.task_id === task.id
            ? '<button type="button" class="btn btn-timer is-running" data-hero="stop"><i class="pulse"></i>Stop · <span data-timer></span></button>'
            : '<button type="button" class="btn btn-timer" data-hero="start">▶ Start timer</button>'}
          ${task.time_you || task.time_agents ? `<span class="time-total">${[task.time_you ? `You ${esc(fmtDuration(task.time_you))}` : '', task.time_agents ? `Agents ${esc(fmtDuration(task.time_agents))}` : ''].filter(Boolean).join(' · ')} so far</span>` : ''}
        </div>
        <div class="hero-actions">
          <button type="button" class="btn btn-primary btn-big" data-hero="done">✓ Done</button>
          <button type="button" class="btn btn-big" data-hero="defer">Not now</button>
          <button type="button" class="btn btn-quiet btn-big" data-act="open">Details</button>
        </div>
        <p class="hero-count">${total === 1 ? 'The only task in Now and Soon' : `1 of ${total} in Now and Soon`} · ${esc(task.ref)}${frees ? ` · ${frees === 1 ? '1 task is' : `${frees} tasks are`} waiting for this` : ''}</p>
      </section>`,
  };
}

// The Focus tab on a phone: the card, then a short queue.
function focusView() {
  if (isEmpty()) return blank();
  const { html, rest } = hero();
  return `
    ${html}
    <section class="after">
      <h3>After that</h3>
      ${rest.length ? `<ul class="tasks tasks-plain" data-drop="queue">${rest.slice(0, 6).map((t) => row(t)).join('')}</ul>` : '<p class="empty">Nothing else is pressing.</p>'}
      <button type="button" class="more-link" data-tab="list">See the whole list (${counts().open})</button>
    </section>`;
}

function simpleView(tasks, emptyText, options) {
  return tasks.length ? `<ul class="tasks tasks-plain">${tasks.map((t) => row(t, options)).join('')}</ul>` : `<p class="empty">${emptyText}</p>`;
}

function doneView() {
  if (!closed) return '<p class="empty">Loading…</p>';
  if (!closed.length) return '<p class="empty">Nothing completed yet.</p>';
  return `<ul class="tasks tasks-plain">${closed
    .map((t) => `
      <li class="task is-done" data-task="${t.id}" ${named(`t${t.id}`, 'row')}>
        <span class="check is-checked" aria-hidden="true"></span>
        <div class="task-main" data-act="open" role="button" tabindex="0">
          <div class="task-title">${esc(t.title)}</div>
          <div class="task-meta"><span>${esc(t.category ?? '')}</span><span>Completed ${esc(new Date(t.completed_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }))}</span></div>
        </div>
      </li>`)
    .join('')}</ul>`;
}

function viewHtml(current) {
  if (state.error && !state.loaded) return `<p class="empty">${esc(state.error)}</p>`;
  if (!state.loaded) return '';
  if (current === 'focus') return focusView();
  if (current === 'list') return isEmpty() ? blank() : groupsView();
  if (current === 'inbox') return `<p class="view-note">New tasks you chose to sort later wait here until they have a category and an urgency.</p>${simpleView(inbox(pool()), 'Inbox is empty.', { sort: true })}`;
  if (current === 'waiting') return `<p class="view-note">Parked until someone else acts. Open one to resume it.</p>${simpleView(waiting(pool()), 'Nothing is waiting on anyone.')}`;
  if (current === 'blocked') return `<p class="view-note">Waiting for another task. Each one moves to the list by itself when what it waits for is finished.</p>${simpleView(blocked(pool()), 'Nothing is waiting for another task.')}`;
  return doneView();
}

// ---- Needs you: what agents are waiting on you for ----

// At the top of the Focus and List tabs: first the choices that are yours to make, then the work
// an agent has ready and will only do with your OK. Each group runs in the order of the list.
// It folds down to its heading, and it is not there at all when nothing needs you. On a laptop
// it sits above both columns and stays for every tab, so that nothing moves when you switch.
const needsShown = (current) => wide.matches || current === 'focus' || current === 'list';

function needsHtml(current) {
  if (!state.loaded || !needsShown(current)) return '';
  const { decide, approve, open, elsewhere } = needsYou();
  const other = elsewhere ? `${elsewhere} more in ${state.categories.length === 2 ? 'your other list' : 'your other lists'}` : '';
  const showAll = '<button type="button" class="link" data-needs-all>Show all</button>';
  if (!decide.length && !approve.length) {
    return elsewhere ? `<section class="needs needs-slim" aria-label="Needs you"><p class="needs-else"><b>Needs you:</b> ${other.replace(' more', '')}. ${showAll}</p></section>` : '';
  }
  const count = (items) => items.filter((item) => item.ask.status === 'open').length;
  const summary = [count(decide) ? `${count(decide)} to decide` : '', count(approve) ? `${count(approve)} ready for your OK` : ''].filter(Boolean).join(' · ') || 'All answered';
  const group = (kind, items) => (items.length
    ? `<div class="needs-group" data-needs-group="${kind}">
        <h3>${ASK_GROUPS[kind]}<span class="group-count">${count(items)}</span></h3>
        <div class="needs-cards">${items.map(({ ask, task }) => `<div class="needs-card" ${named(`a${ask.id}`, 'card')}>${askCard(ask, { task })}</div>`).join('')}</div>
      </div>`
    : '');
  return `
    <section class="needs${needsClosed ? ' is-collapsed' : ''}" aria-label="Needs you">
      <button type="button" class="needs-head" data-needs-toggle aria-expanded="${!needsClosed}">
        <span class="needs-name">Needs you</span>
        <span class="needs-count">${open}</span>
        <span class="needs-hint">${summary}</span>
        <span class="chev" aria-hidden="true">›</span>
      </button>
      ${needsClosed ? '' : `${group('choice', decide)}${group('approve', approve)}${elsewhere ? `<p class="needs-else">And ${other}. ${showAll}</p>` : ''}`}
    </section>`;
}

// Which cards are showing and in what state. When this changes, cards come and go, and that is
// animated; a card whose wording changed ("5m ago") is just redrawn.
function needsShape(current) {
  if (!state.loaded || !needsShown(current)) return '';
  const { decide, approve } = needsYou();
  return `${needsClosed}|${[...decide, ...approve].map(({ ask }) => `${ask.id}${ask.status}`).join(',')}`;
}

// The bar above the add box: the running timer, and any timer that stopped itself.
function noticeHtml() {
  const bits = [];
  if (state.timer) {
    bits.push(`<div class="timer-bar"><i class="pulse"></i><button type="button" class="timer-title" data-open-task="${state.timer.task_id}">${esc(state.timer.title)}</button><span class="timer-clock" data-timer></span><button type="button" class="btn btn-primary" data-timer-stop>Stop</button></div>`);
  }
  for (const entry of state.review) {
    bits.push(`<div class="review-bar"><span>The timer on “${esc(entry.title)}” was left running and stopped itself after 8 hours.</span><button type="button" class="btn" data-open-task="${entry.task_id}">Fix the time</button></div>`);
  }
  return bits.join('');
}

function filterHtml() {
  const options = [...state.categories.map((c) => ({ value: c.id, label: c.name })), { value: 'all', label: state.categories.length === 2 ? 'Both' : 'All' }];
  return options
    .map((o) => `<button type="button" data-filter="${o.value}" class="${state.filter === o.value ? 'is-on' : ''}" aria-pressed="${state.filter === o.value}">${esc(o.label)}${state.filter === o.value ? '<i class="ink" style="view-transition-name: seg-ink"></i>' : ''}</button>`)
    .join('');
}

// Mine / Agents / All. The Agents button says how many tasks agents have, so they are never out of mind.
function whoHtml() {
  if (!state.loaded) return '';
  const { agents } = whoCounts();
  return [['mine', 'Mine', 0], ['agents', 'Agents', agents], ['all', 'All', 0]]
    .map(([id, label, count]) => `<button type="button" data-who="${id}" class="${state.who === id ? 'is-on' : ''}" aria-pressed="${state.who === id}">${label}${count ? `<span class="badge">${count}</span>` : ''}</button>`)
    .join('');
}

function tabsHtml(current) {
  const c = counts();
  // Blocked appears only while something is blocked, so the bar stays short the rest of the time.
  const list = [['focus', 'Focus', null], ['list', 'List', c.open], ['inbox', 'Inbox', c.inbox], ['waiting', 'Waiting', c.waiting], ['blocked', 'Blocked', c.blocked], ['done', 'Done', null]]
    .filter(([id]) => !(wide.matches && id === 'focus') && (id !== 'blocked' || c.blocked || current === 'blocked'));
  return list
    .map(([id, label, count]) => `<button type="button" data-tab="${id}" class="${current === id ? 'is-on' : ''}" aria-current="${current === id ? 'page' : 'false'}">${label}${count ? `<span class="badge ${id === 'inbox' ? 'badge-hot' : ''}">${count}</span>` : ''}${current === id ? '<i class="ink" style="view-transition-name: tab-ink"></i>' : ''}</button>`)
    .join('');
}

// ---- drawing ----

let drawn = {};
let drawnShape = '';

/**
 * Redraw whatever changed. Regions whose HTML is unchanged are left alone, so a background
 * refresh that changes nothing costs nothing and never interrupts you. Changes are animated.
 */
function render({ motion = '', after } = {}) {
  if (state.today) {
    const form = narrow.matches ? 'short' : 'long';
    dateLine.textContent = new Date(`${state.today}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: form, month: form, day: 'numeric' });
  }
  const current = shownTab();
  const who = whoHtml();
  const next = {
    who,
    whoLine: who,
    filter: filterHtml(),
    tabs: tabsHtml(current),
    // Never redrawn under your fingers while you are writing an answer; it catches up when you
    // leave the box. Nor while ticked rows are waiting to leave: a card going away would move the
    // list under the next tick.
    needs: writingAnswer(regions.needs) || lingering.size ? drawn.needs ?? '' : needsHtml(current),
    pane: wide.matches && state.loaded && !isEmpty() ? hero().html : '',
    view: viewHtml(current),
    notice: noticeHtml(),
  };
  const changed = Object.keys(next).filter((key) => next[key] !== drawn[key]);
  if (!changed.length && document.body.dataset.tab === current) return;
  const shape = next.needs === drawn.needs ? drawnShape : needsShape(current);
  const needsMoved = changed.includes('needs') && shape !== drawnShape;
  const apply = () => {
    for (const key of changed) regions[key].innerHTML = next[key];
    if (changed.includes('needs')) restoreAskDrafts(regions.needs);
    drawnShape = shape;
    // On a phone the tab bar can be wider than the screen: keep the tab you are on in sight.
    if (changed.includes('tabs')) regions.tabs.querySelector('.is-on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    // The same for the category switch, which scrolls sideways when the row is too narrow for it.
    if (changed.includes('filter')) regions.filter.querySelector('.is-on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    drawn = next;
    document.body.dataset.tab = current;
    document.body.classList.toggle('has-notice', !!next.notice);
    shell.classList.toggle('has-pane', !!next.pane);
    after?.();
    tickTimers(); // fill in any running clocks straight away
  };
  // Only real movement is animated. A count ticking over in the tab bar just changes.
  if (changed.includes('view') || changed.includes('pane') || needsMoved) transition(apply, { motion });
  else apply();
  renderTray();
}

async function refreshClosed() {
  if (shownTab() !== 'done') return;
  closed = await actions.fetchClosed('done').catch((error) => (showError(error), closed ?? []));
  render();
}

function selectTab(next) {
  if (next === shownTab()) return;
  scrollByTab[shownTab()] = window.scrollY;
  tab = next;
  localStorage.setItem('duo.tab', tab);
  // Each tab keeps its own scroll position, so coming back does not lose your place.
  render({ motion: 'tab', after: () => window.scrollTo(0, scrollByTab[next] ?? 0) });
  refreshClosed();
}

function toggle(id) {
  if (collapsed.has(id)) collapsed.delete(id); else collapsed.add(id);
  localStorage.setItem('duo.collapsed', JSON.stringify([...collapsed]));
  render();
}

// ---- adding a task ----

// Where a new task goes is always visible and always your choice: a category and a group, both
// remembered from last time. "Inbox" is there for when you want to decide later.
const add = {
  category: localStorage.getItem('duo.add.category') || '',
  group: localStorage.getItem('duo.add.group') ?? 'soon',
};

function addCategory() {
  if (state.filter !== 'all') return categoryById(state.filter)?.name ?? '';
  if (state.categories.some((c) => c.name === add.category)) return add.category;
  return state.categories[0]?.name ?? '';
}

function renderTray() {
  const open = document.activeElement === addInput || addInput.value.trim().length > 0;
  addTray.classList.toggle('is-open', open);
  if (!state.loaded) return;
  const category = addCategory();
  const html = {
    cats: state.categories.map((c) => `<button type="button" class="add-chip ${category === c.name ? 'is-on' : ''}" data-add-cat="${esc(c.name)}" aria-pressed="${category === c.name}" style="--chip:${esc(c.color)}">${esc(c.name)}</button>`).join(''),
    groups: [...URGENCIES.map((u) => [u.id, u.label, `var(--u-${u.id})`]), ['', 'Inbox', 'var(--muted)']]
      .map(([id, label, color]) => `<button type="button" class="add-chip ${add.group === id ? 'is-on' : ''}" data-add-group="${id}" aria-pressed="${add.group === id}" style="--chip:${color}">${label}</button>`).join(''),
  };
  const cats = document.querySelector('#add-cats');
  const groupsNode = document.querySelector('#add-groups');
  if (cats.dataset.html !== html.cats) { cats.innerHTML = html.cats; cats.dataset.html = html.cats; }
  if (groupsNode.dataset.html !== html.groups) { groupsNode.innerHTML = html.groups; groupsNode.dataset.html = html.groups; }
  const steps = splitChain(addInput.value).length;
  const place = add.group ? `${URGENCY_LABEL[add.group]} in ${category}` : `the Inbox${category ? ` under ${category}` : ''}, to sort later`;
  // Added while the agents' tasks are showing, it is handed to an agent; say so before it is added.
  const where = state.who === 'agents' ? `${place}, for an agent to do` : place;
  document.querySelector('#add-where').textContent = steps > 1
    ? `Adds ${steps} steps to ${where}. Each waits for the one before, so only the first shows on the list.`
    : `Goes to ${where}. Tip: “First > Second” adds steps that follow one another.`;
}

async function submitAdd() {
  const text = addInput.value;
  if (!text.trim()) return addInput.focus();
  addInput.value = '';
  renderTray();
  const task = await quickAdd(text, { urgency: add.group || undefined, category: addCategory() || undefined });
  if (!task) { addInput.value = text; return renderTray(); }
  if (task.status === 'open' && collapsed.has(task.effective_urgency)) toggle(task.effective_urgency);
  return undefined;
}

// ---- the Focus card ----

function deferMenu(anchor, task) {
  const ownDue = task.due_date && task.due_date <= state.today;
  const dueNow = task.urgency !== task.effective_urgency || ownDue;
  const items = [{ label: 'Skip for now', hint: 'Show me the next one', onSelect: () => { skipped.add(task.id); render(); } }];
  if (task.needed_for && !ownDue) {
    // It is here because a due task waits for it; the date to change is on that task.
    items.push({ label: `Open ${task.needed_for.ref}…`, hint: `It is due and waits for this one, so this stays in Now`, onSelect: () => openSheet(task.needed_for.id) });
  } else if (!dueNow) {
    items.push({ label: 'Start tomorrow', hint: 'Hide it until then', onSelect: () => actions.update(task.id, { not_before: addDays(state.today, 1) }).then(() => toast('Hidden until tomorrow')) });
    for (const u of URGENCIES.filter((x) => x.id !== task.urgency && x.id !== 'now')) {
      items.push({ label: `Move to ${u.label}`, hint: u.hint, swatch: `var(--u-${u.id})`, onSelect: () => actions.setUrgency(task.id, u.id) });
    }
  } else {
    items.push({ label: 'Change the due date…', hint: 'It is due, so it stays in Now', onSelect: () => openSheet(task.id) });
  }
  items.push({ label: 'Waiting on someone…', hint: 'Park it until they act', onSelect: async () => { await actions.update(task.id, { status: 'waiting' }); openSheet(task.id); } });
  menu(anchor, items, { title: 'Not now' });
}

// The order inside each group is yours, set by dragging. This puts it back to date order on
// request; it asks first, because the order it replaces cannot be brought back.
function sortByDue() {
  const where = state.filter === 'all' ? 'every group' : `every group of ${categoryById(state.filter)?.name ?? 'this list'}`;
  if (!window.confirm(`Sort ${where} by due date?\n\nEarliest due date first, then oldest. The order you set by dragging is replaced and cannot be brought back.`)) return;
  actions.sortByDue().then(() => toast('Sorted by due date')).catch(showError);
}

// ---- dragging on the Focus tab ----

// The queue under the card runs through Now and then Soon with no headings between them. A
// task dragged there goes between the two tasks it is dropped between. It stays in its own
// group when either of those is in that group, and otherwise joins theirs, which is how a Soon
// task dragged up among the Now tasks becomes a Now task. Dropping a task on the card itself
// puts it first. Due tasks still stay ahead of the rest of Now.
async function dropOnQueue(id, target, zone, place) {
  const task = state.tasks.find((t) => t.id === id);
  const shown = queue().map((t) => t.id);
  if (!task || !shown.length) return;
  const lead = shown[0];
  let order; // the queue as it is on screen, without the task being moved
  let index; // where in it the task was dropped
  let from; // where it was: how many of them were above it; -1 if it was not among them
  if (target === 'lead') {
    if (id === lead) return;
    order = shown.filter((other) => other !== id);
    index = 0;
    from = shown.indexOf(id);
  } else {
    if (!place) return;
    const card = id === lead ? [] : [lead];
    order = [...card, ...place.ids];
    index = place.index + card.length;
    from = id === lead ? 0 : place.from < 0 ? -1 : place.from + card.length;
  }
  const groupOf = (other) => state.tasks.find((t) => t.id === other)?.effective_urgency;
  const own = task.effective_urgency;
  const beside = [order[index - 1], order[index]].filter((other) => other !== undefined).map(groupOf);
  const group = beside.includes(own) ? own : beside[0];
  if (!URGENCY_LABEL[group]) return;
  const inGroup = (other) => groupOf(other) === group;
  await dropOnGroup(id, group, zone, {
    ids: order.filter(inGroup),
    index: order.slice(0, index).filter(inGroup).length,
    from: from < 0 || own !== group ? -1 : order.slice(0, from).filter(inGroup).length,
  });
  // There are no headings here to show that it changed group, so say so.
  const now = state.tasks.find((t) => t.id === id);
  if (group !== own && now?.status === 'open' && now.effective_urgency === group && !document.querySelector('.toast:not(.is-leaving)')) {
    toast(`Moved ${group === 'now' ? 'up' : 'down'} to ${URGENCY_LABEL[group]}`);
  }
}

// ---- events ----

document.addEventListener('click', (event) => {
  // Buttons only: the page body also carries data-tab, for styling.
  const tabButton = event.target.closest('button[data-tab]');
  if (tabButton) return selectTab(tabButton.dataset.tab);
  const whose = event.target.closest('[data-who]');
  if (whose) {
    localStorage.setItem('duo.who', whose.dataset.who);
    return setWho(whose.dataset.who);
  }
  const pick = event.target.closest('#filter [data-filter]');
  if (pick) { setFilter(pick.dataset.filter); refreshClosed(); return undefined; }
  if (event.target.closest('#more')) {
    const theme = THEMES.find((t) => t.id === currentTheme());
    return appMenu(event.target.closest('#more'), [
      { label: 'Theme…', hint: `Now: ${theme.name}`, swatch: theme.accent, onSelect: openThemePicker },
      { label: 'Time this week…', hint: 'Where the hours went', onSelect: openTimeSummary },
      { label: 'Notifications…', hint: 'For this device', onSelect: openNotifications },
      { label: 'Sort by due date…', hint: state.filter === 'all' ? 'Replaces the order you dragged' : `Replaces the order you dragged in ${categoryById(state.filter)?.name ?? 'this list'}`, onSelect: sortByDue },
      ...(/Android/.test(navigator.userAgent) ? [{ label: 'Home-screen widget…', hint: 'Install it on this phone', onSelect: () => { location.href = '/widget/'; } }] : []),
      ...(/Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent) ? [{ label: 'Status bar icon…', hint: 'Install it on this computer', onSelect: () => { location.href = '/linux/'; } }] : []),
    ]);
  }
  const head = event.target.closest('[data-toggle]');
  if (head) return toggle(head.dataset.toggle);
  if (event.target.closest('[data-needs-toggle]')) {
    needsClosed = !needsClosed;
    localStorage.setItem('duo.needs', needsClosed ? 'closed' : 'open');
    return render();
  }
  if (event.target.closest('[data-needs-all]')) return setFilter('all');
  const cat = event.target.closest('[data-add-cat]');
  if (cat) {
    add.category = cat.dataset.addCat;
    localStorage.setItem('duo.add.category', add.category);
    // Choosing a list here while looking at just one list switches the view to match.
    if (state.filter !== 'all' && categoryById(state.filter)?.name !== add.category) setFilter(state.categories.find((c) => c.name === add.category).id);
    return renderTray();
  }
  const group = event.target.closest('[data-add-group]');
  if (group) {
    add.group = group.dataset.addGroup;
    localStorage.setItem('duo.add.group', add.group);
    return renderTray();
  }
  const heroButton = event.target.closest('[data-hero]');
  if (heroButton) {
    const id = Number(heroButton.closest('[data-task]').dataset.task);
    const task = state.tasks.find((t) => t.id === id);
    if (!task) return undefined;
    if (heroButton.dataset.hero === 'done') return completeWithUndo(id);
    if (heroButton.dataset.hero === 'start') return actions.startTimer(id).catch(showError);
    if (heroButton.dataset.hero === 'stop') return actions.stopTimer().catch(showError);
    return deferMenu(heroButton, task);
  }
  if (event.target.closest('[data-timer-stop]')) return actions.stopTimer().catch(showError);
  const openTask = event.target.closest('[data-open-task]');
  if (openTask) return openSheet(Number(openTask.dataset.openTask));
  return undefined;
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && event.target.matches?.('[data-act="open"]')) event.target.click();
});
document.querySelector('#add').addEventListener('submit', (event) => {
  event.preventDefault();
  submitAdd();
});
// Tapping a chip or the + button must not take focus from the text box: on a phone that would
// close the keyboard and move the button out from under your finger.
document.querySelector('#add').addEventListener('pointerdown', (event) => {
  if (event.target.closest('.add-chip, .add-btn')) event.preventDefault();
});
addInput.addEventListener('input', renderTray);
addInput.addEventListener('focus', renderTray);
addInput.addEventListener('blur', () => setTimeout(renderTray, 0));
addInput.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') { addInput.value = ''; addInput.blur(); }
});

function markRows(id, ticked) {
  for (const node of document.querySelectorAll(`.task[data-task="${id}"]`)) {
    node.classList.toggle('is-completing', ticked);
    const check = node.querySelector('.check');
    check?.classList.toggle('is-checked', ticked);
    check?.setAttribute('aria-label', `${ticked ? 'Undo completing' : 'Complete'} ${node.querySelector('.task-title')?.textContent ?? ''}`);
  }
  // The page now matches what a redraw would produce, so the next redraw has nothing to do here.
  drawn.view = viewHtml(shownTab());
}

async function settleTicked() {
  const entries = [...lingering.values()];
  lingering.clear();
  render(); // the ticked rows leave together and the list closes up
  const saved = (await Promise.all(entries.map((entry) => entry.done))).filter(Boolean);
  const undo = saved.map((task) => task.activity?.[0]?.id).filter(Boolean);
  if (!saved.length) return;
  toast(`${saved.length === 1 ? 'Completed' : `Completed ${saved.length} tasks`}${releaseNote(saved)}`, undo.length ? { action: 'Undo', onAction: async () => { for (const id of undo) await actions.revert(id); } } : {});
}

const onComplete = (id) => {
  const ticked = lingering.get(id);
  if (ticked) {
    // Tapping a ticked row again before it leaves takes the tick back.
    lingering.delete(id);
    markRows(id, false);
    ticked.done.then((task) => task?.activity?.[0] && actions.revert(task.activity[0].id)).catch(showError);
  } else {
    const task = state.tasks.find((t) => t.id === id);
    if (!task) return;
    lingering.set(id, { task: { ...task }, done: null });
    markRows(id, true);
    lingering.get(id).done = actions.complete(id).catch((error) => {
      showError(error);
      lingering.delete(id);
      render();
      return null;
    });
  }
  clearTimeout(lingerTimer);
  if (lingering.size) lingerTimer = setTimeout(settleTicked, 900);
};
bindTaskActions(view, { onComplete });
bindAsks(regions.needs, { onError: showError, onChange: () => render(), onSetPin: openPin });
bindTaskActions(regions.pane, { onComplete });
enableDrag(view, { onDrop: (id, target, zone, place) => (target === 'queue' || target === 'lead' ? dropOnQueue : dropOnGroup)(id, target, zone, place), reorder: true });
mountBanner();
// Turning the phone, or resizing the window, must not leave the category in use scrolled out of sight.
window.addEventListener('resize', () => regions.filter.querySelector('.is-on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
wide.addEventListener('change', () => render());
narrow.addEventListener('change', () => render());
let closedTimer;
subscribe(() => {
  render();
  if (shownTab() === 'done') { clearTimeout(closedTimer); closedTimer = setTimeout(refreshClosed, 300); }
});

// A tapped notification, or a link like /#T-12, opens that task.
function openFromHash(hash) {
  const match = /^#T-(\d+)$/i.exec(hash || '');
  if (!match) return;
  history.replaceState(history.state, '', location.pathname + location.search);
  openSheet(Number(match[1]));
}
navigator.serviceWorker?.addEventListener('message', (event) => {
  if (event.data?.type === 'open-task') openFromHash(event.data.hash);
});
window.addEventListener('hashchange', () => openFromHash(location.hash));

render();
load().then(() => {
  refreshClosed();
  openFromHash(location.hash);
});
connect();
registerWorker();
