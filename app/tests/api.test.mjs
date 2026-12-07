import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { client } from './helpers.mjs';

test('T01/T02 · 双同意强制、同意版本、直接进入快速三问', async t => {
  const c = await client(t);
  assert.equal((await c.request('/api/chat', 'POST', { text: '20000' })).status, 403);
  assert.equal((await c.request('/api/consent', 'POST', { privacy: true, sensitive: false })).status, 400);
  const state = await c.consent();
  assert.equal(state.stage, 'quick');
  assert.equal(state.consent.version, 'v1.1-stage1');
  assert.ok(state.messages[0].text.includes('三个数'));
  assert.equal(c.app.store.get(c.id).events.filter(event => event.name === 'consent_accept').length, 1);
});

test('T17 · 区间三问和正确引导', async t => {
  const c = await client(t);
  await c.consent();
  await c.chat({ range_key: 'total_debt', range_index: 0 });
  await c.chat({ range_key: 'monthly_payment', range_index: 0 });
  let view = await c.chat({ range_key: 'monthly_income', range_index: 2 });
  assert.equal(view.progress.percent, 20);
  assert.equal(c.app.store.get(c.id).quickTier, 'good');
  view = await c.chat({ action: 'skip_details' });
  assert.ok(view.options.some(option => option.label === '帮我规划一下还款计划'));
  assert.ok(view.options.some(option => option.label === '什么是置换？'));
  assert.equal(JSON.stringify(view).includes('quickTier'), false);
});

test('T03/T13 · 危机立即暂停、返回后等主动输入、层四抑制联系', async t => {
  const c = await client(t);
  await c.quick();
  await c.chat('帮我做置换');
  await c.chat({ action: 'handoff' });
  let view = await c.chat('不想活了');
  assert.equal(view.crisis, true);
  assert.equal(view.paused, true);
  assert.equal(view.contact, null);
  assert.deepEqual(view.drafts, []);
  assert.deepEqual(view.messages, []);
  assert.equal((await c.request('/api/upload', 'POST', { kind: 'repayment_plan' })).status, 409);
  view = await c.chat({ action: 'crisis_return' });
  assert.equal(view.crisis, false);
  assert.equal(view.paused, true);
  assert.equal(view.contact, null);
  view = await c.chat('继续理清债务');
  assert.equal(view.paused, false);
  view = await c.ok('/api/events', 'POST', { name: 'tool_open', page: 'data' });
  assert.equal(view.contact, null);
  view = await c.chat({ action: 'handoff' });
  assert.equal(view.contact, null);
});

test('法律专业渠道和层四候选', async t => {
  const c = await client(t);
  await c.quick();
  const view = await c.chat('我收到了法院文书');
  assert.match(view.messages.at(-1).text, /12348.*12378/);
  assert.equal(c.app.store.get(c.id).tierCandidate, 4);
  assert.equal(view.contact, null);
});

test('T06 · 已录两笔对齐四账户，只追问缺失月供', async t => {
  const c = await client(t);
  await c.quick();
  await c.chat({ action: 'detail' });
  await c.ok('/api/upload', 'POST', { kind: 'repayment_plan', pages: 2 });
  await c.chat({ action: 'confirm_loan' });
  await c.chat({ action: 'confirm_loan' });
  let view = await c.ok('/api/upload', 'POST', { kind: 'credit_report' });
  assert.equal(view.stage, 'credit_confirm');
  view = await c.chat({ action: 'confirm_credit', selected: ['open_accounts', 'current_overdue'] });
  assert.match(view.messages.at(-1).text, /还有 2 笔/);
  assert.match(view.prompt, /月供/);
  assert.equal(c.app.store.get(c.id).drafts.length, 2);
  assert.equal(c.app.store.get(c.id).creditDraft, null);
  assert.equal(c.app.store.get(c.id).credit_summary.queries_3m, undefined);
});

test('T07 · 缺月供保留未知且无完整排序', async t => {
  const c = await client(t);
  await c.quick();
  await c.ok('/api/loans', 'POST', { remaining_principal: 9000, remaining_terms: 9, due_day: 8, overdue: false, type: 'online_loan', confirmed: true });
  const overview = await c.ok('/api/overview');
  assert.equal(overview.summary.monthly_payment, null);
  assert.equal(overview.summary.display.monthly_payment, '未知');
  assert.equal(overview.order.status, 'incomplete');
  assert.deepEqual(overview.order.order, []);
});

test('T10 · 日息自然语言进入报价并追问计息方式', async t => {
  const c = await client(t);
  await c.quick();
  let view = await c.chat('日息万五，借1万12期');
  assert.equal(view.navigate, 'quote');
  assert.equal(view.quoteDraft.rate_value, 5);
  assert.equal(view.quoteDraft.amount, 10000);
  assert.equal(view.quoteDraft.terms, 12);
  const result = await c.ok('/api/calc/quote', 'POST', view.quoteDraft);
  assert.equal(result.needClarify, true);
});

test('T19 · 当前逾期详细档与报告后联系', async t => {
  const c = await client(t);
  await c.quick('欠了9000，每月还1050，工资10000');
  await c.chat({ action: 'detail' });
  await c.ok('/api/upload', 'POST', { kind: 'repayment_plan' });
  await c.chat('当前逾期');
  await c.chat({ action: 'confirm_loan' });
  await c.chat({ action: 'done' });
  const view = await c.chat({ action: 'skip_expense' });
  assert.equal(view.stage, 'free');
  assert.equal(c.app.store.get(c.id).detailTier, 'stressed');
  assert.ok(view.contact);
  assert.ok(view.options.some(option => option.label.includes('合理的债务结构')));
});

test('T20 · 明确验收样例差异提示并选择合计口径', async t => {
  const c = await client(t);
  await c.quick('欠了20万，每月还8000，工资12000');
  await c.ok('/api/loans', 'POST', { remaining_principal: 200000, monthly_payment: 6500, remaining_terms: 36, due_day: 8, overdue: false, confirmed: true });
  await c.chat({ action: 'done' });
  let view = await c.chat({ action: 'skip_expense' });
  assert.equal(view.stage, 'difference');
  assert.match(view.messages.at(-1).text, /8,000.*6,500/);
  view = await c.chat({ action: 'difference_quick' });
  assert.equal(view.report.basisChoice, 'quick');
});

test('T23 · 快速路径询问逐笔内容不编数', async t => {
  const c = await client(t);
  await c.quick();
  await c.chat({ action: 'skip_details' });
  const view = await c.chat('先还哪笔');
  assert.equal(view.messages.at(-1).text, '要算这个需要你补充每笔借款的信息');
  assert.ok(view.options.some(option => option.action === 'detail'));
});

test('T14 · 全删后会话、联系、消息、日志和统计均消失', async t => {
  const c = await client(t);
  await c.quick();
  await c.chat('帮我做置换');
  await c.chat({ action: 'handoff' });
  const result = await c.ok('/api/data?scope=all', 'DELETE');
  assert.deepEqual(result, { deleted: true, page: 'consent' });
  assert.equal(c.app.store.get(c.id), null);
  assert.equal(c.app.store.db.prepare('SELECT count(*) AS n FROM events').get().n, 0);
  assert.equal(c.app.store.db.prepare('SELECT count(*) AS n FROM contacts').get().n, 0);
  assert.equal((await c.request('/api/session')).status, 401);
  const metrics = await c.ok('/api/metrics', 'GET', undefined, { Authorization: 'Bearer local-test-admin' });
  assert.equal(metrics.trial_users, 0);
});

test('按组删除清除相关聊天和草稿、保留其他组', async t => {
  const c = await client(t);
  await c.quick();
  await c.ok('/api/loans', 'POST', { remaining_principal: 10000, monthly_payment: 1000, remaining_terms: 12, confirmed: true });
  let view = await c.ok('/api/data?scope=profile', 'DELETE');
  assert.equal(view.messages.length, 0);
  assert.equal(view.drafts.length, 0);
  assert.equal(view.profile.display.monthly_income, undefined);
  assert.equal((await c.ok('/api/loans')).loans.length, 1);
  assert.deepEqual(c.app.store.get(c.id).quick, {});
});

test('指标 · 管理鉴权、引导点击不计主动问、点击不算实际联系', async t => {
  const c = await client(t);
  await c.quick();
  let view = await c.chat({ action: 'skip_details' });
  const option = view.options.find(option => option.action === 'guide');
  await c.chat({ action: 'guide', text: option.text });
  assert.equal((await c.request('/api/metrics')).status, 401);
  const headers = { Authorization: 'Bearer local-test-admin' };
  let metrics = await c.ok('/api/metrics', 'GET', undefined, headers);
  assert.equal(metrics.active_second_question_rate, 0);
  await c.chat('什么是合理的债务结构？');
  await c.ok('/api/events', 'POST', { name: 'tool_open', page: 'data' });
  await c.ok('/api/events', 'POST', { name: 'contact_click' });
  metrics = await c.ok('/api/metrics', 'GET', undefined, headers);
  assert.equal(metrics.active_second_question_rate, 1);
  assert.equal(metrics.active_contact_rate, 0);
  assert.equal((await c.request('/api/events', 'POST', { name: 'contact_made' })).status, 401);
  await c.ok('/api/events', 'POST', { name: 'contact_made' }, headers);
  await c.ok('/api/events', 'POST', { name: 'tier_review', tier: 2, basis: '测试人工确认' }, headers);
  metrics = await c.ok('/api/metrics', 'GET', undefined, headers);
  assert.equal(metrics.active_contact_rate, 1);
  assert.equal(metrics.tier_distribution['2'].ratio, 1);
});

test('并发确认与坏输入不会损坏已存状态', async t => {
  const c = await client(t);
  await c.quick();
  await c.chat({ action: 'detail' });
  await c.ok('/api/upload', 'POST', { kind: 'repayment_plan' });
  const request = { action: 'confirm_loan', request_id: 'same-id' };
  await Promise.all([c.chat(request), c.chat(request)]);
  assert.equal((await c.ok('/api/loans')).loans.length, 1);
  const before = c.app.store.get(c.id);
  assert.equal((await c.request('/api/loans', 'POST', { remaining_principal: -100, confirmed: true })).status, 400);
  assert.deepEqual(c.app.store.get(c.id), before);
});

test('首页与session可访问，静态边界与CSP', async t => {
  const c = await client(t);
  const response = await fetch(c.base + '/');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-security-policy'), /connect-src 'self'/);
  assert.match(await response.text(), /债务管家/);
  assert.equal((await fetch(c.base + '/server/index.mjs')).status, 404);
  assert.equal((await c.ok('/api/session')).user_id, c.id);
});

test('只读依据文件哈希保持一致', async t => {
  const raw = await readFile(new URL('./protected-files.json', import.meta.url), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (raw === null) return t.skip('本地依据清单未同步');
  const manifest = JSON.parse(raw.replace(/^\uFEFF/, ''));
  for (const file of manifest) assert.equal(createHash('sha256').update(await readFile(file.path)).digest('hex').toUpperCase(), file.sha256, file.path);
});

test('手动逐笔 · 缺项追问、可选项跳过、未知不计完成、插话续接', async t => {
  const c = await client(t);
  await c.quick('欠了八千，每月还九百，工资一万二');
  await c.chat({ action: 'detail' });
  await c.chat({ action: 'manual' });
  let view = await c.chat('网贷还剩八千，每月还九百');
  assert.equal(view.stage, 'loan_fields');
  assert.match(view.prompt, /剩余期数/);
  view = await c.chat('什么是置换');
  assert.match(view.messages.at(-2).text, /置换是/);
  assert.match(view.prompt, /剩余期数/);
  view = await c.chat('十期');
  // A complete sentence is supported. Unlabelled term quantities prompt again.
  if (view.stage === 'loan_fields' && view.prompt.includes('剩余期数')) view = await c.chat('还剩十期');
  view = await c.chat('每月八号还，没有逾期');
  assert.equal(view.stage, 'loan_optional');
  view = await c.chat('跳过');
  assert.equal(view.stage, 'loan_confirm');
  view = await c.chat({ action: 'confirm_loan' });
  assert.equal(view.stage, 'sources');
  const saved = (await c.ok('/api/loans')).loans[0];
  assert.equal(saved.fields.find(field => field.key === 'original_principal').value, null);
  assert.equal(saved.rate.estimated, true);
});

test('刷新恢复草稿和可恢复识别失败', async t => {
  const c = await client(t);
  await c.quick();
  await c.chat({ action: 'detail' });
  assert.equal((await c.request('/api/upload', 'POST', { kind: 'repayment_plan', fail: true })).status, 422);
  let view = await c.ok('/api/upload', 'POST', { kind: 'repayment_plan' });
  const restored = await c.ok('/api/session');
  assert.deepEqual(restored.drafts, view.drafts);
  assert.equal((await c.ok('/api/loans')).loans.length, 0);
  view = await c.chat('月供是1200');
  assert.equal(view.drafts[0].fields.find(field => field.key === 'monthly_payment').value, 1200);
});

test('单笔编辑和收入修改重新计算、来源记录手填', async t => {
  const c = await client(t);
  await c.quick('欠了9000，每月还1050，工资12000');
  await c.chat({ action: 'detail' });
  await c.ok('/api/upload', 'POST', { kind: 'repayment_plan' });
  await c.chat({ action: 'confirm_loan' });
  await c.chat({ action: 'done' });
  await c.chat('生活支出3000');
  const saved = (await c.ok('/api/loans')).loans[0];
  let view = await c.ok(`/api/loans/${saved.loan_id}`, 'PATCH', { monthly_payment: 1200, confirmed: true });
  if (view.stage === 'difference') view = await c.chat({ action: 'difference_detail' });
  assert.equal(view.report.summary.monthly_payment, 1200);
  assert.equal(c.app.store.get(c.id).loans[0].monthly_payment.source, 'manual');
  assert.equal(c.app.store.get(c.id).loans[0].remaining_principal.source, 'plan_image');
  view = await c.ok('/api/profile', 'PATCH', { monthly_income: 15000, essential_expense: 3000 });
  assert.equal(view.report.summary.R, 8);
  assert.equal(view.report.summary.disposable, 10800);
});

test('真实上传字节只经内存，摘要与存储不包含原文', async t => {
  const c = await client(t);
  await c.quick();
  await c.chat({ action: 'detail' });
  const privateBytes = Buffer.from('原件敏感内容-姓名与账号-should-never-persist', 'utf8');
  const response = await fetch(c.base + '/api/upload', { method: 'POST', headers: { 'X-Session-ID': c.id, 'X-Upload-Kind': 'repayment_plan', 'Content-Type': 'application/octet-stream', 'X-Request-ID': 'raw-file-test' }, body: privateBytes });
  assert.equal(response.status, 200);
  const view = await response.json();
  assert.equal(view.drafts[0].fields.find(field => field.key === 'remaining_principal').value, 9000);
  assert.equal((await c.ok('/api/loans')).loans.length, 0);
  assert.equal(JSON.stringify(c.app.store.get(c.id)).includes('should-never-persist'), false);
  assert.ok(c.app.store.get(c.id).uploads.every(upload => upload.deleted_at));
});
