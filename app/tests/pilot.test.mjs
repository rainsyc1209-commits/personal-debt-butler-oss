import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import * as chatRender from '../public/chat-render.mjs';
import { createApp } from '../server/index.mjs';
import { client } from './helpers.mjs';
import { startFake } from './fake-openai.mjs';
import { setImmediate as flush } from 'node:timers/promises';

test('页面停留按路由和可见区间计时，切页时离开事件先于工具打开和进入事件', async () => {
  const source = await readFile(new URL('../public/app.mjs', import.meta.url), 'utf8');
  const view = { user_id: 'test-session', consent: {}, options: [], uploads: [], profile: { display: {} } };
  const requests = [];
  const handlers = {};
  const root = { setAttribute() {}, querySelectorAll: () => [] };
  const dialog = { addEventListener() {} };
  const document = {
    hidden: false,
    querySelector: selector => ({ '#app': root, '#dialog': dialog, '#feedback': {} })[selector] ?? null,
    addEventListener: (name, handler) => { handlers[name] = handler; },
  };
  const history = {
    state: null,
    pushState(route) { this.state = route; },
    replaceState(route) { this.state = route; },
  };
  const started = 1796173323123;
  let now = started;
  await runInNewContext(source.replace(/import (.+) from '.+';/, 'const $1 = chatRender;'), {
    chatRender, document, history,
    Date: { now: () => now },
    localStorage: { getItem: key => key === 'debt-session' ? view.user_id : null, setItem() {} },
    window: { addEventListener: (name, handler) => { handlers[name] = handler; }, scrollTo() {} },
    requestAnimationFrame() {},
    fetch: async (path, { body, headers, keepalive }) => {
      if (path === '/api/events') {
        assert.equal(headers['X-Session-ID'], view.user_id);
        assert.equal(keepalive, true);
        requests.push(JSON.parse(body));
      }
      const result = path === '/api/site' ? {} : path === '/api/overview' ? { loans: [] } : view;
      return { ok: true, json: async () => result };
    },
  });
  const clickPage = page => handlers.click({ target: { closest: () => ({ dataset: { action: 'page', page } }) } });
  const setHidden = hidden => { document.hidden = hidden; handlers.visibilitychange(); };
  now += 2600;
  await clickPage('overview');
  await flush();
  now += 1200;
  setHidden(true);
  setHidden(true);
  now += 30000;
  setHidden(false);
  setHidden(false);
  await clickPage('overview');
  await flush();
  now += 3499;
  await clickPage('data');
  await flush();
  now += 499;
  handlers.popstate({ state: { debtRoute: { page: 'chat', workspace: 'debt' } } });
  await flush();
  assert.deepEqual(requests, [
    { name: 'page_enter', props: { page: 'chat', started_at: started } },
    { name: 'page_leave', props: { page: 'chat', duration_seconds: 3 } },
    { name: 'tool_open', page: 'overview' },
    { name: 'page_enter', props: { page: 'overview', started_at: started + 2600 } },
    { name: 'page_leave', props: { page: 'overview', duration_seconds: 1 } },
    { name: 'page_enter', props: { page: 'overview', started_at: started + 33800 } },
    { name: 'tool_open', page: 'overview' },
    { name: 'page_leave', props: { page: 'overview', duration_seconds: 3 } },
    { name: 'tool_open', page: 'data' },
    { name: 'page_enter', props: { page: 'data', started_at: started + 37299 } },
    { name: 'page_leave', props: { page: 'data', duration_seconds: 0 } },
    { name: 'page_enter', props: { page: 'chat', started_at: started + 37798 } },
  ]);
});

test('产品发布要求真实模型配置并拒绝模拟上传', async t => {
  assert.throws(() => createApp({ env: {}, productRelease: true }), /模型服务/);
  const gateway = await startFake();
  t.after(() => gateway.close());
  const c = await client(t, { env: gateway.env, productRelease: true, dialogue: true });
  const site = await c.ok('/api/site');
  assert.equal(site.mode, 'openai-compatible');
  assert.equal(site.product_release, true);
  assert.equal(site.contact_available, false);
  await c.ok('/api/consent', 'POST', { privacy: true, sensitive: true, workspace: 'debt' });
  const upload = await c.request('/api/upload', 'POST', { kind: 'repayment_plan', demo: true }, { 'X-Workspace-Mode': 'debt' });
  assert.equal(upload.status, 415);
  assert.equal(gateway.requests.length, 0);
});

test('删除公网示例后回到内测首页，保留体验会话', async () => {
  const source = await readFile(new URL('../public/app.mjs', import.meta.url), 'utf8');
  const storage = new Map([
    ['debt-example-session', 'example-session'],
    ['debt-example-workspace', 'knowledge'],
    ['debt-practice-session', 'practice-session'],
    ['debt-practice-workspace', 'debt'],
  ]);
  const requests = [];
  const destinations = [];
  const handlers = {};
  const root = { setAttribute() {}, querySelectorAll: () => [] };
  const dialog = { addEventListener() {}, close() {}, querySelector: () => null };
  const responses = {
    'GET /api/site': { demo_only_uploads: true },
    'GET /api/session': { user_id: 'example-session', consent: {} },
    'DELETE /api/data?scope=all': {},
    'POST /api/session': { user_id: 'blank-session' },
  };
  await runInNewContext(source.replace(/import (.+) from '.+';/, 'const $1 = chatRender;'), {
    chatRender,
    document: {
      documentElement: { dataset: { pilotSession: 'example' } },
      querySelector: selector => ({ '#app': root, '#dialog': dialog, '#feedback': {} })[selector] ?? null,
      createElement: () => ({ setAttribute() {}, remove() {} }),
      addEventListener: (name, handler) => { handlers[name] = handler; },
    },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    window: { addEventListener() {}, location: { replace: path => destinations.push(path) } },
    history: { state: { debtRoute: { page: 'home', workspace: 'debt', loanId: null, isDraft: false } } },
    clearTimeout,
    fetch: async (path, { method, headers }) => {
      const request = method + ' ' + path;
      requests.push([request, headers['X-Session-ID']]);
      return { ok: true, json: async () => responses[request] };
    },
  });

  await handlers.click({ target: { closest: () => ({ dataset: { action: 'confirm-delete' } }) } });
  assert.deepEqual(requests, [
    ['GET /api/site', 'example-session'],
    ['GET /api/session', 'example-session'],
    ['DELETE /api/data?scope=all', 'example-session'],
  ]);
  assert.deepEqual(destinations, ['/phone']);
  assert.deepEqual([...storage], [
    ['debt-practice-session', 'practice-session'],
    ['debt-practice-workspace', 'debt'],
  ]);
});
