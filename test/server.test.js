// End-to-end: a real server on a free port, driven over HTTP and through a real MCP client.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { request as httpRequest } from 'node:http';
import { createApp } from '../src/server.js';
import { systemTimeZone } from '../src/store.js';

let app;
let base;

before(async () => {
  app = createApp({ memory: true });
  await new Promise((done) => app.server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(() => app.close());

async function call(method, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const type = res.headers.get('content-type') ?? '';
  return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : await res.text() };
}

async function agent(name, path = '/mcp') {
  const client = new Client({ name: 'test-client', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}${path}?agent=${encodeURIComponent(name)}`)));
  const tool = async (toolName, args = {}) => {
    const result = await client.callTool({ name: toolName, arguments: args });
    return { text: result.content.map((part) => part.text).join('\n'), isError: !!result.isError };
  };
  return { client, tool };
}

test('the real list starts empty and the demo list starts with sample tasks', async () => {
  const real = await call('GET', '/api/state');
  assert.equal(real.status, 200);
  assert.equal(real.body.demo, false);
  assert.deepEqual(real.body.tasks, []);
  assert.deepEqual(real.body.categories.map((c) => c.name), ['Work', 'Personal']);
  const demo = await call('GET', '/demo/api/state');
  assert.equal(demo.body.demo, true);
  assert.ok(demo.body.tasks.length > 15);
});

test('add, edit, comment, complete and undo over the JSON API', async () => {
  const added = await call('POST', '/api/tasks', { title: 'Renew license', category: 'Work', urgency: 'soon' });
  assert.equal(added.status, 201);
  const { id } = added.body.task;
  const patched = await call('PATCH', `/api/tasks/${id}`, { urgency: 'now', comment: 'Expires this week' });
  assert.equal(patched.body.task.urgency, 'now');
  assert.equal(patched.body.task.activity[0].text, 'Expires this week');
  await call('POST', `/api/tasks/${id}/comments`, { text: 'Form downloaded' });
  const done = await call('PATCH', `/api/tasks/T-${id}`, { status: 'done' });
  assert.equal(done.body.task.status, 'done');
  const undo = await call('POST', `/api/activity/${done.body.task.activity[0].id}/revert`);
  assert.equal(undo.body.task.status, 'open');
  assert.equal((await call('GET', '/api/tasks?status=done')).body.tasks.length, 0);
  await call('PATCH', `/api/tasks/${id}`, { status: 'dropped' });
});

test('errors are readable and carry the right status', async () => {
  assert.equal((await call('POST', '/api/tasks', { title: '' })).status, 400);
  assert.match((await call('POST', '/api/tasks', { title: 'x', category: 'Nope' })).body.error, /Categories are/);
  assert.equal((await call('GET', '/api/tasks/9999')).status, 404);
  assert.equal((await call('GET', '/api/nothing')).status, 404);
  assert.equal((await call('POST', '/api/reset')).status, 404, 'only the demo list can be reset');
});

test('requests from another site or another hostname are refused', async () => {
  const cross = await call('POST', '/api/tasks', { title: 'evil' }, { origin: 'https://evil.example' });
  assert.equal(cross.status, 403);
  const same = await call('POST', '/demo/api/tasks', { title: 'fine' }, { origin: base });
  assert.equal(same.status, 201);
  const rebound = await new Promise((resolve, reject) => {
    import('node:http').then(({ request }) => {
      const req = request(`${base}/api/state`, { headers: { host: 'evil.example' } }, (res) => resolve(res.statusCode));
      req.on('error', reject);
      req.end();
    });
  });
  assert.equal(rebound, 403);
});

test('static files are served and paths cannot escape the public folder', async () => {
  const home = await call('GET', '/');
  assert.equal(home.status, 200);
  assert.match(home.body, /<html/i);
  assert.equal((await call('GET', '/..%2f..%2fpackage.json')).status, 403);
  assert.equal((await call('GET', '/%2e%2e/src/server.js')).status, 404);
  assert.equal((await call('GET', '/missing.js')).status, 404);
});

test('choosing a design makes the home address open it; the chooser stays reachable', async () => {
  assert.equal((await call('PUT', '/demo/api/settings', { design: 'nope' })).status, 400);
  await call('PUT', '/demo/api/settings', { design: 'board' });
  const home = await call('GET', '/demo/');
  assert.equal(home.status, 302);
  assert.equal(home.headers.get('location'), 'board/');
  assert.equal((await call('GET', '/demo/?pick')).status, 200);
  await call('PUT', '/demo/api/settings', { design: null });
  assert.equal((await call('GET', '/demo/')).status, 200);
});

test('a finished task can be deleted over the JSON API; a task on the list cannot', async () => {
  const task = (await call('POST', '/demo/api/tasks', { title: 'Test task, added twice', category: 'Work', urgency: 'soon' })).body.task;
  await call('POST', `/demo/api/tasks/${task.id}/time`, { minutes: 20 });
  const refused = await call('DELETE', `/demo/api/tasks/${task.id}`);
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /only a finished task can be deleted/i);

  await call('PATCH', `/demo/api/tasks/${task.id}`, { status: 'done' });
  const deleted = await call('DELETE', `/demo/api/tasks/${task.id}`);
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.deleted.ref, task.ref);
  assert.equal(deleted.body.deleted.seconds, 1200);
  assert.equal((await call('GET', `/demo/api/tasks/${task.id}`)).status, 404);
  assert.equal((await call('DELETE', `/demo/api/tasks/${task.id}`)).status, 404);
  const done = await call('GET', '/demo/api/tasks?status=done');
  assert.ok(!done.body.tasks.some((t) => t.id === task.id));
});

test('an agent gets exactly eleven tools, and none of them deletes anything', async () => {
  const { client } = await agent('claude (test)');
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['ack_answer', 'add_comment', 'add_task', 'ask_owner', 'get_task', 'list_answers', 'next_task', 'search_tasks', 'track_time', 'update_task', 'withdraw_ask']);
  // Erasing a task is the owner's own doing: no agent has a tool for it.
  assert.ok(!tools.some((t) => /delete|erase|remove|purge/i.test(`${t.name} ${t.description ?? ''}`)));
  assert.match(client.getInstructions(), /master todo list/);
  await client.close();
});

test('an agent can capture, find, pick, update, comment on and complete tasks, logged under its name', async () => {
  const { client, tool } = await agent('claude (test)');
  const added = await tool('add_task', { title: 'Get tire quotes', category: 'work', urgency: 'now', notes: 'Three shops' });
  assert.match(added.text, /^Added T-\d+ \[Work \/ now\] Get tire quotes/);
  const ref = /T-\d+/.exec(added.text)[0];

  const inbox = await tool('add_task', { title: 'Unsorted idea' });
  assert.match(inbox.text, /\[no category \/ inbox\]/);

  const found = await tool('search_tasks', { category: 'Work', query: 'tire' });
  assert.match(found.text, /1 task/);
  assert.match(found.text, new RegExp(ref));

  const next = await tool('next_task', { category: 'Work' });
  assert.match(next.text, new RegExp(`^${ref} `));
  assert.match(next.text, /Notes:\nThree shops/);

  const updated = await tool('update_task', { id: ref, urgency: 'soon', due_date: '2027-01-15', comment: 'Shops closed until Monday' });
  assert.match(updated.text, /urgency: now -> soon; due date: none -> 2027-01-15/);

  await tool('add_comment', { id: ref, text: 'Two quotes received' });
  const detail = await tool('get_task', { id: ref });
  assert.match(detail.text, /claude \(test\): Two quotes received/);
  assert.match(detail.text, /claude \(test\) changed urgency: now -> soon.*Shops closed until Monday/);

  const done = await tool('update_task', { id: ref, status: 'done' });
  assert.match(done.text, /status: open -> done/);
  assert.match((await tool('next_task', { category: 'Work' })).text, /Nothing in now or soon for Work/);

  const viaApi = await call('GET', `/api/tasks/${ref}`);
  assert.equal(viaApi.body.task.activity[0].actor, 'claude (test)');
  assert.equal(viaApi.body.task.status, 'done');
  await client.close();
});

test('agent mistakes come back as tool errors it can read, not crashes', async () => {
  const { client, tool } = await agent('codex');
  const missing = await tool('get_task', { id: 'T-99999' });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /no task T-99999/);
  const bad = await tool('add_task', { title: 'x', category: 'Hobby' });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /Categories are: Work, Personal/);
  await client.close();
});

test('the demo list has its own agent endpoint, separate from the real list', async () => {
  const { client, tool } = await agent('claude (test)', '/demo/mcp');
  const next = await tool('next_task', { category: 'Personal' });
  assert.match(next.text, /\[Personal \/ now\]/);
  const all = await tool('search_tasks', { status: 'inbox' });
  assert.match(all.text, /needs an urgency/);
  await client.close();
});

test('open pages are told when the list changes', async () => {
  const controller = new AbortController();
  const res = await fetch(`${base}/demo/api/events`, { signal: controller.signal });
  const reader = res.body.getReader();
  await reader.read(); // the retry preamble
  await call('POST', '/demo/api/tasks', { title: 'Ping the page' });
  const { value } = await reader.read();
  assert.match(new TextDecoder().decode(value), /event: changed/);
  controller.abort();
});

test('the demo list can be reset to its sample tasks', async () => {
  const before = (await call('GET', '/demo/api/state')).body.tasks.length;
  await call('POST', '/demo/api/reset');
  const afterReset = (await call('GET', '/demo/api/state')).body.tasks;
  assert.ok(afterReset.length < before);
  assert.equal(afterReset.some((t) => t.title === 'Ping the page'), false);
});

// ---- the agent-only door ----

test('the agent-only door offers the eleven tools and nothing else', async () => {
  const log = [];
  const scoped = createApp({ memory: true, agentCategories: ['Work'], agentLog: (entry) => log.push(entry) });
  await new Promise((done) => scoped.agentServer.listen(0, '127.0.0.1', done));
  const door = `http://127.0.0.1:${scoped.agentServer.address().port}`;
  try {
    for (const path of ['/', '/api/state', '/api/tasks', '/demo/api/state', '/demo/mcp', '/daylight/', '/api/reset']) {
      const res = await fetch(door + path, { method: path.includes('reset') ? 'POST' : 'GET' });
      assert.equal(res.status, 404, `${path} should not exist on the agent-only door`);
    }
    assert.equal((await fetch(`${door}/mcp`)).status, 405);
    const client = new Client({ name: 'test-client', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${door}/mcp?agent=you`)));
    assert.equal((await client.listTools()).tools.length, 11);
    assert.match(client.getInstructions(), /can only see and change tasks in: Work/);
    await client.callTool({ name: 'add_task', arguments: { title: 'Named myself the owner' } });
    assert.equal(scoped.real.activity(1)[0].actor, 'agent', 'an agent cannot log its work as the owner');
    await client.close();
  } finally {
    scoped.close();
  }
});

test('a category-limited agent cannot see, change or create anything outside its categories', async () => {
  const log = [];
  const scoped = createApp({ memory: true, agentCategories: ['Work'], agentLog: (entry) => log.push(entry) });
  await new Promise((done) => scoped.agentServer.listen(0, '127.0.0.1', done));
  const door = `http://127.0.0.1:${scoped.agentServer.address().port}`;
  const store = scoped.real;
  const work = store.addTask({ title: 'Send the pay application', category: 'Work', urgency: 'soon' });
  const personal = store.addTask({ title: 'Anniversary surprise', category: 'Personal', urgency: 'now', notes: 'secret plan' });
  const unsorted = store.addTask({ title: 'Unsorted private thought' });
  const client = new Client({ name: 'test-client', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${door}/mcp?agent=codex%20(dev)`)));
  const tool = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { text: result.content.map((part) => part.text).join('\n'), isError: !!result.isError };
  };
  try {
    // Reading
    const all = await tool('search_tasks', { status: 'all' });
    assert.match(all.text, /Send the pay application/);
    assert.doesNotMatch(all.text, /Anniversary|Unsorted|secret/);
    assert.doesNotMatch((await tool('search_tasks', { query: 'secret' })).text, /Anniversary/);
    assert.equal((await tool('search_tasks', { category: 'Personal' })).isError, true);
    for (const ref of [personal.ref, unsorted.ref]) {
      const got = await tool('get_task', { id: ref });
      assert.equal(got.isError, true);
      assert.doesNotMatch(got.text, /Anniversary|Unsorted|secret/);
    }
    // The next task is the Work one, even though a Personal task is more urgent.
    assert.match((await tool('next_task')).text, /^T-1 \[Work \/ soon\]/);
    assert.equal((await tool('next_task', { category: 'Personal' })).isError, true);

    // Changing
    assert.equal((await tool('update_task', { id: personal.ref, status: 'done' })).isError, true);
    assert.equal((await tool('add_comment', { id: personal.ref, text: 'hello' })).isError, true);
    assert.equal((await tool('update_task', { id: work.ref, category: 'Personal' })).isError, true);
    assert.equal((await tool('update_task', { id: work.ref, category: null })).isError, true);
    assert.equal(store.getTask(personal.id).status, 'open');
    assert.equal(store.activity(personal.id).length, 1);
    assert.equal(store.getTask(work.id).category, 'Work');
    assert.match((await tool('update_task', { id: work.ref, urgency: 'now', comment: 'Due to the GC Friday' })).text, /urgency: soon -> now/);

    // Creating
    assert.equal((await tool('add_task', { title: 'Sneak into Personal', category: 'Personal' })).isError, true);
    assert.match((await tool('add_task', { title: 'Order lift rental' })).text, /\[Work \/ inbox\] Order lift rental/);
    assert.equal(store.listTasks({ status: 'all' }).filter((t) => t.category === 'Personal').length, 1);

    // Every call was logged, including the refused ones.
    assert.equal(log.length, 14);
    assert.ok(log.every((entry) => entry.actor === 'codex (dev)' && entry.at && entry.tool));
    assert.equal(log.filter((entry) => !entry.ok).length, 9);
    assert.deepEqual(log.at(-1), { at: log.at(-1).at, actor: 'codex (dev)', tool: 'add_task', ok: true, args: { title: 'Order lift rental' } });
  } finally {
    await client.close();
    scoped.close();
  }
});

test('an agent-only door with no category limit reaches every category', async () => {
  const open = createApp({ memory: true, agentCategories: [], agentLog: () => {} });
  await new Promise((done) => open.agentServer.listen(0, '127.0.0.1', done));
  open.real.addTask({ title: 'Dentist', category: 'Personal', urgency: 'now' });
  const client = new Client({ name: 'test-client', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${open.agentServer.address().port}/mcp`)));
  const result = await client.callTool({ name: 'next_task', arguments: {} });
  assert.match(result.content[0].text, /Dentist/);
  await client.close();
  open.close();
});

// ---- the shortcut ----

test('the shortcut forwards /todo to the app\'s real address and serves nothing else', async () => {
  const short = createApp({ memory: true, publicUrl: 'https://todo.example.ts.net:8790/' });
  await new Promise((done) => short.shortcutServer.listen(0, '127.0.0.1', done));
  const door = `http://127.0.0.1:${short.shortcutServer.address().port}`;
  const go = async (path, headers = {}) => {
    const res = await fetch(door + path, { redirect: 'manual', headers });
    return { status: res.status, location: res.headers.get('location'), body: await res.text() };
  };
  try {
    assert.deepEqual([(await go('/todo')).status, (await go('/todo')).location], [302, 'https://todo.example.ts.net:8790/']);
    assert.equal((await go('/todo/')).location, 'https://todo.example.ts.net:8790/');
    assert.equal((await go('/todo/widget/')).location, 'https://todo.example.ts.net:8790/widget/');
    assert.equal((await go('/todo?pick')).location, 'https://todo.example.ts.net:8790/?pick');
    // It works whatever name the browser used to reach the machine.
    assert.equal((await go('/todo', { host: 'desk' })).status, 302);
    assert.equal((await go('/todo', { host: 'whatever.example' })).status, 302);
    // The landing page names the machine by the name the browser asked for, not a built-in one.
    // fetch() will not let a test set Host, so these two go out as raw requests.
    const raw = (host) => new Promise((resolve, reject) => {
      const request = httpRequest({ host: '127.0.0.1', port: short.shortcutServer.address().port, path: '/', headers: { host } }, (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      request.on('error', reject);
      request.end();
    });
    const home = await raw('desk');
    assert.equal(home.status, 200);
    assert.match(home.body, /desk\/todo/);
    // A host header that is not a plain machine name is never put on the page.
    assert.doesNotMatch((await raw('desk<script>')).body, /<script>/);
    for (const path of ['/api/state', '/todoist', '/mcp', '/demo/', '/duo/']) assert.equal((await go(path)).status, 404, path);
  } finally {
    short.close();
  }
});

test('the service worker is told which files make up the app, and every one of them is served', async () => {
  const worker = await call('GET', '/sw.js');
  assert.equal(worker.status, 200);
  const build = JSON.parse(/^const BUILD = (.*);$/m.exec(worker.body)[1]);
  assert.match(build.version, /^[0-9a-f]{16}$/);
  for (const needed of ['/duo/index.html', '/duo/app.js', '/shared/core.js', '/shared/offline.js', '/shared/base.css', '/manifest.webmanifest', '/icon-192.png']) {
    assert.ok(build.files.includes(needed), `${needed} should be kept on the device`);
  }
  // Left to the network: the worker itself, pictures for the chooser, the widget download.
  assert.ok(!build.files.some((file) => file === '/sw.js' || file.startsWith('/previews/') || file.startsWith('/downloads/')));
  for (const file of build.files) assert.equal((await call('GET', file)).status, 200, file);
  // The same version until a file changes, so a device does not refetch the app for nothing.
  const again = await call('GET', '/sw.js');
  assert.equal(JSON.parse(/^const BUILD = (.*);$/m.exec(again.body)[1]).version, build.version);
  assert.equal((await call('GET', '/api/state')).body.time_zone, systemTimeZone());
});
