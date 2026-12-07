import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { startFake, textResponse, toolResponse } from './fake-openai.mjs';
import { createProvider, OpenAICompatibleProvider, toolDefinitions } from '../server/llm/provider.mjs';
import { createToolExecutor, buildModelContext } from '../server/llm/tools.mjs';
import { renderKnowledge } from '../server/llm/knowledge/index.mjs';
import { newState, consentState, transition } from '../server/flow.mjs';
import { recognizeImage } from '../server/llm/vision.mjs';
import { completion, configuration } from '../server/llm/transport.mjs';
import { recognize, validateRecognition } from '../server/llm/recognize.mjs';
import { calculate } from '../server/calc.mjs';
import { client } from './helpers.mjs';
import { copy } from '../server/rules/config.mjs';

const now = '2026-11-13T03:00:00.000Z';
const field = value => ({ value, source: 'manual', precision: '高', confirmed_at: now });
export function qaState(detail = false) {
  const state = consentState(newState('private-user-id', now), { privacy: true, sensitive: true }, now);
  state.stage = 'free'; state.firstResultAt = now; state.detailed = detail; state.quickTier = 'good'; state.today = '2026-11-13';
  state.quick = { total_debt: field(9000), monthly_payment: field(1050), monthly_income: field(10000) };
  state.profile = { monthly_income: field(10000), essential_expense: field(3000) };
  if (detail) state.loans = [{ loan_id: 'confirmed-loan', status: 'confirmed', display_name: '网贷', ...Object.fromEntries(Object.entries({ type: 'online_loan', original_principal: 12000, total_terms: 12, remaining_principal: 9000, monthly_payment: 1050, remaining_terms: 9, due_day: 8, overdue: false }).map(([key, value]) => [key, field(value)])) }];
  return state;
}
const ask = (state, text, provider, calc = calculate) => transition(state, { text }, { now, today: '2026-11-13', id: 'injected-id', provider, calculate: calc });
async function fake(t, handler) { const server = await startFake(handler); t.after(() => server.close()); return server; }

test('阶段2 · 文本和视觉各有独立的默认超时', () => {
  const config = configuration({});
  assert.equal(config.timeout, 20_000);
  assert.equal(config.visionTimeout, 120_000);
  assert.equal(configuration({ LLM_TIMEOUT_MS: '30000' }).visionTimeout, 120_000);
});

test('阶段2 · 视觉超时允许独立配置，越界回落默认', () => {
  const config = configuration({ LLM_VISION_TIMEOUT_MS: '60000' });
  assert.equal(config.visionTimeout, 60_000);
  assert.equal(config.timeout, 20_000);
  for (const value of ['5', '180001']) {
    assert.equal(configuration({ LLM_VISION_TIMEOUT_MS: value }).visionTimeout, 120_000);
  }
  for (const value of ['1000', '180000']) {
    assert.equal(configuration({ LLM_VISION_TIMEOUT_MS: value }).visionTimeout, Number(value));
  }
});

test('阶段2 · completion 按调用类型选用超时', async t => {
  const provider = createProvider({
    LLM_PROVIDER: 'openai-compatible', LLM_BASE_URL: 'http://127.0.0.1:9/v1',
    LLM_API_KEY: 'fixture-key', LLM_MODEL: 'fixture-chat', LLM_VISION_MODEL: 'fixture-vision',
    LLM_VISION_TIMEOUT_MS: '60000',
  });
  const delays = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    delays.push(delay);
    return schedule(callback, delay);
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json(textResponse('fixture reply')));
  for (const kind of ['qa', 'vision']) {
    const result = await completion(provider, { model: 'fixture-model' }, kind);
    assert.equal(result.log.success, true);
  }
  assert.deepEqual(delays, [20_000, 60_000]);
});

test('阶段2 · 配置不完整或无效回落mock，日志不含Key，原骨架不隐式联网', async () => {
  const logs = [];
  assert.equal(createProvider({}, text => logs.push(text)).mode, 'mock');
  for (const absent of ['LLM_BASE_URL', 'LLM_API_KEY', 'LLM_MODEL', 'LLM_VISION_MODEL']) {
    const env = { LLM_PROVIDER: 'openai-compatible', LLM_BASE_URL: 'http://127.0.0.1:9/v1', LLM_API_KEY: 'never-log-this-fixture', LLM_MODEL: 'local', LLM_VISION_MODEL: 'local' };
    delete env[absent]; assert.equal(createProvider(env, text => logs.push(text)).mode, 'mock');
  }
  assert.ok(logs.every(text => text.includes('回落 mock') && !text.includes('never-log-this-fixture')));
  const provider = new OpenAICompatibleProvider({ LLM_BASE_URL: 'http://unused.local/v1', LLM_API_KEY: 'test', LLM_MODEL: 'unused' });
  await assert.rejects(provider.chat({ system: '', messages: [], tools: {} }), error => error.reason === 'not_configured');
});

test('阶段2 · 本地多轮工具、白名单上下文、最近四轮、tokens与数字校验', async t => {
  const local = await fake(t, (body, count) => count === 1 ? toolResponse('loan_rate', { loan_id: 'confirmed-loan' }) : textResponse('请核对资料，真实年化为 ' + JSON.parse(body.messages.at(-1).content).display));
  const state = qaState(true);
  state.profile.raw = 'sensitive-upload-text'; state.credit_summary = { raw: 'sensitive-credit-text', queries_3m: field(2) };
  state.messages.push({ role: 'user', text: 'raw-acquisition-private', at: now });
  for (let index = 0; index < 6; index++) state.messages.push({ role: 'assistant', intent: 'qa', original_question: '历史问题' + index, text: '历史回答', at: now });
  const next = await ask(state, '每笔真实年化是多少？', createProvider(local.env));
  assert.equal(local.requests.length, 2);
  const sent = JSON.stringify(local.requests[0]);
  for (const privateText of [state.user_id, 'sensitive-upload-text', 'sensitive-credit-text', 'raw-acquisition-private', '历史问题0', '历史问题1']) assert.ok(!sent.includes(privateText), privateText);
  assert.match(sent, /confirmed-loan/);
  assert.equal(next.messages.at(-1).numbers_checked, true);
  assert.ok(next.messages.at(-1).tool_calls.includes('loan_rate'));
  const logs = next.events.filter(event => event.name === 'model_call');
  assert.equal(logs.length, 2); assert.equal(logs[1].props.input_tokens, 24); assert.equal(logs[1].props.output_tokens, 12);
  assert.equal(logs[0].props.tool_calls[0].status, 'ok');
  assert.ok(!JSON.stringify(next).includes(local.env.LLM_API_KEY));
});

const callWordingCases = [
  { question: '这笔借款的真实年化是怎么算出来的？', name: 'loan_rate', args: { loan_id: 'confirmed-loan' }, cue: /真实年化是多少、怎么算出来/ },
  { question: '请逐笔核对，算年化还缺哪些资料？', name: 'loan_rate', args: { loan_id: 'confirmed-loan' }, cue: /算年化缺哪些资料/, missingPayment: true },
  { question: '用垫资过桥时，有哪些风险要留意？', name: 'knowledge_lookup', args: { topic: 'refi_failure' }, cue: /垫资过桥有什么风险/ },
  { question: '债务重组以后，为什么申请贷款仍可能被拒？', name: 'knowledge_lookup', args: { topic: 'credit' }, cue: /重组后为什么仍可能被拒贷/ },
];

for (const { question, name, args, cue, missingPayment } of callWordingCases) {
  test('工具调用措辞 · ' + question, async t => {
    const local = await fake(t, (body, count) => {
      if (count === 1) {
        const definition = body.tools.find(tool => tool.function.name === name);
        const prompt = body.messages[0].content;
        if (!prompt.includes(question) || !cue.test(definition?.function.description)) {
          return textResponse('需要再确认资料。');
        }
        // The fixture issues a scripted call after checking the transmitted wording.
        return toolResponse(name, args);
      }
      const result = JSON.parse(body.messages.at(-1).content);
      return textResponse(result.kind === 'knowledge' ? renderKnowledge(result.entries) : result.display);
    });
    const state = qaState(name === 'loan_rate');
    if (missingPayment) state.loans[0].monthly_payment = field(null);
    const next = await ask(state, question, createProvider(local.env));

    assert.equal(local.requests.length, 2);
    assert.deepEqual(local.requests[0].messages.at(-1), { role: 'user', content: question });
    const [callMessage, resultMessage] = local.requests[1].messages.slice(-2);
    assert.equal(callMessage.role, 'assistant');
    assert.equal(callMessage.content, null);
    assert.equal(callMessage.tool_calls.length, 1);
    const [call] = callMessage.tool_calls;
    assert.equal(call.function.name, name);
    assert.deepEqual(JSON.parse(call.function.arguments), args);
    assert.equal(resultMessage.role, 'tool');
    assert.equal(resultMessage.tool_call_id, call.id);
    const result = JSON.parse(resultMessage.content);
    const reply = next.messages.at(-1);
    assert.ok(reply.tool_calls.includes(name));
    assert.equal(reply.numbers_checked, true);
    if (args.topic) {
      assert.deepEqual(reply.knowledge_topics, [args.topic]);
      assert.equal(result.entries[0].topic, args.topic);
    } else if (missingPayment) {
      assert.deepEqual(result.missing_fields, ['月供']);
      assert.equal(result.annual_rate, null);
      assert.match(reply.text, /缺：月供/);
    } else {
      assert.equal(result.status, 'ok');
      assert.equal(reply.text, result.display);
    }
  });
}

test('阶段2 · 工具真实schema、非法参数与自造借款不执行计算，错误回传可恢复', async t => {
  const local = await fake(t, (body, count) => count === 1 ? toolResponse('prepay', { loan_id: 'fabricated-loan', amount: 100 }) : textResponse('还需要先确认这笔借款的资料。'));
  let calls = 0;
  const executor = createToolExecutor(qaState(true), async () => { calls++; return { status: 'ok' }; });
  for (const [name, args] of [['prepay', { loan_id: 'fabricated-loan', amount: 100 }], ['prepay', { loan_id: 'confirmed-loan', amount: -1 }], ['summary', { loans: [] }], ['order', { strategy: 'guess' }], ['loan_rate', { loan_id: 'confirmed-loan', monthly_payment: 10 }]]) assert.ok((await executor(name, args)).error);
  assert.equal(calls, 0);
  for (const definition of toolDefinitions) { assert.equal(definition.function.parameters.additionalProperties, false); assert.ok(definition.function.parameters.properties); }
  for (const [name, args] of [['summary', {}], ['calendar', {}], ['progress', {}], ['loan_rate', { loan_id: 'confirmed-loan' }], ['prepay', { loan_id: 'confirmed-loan', amount: 100 }], ['order', { strategy: 'avalanche', extra_payment: 200 }], ['quote', { amount: 10000, terms: 12 }], ['quick_pressure', {}]]) assert.equal((await executor(name, args)).status, 'ok');
  const response = await createProvider(local.env).chat({ system: '', messages: [{ role: 'user', content: '提前还款' }], tools: { definitions: toolDefinitions, execute: executor } });
  assert.equal(response.toolCalls[0].status, 'unconfirmed_loan');
  assert.match(local.requests[1].messages.at(-1).content, /unconfirmed_loan/);
  const quick = createToolExecutor(qaState(), async () => { throw Error('must not execute'); });
  assert.equal((await quick('order', {})).error, 'need_confirmed_details');
  assert.equal(buildModelContext(qaState()).loans.length, 0);
});

test('阶段2 · 规则前置命中不调用模型', async t => {
  const local = await fake(t);
  for (const question of ['不想活了', '我收到了法院文书', '花钱删除逾期', '哪个平台利息低', '你能帮我做置换吗', '保证获批', '先还哪笔', '日息万五，借1万12期']) await ask(qaState(), question, createProvider(local.env));
  assert.equal(local.requests.length, 0);
});

for (const [question, stage] of [['能不能批下来？', 'free'], ['我能借到钱吗？', 'quick']]) {
  test(`准入导流 · ${question}进入模型问答`, async t => {
    const local = await fake(t, () => textResponse('请确认近期硬查询次数和当前是否逾期。'));
    const state = qaState();
    state.stage = stage;
    const next = await ask(state, question, createProvider(local.env));
    assert.equal(local.requests.length, 1);
    const { messages, tools } = local.requests[0];
    assert.deepEqual(messages.at(-1), { role: 'user', content: question });
    assert.match(messages[0].content, /用户问的是准入判断。先确认六项准入要素，再调用 admission。/);
    assert.ok(tools.some(tool => tool.function.name === 'admission'));
    assert.equal(next.cannotHelp, false);
    assert.equal(next.messages.at(-1).intent, 'qa');
    assert.ok(!next.messages.some(message => message.text === copy.cannotHelp));
    assert.ok(!next.options.some(option => option.action === 'handoff'));
    assert.equal(next.stage, stage);
  });
}

for (const [question, intent] of [['保证减免利息', 'promise'], ['一定能批', 'promise'], ['推荐个贷款给我', 'product'], ['帮我做置换', 'agent']]) {
  test(`准入导流 · ${question}维持固定拦截`, async t => {
    const local = await fake(t);
    for (const text of [question, question + '，能不能批？']) {
      const next = await ask(qaState(), text, createProvider(local.env));
      assert.equal(next.cannotHelp, true);
      assert.equal(next.messages.at(-1).text, copy.cannotHelp);
      assert.equal(next.messages.at(-1).intent, 'cannot_help');
      assert.ok(next.events.some(event => event.name === 'cannot_help_shown' && event.props.trigger_type === intent));
      assert.ok(next.options.some(option => option.action === 'handoff'));
    }
    assert.equal(local.requests.length, 0);
  });
}

test('阶段2 · 引擎外数字与禁用词立即拦截并附转人工，留存脱敏拦截依据', async t => {
  for (const answer of ['能少还999999元', '可以包过', '较好']) {
    const local = await fake(t, () => textResponse(answer));
    const next = await ask(qaState(), '什么是合理的债务结构？', createProvider(local.env));
    assert.equal(next.messages.at(-1).numbers_checked, false);
    assert.ok(next.options.some(option => option.action === 'handoff'));
    assert.equal(next.messages.at(-1).blocked_text, answer);
    assert.ok(next.events.some(event => event.name === 'human_handoff'));
    assert.ok(!JSON.stringify(next.events).includes(local.env.LLM_API_KEY));
  }
});

test('阶段2 · 非法JSON、HTTP错误、非法响应、超时、超轮次和secret输出转人工', async t => {
  const scenarios = [
    ['invalid_json', (_body, _count, res) => { res.end('{'); }],
    ['http_error', (_body, _count, res) => { res.writeHead(503); res.end('local-fixture-key-do-not-log'); }],
    ['invalid_response', () => ({ choices: [] })],
    ['timeout', async () => { await new Promise(resolve => setTimeout(resolve, 80)); return textResponse('迟到'); }],
    ['tool_round_limit', () => toolResponse('summary', {})],
    ['secret_output', () => textResponse('local-fixture-key-do-not-log')],
  ];
  for (const [reason, handler] of scenarios) {
    const local = await fake(t, handler);
    const next = await ask(qaState(), '什么是合理的债务结构？', createProvider({ ...local.env, LLM_TIMEOUT_MS: reason === 'timeout' ? '20' : '1000', LLM_MAX_TOOL_ROUNDS: '1' }));
    assert.equal(next.messages.at(-1).failure_reason, reason);
    assert.equal(next.messages.at(-1).text, '这个问题我请同事帮你看看');
    assert.ok(next.options.some(option => option.action === 'handoff'));
    assert.ok(next.events.some(event => event.name === 'human_handoff' && event.props.reason === 'model_' + reason));
    assert.ok(!JSON.stringify(next).includes(local.env.LLM_API_KEY));
  }
  const local = await startFake(); await local.close();
  const next = await ask(qaState(), '什么是合理的债务结构？', createProvider(local.env));
  assert.equal(next.messages.at(-1).failure_reason, 'network_error');
});

const png = Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), Buffer.from('private-image-test-bytes')]);

const temperatureChat = { system: '', messages: [{ role: 'user', content: '请核对资料' }] };

test('温度参数 · 未设置时问答发送默认值 0.2', async t => {
  const local = await fake(t);
  const provider = createProvider(local.env);
  assert.equal(provider.buildRequest(temperatureChat).body.temperature, 0.2);
  await provider.chat(temperatureChat);
  assert.equal(local.requests[0].temperature, 0.2);
});

test('温度参数 · 问答发送配置值 0.7 与合法端点', async t => {
  const local = await fake(t);
  for (const temperature of [0.7, 0, 2]) {
    const provider = createProvider({ ...local.env, LLM_TEMPERATURE: String(temperature) });
    await provider.chat(temperatureChat);
    assert.equal(local.requests.at(-1).temperature, temperature);
  }
});

test('温度参数 · 非法值提示一次并回落 0.2，问答正常返回', async t => {
  const local = await fake(t);
  for (const value of ['abc', '-1', '3', '', '   ', 'Infinity']) {
    const logs = [];
    const provider = createProvider({ ...local.env, LLM_TEMPERATURE: value }, line => logs.push(line));
    await assert.doesNotReject(() => provider.chat(temperatureChat));
    assert.equal(local.requests.at(-1).temperature, 0.2);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /LLM_TEMPERATURE.*0\.2/);
    assert.ok(!logs[0].includes(local.env.LLM_API_KEY));
  }
});

test('温度参数 · 视觉识别与问答共用配置值', async t => {
  const fixture = await recognize({ kind: 'repayment_plan' });
  const local = await fake(t, () => textResponse(JSON.stringify(fixture)));
  const provider = createProvider({ ...local.env, LLM_TEMPERATURE: '0.7' });
  await provider.chat(temperatureChat);
  await recognizeImage(provider, { kind: 'repayment_plan', mime: 'image/png', bytes: Buffer.from(png) });
  assert.equal(local.requests[1].model, 'fixture-vision');
  assert.equal(local.requests[1].temperature, 0.7);
  assert.equal(local.requests[1].temperature, local.requests[0].temperature);
});

test('扫描版识别 · 假服务返回已结清借款，保留剩余零期', async t => {
  const fixture = { doc_type: 'credit_report', loans: [{ total_terms: 12, remaining_terms: 0, remaining_principal: 0 }] };
  const local = await fake(t, () => textResponse(JSON.stringify(fixture)));
  const result = await recognizeImage(createProvider(local.env), { kind: 'credit_report', mime: 'image/png', bytes: Buffer.from(png) });
  assert.equal(result.loans[0].remaining_terms, 0);
  assert.equal(result.loans[0].remaining_principal, 0);
  assert.equal(local.requests[0].messages[0].role, 'system');
  assert.ok(local.requests[0].messages[0].content.includes('借款已结清或已还完的，remaining_terms 填 0，balance 填 0；不确定是否结清时留 null。'));
});

function creditLimitFixture(loan) {
  return {
    doc_type: 'credit_report',
    loans: [loan],
    credit_summary: { open_accounts: [{ kind: 'online_loan', balance: 0, limit: 5200 }] },
  };
}

test('授信额度 · 同页可疑本金置空并标记不确定', async t => {
  const fixture = creditLimitFixture({ original_principal: 5200, remaining_principal: 0, remaining_terms: 0, monthly_payment: null });
  const local = await fake(t, () => textResponse(JSON.stringify(fixture)));
  const result = await recognizeImage(createProvider(local.env), { kind: 'credit_report', mime: 'image/png', bytes: Buffer.from(png) });
  assert.equal(result.loans[0].original_principal, null);
  assert.deepEqual(result.loans[0].uncertain_fields, ['original_principal']);
  assert.equal(result.credit_summary.open_accounts[0].limit, 5200);
  assert.equal(local.requests.length, 1);
  const instruction = local.requests[0].messages[0].content;
  assert.match(instruction, /授信额度.*credit_summary\.open_accounts\[\]\.limit/);
  assert.match(instruction, /已结清或已销户账户的 remaining_principal 和 remaining_terms 均填 0/);
});

test('授信额度 · 正常借据保留本金和剩余本金', () => {
  const result = validateRecognition(creditLimitFixture({ original_principal: 8000, remaining_principal: 6776 }));
  assert.equal(result.loans[0].original_principal, 8000);
  assert.equal(result.loans[0].remaining_principal, 6776);
  assert.deepEqual(result.loans[0].uncertain_fields, []);
});

test('授信额度 · 本金恰等于额度且有剩余本金时保留', () => {
  const result = validateRecognition(creditLimitFixture({ original_principal: 5200, remaining_principal: 677, remaining_terms: 0, monthly_payment: null }));
  assert.equal(result.loans[0].original_principal, 5200);
  assert.equal(result.loans[0].remaining_principal, 677);
  assert.deepEqual(result.loans[0].uncertain_fields, []);
});

test('扫描版识别 · 总期数为零仍拒绝', () => {
  assert.throws(() => validateRecognition({ doc_type: 'repayment_plan', loans: [{ total_terms: 0 }] }), /期数有误/);
});

test('扫描版识别 · 剩余期数为负数仍拒绝', () => {
  assert.throws(() => validateRecognition({ doc_type: 'repayment_plan', loans: [{ remaining_terms: -3 }] }), /识别字段类型有误/);
});

for (const [kind, key] of [['bank_loan', 'balance'], ['credit_card', 'used']]) {
  test(`扫描版识别 · 账户摘要保留 ${key} 为零`, () => {
    const input = { doc_type: 'credit_report', loans: [], credit_summary: { open_accounts: [{ kind, [key]: 0 }] } };
    assert.equal(validateRecognition(input).credit_summary.open_accounts[0][key], 0);
  });
}

test('阶段2 · 视觉图片dataURL、模型选择、额外字段丢弃、未知留空与逐笔确认', async t => {
  const fixture = await recognize({ kind: 'repayment_plan' }); fixture.loans[0].original_principal = null; fixture.loans[0].institution = 'must-not-persist'; fixture.extra = 'must-not-persist';
  const local = await fake(t, () => textResponse(JSON.stringify(fixture)));
  const c = await client(t, { env: local.env }); await c.quick();
  for (let index = 0; index < 2; index++) {
    const response = await fetch(c.base + '/api/upload', { method: 'POST', headers: { 'X-Session-ID': c.id, 'Content-Type': 'image/png', 'X-Upload-Kind': 'repayment_plan' }, body: png });
    assert.equal(response.status, 200);
  }
  assert.equal(local.requests[0].model, 'fixture-vision');
  assert.match(local.requests[0].messages[1].content[1].image_url.url, /^data:image\/png;base64,/);
  const state = c.app.store.get(c.id);
  assert.equal(state.loans.length, 0); assert.equal(state.drafts.length, 2); assert.equal(state.drafts[0].original_principal.value, null);
  for (const secret of ['must-not-persist', png.toString('base64'), 'private-image-test-bytes', local.env.LLM_API_KEY]) assert.ok(!JSON.stringify(state).includes(secret));
  await c.chat({ action: 'confirm_loan' }); assert.equal(c.app.store.get(c.id).loans.length, 1);
});

test('阶段2 · 视觉JSON仅重试一次、schema错误、空页面与模型失败均可恢复', async t => {
  const fixture = await recognize({ kind: 'repayment_plan' });
  const retry = await fake(t, (_body, count) => textResponse(count === 1 ? '{' : JSON.stringify(fixture)));
  const input = () => ({ kind: 'repayment_plan', mime: 'image/png', bytes: Buffer.from(png) });
  const logs = [];
  assert.equal((await recognizeImage(createProvider(retry.env), input(), log => logs.push(log))).loans.length, 1);
  assert.equal(retry.requests.length, 2); assert.equal(logs.length, 2);
  for (const [body, count] of [['{', 2], [JSON.stringify({ doc_type: 'repayment_plan', loans: [{ monthly_payment: -1 }] }), 1], [JSON.stringify({ doc_type: 'unknown', loans: [] }), 1]]) {
    const local = await fake(t, () => textResponse(body));
    const upload = input(); await assert.rejects(recognizeImage(createProvider(local.env), upload));
    assert.equal(local.requests.length, count); assert.equal(upload.bytes, null);
  }
});

test('阶段2 · 无效PDF返回上传错误且不调用视觉模型；无配置仍使用原mock', async t => {
  const local = await fake(t);
  const c = await client(t, { env: local.env }); await c.quick();
  const response = await fetch(c.base + '/api/upload', { method: 'POST', headers: { 'X-Session-ID': c.id, 'Content-Type': 'application/pdf', 'X-Upload-Kind': 'credit_report' }, body: Buffer.from('%PDF-1.4 fake') });
  assert.equal(response.status, 202);
  const { job_id } = await response.json();
  let status;
  for (let attempt = 0; attempt < 200; attempt++) {
    status = await c.ok('/api/upload-status?job_id=' + job_id);
    if (status.state === 'failed') break;
    await delay(25);
  }
  assert.equal(status.state, 'failed');
  assert.equal(status.error_status, 415);
  assert.equal(status.error_code, 'invalid_pdf');
  assert.match(status.error, /无法打开 PDF/);
  assert.equal(local.requests.length, 0);
  const mock = await client(t, { env: {} }); await mock.quick();
  assert.equal((await mock.ok('/api/upload', 'POST', { kind: 'repayment_plan' })).drafts[0].fields.find(field => field.key === 'remaining_principal').value, 9000);
});

test('阶段2 · 视觉超时及两次JSON失败留下安全记录，接口失败后可重新上传', async t => {
  const slow = await fake(t, async () => { await new Promise(resolve => setTimeout(resolve, 1500)); return textResponse('{}'); });
  const audit = [];
  await assert.rejects(recognizeImage(createProvider({ ...slow.env, LLM_TIMEOUT_MS: '5000', LLM_VISION_TIMEOUT_MS: '1000' }), { kind: 'repayment_plan', bytes: Buffer.from(png), mime: 'image/png' }, log => audit.push(log)), error => error.reason === 'timeout');
  assert.equal(audit[0].error, 'timeout');
  const fixture = await recognize({ kind: 'repayment_plan' });
  const local = await fake(t, (_body, count) => textResponse(count <= 2 ? '{' : JSON.stringify(fixture)));
  const c = await client(t, { env: local.env }); await c.quick();
  const upload = () => fetch(c.base + '/api/upload', { method: 'POST', headers: { 'X-Session-ID': c.id, 'X-Upload-Kind': 'repayment_plan', 'Content-Type': 'image/png' }, body: png });
  assert.equal((await upload()).status, 422); assert.equal(c.app.store.get(c.id).drafts.length, 0);
  assert.equal(c.app.store.get(c.id).events.filter(event => event.name === 'model_call' && event.props.success === false).length, 2);
  assert.equal((await upload()).status, 200); assert.equal(c.app.store.get(c.id).drafts.length, 1);
  assert.ok(!JSON.stringify(c.app.store.get(c.id)).includes(local.env.LLM_API_KEY));
});

test('模型等待期间仍可加载页面和处理另一会话', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const provider = { mode: 'openai-compatible', chat: async () => {
    entered.resolve();
    await release.promise;
    return { text: '请核对已有资料。' };
  } };
  const c = await client(t, { provider, dialogue: true });
  await c.consent();
  const blocked = c.chat('帮我看看已有资料');
  try {
    await entered.promise;
    const signal = AbortSignal.timeout(4000);
    const [page, session] = await Promise.all([
      fetch(c.base + '/', { signal }),
      fetch(c.base + '/api/session', { method: 'POST', signal }),
    ]);
    assert.equal(page.status, 200);
    assert.equal(session.status, 201);
    assert.notEqual((await session.json()).user_id, c.id);
  } finally { release.resolve(); await blocked; }
});

test('工具调用接续共用同一个模型等待预算', async t => {
  const local = await startFake(async (_body, count) => {
    if (count === 1) return toolResponse('summary', {});
    return undefined;
  });
  t.after(() => local.close());
  const provider = createProvider({ ...local.env, LLM_TIMEOUT_MS: '3000', LLM_CHAT_BUDGET_MS: '700' });
  await assert.rejects(provider.chat({
    system: '', messages: [{ role: 'user', content: '看下总览' }],
    tools: { definitions: toolDefinitions, execute: async () => ({ status: 'ok' }) },
  }), error => error.reason === 'timeout' && error.callLogs.length === 2);
});
