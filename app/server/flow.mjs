import { appendEntry, ensureTimeline, captureTurn, currentTurn, contactView, userLabel } from './conversation.mjs';
import { numbers, validateAnswer } from './llm/numbers.mjs';
import { knowledgeTopic, lookupKnowledge, pendingNotice, renderKnowledge } from './llm/knowledge/index.mjs';
import { buildModelContext, createToolExecutor, standardToolDefinitions } from './llm/tools.mjs';
import { converse } from './llm/agent.mjs';
import { calculate } from './calc.mjs';
import { provider as defaultProvider, systemPrompt } from './llm/provider.mjs';
import { guard, guides, isQuestion } from './rules/index.mjs';
import { copy, labels, sources, types, quickQuestions } from './rules/config.mjs';

export const workspaceMode = value => ['debt', 'knowledge', 'expert'].includes(value) ? value : null;

const required = ['remaining_principal', 'monthly_payment', 'remaining_terms', 'due_day', 'overdue'];
const optional = ['original_principal', 'total_terms'];
const loanCollectionStages = ['describe', 'loan_fields', 'loan_optional', 'loan_confirm'];
const quickKeys = quickQuestions.map(question => question.key);
const quickLabels = { total_debt: '总欠款', monthly_payment: '每月还款', monthly_income: '月收入' };
const missingQuick = state => quickKeys.find(key => rawValue(state.quick[key]) == null);
const rawValue = field => field && typeof field === 'object' ? field.value : field;
const standardPrompt = systemPrompt.split(/\r?\n## 对话模式（仅当启用时生效）/)[0];
const savedLoans = state => state.loans.filter(loan => loan.status !== 'draft');
const retryAnalysis = '暂时无法完成分析，你可以补充关键信息或换个问法。';
const releaseFallback = new Map([
  [copy.handoff, retryAnalysis],
  [copy.fallback, retryAnalysis],
  [copy.knowledgeMissing, '暂时无法准确解释这个问题，你可以换个问法。'],
  [copy.cannotHelp, '我可以帮你整理债务和测算成本。具体产品及借款办理，请向机构的官方渠道核实。'],
  ['这个问题我请同事帮你看看', retryAnalysis],
]);

export function newState(id, now, channel = 'local') {
  return { user_id: id, created_at: now, channel, version: 'stage1-v1.1', consent: null, stage: 'quick', quick: {}, profile: {}, loans: [], drafts: [], credit_summary: null, creditDraft: null, uploads: [], messages: [], timeline: [], events: [], guideClicked: [], guideLogs: [], contacts: [], detailed: false, layer4: false, no_other_loans: false, skipped: [], unresolvedAccounts: false, fallbackCount: 0, receipts: {} };
}

export function addEvent(state, name, props, now) {
  state.events.push({ user_id: state.user_id, name, props: props || {}, at: now });
}

function message(state, text, now, extra = {}) {
  if (state.site?.product_release) {
    if (text === copy.mockHandoff) {
      text = state.site.contact_available ? '你可以通过下方联系方式联系服务方。' : retryAnalysis;
    } else if (!state.site.contact_available) {
      text = releaseFallback.get(text) ?? text;
    }
  }
  ensureTimeline(state);
  const numeric = numbers(text);
  const basis = !extra.knowledge_topics?.length && extra.tool_calls?.length && (numeric.arabic.length || numeric.chinese.length) ? {
    layer: state.detailed ? '逐笔资料' : '快速档案',
    sources: [...new Set([...Object.values(state.quick), ...state.loans.flatMap(loan => required.map(key => loan[key]))].map(field => sources[field?.source]).filter(Boolean))],
    precision: '按已确认字段保留明确、大概与未知', calls: extra.tool_calls,
  } : undefined;
  const item = { message_id: `message-${state.messages.length}`, role: 'assistant', text, at: now, intent: 'flow', tool_calls: [], numbers_checked: true, ...extra, basis };
  state.messages.push(item);
  if (extra.intent !== 'pressure') appendEntry(state, { kind: 'message', ...item });
}

export function consentState(input, data, now, dialogue = false) {
  if (data.privacy !== true || data.sensitive !== true) throw new Error('请分别确认隐私政策与敏感个人信息处理同意');
  const state = structuredClone(input);
  if (!state.consent) {
    state.consent = { version: state.site?.privacy_version || 'v1.1-stage1', privacy_at: now, sensitive_consent_at: now };
    addEvent(state, 'consent_accept', { version: state.consent.version }, now);
    if (dialogue) state.stage = 'free';
    if (!workspaceMode(data.workspace)) {
      message(state, dialogue ? '你想先聊什么？可以告诉我目前的还款情况，也可以直接问一个问题。' : copy.opening, now);
      captureTurn(state, now);
    }
  }
  return state;
}

function taskStart(state, now) {
  if (!state.events.some(event => event.name === 'task_start')) addEvent(state, 'task_start', { channel: state.channel }, now);
}

export function showContact(state, reason, now) {
  if (state.layer4) return false;
  if (state.site?.product_release && !state.site.contact_available) return false;
  if (reason === 'report' && state.contacts.some(contact => contact.shown_reason === 'report')) return false;
  state.contacts.push({ user_id: state.user_id, contact_code: state.user_id, shown_at: now, shown_reason: reason, clicked_at: null, contacted_at: null, method: 'placeholder' });
  addEvent(state, 'contact_shown', { method: 'placeholder', shown_reason: reason }, now);
  ensureTimeline(state);
  if (reason !== 'my_data') appendEntry(state, { kind: 'contact', at: now, data: contactView(state) });
  return true;
}

function showGuides(state, now, dataQuestions = [], followup = false) {
  state.options = guides(state, dataQuestions, followup);
  const questions = state.options.filter(option => option.action === 'guide').map(option => option.label);
  const tier = state.detailTier || state.quickTier;
  const tier_type = state.detailed ? 'detail' : 'quick';
  state.guideLogs.push({ user_id: state.user_id, tier_type, tier, questions_shown: questions, at: now });
  addEvent(state, 'guide_shown', { tier_type, tier, questions }, now);
  appendEntry(state, { kind: 'guides', at: now, labels: questions });
}

function nextDraft(state) {
  state.skipped = [];
  state.optionalAsked = false;
  state.stage = state.drafts.length ? 'loan_fields' : 'sources';
  settleDraft(state);
}

function settleDraft(state) {
  const draft = state.drafts[0];
  if (!draft || state.stage !== 'loan_fields') return;
  const next = required.find(key => rawValue(draft[key]) == null && !state.skipped.includes(key));
  if (next) state.field = next;
  else if (!state.optionalAsked && draft.origin === 'chat' && optional.some(key => rawValue(draft[key]) == null)) {
    state.stage = 'loan_optional';
    state.optionalAsked = true;
  } else {
    state.stage = 'loan_confirm';
    state.field = null;
  }
}

function draftFromFields(fields, id, origin = 'chat') {
  const type = rawValue(fields.type) || 'other';
  const draft = { loan_id: id, status: 'draft', display_name: types[type], type: fields.type || { value: type, source: origin === 'chat' ? 'chat' : 'manual', precision: '中' }, origin };
  for (const key of [...required, ...optional]) draft[key] = fields[key] || { value: null, source: origin, precision: '未知' };
  return draft;
}

export function recognitionDrafts(state, recognition, context) {
  const source = recognition.doc_type === 'statement' ? 'statement_image' : 'plan_image';
  if (recognition.doc_type !== 'quote') state.quoteDraft = null;
  state.drafts.push(...recognition.loans.map((loan, index) => {
    const fields = {};
    for (const key of [...required, ...optional, 'type']) fields[key] = { value: loan[key] ?? null, source, precision: loan[key] == null ? '未知' : loan.uncertain_fields?.includes(key) ? '中' : '高' };
    return { ...draftFromFields(fields, `${context.id}-${index}`, source), upload_id: context.upload_id };
  }));
  if (recognition.credit_summary) {
    state.creditDraft = recognition.credit_summary;
    delete state.creditReview;
    state.stage = 'credit_confirm';
  } else if (recognition.doc_type === 'quote') {
    state.quoteDraft = recognition.quote;
    state.stage = 'free';
  } else {
    nextDraft(state);
  }
}

async function pressure(state, now, calc) {
  const result = await calc('quick_pressure', { ...state.quick, essential_expense: state.profile.essential_expense });
  state.pressure = result;
  state.quickTier = result.quick_tier;
  state.quick.pressure_points = result.pressure_points;
  state.quick.created_at = now;
  state.profile.monthly_income = state.quick.monthly_income;
  state.stage = 'choice';
  addEvent(state, 'quick_profile_complete', { fields: quickKeys.map(key => ({ key, source: state.quick[key].source, precision: state.quick[key].precision })) }, now);
  addEvent(state, 'pressure_shown', { pressure_points: result.pressure_points, quick_tier: result.quick_tier }, now);
  if (!state.firstResultAt) {
    state.firstResultAt = now;
    addEvent(state, 'first_result_shown', {}, now);
  }
  message(state, '你的压力主要在这里', now, { intent: 'pressure', tool_calls: ['quick_pressure'] });
  appendEntry(state, { kind: 'pressure', at: now, data: { display: result.display, pressure_points: result.pressure_points } });
}

async function finishReport(state, now, calc) {
  const loans = savedLoans(state);
  const payload = { loans, ...state.profile, today: state.today };
  const [sum, order, calendar, details] = await Promise.all([
    calc('summary', payload), calc('order', payload), calc('calendar', payload), calc('guide_data', payload),
  ]);
  const differences = await calc('discrepancy', { quick: state.quick, summary: sum });
  if (differences.differences.length && !state.differenceChoice) {
    state.differences = differences.differences;
    state.stage = 'difference';
    message(state, differences.differences.map(item => item.display).join('\n'), now, { tool_calls: ['discrepancy'] });
    return;
  }
  const selected = state.differenceChoice === 'quick' ? state.quick : { total_debt: sum.total_debt ?? state.quick.total_debt, monthly_payment: sum.monthly_payment ?? state.quick.monthly_payment, monthly_income: state.profile.monthly_income };
  const tier = await calc('detail_tier', { ...selected, monthly_income: state.profile.monthly_income, essential_expense: state.profile.essential_expense, loans, credit_summary: state.credit_summary });
  state.detailTier = tier.detail_tier || state.quickTier;
  state.detailed = true;
  state.stage = 'free';
  state.differences = null;
  state.report = { summary: sum, order, calendar, highest: details.highest, loan_rates: loans.map((loan, index) => ({ name: loan.display_name, display: order.rates?.[index]?.display || '信息不足' })), basisChoice: state.differenceChoice || 'detail' };
  const progress = await calc('progress', { ...state, loans, unresolved_accounts: state.unresolvedAccounts });
  if (progress.list_complete && !state.events.some(event => event.name === 'list_complete')) addEvent(state, 'list_complete', { loan_count: sum.loan_count, human_assisted: loans.some(loan => required.some(key => loan[key]?.source === 'human')) }, now);
  message(state, '我帮你理了一下。详细报告已生成，缺失的项目会标为未知。', now, { intent: 'report', tool_calls: ['summary', 'loan_rate', 'order', 'calendar', 'detail_tier', 'progress'] });
  appendEntry(state, { kind: 'report', at: now, data: state.report });
  addEvent(state, 'report_shown', {}, now);
  showGuides(state, now, details.questions);
  showContact(state, 'report', now);
}

export async function refreshReport(state, now, calc = calculate) {
  if (!savedLoans(state).length) {
    state.report = null;
    state.detailed = false;
    state.stage = 'sources';
    return;
  }
  await finishReport(state, now, calc);
}

async function answerQuestion(state, text, prompted, now, calc, provider, intent = 'question', collectionPrompt = '') {
  addEvent(state, 'user_question', { text: prompted ? text : state.messages.findLast(item => item.role === 'user')?.text || text, prompted, after_result: Boolean(state.firstResultAt), substantive: intent === 'admission' || isQuestion(text), intent }, now);
  const explanation = /什么是置换|置换.*怎么回事/.test(text);
  const topic = knowledgeTopic(text);
  if (/催收/.test(text)) {
    message(state, copy.collection, now, { intent: 'collection' });
    showGuides(state, now, [], true);
    return;
  }
  if (!collectionPrompt && !topic && /报价|日息|月息|算算置换/.test(text) && !/什么是/.test(text)) {
    state.navigate = /报价|日息|月息/.test(text) ? 'quote' : 'refi';
    if (/日息|月息/.test(text)) state.quoteDraft = await calc('quote_text', { text });
    message(state, '请核对表单中的计息方式和费用，填写后再计算。', now);
    return;
  }
  const needsDetails = /先还|每笔|年化最高|多久|多还|还完|规划|下个月|还款日/.test(text);
  if (!collectionPrompt && intent !== 'admission' && !topic && !state.detailed && needsDetails && !/什么是/.test(text)) {
    message(state, copy.needDetails, now, { intent: 'need_details' });
    showGuides(state, now, [], true);
    return;
  }
  const results = { pressure: state.pressure };
  if (results.pressure) { results.pressure = structuredClone(results.pressure); delete results.pressure.quick_tier; }
  if (state.detailed) {
    const payload = { loans: savedLoans(state), ...state.profile, today: state.today };
    results.order = await calc('order', payload);
    results.rates = results.order.rates;
    results.calendar = await calc('calendar', payload);
  }
  const context = buildModelContext(state);
  const recent = state.messages.filter(item => item.role === 'assistant' && item.intent === 'qa' && item.original_question).slice(-4)
    .flatMap(item => [{ role: 'user', content: item.original_question.slice(0, 800) }, { role: 'assistant', content: item.text.slice(0, 800) }]);
  let response;
  try {
    let system = topic ? standardPrompt + '\n当前问题的检索主题：' + topic + '。先调用 knowledge_lookup 检索该主题。' : standardPrompt;
    if (intent === 'admission') system += '\n用户问的是准入判断。先确认六项准入要素，再调用 admission。';
    if (collectionPrompt) system += '\n当前在逐笔采集资料。请先简短回应用户刚说的话，服务端会接着补上这句追问，无需重复：' + collectionPrompt;
    response = await provider.chat({ system, context, messages: [...recent, { role: 'user', content: text }], tools: { result: results, definitions: standardToolDefinitions, execute: createToolExecutor(state, calc) } });
  } catch (error) {
    const reason = ['timeout', 'http_error', 'network_error', 'invalid_json', 'invalid_response', 'tool_round_limit', 'tool_error', 'secret_output', 'not_configured'].includes(error.reason) ? error.reason : 'provider_error';
    for (const log of error.callLogs || []) addEvent(state, 'model_call', { ...log, success: false, validation: reason }, now);
    message(state, '这个问题我请同事帮你看看', now, { intent: 'model_failure', fallback_to_human: true, failure_reason: reason });
    showGuides(state, now, [], true);
    state.options.unshift({ action: 'handoff', label: '转人工' });
    state.optionOverride = true;
    addEvent(state, 'human_handoff', { reason: 'model_' + reason }, now);
    return;
  }
  const toolResults = { ...results, ...response.results };
  const knowledge = Object.values(toolResults).filter(result => result?.kind === 'knowledge').flatMap(result => result.entries);
  const concept = /什么是|什么意思|什么区别|有何区别|(?:术语|概念|含义)是什么/.test(text);
  const missing = topic ? !knowledge.some(entry => entry.topic === topic) : !knowledge.length && (concept || response.toolCalls?.some(call => call.name === 'knowledge_lookup'));
  const pending = knowledge.filter(entry => entry.pending);
  const checked = validateAnswer(pending.length && !missing ? renderKnowledge(pending) : response.text, toolResults, context, text);
  let validation = checked.forbidden.length ? 'output_forbidden' : checked.numbers_checked ? 'passed' : 'number_validation';
  if (checked.numbers_checked && missing) {
    checked.text = copy.knowledgeMissing;
    checked.numbers_checked = false;
    validation = 'knowledge_missing';
  } else if (checked.numbers_checked) {
    const notices = pending.length ? [pendingNotice] : [...new Set(knowledge.map(entry => entry.disclaimer).filter(Boolean))];
    const absent = notices.filter(notice => !checked.text.includes(notice));
    if (absent.length) {
      checked.text = [checked.text, ...absent].join('\n\n');
      validation = 'knowledge_disclosure';
    }
  }
  const computed = ['quick_pressure', ...(state.detailed ? ['order', 'calendar'] : [])];
  const calls = [...new Set([...computed, ...(response.toolCalls || []).filter(call => call.status === 'ok').map(call => call.name)])];
  for (const log of response.callLogs || [{ kind: 'qa', model: 'mock', duration_ms: 0, input_tokens: null, output_tokens: null, tool_calls: [] }]) addEvent(state, 'model_call', { ...log, success: log.success !== false && checked.numbers_checked, validation }, now);
  message(state, checked.text, now, { intent: 'qa', numbers_checked: checked.numbers_checked, tool_calls: calls, knowledge_topics: knowledge.map(entry => entry.topic), original_question: text, blocked_text: checked.numbers_checked ? undefined : (provider.redact ? provider.redact(response.text) : response.text).slice(0, 2000), bad_numbers: checked.badNumbers.length ? checked.badNumbers : undefined, validation });
  if (explanation && checked.numbers_checked && !response.lowConfidence) state.explanationSeen = true;
  state.fallbackCount = response.lowConfidence || !checked.numbers_checked ? state.fallbackCount + 1 : 0;
  if (!collectionPrompt || !checked.numbers_checked || state.fallbackCount >= 2) showGuides(state, now, [], true);
  if (!checked.numbers_checked) {
    state.options.unshift({ action: 'handoff', label: '转人工' });
    state.optionOverride = true;
    addEvent(state, 'human_handoff', { reason: validation }, now);
    return;
  }
  if (state.fallbackCount >= 2) {
    message(state, copy.handoff, now, { fallback_to_human: true });
    message(state, copy.mockHandoff, now);
    state.options.unshift({ action: 'handoff', label: '转人工' });
    addEvent(state, 'human_handoff', { reason: 'fallback' }, now);
  }
}

async function quickReceipt(state, keys, calc) {
  const fields = Object.fromEntries(keys.map(key => [key, state.quick[key]]));
  const { display } = await calc('presentation', { fields });
  const items = keys.map(key => quickLabels[key] + (fields[key].precision === '中' ? '约 ' : ' ') + display[key]);
  return '已记录：' + items.join('、') + '。';
}

async function answerDialogue(state, text, { provider, calc, now, context, prompted = false }) {
  if (!context.keepStage) state.stage = 'free';
  state.options = [];
  const consolidation = context.workspaceMode && knowledgeTopic(text) === 'bank_consolidation';
  const fallback = consolidation ? renderKnowledge(lookupKnowledge('bank_consolidation').entries) : null;
  if (isQuestion(text) || context.intent === 'admission') addEvent(state, 'user_question', {
    text, prompted, after_result: Boolean(state.firstResultAt), substantive: true, intent: context.intent || 'question',
  }, now);
  let result;
  try {
    result = await converse(state, text, { provider, calc, now, context });
  } catch (error) {
    const reason = ['timeout', 'http_error', 'network_error', 'invalid_json', 'invalid_response', 'tool_round_limit', 'tool_error', 'secret_output', 'not_configured'].includes(error.reason) ? error.reason : 'provider_error';
    for (const log of error.callLogs || []) addEvent(state, 'model_call', { ...log, success: false, validation: reason }, now);
    if (!context.quietIntake) message(state, fallback || (context.workspaceMode
      ? '这一轮暂时无法完成分析。你可以重发问题，或补充最想确认的事项和相关资料。'
      : '这个问题我请同事帮你看看'), now, {
      intent: 'model_failure', fallback_to_human: true, failure_reason: reason,
      knowledge_topics: fallback ? ['bank_consolidation'] : undefined,
    });
    state.options = [{ action: 'handoff', label: '转人工' }];
    addEvent(state, 'human_handoff', { reason: 'model_' + reason }, now);
    return;
  }
  const passed = result.validation === 'passed' || result.validation === 'knowledge_disclosure';
  for (const log of result.callLogs || [{ kind: 'qa', model: 'mock', duration_ms: 0, input_tokens: null, output_tokens: null, tool_calls: [] }]) {
    addEvent(state, 'model_call', { ...log, success: log.success !== false && passed, validation: result.validation }, now);
  }
  if (result.recorded.length) taskStart(state, now);
  for (const record of result.recorded.filter(item => item.name === 'confirm_loan')) {
    addEvent(state, 'loan_confirm', { loan_id: record.loan_id, source: ['chat'], corrected_fields: [], human_assisted: false }, now);
  }
  let reply = !passed && fallback ? fallback : result.text;
  const quickWritten = [...new Set(result.recorded.flatMap(item => item.name === 'record_quick'
    ? item.fields : item.name === 'record_profile' && item.fields.includes('monthly_income') ? ['monthly_income'] : []))];
  if (context.workspaceMode === 'debt' && quickWritten.length) {
    const receipt = await quickReceipt(state, quickWritten, calc);
    const next = missingQuick(state);
    state.quick_follow_up = !isQuestion(text) && next ? next : null;
    if (isQuestion(text) && reply) reply = receipt + '\n\n' + reply;
    else if (next) reply = receipt + '\n\n接下来想确认：' + quickLabels[next] + '大概是多少？';
    else reply = receipt + '\n\n你可以继续补充每笔借款，或告诉我想先分析什么。';
  }
  if (!context.loanInput && context.intake?.draft_id && result.recorded.some(item => item.name === 'record_loan' && item.loan_id === context.intake.draft_id)) {
    if (state.stage === 'loan_optional') state.stage = 'loan_confirm';
    settleDraft(state);
  }
  if (reply && (!context.quietIntake || quickWritten.length)) message(state, reply, now, {
    intent: 'dialogue', original_question: text, tool_calls: result.toolCalls, numbers_checked: result.numbersChecked ?? passed,
    blocked_text: result.blockedText, validation: result.validation, knowledge_topics: result.knowledgeTopics,
    bad_numbers: result.badNumbers?.length ? result.badNumbers : undefined,
  });
  if (context.intake?.stage === 'expense' && result.recorded.some(item => item.name === 'record_profile' && item.fields.includes('essential_expense'))) {
    await finishReport(state, now, calc);
  }
  if (!passed) {
    state.options = [{ action: 'handoff', label: '转人工' }];
    addEvent(state, 'human_handoff', { reason: result.validation }, now);
  }
  for (const kind of result.uploads || []) {
    state.options.push(kind === 'credit' ? { action: 'upload_credit', label: '上传征信报告' } : { action: 'upload_plan', label: '上传还款计划截图' });
  }
}

const loanInputKeys = ['type', ...required, ...optional];

async function resolveLoanIntake(state, text, { provider, calc, now, context, dialogue }) {
  if (/^(?:我)?(?:先不(?:填|录|补|说)|稍后再|等会再|暂停)/.test(text)) {
    message(state, '可以，已有的草稿会保留。准备好后发消息就能接着录。', now);
    return state;
  }
  const pending = state.loan_intake_clarification?.loanId === state.drafts[0]?.loan_id
    ? state.loan_intake_clarification : null;
  const expected = pending?.field || state.field;
  const parsed = await calc('extract', { text, workspace_loan: true, expected_field: expected || null });
  const initialStage = state.stage;
  const before = structuredClone(state.drafts[0]);
  const fields = parsed.fields;
  const termChoice = pending?.field === 'terms' ? parsed.term_choice : null;
  if (termChoice && pending.candidate) {
    fields[termChoice] = pending.candidate;
    parsed.evidence[termChoice] = [pending.candidate.value];
  }
  const captured = Object.keys(fields);
  const unresolved = Object.entries(parsed.unresolved);
  if (captured.length) {
    if (!state.drafts.length) state.drafts.push(draftFromFields(fields, context.id));
    const draft = state.drafts[0];
    for (const key of captured) draft[key] = fields[key];
    if (fields.type) draft.display_name = types[fields.type.value];
  }

  const question = isQuestion(text) || Boolean(knowledgeTopic(text));
  const firstReply = state.messages.length;
  if (dialogue) {
    const intake = { stage: initialStage, field: termChoice || expected, prompt: currentTurn(state).prompt || null,
      draft_id: state.drafts[0]?.loan_id || null, grounded_fields: parsed.fields, unresolved_fields: parsed.unresolved };
    const quietIntake = !question && (Boolean(termChoice) || captured.length > 0 || unresolved.length > 0);
    await answerDialogue(state, text, { provider, calc, now, context: { ...context, intake, loanInput: parsed, keepStage: true, quietIntake } });
  } else if (question || (!termChoice && !captured.length && !unresolved.length)) {
    await answerQuestion(state, text, false, now, calc, provider, 'question', currentTurn(state).prompt);
  }

  const draft = state.drafts[0];
  const updated = draft ? loanInputKeys.filter(key => fields[key] || !Object.is(rawValue(draft[key]), rawValue(before?.[key]))) : [];
  // Empty placeholder fields on a new draft do not count as writes.
  const saved = updated.filter(key => rawValue(draft[key]) != null);
  if (saved.length) {
    if (initialStage === 'loan_confirm') {
      draft.corrected_fields = [...new Set([...(draft.corrected_fields || []), ...saved])];
    }
    if (initialStage === 'describe') state.stage = 'loan_fields';
    if (initialStage === 'loan_optional' && optional.some(key => saved.includes(key))) state.stage = 'loan_confirm';
    settleDraft(state);

    const { display } = await calc('presentation', { fields: draft });
    const items = saved.map(key => key === 'type' ? '类型 ' + draft.display_name
      : labels[key] + (draft[key]?.precision === '中' ? '约 ' : ' ') + display[key]);
    message(state, '这笔草稿已更新：' + items.join('、') + '。', now, { intent: 'loan_intake_receipt' });
  }
  const clarified = saved.includes(pending?.field)
    || (pending?.field === 'terms' && saved.some(key => key === 'remaining_terms' || key === 'total_terms'))
    || (pending?.field === 'amount' && saved.some(key => typeof rawValue(draft[key]) === 'number'));
  if (clarified) delete state.loan_intake_clarification;
  if (termChoice && !saved.includes(termChoice)) {
    const prompt = termChoice === 'remaining_terms' ? '这笔借款还剩多少期？' : '这笔借款原来一共分了多少期？';
    state.loan_intake_clarification = { loanId: draft.loan_id, field: termChoice, prompt };
    message(state, prompt, now, { intent: 'loan_intake_clarification' });
  } else if (unresolved.length) {
    const [key, reason] = unresolved[0];
    const clarification = labels[key] ? labels[key] + '：' + reason : reason;
    const prompt = '这项待确认。' + clarification + '。';
    if (draft && (loanInputKeys.includes(key) || key === 'terms' || key === 'amount')) {
      const candidate = key === 'terms' ? parsed.term_candidate : null;
      state.loan_intake_clarification = { loanId: draft.loan_id, field: key, prompt, ...(candidate ? { candidate } : {}) };
    }
    message(state, prompt, now, { intent: 'loan_intake_clarification' });
  } else if (draft && !saved.length && !question && !parsed.nonfactual
    && !state.messages.slice(firstReply).some(item => item.role === 'assistant')) {
    const prompt = currentTurn(state).prompt;
    message(state, '这句话里还没有可写入当前草稿的信息。' + (prompt ? ' ' + prompt : ''), now, { intent: 'loan_intake_clarification' });
  }
  return state;
}

// A deterministic asynchronous reducer. Time, identifiers, calculator and
// provider are injected. Persistence and HTTP are owned by the caller.
export async function transition(input, request, context) {
  const mode = workspaceMode(request.workspace);
  const state = await reduce(input, request, { ...context, workspaceMode: mode });
  const intent = guard(String(request.text || '').trim());
  const openQuestion = (mode === 'knowledge' || mode === 'expert') && (!request.action || request.action === 'text');
  if (!openQuestion && (!intent || intent === 'admission') && request.action !== 'handoff') captureTurn(state, context.now);
  if (mode && !state.crisis) {
    const turn = state.timeline.slice(input.timeline?.length ?? 0);
    const user = turn.find(entry => entry.role === 'user');
    if (user && !turn.some(entry => entry.role === 'assistant' || !['message', 'guides'].includes(entry.kind))) {
      const { prompt } = currentTurn(state);
      message(state, prompt || '我收到了。可以继续补充情况，或告诉我你最想确认的问题。', context.now);
    }
  }
  return state;
}

async function reduce(input, request, context) {
  const state = structuredClone(input);
  ensureTimeline(state);
  const calc = context.calculate || calculate;
  const provider = context.provider || defaultProvider;
  const now = context.now;
  const text = String(request.text || '').trim();
  const action = request.action || '';
  const dialogue = context.dialogue === true;
  const mode = context.workspaceMode;
  const consultation = mode === 'knowledge' || mode === 'expert';
  const naturalExpert = mode === 'expert' && provider.mode === 'openai-compatible' && (!action || action === 'text');
  state.today = context.today;
  state.navigate = null;
  state.cannotHelp = false;
  if (!state.consent) throw new Error('请先完成隐私同意');
  const echo = userLabel(state, request);
  state.optionOverride = false;
  if (echo) {
    const item = { message_id: `message-${state.messages.length}`, role: 'user', text: echo, at: now };
    state.messages.push(item);
    appendEntry(state, { kind: 'message', ...item });
  }
  const matchedIntent = guard(text);
  const intent = naturalExpert && ['negotiation', 'collection'].includes(matchedIntent) ? null : matchedIntent;
  if (dialogue && ((intent && intent !== 'admission') || (action && action !== 'text'))) delete state.dialogue_calculation;
  if (intent && intent !== 'crisis' && intent !== 'admission') addEvent(state, 'user_question', { text: request.text, prompted: false, after_result: Boolean(state.firstResultAt), substantive: true, intent }, now);
  if (intent === 'crisis') {
    state.crisis = true;
    state.paused = true;
    state.layer4 = true;
    state.tierCandidate = 4;
    state.options = [];
    state.contacts = [];
    addEvent(state, 'crisis_trigger', { source: '对话' }, now);
    addEvent(state, 'human_handoff', { reason: 'crisis_pending_local_review' }, now);
    message(state, copy.crisis, now, { intent: 'crisis' });
    return state;
  }
  if (action === 'crisis_return') {
    state.crisis = false;
    state.paused = true;
    state.options = [];
    message(state, '准备好时你可以主动发消息，我们再继续。', now);
    return state;
  }
  if (state.crisis || state.paused && !text) return state;
  if (text) state.paused = false;
  if (intent === 'legal') {
    state.optionOverride = true;
    state.layer4 = true;
    state.tierCandidate = 4;
    state.contacts = [];
    message(state, copy.legal, now, { intent });
    state.options = [{ action: 'continue', label: '继续用工具理清债务' }];
    return state;
  }
  if (['negotiation', 'paidAgent', 'thirdParty', 'collection'].includes(intent)) {
    const suffix = intent === 'negotiation' && text.includes('停息挂账') ? '\n' + copy.stopInterest : '';
    message(state, copy[intent] + suffix, now, { intent });
    showGuides(state, now, [], true);
    return state;
  }
  if (intent === 'fraud') {
    message(state, copy.fraud, now, { intent });
    return state;
  }
  if (['product', 'agent', 'promise'].includes(intent)) {
    state.cannotHelp = true;
    state.handoffFrom = 'cannot_help';
    message(state, copy.cannotHelp, now, { intent: 'cannot_help' });
    state.options = [{ action: 'handoff', label: '转人工' }, { action: 'continue', label: '继续问别的问题' }];
    addEvent(state, 'cannot_help_shown', { trigger_type: intent }, now);
    return state;
  }
  if (dialogue && !naturalExpert && /催收/.test(text) && !intent) {
    delete state.dialogue_calculation;
    addEvent(state, 'user_question', { text, prompted: false, after_result: Boolean(state.firstResultAt), substantive: true, intent: 'collection' }, now);
    message(state, copy.collection, now, { intent: 'collection' });
    showGuides(state, now, [], true);
    return state;
  }
  if (action === 'handoff') {
    state.optionOverride = true;
    addEvent(state, 'handoff_click', { from: state.handoffFrom || 'other' }, now);
    addEvent(state, 'human_handoff', { reason: state.handoffFrom || 'other' }, now);
    if (state.layer4) message(state, copy.legal, now);
    else {
      message(state, copy.mockHandoff, now);
      showContact(state, 'handoff', now);
    }
    state.options = [{ action: 'continue', label: '继续问别的问题' }];
    return state;
  }
  if (action === 'continue') {
    if (state.stage === 'free') showGuides(state, now);
    else message(state, '我们接着来。', now);
    return state;
  }
  if (action === 'detail') {
    addEvent(state, 'detail_choice', { choice: 'detail' }, now);
    state.stage = 'sources';
    state.options = [];
    return state;
  }
  if (action === 'skip_details') {
    addEvent(state, 'detail_choice', { choice: 'skip' }, now);
    state.stage = 'free';
    showGuides(state, now);
    return state;
  }
  if (action === 'guide') {
    const option = (state.options || []).find(option => option.action === 'guide' && option.text === text);
    if (!option) throw new Error('这个引导问题已更新，请使用当前问题');
    state.guideClicked.push(text);
    state.guideLogs.push({ tier_type: state.detailed ? 'detail' : 'quick', tier: state.detailTier || state.quickTier, question_clicked: text, at: now });
    addEvent(state, 'guide_click', { tier_type: state.detailed ? 'detail' : 'quick', tier: state.detailTier || state.quickTier, question: text }, now);
    if (dialogue) await answerDialogue(state, text, { provider, calc, now, context: { ...context, intent }, prompted: true });
    else await answerQuestion(state, text, true, now, calc, provider);
    return state;
  }
  if (action === 'manual') {
    state.stage = 'describe';
    state.options = [];
    return state;
  }
  if (action === 'confirm_credit') {
    if (!state.creditDraft) throw new Error('没有待确认的征信摘要');
    const selected = (Array.isArray(request.selected) ? request.selected : [])
      .filter(key => !state.creditReview || key !== 'open_accounts' || state.creditDraft.open_accounts?.length > 0);
    if (state.creditReview && !selected.some(key => Object.hasOwn(state.creditDraft, key))) {
      message(state, '请勾选已和原报告核对的字段，或选“先不保存”。', now);
      return state;
    }
    delete state.creditReview;
    state.credit_summary = {};
    for (const key of Object.keys(state.creditDraft)) if (selected.includes(key)) state.credit_summary[key] = { value: state.creditDraft[key], source: 'report', precision: state.creditDraft[key] == null ? '未知' : '高', confirmed_at: now };
    const accounts = state.credit_summary.open_accounts?.value || [];
    state.creditDraft = null; // unselected fields are discarded
    const aligned = await calc('align_accounts', { loans: savedLoans(state), accounts });
    message(state, aligned.display, now, { tool_calls: ['align_accounts'] });
    for (const [index, account] of aligned.unmatched.entries()) {
      const fields = { type: { value: account.type, source: 'report', precision: '高' }, remaining_principal: { value: account.remaining_principal, source: 'report', precision: account.remaining_principal == null ? '未知' : '高' } };
      if (rawValue(state.credit_summary.current_overdue) === false) fields.overdue = { value: false, source: 'report', precision: '高' };
      state.drafts.push(draftFromFields(fields, `${context.id}-account-${index}`, 'report'));
    }
    nextDraft(state);
    return state;
  }
  if (action === 'skip_credit') {
    state.creditDraft = null;
    delete state.creditReview;
    state.stage = 'sources';
    return state;
  }
  if (action === 'done' || !dialogue && (text === '没有其他借款' || text === '没有了')) {
    if (state.drafts.length) {
      message(state, '还有待核对的草稿，请先确认或跳过。', now);
      return state;
    }
    state.no_other_loans = true;
    state.stage = 'expense';
    return state;
  }
  if (action === 'difference_quick' || action === 'difference_detail') {
    if (state.stage !== 'difference') throw new Error('当前无需选择合计依据');
    state.differenceChoice = action === 'difference_quick' ? 'quick' : 'detail';
    await finishReport(state, now, calc);
    return state;
  }
  const confirmIntakeDraft = mode === 'debt' && state.stage === 'loan_confirm' && state.drafts.length && /^(?:对的?|没错|确认|确认无误)[。！!]*$/.test(text);
  if (action === 'confirm_loan' || confirmIntakeDraft || text === '对的' && (!dialogue || state.stage === 'loan_confirm' && state.drafts.length)) {
    if (state.stage !== 'loan_confirm' || !state.drafts[0]) throw new Error('请先核对当前草稿');
    const loan = state.drafts.shift();
    if (state.loan_intake_clarification?.loanId === loan.loan_id) delete state.loan_intake_clarification;
    const upload = state.uploads.find(upload => upload.upload_id === loan.upload_id);
    if (upload) upload.fields_corrected = (loan.corrected_fields || []).length;
    for (const key of [...required, ...optional, 'type']) if (loan[key]) loan[key].confirmed_at = now;
    loan.status = 'confirmed';
    const index = state.loans.findIndex(item => item.loan_id === loan.loan_id);
    if (index >= 0) state.loans[index] = loan;
    else state.loans.push(loan);
    state.no_other_loans = false;
    state.detailed = false;
    state.report = null;
    state.differenceChoice = null;
    addEvent(state, 'loan_confirm', { source: required.map(key => loan[key].source), corrected_fields: loan.corrected_fields || [], human_assisted: required.some(key => loan[key].source === 'human') }, now);
    const rate = await calc('loan_rate', { loan });
    message(state, `这笔已确认。真实年化 ${rate.display}`, now, { tool_calls: ['loan_rate'] });
    nextDraft(state);
    return state;
  }
  if (action === 'skip_loan' || text === '这笔已经还清了' && (!dialogue || state.drafts.length)) {
    if (state.drafts[0]?.origin === 'report' && text !== '这笔已经还清了') state.unresolvedAccounts = true;
    const skipped = state.drafts.shift();
    if (state.loan_intake_clarification?.loanId === skipped?.loan_id) delete state.loan_intake_clarification;
    state.no_other_loans = false;
    nextDraft(state);
    return state;
  }
  if (action === 'skip_expense') {
    state.profile.essential_expense = { value: null, source: 'chat', precision: '未知' };
    await finishReport(state, now, calc);
    return state;
  }
  const naturalDebtInput = mode === 'debt' && text && (!action || action === 'text');
  const inDraft = state.drafts.length && loanCollectionStages.includes(state.stage);
  const skipDraftField = inDraft && /^(?:不清楚|跳过|不知道)[。！!]*$/.test(text);
  const clarification = state.loan_intake_clarification;
  if (skipDraftField && mode === 'debt' && clarification?.loanId === state.drafts[0]?.loan_id) {
    const key = clarification.field;
    if (required.includes(key) && rawValue(state.drafts[0][key]) == null && !state.skipped.includes(key)) state.skipped.push(key);
    delete state.loan_intake_clarification;
    settleDraft(state);
    message(state, '这项就先跳过，草稿里的其他信息已保留。', now);
    return state;
  }
  if (naturalDebtInput && loanCollectionStages.includes(state.stage) && !skipDraftField) {
    return resolveLoanIntake(state, text, { provider, calc, now, context: { ...context, intent }, dialogue });
  }
  if (naturalDebtInput && state.stage === 'expense') {
    const { fields } = await calc('extract', { text, workspace_expense: true });
    const keys = Object.keys(fields);
    if (keys.length) {
      for (const key of keys) state.profile[key] = { ...fields[key], confirmed_at: now };
      if (fields.monthly_income) state.quick.monthly_income = { ...state.profile.monthly_income };
      state.pressure = null;
      delete state.dialogue_calculation;
      taskStart(state, now);
      const { display } = await calc('presentation', { fields });
      const items = keys.map(key => (key === 'monthly_income' ? '月收入' : '每月必要生活支出')
        + (fields[key].precision === '中' ? '约 ' : ' ') + display[key]);
      message(state, '已记录：' + items.join('、') + '。', now);
      if (isQuestion(text)) {
        const intake = { stage: 'expense', field: 'essential_expense', prompt: currentTurn(state).prompt, grounded_fields: fields };
        await answerDialogue(state, text, { provider, calc, now, context: { ...context, intent, intake, keepStage: true, profileInput: fields } });
      }
      if (state.stage === 'expense') {
        if (fields.essential_expense) await finishReport(state, now, calc);
        else message(state, currentTurn(state).prompt, now);
      }
      return state;
    }
  }
  if (naturalDebtInput && dialogue && !skipDraftField) {
    const keepStage = inDraft || ['credit_confirm', 'difference', 'expense'].includes(state.stage);
    const intake = {
      stage: state.stage,
      field: inDraft ? state.field : state.stage === 'quick' ? missingQuick(state)
        : state.stage === 'expense' ? 'essential_expense' : state.quick_follow_up || null,
      draft_id: inDraft ? state.drafts[0].loan_id : null,
      prompt: currentTurn(state).prompt || null,
    };
    await answerDialogue(state, text, { provider, calc, now, context: { ...context, intent, keepStage, intake } });
    return state;
  }
  if (consultation && text && (!action || action === 'text')) {
    const keepStage = state.stage !== 'free';
    await answerDialogue(state, text, { provider, calc, now, context: { ...context, intent, keepStage } });
    return state;
  }
  if (dialogue && !skipDraftField && !(mode === 'debt' && action === 'range')) {
    if (!text) return state;
    // Existing upload and manual confirmation cards still use their live controls.
    const legacyDraft = state.drafts.length && loanCollectionStages.includes(state.stage);
    if ((!legacyDraft && state.stage !== 'expense') || (mode && isQuestion(text) && !action)) {
      const keepStage = mode && (legacyDraft || state.stage === 'expense' || state.stage === 'credit_confirm' || state.stage === 'difference');
      await answerDialogue(state, text, { provider, calc, now, context: { ...context, intent, keepStage } });
      return state;
    }
  }
  if (intent === 'admission') {
    await answerQuestion(state, text, false, now, calc, provider, intent);
    return state;
  }
  if (naturalDebtInput && !dialogue && ['quick', 'choice', 'free'].includes(state.stage)) {
    const expected = state.stage === 'quick' ? missingQuick(state) : null;
    const { fields: updates } = await calc('extract', { text, quick: true, workspace_quick: true, expected_field: expected });
    const keys = Object.keys(updates);
    if (keys.length) {
      for (const key of keys) state.quick[key] = { ...updates[key], confirmed_at: now };
      if (updates.monthly_income) state.profile.monthly_income = { ...state.quick.monthly_income };
      taskStart(state, now);
      message(state, await quickReceipt(state, keys, calc), now);
      if (!missingQuick(state)) await pressure(state, now, calc);
      if (isQuestion(text)) await answerQuestion(state, text, false, now, calc, provider);
      return state;
    }
    if (state.stage === 'quick') {
      await answerQuestion(state, text, false, now, calc, provider);
      return state;
    }
  }
  const extracted = await calc('extract', { text, quick: state.stage === 'quick', range_key: request.range_key, range_index: request.range_index });
  const fields = extracted.fields;
  const collectingLoan = loanCollectionStages.includes(state.stage);
  const overdueAnswer = state.field === 'overdue' && /^(有|是|没有|无|否)$/.test(text);
  if (collectingLoan && text && !Object.keys(fields).length && !overdueAnswer
    && action !== 'skip_field' && !skipDraftField && !/^(不清楚|跳过|对的|确认)$/.test(text)) {
    const followUp = {
      describe: '回到这笔借款，类型、剩余本金和月供，知道哪项就说哪项。',
      loan_optional: '回到这笔借款，当初借了多少、分多少期？这两项可以跳过。',
      loan_confirm: '回到刚才的记录，请核对后点“对的”，或者告诉我要改哪项。',
    };
    const prompt = state.stage === 'loan_fields'
      ? state.field === 'overdue'
        ? '顺带确认一下，这笔现在有逾期吗？不清楚也没关系。'
        : `顺带确认一下，这笔的${labels[state.field]}是多少？不清楚也没关系。`
      : followUp[state.stage];
    await answerQuestion(state, text, false, now, calc, provider, 'question', prompt);
    message(state, prompt, now);
    return state;
  }
  if (/日息|月息/.test(text)) {
    await answerQuestion(state, text, false, now, calc, provider);
    return state;
  }
  // Questions interrupt collection without consuming the current field.
  if (knowledgeTopic(text) || isQuestion(text) && !Object.keys(fields).some(key => [...required, ...quickKeys].includes(key))) {
    await answerQuestion(state, text, false, now, calc, provider);
    if (state.stage !== 'free') message(state, '我们接着来。', now);
    return state;
  }
  if (state.stage === 'quick') {
    for (const key of quickKeys) if (fields[key]) state.quick[key] = { ...fields[key], confirmed_at: now };
    const next = quickKeys.find(key => rawValue(state.quick[key]) == null);
    if (next && fields.amount) state.quick[next] = { ...fields.amount, confirmed_at: now };
    if (Object.keys(fields).length) taskStart(state, now);
    if (quickKeys.every(key => rawValue(state.quick[key]) != null)) await pressure(state, now, calc);
    return state;
  }
  if (state.stage === 'expense') {
    const expense = fields.essential_expense || fields.amount;
    if (!expense) message(state, '可以输入每月必要生活支出，也可以跳过。', now);
    else {
      state.profile.essential_expense = { ...expense, confirmed_at: now };
      if (fields.monthly_income) state.profile.monthly_income = { ...fields.monthly_income, confirmed_at: now };
      await finishReport(state, now, calc);
    }
    return state;
  }
  if (collectingLoan) {
    if (!state.drafts.length) state.drafts.push(draftFromFields(fields, context.id));
    const draft = state.drafts[0];
    const key = state.field;
    if (fields.amount && key && key !== 'overdue') {
      if (['remaining_terms', 'due_day'].includes(key) && (!Number.isInteger(fields.amount.value) || fields.amount.value < 1 || fields.amount.value > (key === 'due_day' ? 31 : 600))) {
        const response = '请填写有效的期数或还款日，也可以选择不清楚';
        if (!mode) throw new Error(response);
        message(state, response, now);
        return state;
      }
      fields[key] = fields.amount;
    }
    if (overdueAnswer) fields.overdue = { value: /^(有|是)$/.test(text), source: 'chat', precision: '高' };
    const wasConfirm = state.stage === 'loan_confirm';
    for (const key of [...required, ...optional, 'type']) if (fields[key]) {
      draft[key] = fields[key];
      if (wasConfirm) draft.corrected_fields = [...new Set([...(draft.corrected_fields || []), key])];
    }
    if (fields.type) draft.display_name = types[fields.type.value];
    if (skipDraftField || text === '不清楚' || text === '跳过' || action === 'skip_field') {
      if (state.stage === 'loan_optional') state.stage = 'loan_confirm';
      else if (key) state.skipped.push(key);
    }
    if (state.stage === 'describe') state.stage = 'loan_fields';
    if (state.stage === 'loan_optional' && optional.some(key => fields[key])) state.stage = 'loan_confirm';
    if (!wasConfirm) settleDraft(state);
    return state;
  }
  if (state.stage === 'free') {
    if (fields.remaining_principal || fields.monthly_payment) {
      state.drafts.push(draftFromFields(fields, context.id));
      state.stage = 'loan_fields';
      state.no_other_loans = false;
      settleDraft(state);
    } else await answerQuestion(state, text, false, now, calc, provider);
  }
  return state;
}

export async function loanView(loan, calc = calculate) {
  const [presentation, rate] = await Promise.all([
    calc('presentation', { fields: loan }),
    loan.status === 'confirmed' ? calc('loan_rate', { loan }) : Promise.resolve({ status: 'draft', annual_rate: null, display: '确认后计算', interest_display: '确认后计算' }),
  ]);
  return { loan_id: loan.loan_id, display_name: loan.display_name, status: loan.status, fields: [...required, ...optional].map(key => ({ key, label: labels[key], ...loan[key], display: presentation.display[key] || '未知', source_label: sources[loan[key]?.source] || '未知' })), type: { ...loan.type, display: types[rawValue(loan.type)] || types.other }, rate };
}

export async function publicView(state, calc = calculate) {
  const progress = await calc('progress', { ...state, loans: savedLoans(state), unresolved_accounts: state.unresolvedAccounts });
  const { prompt, options } = currentTurn(state);
  const userMessages = state.messages.map(item => item.role === 'user' ? { message_id: item.message_id, role: 'user', text: item.text, at: item.at } : { message_id: item.message_id, role: item.role, text: item.text, at: item.at, intent: item.intent, numbers_checked: item.numbers_checked, basis: item.basis });
  const restored = structuredClone(state);
  const legacy = !Array.isArray(restored.timeline);
  ensureTimeline(restored);
  if (legacy) captureTurn(restored, state.last_activity_at || state.created_at);
  const timeline = await Promise.all(restored.timeline.filter(item => !(state.layer4 && item.kind === 'contact')).map(async item => {
    if (item.kind === 'draft') return { ...item, data: await loanView(item.data, calc), active: !state.paused && item === restored.timeline.findLast(entry => entry.kind === 'draft') && JSON.stringify(item.data) === JSON.stringify(state.drafts[0]) };
    if (item.kind === 'credit') return { ...item, active: !state.paused && item === restored.timeline.findLast(entry => entry.kind === 'credit') && JSON.stringify(item.data) === JSON.stringify(state.creditDraft) };
    // Internal inputs and qualification tiers never enter the browser timeline.
    if (item.kind === 'message') return { kind: item.kind, entry_id: item.entry_id, message_id: item.message_id, role: item.role, text: item.text, at: item.at, basis: item.basis };
    return item;
  }));
  const drafts = await Promise.all(state.drafts.slice(0, 1).map(loan => loanView(loan, calc)));
  const [profile, modelDrafts] = await Promise.all([
    calc('presentation', { fields: { ...state.quick, ...state.profile } }),
    Promise.all(state.loans.filter(loan => loan.status === 'draft').map(loan => loanView(loan, calc))),
  ]);
  const pressureResult = state.pressure ? { display: state.pressure.display, pressure_points: state.pressure.pressure_points } : null;
  return { user_id: state.user_id, consent: state.consent, stage: state.stage, timeline: state.crisis ? [] : timeline, messages: state.crisis ? [] : userMessages, prompt: state.paused ? '准备好时主动输入，我们再继续。' : prompt, options: state.paused || state.crisis ? [] : options, progress, pressure: pressureResult,
    drafts: state.paused || state.crisis ? [] : drafts,
    model_drafts: state.paused || state.crisis ? [] : modelDrafts, creditDraft: state.paused || state.crisis ? null : state.creditDraft, quoteDraft: state.quoteDraft || null,
    report: state.crisis ? null : state.report, contact: state.layer4 ? null : state.contacts.at(-1) ? contactView(state) : null,
    crisis: Boolean(state.crisis), paused: Boolean(state.paused), navigate: state.navigate, profile: { fields: state.profile, display: profile.display }, uploads: state.uploads.map(upload => ({ type: upload.type, recognized_at: upload.recognized_at, deleted_at: upload.deleted_at, recognition_mode: upload.recognition_mode })), credit_summary: state.credit_summary, privacyVersion: state.site?.privacy_version || 'v1.1-stage1' };
}
