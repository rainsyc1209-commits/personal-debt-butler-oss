import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createApp } from '../server/index.mjs';
import { newState } from '../server/flow.mjs';
import { client } from './helpers.mjs';

test('POST /api/events stores dwell events and GET /api/admin/usage exports their timing', async t => {
  const c = await client(t);
  const pageEnter = { name: 'page_enter', props: { page: 'chat', started_at: 1796173323123 } };
  const pageLeave = { name: 'page_leave', props: { page: 'chat', duration_seconds: 8 } };
  assert.equal((await c.request('/api/events', 'POST', pageEnter)).status, 403);
  await c.consent();
  await c.ok('/api/events', 'POST', { ...pageEnter, props: { ...pageEnter.props, text: 'discard me' } });
  await c.ok('/api/events', 'POST', pageLeave);
  assert.equal((await c.request('/api/events', 'POST', { name: 'page_leave', props: { page: 'chat', duration_seconds: '8' } })).status, 400);
  assert.equal((await c.request('/api/events', 'POST', { name: 'page_enter', props: { page: 'unknown', started_at: 1 } })).status, 400);

  const expected = [pageEnter, pageLeave];
  const isDwellEvent = ({ name }) => name === 'page_enter' || name === 'page_leave';
  const stored = c.app.store.get(c.id).events.filter(isDwellEvent);
  assert.deepEqual(stored.map(({ name, props }) => ({ name, props })), expected);
  const usage = await c.ok('/api/admin/usage', 'GET', undefined, { Authorization: 'Bearer local-test-admin' });
  assert.deepEqual(usage.events.filter(isDwellEvent).map(({ name, p }) => ({ name, props: p })), expected);
});

test('GET /api/admin/usage requires admin auth and exports only usage metadata', async t => {
  const app = createApp({
    dbPath: ':memory:', adminToken: 'test-admin-token', clock: () => new Date('2026-12-02T16:05:59Z'),
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => app.close());
  const url = 'http://127.0.0.1:' + app.server.address().port + '/api/admin/usage';
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { Authorization: 'Bearer invalid-token' } })).status, 401);

  const at = '2026-12-02T01:02:03Z';
  const message = '这段用户原话绝不能出现在看板';
  const contact = '17100001234';
  const amount = 23456789;
  const sessionId = '463570fe-e6c7-4a11-8366-b0bab766753c';
  const state = newState(sessionId, at);
  state.site = { mode: 'openai-compatible', phone: contact };
  state.contacts = [{ phone: contact }];
  state.loans = [{ remaining_principal: amount }];
  state.messages = [
    { text: message, at, role: 'user' },
    { text: message, original_question: message, intent: 'qa', at, numbers_checked: false,
      tool_calls: ['quick_pressure', { name: 'loan_rate', arguments: { amount } }, { name: contact }] },
    { at, tool_calls: ['summary'] },
  ];
  state.uploads = [{ type: 'credit_report', recognition_mode: 'credit_pdf_text', recognized_at: at,
    fields_recognized: 7, filename: message, loan_amount: amount }];
  state.events = [
    { name: 'model_call', at, props: { kind: 'qa', model: 'mock-model', duration_ms: 12, success: true,
      input_tokens: 30, output_tokens: null, validation: 'passed', text: message,
      tool_calls: ['quick_pressure', { name: 'loan_rate', arguments: { amount } }, { name: contact }] } },
    { name: 'tool_open', at, props: { page: contact } },
    { name: 'tool_open', at, props: { page: 'data' } },
    { name: 'user_question', at, props: { text: message, intent: 'question', substantive: true,
      reason: { text: message }, scope: contact, amount } },
  ];
  app.store.save(state);

  const headers = { Authorization: 'Bearer test-admin-token' };
  const response = await fetch(url, { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const raw = await response.text();
  for (const confidential of [message, contact, String(amount), sessionId]) assert.ok(!raw.includes(confidential));

  const data = JSON.parse(raw);
  const u = data.users[0].u;
  const time = '2026-12-02 09:02';
  assert.match(u, /^[0-9a-f]{64}$/);
  assert.deepEqual(data, {
    generated: '2026-12-03 00:05',
    users: [{ u, mode: 'openai-compatible', at: time }],
    tools: [
      { u, at: time, name: 'quick_pressure', intent: 'qa', ok: false },
      { u, at: time, name: 'loan_rate', intent: 'qa', ok: false },
      { u, at: time, name: 'summary', intent: '', ok: true },
    ],
    uploads: [{ u, type: 'credit_report', mode: 'credit_pdf_text', fields: 7, at: time }],
    events: [
      { u, name: 'model_call', at: time, p: { kind: 'qa', model: 'mock-model', duration_ms: 12, success: true,
        input_tokens: 30, output_tokens: null, validation: 'passed', tools: ['quick_pressure', 'loan_rate'] } },
      { u, name: 'tool_open', at: time, p: {} },
      { u, name: 'tool_open', at: time, p: { page: 'data' } },
      { u, name: 'user_question', at: time, p: { intent: 'question', substantive: true } },
    ],
  });
  assert.deepEqual(await (await fetch(url, { headers })).json(), data);
});
