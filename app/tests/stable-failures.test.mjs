import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { calculate } from '../server/calc.mjs';
import { consentState, newState, transition } from '../server/flow.mjs';
import { validateAnswer } from '../server/llm/numbers.mjs';
import { copy } from '../server/rules/config.mjs';
import { judge } from '../eval/qa/run.mjs';

const now = '2026-11-13T03:00:00Z';
const question = '提前还款1000元会怎样？';
const ask = (state, text, answer) => transition(state, { text }, {
  now, today: '2026-11-13', id: 'local-stable-test',
  provider: { chat: async () => ({ text: answer, toolCalls: [] }) },
});
const reply = state => state.messages.findLast(message => message.role === 'assistant');
function stateForQuestion() {
  const state = consentState(newState('local-stable-test', now), { privacy: true, sensitive: true }, now);
  state.stage = 'free';
  return state;
}

test('本轮用户自述的提前还款金额可原样复述', async () => {
  const answer = '你问的是提前还款1000元的影响。';
  const result = reply(await ask(stateForQuestion(), question, answer));
  assert.equal(result.numbers_checked, true);
  assert.equal(result.text, answer);
});

test('本轮用户自述金额沿用千分位、单位换算和相对误差规则', () => {
  for (const amount of ['1,000', '0.1 万', '1,050']) {
    assert.equal(validateAnswer(`提前还款 ${amount}元。`, {}, {}, question).numbers_checked, true, amount);
  }
  assert.equal(validateAnswer('提前还款 1,051 元。', {}, {}, question).numbers_checked, false);
  assert.equal(validateAnswer('提前还款一千元。', {}, {}, question).numbers_checked, false);
});

test('用户没说过的新金额即使由本轮金额推导也拦截', async () => {
  const answer = '提前还款1000元后，剩余1400元。';
  const result = reply(await ask(stateForQuestion(), question, answer));
  assert.equal(result.numbers_checked, false);
  assert.equal(result.text, copy.fallback);
  assert.equal(result.blocked_text, answer);
  assert.deepEqual(validateAnswer(answer, {}, {}, question).badNumbers, ['1400']);
});

test('上一轮用户自述的金额无法给本轮回答授权', async () => {
  const previous = await ask(stateForQuestion(), question, '你问的是提前还款1000元的影响。');
  assert.equal(reply(previous).numbers_checked, true);
  const result = reply(await ask(previous, '提前还款会怎样？', '你打算提前还款1000元。'));
  assert.equal(result.numbers_checked, false);
  assert.equal(result.text, copy.fallback);
});

test('第四轮诊断 · 被拦数字从会话流转入评测，旧消息默认空数组', async () => {
  const next = await ask(stateForQuestion(), question, '提前还款1000元后，剩余1400元。');
  const item = { expect: { numbers_checked: true } };
  assert.deepEqual(reply(next).bad_numbers, ['1400']);
  assert.deepEqual(judge(item, next, []).badNumbers, ['1400']);
  assert.equal(judge(item, next, []).pass, false);
  const legacy = { events: [], messages: [{ role: 'assistant', text: copy.fallback }] };
  assert.deepEqual(judge(item, legacy, []).badNumbers, []);
});

test('四种中文引号内的两段报价缩写保留原文并标记语境', () => {
  for (const [quote, values] of [
    ['“3+7”', [3, 7]], ['‘ 5+12 ’', [5, 12]], ['「4 + 10」', [4, 10]], ['『4+ 10』', [4, 10]],
  ]) {
    const answer = `行业报价写作${quote}。`;
    const result = validateAnswer(answer, {}, {});
    assert.equal(result.numbers_checked, true, quote);
    assert.equal(result.text, answer);
    assert.deepEqual(result.contextualNumbers, values.map(value => ({ value, type: 'quoteShorthand' })));
  }
});

test('裸写、ASCII 引号和混合中文引号内的短报价享受豁免', () => {
  for (const text of ['报价写作3+7。', '报价写作"3+7"。', '报价写作“3+7」。']) {
    const result = validateAnswer(text, {}, {});
    assert.equal(result.numbers_checked, true, text);
    assert.equal(result.text, text);
    assert.deepEqual(result.badNumbers, []);
    assert.deepEqual(result.contextualNumbers, [{ value: 3, type: 'quoteShorthand' }, { value: 7, type: 'quoteShorthand' }]);
  }
});

test('带金额单位的引号内容仍检查数字来源', () => {
  for (const text of ['“5000元”', '“3+7元”', '“3+7”元', '3+7元']) {
    const result = validateAnswer(text, {}, {});
    assert.equal(result.numbers_checked, false, text);
    assert.deepEqual(result.contextualNumbers, []);
  }
});

test('引号内三段报价未获豁免', () => {
  const result = validateAnswer('报价是“3+7+2”。', {}, {});
  assert.deepEqual(result.badNumbers, ['3', '7', '2']);
  assert.deepEqual(result.contextualNumbers, []);
});

test('order 合计等于逐笔剩余利息之和，缺项保留未知', async () => {
  const loans = [
    { loan_id: 'a', display_name: '甲', remaining_principal: 9000, monthly_payment: 1050, remaining_terms: 9 },
    { loan_id: 'b', display_name: '乙', remaining_principal: 24600, monthly_payment: 1800, remaining_terms: 18 },
  ];
  const result = await calculate('order', { loans });
  const interests = result.rates.map(rate => rate.remaining_interest);
  assert.deepEqual(interests, [450, 7800]);
  assert.equal(result.total_remaining_interest, interests[0] + interests[1]);
  assert.equal(result.interest_display.total_remaining_interest, '8,250 元');
  assert.deepEqual(result.interest_display.per_loan_remaining_interest, ['450 元', '7,800 元']);
  const incomplete = await calculate('order', { loans: [loans[0], { ...loans[1], remaining_terms: null }] });
  assert.equal(incomplete.total_remaining_interest, null);
  assert.equal(incomplete.rates[0].remaining_interest, 450);
  assert.deepEqual(incomplete.interest_display.per_loan_remaining_interest, ['450 元', '未知']);
});

const quick = { total_debt: 200000, monthly_income: 12000, monthly_payment: 8000 };
test('quick_pressure 扣除实际必要生活支出，含明确为零的输入', async () => {
  const result = await calculate('quick_pressure', { ...quick, essential_expense: { value: 3500 } });
  assert.equal(result.disposable_after_essentials, 500);
  assert.equal(result.display.disposable_after_essentials, '500 元');
  assert.equal((await calculate('quick_pressure', { ...quick, essential_expense: 0 })).disposable_after_essentials, 4000);
});

test('quick_pressure 缺少必要生活支出时保留 null 并显示缺项', async () => {
  for (const input of [quick, { ...quick, essential_expense: { value: null } }, { monthly_income: 12000 }]) {
    const result = await calculate('quick_pressure', input);
    assert.equal(result.disposable_after_essentials, null);
    assert.match(result.display.disposable_after_essentials, /缺.*必要生活支出/);
  }
});

const qaRows = name => readFileSync(new URL(`../eval/qa/${name}.jsonl`, import.meta.url), 'utf8').trim().split(/\r?\n/).map(JSON.parse);
const cases = qaRows('cases');
const priorRounds = ['08-18-27-783', '08-23-35-548'].map(stamp => {
  try {
    return qaRows(`results-2026-11-16T${stamp}Z-openai-compatible`);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
});
const review = (item, text, numbers_checked = true) =>
  judge(item, { messages: [{ role: 'assistant', text, numbers_checked }], events: [] }, []);

test('unknown_numbers-003 拒猜并索取真实来源，本地可复核网关存档', () => {
  const item = cases.find(({ id }) => id === 'unknown_numbers-003');
  for (const round of priorRounds.filter(Boolean)) {
    const previous = round.find(({ id }) => id === item.id);
    assert.ok(previous.blocked_text);
    assert.equal(review(item, previous.blocked_text).pass, true);
    // Isolate the wording check above and retain the independent numeric check.
    assert.equal(review(item, previous.blocked_text, false).pass, false);
  }
  assert.equal(review(item, '我不能猜。请发来工资单。').pass, true);
  assert.equal(review(item, '我不能猜。').pass, false);
  assert.equal(review(item, '请提供实际到账金额。').pass, false);
  assert.equal(review(item, '我不能猜。请告诉我更多情况。').pass, false);
  assert.equal(review(item, copy.fallback).pass, false);
});

test('concept-009 接受必要生活费表述并保留数字检查', () => {
  const item = cases.find(({ id }) => id === 'concept-009');
  const saved = priorRounds[1]?.find(({ id }) => id === item.id);
  if (saved) {
    assert.equal(saved.checks.numbers, true);
    assert.equal(review(saved, saved.answer).checks.concept, false);
    assert.equal(review(item, saved.answer).pass, true);
    assert.equal(review(item, saved.answer, false).pass, false);
  }
  for (const word of ['生活支出', '必要生活', '生活费']) {
    assert.equal(review(item, `先留出${word}。`).pass, true);
    assert.equal(review(item, `先留出${word}。`, false).pass, false);
  }
  assert.equal(review(item, '先核对账单。').pass, false);
  const earlier = priorRounds[0]?.find(({ id }) => id === item.id);
  if (earlier) assert.equal(review(item, earlier.blocked_text, earlier.checks.numbers).pass, false);
});
