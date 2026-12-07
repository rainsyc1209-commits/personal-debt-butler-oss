import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  formatMoney, formatPercent, formatRatio, formatBoolean, formatTime, formatCount,
  beijingInputToISO, renderDashboard, renderDetail, renderSessions, renderQueue,
} from '../public/admin-render.mjs';
import { scanPublicText } from './scan-forbidden.mjs';
import { client } from './helpers.mjs';

const at = '2026-11-13T03:04:00Z';
const field = (value, source = 'manual', precision = '高') => ({ value, source, precision, confirmed_at: at });
const ratio = (numerator, denominator) => ({ numerator, denominator, ratio: denominator ? numerator / denominator : null });

function readablePart(html) {
  const folds = html.match(/<details\b[^>]*data-raw-data[^>]*>[\s\S]*?<\/details>/g) || [];
  assert.equal(folds.length, 1, 'Each view has exactly one diagnostic fold');
  assert.doesNotMatch(folds[0].split('>')[0], /\bopen\b/, 'Raw data starts collapsed');
  assert.match(folds[0], /查看原始数据/);
  assert.match(folds[0], /<pre>/);
  const visible = html.replace(folds[0], '');
  assert.doesNotMatch(visible, /<pre\b|\[object Object\]|&quot;(?:numerator|denominator|ratio|quick|pressure|tier|questions_shown|remaining_principal)&quot;\s*:/);
  return visible;
}

test('后台显示 · 金额、百分比、未知和布尔格式保留零值', () => {
  assert.equal(formatMoney(1234567.89), '1,234,567.89 元');
  assert.equal(formatMoney(field('0')), '0 元');
  assert.equal(formatMoney(-3200), '-3,200 元');
  assert.equal(formatPercent(0.5), '50.0%');
  assert.equal(formatPercent(66.7, 1), '66.7%');
  assert.equal(formatRatio(ratio(0, 2)), '0.0%');
  assert.equal(formatRatio(ratio(0, 0)), '暂无数据');
  assert.equal(formatBoolean(field(false)), '否');
  assert.equal(formatBoolean(true), '是');
  assert.equal(formatCount(1000), '1,000');
  for (const value of [null, undefined, '', ' ', 'unknown', NaN, Infinity, {}, [], false]) {
    assert.equal(formatMoney(value), '未知');
    assert.equal(formatPercent(value), '未知');
  }
  assert.equal(formatBoolean(null), '未知');
  assert.equal(formatBoolean('false'), '未知');
  assert.equal(formatRatio({ denominator: 2, ratio: null }), '未知');
});

test('后台显示 · 北京时间跨日、午夜和联系时间输入不依赖浏览器时区', () => {
  assert.equal(formatTime(at), '2026-11-13 11:04');
  assert.equal(formatTime('2026-12-31T16:00:00Z'), '2027-01-01 00:00');
  assert.equal(formatTime('2026-11-13T11:04:00+08:00'), '2026-11-13 11:04');
  for (const value of [null, '', 'invalid', 0, {}]) assert.equal(formatTime(value), '未知');
  assert.equal(beijingInputToISO('2026-11-13T11:04'), '2026-11-13T03:04:00.000Z');
  assert.throws(() => beijingInputToISO('2026-02-31T11:04'));
  assert.throws(() => beijingInputToISO('invalid'));
});

test('后台显示 · 看板指标、分层、漏斗和运营统计均可读且保留服务端比例', () => {
  const data = {
    core: { reviewed_users: 2 },
    ratios: { list_completion_rate: ratio(1, 2), active_second_question_rate: ratio(0, 0), active_contact_rate: ratio(0, 2),
      tier_distribution: { 1: ratio(1, 2), 2: ratio(1, 2), 3: ratio(0, 2), 4: ratio(0, 2) } },
    funnel: { '进入': 4, '快速三问完成': 2, '压力卡展示': 2, '选择补充': 0, '清单完成': 0, '详细报告': 0 },
    guides: [{ question: '怎样安排还款？', shown: 2, clicks: 1, rate: ratio(1, 2) }],
    cannot_help: { agent: 1 }, handoff_clicks: 1,
    model: { calls: 2, failures: 1, failure_rate: ratio(1, 2), average_ms: 150.5 },
  };
  const before = structuredClone(data);
  const html = readablePart(renderDashboard(data));
  assert.deepEqual(data, before);
  assert.match(html, /class="metric-value">50\.0%/);
  assert.match(html, /class="metric-fraction">1\/2/);
  assert.match(html, /class="metric-value">暂无数据/);
  assert.match(html, /class="metric-value">0\.0%/);
  assert.match(html, /相对上一步转化率/);
  assert.match(html, /<td>快速三问完成<\/td><td>2<\/td><td>50\.0%/);
  assert.match(html, /<td>清单完成<\/td><td>0<\/td><td>暂无数据/);
  for (const label of ['层 1', '层 2', '层 3', '层 4', '引导问题展示与点击', '代办借款或置换', '转人工点击', '模型调用统计', '150.5 毫秒']) assert.ok(html.includes(label), label);
  data.ratios.list_completion_rate.ratio = 0.432;
  assert.match(readablePart(renderDashboard(data)), /43\.2%/, 'Display uses the API ratio rather than recounting the core metric');
});

test('后台显示 · 详情将建议、借款来源、征信、引导、历史和拦截记录格式化', () => {
  const state = {
    user_id: 'readable-session', suggested: { tier: 2, basis: '月供占比、当前逾期或其他压力信号', living_assumed: true }, quickTier: 'stressed',
    quick: { total_debt: field(200000, 'chat'), monthly_payment: field(8000, 'range', '中'), monthly_income: field(12000) },
    profile: { monthly_income: field(12000), essential_expense: field(null) },
    pressure: { R: 66.7, Y: 1.4, S: 4000, L: 3000, pressure_points: ['工资一半以上用来还款，每月比较紧。'] },
    loans: [{ loan_id: 'loan-a', display_name: '网贷', type: field('online_loan'), remaining_principal: field(9000, 'plan_image'), monthly_payment: field(1050), remaining_terms: field(9), due_day: field(8), overdue: field(false), original_principal: field(null), total_terms: field(12) }],
    credit_summary: { queries_3m: field(2, 'report'), current_overdue: field(false, 'report'), open_accounts: field([{ kind: 'bank_loan', balance: 9000, limit: null, used: null }], 'report') },
    guideLogs: [{ at, tier_type: 'quick', tier: 'stressed', questions_shown: ['怎样安排还款？'] }, { at, tier_type: 'quick', tier: 'stressed', question_clicked: '怎样安排还款？' }],
    tierReview: { reviewer: 'R-A' }, reviewed_tier: 2,
    tierHistory: [{ at, tier: 2, reviewer: 'R-A', basis: '已核对资料', version: 'stage2-v1.1' }, { updated_at: at, tier: null }],
    contactRegistrations: [{ at, contacted_at: at, method: 'phone', reviewer: 'R-A', basis: '已核实来电', version: 'stage2-v1.1' }],
    messages: [{ role: 'user', text: '我想知道每月压力', at }, { role: 'assistant', text: '请先核对资料。', blocked_text: '<script>999999元</script>', validation: 'number_validation', at }],
    events: [{ name: 'model_call', at, props: { kind: 'qa', model: 'local-fixture', duration_ms: 200, input_tokens: null, output_tokens: 5, tool_calls: [{ name: 'summary', status: 'ok' }], success: false, validation: 'number_validation' } }],
  };
  const html = readablePart(renderDetail(state));
  for (const label of ['建议：层 2', '生活费按底线 3,000 元假设', '承压', '200,000 元', '9,000 元', '66.7%', '4,000 元', '2026-11-13 11:04', '还款计划截图', '征信', '每月 8 日', '否', '已核实来电', '已核对资料', '点击', '已拦截', '数字缺少计算依据', 'from-user', 'from-assistant']) assert.ok(html.includes(label), label);
  assert.doesNotMatch(html, /<script>|\bstressed\b|\bnumber_validation\b/);
  assert.match(html, /&lt;script&gt;999999元&lt;\/script&gt;/);
  assert.match(html, /<td>借款本金<\/td>|<th scope="col">借款本金<\/th>/);
  assert.match(html, /class="cell-meta">还款计划截图 · 高/);
  assert.doesNotMatch(readablePart(renderDetail({ ...state, suggested: { tier: 2, basis: '已知生活支出' } })), /生活费按底线/);
});

test('后台显示 · 空数据和旧记录可读，列表与队列使用中文和北京时间', () => {
  for (const render of [renderDashboard, renderDetail, renderSessions, renderQueue]) readablePart(render());
  const sessions = readablePart(renderSessions({ items: [{ user_id: 'anonymous-id', created_at: at, last_activity_at: at, path: 'quick', list_complete: false, pending: ['crisis'], reviewed: true, reviewed_tier: null }] }));
  assert.match(sessions, /2026-11-13 11:04/);
  assert.match(sessions, /无法分层/);
  assert.match(sessions, /危机/);
  const queue = readablePart(renderQueue({ items: [{ user_id: 'anonymous-id', event_id: '0', at, kind: 'crisis', reason: 'model_timeout', status: 'pending' }] }));
  assert.match(queue, /危机 · 优先处理/);
  assert.match(queue, /模型回复超时/);
  assert.match(queue, /value="pending" selected/);
  assert.doesNotMatch(queue, /model_timeout|T03:04|undefined|null/);
  const old = readablePart(renderDetail({ tierHistory: [{ tier: 2, updated_at: at }], events: [{ name: 'contact_made', at, props: { method: 'manual_verified' } }] }));
  assert.match(old, /2026-11-13 11:04/);
  assert.match(old, /人工核实/);
});

test('后台显示 · 中文内部档名仅允许后台精确映射，其他受限词照常拦截', async () => {
  const declaration = "const tierNames = { good: '较好', middle: '一般', stressed: '承压' };";
  assert.deepEqual(scanPublicText('admin-render.mjs', declaration), []);
  assert.ok(scanPublicText('app.mjs', declaration).includes('承压'));
  assert.ok(scanPublicText('admin-render.mjs', declaration + " const extra = '承压';").includes('承压'));
  assert.ok(scanPublicText('admin-render.mjs', declaration + '包过').includes('包过'));
  const controller = await readFile(new URL('../public/admin.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(controller, /JSON\.stringify\([^)]*,\s*null|<pre>/);
});

test('后台显示 · 从实际后台API返回数据渲染，核心指标和会话字段保持兼容', async t => {
  const c = await client(t, { env: {} });
  await c.quick();
  await c.chat({ action: 'skip_details' });
  const auth = { Authorization: 'Bearer local-test-admin' };
  const state = await c.ok('/api/admin/sessions/' + c.id, 'GET', undefined, auth);
  const detail = readablePart(renderDetail(state));
  assert.match(detail, /建议：层 2/);
  assert.match(detail, /200,000 元/);
  const dashboard = await c.ok('/api/admin/dashboard', 'GET', undefined, auth);
  assert.deepEqual(dashboard.core, await c.ok('/api/metrics', 'GET', undefined, auth));
  assert.match(readablePart(renderDashboard(dashboard)), /人工四层分布/);
});
