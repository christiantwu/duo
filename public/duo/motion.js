// Animated updates. The browser photographs the page before and after a change and moves each
// named piece (a task, a card, the tab underline) from its old place to its new one, fading in
// what is new and fading out what is gone. Where the browser cannot do that, or the user has
// asked for less motion, the change simply happens.
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
let active = null;
let before = []; // [{ id, rect }] for each task as it was laid out before the current animation
const root = document.documentElement;

export function canAnimate() {
  return (
    typeof document.startViewTransition === 'function' &&
    !reduced.matches &&
    document.visibilityState === 'visible' &&
    // While a task is open in the editor, or being dragged, the page must stay live under it.
    !document.documentElement.classList.contains('dragging') &&
    !document.querySelector('.sheet-wrap:not(.is-leaving), .dialog-wrap:not(.is-leaving)')
  );
}

/**
 * Run `update` (which changes the page) with animation when possible.
 * @param {() => void} update
 * @param {{motion?: string, force?: boolean}} [options] motion: a label CSS can use to vary the
 *   animation, e.g. "tab". force: animate even with a dialog open (used by the theme picker).
 */
export function transition(update, { motion = '', force = false } = {}) {
  if (!(force ? typeof document.startViewTransition === 'function' && !reduced.matches : canAnimate())) {
    update();
    return null;
  }
  // Only one animation at a time. Starting a second while the first is still setting up can
  // leave the browser waiting, with the page frozen until it gives up. So a change that arrives
  // while one is setting up joins it, and one that arrives mid-animation ends that animation
  // and simply happens. Being quick is never slowed down by motion.
  if (active) {
    if (!active.ran) {
      active.queue.push(update);
      return active.vt;
    }
    active.vt.skipTransition();
    update();
    return null;
  }
  if (motion) root.dataset.motion = motion;
  // Remember where every task was, so a tap during the animation can be checked against it.
  before = [...document.querySelectorAll('[data-task]')].map((node) => ({ id: node.dataset.task, rect: node.getBoundingClientRect() }));
  const current = { vt: null, ran: false, queue: [update] };
  const run = () => {
    if (current.ran) return;
    current.ran = true;
    for (const step of current.queue) step();
  };
  try {
    current.vt = document.startViewTransition(run);
  } catch {
    delete root.dataset.motion;
    run();
    return null;
  }
  active = current;
  const { vt } = current;
  // Safety net: if the browser has not applied the change promptly, stop waiting for it.
  const watchdog = setTimeout(() => {
    if (!current.ran) { vt.skipTransition(); run(); }
  }, 300);
  // A transition can be skipped (the tab was hidden, or a tap ended it early). That is fine.
  vt.ready.catch(() => {});
  vt.updateCallbackDone.catch(() => {});
  vt.finished.catch(() => {}).finally(() => {
    clearTimeout(watchdog);
    run();
    if (active === current) { active = null; delete root.dataset.motion; }
  });
  return vt;
}

// While a change is animating, the browser shows pictures of the page, and a press lands on the
// page itself instead of the task or button under the finger. Without help that tap would be
// lost. So: a press during an animation ends the animation at once and is then passed on to
// whatever is really there, and the same for the click that follows.
//
// One safeguard: if the task under the finger is not the task that was there before the
// animation began, the list was moving and we cannot know which one was meant. Acting on the
// wrong task is worse than ignoring a tap, so that tap is dropped.
let lost = null; // { x, y, at, done } for a press that landed on nothing

function meant(x, y) {
  const target = document.elementFromPoint(x, y);
  if (!target || target === root) return null;
  const nowId = target.closest('[data-task]')?.dataset.task ?? null;
  const wasIds = before.filter(({ rect }) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom).map(({ id }) => id);
  if (nowId === null ? wasIds.length > 0 : !wasIds.includes(nowId)) return null;
  return target;
}

document.addEventListener('pointerdown', (event) => {
  if (!event.isTrusted || !active || event.target !== root) return;
  const { vt } = active;
  const { clientX: x, clientY: y, pointerId, pointerType, button, isPrimary } = event;
  const done = vt.finished.catch(() => {}).then(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  const press = { x, y, at: performance.now(), done, released: false };
  lost = press;
  held = press;
  vt.skipTransition();
  done.then(() => {
    // Pass the press on only if the finger is still down: that is the start of a drag. A quick
    // tap has already lifted, and replaying its press would leave a drag that never ends.
    if (press.released) return;
    const target = meant(x, y);
    if (target) target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true, pointerId, pointerType, button, isPrimary, clientX: x, clientY: y }));
  });
}, true);

let held = null;
for (const type of ['pointerup', 'pointercancel']) {
  document.addEventListener(type, () => {
    if (held) { held.released = true; held = null; }
  }, true);
}

document.addEventListener('click', (event) => {
  if (!event.isTrusted || event.target !== root || !lost) return;
  const { x, y, at, done } = lost;
  lost = null;
  if (performance.now() - at > 1200 || Math.hypot(event.clientX - x, event.clientY - y) > 12) return;
  event.stopPropagation();
  done.then(() => {
    const target = meant(x, y);
    if (!target) return;
    if (target.matches('input, textarea, select')) target.focus();
    target.click();
  });
}, true);
