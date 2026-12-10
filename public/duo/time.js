// "Time this week": where the hours went, by day, by list and by task, yours and agents' apart.
import { actions, esc, fmtDuration } from '../shared/core.js';
import { leave, openSheet, showError } from '../shared/ui.js';

export async function openTimeSummary() {
  document.querySelector('.dialog-wrap:not(.is-leaving)')?.remove();
  const wrap = document.createElement('div');
  wrap.className = 'dialog-wrap';
  const frame = (body) => `
    <div class="sheet-backdrop" data-close></div>
    <section class="dialog dialog-wide" role="dialog" aria-modal="true" aria-label="Time this week">
      <header class="sheet-head"><span class="sheet-ref">Time this week</span><span class="sheet-state"></span><button type="button" class="icon-btn" data-close aria-label="Close">✕</button></header>
      <div class="week">${body}</div>
    </section>`;
  wrap.innerHTML = frame('<p class="notify-text">Adding it up…</p>');
  const onKey = (event) => {
    if (event.key === 'Escape') close();
  };
  const close = () => {
    document.removeEventListener('keydown', onKey);
    leave(wrap);
  };
  wrap.addEventListener('click', (event) => {
    if (event.target.closest('[data-close]')) return close();
    const task = event.target.closest('[data-week-task]');
    if (task) { close(); openSheet(Number(task.dataset.weekTask)); }
    return undefined;
  });
  document.addEventListener('keydown', onKey);
  document.body.append(wrap);

  let week;
  try {
    week = await actions.fetchTimeSummary(7);
  } catch (error) {
    showError(error);
    return close();
  }
  if (!week.you && !week.agents) {
    wrap.innerHTML = frame('<p class="notify-text">No time tracked in the last seven days. Start the timer on a task, or add time by hand in the task\'s details.</p>');
    return undefined;
  }
  const longest = Math.max(...week.days.map((day) => day.you + day.agents), 1);
  const dayName = (date) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short' });
  const pair = (item) => [item.you ? `You ${fmtDuration(item.you)}` : '', item.agents ? `Agents ${fmtDuration(item.agents)}` : ''].filter(Boolean).join(' · ');
  wrap.innerHTML = frame(`
    <p class="week-total"><b>${esc(fmtDuration(week.you))}</b> by you${week.agents ? ` · <b>${esc(fmtDuration(week.agents))}</b> by agents` : ''}</p>
    <ul class="week-days">${week.days.map((day) => `
      <li><span class="week-day">${esc(dayName(day.date))}</span>
        <span class="week-bar"><i class="bar-you" style="width:${((day.you / longest) * 100).toFixed(1)}%"></i><i class="bar-agents" style="width:${((day.agents / longest) * 100).toFixed(1)}%"></i></span>
        <span class="week-num">${day.you || day.agents ? esc(fmtDuration(day.you + day.agents)) : '·'}</span></li>`).join('')}</ul>
    <p class="week-key"><i class="bar-you"></i>You<i class="bar-agents"></i>Agents</p>
    <h3>By list</h3>
    <ul class="week-list">${week.categories.map((c) => `<li><span>${esc(c.category)}</span><span>${esc(pair(c))}</span></li>`).join('')}</ul>
    <h3>Most time</h3>
    <ul class="week-list">${week.tasks.map((t) => `<li><button type="button" class="link" data-week-task="${t.id}">${esc(t.title)}</button><span>${esc(pair(t))}</span></li>`).join('')}</ul>`);
  return undefined;
}
