// Morning summary: one notification to every device that has it turned on.
//
//   node src/digest.js --dry-run     print what would be sent, send nothing
//   node src/digest.js               send it
//
// Run each morning by todo-digest.timer. Devices subscribe from the app (⋯, Notifications…).
import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { Store } from './store.js';
import { buildMorningNotification, createPusher, loadVapidKeys } from './push.js';

const dataDir = process.env.TODO_DATA_DIR ?? join(homedir(), '.local/share/todo');
const file = join(dataDir, 'todo.db');
if (!existsSync(file)) throw new Error(`No list found at ${file}.`);

const store = new Store(file, { timeZone: process.env.TODO_TZ || undefined });
const notification = buildMorningNotification(store);
const devices = store.pushSubscriptions().filter((sub) => sub.prefs.morning);
const count = `${devices.length} device${devices.length === 1 ? '' : 's'}`;

if (process.argv.includes('--dry-run')) {
  console.log(`Morning notification, for ${count}:`);
  console.log(notification ? `${notification.title}\n${notification.body}` : '(nothing in Now, waiting or the Inbox, so nothing would be sent)');
} else if (!devices.length) {
  console.log('No device has the morning notification turned on.');
} else if (!notification) {
  console.log('Nothing in Now, waiting or the Inbox: no morning notification sent.');
} else {
  const configDir = process.env.TODO_CONFIG_DIR ?? join(homedir(), '.config/todo');
  const pusher = createPusher({ store, keys: loadVapidKeys(configDir), contact: process.env.TODO_PUSH_CONTACT || undefined });
  const result = await pusher.notify(notification, (prefs) => prefs.morning);
  console.log(`Morning notification: sent to ${result.sent}, failed ${result.failed}, removed ${result.removed} stale.`);
}
store.close();
