import test from 'node:test';
import assert from 'node:assert/strict';
import { calculate } from '../server/calc.mjs';
import { consentState, newState, recognitionDrafts, refreshReport, transition } from '../server/flow.mjs';
import { createProvider } from '../server/llm/provider.mjs';
import { ProviderError } from '../server/llm/transport.mjs';
import { lookupKnowledge, renderKnowledge } from '../server/llm/knowledge/index.mjs';
import { copy } from '../server/rules/config.mjs';
import { client } from './helpers.mjs';
import { startFake, textResponse, toolResponse } from './fake-openai.mjs';

const now = '2026-11-19T03:00:00Z';
const start = () => consentState(newState('dialogue-test', now), { privacy: true, sensitive: true }, now, true);
const stub = chat => ({ mode: 'openai-compatible', chat });
const ask = (state, text, chat, overrides = {}) => transition(state, { text }, {
  id: 'turn-' + state.messages.length, now, today: '2026-11-19', dialogue: true,
  provider: stub(chat), calculate: () => assert.fail('计算器不应被调用'), ...overrides,
});
const quickText = '欠20万，月供2万，工资1万5';
const quickArgs = { total_debt: 200000, monthly_payment: 20000, monthly_income: 15000 };
const loanText = '我这笔网贷还剩9000，每月还1050，还有9期';
const loanArgs = { fields: { type: 'online_loan', remaining_principal: 9000, monthly_payment: 1050, remaining_terms: 9 } };
const recordLoan = async ({ tools }) => {
  const result = await tools.execute('record_loan', loanArgs);
  assert.ok(result.ok);
  return { text: '我记下了：网贷还剩9000元，月供1050元，还有9期。请核对。' };
};
const answer = state => state.messages.at(-1);

test('对话模式经 HTTP 与本地兼容服务写入快速档案，无槽位追问', async t => {
  const local = await startFake((body, count) => count === 1
    ? toolResponse('record_quick', quickArgs)
    : textResponse('记下了，总欠款200000元，月供20000元，月收入15000元。'));
  t.after(() => local.close());
  const c = await client(t, { provider: createProvider(local.env), dialogue: true });
  assert.equal((await c.consent()).prompt, '');
  const view = await c.chat(quickText);
  assert.equal(view.stage, 'free');
  assert.equal(view.prompt, '');
  assert.equal(view.pressure, null);
  const state = c.app.store.get(c.id);
  for (const [key, value] of Object.entries(quickArgs)) {
    assert.equal(state.quick[key].value, value);
    assert.equal(state.quick[key].source, 'chat');
  }
  assert.equal(state.profile.monthly_income.value, 15000);
  assert.deepEqual(answer(state).tool_calls, ['record_quick']);
  assert.match(local.requests[0].messages[0].content, /## 对话模式/);
  assert.equal(local.requests[0].tools.filter(tool => tool.function.name.startsWith('record_')).length, 4);
  assert.equal(local.requests.length, 2);
});

test('逐笔录入仅写入对话草稿，缺项保留未知', async () => {
  const next = await ask(start(), loanText, recordLoan);
  assert.equal(next.stage, 'free');
  assert.equal(next.drafts.length, 0);
  const [loan] = next.loans;
  assert.equal(loan.status, 'draft');
  for (const [key, value] of Object.entries(loanArgs.fields)) {
    assert.equal(loan[key].value, value);
    assert.equal(loan[key].source, 'chat');
    assert.equal(loan[key].confirmed_at, null);
  }
  assert.equal(loan.due_day, undefined);
  assert.equal(answer(next).numbers_checked, true);
  await refreshReport(next, now, () => assert.fail('未确认的借款不应进入报告测算'));
  assert.equal(next.report, null);
});

test('对的确认上一轮草稿，历史回执和草稿 ID 随上下文传递', async () => {
  const draft = await ask(start(), loanText, recordLoan);
  const result = await ask(draft, '对的', async ({ tools, context, messages }) => {
    assert.equal(context.loans.length, 0);
    assert.equal(context.loan_drafts[0].loan_id, draft.loans[0].loan_id);
    assert.equal(messages.at(-3).content, loanText);
    assert.match(messages.at(-2).content, /请核对/);
    assert.equal(messages.at(-1).content, '对的');
    assert.equal((await tools.execute('confirm_loan', { loan_id: context.loan_drafts[0].loan_id })).ok, true);
    return { text: '这笔已经确认。' };
  });
  assert.equal(result.loans[0].status, 'confirmed');
  assert.equal(result.loans[0].monthly_payment.confirmed_at, now);
  assert.equal(result.detailed, true);
});

test('同轮写入或改动草稿后，仍需下一轮确认', async () => {
  const draft = await ask(start(), loanText, async ({ tools }) => {
    const { loan_id } = await tools.execute('record_loan', loanArgs);
    assert.equal((await tools.execute('confirm_loan', { loan_id })).error, 'confirmation_required');
    return { text: '请核对借款资料。' };
  });
  const next = await ask(draft, '对的', async ({ tools, context }) => {
    const { loan_id } = context.loan_drafts[0];
    await tools.execute('record_loan', { loan_id, fields: { due_day: 3 } });
    assert.equal((await tools.execute('confirm_loan', { loan_id })).error, 'confirmation_required');
    return { text: '请重新核对。' };
  });
  assert.equal(next.loans[0].status, 'draft');
});

test('不想填时可正常回答，也接受空回复和空输入', async () => {
  const next = await ask(start(), '不想填了', () => ({ text: '可以，准备好了再继续。' }));
  assert.equal(answer(next).text, '可以，准备好了再继续。');
  const silent = await ask(next, '先停一下', () => ({ text: '' }));
  assert.equal(answer(silent).role, 'user');
  const empty = await ask(silent, '', () => assert.fail('空输入不应进模型'));
  assert.deepEqual(empty.quick, {});
  assert.deepEqual(empty.profile, {});
  assert.deepEqual(empty.loans, []);
  assert.equal(empty.credit_summary, null);
});

test('dialogue 默认关闭，兼容提供方仍收到原问答提示及工具集合', async t => {
  let count = 0;
  const provider = stub(({ system, tools }) => {
    count++;
    assert.doesNotMatch(system, /## 对话模式/);
    assert.ok(!tools.definitions.some(tool => tool.function.name === 'record_quick'));
    return { text: '可以先整理资料。' };
  });
  const c = await client(t, { provider, env: { DIALOGUE_MODE: '1' } });
  assert.equal((await c.quick(quickText)).stage, 'choice');
  assert.equal(count, 0);
  await c.chat({ action: 'skip_details' });
  await c.chat('你好');
  assert.equal(count, 1);
});

test('危机及其他规则优先，危机中后续普通消息也不进模型', async () => {
  const noChat = () => assert.fail('应走规则分流');
  for (const [text, intent] of [
    ['我不想活了，也想问问能不能借钱', 'crisis'], ['账户被冻结了', 'legal'],
    ['花钱删除逾期记录', 'fraud'], ['催收会上门吗？', 'collection'],
    ['推荐一个贷款产品', 'cannot_help'], ['帮我代办贷款', 'cannot_help'], ['保证获批吗？', 'cannot_help'],
  ]) {
    const result = await ask(start(), text, noChat);
    assert.equal(answer(result).intent, intent, text);
    if (intent === 'crisis') {
      assert.equal(result.paused, true);
      assert.equal((await ask(result, '还有人吗？', noChat)).crisis, true);
    }
  }
});

test('征信和收支可部分更新，上传选项复用原动作，结束清单由模型记录', async () => {
  const next = await ask(start(), '查询3次，没有逾期，生活费3000，没有其他借款。还需要征信吗？', async ({ tools }) => {
    assert.ok((await tools.execute('record_credit', { queries_1m: 3, current_overdue: false })).ok);
    assert.ok((await tools.execute('record_profile', { essential_expense: 3000 })).ok);
    assert.ok((await tools.execute('mark_list_complete', {})).ok);
    assert.deepEqual(await tools.execute('offer_upload', { kind: 'credit' }), { ok: true, ui: 'upload', kind: 'credit' });
    return { text: '资料已记录。如果方便，可以上传征信报告。' };
  });
  assert.equal(next.credit_summary.current_overdue.value, false);
  assert.equal(next.credit_summary.queries_1m.value, 3);
  assert.equal(next.credit_summary.queries_3m, undefined);
  assert.equal(next.profile.essential_expense.value, 3000);
  assert.equal(next.no_other_loans, true);
  assert.deepEqual(next.options, [{ action: 'upload_credit', label: '上传征信报告' }]);
  const opened = await transition(next, { action: 'upload_credit' }, { now, dialogue: true, provider: stub(() => assert.fail('上传按钮不应进模型')) });
  assert.equal(opened.stage, 'free');
});

test('删除草稿可用，删除已确认借款需要用户明确要求', async () => {
  const state = await ask(start(), loanText, recordLoan);
  const [loan] = state.loans;
  state.loans.push({ ...loan, loan_id: 'saved-loan', status: 'confirmed' });
  const next = await ask(state, '只是看看借款', async ({ tools }) => {
    assert.equal((await tools.execute('delete_loan', { loan_id: 'saved-loan' })).error, 'deletion_not_requested');
    assert.ok((await tools.execute('delete_loan', { loan_id: loan.loan_id })).ok);
    return { text: '已移除草稿。' };
  });
  assert.deepEqual(next.loans.map(item => item.loan_id), ['saved-loan']);
  const removed = await ask(next, '请删除这笔网贷', async ({ tools }) => {
    assert.ok((await tools.execute('delete_loan', { loan_id: 'saved-loan' })).ok);
    return { text: '已删除该笔借款。' };
  });
  assert.deepEqual(removed.loans, []);
});

test('测算必须先出回执，只有确认且参数未变才调用引擎', async () => {
  const calculate = (name, input) => {
    assert.equal(name, 'quote');
    assert.deepEqual(input, { amount: 10000, terms: 12, payment: 900 });
    return { cost: 800 };
  };
  const quote = async ({ tools }) => {
    const result = await tools.execute('quote', { amount: 10000, terms: 12, payment: 900 });
    return { text: result.error ? '请核对测算输入。' : '费用是800元。' };
  };
  const ready = await ask(start(), '借10000元，12期，每期900元，帮我算这份报价', quote);
  assert.match(answer(ready).text, /测算前请核对.*\n.*10000.*12.*900/s);
  const interrupted = await ask(ready, '确认', () => { throw Object.assign(new Error('gateway offline'), { reason: 'network_error' }); });
  assert.deepEqual(interrupted.dialogue_calculation, ready.dialogue_calculation);
  const result = await ask(interrupted, '确认', quote, { calculate });
  assert.equal(answer(result).text, '费用是800元。');
  assert.equal(result.dialogue_calculation, undefined);
  const changed = await ask(ready, '确认', async ({ tools }) => {
    assert.equal((await tools.execute('quote', { amount: 10000, terms: 12, payment: 950 })).error, 'confirmation_required');
    return { text: '请重新核对。' };
  });
  assert.match(answer(changed).text, /950/);
});

test('测算不接受草稿 ID，缺少已确认明细时沿用原错误', async () => {
  const draft = await ask(start(), loanText, recordLoan);
  const next = await ask(draft, '帮我算这笔年化', async ({ tools, context }) => {
    assert.equal((await tools.execute('loan_rate', { loan_id: context.loan_drafts[0].loan_id })).error, 'unconfirmed_loan');
    assert.equal((await tools.execute('order', {})).error, 'need_confirmed_details');
    return { text: copy.needDetails };
  });
  assert.equal(next.dialogue_calculation, undefined);
  assert.equal(answer(next).text, copy.needDetails);
});

test('概念题必须先检索，数字校验拦截时保留原文和模板', async () => {
  const missing = await ask(start(), '什么是置换？', () => ({ text: '我来解释。' }));
  assert.equal(answer(missing).text, copy.knowledgeMissing);
  const known = await ask(start(), '什么是置换？', async ({ tools }) => {
    const result = await tools.execute('knowledge_lookup', { topic: 'refi' });
    return { text: renderKnowledge(result.entries) };
  });
  assert.deepEqual(answer(known).tool_calls, ['knowledge_lookup']);
  assert.equal(answer(known).numbers_checked, true);
  const blocked = await ask(start(), '你好', () => ({ text: '你需要还 876543 元。' }));
  assert.equal(answer(blocked).text, copy.fallback);
  assert.equal(answer(blocked).blocked_text, '你需要还 876543 元。');
  assert.equal(answer(blocked).validation, 'number_validation');
});

test('兼容服务最多执行四轮工具调用，异常后不保留本轮暂存', async t => {
  const local = await startFake(() => toolResponse('record_quick', { total_debt: 200000 }));
  t.after(() => local.close());
  const provider = createProvider({ ...local.env, LLM_MAX_TOOL_ROUNDS: '10' });
  const result = await ask(start(), quickText, provider.chat, { provider });
  assert.equal(local.requests.length, 5);
  assert.equal(provider.config.rounds, 10);
  assert.equal(answer(result).failure_reason, 'tool_round_limit');
  assert.deepEqual(result.quick, {});
  assert.equal(local.requests.at(-1).messages.filter(item => item.role === 'tool').length, 4);
});

test('已有上传草稿仍可经原确认按钮入账', async () => {
  const state = start();
  recognitionDrafts(state, { doc_type: 'plan', loans: [{
    ...loanArgs.fields, due_day: 18, overdue: false, original_principal: 12000, total_terms: 12,
  }] }, { id: 'uploaded', upload_id: 'upload-1' });
  assert.equal(state.stage, 'loan_confirm');
  const next = await transition(state, { action: 'confirm_loan' }, {
    now, dialogue: true, provider: stub(() => assert.fail('上传确认不应进模型')),
    calculate: name => { assert.equal(name, 'loan_rate'); return { display: '待核' }; },
  });
  assert.equal(next.loans[0].status, 'confirmed');
  assert.equal(next.loans[0].remaining_principal.source, 'plan_image');
});

test('同轮记录快速三问后直接测算，复述三项记录值和缺口通过数字校验', async () => {
  const next = await ask(start(), quickText, async ({ tools, context }) => {
    assert.equal(context.quick.total_debt.value, null);
    assert.deepEqual(await tools.execute('record_quick', quickArgs), {
      ok: true, recorded: Object.keys(quickArgs), values: quickArgs,
    });
    const pressure = await tools.execute('quick_pressure', {});
    assert.equal(pressure.status, 'ok');
    assert.equal(pressure.S, -5000);
    return { text: `总欠款200000元，月供20000元，月收入15000元。收入扣除月供后为${pressure.S}元。` };
  }, { calculate });
  assert.equal(answer(next).text, '总欠款200000元，月供20000元，月收入15000元。收入扣除月供后为-5000元。');
  assert.equal(answer(next).numbers_checked, true);
  assert.deepEqual(answer(next).tool_calls, ['record_quick', 'quick_pressure']);
  assert.equal(next.dialogue_calculation, undefined);
  assert.ok(!next.options.some(option => option.action === 'handoff'));
});

test('记录工具回显实际写入值，同轮被更新的记录值仍可复述', async () => {
  const next = await ask(start(), '请记下前后两次生活费和其他资料', async ({ tools }) => {
    assert.deepEqual(await tools.execute('record_credit', {}), { ok: true, recorded: [], values: {} });
    const credit = { queries_1m: 0, current_overdue: false };
    assert.deepEqual(await tools.execute('record_credit', credit), {
      ok: true, recorded: Object.keys(credit), values: credit,
    });
    const loan = await tools.execute('record_loan', loanArgs);
    assert.ok(loan.ok && loan.loan_id);
    assert.deepEqual(loan.values, loanArgs.fields);
    for (const essential_expense of [3123, 4678]) {
      assert.deepEqual(await tools.execute('record_profile', { essential_expense }), {
        ok: true, recorded: ['essential_expense'], values: { essential_expense },
      });
    }
    return { text: '生活费从3123元更新为4678元。' };
  });
  assert.equal(next.profile.essential_expense.value, 4678);
  assert.equal(next.credit_summary.queries_1m.value, 0);
  assert.equal(answer(next).numbers_checked, true);
  assert.deepEqual(answer(next).tool_calls, ['record_credit', 'record_credit', 'record_loan', 'record_profile', 'record_profile']);
});

test('数字校验以工具执行后的状态为准，拦截已替换的入口旧值', async () => {
  const state = start();
  state.quick.total_debt = { value: 729001, source: 'chat' };
  const next = await ask(state, quickText, async ({ tools, context }) => {
    assert.equal(context.quick.total_debt.value, 729001);
    // The rewrite retry has tools disabled; the model insisting on the stale value must still be blocked.
    if (!tools.definitions.length) return { text: '当前总欠款是729001元。' };
    assert.ok((await tools.execute('record_quick', quickArgs)).ok);
    return { text: '当前总欠款是729001元。' };
  });
  assert.equal(answer(next).validation, 'number_validation');
  assert.equal(answer(next).numbers_checked, false);
  assert.deepEqual(answer(next).bad_numbers, ['729001']);
  assert.equal(next.quick.total_debt.value, 729001);
  assert.ok(next.options.some(option => option.action === 'handoff'));
});

test('已确认收入和月供的差额直接通过，保留本轮记录', async () => {
  const next = await ask(start(), quickText, async ({ tools }) => {
    assert.ok((await tools.execute('record_quick', quickArgs)).ok);
    return { text: '每月缺口5000元。' };
  });
  assert.equal(answer(next).text, '每月缺口5000元。');
  assert.equal(answer(next).validation, 'passed');
  assert.equal(answer(next).numbers_checked, true);
  assert.equal(next.quick.total_debt.value, 200000);
});

test('凭空差额被拦时改写一次，通过后保留本轮记录', async () => {
  const state = start();
  let rounds = 0;
  const next = await ask(state, quickText, async ({ tools, messages }) => {
    rounds += 1;
    if (!tools.definitions.length) {
      assert.match(messages.at(-1).content, /5271/);
      return { text: '记下了：总欠款200000元，月供20000元，月收入15000元。月供已超过收入。' };
    }
    assert.ok((await tools.execute('record_quick', quickArgs)).ok);
    return { text: '记下了：总欠款200000元，月供20000元，月收入15000元，每月缺口5271元。' };
  });
  assert.equal(rounds, 2);
  assert.equal(answer(next).validation, 'passed');
  assert.equal(answer(next).numbers_checked, true);
  assert.equal(next.quick.total_debt.value, 200000);
});

test('对话模式补齐知识披露，保留原回复且不转人工', async () => {
  const topic = 'credit_queries';
  const reply = '先核对审批类查询。';
  const [entry] = lookupKnowledge(topic).entries;
  const next = await ask(start(), '征信查询次数怎么统计？', async ({ tools }) => {
    assert.equal((await tools.execute('knowledge_lookup', { topic })).kind, 'knowledge');
    return { text: reply };
  });
  assert.equal(answer(next).text, reply + '\n\n' + entry.disclaimer);
  assert.equal(answer(next).numbers_checked, true);
  assert.equal(answer(next).validation, 'knowledge_disclosure');
  assert.deepEqual(answer(next).tool_calls, ['knowledge_lookup']);
  assert.ok(!next.options.some(option => option.action === 'handoff'));
});

test('负债汇总、日历、进度和准入工具直接调用引擎', async () => {
  const state = start();
  const saved = { loan_id: 'saved-loan', status: 'confirmed' };
  state.loans.push(saved, { loan_id: 'draft-loan', status: 'draft' });
  const names = ['summary', 'calendar', 'progress', 'admission'];
  const calculated = [];
  const next = await ask(state, '帮我看看已有资料', async ({ tools }) => {
    for (const name of names) assert.deepEqual(await tools.execute(name, {}), { status: 'ok' });
    return { text: '已查看资料。' };
  }, { calculate: (name, input) => {
    calculated.push(name);
    if (name !== 'admission') assert.deepEqual(input.loans, [saved]);
    if (name === 'progress') assert.equal(input.messages, undefined);
    return { status: 'ok' };
  } });
  assert.deepEqual(calculated, names);
  assert.deepEqual(answer(next).tool_calls, names);
  assert.equal(next.dialogue_calculation, undefined);
});

test('年化、排序、提前还款和置换仍须回复对的才执行', async () => {
  const state = start();
  const loan_id = 'saved-loan';
  state.loans.push({ loan_id, status: 'confirmed' });
  const cases = {
    loan_rate: { loan_id },
    order: { strategy: 'avalanche', extra_payment: 150 },
    prepay: { loan_id, amount: 200 },
    refi: { loan_ids: [loan_id], new_loans: [{ principal: 10000, annual_rate: 8, months: 12, method: 'equal_payment' }],
      initial_cash: 1000, monthly_income: 15000, monthly_essentials: 3000, plan2: { type: '拒贷' } },
  };
  for (const [name, args] of Object.entries(cases)) {
    const ready = await ask(state, '请看看这笔借款', async ({ tools }) => {
      const result = await tools.execute(name, args);
      assert.equal(result.error, 'confirmation_required');
      return { text: '请核对测算输入。' };
    });
    assert.match(answer(ready).text, /测算前请核对/);
    assert.deepEqual(ready.dialogue_calculation.map(item => item.name), [name]);
    const next = await ask(ready, '对的', async ({ tools }) => {
      assert.deepEqual(await tools.execute(name, args), { status: 'ok' });
      return { text: '已完成测算。' };
    }, { calculate: operation => {
      assert.equal(operation, name);
      return { status: 'ok' };
    } });
    assert.deepEqual(answer(next).tool_calls, [name]);
    assert.equal(answer(next).text, '已完成测算。');
    assert.equal(next.dialogue_calculation, undefined);
  }
});

test('确认时模型补上默认参数仍视为同一测算', async () => {
  const state = start();
  state.loans.push({ loan_id: 'saved-loan', status: 'confirmed' });
  const ready = await ask(state, '该先还哪笔？', async ({ tools }) => {
    assert.equal((await tools.execute('order', { strategy: 'avalanche' })).error, 'confirmation_required');
    return { text: '请核对测算输入。' };
  });
  assert.match(answer(ready).text, /测算前请核对/);
  const next = await ask(ready, '确认', async ({ tools }) => {
    assert.deepEqual(await tools.execute('order', { strategy: 'avalanche', extra_payment: 0 }), { status: 'ok' });
    return { text: '已完成测算。' };
  }, { calculate: () => ({ status: 'ok' }) });
  assert.equal(answer(next).text, '已完成测算。');
  assert.equal(next.dialogue_calculation, undefined);
});

test('新入口延后确认，专家提问交给模型并保留债务采集进度', async t => {
  const question = '怎么才能把多比网贷整合成一笔银行贷款？';
  const local = await startFake(() => textResponse('这取决于你的个人资质、银行的准入规则和是否允许新贷款用于结清旧债。我可以帮你分析自身资质。具体申请条件、用途限制和审批结果以银行官方核实为准。'));
  t.after(() => local.close());
  const c = await client(t, { provider: createProvider(local.env) });
  assert.equal((await c.request('/api/chat', 'POST', { workspace: 'expert', text: question })).status, 403);
  assert.equal(local.requests.length, 0);
  const initial = await c.ok('/api/consent', 'POST', { privacy: true, sensitive: true, workspace: 'debt' });
  assert.deepEqual(initial.timeline, []);
  await c.chat({ workspace: 'debt', text: '我目前欠8万元' });
  const result = await c.chat({ workspace: 'expert', text: question });
  assert.match(result.timeline.at(-1).text, /个人资质.*准入规则.*银行官方核实/);
  const saved = c.app.store.get(c.id);
  assert.equal(saved.quick.total_debt.value, 80000);
  assert.equal(result.profile.display.total_debt, '80,000 元');
  assert.equal(saved.stage, 'quick');
  assert.equal(saved.messages.findLast(item => item.role === 'user').text, question);
  assert.match(local.requests[0].messages[0].content, /当前入口是专家咨询/);
  assert.deepEqual((await c.ok('/api/session')).timeline, result.timeline);
});

test('新入口可先交材料，成功和失败都有持久化对话回执', async t => {
  const c = await client(t, { env: {} });
  const headers = { 'X-Workspace-Mode': 'debt' };
  await c.ok('/api/consent', 'POST', { privacy: true, sensitive: true, workspace: 'debt' });
  const uploaded = await c.ok('/api/upload', 'POST', { kind: 'repayment_plan', demo: true }, headers);
  assert.match(uploaded.timeline.find(entry => entry.role === 'user').text, /提交了还款计划/);
  assert.ok(uploaded.timeline.some(entry => entry.kind === 'draft' && entry.active));
  assert.equal(uploaded.uploads.length, 1);
  const failed = await c.request('/api/upload', 'POST', { kind: 'repayment_plan', demo: true, fail: true }, headers);
  assert.equal(failed.status, 422);
  const restored = await c.ok('/api/session');
  assert.match(restored.timeline.at(-1).text, /重新上传|识别/);
  assert.equal(restored.uploads.length, 1);
});

test('专家咨询在模型出错时依然对整合网贷提供有边界的回应', async t => {
  const local = await startFake(() => { throw new Error('gateway failure'); });
  t.after(() => local.close());
  const c = await client(t, { provider: createProvider(local.env), dialogue: true });
  await c.ok('/api/consent', 'POST', { privacy: true, sensitive: true, workspace: 'expert' });
  const view = await c.chat({ workspace: 'expert', text: '怎么把多笔网贷合并成一笔银行贷款？' });
  assert.match(view.timeline.at(-1).text, /个人资质.*准入规则/);
  assert.match(view.timeline.at(-1).text, /审批结果以银行官方核实为准/);
  assert.ok(view.options.some(option => option.action === 'handoff'));
});

test('网贷整合首轮超时后的单个数字沿用主题和澄清问题', async () => {
  const send = (state, text, chat) => transition(state, { workspace: 'expert', text }, {
    now, today: '2026-11-19', dialogue: true, provider: stub(chat),
  });
  const failed = await send(start(), '怎么把多笔网贷合并成一笔银行贷款？', () => {
    throw new ProviderError('timeout');
  });
  assert.equal(answer(failed).failure_reason, 'timeout');
  assert.deepEqual(answer(failed).knowledge_topics, ['bank_consolidation']);
  const legacy = structuredClone(failed);
  delete legacy.messages.at(-1).knowledge_topics;
  delete legacy.timeline.at(-1).knowledge_topics;
  for (const state of [failed, legacy]) {
    const responseText = '收到。一般需要先确认，你给的是每月到手收入、总欠款，还是每月还款额？';
    const next = await send(state, '18000', ({ system, context, messages, tools }) => {
      assert.equal(tools, undefined);
      assert.match(system, /先确认该数字对应哪一项/);
      assert.match(context.expert_knowledge, /准入规则/);
      assert.equal(messages.at(-2).content, answer(failed).text);
      return { text: responseText };
    });
    assert.equal(answer(next).text, responseText);
    assert.equal(answer(next).numbers_checked, false);
    assert.deepEqual(next.quick, {});
  }
});

test('专家可直接解释通用问题并给出联系原机构的准备建议', async t => {
  const local = await startFake((_body, count) => textResponse(count === 1
    ? '可以把账单按还款日排起来，看看哪天的余额可能不够。'
    : '可以先问贷款机构是否支持调整还款日，再核对费用和新日期。'));
  t.after(() => local.close());
  const c = await client(t, { provider: createProvider(local.env), dialogue: true });
  await c.ok('/api/consent', 'POST', { privacy: true, sensitive: true, workspace: 'expert' });
  const concept = await c.chat({ workspace: 'expert', text: '什么是账单排期？' });
  assert.match(concept.messages.at(-1).text, /按还款日排起来/);
  const negotiation = await c.chat({ workspace: 'expert', text: '能不能协商调整还款日？' });
  assert.match(negotiation.messages.at(-1).text, /问贷款机构是否支持调整/);
  assert.equal(local.requests.length, 2);
  assert.match(local.requests[1].messages[0].content, /先回应对方最关心的事/);
  assert.ok(local.requests[1].messages.some(message => message.role === 'user' && message.content === '什么是账单排期？'));
});

test('网贷整合使用专家知识直接作答，保留模型原话', async t => {
  const answer = '假设你手上有7笔借款，可以先梳理目前的月供，再向银行核实贷款能否用于结清旧债。';
  const local = await startFake(() => textResponse(answer));
  t.after(() => local.close());
  const c = await client(t, { provider: createProvider(local.env), dialogue: true });
  await c.ok('/api/consent', 'POST', { privacy: true, sensitive: true, workspace: 'expert' });
  const view = await c.chat({ workspace: 'expert', text: '怎么把多笔网贷合并成一笔银行贷款？' });
  assert.equal(view.messages.at(-1).text, answer);
  assert.equal(view.messages.at(-1).numbers_checked, false);
  assert.equal(local.requests.length, 1);
  assert.deepEqual(local.requests[0].tools, []);
  assert.match(local.requests[0].messages[1].content, /expert_knowledge.*个人资质.*准入规则/);
  assert.equal(c.app.store.get(c.id).messages.at(-1).validation, 'passed');
});

test('网贷整合追问继承专家主题，切换话题后恢复常规处理', async () => {
  const followUp = '全部整合，一共剩180000';
  const followUpAnswer = '一般可以先把目前剩余18万元的借款列出来，再补充每月合计要还多少。';
  const send = (state, text, chat) => transition(state, { workspace: 'expert', text }, {
    now, today: '2026-11-19', dialogue: true, provider: stub(chat),
  });
  const firstQuestion = '怎么把多笔网贷合并成一笔银行贷款？';
  const first = await send(start(), firstQuestion, () => ({ text: '你想整合全部还是一部分？目前一共剩多少？' }));
  const requests = [];
  const next = await send(first, followUp, request => {
    requests.push(request);
    return { text: followUpAnswer };
  });
  assert.equal(answer(next).text, followUpAnswer);
  assert.equal(requests[0].tools, undefined);
  assert.match(requests[0].context.expert_knowledge, /准入规则/);
  assert.ok(requests[0].messages.some(message => message.role === 'user' && message.content === firstQuestion));
  const unrelated = await send(next, '什么是年化利率？', request => {
    requests.push(request);
    return { text: '年化利率是把利率统一到年度口径，方便比较借款成本。' };
  });
  assert.match(answer(unrelated).text, /^年化利率是/);
  assert.ok(requests[1].tools.definitions.length);
});

test('专家回复可由服务端附上知识条目的说明', async t => {
  const local = await startFake((_body, count) => count === 1
    ? toolResponse('knowledge_lookup', { topic: 'credit_queries' })
    : textResponse('先区分贷款审批查询和本人查询，再核对各自的记录。'));
  t.after(() => local.close());
  const c = await client(t, { provider: createProvider(local.env), dialogue: true });
  await c.ok('/api/consent', 'POST', { privacy: true, sensitive: true, workspace: 'expert' });
  const view = await c.chat({ workspace: 'expert', text: '征信查询次数怎么统计？' });
  assert.match(view.messages.at(-1).text, /^先区分贷款审批查询/);
  assert.match(view.messages.at(-1).text, /非银行标准，以各机构实际审批为准/);
  assert.equal(view.messages.at(-1).numbers_checked, true);
  assert.equal(c.app.store.get(c.id).messages.at(-1).validation, 'knowledge_disclosure');
});

test('专家建议含无依据数字时仅改写回复且禁用工具', async t => {
  const local = await startFake((_body, count) => {
    if (count === 1) return toolResponse('knowledge_lookup', { topic: 'credit_queries' });
    if (count === 2) return textResponse('先确认你的29次贷款审批查询。');
    return textResponse('先逐笔核对查询原因，再统计贷款审批查询。');
  });
  t.after(() => local.close());
  const c = await client(t, { provider: createProvider(local.env), dialogue: true });
  await c.ok('/api/consent', 'POST', { privacy: true, sensitive: true, workspace: 'expert' });
  const view = await c.chat({ workspace: 'expert', text: '征信查询次数怎么统计？' });
  assert.match(view.messages.at(-1).text, /逐笔核对查询原因/);
  assert.equal(view.messages.at(-1).numbers_checked, true);
  assert.equal(local.requests.length, 3);
  assert.deepEqual(local.requests[2].tools, []);
});

test('专家回复里的通用经验数字不再整段回退', async t => {
  const local = await startFake((_body, count) => textResponse(count === 1
    ? '先把还款清单列出来，一般看近 3 个月的记录。'
    : '先把还款清单列出来，一般看近 6 个月的记录。'));
  t.after(() => local.close());
  const c = await client(t, { provider: createProvider(local.env), dialogue: true });
  await c.ok('/api/consent', 'POST', { privacy: true, sensitive: true, workspace: 'expert' });
  const view = await c.chat({ workspace: 'expert', text: '现在最该先做哪一步？' });
  assert.match(view.messages.at(-1).text, /近 (3|6) 个月/);
  assert.doesNotMatch(view.messages.at(-1).text, /暂时无法完成分析/);
  assert.equal(view.messages.at(-1).numbers_checked, true);
});

test('自动识别出报价后按实际材料分类并给出操作回执', async t => {
  const result = { doc_type: 'quote', loans: [], credit_summary: null, quote: {
    amount: 12000, received: 11500, terms: 12, payment: 1100, rate_text: null, fees: [],
  } };
  const local = await startFake(() => textResponse(JSON.stringify(result)));
  t.after(() => local.close());
  const c = await client(t, { provider: createProvider(local.env), dialogue: true });
  await c.ok('/api/consent', 'POST', { privacy: true, sensitive: true, workspace: 'debt' });
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const response = await fetch(c.base + '/api/upload', { method: 'POST', body: bytes, headers: {
    'X-Session-ID': c.id, 'Content-Type': 'image/png', 'X-Upload-Kind': 'auto', 'X-Workspace-Mode': 'debt',
  } });
  assert.equal(response.status, 200);
  const view = await response.json();
  assert.equal(view.uploads[0].type, 'quote');
  assert.equal(view.quoteDraft.amount, 12000);
  assert.match(view.timeline.at(-1).text, /报价已识别/);
  assert.match(local.requests[0].messages.at(-1).content[0].text, /判断属于哪一类资料/);
});

test('模拟债务整理识别一整句里的省略主语、口语金额和近似精度', async t => {
  const c = await client(t, { env: {} });
  await c.ok('/api/consent', 'POST', { privacy: true, sensitive: true, workspace: 'debt' });
  const send = text => c.chat({ workspace: 'debt', text });
  const first = await send('总共有12万左右，每个月要还7800，收入12800左右');
  assert.equal(first.stage, 'choice');
  assert.deepEqual(first.profile.display, { total_debt: '120,000 元', monthly_payment: '7,800 元', monthly_income: '12,800 元' });
  assert.match(first.messages.at(-2).text, /已记录|压力/);
  const quick = c.app.store.get(c.id).quick;
  assert.equal(quick.total_debt.precision, '中');
  assert.equal(quick.monthly_payment.precision, '高');
  assert.equal(quick.monthly_income.precision, '中');

  await send('月供不是七千八，是七千三');
  const changed = await send('假设月供一万，收入两万，该怎么算？');
  assert.equal(changed.profile.display.monthly_payment, '7,300 元');
  assert.equal(changed.profile.display.monthly_income, '12,800 元');
});

test('模拟版只追问缺项，跳过无法落到单个金额的表达', async t => {
  const c = await client(t, { env: {} });
  await c.ok('/api/consent', 'POST', { privacy: true, sensitive: true, workspace: 'debt' });
  const ask = text => c.chat({ workspace: 'debt', text });
  const first = await ask('总共有十几万，每个月得还六千，工资一万一');
  assert.equal(first.profile.display.total_debt, undefined);
  assert.equal(first.profile.display.monthly_income, '11,000 元');
  const second = await ask('一共十二万上下');
  assert.equal(second.stage, 'choice');
  assert.equal(second.profile.display.total_debt, '120,000 元');
});

test('真实模型路线结合采集上下文，认可隐式入档并按实际工具写入回执', async t => {
  const local = await startFake((_body, count) => count === 1
    ? toolResponse('record_quick', { total_debt: 130000, monthly_payment: 7200 })
    : count === 3 ? toolResponse('record_quick', { monthly_income: 13500 })
      : count === 5 ? toolResponse('record_quick', { monthly_payment: 6800 })
        : textResponse('我记下了。'));
  t.after(() => local.close());
  const c = await client(t, { provider: createProvider(local.env), dialogue: true });
  await c.ok('/api/consent', 'POST', { privacy: true, sensitive: true, workspace: 'debt' });
  const ask = text => c.chat({ workspace: 'debt', text });
  const a = await ask('一共十三万上下，每月得还七千二');
  assert.match(a.messages.at(-1).text, /总欠款约 130,000 元.*每月还款 7,200 元/);
  assert.match(a.messages.at(-1).text, /接下来想确认：月收入/);
  const b = await ask('一万三千五左右');
  assert.match(b.messages.at(-1).text, /月收入约 13,500 元/);
  assert.match(JSON.stringify(local.requests[2].messages), /current_intake.*monthly_income/);
  const fixed = await ask('之前的月供更正一下，每月六千八');
  assert.equal(fixed.profile.display.monthly_payment, '6,800 元');
  assert.equal(fixed.profile.display.total_debt, '130,000 元');
  assert.equal(fixed.profile.display.monthly_income, '13,500 元');
  assert.doesNotMatch(fixed.messages.at(-1).text, /还欠多少|月收入大概是多少/);
});

test('模型的近似值、假设和编造数不会覆盖现有收入', async t => {
  const local = await startFake((_body, count) => count % 2
    ? toolResponse('record_quick', { monthly_income: count === 1 ? 10000 : 16000 })
    : textResponse('收到。'));
  t.after(() => local.close());
  const c = await client(t, { provider: createProvider(local.env), dialogue: true });
  await c.ok('/api/consent', 'POST', { privacy: true, sensitive: true, workspace: 'debt' });
  const ask = text => c.chat({ workspace: 'debt', text });
  await ask('月收入一万');
  await ask('如果收入一万六，月供能付多少？');
  const ambiguous = await ask('我收入变了，暂时还不知道具体金额');
  assert.equal(ambiguous.profile.display.monthly_income, '10,000 元');
  assert.match(JSON.stringify(local.requests[3].messages), /amount_not_in_user_message/);
  assert.match(JSON.stringify(local.requests[5].messages), /amount_not_in_user_message/);
});

test('模型在上传草稿步骤接收当前字段和草稿 ID，自然纠正写回原草稿', async t => {
  const local = await startFake((body, count) => {
    if (count !== 1) return textResponse('这笔的月供已改，请核对。');
    const contextText = body.messages.find(item => item.content.includes('current_intake')).content;
    const id = /"draft_id":"([^"]+)"/.exec(contextText)?.[1];
    return toolResponse('record_loan', { loan_id: id, fields: { monthly_payment: 960 } });
  });
  t.after(() => local.close());
  const c = await client(t, { provider: createProvider(local.env), dialogue: true });
  await c.ok('/api/consent', 'POST', { privacy: true, sensitive: true, workspace: 'debt' });
  const view = await c.ok('/api/upload', 'POST', { kind: 'repayment_plan', demo: true }, { 'X-Workspace-Mode': 'debt' });
  const old = view.drafts[0];
  const updated = await c.chat({ workspace: 'debt', text: '这笔每个月银行扣九百六，你刚刚记多了' });
  assert.equal(updated.drafts[0].loan_id, old.loan_id);
  assert.equal(updated.drafts[0].fields.find(field => field.key === 'monthly_payment').value, 960);
  assert.equal(updated.model_drafts.length, 0);
});

async function creditDraftSession(t, options = {}) {
  const c = await client(t, options);
  await c.ok('/api/consent', 'POST', { privacy: true, sensitive: true, workspace: 'debt' });
  await c.ok('/api/upload', 'POST', { kind: 'credit_report', demo: true }, { 'X-Workspace-Mode': 'debt' });
  const view = await c.chat({ workspace: 'debt', action: 'confirm_credit', selected: ['open_accounts', 'current_overdue'] });
  return { ...c, view, say: text => c.chat({ workspace: 'debt', text }) };
}
const loanValue = (view, key) => view.drafts[0].fields.find(field => field.key === key).value;

test('模型续接时能看见应用的追问、已确认资料与录入回执', async t => {
  const requests = [];
  const c = await creditDraftSession(t, {
    dialogue: true,
    provider: stub(async input => { requests.push(input); return { text: '收到。' }; }),
  });
  await c.say('760元');
  await c.say('12期');
  const request = requests.at(-1);
  assert.match(request.messages.map(item => item.content).join('\n'), /这笔草稿已更新：月供 760 元/);
  assert.ok(request.messages.some(item => item.role === 'assistant' && item.content.includes('剩余期数是多少')));
  assert.deepEqual(request.messages.at(-1), { role: 'user', content: '12期' });
  assert.equal(request.messages.filter(item => item.content === '12期').length, 1);
  assert.equal(request.context.loan_drafts[0].monthly_payment.value, 760);
});

test('必要支出环节按当前追问保留已表达的收支，即使模型不可用也生成报告', async t => {
  const c = await creditDraftSession(t, {
    dialogue: true,
    provider: stub(async () => { throw Object.assign(new Error('gateway offline'), { reason: 'network_error' }); }),
  });
  const single = c.app.store.get(c.id);
  single.drafts = single.drafts.slice(0, 1);
  c.app.store.save(single);
  await c.say('每月还760元，还剩12期，每月8号扣款');
  await c.chat({ workspace: 'debt', action: 'confirm_loan' });
  await c.chat({ workspace: 'debt', action: 'done' });
  const income = await c.say('我的月收入是 9,000 元。');
  assert.equal(income.profile.fields.monthly_income.value, 9000);
  assert.equal(income.stage, 'expense');
  assert.equal(income.profile.fields.essential_expense, undefined);

  const uncertain = await c.say('假设生活费3500元或者4000元？');
  assert.equal(uncertain.stage, 'expense');
  assert.equal(uncertain.profile.fields.essential_expense, undefined);
  const result = await c.say('3500元');
  assert.equal(result.profile.fields.essential_expense.value, 3500);
  assert.equal(result.profile.fields.monthly_income.value, 9000);
  assert.ok(result.report);
  assert.equal(result.stage, 'free');
});

test('征信草稿按上一问和单位一次收下月供、期数、还款日，刷新保留同一笔', async t => {
  const c = await creditDraftSession(t);
  assert.match(c.view.prompt, /月供/);
  const paid = await c.say('600');
  assert.equal(loanValue(paid, 'monthly_payment'), 600);
  assert.match(paid.prompt, /剩余期数/);
  const done = await c.say('12期，10号');
  assert.equal(loanValue(done, 'remaining_terms'), 12);
  assert.equal(loanValue(done, 'due_day'), 10);
  assert.equal(loanValue(done, 'monthly_payment'), 600);
  assert.equal(done.drafts[0].loan_id, c.view.drafts[0].loan_id);
  assert.equal(done.stage, 'loan_confirm');
  assert.match(done.messages.at(-1).text, /草稿已更新.*剩余期数 12 期.*每月 10 日/);
  const restored = await c.ok('/api/session');
  assert.equal(loanValue(restored, 'remaining_terms'), 12);
  assert.equal(loanValue(restored, 'due_day'), 10);
});

test('字段换序、数字纠正、插问与暂停复用当前草稿，歧义字段等待确认', async t => {
  const c = await creditDraftSession(t);
  const ambiguous = await c.say('月供800或900，每月10号');
  assert.equal(loanValue(ambiguous, 'monthly_payment'), null);
  assert.equal(loanValue(ambiguous, 'due_day'), 10);
  assert.match(ambiguous.messages.at(-1).text, /待确认.*月供/);
  const next = await c.say('750，先问一下什么是等额本息？');
  assert.equal(loanValue(next, 'monthly_payment'), 750);
  assert.match(next.messages.filter(item => item.role === 'assistant').at(-2).text, /本金|利息/);
  const values = await c.say('８号，剩下十二期');
  assert.equal(loanValue(values, 'due_day'), 8);
  assert.equal(loanValue(values, 'remaining_terms'), 12);
  const correction = await c.say('月供不是750，是820');
  assert.equal(loanValue(correction, 'monthly_payment'), 820);
  assert.equal(loanValue(correction, 'remaining_terms'), 12);
  const paused = await c.say('我先不填了');
  assert.deepEqual(paused.drafts, correction.drafts);
  assert.match(paused.messages.at(-1).text, /草稿会保留/);
});

test('逐笔录入不把已还期数、日期查询和假设内容当成这笔借款的字段', async t => {
  const c = await creditDraftSession(t);
  await c.say('700');
  const elapsed = await c.say('已经还了10期');
  assert.equal(loanValue(elapsed, 'remaining_terms'), null);
  assert.match(elapsed.messages.at(-1).text, /已经还了.*还剩/);
  const question = await c.say('如果改成8号，月供会变吗？');
  assert.equal(loanValue(question, 'due_day'), null);
  assert.equal(loanValue(question, 'monthly_payment'), 700);
  const mixed = await c.say('十二期，假设还款日能改成12号可以吗？');
  assert.equal(loanValue(mixed, 'remaining_terms'), 12);
  assert.equal(loanValue(mixed, 'due_day'), null);
});

test('兼容模型漏调工具时保住所有确定字段，模型填错字段或目标时拒绝写入', async t => {
  const local = await startFake((_body, count) => {
    if (count === 1) return textResponse('收到。');
    if (count === 2) return toolResponse('record_loan', { fields: { remaining_terms: 99, due_day: 10 } });
    return textResponse('收到。');
  });
  t.after(() => local.close());
  const c = await creditDraftSession(t, { provider: createProvider(local.env), dialogue: true });
  await c.say('600');
  const result = await c.say('12期，10号');
  assert.equal(result.stage, 'loan_confirm');
  assert.equal(loanValue(result, 'monthly_payment'), 600);
  assert.equal(loanValue(result, 'remaining_terms'), 12);
  assert.equal(loanValue(result, 'due_day'), 10);
  assert.equal(result.model_drafts.length, 0);
  assert.match(result.messages.at(-1).text, /草稿已更新.*12 期.*每月 10 日/);
  assert.match(JSON.stringify(local.requests[2].messages), /loan_field_needs_clarification/);
});

test('只追问有歧义的字段，下一句按该追问归档而非按原先缺项', async t => {
  const c = await creditDraftSession(t);
  const start = await c.say('700');
  assert.match(start.prompt, /剩余期数/);
  const uncertain = await c.say('月供是800或900，10号');
  assert.match(uncertain.prompt, /月供.*待确认|待确认.*月供/);
  assert.equal(loanValue(uncertain, 'monthly_payment'), 700);
  assert.equal(loanValue(uncertain, 'due_day'), 10);
  const corrected = await c.say('880');
  assert.equal(loanValue(corrected, 'monthly_payment'), 880);
  assert.equal(loanValue(corrected, 'remaining_terms'), null);
  assert.match(corrected.prompt, /剩余期数/);
  const fuzzy = await c.say('月供890，还剩十几期');
  assert.equal(loanValue(fuzzy, 'monthly_payment'), 890);
  assert.equal(loanValue(fuzzy, 'remaining_terms'), null);
  assert.match(fuzzy.prompt, /估计范围/);
});

test('期数口径在追问后保存，换到下一轮只问具体值并能录入', async t => {
  const local = await startFake(() => textResponse('这笔还剩多少期？'));
  t.after(() => local.close());
  const c = await creditDraftSession(t, { provider: createProvider(local.env), dialogue: true });
  const ambiguous = await c.say('十几期');
  assert.match(ambiguous.prompt, /估计范围/);
  const clarified = await c.say('剩余期数');
  assert.deepEqual(clarified.messages.slice(ambiguous.messages.length).filter(item => item.role === 'assistant')
    .map(item => item.text), ['这笔借款还剩多少期？']);
  assert.match(clarified.prompt, /还剩多少期/);
  assert.equal(loanValue(clarified, 'remaining_terms'), null);
  const refreshed = await c.ok('/api/session');
  assert.equal(refreshed.prompt, clarified.prompt);
  const saved = await c.say('12期');
  assert.equal(loanValue(saved, 'remaining_terms'), 12);
  assert.equal(loanValue(saved, 'total_terms'), null);
  assert.equal(loanValue(saved, 'monthly_payment'), null);
  assert.match(saved.prompt, /月供/);
  assert.ok(local.requests.length >= 3);
});

test('先报具体期数再说明口径时使用该笔草稿中待确认的数字', async t => {
  const c = await creditDraftSession(t);
  const ambiguous = await c.say('24期');
  assert.match(ambiguous.prompt, /剩余期数还是原总期数/);
  assert.equal(loanValue(ambiguous, 'total_terms'), null);
  const saved = await c.say('原总期数');
  assert.equal(loanValue(saved, 'total_terms'), 24);
  assert.equal(loanValue(saved, 'remaining_terms'), null);
  assert.equal(loanValue(saved, 'monthly_payment'), null);
  assert.match(saved.messages.at(-1).text, /总期数.*24 期/);
  await c.say('12期');
  assert.equal(c.app.store.get(c.id).loan_intake_clarification.candidate.value, 12);
  await c.ok('/api/data?scope=loans', 'DELETE');
  assert.equal(c.app.store.get(c.id).loan_intake_clarification, undefined);
});
