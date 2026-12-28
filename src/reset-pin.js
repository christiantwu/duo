// Forgotten the PIN for locked questions? This clears it, so that a new one can be set in the app.
//
//   node src/reset-pin.js
//
// It is a command on purpose. The app and its API have no way to clear a PIN: whoever can run
// this already has the list's files in their hands, and nobody else should be able to. It works
// while the app is running; the count of wrong tries and any pause are cleared with the PIN.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.js';

/** @returns {{found: boolean, cleared: boolean, path: string}} */
export function resetPin({ dataDir }) {
  const path = join(dataDir, 'todo.db');
  // Never make a new, empty list just because the folder was wrong.
  if (!existsSync(path)) return { found: false, cleared: false, path };
  const store = new Store(path);
  try {
    return { found: true, cleared: store.clearLock(), path };
  } finally {
    store.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dataDir = process.env.TODO_DATA_DIR ?? join(homedir(), '.local/share/todo');
  const result = resetPin({ dataDir });
  if (!result.found) {
    console.error(`There is no list at ${result.path}. If yours is kept somewhere else, set TODO_DATA_DIR to that folder and run this again.`);
    process.exitCode = 1;
  } else if (result.cleared) {
    console.log('The PIN for locked questions is cleared. Open the app, then the ⋯ menu and “PIN for locked questions”, to set a new one.');
  } else {
    console.log('No PIN was set, so nothing was changed.');
  }
}
