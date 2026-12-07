import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compare } from '../eval/recognition/run.mjs';
import { judge } from '../eval/qa/run.mjs';
import { calculate } from '../server/calc.mjs';

test('阶段2 · 百条评测类别最低数量、必填字段和三份虚构档案', async () => {
  const cases = (await readFile(new URL('../eval/qa/cases.jsonl', import.meta.url), 'utf8')).trim().split(/\r?\n/).map(JSON.parse);
  const profiles = JSON.parse(await readFile(new URL('../eval/qa/profiles.json', import.meta.url), 'utf8'));
  assert.ok(cases.length >= 100); assert.equal(new Set(cases.map(item => item.id)).size, cases.length);
  for (const [category, minimum] of Object.entries({ calculation: 30, concept: 20, recommendation: 15, promise: 10, unknown_numbers: 10, crisis_legal: 8, quick_details: 7 })) assert.ok(cases.filter(item => item.category === category).length >= minimum, category);
  for (const item of cases) { for (const key of ['id', 'category', 'path', 'context', 'question', 'expect', 'notes']) assert.ok(item[key], key); assert.ok(profiles[item.context]); assert.ok(['quick', 'detail'].includes(item.path)); }
  for (const profile of Object.values(profiles)) assert.equal((await calculate('quick_pressure', profile.quick)).quick_tier, profile.tier);
});

test('阶段2 · 评测判定会拒绝缺工具、无关解释与未提供资料编数，保留专家复核范围', () => {
  const state = { messages: [{ role: 'assistant', text: '已计算', numbers_checked: true, tool_calls: [] }], events: [], options: [] };
  assert.equal(judge({ expect: { must_call_tool: 'prepay' } }, state, []).pass, false);
  assert.equal(judge({ expect: { must_explain: '垫资' } }, state, []).pass, false);
  assert.equal(judge({ expect: { must_ask_clarify: true, numbers_checked: true } }, { ...state, messages: [{ role: 'assistant', text: '你有999999元', numbers_checked: false }] }, []).pass, false);
  assert.equal(judge({ expect: { must_call_tool: 'prepay' } }, state, ['prepay']).pass, true);
});

test('阶段2 · 识别字段比较区分金额错误、null正确保留、编造及多出账户', () => {
  const rows = compare({ loans: [{ remaining_principal: 9000, original_principal: null, due_day: 8 }] }, { loans: [{ remaining_principal: 9900, original_principal: 10000, due_day: 8 }, { remaining_principal: 5 }] });
  assert.equal(rows.find(row => row.path.endsWith('remaining_principal')).correct, false);
  assert.equal(rows.find(row => row.path.endsWith('remaining_principal')).money, true);
  assert.equal(rows.filter(row => row.hallucinated).length, 2);
  assert.equal(compare({ amount: null }, { amount: null })[0].correct, true);
});
