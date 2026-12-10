// Nightly backup: a consistent copy of the live database, checked before it is trusted, with
// the last 30 days kept. Usage: node src/backup.js [--dir <backup folder>]
import { backup, DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { todayIn, systemTimeZone } from './store.js';

const KEEP = 30;

export async function runBackup({ dataDir, backupDir, timeZone = systemTimeZone() }) {
  const source = join(dataDir, 'todo.db');
  statSync(source); // fail loudly if there is nothing to back up
  mkdirSync(backupDir, { recursive: true });
  const name = `todo-${todayIn(timeZone)}.db`;
  const partial = join(backupDir, `${name}.partial`);
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(db, partial);
  } finally {
    db.close();
  }
  // Open the copy and make sure it is a healthy database before it replaces yesterday's.
  const copy = new DatabaseSync(partial, { readOnly: true });
  let tasks;
  try {
    const check = copy.prepare('PRAGMA integrity_check').get().integrity_check;
    if (check !== 'ok') throw new Error(`Backup failed its integrity check: ${check}`);
    tasks = copy.prepare('SELECT COUNT(*) AS n FROM tasks').get().n;
  } catch (error) {
    copy.close();
    for (const suffix of ['', '-shm', '-wal']) rmSync(partial + suffix, { force: true });
    throw error;
  }
  copy.close();
  // Opening the copy to check it can leave journal side-files behind; they are not part of the backup.
  for (const suffix of ['-shm', '-wal']) rmSync(partial + suffix, { force: true });
  const target = join(backupDir, name);
  renameSync(partial, target);
  const old = readdirSync(backupDir).filter((file) => /^todo-\d{4}-\d{2}-\d{2}\.db$/.test(file)).sort().reverse().slice(KEEP);
  for (const file of old) rmSync(join(backupDir, file));
  return { target, tasks, pruned: old.length };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dataDir = process.env.TODO_DATA_DIR ?? join(homedir(), '.local/share/todo');
  const flag = process.argv.indexOf('--dir');
  const backupDir = flag > -1 ? process.argv[flag + 1] : process.env.TODO_BACKUP_DIR ?? join(dataDir, 'backups');
  const result = await runBackup({ dataDir, backupDir, timeZone: process.env.TODO_TZ });
  console.log(`Backed up ${result.tasks} tasks to ${result.target}${result.pruned ? `, removed ${result.pruned} old backup(s)` : ''}`);
}
