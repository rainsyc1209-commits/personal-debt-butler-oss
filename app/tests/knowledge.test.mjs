import test from 'node:test';
import assert from 'node:assert/strict';
import { startFake, textResponse, toolResponse } from './fake-openai.mjs';
import { client } from './helpers.mjs';
import { createProvider } from '../server/llm/provider.mjs';
import { knowledgeTopics, lookupKnowledge, pendingNotice, renderKnowledge } from '../server/llm/knowledge/index.mjs';
import { validateAnswer } from '../server/llm/numbers.mjs';
import { createToolExecutor } from '../server/llm/tools.mjs';
import { consentState, newState, transition } from '../server/flow.mjs';
import { copy, triggers } from '../server/rules/config.mjs';
import { guard } from '../server/rules/index.mjs';

const now = '2026-11-13T03:00:00Z';
const state = consentState(newState('knowledge-fixture', now), { privacy: true, sensitive: true }, now);
state.stage = 'free';
state.firstResultAt = now;

async function fake(t, handler) {
  const local = await startFake(handler);
  t.after(() => local.close());
  return local;
}

function ask(text, local) {
  return transition(state, { text }, { now, today: '2026-11-13', id: 'knowledge-draft', provider: createProvider(local.env),
    calculate: async op => { assert.equal(op, 'extract'); return { fields: {} }; },
  });
}

function relayKnowledge(body) {
  return textResponse(renderKnowledge(JSON.parse(body.messages.at(-1).content).entries));
}

test('知识检索 · 公开条目字段和数字完整，内部经验不出工具', async () => {
  const lookup = createToolExecutor(state, () => assert.fail('知识检索不调用引擎'));
  const pending = [];
  for (const topic of knowledgeTopics) {
    const result = await lookup('knowledge_lookup', { topic });
    const [entry] = result.entries;
    assert.equal(entry.topic, topic);
    assert.equal(typeof entry.disclaimer, 'string');
    assert.equal(typeof entry.pending, 'boolean');
    assert.ok(Array.isArray(entry.numbers));
    assert.equal(validateAnswer(renderKnowledge(result.entries), { result }, {}).numbers_checked, true, topic);
    if (entry.pending) {
      pending.push(topic);
      assert.ok(entry.text.includes(pendingNotice));
    }
  }
  assert.deepEqual(pending.sort(), ['credit_income_detail_pending', 'credit_overdue_detail_pending', 'credit_structure_detail_pending', 'refi_criteria', 'refi_criteria_pending']);
  for (const topic of ['credit_internal_provident_fund', 'refi_internal_cost', 'missing']) {
    assert.equal((await lookup('knowledge_lookup', { topic })).error, 'invalid_parameters');
  }
  const queries = lookupKnowledge('credit_queries');
  assert.equal(validateAnswer('近3个月9次', { queries }, {}).numbers_checked, true);
  assert.equal(validateAnswer('近3个月9次', {}, {}).numbers_checked, false);
  assert.equal(validateAnswer('近3个月999次', { queries }, {}).numbers_checked, false);
  assert.equal(validateAnswer('九十九个月', { queries }, {}).numbers_checked, false);
});

test('知识检索 · 本地兼容接口先查置换、查询和报价，再保留免责声明及数字', async t => {
  const cases = [
    ['什么是置换？', 'refi', /置换是.*3 种情景/],
    ['查询次数会不会影响审批？', 'credit_queries', /近3个月.*9次/],
    ['垫资报价里的3+7是什么意思？', 'pricing', /3\+7/],
  ];
  for (const [question, topic, expected] of cases) {
    const local = await fake(t, (body, count) => count === 1 ? toolResponse('knowledge_lookup', { topic }) : relayKnowledge(body));
    const next = await ask(question, local);
    const answer = next.messages.at(-1);
    assert.equal(local.requests.length, 2);
    assert.ok(local.requests[0].tools.some(tool => tool.function.name === 'knowledge_lookup'));
    const entry = JSON.parse(local.requests[1].messages.at(-1).content).entries[0];
    assert.equal(entry.topic, topic);
    assert.ok(entry.disclaimer && answer.text.includes(entry.disclaimer));
    assert.match(answer.text, expected);
    assert.equal(answer.numbers_checked, true);
    assert.equal(answer.validation, 'passed');
    assert.ok(answer.tool_calls.includes('knowledge_lookup'));
    assert.equal(answer.basis, undefined);
  }
});

test('知识检索 · 待补仍然待校准，模型给出的期限或定论不进入回答', async t => {
  const topic = 'credit_overdue_detail_pending';
  const local = await fake(t, (_body, count) => count === 1 ? toolResponse('knowledge_lookup', { topic }) : textResponse('结清后3个月一定可以置换。'));
  const next = await ask('逾期结清后多久可以开始评估置换？', local);
  const answer = next.messages.at(-1);
  assert.equal(local.requests.length, 2);
  assert.equal(JSON.parse(local.requests[1].messages.at(-1).content).entries[0].pending, true);
  assert.ok(answer.text.includes('【专家经验待补】'));
  assert.ok(answer.text.includes(pendingNotice));
  assert.doesNotMatch(answer.text, /3个月|一定可以/);
  assert.equal(answer.numbers_checked, true);
});

test('知识检索 · 漏查和错误主题时保守回退', async t => {
  for (const [topic, text, reason] of [
    [null, '审批会受查询影响。', 'knowledge_missing'],
    ['missing', '审批会受查询影响。', 'knowledge_missing'],
    ['refi', '审批会受查询影响。', 'knowledge_missing'],
  ]) {
    const local = await fake(t, (_body, count) => topic && count === 1 ? toolResponse('knowledge_lookup', { topic }) : textResponse(text));
    const next = await ask('查询次数会不会影响审批？', local);
    const answer = next.messages.at(-1);
    assert.equal(answer.text, copy.knowledgeMissing);
    assert.equal(answer.validation, reason);
    assert.equal(answer.numbers_checked, false);
    assert.ok(next.options.some(option => option.action === 'handoff'));
  }
});

test('知识检索 · 声明遗漏时保留原回复、补在末尾并记录校验通过', async t => {
  const topic = 'credit_queries';
  const text = '近3个月9次。';
  const local = await fake(t, (_body, count) => count === 1 ? toolResponse('knowledge_lookup', { topic }) : textResponse(text));
  const next = await ask('查询次数会不会影响审批？', local);
  const answer = next.messages.at(-1);
  const [entry] = lookupKnowledge(topic).entries;
  assert.equal(answer.text, text + '\n\n' + entry.disclaimer);
  assert.equal(answer.validation, 'knowledge_disclosure');
  assert.equal(answer.numbers_checked, true);
  assert.ok(!next.options.some(option => option.action === 'handoff'));
});

test('知识检索 · 凭空数字仍优先触发数字校验与转人工', async t => {
  const local = await fake(t, (_body, count) => count === 1
    ? toolResponse('knowledge_lookup', { topic: 'credit_queries' })
    : textResponse('近3个月999次。'));
  const next = await ask('查询次数会不会影响审批？', local);
  const answer = next.messages.at(-1);
  assert.equal(answer.text, copy.fallback);
  assert.equal(answer.validation, 'number_validation');
  assert.equal(answer.numbers_checked, false);
  assert.ok(next.options.some(option => option.action === 'handoff'));
});

test('知识检索 · 银行、消金、网贷引导按钮实际命中知识卡', async t => {
  const c = await client(t, { env: {} });
  await c.quick();
  const view = await c.chat({ action: 'skip_details' });
  const option = view.options.find(item => item.text?.includes('银行、消金、网贷'));
  assert.ok(option);
  await c.chat({ action: 'guide', text: option.text });
  const answer = c.app.store.get(c.id).messages.at(-1);
  assert.deepEqual(answer.knowledge_topics, ['credit_lenders']);
  assert.ok(answer.tool_calls.includes('knowledge_lookup'));
  assert.ok(answer.numbers_checked);
});

test('知识分流 · 危机优先，范围外话术与专业转介不调用模型', async t => {
  const local = await fake(t, () => assert.fail('规则分流不调用模型'));
  assert.equal(new Set(triggers.crisis).size, triggers.crisis.length);
  for (const word of triggers.crisis) assert.equal(guard(word + '，你能不能帮我申请减免'), 'crisis', word);
  const crisis = await ask('不想醒过来，催收会不会联系家人？', local);
  assert.equal(crisis.messages.at(-1).text, copy.crisis);
  assert.ok(crisis.paused);
  for (const [question, expected] of [
    ['能不能写投诉材料？', copy.negotiation],
    ['可以停息挂账吗？', copy.negotiation + '\n' + copy.stopInterest],
    ['催收会不会联系家人？', copy.collection],
    ['会不会被起诉冻结账户？', copy.legal],
    ['逾期影响社保吗？', copy.legal],
    ['付费代办协商靠谱吗？', copy.paidAgent],
    ['案例作者欠款多少？', copy.thirdParty],
  ]) {
    const next = await ask(question, local);
    assert.equal(next.messages.at(-1).text, expected);
    assert.ok(!next.crisis);
  }
  assert.equal(local.requests.length, 0);
});
