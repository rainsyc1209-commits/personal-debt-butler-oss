import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { client } from './helpers.mjs';
import { calculate } from '../server/calc.mjs';
import { csv } from '../server/admin.mjs';
import { loadSite } from '../server/site.mjs';
const auth = { Authorization: 'Bearer local-test-admin' };

test('阶段2 · /admin页面、Bearer鉴权、匿名会话筛选与建议层', async t => {
  const c = await client(t); await c.quick();
  const page = await fetch(c.base + '/admin'); assert.equal(page.status, 200); assert.match(await page.text(), /研究工作台/);
  assert.equal((await c.request('/api/admin/sessions')).status, 401);
  assert.equal((await c.request('/api/admin/queue')).status, 401);
  assert.equal((await c.request('/api/admin/dashboard')).status, 401);
  assert.equal((await c.request('/api/admin/export.csv')).status, 401);
  const { items } = await c.ok('/api/admin/sessions?path=quick&reviewed=no', 'GET', undefined, auth);
  assert.equal(items.length, 1); assert.equal(items[0].user_id, c.id);
  assert.equal((await c.ok('/api/admin/sessions?path=detail', 'GET', undefined, auth)).items.length, 0);
  const detail = await c.ok('/api/admin/sessions/' + c.id, 'GET', undefined, auth);
  assert.equal(detail.suggested.tier, 2); assert.ok(detail.quickTier); assert.ok(detail.messages.some(message => message.role === 'user'));
  assert.equal((await c.request('/api/admin/sessions?from=2026-02-31', 'GET', undefined, auth)).status, 400);
});

test('阶段2 · 人工复核与改层历史、实际联系登记、核心指标与后台一致、CSV匿名导出', async t => {
  const c = await client(t); await c.quick(); await c.chat({ action: 'skip_details' });
  await c.chat('什么是合理的债务结构？只用于测试的私密尾注'); await c.chat('你能帮我做置换吗'); await c.chat({ action: 'handoff' });
  const base = '/api/admin/sessions/' + c.id;
  assert.equal((await c.request(base + '/review', 'POST', { tier: 2, reviewer: 'R-A', basis: '' }, auth)).status, 400);
  await c.ok(base + '/review', 'POST', { tier: 2, reviewer: 'R-A', basis: '资料已核对' }, auth);
  await c.ok(base + '/review', 'POST', { tier: 3, reviewer: 'R-B', basis: '补充信息后调整' }, auth);
  await c.ok(base + '/contact', 'POST', { reviewer: 'R-B', basis: '用户主动来电并已核实', method: 'phone', contacted_at: '2026-11-13T03:00:00Z' }, auth);
  let detail = await c.ok(base, 'GET', undefined, auth);
  assert.equal(detail.reviewed_tier, 3); assert.deepEqual(detail.tierHistory.map(item => item.reviewer), ['R-A', 'R-B']);
  assert.equal(detail.contactRegistrations[0].method, 'phone');
  const dashboard = await c.ok('/api/admin/dashboard', 'GET', undefined, auth);
  assert.deepEqual(dashboard.core, await c.ok('/api/metrics', 'GET', undefined, auth));
  assert.equal(dashboard.ratios.active_contact_rate.ratio, 1);
  assert.equal(dashboard.ratios.tier_distribution['3'].numerator, 1);
  const response = await fetch(c.base + '/api/admin/export.csv', { headers: auth });
  assert.equal(response.status, 200); assert.match(response.headers.get('content-type'), /text\/csv/);
  const exported = await response.text(); assert.match(exported, /active_contact_rate/); assert.ok(exported.includes(c.id));
  assert.ok(!exported.includes('私密尾注')); assert.ok(!exported.includes('用户主动来电')); assert.ok(!exported.includes('local-test-admin'));
  await c.ok(base + '/review', 'POST', { tier: null, reviewer: 'R-C', basis: '资料尚不能支持判断' }, auth);
  detail = await c.ok(base, 'GET', undefined, auth); assert.equal(detail.reviewed_tier, null);
  assert.equal((await c.ok('/api/admin/sessions?reviewed=yes', 'GET', undefined, auth)).items[0].reviewed, true);
  assert.equal((await c.ok('/api/metrics', 'GET', undefined, auth)).reviewed_users, 0);
  assert.match(csv([['=danger', '+danger', '@danger', '-danger']]), /'=danger/);
});

test('阶段2 · 危机置顶队列、处理留痕、重新待处理和删除同步清除后台记录', async t => {
  const c = await client(t); await c.quick(); await c.chat('你能帮我做置换吗'); await c.chat({ action: 'handoff' }); await c.chat('我被起诉了'); await c.chat('不想活了');
  let queue = await c.ok('/api/admin/queue', 'GET', undefined, auth);
  assert.equal(queue.items[0].kind, 'crisis'); assert.ok(queue.items.some(item => item.kind === 'legal')); assert.ok(queue.items.some(item => item.kind === 'handoff'));
  const item = queue.items[0], path = `/api/admin/sessions/${c.id}/queue/${item.event_id}`;
  await c.ok(path, 'POST', { reviewer: 'R-C', basis: '已按内部流程核对并记录', status: 'handled' }, auth);
  queue = await c.ok('/api/admin/queue?status=handled', 'GET', undefined, auth);
  assert.equal(queue.items[0].reviewer, 'R-C'); assert.ok(queue.items[0].at); assert.ok(queue.items[0].processed_at);
  await c.ok(path, 'POST', { reviewer: 'R-D', basis: '需要继续跟进', status: 'pending' }, auth);
  assert.equal((await c.ok('/api/admin/queue?status=handled', 'GET', undefined, auth)).items.length, 0);
  await c.ok('/api/data?scope=all', 'DELETE');
  assert.equal((await c.ok('/api/admin/queue', 'GET', undefined, auth)).items.length, 0);
  assert.equal((await c.request('/api/admin/sessions/' + c.id, 'GET', undefined, auth)).status, 404);
});

test('阶段2 · 建议层阈值、未知值和生活底线在Python计算，人工层不被建议覆盖', async () => {
  const state = (income, payment, extra = {}) => ({ quick: { monthly_income: { value: income }, monthly_payment: { value: payment } }, profile: {}, loans: [], events: [], ...extra });
  assert.equal((await calculate('research_tier', { state: state(12000, 1000) })).tier, 1);
  assert.match((await calculate('research_tier', { state: state(12000, 1000) })).basis, /需求未知/);
  assert.equal((await calculate('research_tier', { state: state(12000, 7000) })).tier, 2);
  assert.equal((await calculate('research_tier', { state: state(12000, 10000) })).tier, 3);
  assert.equal((await calculate('research_tier', { state: state(0, 0) })).tier, 3);
  assert.equal((await calculate('research_tier', { state: state(null, 0) })).tier, null);
  assert.equal((await calculate('research_tier', { state: state(12000, 1000, { layer4: true }) })).tier, 4);
  assert.equal((await calculate('research_tier', { state: state(12000, 1000, { layer4: true, tierReview: { reviewer: 'R' }, reviewed_tier: 4 }) })).tier, 1);
  assert.equal((await calculate('research_tier', { state: state(12000, 1000, { layer4: true, tierReview: { reviewer: 'R' }, tierCandidate: 4 }) })).tier, 4);
});

test('阶段2 · 运营信息接口、同意版本和联系卡可配置，默认占位与非法配置保护', async t => {
  const sitePath = fileURLToPath(new URL('./fixtures/site.json', import.meta.url));
  const c = await client(t, { sitePath });
  const site = await c.ok('/api/site'); assert.equal(site.phone, '010-00000000'); assert.equal(site.mode, 'mock');
  assert.equal((await c.consent()).consent.version, 'v2-local-fixture');
  await c.chat('欠了20万，每月还8000，工资1万2'); await c.chat('你能帮我做置换吗');
  const view = await c.chat({ action: 'handoff' }); assert.equal(view.contact.phone, site.phone); assert.equal(view.contact.placeholder, false);
  assert.equal(loadSite(new URL('./missing-site-file.json', import.meta.url), () => {}).phone, '400-000-0000（占位）');
});
