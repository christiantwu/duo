// The Linux tray icon is one Python file (public/linux/todo-tray.py). Its logic is tested in
// Python, in test/tray_test.py, against a real todo server started here with a small list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.js';

const python = spawnSync('python3', ['--version']).status === 0;

// Not spawnSync: the server answering the Python tests runs in this same process.
function run(command, args, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, options);
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('close', (status) => resolve({ status, output }));
  });
}

test('the Linux tray icon: what it shows, every menu choice, installing', { skip: python ? false : 'python3 is not installed' }, async () => {
  const app = createApp({ memory: true });
  await new Promise((done) => app.server.listen(0, '127.0.0.1', done));
  try {
    const url = `http://127.0.0.1:${app.server.address().port}`;
    const add = (task) => fetch(`${url}/api/tasks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(task) });
    await add({ title: 'Approve payroll', category: 'Work', urgency: 'now' });
    await add({ title: 'Call the bank', category: 'Work', urgency: 'soon' });
    const result = await run('python3', ['-B', fileURLToPath(new URL('./tray_test.py', import.meta.url)), '-v'], { env: { ...process.env, TODO_TEST_URL: url } });
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /\nOK\n/);
    assert.doesNotMatch(result.output, /skipped/, 'the tests against the list ran');
  } finally {
    app.server.closeAllConnections?.();
    app.close();
  }
});
