import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { runBackup } from '../src/backup.js';

const NOW = new Date('2026-11-26T18:00:00Z');

test('backup makes a checked copy that opens as a working list, and prunes old ones', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'todo-backup-'));
  const backupDir = join(dataDir, 'backups');
  const store = new Store(join(dataDir, 'todo.db'), { now: () => NOW });
  store.addTask({ title: 'Survives a restore', category: 'Work', urgency: 'now' });
  store.addComment(1, 'with its history');

  const first = await runBackup({ dataDir, backupDir });
  assert.equal(first.tasks, 1);
  store.addTask({ title: 'Added after the backup' });
  store.close();

  const restored = new Store(first.target);
  assert.deepEqual(restored.listTasks().map((t) => t.title), ['Survives a restore']);
  assert.equal(restored.activity(1)[0].text, 'with its history');
  restored.close();

  for (let i = 1; i <= 35; i += 1) writeFileSync(join(backupDir, `todo-2025-01-${String(i).padStart(2, '0')}.db`), '');
  const second = await runBackup({ dataDir, backupDir });
  assert.equal(second.tasks, 2);
  assert.equal(second.pruned, 6);
  assert.equal(readdirSync(backupDir).filter((f) => f.endsWith('.db')).length, 30);
});
