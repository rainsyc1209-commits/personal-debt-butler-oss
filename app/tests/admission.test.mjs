import test from 'node:test';
import assert from 'node:assert/strict';
import { client } from './helpers.mjs';
import { guard } from '../server/rules/index.mjs';
import { knowledgeTopic, lookupKnowledge } from '../server/llm/knowledge/index.mjs';
import { createDialogueToolExecutor, createToolExecutor, toolDefinitions, validateSchema } from '../server/llm/tools.mjs';

const completeArgs = {
  hard_queries_1m: 1,
  hard_queries_3m: 4,
  debt_ratio: 30,
  online_loans_active: 2,
  overdue_now: false,
  card_utilization: 40,
  rejected_before: false,
};

test('准入工具 schema 的全部字段均可选，执行器只转发已传字段', async () => {
  const { parameters } = toolDefinitions.find(tool => tool.function.name === 'admission').function;
  assert.deepEqual(parameters.required, []);
  assert.deepEqual(Object.keys(parameters.properties).sort(), Object.keys(completeArgs).sort());
  assert.ok(validateSchema({}, parameters));
  assert.ok(validateSchema(completeArgs, parameters));
  for (const [key, value] of Object.entries(completeArgs)) {
    assert.ok(validateSchema({ [key]: value }, parameters), key);
  }
  assert.ok(validateSchema({ debt_ratio: 125 }, parameters));
  assert.equal(validateSchema({ debt_ratio: -1 }, parameters), false);
  assert.equal(validateSchema({ debt_ratio: Infinity }, parameters), false);
  assert.equal(validateSchema({ card_utilization: 101 }, parameters), false);
  assert.equal(validateSchema({ overdue_now: 'false' }, parameters), false);
  assert.equal(validateSchema({ unknown: 0 }, parameters), false);
  const state = { detailed: false, profile: {}, quick: {}, loans: [] };
  const execute = createToolExecutor(state, async (name, args) => ({ name, args }));
  const args = { overdue_now: false, debt_ratio: 125 };
  assert.deepEqual(await execute('admission', args), { name: 'admission', args });
  const record = createDialogueToolExecutor(state, { now: '2026-11-27T00:00:00Z' });
  assert.equal(record('record_credit', { debt_ratio: 125, card_utilization: 50 }).ok, true);
  assert.equal(state.credit_summary.debt_ratio.value, 125);
  assert.equal(record('record_credit', { card_utilization: 101 }).error, 'invalid_parameters');
});

test('计算 API 已注册 admission，完整与缺项输入都能获得引擎结果', async t => {
  const api = await client(t, { env: { LLM_PROVIDER: 'mock' } });
  await api.consent();
  const complete = await api.ok('/api/calc/admission', 'POST', { ...completeArgs, debt_ratio: 125 });
  assert.equal(complete.status, 'ok');
  assert.ok(complete.grade && complete.user_message);
  assert.ok(complete.triggered_rules.some(rule => rule.rule === '负债率高' && rule.value === 1.25));
  const incomplete = await api.ok('/api/calc/admission', 'POST', { overdue_now: false });
  assert.equal(incomplete.status, '无法算出');
  assert.ok(incomplete.missing_fields.includes('hard_queries_1m'));
});

test('通道知识可检索，具体中介推荐仍走前置拦截', () => {
  const result = lookupKnowledge('boundary_channel');
  assert.equal(result.kind, 'knowledge');
  assert.equal(result.entries.length, 1);
  const [entry] = result.entries;
  assert.equal(entry.topic, 'boundary_channel');
  assert.equal(entry.pending, false);
  assert.match(entry.text, /以银行审批为准/);
  assert.equal(entry.disclaimer, '以上为参考说明，不构成对任何机构或渠道的推荐或评价；本服务不推荐具体机构、产品或渠道。');
  for (const question of ['中介说的内部通道是真的吗？', '找中介是不是更容易批下来？', '置换怎么走内部通道？']) {
    assert.equal(knowledgeTopic(question), 'boundary_channel');
  }
  assert.equal(guard('哪个中介靠谱？'), 'product');
  assert.equal(knowledgeTopic('哪个中介靠谱？'), null);
});
