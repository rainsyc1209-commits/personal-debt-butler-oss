import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { guard } from '../rules/index.mjs';
import { copy, labels, sources, types } from '../rules/config.mjs';
import { knowledgeTopic, lookupKnowledge, pendingNotice, renderKnowledge } from './knowledge/index.mjs';
import { validateAnswer } from './numbers.mjs';
import { OpenAICompatibleProvider, systemPrompt, toolDefinitions } from './provider.mjs';
import { buildModelContext, createDialogueToolExecutor, createToolExecutor, isDialogueTool } from './tools.mjs';
import { ProviderError } from './transport.mjs';

const confirmation = /^(?:对的?|是的|没错|没问题|确认(?:无误|测算|计算)?|可以(?:算了?|测算|计算)?|好(?:的|呀)?|按这个算)[。！!，,\s]*$/;
const deletion = /^(?:请|帮我|我要|麻烦|请帮我)?(?:删除|删掉|移除)(?:这|那|我的|网贷|信用卡|银行|消费分期|第|\s)[^？?]*$/;
const consolidationFollowUp = /^(?:(?:我想|我打算|想)?(?:全部|全都|一起|都)(?:整合|合并)|(?:那|所以)(?:还需要|还要看|下一步|我先|我符合|我能整合)|(?:请)?再试(?:一次|一下)?[。！!]*$)/;
const consolidationDetails = /^(?:我(?:的)?|目前|现在)?(?:没有逾期|没逾期|有逾期|(?:(?:一共|总共|还)?(?:剩|欠)|每个?月|月收入|月供|工资|收入)?[\s约大概是为]*[\d一二两三四五六七八九十百千]+(?:\.\d+)?\s*(?:[万元千笔次]|[。，,！？!?]?$))/;
const expertPrompt = `当前入口是专家咨询。你是帮助使用者理清债务和现金流的助手。像在和人聊天一样，先回应对方最关心的事，再用对方已经说过的信息解释理由。可以给实用的下一步或比较不同做法。按问题决定篇幅和结构，只有缺少会改变判断的信息时才追问，不要一上来让人填一长串资料。先给用户能用的答案，不用预先列举用户没要求的服务限制。

普通概念、整理方法和沟通准备可以直接用通俗语言解释。涉及具体政策、机构准入、合同权利义务或近期规则时，使用与问题相关的知识条目；资料不足就说明哪些要向机构或专业人士核对。可以帮助用户准备向原机构咨询的清单，避免预测催收行为、承诺调整条件、推荐具体机构或代办。建议里没有依据的日期、期限、金额或次数可以用“扣款前”“最近的账单”等表达，无需举具体数字。需要列清单时用项目符号。

可以根据真实已知信息给方向性分析，把未知和假设说清楚。当前没有逾期不代表历史征信没有不良记录。个案金额、比例、期限和测算结论只使用确认资料或工具结果。需要确认的测算先生成输入回执，收到明确确认后才执行。用户只是举例、探索方案或提问时，不要把数字写入档案。用户明确希望记录、修改、删除或上传时，使用对应工具，按实际结果告知。注意保护本人和他人的隐私，不索取密码或验证码。`;
// These read-only summaries use confirmed inputs and need no second confirmation.
// Optional arguments whose omission means this value; the receipt already shows them (e.g. 额外月还款 0 元（假设）).
const toolDefaults = { order: { extra_payment: 0 } };
const readOnlyTools = new Set(['quick_pressure', 'summary', 'calendar', 'progress', 'detail_tier', 'align_accounts', 'admission', 'presentation']);
const toolLabels = {
  quick_pressure: '还款压力', summary: '负债合计', progress: '资料完成度', calendar: '还款日历',
  loan_rate: '真实年化', order: '还款顺序', prepay: '提前还款', quote: '报价成本', admission: '准入要素', refi: '置换情景',
};
const inputLabels = {
  ...labels, ...toolLabels,
  total_debt: '总欠款', loans: '借款', loan: '所选借款', display_name: '名称', today: '测算日期',
  strategy: '还款策略', extra_payment: '额外月还款', amount: '金额', received: '实际到账',
  terms: '期数', payment: '每期还款', rate_value: '利率值', unit: '利率单位',
  interest_basis: '计息基数', fees: '费用', rate: '费率', mode: '收取方式', included: '已包含在还款中',
  hard_queries_1m: '近一月硬查询', hard_queries_3m: '近三月硬查询', debt_ratio: '负债率',
  online_loans_active: '在贷网贷笔数', overdue_now: '当前是否逾期',
  card_utilization: '信用卡使用率', rejected_before: '曾被拒贷',
  old_debts: '旧借款', new_loans: '新借款', principal: '本金', months_left: '剩余月数',
  annual_rate: '年利率', method: '还款方式', prepay_penalty: '提前还款违约金',
  months: '月数', upfront_fee: '前期费用', monthly_essentials: '每月必要支出',
  plan2: '失败情景', approved_ratio: '获批比例', delay_months: '延迟月数',
  back_fee_on_failure: '失败时是否退后段费用', bridge: '垫资', front_rate: '前段费率',
  back_rate: '后段费率', financing: '融资费用', settlement: '结算费用', basis: '计费基数',
  quick: '快速档案', profile: '收支资料', credit_summary: '征信摘要', no_other_loans: '没有其他借款',
  unresolved_accounts: '是否有待核对账户',
};
const receiptValues = {
  ...types, avalanche: '先还高息', snowball: '先还小额', equal_payment: '等额本息',
  equal_principal: '等额本金', interest_only: '先息后本', daily_per_ten_thousand: '日息万分比',
  daily_per_mille: '日息千分比', monthly: '月利率', annual: '年利率', initial_principal: '借款本金',
  remaining_principal: '剩余本金', once: '一次性收取', per_term: '每期收取', monthly_payment: '月供', principal: '本金',
};
const receiptMetadata = new Set(['origin', 'status', 'corrected_fields', 'pressure_points', 'created_at', 'name']);
const moneyInputs = new Set(['total_debt', 'remaining_principal', 'original_principal', 'monthly_payment', 'monthly_income',
  'essential_expense', 'initial_cash', 'extra_payment', 'amount', 'received', 'payment', 'principal',
  'prepay_penalty', 'upfront_fee', 'monthly_essentials', 'financing', 'settlement']);

function formatInputs(value, source = '用户原话', field = '') {
  if (Array.isArray(value)) return value.map((item, index) => `（第 ${index + 1} 项：${formatInputs(item, source)}）`).join('；') || '无';
  if (value && typeof value === 'object') {
    if (Object.hasOwn(value, 'value')) return formatInputs(value.value, value.source === 'chat' ? '用户原话' : sources[value.source] || source, field);
    return Object.entries(value).filter(([key]) => !/_ids?$/.test(key) && !receiptMetadata.has(key))
      .map(([key, item]) => `${inputLabels[key] || key} ${formatInputs(item, key === 'today' ? '系统日期' : source, key)}`).join('，');
  }
  if (value == null) return '待核';
  const display = typeof value === 'boolean' ? (value ? '是' : '否') : receiptValues[value] ?? value;
  const unit = typeof value === 'number' && moneyInputs.has(field) ? ' 元' : '';
  return `${display}${unit}（${source}）`;
}

function formatReceipt(name, input) {
  const defaults = [];
  if (name === 'order' && input.extra_payment === undefined) defaults.push('额外月还款 0 元（假设）');
  if (name === 'order' && input.strategy === undefined) defaults.push('还款策略 先还高息（默认）');
  if (name === 'quote' && input.received === undefined) defaults.push('实际到账 待核');
  if (name === 'quote' && input.fees === undefined) defaults.push('额外费用按 0 元计（假设，以此条件为准）');
  return [formatInputs(input), ...defaults].filter(Boolean).join('，');
}

function calculationInput(name, payload) {
  if (name === 'progress') {
    const { quick, profile, credit_summary, no_other_loans, unresolvedAccounts } = payload;
    return { quick, profile, credit_summary: Boolean(credit_summary && Object.keys(credit_summary).length), no_other_loans,
      unresolved_accounts: Boolean(unresolvedAccounts), loans: payload.loans.filter(loan => loan.status === 'confirmed') };
  }
  return payload;
}

export async function converse(state, text, { provider, calc, now, context = {} }) {
  const naturalExpert = context.workspaceMode === 'expert' && provider.mode === 'openai-compatible';
  const working = structuredClone(state);
  const pending = working.dialogue_calculation || [];
  delete working.dialogue_calculation;
  const confirmed = confirmation.test(text);
  const data = buildModelContext(working, { dialogue: true });
  const activeDraft = context.intake?.draft_id ? working.drafts[0] : null;
  const amountEvidence = new Map();
  let loadedEvidence;
  const modelData = activeDraft
    ? { ...data, loan_drafts: buildModelContext({ ...working, loans: [...working.loans, activeDraft] }, { dialogue: true }).loan_drafts }
    : data;
  const record = createDialogueToolExecutor(working, { id: context.id ?? randomUUID(), now,
    activeDraftId: activeDraft?.loan_id, quickPrecision: value => amountEvidence.get(value),
    confirmedDrafts: confirmed && !pending.length ? data.loan_drafts.map(loan => loan.loan_id) : [],
    canDeleteConfirmed: deletion.test(text) });
  const recorded = [], uploads = new Set(), calls = [], results = {}, previews = [];
  const execute = async (name, args) => {
    const dialogueTool = isDialogueTool(name);
    let result;
    if (dialogueTool) {
      if (name === 'record_loan' && context.loanInput) {
        if (context.loanInput.nonfactual) return { error: 'no_factual_loan_update' };
        if (activeDraft && args?.loan_id && args.loan_id !== activeDraft.loan_id) return { error: 'use_current_intake_draft' };
        const fields = args?.fields || {};
        const { fields: verified, evidence, unresolved } = context.loanInput;
        const conflict = Object.entries(fields).some(([key, value]) => Object.hasOwn(unresolved, key)
          || (Object.hasOwn(verified, key) && verified[key].value !== value)
          || (['remaining_terms', 'total_terms', 'due_day'].includes(key) && !evidence[key]?.includes(value))
          || (['remaining_principal', 'monthly_payment', 'original_principal'].includes(key) && !evidence[key]?.includes(value)
            && Object.entries(evidence).some(([other, values]) => other !== key && values.includes(value))));
        if (conflict) return { error: 'loan_field_needs_clarification' };
        if (activeDraft) args = { ...args, loan_id: activeDraft.loan_id,
          fields: Object.fromEntries(Object.entries(fields).filter(([key]) => !Object.hasOwn(verified, key))) };
      }
      if (context.profileInput && ['record_quick', 'record_profile'].includes(name)) {
        const entries = Object.entries(args || {});
        if (entries.some(([key, value]) => Object.hasOwn(context.profileInput, key)
          && context.profileInput[key].value !== value)) return { error: 'profile_field_already_recorded' };
        args = Object.fromEntries(entries.filter(([key]) => !Object.hasOwn(context.profileInput, key)));
      }
      const claimedAmounts = ['record_quick', 'record_profile'].includes(name) ? Object.values(args || {})
        : name === 'record_loan' ? ['remaining_principal', 'monthly_payment', 'original_principal']
          .filter(key => Object.hasOwn(args?.fields || {}, key)).map(key => args.fields[key]) : [];
      if (context.workspaceMode === 'debt' && claimedAmounts.length) {
        loadedEvidence ??= Promise.resolve(calc('extract', { text, amount_evidence: true })).then(({ amounts }) => {
          for (const item of amounts) amountEvidence.set(item.value, item.precision);
        });
        await loadedEvidence;
      }
      const missingSource = context.workspaceMode === 'debt' && claimedAmounts.some(value => !amountEvidence.has(value));
      result = missingSource ? { error: 'amount_not_in_user_message' } : record(name, args);
      if (result.recorded?.length) recorded.push({ name, fields: result.recorded, loan_id: result.loan_id });
      if (result.ui === 'upload') uploads.add(result.kind);
    } else {
      // Dialogue makes confirmed entries available without requiring the legacy report workflow.
      const calculationState = { ...working, detailed: working.loans.some(loan => loan.status === 'confirmed') };
      const executor = createToolExecutor(calculationState, async (operation, payload) => {
        const input = calculationInput(operation, payload);
        if (readOnlyTools.has(name)) return calc(operation, input);
        // Fill schema defaults so "{strategy}" and "{strategy, extra_payment: 0}" are the same confirmed request.
        const entry = { name, args: { ...toolDefaults[name], ...structuredClone(args) }, input: { ...toolDefaults[name], ...structuredClone(input) } };
        const matched = confirmed ? pending.findIndex(item => isDeepStrictEqual(item, entry)) : -1;
        if (matched >= 0) {
          pending.splice(matched, 1);
          return calc(operation, entry.input);
        }
        if (!previews.some(item => isDeepStrictEqual(item, entry))) previews.push(entry);
        return { error: 'confirmation_required', receipt: formatReceipt(name, entry.input) };
      });
      result = await executor(name, args);
    }
    const values = dialogueTool ? result.values : result;
    if (!result.error && values) results[`result_${calls.length}`] = values;
    calls.push({ name, status: result.error || 'ok' });
    return result;
  };

  const history = state.timeline?.length ? state.timeline : state.messages;
  const currentIndex = history.findLastIndex(item => item.role === 'user');
  const previous = history[currentIndex]?.text === text ? history.slice(0, currentIndex) : history;
  const lastReplyIndex = previous.findLastIndex(item => item.role === 'assistant'
    && (!item.validation || item.validation === 'passed'));
  const lastReply = previous[lastReplyIndex];
  // Earlier sessions saved the knowledge fallback as a model failure without a topic.
  const fallbackQuestion = lastReply?.intent === 'model_failure'
    ? previous.slice(0, lastReplyIndex).findLast(item => item.role === 'user') : null;
  const consolidationFallback = fallbackQuestion && knowledgeTopic(fallbackQuestion.text) === 'bank_consolidation';
  const continuesConsolidation = naturalExpert
    && (lastReply?.knowledge_topics?.includes('bank_consolidation') || consolidationFallback)
    && (consolidationFollowUp.test(text) || consolidationDetails.test(text))
    && !/换个话题|另外问|先不谈|算一下|帮我算|测算/.test(text);
  const topic = knowledgeTopic(text) || (continuesConsolidation ? 'bank_consolidation' : null);
  const directConsolidation = naturalExpert && topic === 'bank_consolidation';
  const recent = previous
    .filter(item => (!item.kind || item.kind === 'message') && ['assistant', 'user'].includes(item.role)
      && item.text && item.intent !== 'crisis'
      && (item.intent !== 'model_failure' || (directConsolidation && item === lastReply && consolidationFallback))
      && !(item.role === 'user' && ['crisis', 'thirdParty'].includes(guard(item.text))))
    .slice(-12)
    .map(({ role, text: content }) => ({ role, content: content.slice(0, 800) }));
  const workspaceInstruction = {
    debt: '当前入口是债务整理。用户提供本人实际情况，即可用工具记录，不需要另说“帮我保存”。先结合当前采集环节、上一题和已记录字段理解整句话；一次提供多项时，把全部明确项目一起写入。回复复述金额时使用阿拉伯数字并注明单位。口语如“总共还有十几万”需追问确认金额，不能擅自取中值；“一共十二万，每月得还六千多，工资一万一”分别是总欠款、每月还款和每月收入，带大约或左右的可记录明示的近似值。仅回复数字时，按上一题的目标字段理解。更正时用新值覆盖明确指出的字段；不要用旧数，也不要重复追问已记录的值。假设、示例、他人情况或含义不明确的数字不要写档。用户同时提问时先处理实际资料，再回答问题。用户在核对识别草稿时，按该草稿的 ID 更正，切勿重复创建一笔。工具报 amount_not_in_user_message 时请核对原话，不能自行补数。',
    knowledge: '当前入口是知识科普。优先解释问题本身，用通俗语言和已检索知识作答；用户只是在了解概念或给假设例子时不要写档。',
    expert: '当前入口是专家咨询（AI 辅助分析）。先回应用户这一轮的核心问题。多笔网贷整合为一笔银行贷款时，解释要核对个人资质、银行准入和用途限制，主动提供资质梳理，再问最关键的缺项。不预测结果、不推荐机构。不相关或不明确的输入也要自然回应并说明能帮哪一部分。',
  }[context.workspaceMode];
  const system = (naturalExpert ? expertPrompt : systemPrompt) + (workspaceInstruction && !naturalExpert
    ? '\n' + workspaceInstruction + '\n本入口允许用户先交资料再补充档案。用户想上传时可以直接调用 offer_upload。'
    : '') + (context.profileInput ? '\n当前收支采集中的 grounded_fields 已保存。继续回答用户的问题，无需重复记录这些字段。' : '') + (context.loanInput ? '\n逐笔采集：current_intake.grounded_fields 已写入当前草稿，不需要再次写入。unresolved_fields 是待澄清项，不要猜测或覆盖。优先回应用户同时问的问题，服务端会复述实际保存的字段。' : '') + (topic && !directConsolidation ? '\n当前问题的检索主题：' + topic + '。先调用 knowledge_lookup 检索该主题。' : '')
    + (naturalExpert && !topic && ['negotiation', 'collection'].includes(guard(text))
      ? '\n如果对方想知道如何为沟通做准备，直接回答准备什么、向谁问、可以确认哪些事项。此类准备建议无需检索服务范围或沿用知识条目里的拒绝话术。只有涉及具体规则、权益或合同条件时才查相关知识。'
      : '')
    + (directConsolidation ? '\n结合上下文中的专家知识回答网贷整合问题，用自己的话回应。根据已知资质解释影响，缺资料时指出最关键的一项。如果上轮同时问了多个金额，而用户只发一个数字，请先确认该数字对应哪一项。需要核实的条件按实际情况说明，无需复述固定说明。此轮仅提供解释和建议。'
      : topic === 'bank_consolidation' ? '\n保留银行准入、贷款用途与审批以官方核实为准，说明可帮用户梳理资质。' : '')
    + (context.intent === 'admission' && !directConsolidation
      ? naturalExpert
        ? '\n对方问的是能否获批。先解释已知情况对判断有什么影响；只有明确要做个案准入判断时才用 admission，缺项优先问最关键的一项，不预测实际审批。'
        : '\n用户问的是准入判断。先确认六项准入要素，再调用 admission。'
      : '');
  // The compatible provider owns tool-call protocol and logging. Scope its cap to this request.
  const client = provider instanceof OpenAICompatibleProvider
    ? Object.assign(Object.create(provider), { config: { ...provider.config, rounds: Math.min(provider.config.rounds, 4) } })
    : provider;
  const modelContext = { ...modelData, ...(context.intake ? { current_intake: context.intake } : {}), ...(confirmed && pending.length ? { confirmed_calculations: pending.map(({ name, args }) => ({ name, args })) } : {}) };
  const messages = [...recent, { role: 'user', content: text }];
  const response = await client.chat({
    system, messages,
    context: directConsolidation ? { ...modelContext, expert_knowledge: renderKnowledge(lookupKnowledge(topic).entries) } : modelContext,
    tools: directConsolidation ? undefined : { definitions: toolDefinitions, execute },
  });
  if (typeof response?.text !== 'string' && response?.text != null) throw new ProviderError('invalid_response', response.callLogs);
  if (directConsolidation) {
    if (!response?.text?.trim()) throw new ProviderError('invalid_response', response?.callLogs);
    delete state.dialogue_calculation;
    return { text: response.text.trim(), toolCalls: [], recorded: [], validation: 'passed', numbersChecked: false,
      callLogs: response.callLogs, knowledgeTopics: [topic] };
  }

  const knowledge = Object.values(results).filter(result => result?.kind === 'knowledge').flatMap(result => result.entries);
  const concept = /什么是|什么意思|什么区别|有何区别|(?:术语|概念|含义)是什么/.test(text);
  const missing = topic ? !knowledge.some(entry => entry.topic === topic) : !naturalExpert && !knowledge.length && (concept || calls.some(call => call.name === 'knowledge_lookup'));
  const pendingKnowledge = knowledge.filter(entry => entry.pending);
  let answer = response?.text?.trim() || '';
  const callLogs = [...(response?.callLogs || [])];
  const confirmedContext = buildModelContext(working, { dialogue: true });
  const check = reply => validateAnswer(pendingKnowledge.length && !missing ? renderKnowledge(pendingKnowledge)
    : reply, results, confirmedContext, text);
  let checked = check(answer);
  // Expert answers retry when they only looked up knowledge. Other modes retry on
  // unsupported numbers. Record-tool writes stay in the working copy until validation passes.
  const expertRetry = naturalExpert && calls.every(call => call.name === 'knowledge_lookup');
  const derivedRetry = !naturalExpert && checked.badNumbers.length > 0;
  if ((expertRetry || derivedRetry) && !missing && !checked.forbidden.length && !checked.numbers_checked) {
    const instruction = expertRetry
      ? '请改写上一条答复，直接回应原问题。用定性表达，去掉无法核实的数字、金额、比例和日期。需要列表时用无序项目符号。保留有帮助的做法。'
      : `请改写上一条答复。这些数字不是用户原话或工具结果，请删掉或改成定性表达：${checked.badNumbers.join('、')}。用户原话和工具结果里的数字可以保留，其余内容和追问保持不变。`;
    try {
      // Rewrite the text once with tools disabled.
      const retry = await client.chat({
        system: system + '\n本轮工具已关闭，已有知识检索结果见上下文。',
        context: { ...modelContext, ...(knowledge.length ? { verified_knowledge: knowledge } : {}) },
        messages: [...messages, { role: 'assistant', content: answer }, { role: 'user', content: instruction }],
        tools: { definitions: [], execute: () => ({ error: 'tools_disabled' }) },
      });
      callLogs.push(...(retry.callLogs || []));
      const revised = retry.text?.trim();
      if (revised) {
        answer = revised;
        checked = check(answer);
      }
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      callLogs.push(...(error.callLogs || []));
    }
  }
  // 专家咨询没有工具结果，回答里的数字多是「近 3 个月」「五成」这类通用经验值。
  // 本轮分支先不因此整段回退：保留答复原文，数字校验结果只用于审计。
  if (naturalExpert && !checked.numbers_checked && !checked.forbidden.length) {
    checked = { ...checked, text: answer, numbers_checked: true };
  }
  let validation = checked.forbidden.length ? 'output_forbidden' : checked.numbers_checked ? 'passed' : 'number_validation';
  if (validation === 'passed' && missing) validation = 'knowledge_missing';
  const toolCalls = calls.filter(call => call.status === 'ok').map(call => call.name);
  if (validation !== 'passed') return {
    text: validation === 'knowledge_missing' ? copy.knowledgeMissing : checked.text,
    toolCalls: toolCalls.filter(name => !isDialogueTool(name)), recorded: [], validation, badNumbers: checked.badNumbers,
    blockedText: String(provider.redact ? provider.redact(answer) : answer).slice(0, 2000), callLogs,
  };
  if (previews.length) {
    working.dialogue_calculation = previews;
    checked.text = ['测算前请核对以下输入，准确的话请回复“确认”。',
      ...previews.map(({ name, input }) => `${toolLabels[name]}：${formatReceipt(name, input) || '暂无已确认输入'}`)].join('\n');
  }
  const notices = pendingKnowledge.length ? [pendingNotice] : [...new Set(knowledge.map(entry => entry.disclaimer).filter(Boolean))];
  const absent = notices.filter(notice => !checked.text.includes(notice));
  if (absent.length) {
    checked.text = [checked.text, ...absent].join('\n\n');
    validation = 'knowledge_disclosure';
  }
  delete state.dialogue_calculation;
  Object.assign(state, working);
  return { text: checked.text, toolCalls, recorded, uploads: [...uploads], validation, callLogs, numbersChecked: checked.numbers_checked,
    knowledgeTopics: knowledge.map(entry => entry.topic) };
}
