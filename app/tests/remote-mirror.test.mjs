import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Store } from '../server/store.mjs';
import { createRemoteMirror } from '../server/remote-mirror.mjs';

const env = { CLOUDBASE_ENV_ID: 'fake-env', CLOUDBASE_APIKEY: 'fake-server-key' };
const sensitive = 'private fixture text';
const state = (user_id, text) => ({
  user_id, created_at: '2026-12-01T00:00:00.000Z', messages: [{ text }],
  contacts: [{ user_id, method: 'fixture' }],
  events: [{ user_id, name: 'fixture_event', props: { text } }],
});

async function fixture(t, options = {}) {
  const calls = [], warnings = [];
  const rows = new Map();
  const failures = { GET: 0, POST: 0, DELETE: 0 };
  const afterResponse = new Set();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    const url = new URL(req.url, 'http://localhost');
    const method = req.method;
    const call = { method, headers: req.headers, url, body };
    calls.push(call);
    if (failures[method] > 0) {
      failures[method]--;
      res.writeHead(503).end(sensitive);
    } else if (method === 'GET') {
      const offset = Number(url.searchParams.get('offset'));
      const limit = Math.min(1, Number(url.searchParams.get('limit')));
      const page = [...rows.values()].sort((a, b) => a.id.localeCompare(b.id)).slice(offset, offset + limit);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(page));
    } else if (method === 'POST') {
      rows.set(body.id, body);
      res.writeHead(201).end();
    } else {
      const filter = url.searchParams.get('id');
      rows.delete(JSON.parse(filter.slice(3)));
      res.writeHead(204).end();
    }
    for (const listener of afterResponse) listener(call);
  });
  const store = new Store(':memory:');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    store.close();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  });
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/v1/rdb/rest/debt_sessions';
  const mirror = createRemoteMirror(store, {
    env, endpoint, debounceMs: 45, retryBaseMs: 20, warn: line => warnings.push(line), ...options,
  });
  function nextResponse(method) {
    return new Promise(resolve => {
      function listener(call) {
        if (call.method !== method) return;
        afterResponse.delete(listener);
        resolve(call);
      }
      afterResponse.add(listener);
    });
  }
  return { store, mirror, rows, failures, calls, warnings, nextResponse };
}

test('restore retries, reads capped pages, and keeps the latest complete session', { timeout: 5000 }, async t => {
  const { mirror, store, rows, failures, calls } = await fixture(t);
  const old = '2026-12-01T01:00:00.000Z';
  const latest = '2026-12-01T02:00:00.000Z';
  const remote = state('a', 'remote');
  store.save(state('a', 'local old'), { updatedAt: old, notify: false });
  store.save(state('b', 'local newer'), { updatedAt: latest, notify: false });
  rows.set('a', { id: 'a', data: remote, updated_at: latest });
  rows.set('b', { id: 'b', data: state('b', 'remote old'), updated_at: old });
  failures.GET = 1;
  await mirror.restore();
  assert.deepEqual(store.get('a'), remote);
  assert.equal(store.updatedAt('a'), latest);
  assert.equal(store.get('b').messages[0].text, 'local newer');
  assert.equal(await mirror.flush(), true);
  assert.deepEqual(calls.map(call => [call.method, call.url.searchParams.get('offset')]), [
    ['GET', '0'], ['GET', '0'], ['GET', '1'], ['GET', '2'],
  ]);
  for (const call of calls) assert.equal(call.headers.authorization, 'Bearer ' + env.CLOUDBASE_APIKEY);
});

test('restore leaves SQLite alone on an empty table or exhausted retry budget', { timeout: 5000 }, async t => {
  const { mirror, store, failures, calls, warnings } = await fixture(t);
  const local = state('local', sensitive);
  store.save(local, { notify: false });
  await mirror.restore();
  assert.deepEqual(store.all(), [local]);
  assert.equal(calls.length, 1);
  failures.GET = 3;
  await mirror.restore();
  assert.equal(calls.length, 4);
  assert.deepEqual(store.all(), [local]);
  assert.match(warnings.at(-1), /restore incomplete; continuing startup/);
  assert.doesNotMatch(warnings.join('\n'), /fake-server-key|private fixture text/);
});

test('debounces upserts by user and flush persists a pending snapshot', { timeout: 5000 }, async t => {
  const { mirror, store, rows, calls, nextResponse } = await fixture(t);
  const first = nextResponse('POST');
  store.save(state('a', 'superseded'));
  const latest = state('a', 'latest');
  store.save(latest);
  latest.messages[0].text = 'mutated after SQLite commit';
  assert.equal(calls.length, 0);
  const post = await first;
  assert.equal(post.headers.prefer, 'resolution=merge-duplicates');
  assert.equal(post.url.searchParams.get('on_conflict'), 'id');
  assert.deepEqual(rows.get('a').data, store.get('a'));
  assert.equal(rows.get('a').updated_at, store.updatedAt('a'));
  store.save(state('b', 'flush now'));
  assert.equal(await mirror.flush(), true);
  assert.deepEqual(rows.get('b').data, store.get('b'));
  assert.deepEqual(calls.map(call => call.body.id), ['a', 'b']);
});

test('write failures retry, then delete supersedes a pending upsert and retries', { timeout: 5000 }, async t => {
  const { mirror, store, rows, failures, calls, warnings, nextResponse } = await fixture(t);
  failures.POST = 2;
  store.save(state('a', sensitive));
  assert.equal(await mirror.flush(), true);
  assert.equal(calls.length, 3);
  assert.ok(rows.has('a'));

  const first = nextResponse('DELETE');
  failures.DELETE = 1;
  store.save(state('a', 'must not reappear'));
  store.delete('a');
  const deletion = await first;
  assert.equal(deletion.url.searchParams.get('id'), 'eq."a"');
  assert.equal(await mirror.flush(), true);
  assert.equal(store.get('a'), null);
  assert.equal(rows.has('a'), false);
  assert.deepEqual(calls.map(call => call.method), ['POST', 'POST', 'POST', 'DELETE', 'DELETE']);
  assert.doesNotMatch(warnings.join('\n'), /fake-server-key|private fixture text|must not reappear/);
});

test('a newer save replaces a failed snapshot and flush has a time limit', { timeout: 5000 }, async t => {
  const { mirror, store, rows, failures, calls, warnings, nextResponse } = await fixture(t, { retryBaseMs: 400 });
  failures.POST = 100;
  const first = nextResponse('POST');
  store.save(state('a', 'failed snapshot'));
  await first;
  assert.equal(await mirror.flush(40), false);
  assert.match(warnings.at(-1), /flush incomplete pending=1/);
  failures.POST = 0;
  store.save(state('a', 'new snapshot'));
  assert.equal(await mirror.flush(), true);
  assert.equal(rows.get('a').data.messages[0].text, 'new snapshot');
  assert.equal(calls.at(-1).body.data.messages[0].text, 'new snapshot');
});

test('missing either setting leaves the Store detached from the mirror', { timeout: 5000 }, async t => {
  const { mirror, store, calls } = await fixture(t, { env: {} });
  assert.equal(mirror, null);
  assert.equal(createRemoteMirror(store, { env: { CLOUDBASE_ENV_ID: 'only-id' } }), null);
  assert.equal(createRemoteMirror(store, { env: { CLOUDBASE_APIKEY: 'only-key' } }), null);
  store.save(state('a', sensitive));
  store.delete('a');
  await delay(60);
  assert.equal(calls.length, 0);
});
