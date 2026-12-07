import assert from 'node:assert/strict';
import { createApp } from '../server/index.mjs';

export async function client(t, options = {}) {
  const app = createApp({ pdfLocalOcr: false, dbPath: ':memory:', adminToken: 'local-test-admin', clock: () => new Date('2026-11-13T03:00:00Z'), ...options });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  let id;
  async function request(path, method = 'GET', data, extra = {}) {
    const response = await fetch(base + path, { method, headers: { ...(id ? { 'X-Session-ID': id } : {}), ...(data ? { 'Content-Type': 'application/json' } : {}), ...extra }, body: data ? JSON.stringify(data) : undefined });
    const body = await response.json();
    return { status: response.status, body };
  }
  const created = await request('/api/session', 'POST');
  id = created.body.user_id;
  assert.equal(created.status, 201);
  async function ok(path, method, data, extra) {
    const result = await request(path, method, data, extra);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  }
  return { app, base, id, request, ok,
    consent: () => ok('/api/consent', 'POST', { privacy: true, sensitive: true }),
    chat: data => ok('/api/chat', 'POST', typeof data === 'string' ? { text: data } : data),
    quick: async (text = '欠了20万，每月还8000，工资1万2') => { await ok('/api/consent', 'POST', { privacy: true, sensitive: true }); return ok('/api/chat', 'POST', { text }); },
  };
}
