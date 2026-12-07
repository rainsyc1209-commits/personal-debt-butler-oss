import { knowledgeTopics, lookupKnowledge } from './knowledge/index.mjs';
import { types } from '../rules/config.mjs';

const number = { type: 'number', minimum: 0, maximum: 1e12 };
const debtRatio = { type: 'number', minimum: 0, description: '用百分数表示，例如负债率 125% 传 125。' };
const terms = { type: 'integer', minimum: 1, maximum: 600 };
const loanId = { type: 'string', minLength: 1, maxLength: 100 };
const method = { type: 'string', enum: ['equal_payment', 'equal_principal', 'interest_only'] };
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const schemas = {
  knowledge_lookup: object({ topic: { type: 'string', enum: knowledgeTopics } }, ['topic']),
  quick_pressure: object({}), summary: object({}), calendar: object({}), progress: object({}),
  loan_rate: object({ loan_id: loanId }, ['loan_id']),
  order: object({ strategy: { type: 'string', enum: ['avalanche', 'snowball'] }, extra_payment: number }),
  prepay: object({ loan_id: loanId, amount: number }, ['loan_id', 'amount']),
  quote: object({ amount: number, received: number, terms, payment: number, rate_value: number,
    unit: { type: 'string', enum: ['daily_per_ten_thousand', 'daily_per_mille', 'monthly', 'annual'] },
    interest_basis: { type: 'string', enum: ['initial_principal', 'remaining_principal'] },
    fees: { type: 'array', maxItems: 20, items: object({ amount: number, rate: number, mode: { type: 'string', enum: ['once', 'per_term'] }, included: { type: 'boolean' } }, ['mode', 'included']) },
  }, ['amount', 'terms']),
  admission: object({
    hard_queries_1m: { type: 'integer', minimum: 0, maximum: 200 },
    hard_queries_3m: { type: 'integer', minimum: 0, maximum: 200 },
    debt_ratio: debtRatio,
    online_loans_active: { type: 'integer', minimum: 0, maximum: 200 },
    overdue_now: { type: 'boolean' },
    card_utilization: { type: 'number', minimum: 0, maximum: 100 },
    rejected_before: { type: 'boolean' },
  }),
  refi: object({ loan_ids: { type: 'array', minItems: 1, maxItems: 100, items: loanId },
    old_contracts: { type: 'array', maxItems: 100, items: object({ loan_id: loanId, annual_rate: number, method, prepay_penalty: number }, ['loan_id', 'annual_rate', 'method']) },
    new_loans: { type: 'array', minItems: 1, maxItems: 10, items: object({ principal: number, annual_rate: number, months: terms, method, upfront_fee: number }, ['principal', 'annual_rate', 'months', 'method']) },
    initial_cash: number, monthly_income: number, monthly_essentials: number,
    plan2: object({ type: { type: 'string', enum: ['拒贷', '部分获批', '延迟到账'] }, approved_ratio: { type: 'number', minimum: 0, maximum: 1 }, delay_months: terms, back_fee_on_failure: { type: 'boolean' } }, ['type']),
    bridge: object({ monthly_payment: number, months: terms, front_rate: number, back_rate: number, financing: number, settlement: number, basis: { type: 'string', enum: ['monthly_payment', 'principal'] } }),
  }, ['loan_ids', 'new_loans', 'initial_cash', 'monthly_income', 'monthly_essentials', 'plan2']),
};

const descriptions = {
  knowledge_lookup: '回答债务概念、风险、征信准入、报价口径和服务边界前必须调用。适用于“是什么、为什么、会不会、要注意什么”，如垫资过桥有什么风险、重组后为什么仍可能被拒贷。选择与当前问题最相关的 topic，按检索结果回答并保留免责声明与待校准状态。具体报价测算调用 quote。',
  quick_pressure: '问快速档案的整体还款压力、月供占收入比例或可用于还款的金额时，先调用此工具。按已确认的汇总资料计算。',
  summary: '问已确认借款的剩余本金合计、月供合计或负债构成时，先调用此工具汇总台账。',
  calendar: '问接下来哪天还、哪笔先到期、近期到期应还多少或还款日缺哪些资料时，先调用此工具查看未来还款日历。',
  progress: '问清单已完成多少、还有哪些资料要补或下一步补什么时，先调用此工具。逐笔年化所缺资料交给 loan_rate。',
  loan_rate: '问已确认借款的真实年化是多少、怎么算出来、剩余利息多少或算年化缺哪些资料时，必须先调用。每次传入一笔已确认的 loan_id，问多笔就逐笔调用。即使资料可能不齐也先调用，按返回的缺项或精度回答。',
  order: '问先还哪笔、还款优先级、每月多还一笔钱后多久能还完，或比较优先还高息和优先还小额时，先调用此工具。单笔年化或年化缺项交给 loan_rate；指定一笔提前还款的影响交给 prepay。',
  prepay: '问指定一笔提前还某个金额能省多少利息或能缩短多少期时，先调用此工具，传入已确认的 loan_id 和明确的提前还款金额。',
  quote: '问一份具体报价的实际成本、费用或折算年化时，先调用此工具。使用已给出的金额、期数和其他报价条件；报价术语或风险解释交给 knowledge_lookup。',
  admission: '用户问"我这种情况还能不能批下来""还能不能申请银行贷款"时，先确认准入要素再调用。六个要素：近 1 个月硬查询、近 3 个月硬查询、负债率、在贷网贷笔数、当前是否逾期、信用卡使用率；另可问是否曾被拒贷。只传用户已确认的字段，缺的不要猜、不要传。工具返回 status 不是 ok 时，按缺失项做方向性分级，不得说档次话术。',
  refi: '问本人的置换方案会怎样改变总成本、月供或现金缺口，或要比较维持原合同、置换成功与拒贷、部分获批、延迟到账情景时，先调用此工具。置换概念、准入及常见风险解释交给 knowledge_lookup。',
};
const confirmedInputs = '只用当前用户已确认的资料；涉及借款标识时，只使用上下文中已确认的 loan_id。未知项目保留未知。';

export const standardToolDefinitions = Object.entries(schemas).map(([name, parameters]) => ({
  type: 'function',
  function: {
    name,
    description: ['knowledge_lookup', 'admission'].includes(name) ? descriptions[name] : descriptions[name] + confirmedInputs,
    parameters,
  },
}));

const count = { type: 'integer', minimum: 0, maximum: 200 };
const percent = { type: 'number', minimum: 0, maximum: 100 };
const boolean = { type: 'boolean' };
const loanFields = {
  type: { type: 'string', enum: Object.keys(types) },
  remaining_principal: number, monthly_payment: number, remaining_terms: terms,
  due_day: { type: 'integer', minimum: 1, maximum: 31 },
  overdue: boolean, original_principal: number, total_terms: terms,
};
const dialogueSchemas = {
  record_quick: object({ total_debt: number, monthly_payment: number, monthly_income: number }),
  record_loan: object({ loan_id: loanId, fields: object(loanFields) }, ['fields']),
  confirm_loan: object({ loan_id: loanId }, ['loan_id']),
  delete_loan: object({ loan_id: loanId }, ['loan_id']),
  record_credit: object({
    queries_1m: count, queries_3m: count, debt_ratio: debtRatio, online_loans_active: count,
    card_utilization: percent, rejected_before: boolean, current_overdue: boolean,
  }),
  record_profile: object({ monthly_income: number, essential_expense: number }),
  mark_list_complete: object({}),
  offer_upload: object({ kind: { type: 'string', enum: ['plan', 'credit'] } }, ['kind']),
};

const dialogueDescriptions = {
  record_quick: '记录总欠款、月供和月收入中已给出的项目。',
  record_loan: '记录一笔借款草稿。没有 loan_id 时新建；更新时用上下文中的 loan_id。记录后请复述草稿，请用户核对。',
  confirm_loan: '用户明确确认上一轮已复述的借款草稿后调用，传入该草稿的 loan_id。',
  delete_loan: '删除草稿，或在用户明确要求删除已确认借款时删除该笔。仅使用上下文中的 loan_id。',
  record_credit: '记录本人征信摘要。次数传整数，比例传百分数，例如 30% 传 30。',
  record_profile: '记录每月收入和必要生活支出。',
  mark_list_complete: '用户明确表示没有其他借款时调用。',
  offer_upload: '需要用户上传还款计划时传 plan，需要上传征信报告时传 credit。只显示上传按钮。',
};

export const toolDefinitions = [...standardToolDefinitions, ...Object.entries(dialogueSchemas).map(([name, parameters]) => ({
  type: 'function',
  function: { name, parameters, description: dialogueDescriptions[name] + '只记录用户明确说出的值；不确定不要调用或填写该项；金额单位自动换算为元。' },
}))];

export function validateSchema(value, schema) {
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    if (schema.required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !Object.hasOwn(schema.properties, key))) return false;
    return Object.entries(value).every(([key, item]) => validateSchema(item, schema.properties[key]));
  }
  if (schema.type === 'array') return Array.isArray(value) && value.length >= (schema.minItems || 0) && value.length <= schema.maxItems && value.every(item => validateSchema(item, schema.items));
  if (schema.type === 'string') return typeof value === 'string' && value.length >= (schema.minLength || 0) && value.length <= (schema.maxLength || 1000) && (!schema.enum || schema.enum.includes(value));
  if (schema.type === 'boolean') return typeof value === 'boolean';
  return typeof value === 'number' && Number.isFinite(value)
    && (schema.type !== 'integer' || Number.isInteger(value))
    && (schema.minimum === undefined || value >= schema.minimum)
    && (schema.maximum === undefined || value <= schema.maximum);
}

const unbox = field => field && typeof field === 'object' ? field.value : field;
export function buildModelContext(state, { dialogue = false } = {}) {
  const fields = ['remaining_principal', 'monthly_payment', 'remaining_terms', 'due_day', 'overdue', 'original_principal', 'total_terms', 'type'];
  const cleanField = field => field && typeof field === 'object' ? { value: field.value, source: field.source, precision: field.precision } : { value: field ?? null };
  const cleanLoan = loan => ({ loan_id: loan.loan_id, ...Object.fromEntries(fields.map(key => [key, cleanField(loan[key])])) });
  const loans = state.detailed || dialogue ? state.loans.filter(loan => loan.status === 'confirmed').map(cleanLoan) : [];
  const credit = {};
  for (const key of ['queries_1m', 'queries_3m', 'debt_ratio', 'online_loans_active', 'card_utilization', 'rejected_before', 'overdue_2y_count', 'overdue_2y_max_days', 'current_overdue']) if (state.credit_summary?.[key]) credit[key] = cleanField(state.credit_summary[key]);
  if (state.credit_summary?.open_accounts) credit.open_accounts = (unbox(state.credit_summary.open_accounts) || []).map(account => Object.fromEntries(['kind', 'balance', 'limit', 'used'].map(key => [key, account[key] ?? null])));
  return { path: state.detailed ? 'detail' : 'quick', quick: Object.fromEntries(['total_debt', 'monthly_payment', 'monthly_income'].map(key => [key, cleanField(state.quick[key])])),
    profile: Object.fromEntries(['monthly_income', 'essential_expense', 'initial_cash'].map(key => [key, cleanField(state.profile[key])])), loans, loan_count: loans.length, credit_summary: credit,
    ...(dialogue ? { loan_drafts: state.loans.filter(loan => loan.status === 'draft').map(cleanLoan), no_other_loans: state.no_other_loans } : {}) };
}

export function isDialogueTool(name) {
  return Object.hasOwn(dialogueSchemas, name);
}

export function createDialogueToolExecutor(state, { id, now, confirmedDrafts = [], canDeleteConfirmed = false, activeDraftId, quickPrecision = () => '高' }) {
  let nextLoan = 0;
  const confirmable = new Set(confirmedDrafts);
  const field = (value, confirmed = true, precision = '高') => ({ value, source: 'chat', precision, confirmed_at: confirmed ? now : null });
  const record = (target, args, precision) => {
    for (const [key, value] of Object.entries(args)) target[key] = field(value, true, precision?.(value));
    return { ok: true, recorded: Object.keys(args), values: { ...args } };
  };
  const updateLoans = () => {
    state.detailed = state.loans.some(loan => loan.status === 'confirmed');
    state.report = null;
    state.differenceChoice = null;
  };
  return (name, args) => {
    const invalid = error => ({ ok: false, error });
    if (!isDialogueTool(name) || !validateSchema(args, dialogueSchemas[name])) return invalid('invalid_parameters');
    if (name === 'offer_upload') return { ok: true, ui: 'upload', kind: args.kind };
    if (name === 'mark_list_complete') {
      state.no_other_loans = true;
      return { ok: true, recorded: ['no_other_loans'] };
    }
    if (name === 'record_credit') return Object.keys(args).length ? record(state.credit_summary ??= {}, args) : { ok: true, recorded: [], values: {} };
    if (name === 'record_quick' || name === 'record_profile') {
      if (Object.keys(args).length) state.pressure = null;
      if (Object.hasOwn(args, 'monthly_income')) {
        state.quick.monthly_income = field(args.monthly_income, true, quickPrecision(args.monthly_income));
        state.profile.monthly_income = { ...state.quick.monthly_income };
      }
      return record(name === 'record_quick' ? state.quick : state.profile, args, quickPrecision);
    }
    const activeDraft = activeDraftId && state.drafts.find(item => item.loan_id === activeDraftId);
    const loan = (activeDraft && args.loan_id === activeDraftId ? activeDraft : null)
      || state.loans.find(item => item.loan_id === args.loan_id);
    if (args.loan_id && !loan) return invalid('unknown_loan');
    if (name === 'record_loan') {
      const keys = Object.keys(args.fields);
      if (!keys.length) return { ok: true, recorded: [], values: {} };
      const draft = loan || { loan_id: `${id}-chat-${nextLoan++}` };
      const wasConfirmed = loan?.status === 'confirmed';
      confirmable.delete(draft.loan_id);
      if (draft !== activeDraft) Object.assign(draft, { status: 'draft', origin: 'chat' });
      else if (state.stage === 'loan_confirm') draft.corrected_fields = [...new Set([...(draft.corrected_fields || []), ...keys])];
      for (const key of keys) {
        const value = args.fields[key];
        const precision = ['remaining_principal', 'monthly_payment', 'original_principal'].includes(key) ? quickPrecision(value) : undefined;
        draft[key] = field(value, false, precision);
      }
      draft.display_name = types[unbox(draft.type)] || '借款草稿';
      if (!loan) {
        state.loans.push(draft);
        state.no_other_loans = false;
      }
      if (wasConfirmed) updateLoans();
      return { ok: true, recorded: keys, loan_id: draft.loan_id, values: { ...args.fields } };
    }
    if (loan === activeDraft) return invalid('use_intake_review');
    if (name === 'confirm_loan') {
      if (loan.status !== 'draft' || !confirmable.has(loan.loan_id)) return invalid('confirmation_required');
      loan.status = 'confirmed';
      for (const key of Object.keys(loanFields)) if (loan[key] && typeof loan[key] === 'object') loan[key].confirmed_at = now;
      updateLoans();
      return { ok: true, recorded: ['status'], loan_id: loan.loan_id };
    }
    if (loan.status !== 'draft' && !canDeleteConfirmed) return invalid('deletion_not_requested');
    state.loans = state.loans.filter(item => item !== loan);
    if (loan.status === 'confirmed') updateLoans();
    return { ok: true, recorded: ['deleted_loan'], loan_id: loan.loan_id };
  };
}

export function createToolExecutor(state, calc) {
  const loans = state.detailed ? state.loans.filter(loan => loan.status === 'confirmed') : [];
  const payload = { loans, ...state.profile, today: state.today };
  return async (name, args) => {
    if (!Object.hasOwn(schemas, name) || !validateSchema(args, schemas[name])) return { error: 'invalid_parameters' };
    if (name === 'knowledge_lookup') return lookupKnowledge(args.topic);
    const loan = args.loan_id ? loans.find(loan => loan.loan_id === args.loan_id) : null;
    if (args.loan_id && !loan || args.loan_ids?.some(id => !loans.some(loan => loan.loan_id === id)) || args.old_contracts?.some(contract => !args.loan_ids.includes(contract.loan_id))) return { error: 'unconfirmed_loan' };
    if (!state.detailed && ['loan_rate', 'order', 'prepay', 'calendar', 'refi'].includes(name)) return { error: 'need_confirmed_details' };
    try {
      if (name === 'loan_rate') return await calc(name, { loan });
      if (name === 'prepay') return await calc(name, { loan, amount: args.amount });
      if (name === 'quick_pressure') { const result = await calc(name, { ...state.quick, essential_expense: state.profile.essential_expense }); delete result.quick_tier; return result; }
      if (name === 'progress') return await calc(name, state);
      if (name === 'quote' || name === 'admission') return await calc(name, args);
      if (name === 'refi') {
        const selected = args.loan_ids.map(id => loans.find(loan => loan.loan_id === id));
        return await calc(name, { ...args, old_debts: selected.map(loan => ({ name: '旧债', principal: unbox(loan.remaining_principal), months_left: unbox(loan.remaining_terms), annual_rate: null, method: 'equal_payment', ...args.old_contracts?.find(contract => contract.loan_id === loan.loan_id) })) });
      }
      return await calc(name, { ...payload, ...args });
    } catch { return { error: 'calculation_failed' }; }
  };
}
