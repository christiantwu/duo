// Focus: one task at a time. The screen leads with the single thing to do next, chosen by the
// same rule agents use, and keeps the rest of the list one tap away.
import { state, subscribe, load, connect, setFilter, groups, inbox, parked, counts, upNext, actions, prune, URGENCIES, URGENCY_LABEL, esc, addDays, categoryById, dueInfo } from '../shared/core.js';
import { bindTaskActions, enableDrag, dropOnGroup, completeWithUndo, openSheet, menu, toast, appMenu, mountBanner, filterSwitch, meta, showError } from '../shared/ui.js';

const view = document.querySelector('#view');
const nav = document.querySelector('#nav');
const filter = document.querySelector('#filter');

let tab = sessionStorage.getItem('focus.tab') || 'focus';
let skipped = new Set(); // "not right now": passed over until the page is reloaded
let closed = null;
const narrow = matchMedia('(max-width: 560px)');

const queue = () => {
  const all = upNext();
  const fresh = all.filter((t) => !skipped.has(t.id));
  return fresh.length ? fresh : all; // once everything has been skipped, start over
};

function row(task, { sort = false, move = true } = {}) {
  return `
    <li class="row" data-task="${task.id}">
      <button type="button" class="check" data-act="complete" aria-label="Complete ${esc(task.title)}"></button>
      <div class="row-main" data-act="open" role="button" tabindex="0">
        <div class="row-title">${esc(task.title)}</div>
        <div class="row-meta">${meta(task, sort ? { category: false } : undefined)}</div>
        ${sort ? `<div class="sort"><button type="button" class="pill ${task.category ? 'is-set' : ''}" data-act="category">${esc(task.category ?? 'Category')}</button><button type="button" class="pill" data-act="urgency">Urgency</button></div>` : ''}
      </div>
      ${move && !sort ? `<button type="button" class="tag" data-act="urgency" style="--u: var(--u-${task.effective_urgency})" aria-label="Move to another group">${URGENCY_LABEL[task.effective_urgency] ?? 'Move'}</button>` : ''}
    </li>`;
}

function focusView() {
  const list = queue();
  const c = counts();
  if (!list.length) {
    const more = c.later + c.someday;
    return `
      <section class="hero hero-clear">
        <p class="eyebrow">All clear</p>
        <h2>Nothing in Now or Soon.</h2>
        <p class="hero-notes">${c.inbox ? `${c.inbox} in the Inbox to sort. ` : ''}${more ? `${more} waiting in Later and Someday.` : 'Capture something with the + button.'}</p>
        <div class="hero-actions">
          ${c.inbox ? '<button type="button" class="btn btn-primary" data-go="inbox">Sort the Inbox</button>' : ''}
          ${more ? '<button type="button" class="btn" data-go="all">See everything</button>' : ''}
        </div>
      </section>`;
  }
  const [task, ...rest] = list;
  const total = upNext().length;
  const due = dueInfo(task);
  const cat = categoryById(task.category_id);
  return `
    <div class="focus">
      <section class="hero" data-task="${task.id}" style="--u: var(--u-${task.effective_urgency})">
        <p class="eyebrow"><span class="eyebrow-u">${URGENCY_LABEL[task.effective_urgency]}</span>${cat ? ` · ${esc(cat.name)}` : ''}${task.owner === 'agent' ? ' · handed to an agent' : ''}</p>
        <h2 data-act="open" role="button" tabindex="0">${esc(task.title)}</h2>
        ${due ? `<p class="hero-due due due-${due.tone}">${esc(due.text)}</p>` : ''}
        ${task.notes ? `<p class="hero-notes">${esc(task.notes.length > 220 ? `${task.notes.slice(0, 217)}…` : task.notes)}</p>` : ''}
        <div class="hero-actions">
          <button type="button" class="btn btn-primary btn-big" data-hero="done">✓ Done</button>
          <button type="button" class="btn btn-big" data-hero="defer">Not now</button>
          <button type="button" class="btn btn-quiet btn-big" data-act="open">Details</button>
        </div>
        <p class="hero-count">${total === 1 ? 'The only task in Now and Soon' : `1 of ${total} in Now and Soon`} · ${esc(task.ref)}</p>
      </section>
      <section class="after">
        <h3>After that</h3>
        ${rest.length ? `<ul class="rows">${rest.slice(0, 6).map((t) => row(t)).join('')}</ul>` : '<p class="empty">Nothing else is pressing.</p>'}
        <button type="button" class="more-link" data-go="all">See everything (${c.open})</button>
      </section>
    </div>`;
}

function allView() {
  const g = groups();
  if (!counts().open) return '<p class="empty">No sorted tasks yet. Capture one with the + button.</p><button type="button" class="more-link" data-go="done">Show completed tasks</button>';
  return `${URGENCIES.map((u) => `
    <section class="group" data-drop="${u.id}" style="--u: var(--u-${u.id})">
      <h3><span>${u.label}</span><small>${g[u.id].length ? `${g[u.id].length} · ` : ''}${u.hint}</small></h3>
      ${g[u.id].length ? `<ul class="rows">${g[u.id].map((t) => row(t, { move: false })).join('')}</ul>` : '<p class="group-empty">Nothing here. Press and hold a task to drag it in.</p>'}
    </section>`).join('')}<button type="button" class="more-link" data-go="done">Show completed tasks</button>`;
}

function doneView() {
  if (!closed) return '<p class="empty">Loading…</p>';
  if (!closed.length) return '<p class="empty">Nothing completed yet.</p>';
  return `<ul class="rows">${closed.map((t) => `
    <li class="row is-done" data-task="${t.id}">
      <span class="check is-checked" aria-hidden="true"></span>
      <div class="row-main" data-act="open" role="button" tabindex="0">
        <div class="row-title">${esc(t.title)}</div>
        <div class="row-meta"><span>${esc(t.category ?? '')}</span><span>Completed ${esc(new Date(t.completed_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }))}</span></div>
      </div>
    </li>`).join('')}</ul>`;
}

function render() {
  document.querySelector('#date').textContent = state.today
    ? new Date(`${state.today}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: narrow.matches ? 'short' : 'long', month: narrow.matches ? 'short' : 'long', day: 'numeric' })
    : '';
  filter.innerHTML = filterSwitch();
  const c = counts();
  const items = [['focus', 'Focus', null], ['all', 'Everything', c.open], ['inbox', 'Inbox', c.inbox], ['waiting', 'Waiting', c.waiting + c.blocked], ['done', 'Done', null]];
  nav.innerHTML = `${items
    .map(([id, label, count]) => `<button type="button" data-go="${id}" class="${tab === id || (id === 'all' && tab === 'done' && narrow.matches) ? 'is-on' : ''}" aria-current="${tab === id ? 'page' : 'false'}"><span>${label}</span>${count ? `<b class="${id === 'inbox' ? 'hot' : ''}">${count}</b>` : ''}</button>`)
    .join('')}`;
  document.body.dataset.tab = tab;
  if (state.error && !state.loaded) view.innerHTML = `<p class="empty">${esc(state.error)}</p>`;
  else if (!state.loaded) view.innerHTML = '';
  else if (tab === 'focus') view.innerHTML = focusView();
  else if (tab === 'all') view.innerHTML = `<div class="page">${allView()}</div>`;
  else if (tab === 'inbox') view.innerHTML = `<div class="page"><h2 class="page-title">Inbox</h2><p class="page-note">New tasks wait here until they have a category and an urgency.</p>${inbox().length ? `<ul class="rows">${inbox().map((t) => row(t, { sort: true })).join('')}</ul>` : '<p class="empty">Inbox is empty.</p>'}</div>`;
  else if (tab === 'waiting') view.innerHTML = `<div class="page"><h2 class="page-title">Waiting</h2><p class="page-note">Parked until someone else acts, or until another task is finished.</p>${parked().length ? `<ul class="rows">${parked().map((t) => row(t, { move: false })).join('')}</ul>` : '<p class="empty">Nothing is waiting on anyone.</p>'}</div>`;
  else view.innerHTML = `<div class="page"><h2 class="page-title">Done</h2>${doneView()}</div>`;
}

async function go(next) {
  tab = next;
  sessionStorage.setItem('focus.tab', tab);
  window.scrollTo(0, 0);
  render();
  if (tab === 'done') {
    closed = await actions.fetchClosed('done').catch((error) => (showError(error), []));
    render();
  }
}

function deferMenu(anchor, task) {
  const dueNow = task.urgency !== task.effective_urgency || (task.due_date && task.due_date <= state.today);
  const items = [{ label: 'Skip for now', hint: 'Show me the next one', onSelect: () => { skipped.add(task.id); render(); } }];
  if (!dueNow) {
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

// ---- composer ----

function compose() {
  document.querySelector('.composer-wrap')?.remove();
  const preset = state.filter !== 'all' ? categoryById(state.filter)?.name : null;
  const wrap = document.createElement('div');
  wrap.className = 'composer-wrap';
  wrap.innerHTML = `
    <div class="sheet-backdrop" data-close></div>
    <form class="composer" autocomplete="off">
      <textarea name="title" rows="2" placeholder="What needs doing?" maxlength="300" aria-label="New task"></textarea>
      <div class="composer-row"><span>Category</span><div class="chips">${state.categories.map((c) => `<button type="button" class="chip ${preset === c.name ? 'is-on' : ''}" data-pick="category" data-value="${esc(c.name)}" style="--chip:${esc(c.color)}">${esc(c.name)}</button>`).join('')}</div></div>
      <div class="composer-row"><span>Urgency</span><div class="chips">${URGENCIES.map((u) => `<button type="button" class="chip" data-pick="urgency" data-value="${u.id}" style="--chip:var(--u-${u.id})">${u.label}</button>`).join('')}</div></div>
      <p class="hint" data-where></p>
      <div class="composer-actions"><button type="button" class="btn btn-quiet" data-close>Close</button><button type="submit" class="btn btn-primary btn-big">Add task</button></div>
    </form>`;
  const form = wrap.querySelector('form');
  const picked = () => Object.fromEntries([...form.querySelectorAll('.chip.is-on')].map((chip) => [chip.dataset.pick, chip.dataset.value]));
  const where = () => {
    const p = picked();
    form.querySelector('[data-where]').textContent = p.category && p.urgency ? `Goes straight to ${URGENCY_LABEL[p.urgency]} in ${p.category}.` : 'Goes to the Inbox until it has both a category and an urgency.';
  };
  where();
  wrap.addEventListener('click', (event) => {
    if (event.target.closest('[data-close]')) return wrap.remove();
    const chip = event.target.closest('[data-pick]');
    if (!chip) return undefined;
    for (const other of form.querySelectorAll(`[data-pick="${chip.dataset.pick}"]`)) other.classList.toggle('is-on', other === chip && !chip.classList.contains('is-on'));
    where();
    return form.elements.title.focus();
  });
  const submit = async () => {
    const title = form.elements.title.value.trim();
    if (!title) return form.elements.title.focus();
    try {
      const task = await actions.add({ title, ...picked() });
      form.elements.title.value = '';
      form.elements.title.focus();
      toast(task.status === 'inbox' ? 'Added to Inbox' : `Added to ${URGENCY_LABEL[task.effective_urgency]} · ${task.category}`);
    } catch (error) {
      showError(error);
    }
    return undefined;
  };
  form.addEventListener('submit', (event) => { event.preventDefault(); submit(); });
  form.elements.title.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submit(); }
    if (event.key === 'Escape') wrap.remove();
  });
  document.body.append(wrap);
  form.elements.title.focus();
}

// ---- events ----

document.addEventListener('click', (event) => {
  if (event.target.closest('#compose')) return compose();
  if (event.target.closest('#more')) return appMenu(event.target.closest('#more'));
  const target = event.target.closest('[data-go]');
  if (target) return go(target.dataset.go);
  const pick = event.target.closest('#filter [data-filter]');
  if (pick) { setFilter(pick.dataset.filter); if (tab === 'done') go('done'); return undefined; }
  const hero = event.target.closest('[data-hero]');
  if (hero) {
    const id = Number(hero.closest('[data-task]').dataset.task);
    const task = state.tasks.find((t) => t.id === id);
    if (!task) return undefined;
    if (hero.dataset.hero === 'done') {
      hero.closest('.hero').classList.add('is-leaving');
      setTimeout(() => completeWithUndo(id), 200);
    } else deferMenu(hero, task);
  }
  return undefined;
});
view.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && event.target.matches('[data-act="open"]')) event.target.click();
});

bindTaskActions(view);
enableDrag(view, { onDrop: dropOnGroup, reorder: true });
mountBanner();
narrow.addEventListener('change', render);
subscribe(() => {
  closed = prune(closed); // a task deleted for good leaves the Done list at once
  render();
});
render();
load();
connect();
