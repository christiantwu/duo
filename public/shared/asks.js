// A question an agent has put to you, drawn as a card. The "Needs you" area uses it, and so does
// the task editor in every design. You answer with one tap on a choice, in your own words, or
// both; for a few seconds afterwards the card offers Undo, and then it is gone.
import { state, actions, canUndoAnswer, lockPause, pauseNote, esc, timeAgo, actorName } from './core.js';

export const ASK_GROUPS = { choice: 'Your decision', approve: 'Ready for your OK' };

// What you have typed or ticked on a card and not sent yet. Kept here so that a redraw of the
// page (an agent changed something, a timer ticked) never loses it.
const drafts = new Map(); // question id -> { text, standing }
const opened = new Set(); // questions whose long background text you chose to read in full
// The PIN being typed on a locked card, kept only so that a redraw does not empty the box. It
// lives in this page's memory until the answer is sent or refused, and nowhere else.
const pins = new Map(); // question id -> digits typed so far
const LONG = 280;

const draft = (id) => drafts.get(id) ?? { text: '', standing: false };

function answerWords(ask) {
  const { answer } = ask;
  const bits = [];
  if (answer.option_label) bits.push(`<b>${esc(answer.option_label)}</b>`);
  if (answer.text) bits.push(`“${esc(answer.text)}”`);
  if (answer.standing) bits.push('<span class="ask-always">from now on</span>');
  if (answer.verified) bits.push('<span class="ask-always">PIN checked</span>');
  return bits.join(' · ');
}

/**
 * The card's HTML.
 * @param {object} ask
 * @param {{task?: object|null, heading?: boolean}} [options] task: name the task and link to it
 *   (left out in the task editor, where the task is already on screen). heading: say which kind
 *   of question this is (left out where a group heading already says it).
 */
export function askCard(ask, { task = null, heading = false } = {}) {
  const from = `${esc(actorName(ask.asked_by))} asked ${esc(timeAgo(ask.asked_at))}`;
  const head = `
    <p class="ask-from">${heading ? `<span class="ask-kind">${ASK_GROUPS[ask.kind]}</span>` : ''}<span>${from}</span>${ask.protected ? '<span class="ask-locked-tag">Locked</span>' : ''}</p>
    <h3 class="ask-q">${esc(ask.question)}</h3>
    ${task ? `<button type="button" class="ask-task" data-open-task="${task.id}"><span class="ask-ref">${esc(task.ref)}</span>${esc(task.title)}</button>` : ''}`;

  if (ask.status === 'answered' && ask.answer) {
    const undo = canUndoAnswer(ask);
    const note = ask.answer.unsent ? 'Kept on this device. It is sent when you are back online.'
      : ask.answer.sending ? 'Saving…'
      : 'Passed on to the agent in a few seconds.';
    return `
      <article class="ask ask-${ask.kind} is-answered" data-ask="${ask.id}">
        ${head}
        <p class="ask-done"><span class="ask-tick" aria-hidden="true">✓</span><span>Answered: ${answerWords(ask)}</span>${undo ? '<button type="button" class="btn ask-undo" data-ask-undo>Undo</button>' : ''}</p>
        <p class="ask-note">${note}</p>
      </article>`;
  }

  // A locked question takes your PIN with its answer. With no PIN set yet, or while answering
  // is paused after wrong tries, it cannot be answered and says why.
  const lock = state.lock ?? {};
  const paused = ask.protected && lock.ready && lockPause() > 0;
  const unset = ask.protected && !lock.ready;
  const locked = unset || paused;
  const off = locked ? 'disabled' : '';
  let lockPart = '';
  if (unset) {
    lockPart = `<div class="ask-lock" role="note"><p>This question is locked. Answering it needs a PIN, and none is set yet.</p><button type="button" class="btn btn-primary" data-ask-setpin>Set a PIN to answer locked questions</button></div>`;
  } else if (paused) {
    lockPart = `<div class="ask-lock" role="note"><p>${esc(pauseNote())}</p></div>`;
  } else if (ask.protected) {
    const few = lock.tries_left < 5 ? `<p class="ask-pin-tries">${lock.tries_left === 1 ? '1 try' : `${lock.tries_left} tries`} left before locked questions pause for 15 minutes.</p>` : '';
    lockPart = `
      <div class="ask-pin">
        <label><span>Your PIN</span><input class="input" data-ask-pin type="text" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="off" autocorrect="off" spellcheck="false" placeholder="6 digits" aria-label="Your PIN, 6 digits"></label>
        <p class="ask-pin-hint">This question is locked: type your PIN, then choose.${lock.sample_pin ? ` <b>On this sample list the PIN is ${esc(lock.sample_pin)}.</b>` : ''}</p>
        ${few}
      </div>`;
  }
  const long = ask.detail.length > LONG && !opened.has(ask.id);
  const detail = ask.detail
    ? `<p class="ask-detail">${esc(long ? `${ask.detail.slice(0, LONG - 40).trimEnd()}…` : ask.detail)}${long ? ' <button type="button" class="link" data-ask-more>Read it all</button>' : ''}</p>`
    : '';
  const options = ask.options
    .map((option, index) => {
      const suggested = option.id === ask.recommended;
      // An OK leads with its first option. A decision marks the one the agent suggests.
      const main = ask.kind === 'approve' ? index === 0 : suggested;
      return `
        <button type="button" class="ask-option${main ? ' is-main' : ''}${suggested ? ' is-suggested' : ''}" data-ask-option="${esc(option.id)}" ${off}>
          <span class="ask-option-label">${esc(option.label)}${suggested ? '<span class="ask-suggested">Suggested</span>' : ''}</span>
          ${option.description ? `<span class="ask-option-about">${esc(option.description)}</span>` : ''}
        </button>`;
    })
    .join('');
  const own = ask.allow_text
    ? `<form class="ask-own">
        <input class="input" data-ask-text placeholder="${ask.kind === 'approve' ? 'Or say what to do instead' : 'Or answer in your own words'}" aria-label="Answer in your own words" maxlength="2000" autocomplete="off" enterkeyhint="send" ${off}>
        <button type="submit" class="btn" ${off}>Send</button>
      </form>`
    : '';
  const always = ask.can_stand
    ? `<label class="ask-stand"><input type="checkbox" data-ask-standing ${off}><span>Use this answer from now on<small>The agent will not ask about this kind of thing again.</small></span></label>`
    : '';
  return `
    <article class="ask ask-${ask.kind}${locked ? ' is-locked' : ''}" data-ask="${ask.id}">
      ${head}
      ${detail}
      ${lockPart}
      <div class="ask-options${ask.kind === 'approve' && !ask.options.some((option) => option.description) ? ' ask-options-row' : ''}">${options}</div>
      ${always}
      ${own}
    </article>`;
}

/** Put back what was typed or ticked on the cards inside `root` after it has been redrawn. */
export function restoreAskDrafts(root) {
  for (const card of root.querySelectorAll('[data-ask]')) {
    const kept = drafts.get(Number(card.dataset.ask));
    if (!kept) continue;
    const text = card.querySelector('[data-ask-text]');
    if (text && text.value !== kept.text && document.activeElement !== text) text.value = kept.text;
    const standing = card.querySelector('[data-ask-standing]');
    if (standing) standing.checked = kept.standing;
  }
  for (const box of root.querySelectorAll('[data-ask-pin]')) {
    const typed = pins.get(Number(box.closest('[data-ask]').dataset.ask)) ?? '';
    if (box.value !== typed && document.activeElement !== box) box.value = typed;
  }
}

/** Is the reader in the middle of writing an answer inside `root`? Then leave it alone for now. */
export const writingAnswer = (root) => !!root && root.contains(document.activeElement) && !!document.activeElement.matches?.('[data-ask-text], [data-ask-pin]');

/**
 * Make the cards inside `root` work: a tap on a choice answers, the text box sends your own
 * words, Undo takes an answer back.
 * @param {Element} root
 * @param {{onError: (error: Error) => void, onChange?: () => void, onSetPin?: () => void}} hooks
 *   onChange: redraw the cards (their content changed without the list changing, for example a
 *   long text was opened). onSetPin: open the place where the PIN is set.
 */
export function bindAsks(root, { onError, onChange = () => {}, onSetPin = () => {} }) {
  const idOf = (node) => Number(node.closest('[data-ask]')?.dataset.ask);
  const send = async (id, option) => {
    const kept = draft(id);
    const box = root.querySelector(`[data-ask="${id}"] [data-ask-pin]`);
    const pin = box ? box.value.trim() : '';
    // A locked question with no PIN typed yet: say so and put the cursor where it goes.
    if (box && !/^\d{6}$/.test(pin)) {
      onError(new Error('Type your 6-digit PIN, then choose.'));
      box.focus();
      return;
    }
    // The card is about to change: take the keyboard away so that the page can redraw it.
    if (root.contains(document.activeElement)) document.activeElement.blur();
    // The PIN is used for this one answer. Right or wrong, it is typed again next time.
    pins.delete(id);
    if (box) box.value = '';
    try {
      await actions.answerAsk(id, { option, text: kept.text, standing: kept.standing, pin });
      drafts.delete(id);
    } catch (error) {
      onError(error);
      onChange();
    }
  };
  root.addEventListener('click', (event) => {
    const option = event.target.closest('[data-ask-option]');
    if (option) return send(idOf(option), option.dataset.askOption);
    if (event.target.closest('[data-ask-setpin]')) return onSetPin();
    const undo = event.target.closest('[data-ask-undo]');
    if (undo) return actions.retractAnswer(idOf(undo)).catch(onError);
    const more = event.target.closest('[data-ask-more]');
    if (more) {
      opened.add(idOf(more));
      return onChange();
    }
    return undefined;
  });
  root.addEventListener('submit', (event) => {
    if (!event.target.matches('.ask-own')) return;
    event.preventDefault();
    send(idOf(event.target), null);
  });
  root.addEventListener('input', (event) => {
    if (event.target.matches('[data-ask-text]')) drafts.set(idOf(event.target), { ...draft(idOf(event.target)), text: event.target.value });
    if (event.target.matches('[data-ask-pin]')) {
      // Digits only, whatever the keyboard offered.
      const digits = event.target.value.replace(/\D/g, '').slice(0, 6);
      if (digits !== event.target.value) event.target.value = digits;
      pins.set(idOf(event.target), digits);
    }
  });
  root.addEventListener('change', (event) => {
    if (event.target.matches('[data-ask-standing]')) drafts.set(idOf(event.target), { ...draft(idOf(event.target)), standing: event.target.checked });
  });
  // Anything held back while you were typing is drawn once you leave the text box.
  root.addEventListener('focusout', (event) => {
    if (event.target.matches?.('[data-ask-text], [data-ask-pin]')) setTimeout(onChange, 0);
  });
}
