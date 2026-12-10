// Catches a timer that was left running: a reminder after 90 minutes, and an automatic stop
// after 8 hours with the entry marked for checking. Run once a minute by the server.
export const NUDGE_AFTER_SECONDS = 90 * 60;
export const STOP_AFTER_SECONDS = 8 * 3600;

const short = (title) => (title.length > 70 ? `${title.slice(0, 67)}…` : title);

/**
 * @param {import('./store.js').Store} store
 * @param {{notify: Function}|null} pusher  Sends to devices that have timer reminders on.
 * @returns {Promise<{nudged: number, stopped: number}>}
 */
export async function checkTimers(store, pusher) {
  const now = store.now().getTime();
  const result = { nudged: 0, stopped: 0 };
  const wants = (prefs) => prefs.timer !== false;
  for (const entry of store.runningTimers()) {
    const started = Date.parse(entry.started_at);
    const seconds = (now - started) / 1000;
    if (seconds >= STOP_AFTER_SECONDS) {
      // Stopped at the 8-hour mark rather than "now", so a check that runs late adds nothing.
      store.autoStopTimer(entry.id, new Date(started + STOP_AFTER_SECONDS * 1000).toISOString());
      result.stopped += 1;
      if (entry.who === 'you') {
        // Same tag as the pinned "timer running" notification, so this takes its place.
        await pusher?.notify({ title: 'Timer stopped after 8 hours', body: `“${short(entry.title)}” ran for 8 hours. Open it to set how long you really worked.`, url: `/#${entry.ref}`, tag: 'timer-running' }, wants);
      }
    } else if (seconds >= NUDGE_AFTER_SECONDS && !entry.nudged) {
      store.markTimerNudged(entry.id);
      result.nudged += 1;
      if (entry.who === 'you') {
        await pusher?.notify({ title: 'Still working on this?', body: `The timer on “${short(entry.title)}” has been running for an hour and a half.`, url: `/#${entry.ref}`, tag: 'timer' }, wants);
      }
    }
  }
  return result;
}
