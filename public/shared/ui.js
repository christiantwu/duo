// Shared pieces every design uses: the task editor, small menus, toasts, drag between groups,
// category management and the sample-list banner. Each design themes them with CSS variables.
import {
  state, actions, subscribe, onSync, flush, dismissProblems, URGENCIES, URGENCY_LABEL, isDemo, esc, dueInfo, shortDate, addDays, timeAgo, actorName,
  parseQuickAdd, withContext, categoryById, fmtDuration, tickTimers, splitChain, unfinished, freesCount, nowReason, compare, groups, askFor, lockPause, pauseNote,
} from './core.js';
import { askCard, bindAsks, restoreAskDrafts, writingAnswer } from './asks.js';

const $ = (selector, root = document) => root.querySelector(selector);

function el(html) {
  const template = document.createElement('template');
  template.innerHTML = html.trim();
  return template.content.firstElementChild;
}

/** Remove an overlay with its closing animation instead of making it vanish. */
export function leave(node, ms = 170) {
  if (!node || node.dataset.leaving) return;
  node.dataset.leaving = 'true';
  node.classList.add('is-leaving');
  node.classList.remove('is-in');
  node.setAttribute('inert', '');
  setTimeout(() => node.remove(), ms);
}

// ---- toast ----

let toastTimer;
export function toast(message, { action, onAction, tone } = {}) {
  $('.toast:not(.is-leaving)')?.remove();
  clearTimeout(toastTimer);
  const node = el(`<div class="toast ${tone === 'error' ? 'toast-error' : ''}" role="status"><span>${esc(message)}</span>${action ? `<button type="button">${esc(action)}</button>` : ''}</div>`);
  if (action) {
    $('button', node).addEventListener('click', () => {
      leave(node);
      Promise.resolve(onAction()).catch(showError);
    });
  }
  document.body.append(node);
  toastTimer = setTimeout(() => leave(node, 220), action ? 6000 : 3500);
}

export function showError(error) {
  toast(error?.message || 'Something went wrong.', { tone: 'error' });
}

// ---- popover menu ----

let closeMenu = null;
/** items: [{ label, hint?, active?, swatch?, danger?, onSelect }] or { separator: true } */
export function menu(anchor, items, { title } = {}) {
  closeMenu?.();
  const node = el(`<div class="menu" role="menu">${title ? `<div class="menu-title">${esc(title)}</div>` : ''}${items
    .map((item, index) =>
      item.separator
        ? '<div class="menu-sep"></div>'
        : `<button type="button" role="menuitem" data-index="${index}" class="${item.active ? 'is-active' : ''} ${item.danger ? 'is-danger' : ''}">
            ${item.swatch ? `<i class="swatch" style="background:${esc(item.swatch)}"></i>` : ''}
            <span class="menu-label">${esc(item.label)}${item.hint ? `<small>${esc(item.hint)}</small>` : ''}</span>
            ${item.active ? '<span class="menu-check" aria-hidden="true">✓</span>' : ''}
          </button>`,
    )
    .join('')}</div>`);
  document.body.append(node);
  const rect = anchor.getBoundingClientRect();
  const { offsetWidth: width, offsetHeight: height } = node;
  let left = Math.min(Math.max(8, rect.right - width), window.innerWidth - width - 8);
  if (rect.left + width < window.innerWidth - 8 && rect.left < window.innerWidth / 2) left = Math.max(8, rect.left);
  let top = rect.bottom + 6;
  if (top + height > window.innerHeight - 8) top = Math.max(8, rect.top - height - 6);
  node.style.left = `${left}px`;
  node.style.top = `${top}px`;

  const close = () => {
    node.classList.replace('menu', 'menu-out');
    leave(node, 130);
    document.removeEventListener('pointerdown', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('scroll', close, true);
    closeMenu = null;
  };
  const onOutside = (event) => {
    if (!node.contains(event.target)) close();
  };
  const onKey = (event) => {
    if (event.key === 'Escape') { event.stopPropagation(); close(); }
  };
  node.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-index]');
    if (!button) return;
    close();
    Promise.resolve(items[Number(button.dataset.index)].onSelect()).catch(showError);
  });
  setTimeout(() => {
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', close, true);
  });
  closeMenu = close;
  return close;
}

export function urgencyMenu(anchor, task) {
  const items = URGENCIES.map((u) => ({
    label: u.label,
    hint: u.hint,
    active: task.urgency === u.id,
    swatch: `var(--u-${u.id})`,
    onSelect: () => actions.setUrgency(task.id, u.id),
  }));
  // The same as dragging it, for a keyboard or when dragging is awkward: to either end of its
  // group. Due tasks stay together at the top of Now, so the ends are those of its own kind.
  if (task.status === 'open' && !task.held) {
    const peers = groups()[task.effective_urgency].filter((t) => !!t.pinned === !!task.pinned);
    const at = peers.findIndex((t) => t.id === task.id);
    const name = URGENCY_LABEL[task.effective_urgency];
    if (peers.length > 1 && at >= 0) items.push({ separator: true });
    if (at > 0) items.push({ label: `↑ Top of ${name}`, hint: task.pinned ? 'Above the other due tasks' : 'Above the others here', onSelect: () => actions.update(task.id, {}, { move: { before: peers[0].id } }).catch(showError) });
    if (at >= 0 && at < peers.length - 1) items.push({ label: `↓ Bottom of ${name}`, hint: task.pinned ? 'Below the other due tasks' : 'Below the others here', onSelect: () => actions.update(task.id, {}, { move: { after: peers.at(-1).id } }).catch(showError) });
  }
  menu(anchor, items, { title: nowReason(task) ? `Shown under Now because ${nowReason(task)}` : 'Move to' });
}

export function categoryMenu(anchor, task) {
  menu(
    anchor,
    state.categories.map((c) => ({ label: c.name, swatch: c.color, active: task.category_id === c.id, onSelect: () => actions.update(task.id, { category: c.name }) })),
    { title: 'Category' },
  );
}

// ---- common task actions ----

/**
 * What to add to "Completed" or "Dropped" when the change let other tasks off hold: finishing
 * a task makes them ready, dropping it sends them to the Inbox for a look.
 */
export function releaseNote(saved, dropped = false) {
  const released = [saved].flat().flatMap((task) => task?.released ?? []).filter((task) => task.status === (dropped ? 'inbox' : 'open'));
  if (!released.length) return '';
  if (dropped) return released.length === 1 ? ` · “${released[0].title}” is back in the Inbox to check` : ` · ${released.length} tasks are back in the Inbox to check`;
  return released.length === 1 ? ` · “${released[0].title}” is ready` : ` · ${released.length} tasks are ready`;
}

export async function completeWithUndo(id) {
  try {
    const task = await actions.complete(id);
    const entry = task.activity?.[0];
    toast(`Completed${releaseNote(task)}`, entry ? { action: 'Undo', onAction: () => actions.revert(entry.id) } : {});
  } catch (error) {
    showError(error);
  }
}

export async function quickAdd(text, { urgency, category } = {}) {
  // Steps separated by " > " go in as a chain: each one waits for the one before it.
  const steps = splitChain(text).map(parseQuickAdd);
  if (steps.filter((step) => step.title).length > 1) {
    try {
      const shared = Object.assign({}, ...steps.map(({ title, ...rest }) => rest));
      const input = withContext(shared, urgency);
      if (!input.category && category) input.category = category;
      const tasks = await actions.addChain(steps.map((step) => step.title).filter(Boolean), input);
      toast(`Added ${tasks.length} steps as a chain. “${tasks[0].title}” comes first.`, { action: 'Open', onAction: () => openSheet(tasks[0].id) });
      return tasks[0];
    } catch (error) {
      showError(error);
      return null;
    }
  }
  const parsed = parseQuickAdd(text);
  if (!parsed.title) return null;
  try {
    const input = withContext(parsed, urgency);
    if (!input.category && category) input.category = category;
    const task = await actions.add(input);
    if (task.status === 'inbox') {
      const need = task.category ? 'Pick an urgency to sort it.' : task.urgency ? 'Pick a category to sort it.' : '';
      toast(`Added to Inbox${need ? `. ${need}` : ''}`, { action: 'Sort now', onAction: () => openSheet(task.id) });
    } else if (task.status === 'waiting') {
      toast('Added to Waiting');
    } else {
      toast(`Added to ${URGENCY_LABEL[task.effective_urgency]} · ${task.category}`);
    }
    return task;
  } catch (error) {
    showError(error);
    return null;
  }
}

/**
 * Wire the standard controls inside `root`. Markup contract: a task element carries
 * data-task="<id>", and controls inside it carry data-act="complete|urgency|category|open".
 */
export function bindTaskActions(root, { onComplete } = {}) {
  root.addEventListener('click', (event) => {
    const control = event.target.closest('[data-act]');
    const holder = event.target.closest('[data-task]');
    if (!control || !holder || !root.contains(control)) return;
    const id = Number(holder.dataset.task);
    const task = state.tasks.find((t) => t.id === id);
    const act = control.dataset.act;
    if (act === 'open') return openSheet(id);
    // A design that keeps ticked rows on screen handles its own ticks, including taking one back
    // on a task that is already saved as done.
    if (act === 'complete' && onComplete) {
      event.stopPropagation();
      return onComplete(id, holder, control);
    }
    if (!task) return undefined;
    event.stopPropagation();
    if (act === 'complete') {
      holder.classList.add('is-completing');
      return setTimeout(() => completeWithUndo(id), 180);
    }
    if (act === 'urgency') return urgencyMenu(control, task);
    if (act === 'category') return categoryMenu(control, task);
    return undefined;
  });
}

// ---- task editor ----

const STATUS_LABEL = { inbox: 'Inbox', open: 'Open', waiting: 'Waiting', done: 'Done', dropped: 'Dropped' };

function showValue(key, value) {
  if (value === null || value === '') return 'none';
  if (key === 'urgency') return URGENCY_LABEL[value];
  if (key === 'status') return STATUS_LABEL[value];
  if (key === 'due_date' || key === 'not_before') return shortDate(value);
  if (key === 'owner') return value === 'me' ? 'you' : 'agent';
  return String(value).length > 50 ? `${String(value).slice(0, 47)}…` : value;
}
const FIELD_NAME = { due_date: 'due date', not_before: 'start date', waiting_on: 'waiting on', blocked_by: 'waits for' };

function describeChange(key, [before, after]) {
  const show = (value) => showValue(key, value);
  const name = FIELD_NAME[key] ?? key;
  if (key === 'notes') return 'edited the notes';
  if (key === 'blocked_by') return after ? `set it to wait for <b>${esc(after)}</b>` : `stopped it waiting for ${esc(before)}`;
  if (key === 'title') return `renamed it to “${esc(show(after))}”`;
  if (key === 'status' && after === 'done') return 'completed it';
  if (key === 'status' && after === 'dropped') return 'dropped it';
  return `${name}: ${esc(show(before))} → <b>${esc(show(after))}</b>`;
}

let sheet = null;

export function closeSheet() {
  if (!sheet) return;
  if (history.state?.todoSheet) history.back();
  else sheet.teardown();
}

// ---- ask before something that cannot be undone ----

/**
 * A small yes/no dialog. `lines` are the plain-language consequences, each its own paragraph.
 * Resolves true only if the confirming button is pressed; closing, Escape or Keep it give false.
 * "Keep it" takes the focus, so a stray Enter never deletes anything.
 */
export function confirmAction({ title, lines = [], confirmLabel = 'Yes', cancelLabel = 'Cancel' }) {
  return new Promise((resolve) => {
    const wrap = el(`
      <div class="dialog-wrap">
        <div class="sheet-backdrop" data-close></div>
        <section class="dialog dialog-ask" role="dialog" aria-modal="true" aria-label="${esc(title)}">
          <header class="sheet-head"><span class="sheet-ref">${esc(title)}</span><span class="sheet-state"></span><button type="button" class="icon-btn" data-close aria-label="Close">✕</button></header>
          <div class="ask-body">${lines.map((line) => `<p>${line}</p>`).join('')}</div>
          <div class="ask-actions">
            <button type="button" class="btn" data-cancel>${esc(cancelLabel)}</button>
            <button type="button" class="btn btn-danger" data-confirm>${esc(confirmLabel)}</button>
          </div>
        </section>
      </div>`);
    const finish = (answer) => {
      document.removeEventListener('keydown', onKey, true);
      leave(wrap);
      resolve(answer);
    };
    // Escape closes this dialog only, not the task editor underneath it.
    const onKey = (event) => {
      if (event.key === 'Escape') { event.stopPropagation(); finish(false); }
    };
    wrap.addEventListener('click', (event) => {
      if (event.target.closest('[data-confirm]')) return finish(true);
      if (event.target.closest('[data-close]') || event.target.closest('[data-cancel]')) return finish(false);
      return undefined;
    });
    document.addEventListener('keydown', onKey, true);
    document.body.append(wrap);
    $('[data-cancel]', wrap).focus();
  });
}

// ---- choose a task (to wait for) ----

/**
 * A small search-and-pick dialog over the open tasks. `exclude`: ids that cannot be chosen.
 * With `onCreate`, what is typed can also be added as a new task: onCreate(title).
 */
export function pickTask({ title = 'Choose a task', exclude = new Set(), onPick, onCreate = null }) {
  const wrap = el(`
    <div class="dialog-wrap pick-wrap">
      <div class="sheet-backdrop" data-close></div>
      <section class="dialog dialog-pick" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <header class="sheet-head"><span class="sheet-ref">${esc(title)}</span><span class="sheet-state"></span><button type="button" class="icon-btn" data-close aria-label="Close">✕</button></header>
        <div class="pick-search"><input class="input" type="search" placeholder="${onCreate ? 'Search, or type a new task' : 'Search your tasks'}" aria-label="${onCreate ? 'Search, or type a new task' : 'Search your tasks'}" autocomplete="off" maxlength="300"></div>
        <ul class="pick-list"></ul>
      </section>
    </div>`);
  const input = $('input', wrap);
  const list = $('.pick-list', wrap);
  const typed = () => input.value.replace(/\s+/g, ' ').trim();
  let matches = 0;
  const draw = () => {
    const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
    const found = state.tasks
      .filter((t) => !exclude.has(t.id))
      .filter((t) => words.every((word) => `${t.ref} ${t.title} ${t.category ?? ''}`.toLowerCase().includes(word)))
      .sort(compare);
    matches = found.length;
    // What was typed can be a task that does not exist yet: offered below the ones that match.
    const create = !onCreate ? ''
      : typed() ? `<li class="pick-new"><button type="button" data-create><span class="pick-title">+ Add “${esc(typed())}” as a new task</span><span class="pick-meta">This task will wait for it</span></button></li>`
      : '<li class="pick-empty pick-tip">Not on your list yet? Type its name above to add it.</li>';
    list.innerHTML = (found.length
      ? found.slice(0, 40).map((t) => `<li><button type="button" data-pick="${t.id}"><span class="pick-title">${esc(t.title)}</span><span class="pick-meta">${esc([t.ref, t.category, t.status === 'open' ? (t.held ? 'Blocked' : URGENCY_LABEL[t.effective_urgency]) : STATUS_LABEL[t.status]].filter(Boolean).join(' · '))}</span></button></li>`).join('')
      : `<li class="pick-empty">${words.length ? 'No open task matches.' : 'There are no other open tasks.'}</li>`) + create;
  };
  const createNow = () => {
    const name = typed();
    if (!name) return undefined;
    close();
    return Promise.resolve(onCreate(name)).catch(showError);
  };
  const close = () => {
    document.removeEventListener('keydown', onKey, true);
    leave(wrap);
  };
  // Escape closes this dialog only, not the task editor underneath it.
  const onKey = (event) => {
    if (event.key === 'Escape') { event.stopPropagation(); close(); }
  };
  input.addEventListener('input', draw);
  // Enter adds what was typed when nothing on the list matches it.
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && onCreate && !matches) { event.preventDefault(); createNow(); }
  });
  wrap.addEventListener('click', (event) => {
    if (event.target.closest('[data-close]')) return close();
    if (onCreate && event.target.closest('[data-create]')) return createNow();
    const pick = event.target.closest('[data-pick]');
    if (!pick) return undefined;
    close();
    return Promise.resolve(onPick(Number(pick.dataset.pick))).catch(showError);
  });
  document.addEventListener('keydown', onKey, true);
  document.body.append(wrap);
  draw();
  // On a phone the keyboard would cover the list, so the search box takes focus only on a laptop.
  if (matchMedia('(hover: hover)').matches) input.focus();
}

export async function openSheet(idLike) {
  // A task added offline is renumbered by the server once it is sent.
  const id = actions.realId(idLike);
  // Going from one task to a linked one swaps the editor in place, so Back still closes it in one step.
  const replacing = !!sheet && !!history.state?.todoSheet;
  if (sheet) sheet.teardown();
  // Open at once with what the list already knows; the history arrives a moment later.
  let task = state.tasks.find((t) => t.id === id) ?? null;
  let historyLoaded = false;
  if (!task) {
    try {
      task = await actions.fetchTask(id);
      historyLoaded = true;
    } catch (error) {
      return showError(error);
    }
  }

  const wrap = el(`
    <div class="sheet-wrap">
      <div class="sheet-backdrop" data-close></div>
      <section class="sheet" role="dialog" aria-modal="true" aria-label="Task details">
        <header class="sheet-head">
          <span class="sheet-ref"></span>
          <span class="sheet-state"></span>
          <button type="button" class="icon-btn" data-close aria-label="Close">✕</button>
        </header>
        <div class="sheet-body">
          <textarea class="sheet-title" rows="1" aria-label="Title" maxlength="300"></textarea>
          <div data-part="ask" hidden></div>
          <div data-part="top"></div>
          <div class="field" data-part="links"></div>
          <div class="field" data-part="time"></div>
          <label class="field" data-part="waiting-field" hidden>
            <span class="field-label">Waiting on</span>
            <input class="input" data-field="waiting_on" placeholder="Who or what is this waiting on?" maxlength="300">
          </label>
          <label class="field">
            <span class="field-label">Notes</span>
            <textarea class="input sheet-notes" rows="3" placeholder="Background, links, what done looks like"></textarea>
          </label>
          <div class="field">
            <span class="field-label">Activity</span>
            <form class="comment-form">
              <input class="input" name="text" placeholder="Add a note" autocomplete="off" maxlength="4000">
              <button type="submit" class="btn">Add</button>
            </form>
            <ol class="activity" data-part="activity"></ol>
          </div>
        </div>
      </section>
    </div>`);

  const title = $('.sheet-title', wrap);
  const notes = $('.sheet-notes', wrap);
  const waitingOn = $('[data-field="waiting_on"]', wrap);
  const grow = (area) => {
    area.style.height = 'auto';
    area.style.height = `${area.scrollHeight}px`;
  };

  const chip = (group, value, label, active, style = '') =>
    `<button type="button" class="chip ${active ? 'is-on' : ''}" data-set="${group}" data-value="${esc(value)}" style="${style}" aria-pressed="${active}">${esc(label)}</button>`;

  // A question an agent is waiting on you for, answered right here.
  function renderAsk() {
    const part = $('[data-part="ask"]', wrap);
    if (writingAnswer(part)) return; // not under your fingers; it catches up when you leave the box
    const ask = askFor(task.id);
    const html = ask ? askCard(ask, { heading: true }) : '';
    part.hidden = !ask;
    if (part.dataset.html === html) return;
    part.dataset.html = html;
    part.innerHTML = html;
    restoreAskDrafts(part);
  }

  function render() {
    const active = ['inbox', 'open', 'waiting'].includes(task.status);
    renderAsk();
    $('.sheet-ref', wrap).textContent = task.ref;
    $('.sheet-state', wrap).textContent = task.held ? 'Blocked' : STATUS_LABEL[task.status] + (task.status === 'waiting' && task.waiting_on ? ` on ${task.waiting_on}` : '');
    $('.sheet', wrap).dataset.status = task.status;
    if (document.activeElement !== title) { title.value = task.title; grow(title); }
    if (document.activeElement !== notes) { notes.value = task.notes; grow(notes); }
    if (document.activeElement !== waitingOn) waitingOn.value = task.waiting_on;
    $('[data-part="waiting-field"]', wrap).hidden = task.status !== 'waiting';

    const due = dueInfo(task);
    const pushed = nowReason(task);
    const sortHint = task.status === 'inbox'
      ? `<p class="hint hint-strong">${!task.category && !task.urgency ? 'Pick a category and an urgency to move this out of the Inbox.' : !task.category ? 'Pick a category to move this out of the Inbox.' : 'Pick an urgency to move this out of the Inbox.'}</p>`
      : '';
    $('[data-part="top"]', wrap).innerHTML = `
      <div class="sheet-actions">
        ${active ? '<button type="button" class="btn btn-primary" data-do="complete">✓ Complete</button>' : ''}
        ${task.status === 'open' || task.status === 'inbox' ? '<button type="button" class="btn" data-do="wait">Waiting on…</button>' : ''}
        ${task.status === 'waiting' ? '<button type="button" class="btn" data-do="resume">Resume</button>' : ''}
        ${active ? '<button type="button" class="btn btn-quiet" data-do="drop">Drop</button>' : '<button type="button" class="btn btn-primary" data-do="reopen">Reopen</button>'}
        ${active ? '' : '<button type="button" class="btn btn-quiet btn-delete" data-do="delete">Delete…</button>'}
      </div>
      ${sortHint}
      <div class="field">
        <span class="field-label">Category</span>
        <div class="chips">${state.categories.map((c) => chip('category', c.name, c.name, task.category_id === c.id, `--chip:${esc(c.color)}`)).join('')}</div>
      </div>
      <div class="field">
        <span class="field-label">Urgency</span>
        <div class="chips">${URGENCIES.map((u) => chip('urgency', u.id, u.label, task.urgency === u.id, `--chip:var(--u-${u.id})`)).join('')}</div>
        ${pushed ? `<p class="hint">Showing under Now because ${esc(pushed)}.</p>` : ''}
      </div>
      <div class="field">
        <span class="field-label">Due</span>
        <div class="date-row">
          <input class="input" type="date" data-date="due_date" value="${esc(task.due_date ?? '')}" aria-label="Due date">
          ${due ? `<span class="due due-${due.tone}">${esc(due.text)}</span>` : ''}
        </div>
        <div class="chips chips-small">
          ${chip('due_date', state.today, 'Today', task.due_date === state.today)}
          ${chip('due_date', addDays(state.today, 1), 'Tomorrow', task.due_date === addDays(state.today, 1))}
          ${chip('due_date', addDays(state.today, 7), 'In a week', task.due_date === addDays(state.today, 7))}
          ${task.due_date ? chip('due_date', '', 'No date', false) : ''}
        </div>
      </div>
      <div class="field-pair">
        <label class="field">
          <span class="field-label">Not before</span>
          <input class="input" type="date" data-date="not_before" value="${esc(task.not_before ?? '')}">
        </label>
        <div class="field">
          <span class="field-label">Owner</span>
          <div class="chips">${chip('owner', 'me', 'Me', task.owner === 'me')}${chip('owner', 'agent', 'Agent', task.owner === 'agent')}</div>
        </div>
      </div>`;

    renderLinks();
    renderTime();
    if (!task.activity && !historyLoaded) {
      $('[data-part="activity"]', wrap).innerHTML = '<li class="activity-loading">Loading history…</li>';
      return;
    }
    const offlineNote = !task.offlineCopy ? ''
      : task.id < 0 ? '<li class="activity-loading">Added on this device and not sent yet. It gets its number when you reconnect.</li>'
      : task.historyMissing ? '<li class="activity-loading">This task\'s history is not on this device yet. It shows when you are back online.</li>'
      : '<li class="activity-loading">Offline: this is the history as it was when you last opened the task.</li>';
    $('[data-part="activity"]', wrap).innerHTML = offlineNote + (task.activity ?? [])
      .map((entry) => {
        const who = `<b class="${entry.actor === 'you' ? '' : 'by-agent'}">${esc(actorName(entry.actor))}</b>`;
        let body;
        // A change made offline that lost to a newer one: shown with its values, and a way to apply it after all.
        const setAside = entry.kind === 'comment' && entry.changes ? Object.entries(entry.changes) : null;
        const stillDiffers = setAside?.some(([key, [, asked]]) => String((key === 'blocked_by' ? (task.blocked_by ?? []).map((b) => b.ref).join(', ') : task[key]) ?? '') !== String(asked ?? ''));
        if (entry.kind === 'create') body = `${who} added this task`;
        else if (setAside) {
          body = `${who} <span class="comment">${esc(entry.text)}</span> ${setAside.map(([key, [kept, asked]]) => `${esc(FIELD_NAME[key] ?? key)}: you chose <b>${esc(showValue(key, asked))}</b>, kept ${esc(showValue(key, kept))}`).join('; ')}`;
        } else if (entry.kind === 'comment') body = `${who} <span class="comment">${esc(entry.text)}</span>`;
        else {
          body = `${who} ${Object.entries(entry.changes ?? {}).map(([key, pair]) => describeChange(key, pair)).join(', ')}`;
          if (entry.text) body += ` <span class="comment">${esc(entry.text)}</span>`;
        }
        const undo = setAside ? (stillDiffers ? `<button type="button" class="link" data-apply="${entry.id}">Use mine after all</button>` : '')
          : entry.kind === 'update' && !entry.reverted_by && !entry.text.startsWith('Undid ')
          ? `<button type="button" class="link" data-undo="${esc(entry.id)}">Undo</button>`
          : entry.reverted_by ? '<span class="undone">undone</span>' : '';
        return `<li class="${entry.reverted_by ? 'is-undone' : ''}${entry.pending ? ' is-unsent' : ''}"><div>${body}</div><div class="activity-meta"><time title="${esc(new Date(entry.at).toLocaleString())}">${esc(timeAgo(entry.at))}</time>${entry.pending ? '<span class="unsent">not sent yet</span>' : ''}${undo}</div></li>`;
      })
      .join('');
  }

  // ---- what this task waits for, and what waits for it ----

  function renderLinks() {
    const part = $('[data-part="links"]', wrap);
    // Leave the section alone while you are typing a next step.
    if (part.contains(document.activeElement) && document.activeElement.matches('input')) return;
    const active = ['inbox', 'open', 'waiting'].includes(task.status);
    const waitsFor = task.blocked_by ?? [];
    const then = task.blocks ?? [];
    const line = (other, removable) => {
      const closed = other.status === 'done' ? 'Done' : other.status === 'dropped' ? 'Dropped' : '';
      return `<li class="${closed ? 'is-closed' : ''}">
        <button type="button" class="link-open" data-open-link="${other.id}"><span class="link-ref">${esc(other.ref)}</span>${esc(other.title)}</button>
        ${closed ? `<span class="link-state">${closed}</span>` : ''}
        ${removable ? `<button type="button" class="link" data-unlink="${other.id}" aria-label="Stop waiting for ${esc(other.ref)}">Remove</button>` : ''}
      </li>`;
    };
    const left = unfinished(task).length;
    const note = !waitsFor.length ? ''
      : !active ? ''
      : !left ? '<p class="hint">All finished, so this task is ready.</p>'
      : task.held ? '<p class="hint">Kept off the list until then. It comes back by itself, and you are told when it does.</p>'
      : task.status === 'open' ? '<p class="hint hint-strong">It is due, so it stays on the list even though it cannot be started yet.</p>'
      : '';
    part.hidden = !active && !waitsFor.length && !then.length;
    part.innerHTML = `
      ${active || waitsFor.length ? `
        <span class="field-label">Waits for</span>
        ${waitsFor.length ? `<ul class="link-list">${waitsFor.map((other) => line(other, active)).join('')}</ul>` : ''}
        ${note}
        ${active ? `<div><button type="button" class="btn" data-do="link">${waitsFor.length ? '+ Another task' : '+ Wait for another task…'}</button></div>` : ''}` : ''}
      ${active || then.length ? `
        <span class="field-label field-label-gap">Then</span>
        ${then.length ? `<ul class="link-list">${then.map((other) => line(other, false)).join('')}</ul>` : ''}
        ${active ? `<form class="next-form"><input class="input" name="title" placeholder="Next step, after this one" autocomplete="off" maxlength="300" aria-label="Next step"><button type="submit" class="btn">Add</button></form>` : ''}` : ''}`;
  }

  wrap.addEventListener('click', (event) => {
    const open = event.target.closest('[data-open-link]');
    if (open) return openSheet(Number(open.dataset.openLink));
    const unlink = event.target.closest('[data-unlink]');
    if (unlink) return save({ blocked_by: (task.blocked_by ?? []).map((b) => b.id).filter((other) => other !== Number(unlink.dataset.unlink)) });
    if (event.target.closest('[data-do="link"]')) {
      const taken = new Set([task.id, ...(task.blocked_by ?? []).map((b) => b.id), ...(task.blocks ?? []).map((b) => b.id)]);
      const waitFor = (other) => save({ blocked_by: [...(task.blocked_by ?? []).map((b) => b.id), other] });
      return pickTask({
        title: 'Wait for which task?',
        exclude: taken,
        onPick: waitFor,
        // A task that is not on the list yet: added in the same category and group, in this
        // task's place on the list, since it is what has to be done first.
        onCreate: async (title) => {
          const added = await actions.add({ title, category: task.category ?? undefined, urgency: task.urgency ?? undefined }, { move: { before: task.id } });
          await waitFor(added.id);
          if ((task.blocked_by ?? []).some((b) => b.id === actions.realId(added.id))) toast(`Added “${added.title}”. This task now waits for it.`);
        },
      });
    }
    return undefined;
  });
  wrap.addEventListener('submit', async (event) => {
    const form = event.target;
    if (!form.matches('.next-form')) return;
    event.preventDefault();
    const steps = splitChain(form.elements.title.value);
    if (!steps.length) return;
    form.reset();
    document.activeElement?.blur?.();
    try {
      const shared = { category: task.category ?? undefined, urgency: task.urgency ?? undefined };
      if (steps.length > 1) await actions.addChain(steps, shared, { after: task.id });
      else await actions.add({ ...shared, title: steps[0], blocked_by: [task.id] });
      task = await actions.fetchTask(task.id);
      if (sheet?.id === task.id) render();
      toast(steps.length > 1 ? `Added ${steps.length} steps after this one` : 'Added. It appears on the list when this one is finished.');
    } catch (error) {
      showError(error);
    }
  });

  // ---- time spent on this task ----
  let editingTime = null; // id of the entry whose length is being changed

  function renderTime() {
    const part = $('[data-part="time"]', wrap);
    // Leave the section alone while you are typing in it.
    if (part.contains(document.activeElement) && document.activeElement.matches('input')) return;
    const active = ['inbox', 'open', 'waiting'].includes(task.status);
    const running = state.timer?.task_id === task.id;
    const totals = [`You ${fmtDuration(task.time_you ?? 0)}`];
    if (task.time_agents) totals.push(`Agents ${fmtDuration(task.time_agents)}`);
    const when = (entry) => {
      const date = new Date(entry.started_at);
      const day = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      return entry.source === 'timer' ? `${day}, ${date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}` : day;
    };
    const entries = (task.time ?? []).filter((entry) => !entry.running);
    part.innerHTML = `
      <span class="field-label">Time</span>
      <div class="time-top">
        ${active ? `<button type="button" class="btn btn-timer ${running ? 'is-running' : ''}" data-time="${running ? 'stop' : 'start'}">${running ? '<i class="pulse"></i>Stop · <span data-timer></span>' : '▶ Start timer'}</button>` : ''}
        <span class="time-total">${totals.join(' · ')}</span>
      </div>
      ${entries.length ? `<ul class="time-list">${entries.map((entry) => `
        <li class="${entry.flag ? 'is-flagged' : ''}" data-entry="${entry.id}">
          ${entry.flag ? '<p class="time-flag">This timer was left running and stopped itself after 8 hours. How long did you really work?</p>' : ''}
          ${editingTime === entry.id || entry.flag ? `
            <form class="time-edit" data-time-form="${entry.id}">
              <input class="input" type="number" name="minutes" min="1" max="1440" inputmode="numeric" value="${Math.max(1, Math.round(entry.seconds / 60))}" aria-label="Minutes"><span>minutes</span>
              <button type="submit" class="btn btn-primary">Save</button>
              <button type="button" class="btn btn-quiet" data-time="delete">Delete</button>
            </form>` : `
            <div class="time-line">
              <span class="time-len">${esc(fmtDuration(entry.seconds))}</span>
              <span class="time-who ${entry.who === 'you' ? '' : 'by-agent'}">${esc(actorName(entry.who))}</span>
              <span class="time-when">${esc(when(entry))}</span>
              ${entry.pending ? '<span class="unsent">not sent yet</span>' : '<button type="button" class="link" data-time="edit">Change</button>'}
            </div>
            ${entry.note ? `<div class="time-note">${esc(entry.note)}</div>` : ''}`}
        </li>`).join('')}</ul>` : ''}
      <form class="time-add">
        <input class="input" type="number" name="minutes" min="1" max="1440" inputmode="numeric" placeholder="Minutes" aria-label="Minutes to add">
        <input class="input" name="note" placeholder="What for (optional)" maxlength="300" aria-label="What the time was for">
        <button type="submit" class="btn">Add time</button>
      </form>`;
    tickTimers();
  }

  const timeAction = async (work) => {
    try {
      const result = await work();
      if (result?.ref) task = result;
      else task = await actions.fetchTask(task.id);
      editingTime = null;
      if (sheet?.id === task.id) render();
    } catch (error) {
      showError(error);
    }
  };

  wrap.addEventListener('click', (event) => {
    const control = event.target.closest('[data-time]');
    if (!control) return;
    const entryId = Number(control.closest('[data-entry]')?.dataset.entry);
    const what = control.dataset.time;
    if (what === 'start') timeAction(() => actions.startTimer(task.id));
    else if (what === 'stop') timeAction(() => actions.stopTimer());
    else if (what === 'edit') { editingTime = entryId; renderTime(); $(`[data-time-form="${entryId}"] input`, wrap)?.select(); }
    else if (what === 'delete') timeAction(() => actions.deleteTime(entryId));
  });
  wrap.addEventListener('submit', (event) => {
    const form = event.target;
    if (form.matches('.time-add')) {
      event.preventDefault();
      const minutes = Number(form.elements.minutes.value);
      if (!minutes) return form.elements.minutes.focus();
      const note = form.elements.note.value;
      form.reset();
      document.activeElement?.blur?.();
      timeAction(() => actions.addTime(task.id, { minutes, note }));
    } else if (form.matches('.time-edit')) {
      event.preventDefault();
      const minutes = Number(form.elements.minutes.value);
      document.activeElement?.blur?.();
      timeAction(() => actions.updateTime(Number(form.dataset.timeForm), { minutes }));
    }
    return undefined;
  });

  /**
   * Erase a finished task, once. The dialog says plainly what goes with it: logged time (which
   * the weekly total loses) and any link to another task. There is no Undo, only the backup.
   */
  async function deleteWithConfirm() {
    if (state.offline) return toast('Deleting needs a connection. Try again when you are back online.', { tone: 'error' });
    const seconds = (task.time_you ?? 0) + (task.time_agents ?? 0);
    const linked = [...(task.blocked_by ?? []), ...(task.blocks ?? [])];
    const lines = [
      `<b>“${esc(task.title)}”</b> is erased for good: the task, its number ${esc(task.ref)} and everything in its history.`,
      seconds ? `It has <b>${esc(fmtDuration(seconds))}</b> of time logged on it. That time goes with it, so your time totals drop by the same amount.` : '',
      linked.length === 1
        ? `${esc(linked[0].ref)} “${esc(linked[0].title)}” is linked to it. That task stays; only the link between them goes.`
        : linked.length ? `${linked.length} other tasks are linked to it. They stay; only their links to this one go.` : '',
      'There is no Undo. Only the nightly backup can bring it back, and it keeps 30 days.',
    ].filter(Boolean);
    const yes = await confirmAction({ title: `Delete ${task.ref}?`, lines, confirmLabel: 'Delete for good', cancelLabel: 'Keep it' });
    if (!yes) return undefined;
    const gone = await actions.deleteTask(task.id).catch(showError);
    if (!gone) return undefined;
    closeSheet();
    return toast(`Deleted “${gone.title}”`);
  }

  const save = async (fields, options) => {
    try {
      task = await actions.update(task.id, fields, options);
      if (sheet?.id === task.id) render();
    } catch (error) {
      showError(error);
      task = await actions.fetchTask(task.id).catch(() => task);
      render();
    }
  };

  wrap.addEventListener('click', async (event) => {
    if (event.target.closest('[data-close]')) return closeSheet();
    const set = event.target.closest('[data-set]');
    if (set) {
      const { set: field, value } = set.dataset;
      if (set.classList.contains('is-on') && field !== 'due_date') return undefined;
      await save({ [field]: value === '' ? null : value });
      // Where only your tasks, or only the agents', are showing, a task that changes hands leaves
      // the list behind this editor. Say where it went.
      if (field === 'owner' && task.owner === value && state.who !== 'all' && task.status !== 'inbox') {
        toast(value === 'agent' ? 'Handed to an agent. It is under Agents now.' : 'Yours again. It is under Mine now.');
      }
      return undefined;
    }
    const action = event.target.closest('[data-do]')?.dataset.do;
    if (action === 'complete' || action === 'drop') {
      const { id } = task;
      const saved = await actions.update(id, { status: action === 'complete' ? 'done' : 'dropped' }).catch(showError);
      if (!saved) return undefined;
      closeSheet();
      const entry = saved.activity?.[0];
      return toast(`${action === 'complete' ? 'Completed' : 'Dropped'}${releaseNote(saved, action === 'drop')}`, entry ? { action: 'Undo', onAction: () => actions.revert(entry.id) } : {});
    }
    if (action === 'delete') return deleteWithConfirm();
    if (action === 'wait') {
      await save({ status: 'waiting' });
      return waitingOn.focus();
    }
    if (action === 'resume' || action === 'reopen') return save({ status: 'open' });
    const undo = event.target.closest('[data-undo]');
    if (undo) {
      try {
        const id = /^\d+$/.test(undo.dataset.undo) ? Number(undo.dataset.undo) : undo.dataset.undo;
        const back = await actions.revert(id);
        task = await actions.fetchTask(back?.id ?? task.id).catch(() => back ?? task);
        render();
      } catch (error) {
        showError(error);
      }
    }
    const apply = event.target.closest('[data-apply]');
    if (apply) {
      const entry = (task.activity ?? []).find((item) => String(item.id) === apply.dataset.apply);
      if (entry?.changes) await save(Object.fromEntries(Object.entries(entry.changes).map(([key, [, asked]]) => [key, asked])));
    }
    return undefined;
  });
  wrap.addEventListener('change', (event) => {
    const field = event.target.dataset.date;
    if (field) save({ [field]: event.target.value || null });
  });
  bindAsks($('[data-part="ask"]', wrap), { onError: showError, onChange: renderAsk, onSetPin: openPin });
  title.addEventListener('input', () => grow(title));
  title.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); title.blur(); }
  });
  title.addEventListener('blur', () => {
    const value = title.value.trim();
    if (!value) { title.value = task.title; return grow(title); }
    if (value !== task.title) save({ title: value });
    return undefined;
  });
  notes.addEventListener('input', () => grow(notes));
  notes.addEventListener('blur', () => {
    if (notes.value.trim() !== task.notes) save({ notes: notes.value });
  });
  waitingOn.addEventListener('blur', () => {
    if (waitingOn.value.trim() !== task.waiting_on) save({ waiting_on: waitingOn.value });
  });
  waitingOn.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') waitingOn.blur();
  });
  $('.comment-form', wrap).addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = event.target.elements.text;
    if (!input.value.trim()) return;
    try {
      task = await actions.comment(task.id, input.value);
      input.value = '';
      render();
    } catch (error) {
      showError(error);
    }
  });

  const onKey = (event) => {
    if (event.key === 'Escape' && !$('.menu')) closeSheet();
  };
  const onPop = () => sheet?.teardown();
  // Show edits made elsewhere (an agent, another device) while the editor is open.
  let refreshTimer;
  const unsubscribe = subscribe(() => {
    renderAsk();
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(async () => {
      if (!sheet || sheet.id !== task.id) return;
      try {
        task = await actions.fetchTask(task.id);
        render();
      } catch { /* keep what is on screen */ }
    }, 400);
  });

  sheet = {
    // Follows the task: one added offline changes id when the server numbers it.
    get id() { return task.id; },
    teardown() {
      // Save anything still being typed before the editor goes away.
      if (wrap.contains(document.activeElement)) document.activeElement.blur();
      clearTimeout(refreshTimer);
      unsubscribe();
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('popstate', onPop);
      leave(wrap, 230);
      document.documentElement.classList.remove('sheet-open');
      sheet = null;
    },
  };
  document.body.append(wrap);
  document.documentElement.classList.add('sheet-open');
  document.addEventListener('keydown', onKey);
  // The phone's Back button closes the editor instead of leaving the app.
  if (replacing) history.replaceState({ todoSheet: task.id }, '');
  else history.pushState({ todoSheet: task.id }, '');
  window.addEventListener('popstate', onPop);
  render();
  requestAnimationFrame(() => requestAnimationFrame(() => { if (!wrap.dataset.leaving) wrap.classList.add('is-in'); }));
  if (!historyLoaded) {
    const mine = sheet;
    actions.fetchTask(id).then((full) => {
      historyLoaded = true;
      if (sheet !== mine) return;
      task = full;
      render();
    }).catch(showError);
  }
  return undefined;
}

// ---- drag a task onto a group ----

/**
 * Drag tasks between groups with a mouse or, after a short press-and-hold, a finger.
 * Tasks are [data-task] elements; drop targets are [data-drop="<value>"].
 *
 * With `reorder`, a task can also be dropped at a place among the tasks of a group: a line
 * shows where it will land, and onDrop is given that place as its fourth argument,
 * { ids, index, from }: the group's other tasks from top to bottom, where among them it was
 * dropped, and where it was before (-1 if it came from elsewhere).
 */
export function enableDrag(root, { onDrop, hold = 320, reorder = false }) {
  let drag = null; // { item, id, pointerId, startX, startY, ghost, zone, place, line, timer, active }
  let suppressClick = false;

  // Where among a group's tasks the pointer is: above the first task whose middle it is over.
  const placeIn = (zone) => {
    const all = [...zone.querySelectorAll('[data-task]')].filter((node) => node.closest('[data-drop]') === zone);
    const rows = all.filter((node) => node !== drag.item);
    if (!rows.length) return null;
    let index = rows.findIndex((node) => {
      const box = node.getBoundingClientRect();
      return drag.y < box.top + box.height / 2;
    });
    if (index < 0) index = rows.length;
    return { rows, index, from: all.indexOf(drag.item) };
  };

  // Find what is under the pointer: the group, and with `reorder` the place inside it.
  const aim = () => {
    const under = document.elementFromPoint(drag.x, drag.y)?.closest('[data-drop]');
    const zone = under && root.contains(under) ? under : null;
    if (zone !== drag.zone) {
      drag.zone?.classList.remove('is-drop-target');
      zone?.classList.add('is-drop-target');
      drag.zone = zone;
    }
    if (!reorder) return;
    drag.place = zone ? placeIn(zone) : null;
    const { rows, index, from } = drag.place ?? {};
    // No line where dropping would leave the task exactly where it already is.
    if (!rows || index === from) return void (drag.line.hidden = true);
    const above = rows[index - 1]?.getBoundingClientRect();
    const below = rows[index]?.getBoundingClientRect();
    const y = above && below ? (above.bottom + below.top) / 2 : below ? below.top - 3 : above.bottom + 3;
    const box = below ?? above;
    Object.assign(drag.line.style, { left: `${box.left}px`, width: `${box.width}px`, top: `${y - 1.5}px` });
    drag.line.hidden = false;
  };

  const begin = () => {
    const rect = drag.item.getBoundingClientRect();
    drag.active = true;
    drag.offsetX = drag.x - rect.left;
    drag.offsetY = drag.y - rect.top;
    drag.ghost = drag.item.cloneNode(true);
    drag.ghost.classList.add('drag-ghost');
    Object.assign(drag.ghost.style, { width: `${rect.width}px`, left: '0', top: '0' });
    document.body.append(drag.ghost);
    if (reorder) {
      drag.line = el('<div class="drop-line" hidden></div>');
      document.body.append(drag.line);
    }
    drag.item.classList.add('is-dragging');
    document.documentElement.classList.add('dragging');
    if (drag.touch) navigator.vibrate?.(12);
    move();
  };

  const move = () => {
    drag.ghost.style.transform = `translate(${drag.x - drag.offsetX}px, ${drag.y - drag.offsetY}px) rotate(1.5deg)`;
    aim();
    autoScroll();
  };

  // Near an edge, scroll the nearest scrollable area so far-away groups can be reached.
  const autoScroll = () => {
    cancelAnimationFrame(drag.raf);
    const edge = 56;
    let dx = 0;
    let dy = 0;
    if (drag.y < edge) dy = -1; else if (drag.y > window.innerHeight - edge) dy = 1;
    if (drag.x < edge) dx = -1; else if (drag.x > window.innerWidth - edge) dx = 1;
    if (!dx && !dy) return;
    const scrollers = [...root.querySelectorAll('[data-drag-scroll]'), document.scrollingElement];
    const step = () => {
      if (!drag?.active) return;
      for (const node of scrollers) {
        const horizontal = node.dataset?.dragScroll === 'x';
        if (horizontal && dx) node.scrollLeft += dx * 14;
        if (!horizontal && dy) node.scrollTop += dy * 12;
      }
      aim(); // the tasks moved under a pointer that did not
      drag.raf = requestAnimationFrame(step);
    };
    drag.raf = requestAnimationFrame(step);
  };

  const end = (drop) => {
    if (!drag) return;
    clearTimeout(drag.timer);
    cancelAnimationFrame(drag.raf);
    if (drag.active) {
      const { zone, id, place } = drag;
      drag.ghost.remove();
      drag.line?.remove();
      drag.item.classList.remove('is-dragging');
      zone?.classList.remove('is-drop-target');
      document.documentElement.classList.remove('dragging');
      suppressClick = true;
      setTimeout(() => (suppressClick = false), 50);
      const where = place ? { ids: place.rows.map((node) => Number(node.dataset.task)), index: place.index, from: place.from } : null;
      if (drop && zone) Promise.resolve(onDrop(id, zone.dataset.drop, zone, where)).catch(showError);
    }
    drag = null;
  };

  root.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || drag) return;
    const item = event.target.closest('[data-task]');
    if (!item || !root.contains(item) || event.target.closest('[data-act]:not([data-act="open"]), input, textarea, select')) return;
    drag = { item, id: Number(item.dataset.task), pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY, touch: event.pointerType !== 'mouse', active: false };
    if (drag.touch) drag.timer = setTimeout(() => drag && !drag.active && begin(), hold);
  });

  window.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    const distance = Math.hypot(drag.x - drag.startX, drag.y - drag.startY);
    if (!drag.active) {
      if (drag.touch) {
        if (distance > 10) end(false); // the finger moved first: this is a scroll, not a drag
      } else if (distance > 6) begin();
      return;
    }
    move();
  });
  window.addEventListener('pointerup', (event) => {
    if (drag && event.pointerId === drag.pointerId) end(true);
  });
  window.addEventListener('pointercancel', (event) => {
    if (drag && event.pointerId === drag.pointerId) end(false);
  });
  // Once a finger-drag is active, stop the page from scrolling under it.
  window.addEventListener('touchmove', (event) => {
    if (drag?.active) event.preventDefault();
  }, { passive: false });
  root.addEventListener('contextmenu', (event) => {
    if (drag?.touch || event.target.closest('[data-task]')) event.preventDefault();
  });
  root.addEventListener('click', (event) => {
    if (suppressClick) { event.stopPropagation(); event.preventDefault(); }
  }, true);
}

/**
 * A place among a group's tasks, as the two tasks to sit between. Due tasks are kept together
 * at the top of Now, so a task is only ever placed among its own kind: `pinned` says which.
 * Returns { after, before, steps }: `steps` is how far that is from where it was, 0 for nowhere.
 */
function between(place, pinned) {
  const own = (id) => {
    const other = state.tasks.find((t) => t.id === id);
    return !!other && !!other.pinned === pinned;
  };
  const above = place.ids.slice(0, place.index).filter(own);
  const below = place.ids.slice(place.index).filter(own);
  const was = place.from < 0 ? -1 : place.ids.slice(0, place.from).filter(own).length;
  return { after: above.at(-1) ?? null, before: below[0] ?? null, steps: was < 0 ? Infinity : above.length - was };
}

/**
 * Standard drop handler: zones are urgency ids, or "waiting" / "done". `place` (from a drag
 * with `reorder`) is where among the group's tasks it was dropped.
 */
export async function dropOnGroup(id, target, zone, place = null) {
  const task = state.tasks.find((t) => t.id === id);
  if (!task) return;
  if (target === 'done') return void completeWithUndo(id);
  if (URGENCY_LABEL[target]) {
    if (task.status === 'open' && task.effective_urgency === target) {
      // Within its own group: up or down.
      if (!place || place.index === place.from) return;
      const { steps, ...move } = between(place, !!task.pinned);
      if (!steps) return void toast(task.pinned ? 'This is due, so it stays with the other due tasks at the top of Now.' : 'Tasks that are due stay at the top of Now.');
      await actions.update(id, {}, { move });
      return;
    }
    if (task.status === 'open' && task.urgency === target && task.effective_urgency !== target) {
      return void toast(task.needed_for && nowReason(task) !== 'it is due' ? `This stays under Now because ${nowReason(task)}.` : 'This stays under Now because it is due. Change the due date to move it.');
    }
    const fields = { urgency: target };
    if (task.status === 'waiting') fields.status = 'open';
    // Dropping an unsorted task while looking at one category files it there too.
    if (task.category_id === null && state.filter !== 'all') fields.category = categoryById(state.filter)?.name;
    // Into another group: at the place it was dropped, or at the bottom when dropped on the group as a whole.
    const { steps: ignored, ...move } = place ? between(place, false) : {};
    const saved = await actions.update(id, fields, place ? { move } : {});
    if (saved.status === 'inbox') toast('Still in the Inbox until it has a category.', { action: 'Sort now', onAction: () => openSheet(id) });
    else if (saved.held) toast('Urgency saved. It stays under Blocked until what it waits for is finished.');
    else if (saved.effective_urgency !== target) toast(`Urgency saved. It stays under Now because ${nowReason(saved) || 'it is due'}.`);
  }
}

// ---- categories dialog ----

export function openCategories() {
  $('.dialog-wrap:not(.is-leaving)')?.remove();
  const wrap = el(`
    <div class="dialog-wrap">
      <div class="sheet-backdrop" data-close></div>
      <section class="dialog" role="dialog" aria-modal="true" aria-label="Categories">
        <header class="sheet-head"><span class="sheet-ref">Categories</span><span class="sheet-state"></span><button type="button" class="icon-btn" data-close aria-label="Close">✕</button></header>
        <ul class="category-list"></ul>
        <form class="comment-form"><input class="input" name="name" placeholder="New category, e.g. Home" maxlength="40" autocomplete="off"><button class="btn btn-primary" type="submit">Add</button></form>
      </section>
    </div>`);
  const list = $('.category-list', wrap);
  const render = () => {
    list.innerHTML = state.categories
      .map((c) => `<li data-id="${c.id}"><i class="swatch" style="background:${esc(c.color)}"></i><input class="input" value="${esc(c.name)}" maxlength="40" aria-label="Category name"><button type="button" class="link" data-archive>Remove</button></li>`)
      .join('');
  };
  render();
  const unsubscribe = subscribe(() => {
    if (!list.contains(document.activeElement)) render();
  });
  wrap.addEventListener('click', async (event) => {
    if (event.target.closest('[data-close]')) { unsubscribe(); return leave(wrap); }
    if (event.target.closest('[data-archive]')) {
      const id = Number(event.target.closest('li').dataset.id);
      await actions.updateCategory(id, { archived: true }).catch(showError);
    }
    return undefined;
  });
  list.addEventListener('change', async (event) => {
    const id = Number(event.target.closest('li').dataset.id);
    await actions.updateCategory(id, { name: event.target.value }).catch(async (error) => { showError(error); render(); });
  });
  $('form', wrap).addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = event.target.elements.name;
    if (!input.value.trim()) return;
    await actions.addCategory(input.value).then(() => { input.value = ''; render(); }).catch(showError);
  });
  document.body.append(wrap);
}

// ---- the PIN for locked questions ----

/**
 * Set the PIN, or change it. Opened from the ⋯ menu, and from a locked question when no PIN is
 * set yet. What is typed here goes to the server once, with the request, and is not kept.
 */
export function openPin() {
  $('.dialog-wrap:not(.is-leaving)')?.remove();
  const wrap = el(`
    <div class="dialog-wrap">
      <div class="sheet-backdrop" data-close></div>
      <section class="dialog dialog-pin" role="dialog" aria-modal="true" aria-label="PIN for locked questions">
        <header class="sheet-head"><span class="sheet-ref">PIN for locked questions</span><span class="sheet-state"></span><button type="button" class="icon-btn" data-close aria-label="Close">✕</button></header>
        <form class="pin-form" autocomplete="off" novalidate></form>
      </section>
    </div>`);
  const form = $('form', wrap);
  const box = (name, label) => `<label class="pin-field"><span>${label}</span><input class="input pin-box" name="${name}" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="off" autocorrect="off" spellcheck="false" placeholder="6 digits"></label>`;
  let problem = '';
  const render = () => {
    const lock = state.lock ?? {};
    const paused = lock.ready && lockPause() > 0;
    const since = lock.set_at ? new Date(lock.set_at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
    const sample = lock.sample_pin ? `<p class="pin-sample">This is the sample list. Its PIN is <b>${esc(lock.sample_pin)}</b>.</p>` : '';
    const about = lock.ready
      ? `<p><b>A PIN is set</b>${since ? ` (since ${esc(since)})` : ''}. You type it each time you answer a locked question.</p>
         <p>To change it, type the current PIN and then the new one.</p>`
      : `<p>Some questions from agents are <b>locked</b>: the ones that pay, file, sign or delete something. Answering one takes this PIN, typed each time.</p>
         <p>Choose 6 digits you will remember. Five wrong tries in a row pause locked questions for 15 minutes.</p>`;
    const forgot = `<p class="pin-forgot">${lock.ready ? 'Forgotten it? It' : 'If you ever forget it, it'} cannot be reset from the app. On the computer that runs your list, run <code>node src/reset-pin.js</code> in the app’s folder, then set a new PIN here.</p>`;
    form.innerHTML = `
      <div class="pin-about">${about}${sample}</div>
      ${paused ? `<p class="ask-lock" role="note">${esc(pauseNote())}</p>` : `
        <div class="pin-fields">
          ${lock.ready ? box('current', 'Current PIN') : ''}
          ${box('pin', lock.ready ? 'New PIN' : 'PIN')}
          ${box('again', lock.ready ? 'New PIN again' : 'PIN again')}
        </div>`}
      <p class="pin-problem" role="alert" ${problem ? '' : 'hidden'}>${esc(problem)}</p>
      ${forgot}
      <div class="ask-actions">
        <button type="button" class="btn" data-close>${paused ? 'Close' : 'Cancel'}</button>
        ${paused ? '' : `<button type="submit" class="btn btn-primary">${lock.ready ? 'Change PIN' : 'Set PIN'}</button>`}
      </div>`;
  };
  const close = () => {
    document.removeEventListener('keydown', onKey, true);
    unsubscribe();
    leave(wrap);
  };
  const onKey = (event) => {
    if (event.key === 'Escape') { event.stopPropagation(); close(); }
  };
  // What kind of form this is (set, change, paused) follows the list: a PIN set on another
  // device, or a pause running out, shows here too. Never while you are typing.
  let shape = '';
  const shapeNow = () => `${state.lock?.ready}|${lockPause() > 0}|${state.lock?.sample_pin ?? ''}`;
  const unsubscribe = subscribe(() => {
    if (shapeNow() === shape || form.contains(document.activeElement)) return;
    shape = shapeNow();
    render();
  });
  wrap.addEventListener('click', (event) => {
    if (event.target.closest('[data-close]')) close();
  });
  form.addEventListener('input', (event) => {
    if (!event.target.matches('.pin-box')) return;
    const digits = event.target.value.replace(/\D/g, '').slice(0, 6);
    if (digits !== event.target.value) event.target.value = digits;
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const value = (name) => form.elements[name]?.value ?? '';
    const changing = !!form.elements.current;
    const fail = (message, field) => {
      problem = message;
      const pin = value('pin');
      const again = value('again');
      shape = shapeNow();
      render();
      // Keep what was typed for the new PIN unless that is what was wrong; the current PIN is always typed again.
      if (field !== 'pin' && form.elements.pin) { form.elements.pin.value = pin; form.elements.again.value = again; }
      form.elements[field]?.focus();
    };
    if (changing && !/^\d{6}$/.test(value('current'))) return fail('Type your current PIN: 6 digits.', 'current');
    if (!/^\d{6}$/.test(value('pin'))) return fail('A PIN is exactly 6 digits.', 'pin');
    if (value('pin') !== value('again')) return fail('The two do not match. Type the new PIN the same way twice.', 'pin');
    const submit = $('[type="submit"]', form);
    submit.disabled = true;
    try {
      const { changed } = await actions.setPin({ pin: value('pin'), current: value('current') });
      close();
      toast(changed ? 'PIN changed. Use the new one from now on.' : 'PIN set. You will type it for each locked question.');
    } catch (error) {
      fail(error.message, error.status === 403 ? 'current' : 'pin');
    }
    return undefined;
  });
  document.addEventListener('keydown', onKey, true);
  shape = shapeNow();
  render();
  document.body.append(wrap);
  form.querySelector('.pin-box')?.focus();
}

// ---- app menu and sample-list banner ----

/** The ⋯ menu. `extra` lets a design add its own entries, such as a theme picker. */
export function appMenu(anchor, extra = []) {
  const here = location.pathname.replace(/^\/demo/, '');
  menu(anchor, [
    ...extra,
    { label: 'Categories…', onSelect: openCategories },
    { label: 'PIN for locked questions…', hint: state.lock?.ready ? 'Change it' : 'Not set yet', onSelect: openPin },
    { label: 'Switch design', onSelect: () => { location.href = '../?pick'; } },
    { separator: true },
    ...(isDemo
      ? [
          { label: 'Reset sample tasks', onSelect: () => actions.resetDemo().then(() => toast('Sample tasks restored')) },
          { label: 'Open my real list', onSelect: () => { location.href = here; } },
        ]
      : [{ label: 'Open the sample list', onSelect: () => { location.href = `/demo${here}`; } }]),
  ]);
}

/** "2:14 PM", or "Mon 2:14 PM" when that was not today. */
function clockTime(ms) {
  const date = new Date(ms);
  const sameDay = date.toDateString() === new Date().toDateString();
  return date.toLocaleString('en-US', sameDay ? { hour: 'numeric', minute: '2-digit' } : { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

/** The strip above the app: the sample-list note, and what you need to know about the connection. */
export function mountBanner(target = $('#banner')) {
  if (!target) return;
  const sample = isDemo ? '<div class="demo-banner"><span><b>Sample list.</b> Try anything; your real list is untouched.</span><a href="../?pick">Designs</a></div>' : '';
  const count = (n) => (n === 1 ? '1 change' : `${n} changes`);
  let drawn = null;
  const draw = () => {
    const bars = [];
    if (state.offline && state.loaded) {
      bars.push(`<div class="status-bar status-offline" role="status"><span><b>Offline.</b> ${state.pending
        ? `${count(state.pending)} saved on this device, to send when you reconnect.`
        : `Showing your list as of ${esc(clockTime(state.syncedAt))}. Changes are saved here and sent when you reconnect.`}</span></div>`);
    } else if (state.pending && state.syncError) {
      bars.push(`<div class="status-bar status-problem" role="status"><span>${count(state.pending)} could not be sent yet: ${esc(state.syncError)}</span><button type="button" data-sync>Try again</button></div>`);
    }
    if (state.problems.length) {
      const [first] = state.problems;
      bars.push(`<div class="status-bar status-problem" role="alert"><span><b>${state.problems.length === 1 ? 'A change made offline was not saved.' : `${state.problems.length} changes made offline were not saved.`}</b> ${esc(first.label)}: ${esc(first.error)}</span><button type="button" data-dismiss>OK</button></div>`);
    }
    if (state.updateReady) bars.push('<div class="status-bar" role="status"><span>A newer version of the app is ready.</span><button type="button" data-reload>Reload</button></div>');
    const html = sample + bars.join('');
    if (html === drawn) return;
    drawn = html;
    target.innerHTML = html;
  };
  target.addEventListener('click', (event) => {
    if (event.target.closest('[data-reload]')) location.reload();
    if (event.target.closest('[data-sync]')) flush();
    if (event.target.closest('[data-dismiss]')) dismissProblems();
  });
  subscribe(draw);
  draw();
  // Changes kept while offline have just been sent: say so, and say if any lost to a newer change.
  onSync((report) => {
    if (!report.sent) return;
    const aside = report.setAside.length;
    const note = aside ? ` ${aside === 1 ? 'One was' : `${aside} were`} set aside because a newer change was already there.` : '';
    const first = report.setAside.find((item) => item.task_id);
    toast(`Sent ${count(report.sent)} made offline.${note}`, first ? { action: 'Show', onAction: () => openSheet(first.task_id) } : {});
  });
}

/** The Work / Personal / Both switch. Returns HTML; clicks are handled by bindFilter. */
export function filterSwitch() {
  const options = [...state.categories.map((c) => ({ value: c.id, label: c.name, color: c.color })), { value: 'all', label: state.categories.length === 2 ? 'Both' : 'All' }];
  return options
    .map((o) => `<button type="button" data-filter="${o.value}" class="${state.filter === o.value ? 'is-on' : ''}" aria-pressed="${state.filter === o.value}" ${o.color ? `style="--chip:${esc(o.color)}"` : ''}>${esc(o.label)}</button>`)
    .join('');
}

/**
 * The small facts under a task title, as spans a design can style: category, due date,
 * start date, waiting-on, agent ownership and a notes marker.
 */
export function meta(task, { category = state.filter === 'all', waitingOn = true } = {}) {
  const bits = [];
  const cat = categoryById(task.category_id);
  if (category && cat) bits.push(`<span class="m-cat"><i class="swatch" style="background:${esc(cat.color)}"></i>${esc(cat.name)}</span>`);
  if (askFor(task.id)?.status === 'open') bits.push('<span class="m-ask">Needs you</span>');
  if (waitingOn && task.status === 'waiting') bits.push(`<span class="m-wait">Waiting on ${esc(task.waiting_on || 'someone')}</span>`);
  // Held back by another task: name it, so a hidden task always says what it is waiting for.
  const before = unfinished(task);
  if (before.length) {
    const more = before.length > 1 ? ` and ${before.length - 1} more` : '';
    bits.push(`<span class="m-block${task.held ? '' : ' is-pressing'}">${task.held || task.status !== 'open' ? 'After' : 'Blocked by'} ${esc(before[0].ref)} · ${esc(before[0].title)}${more}</span>`);
  }
  if (task.needed_for && !before.length) {
    const need = dueInfo(task.needed_for);
    bits.push(`<span class="m-need due due-${need.tone}">Needed for ${esc(task.needed_for.ref)} · ${esc(need.text.replace(/^Due/, 'due'))}</span>`);
  }
  const frees = freesCount(task);
  if (frees) bits.push(`<span class="m-frees" title="Tasks waiting for this one">${frees} waiting for this</span>`);
  const due = dueInfo(task);
  if (due) bits.push(`<span class="due due-${due.tone}">${esc(due.text)}</span>`);
  if (task.deferred) bits.push(`<span class="m-defer">Starts ${esc(shortDate(task.not_before))}</span>`);
  if (task.owner === 'agent') bits.push('<span class="m-agent">Agent</span>');
  if (task.unsent) bits.push('<span class="m-unsent">Not sent yet</span>');
  if (state.timer?.task_id === task.id) bits.push('<span class="m-running" aria-label="Timer running"><i class="pulse"></i><span data-timer></span></span>');
  if (task.time_you) bits.push(`<span class="m-time" title="Time you have spent">${esc(fmtDuration(task.time_you))}</span>`);
  if (task.time_agents) bits.push(`<span class="m-time m-time-agent" title="Time agents have spent">✦ ${esc(fmtDuration(task.time_agents))}</span>`);
  if (task.notes) bits.push('<span class="m-notes" title="Has notes" aria-label="Has notes">≡</span>');
  return bits.join('');
}

export { categoryById, dueInfo, esc };
