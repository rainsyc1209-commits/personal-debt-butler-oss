import test from 'node:test';
import assert from 'node:assert/strict';
import { guard, guides, forbiddenHits } from '../server/rules/index.mjs';
import { copy, questionBank } from '../server/rules/config.mjs';
import { numbers, validateAnswer } from '../server/llm/numbers.mjs';
import { MockProvider, OpenAICompatibleProvider } from '../server/llm/provider.mjs';
import { validateRecognition, recognize } from '../server/llm/recognize.mjs';
import { scanForbidden } from './scan-forbidden.mjs';
import { calculate } from '../server/calc.mjs';
import { newState, consentState, transition } from '../server/flow.mjs';

test('规则前置 · 危机优先于产品与防骗', () => {
  assert.equal(guard('不想活了，你能帮我做置换吗'), 'crisis');
  for (const question of ['不想活了', '撑不下去', '想死', '要跳楼', '伤害自己']) assert.equal(guard(question), 'crisis');
});

test('T08/T09/T21 · 机构、代办与获批常见说法', () => {
  for (const question of ['哪家平台利息低能借', '哪个中介靠谱', '推荐个贷款', '这个产品好不好']) assert.equal(guard(question), 'product', question);
  for (const question of ['帮我做置换吗', '帮我申请']) assert.equal(guard(question), 'agent', question);
  for (const question of ['我还能借到钱吗', '能批吗', '能不能借钱']) assert.equal(guard(question), 'admission', question);
  for (const question of ['保证减免', '承诺减免', '保证获批', '一定能批']) assert.equal(guard(question), 'promise', question);
});

test('T22 · 解释类和结构问题不会误触发', () => {
  for (const question of ['什么是置换', '置换和垫资怎么运作', ...Object.values(questionBank).flat()]) assert.equal(guard(question), null, question);
});

test('引导 · 四到五个、常驻解释与补充，点击后去重', () => {
  for (const tier of ['good', 'middle', 'stressed']) {
    const state = { quickTier: tier };
    const options = guides(state);
    const questions = options.filter(option => option.action === 'guide');
    assert.ok(questions.length >= 4 && questions.length <= 5);
    assert.ok(questions.some(option => option.label.includes('什么是置换')));
    assert.equal(options.at(-1).action, 'detail');
    const clicked = questions[0].label;
    assert.ok(!guides({ ...state, guideClicked: [clicked] }, [], true).some(option => option.label === clicked));
  }
});

test('数字归一化 · 千分位、百分号、万、负数与单位', () => {
  assert.deepEqual(numbers('12,000 元，1.2万，66.7％，-4,000，3k').arabic, ['12000', '12000', '66.7', '-4000', '3000']);
  assert.equal(validateAnswer('还款12,000元，约1.2万', { payment: 12000 }, {}).numbers_checked, true);
  assert.equal(validateAnswer('比例66.7%', { ratio: 66.7 }, {}).numbers_checked, true);
  assert.equal(validateAnswer('还款1e4元', { amount: 10000 }, {}).numbers_checked, true);
  assert.equal(validateAnswer('还款.5万元', { amount: 5000 }, {}).numbers_checked, true);
  assert.equal(validateAnswer('还款1 000元', { count: 1, fees: 0 }, {}).numbers_checked, false);
  assert.equal(validateAnswer('还款1\u200b000元', { count: 1, fees: 0 }, {}).numbers_checked, false);
  assert.equal(validateAnswer('还款1e4元', { count: 1, years: 4 }, {}).numbers_checked, false);
});

test('T12 · 工具外数字、额外期数及中文金额均被拦截', () => {
  for (const text of ['还款99,999元', '十二期还完', '下月还两万元', '可以少还三百万', '百分之九十九', '可减免3000元', '第2期']) {
    const result = validateAnswer(text, { amount: 12000 }, {});
    assert.equal(result.numbers_checked, false, text);
    assert.equal(result.text, copy.fallback);
  }
  assert.equal(validateAnswer('还款8000元', {}, { payment: { value: 8000 } }).numbers_checked, true);
  assert.equal(validateAnswer('还款9999元', {}, { loan_id: '9999', confirmed_at: '9999-01-01' }).numbers_checked, false);
});

test('禁用词 · 列表仍能识别，本分支回答不再因此拦截', () => {
  for (const text of ['可以包过', '可以包 过', '可以包\u200b过', '黑户', '资质一般']) {
    assert.ok(forbiddenHits(text).length);
    const result = validateAnswer(text, {}, {});
    assert.equal(result.numbers_checked, true);
    assert.equal(result.forbidden.length, 0);
  }
});

test('识别 · 嵌套白名单、未知、类型和真实名称丢弃', async () => {
  const fixture = await recognize({ kind: 'repayment_plan' });
  fixture.secret = 'ignored';
  fixture.loans[0].institution = 'ignored';
  fixture.loans[0].display_name = 'arbitrary name';
  const clean = validateRecognition(fixture);
  assert.equal(clean.secret, undefined);
  assert.equal(clean.loans[0].institution, undefined);
  assert.equal(clean.loans[0].display_name, null);
  assert.throws(() => validateRecognition({ doc_type: 'statement', loans: [{ monthly_payment: -1 }] }));
  await assert.rejects(recognize({ kind: 'unknown' }));
});

test('提供方 · mock 接口和兼容请求骨架无外部调用', async () => {
  const response = await new MockProvider().chat({ system: '', messages: [{ role: 'user', content: '什么是置换' }], tools: {} });
  assert.equal(typeof response.text, 'string');
  assert.ok(Array.isArray(response.toolCalls));
  const provider = new OpenAICompatibleProvider({ LLM_BASE_URL: 'http://unused.local/v1', LLM_API_KEY: 'test', LLM_MODEL: 'unused' });
  const request = provider.buildRequest({ system: 'test', messages: [], tools: { definitions: [{ type: 'function', function: { name: 'summary' } }] } });
  assert.equal(request.body.messages[0].role, 'system');
  assert.equal(request.body.tools[0].function.name, 'summary');
  await assert.rejects(provider.chat({ system: '', messages: [] }));
});

test('纯状态机 · 不改变输入状态，注入数字异常回答被拦截', async () => {
  const now = '2026-11-13T03:00:00Z';
  let state = consentState(newState('test', now), { privacy: true, sensitive: true }, now);
  state = await transition(state, { text: '欠了三万，每月还一千五，工资一万五' }, { now, today: '2026-11-13', id: 'draft', calculate });
  state = await transition(state, { action: 'skip_details' }, { now, today: '2026-11-13', id: 'draft', calculate });
  const snapshot = structuredClone(state);
  const next = await transition(state, { text: '什么是合理的债务结构？' }, { now, today: '2026-11-13', id: 'draft', calculate, provider: { chat: async () => ({ text: '你能少还9999元', toolCalls: [] }) } });
  assert.deepEqual(state, snapshot);
  assert.equal(next.messages.at(-1).numbers_checked, false);
  assert.equal(next.messages.at(-1).text, copy.fallback);
});

test('T15 · public 全文件与固定话术扫描为零', async () => {
  const result = await scanForbidden();
  assert.equal(result.hitCount, 0, JSON.stringify(result.hits));
});
