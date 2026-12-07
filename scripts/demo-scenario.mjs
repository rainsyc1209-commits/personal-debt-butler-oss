import { randomUUID } from 'node:crypto';
import { calculate } from '../app/server/calc.mjs';
import { appendEntry } from '../app/server/conversation.mjs';
import { consentState, newState, refreshReport } from '../app/server/flow.mjs';

const loanInputs = [
  { name: '银行消费贷', type: 'bank_loan', principal: 48000, payment: 1700, terms: 32, day: 5, original: 60000, totalTerms: 40 },
  { name: '网贷 A', type: 'online_loan', principal: 24000, payment: 2370, terms: 12, day: 12, original: 30000, totalTerms: 15 },
  { name: '信用卡分期', type: 'credit_card', principal: 12000, payment: 1120, terms: 12, day: 23, original: 18000, totalTerms: 18 },
];

export async function createDemoScenario(date = new Date()) {
  const now = date.toISOString();
  const state = consentState(newState(randomUUID(), now, 'local'), { privacy: true, sensitive: true, workspace: 'debt' }, now, true);
  const field = (value, source) => ({ value, source, precision: '明确', confirmed_at: now });
  const manual = value => field(value, 'manual');
  const plan = value => field(value, 'plan');
  const credit = value => field(value, 'report');
  const message = (role, text) => {
    const entry = { role, text, at: now, message_id: `message-${state.messages.length}` };
    state.messages.push(entry);
    appendEntry(state, { kind: 'message', ...entry });
  };

  state.today = date.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
  state.profile = { monthly_income: manual(15000), essential_expense: manual(5000), initial_cash: manual(8000) };
  state.loans = loanInputs.map((loan, index) => ({
    loan_id: `demo-loan-${index + 1}`,
    display_name: loan.name,
    status: 'confirmed',
    type: plan(loan.type),
    remaining_principal: plan(loan.principal),
    monthly_payment: plan(loan.payment),
    remaining_terms: plan(loan.terms),
    due_day: plan(loan.day),
    overdue: credit(false),
    original_principal: plan(loan.original),
    total_terms: plan(loan.totalTerms),
  }));
  state.no_other_loans = true;
  const creditSummary = {
    open_accounts: loanInputs.map(loan => ({ kind: loan.type, balance: loan.principal, used: null, limit: null })),
    queries_3m: 3,
    query_windows: { '1m': { total: 1, hard: 1 }, '3m': { total: 3, hard: 2 }, '6m': { total: 5, hard: 3 } },
    overdue_2y_count: 0,
    overdue_2y_max_days: 0,
    current_overdue: false,
  };
  state.credit_summary = Object.fromEntries(Object.entries(creditSummary).map(([key, value]) => [key, credit(value)]));
  state.uploads = ['repayment_plan', 'credit_report', 'quote'].map(type => ({
    type, recognized_at: now, deleted_at: now, recognition_mode: 'mock',
  }));
  state.quoteDraft = { amount: 10000, received: 10000, terms: 12, payment: 900, fees: [] };

  message('assistant', '我可以帮你整理借款、核对资料，再生成还款总览。下面是一套虚构演示记录。');
  message('user', '我每月收入 15000 元，必要生活支出 5000 元，手里有 8000 元备用金。请帮我整理三笔借款。');
  message('assistant', '已记录收入、支出和备用金。你可以发还款计划和征信摘要，我会请你核对每笔借款。');
  message('user', '已提交示例还款计划和征信摘要。');
  for (const loan of state.loans) {
    appendEntry(state, { kind: 'draft', at: now, data: { ...loan, status: 'draft' } });
  }
  appendEntry(state, { kind: 'credit', at: now, data: creditSummary });
  message('user', '三笔借款和征信摘要都核对过了，确认保存。');
  await refreshReport(state, now);

  const { summary } = state.report;
  state.quick = { total_debt: manual(summary.total_debt), monthly_payment: manual(summary.monthly_payment), monthly_income: state.profile.monthly_income };
  state.contacts = [];
  state.timeline = state.timeline.filter(entry => entry.kind !== 'contact');
  // Keep entry IDs contiguous before appending further messages.
  state.timeline.forEach((entry, index) => { entry.entry_id = `entry-${index}`; });
  message('user', '多笔借款能合成一笔银行贷款吗？');
  message('assistant', '可以先评估是否符合银行准入。常见核对项包括收入稳定性、当前负债、逾期和近期征信查询。拿到具体方案后，再把月供、总费用和结清成本一起比较。');
  message('user', '已提交示例报价截图，请拆解年化。');
  message('assistant', '已录入报价。借款和实际到账均为 10000 元，分 12 期，每期还 900 元，无额外费用。请核对。');
  message('user', '确认。');
  const quote = await calculate('quote', state.quoteDraft);
  if (quote.status !== 'ok' || !quote.display) throw new Error('示例报价无法生成完整结果');
  message('assistant', Object.entries(quote.display).map(([key, value]) => `${key}：${value}`).join('\n'));
  return state;
}
