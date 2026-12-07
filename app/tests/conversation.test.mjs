import test from 'node:test';
import assert from 'node:assert/strict';
import { client } from './helpers.mjs';
import { newState, consentState, transition, publicView } from '../server/flow.mjs';
import { currentTurn, captureTurn, ensureTimeline } from '../server/conversation.mjs';
import { guides } from '../server/rules/index.mjs';
import { copy, quickQuestions } from '../server/rules/config.mjs';
import { renderTimeline, basis, shouldSendOnEnter, scrollChatToEnd, formatMessage } from '../public/chat-render.mjs';

const textEntries = view => view.timeline.filter(entry => entry.kind === 'message');
const lastUser = view => textEntries(view).findLast(entry => entry.role === 'user');
const cardRenderers = Object.fromEntries(['pressure', 'report', 'contact', 'draft', 'credit'].map(kind => [kind, data => `<article>${kind}:${JSON.stringify(data)}</article>`]));

test('修复1/4 · 初问仅一次，压力卡、历史引导、联系卡按序保留，新消息追加且刷新一致', async t => {
  const c = await client(t);
  let view = await c.consent();
  assert.equal(textEntries(view).filter(entry => entry.text === copy.quickDebt).length, 1);
  view = await c.chat('欠了20万，每月还8000，工资1万2');
  assert.equal(view.timeline.filter(entry => entry.kind === 'pressure').length, 1);
  assert.equal(textEntries(view).filter(entry => entry.text === '你的压力主要在这里').length, 0);
  const pressure = structuredClone(view.timeline.find(entry => entry.kind === 'pressure'));
  view = await c.chat({ action: 'skip_details' });
  const previous = structuredClone(view.timeline);
  const option = view.options.find(option => option.label.includes('什么是置换'));
  view = await c.chat(option);
  assert.deepEqual(view.timeline.slice(0, previous.length), previous);
  view = await c.chat('你能帮我做置换吗');
  assert.deepEqual(view.options.map(option => option.action), ['handoff', 'continue']);
  view = await c.chat({ action: 'handoff' });
  assert.deepEqual(view.options.map(option => option.action), ['continue']);
  const contactIndex = view.timeline.findIndex(entry => entry.kind === 'contact');
  assert.ok(contactIndex > view.timeline.findIndex(entry => entry.text === copy.cannotHelp));
  const beforeNew = structuredClone(view.timeline);
  view = await c.chat('什么是合理的债务结构？');
  assert.deepEqual(view.timeline.slice(0, beforeNew.length), beforeNew);
  assert.ok(view.timeline.findLastIndex(entry => entry.text === '什么是合理的债务结构？') > contactIndex);
  assert.deepEqual(view.timeline.find(entry => entry.kind === 'pressure'), pressure);
  assert.deepEqual((await c.ok('/api/session')).timeline, view.timeline);
  const html = renderTimeline(view, cardRenderers);
  assert.ok(html.indexOf('pressure:') < html.indexOf('contact:'));
  assert.ok(html.indexOf('contact:') < html.lastIndexOf('什么是合理的债务结构？'));
  assert.match(html, /guide-history/);
  assert.doesNotMatch(html, /data-action="option"/); // Controls are rendered once, after the timeline.
});

test('修复1 · 详细报告、草稿快照和联系方式不被后来回答重排或覆盖', async t => {
  const c = await client(t);
  await c.quick('欠了9000，每月还1050，工资10000');
  await c.chat({ action: 'detail' });
  let view = await c.ok('/api/upload', 'POST', { kind: 'repayment_plan' });
  const draft = structuredClone(view.timeline.find(entry => entry.kind === 'draft'));
  view = await c.chat('月供是1200');
  assert.deepEqual(view.timeline.find(entry => entry.entry_id === draft.entry_id).data, draft.data);
  assert.equal(view.timeline.filter(entry => entry.kind === 'draft' && entry.active).length, 1);
  await c.chat({ action: 'confirm_loan' });
  await c.chat({ action: 'done' });
  view = await c.chat({ action: 'skip_expense' });
  if (view.stage === 'difference') view = await c.chat({ action: 'difference_detail' });
  assert.deepEqual(view.timeline.filter(entry => ['report', 'guides', 'contact'].includes(entry.kind)).slice(-3).map(entry => entry.kind), ['report', 'guides', 'contact']);
  const report = structuredClone(view.timeline.find(entry => entry.kind === 'report'));
  const history = structuredClone(view.timeline);
  view = await c.chat('每笔真实年化是多少？');
  assert.deepEqual(view.timeline.slice(0, history.length), history);
  assert.ok(view.messages.at(-1).basis);
  assert.deepEqual((await c.ok('/api/session')).timeline, view.timeline);
  await c.ok('/api/profile', 'PATCH', { monthly_income: 15000 });
  view = await c.ok('/api/session');
  assert.deepEqual(view.timeline.find(entry => entry.entry_id === report.entry_id), report);
  assert.equal(view.timeline.filter(entry => entry.kind === 'report').length, 2);
  assert.equal(view.timeline.filter(entry => entry.kind === 'draft' && entry.active).length, 0);
  assert.equal(view.timeline.filter(entry => entry.kind === 'contact').length, 1);
});

test('修复2 · 原文、换行和HTML安全回显，快捷按钮显示标签，原话埋点与删除同步', async t => {
  const c = await client(t);
  await c.quick();
  let view = await c.chat({ action: 'skip_details' });
  assert.equal(lastUser(view).text, '先不补充，先问问题');
  const original = '  什么是置换？\n<script>window.secret = 1</script> 包过 黑户  ';
  view = await c.chat(original);
  assert.equal(lastUser(view).text, original);
  assert.equal(view.messages.findLast(item => item.role === 'user').text, original);
  assert.equal(c.app.store.get(c.id).events.findLast(event => event.name === 'user_question').props.text, original);
  const html = renderTimeline(view, cardRenderers);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.equal(lastUser(await c.ok('/api/session')).text, original);
  view = await c.ok('/api/data?scope=profile', 'DELETE');
  assert.deepEqual(view.timeline, []);
  assert.equal(JSON.stringify(c.app.store.get(c.id)).includes('window.secret'), false);
  await c.ok('/api/data?scope=all', 'DELETE');
  assert.equal(c.app.store.get(c.id), null);
});

test('修复2 · 区间与内部值不同的按钮回显按钮文字', async t => {
  const c = await client(t);
  await c.consent();
  let view = await c.chat({ action: 'range', range_key: 'total_debt', range_index: 0 });
  assert.equal(lastUser(view).text, quickQuestions[0].ranges[0]);
  await c.chat({ action: 'range', range_key: 'monthly_payment', range_index: 0 });
  await c.chat({ action: 'range', range_key: 'monthly_income', range_index: 2 });
  view = await c.chat({ action: 'skip_details' });
  const guide = view.options.find(option => option.action === 'guide');
  view = await c.chat(guide);
  assert.equal(lastUser(view).text, guide.label);
  await c.chat({ action: 'detail' });
  await c.chat({ action: 'manual' });
  await c.chat('网贷还剩9000，每月还1050，还剩9期，每月8号还');
  view = await c.chat({ action: 'text', text: '没有' });
  assert.equal(lastUser(view).text, '没有当前逾期');
});

test('修复3 · 开场、提问、解释、无法帮助和转人工不带依据，计算结果带依据', async t => {
  const c = await client(t);
  let view = await c.consent();
  assert.ok(textEntries(view).every(entry => !entry.basis));
  await c.chat('200000');
  view = await c.chat('8000');
  assert.ok(textEntries(view).filter(entry => entry.role === 'assistant').every(entry => !entry.basis));
  view = await c.chat('12000');
  assert.ok(view.timeline.some(entry => entry.kind === 'pressure'));
  await c.chat({ action: 'skip_details' });
  view = await c.chat('什么是置换');
  assert.equal(view.messages.at(-1).basis, undefined);
  view = await c.chat('你能帮我做置换吗');
  assert.equal(view.messages.at(-1).basis, undefined);
  view = await c.chat({ action: 'handoff' });
  assert.equal(view.messages.at(-1).basis, undefined);
  assert.doesNotMatch(renderTimeline(view, cardRenderers), /<summary>依据<\/summary>/);
  const numeric = { basis: { layer: '逐笔资料', sources: ['对话'], precision: '估算', calls: ['loan_rate'] } };
  assert.match(basis(numeric), /<summary>依据<\/summary>/);
  assert.equal(basis({ text: '你总共欠多少钱？' }), '');
});

test('修复6 · 自由输入解释题后，刷新和切换档位都不再常驻；失败回答仍保留入口', async t => {
  const c = await client(t);
  await c.quick();
  await c.chat({ action: 'skip_details' });
  let view = await c.chat('什么是置换');
  assert.match(view.messages.at(-1).text, /置换是/);
  assert.ok(!view.options.some(option => /什么是置换/.test(option.label)));
  assert.equal(c.app.store.get(c.id).explanationSeen, true);
  view = await c.ok('/api/session');
  assert.ok(!view.options.some(option => /什么是置换/.test(option.label)));
  for (const quickTier of ['good', 'middle', 'stressed']) assert.ok(!guides({ quickTier, explanationSeen: true, guideClicked: [] }).some(option => /什么是置换/.test(option.label)));
  const now = '2026-11-13T03:00:00Z';
  let state = consentState(newState('failed-answer', now), { privacy: true, sensitive: true }, now);
  state.stage = 'free';
  state = await transition(state, { text: '什么是置换' }, { now, today: '2026-11-13', provider: { chat: async () => ({ text: '能少还999999元', toolCalls: [] }) } });
  assert.equal(state.explanationSeen, undefined);
  assert.ok(state.options.some(option => /什么是置换/.test(option.label)));
});

test('修复1 · 旧会话迁移按原消息锚点定位卡片，不泄露内部档位，重复读取稳定', async () => {
  const now = '2026-11-13T03:00:00Z';
  const state = newState('legacy', now);
  delete state.timeline;
  state.consent = { version: 'test' };
  state.stage = 'free';
  state.pressure = { display: { R: '66.7%' }, pressure_points: ['月供压力'] };
  state.quickTier = 'stressed';
  state.messages = [{ message_id: 'm0', role: 'assistant', text: '你的压力主要在这里', intent: 'pressure', at: now }, { message_id: 'm1', role: 'user', text: '原始问题', safe_text: '已提交一条信息', at: '2026-11-13T03:00:01Z' }];
  ensureTimeline(state);
  assert.deepEqual(state.timeline.map(entry => entry.kind), ['pressure', 'message']);
  const before = structuredClone(state.timeline);
  captureTurn(state, now);
  assert.deepEqual(state.timeline, before);
  const view = await publicView(state);
  assert.equal(view.messages.at(-1).text, '原始问题');
  assert.doesNotMatch(JSON.stringify(view), /stressed|quickTier/);
  assert.deepEqual((await publicView(state)).timeline, view.timeline);
});

test('修复5/1 · Enter发送、Shift换行、输入法组字保护及新消息滚动到底部', () => {
  assert.equal(shouldSendOnEnter({ key: 'Enter' }), true);
  assert.equal(shouldSendOnEnter({ key: 'Enter', shiftKey: true }), false);
  assert.equal(shouldSendOnEnter({ key: 'Enter', isComposing: true }), false);
  assert.equal(shouldSendOnEnter({ key: 'Enter', keyCode: 229 }), false);
  assert.equal(shouldSendOnEnter({ key: 'Enter' }, true), false);
  assert.equal(shouldSendOnEnter({ key: 'a' }), false);
  const container = { scrollTop: 10, scrollHeight: 1200 };
  scrollChatToEnd(container);
  assert.equal(container.scrollTop, 1200);
  container.scrollHeight = 1800;
  scrollChatToEnd(container);
  assert.equal(container.scrollTop, 1800);
});

async function loanCollectionFixture() {
  const now = '2026-11-19T03:00:00Z';
  const reply = '听起来你最近很不容易，我们可以慢慢来。';
  const calls = [];
  const context = { now, today: now.slice(0, 10), id: 'loan-chat', provider: {
    async chat(request) {
      calls.push(request);
      return { text: reply, toolCalls: [] };
    },
  } };
  const initial = consentState(newState('loan-chat', now), { privacy: true, sensitive: true }, now);
  const chat = (state, text) => transition(state, { text }, context);
  const describe = await transition(initial, { action: 'manual' }, context);
  const loanFields = () => chat(describe, '网贷还剩9000，每月还1050');
  const loanOptional = () => chat(describe, '网贷还剩9000，每月还1050，还剩9期，每月8号还，没有逾期');
  return { describe, loanFields, loanOptional, chat, calls, reply };
}

for (const [stage, pending] of [
  ['describe', /类型、剩余本金和月供/],
  ['loan_fields', /剩余期数/],
  ['loan_optional', /当初借了多少、分多少期/],
  ['loan_confirm', /核对后点“对的”/],
]) {
  test(`逐笔采集 · ${stage} 先回应压力，再接回当前问题`, async () => {
    const { describe, loanFields, loanOptional, chat, calls, reply } = await loanCollectionFixture();
    const before = {
      describe: async () => describe,
      loan_fields: loanFields,
      loan_optional: loanOptional,
      loan_confirm: async () => chat(await loanOptional(), '跳过'),
    };
    const state = await before[stage]();
    assert.equal(state.stage, stage);
    const next = await chat(state, '我最近压力很大');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].messages.at(-1).content, '我最近压力很大');
    assert.match(calls[0].system, /采集中的闲聊/);
    assert.match(calls[0].system, pending);
    assert.equal(next.stage, stage);
    assert.equal(next.field, state.field);
    assert.deepEqual(next.drafts, state.drafts);
    assert.deepEqual(next.skipped, state.skipped);
    assert.equal(next.timeline.at(-2).text, reply);
    assert.match(next.timeline.at(-1).text, pending);
  });
}

test('逐笔采集 · 裸数字仍记录为剩余期数', async () => {
  const { loanFields, chat, calls } = await loanCollectionFixture();
  const next = await chat(await loanFields(), '2');
  assert.equal(calls.length, 0);
  assert.equal(next.drafts[0].remaining_terms.value, 2);
  assert.equal(next.field, 'due_day');
});

test('逐笔采集 · 不清楚仍跳过剩余期数', async () => {
  const { loanFields, chat, calls } = await loanCollectionFixture();
  const next = await chat(await loanFields(), '不清楚');
  assert.equal(calls.length, 0);
  assert.deepEqual(next.skipped, ['remaining_terms']);
  assert.equal(next.drafts[0].remaining_terms.value, null);
  assert.equal(next.field, 'due_day');
});

test('逐笔采集 · 简短的逾期回答仍记录字段', async () => {
  const { describe, chat, calls } = await loanCollectionFixture();
  const state = await chat(describe, '网贷还剩9000，每月还1050，还剩9期，每月8号还');
  assert.equal(state.field, 'overdue');
  const next = await chat(state, '没有');
  assert.equal(calls.length, 0);
  assert.equal(next.drafts[0].overdue.value, false);
  assert.equal(next.stage, 'loan_optional');
});

test('逐笔采集 · 对的和确认仍保留核对流程', async () => {
  const { loanOptional, chat, calls } = await loanCollectionFixture();
  const state = await chat(await loanOptional(), '跳过');
  const pending = await chat(state, '确认');
  assert.equal(pending.stage, 'loan_confirm');
  assert.deepEqual(pending.drafts, state.drafts);
  assert.deepEqual(pending.loans, state.loans);
  const saved = await chat(pending, '对的');
  assert.equal(saved.stage, 'sources');
  assert.equal(saved.drafts.length, 0);
  assert.equal(saved.loans[0].status, 'confirmed');
  assert.equal(calls.length, 0);
});

for (const [text, intent] of [['我不想活了', 'crisis'], ['我收到了法院文书', 'legal']]) {
  test(`逐笔采集 · ${intent} 分流优先于问答`, async () => {
    const { loanFields, chat, calls } = await loanCollectionFixture();
    const state = await loanFields();
    const next = await chat(state, text);
    assert.equal(calls.length, 0);
    assert.equal(next.messages.at(-1).intent, intent);
    assert.equal(Boolean(next.crisis), intent === 'crisis');
    assert.equal(next.field, 'remaining_terms');
    assert.deepEqual(next.drafts, state.drafts);
  });
}

test('答复排版 · 模型输出的加粗、列表和换行渲染成结构，且不逃逸HTML', () => {
  const html = formatMessage('先准备这些：\n\n- **债务清单**：本金、月供\n- **征信报告**：看查询\n\n1. 第一步\n2. 第二步\n\n**最关键**的是查询。');
  assert.match(html, /<ul><li><strong>债务清单<\/strong>：本金、月供<\/li>/);
  assert.match(html, /<ol><li>第一步<\/li><li>第二步<\/li><\/ol>/);
  assert.match(html, /<p><strong>最关键<\/strong>的是查询。<\/p>/);
  assert.doesNotMatch(html, /\*\*/);
  // Line breaks inside one paragraph stay visible instead of collapsing.
  assert.equal(formatMessage('第一行\n第二行'), '<p>第一行<br>第二行</p>');
  // Model text is escaped before formatting: no raw tags survive.
  assert.equal(formatMessage('<script>x</script> **粗**'), '<p>&lt;script&gt;x&lt;/script&gt; <strong>粗</strong></p>');
  // A dash that is not a list marker must not become one.
  assert.equal(formatMessage('收入-支出=结余'), '<p>收入-支出=结余</p>');
});
