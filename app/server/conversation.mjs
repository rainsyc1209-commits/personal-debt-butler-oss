import { copy, labels, quickQuestions } from './rules/config.mjs';

const value = field => field && typeof field === 'object' ? field.value : field;

// Options are live controls; their historical copies contain labels only.
export function currentTurn(state) {
  let prompt = '';
  let options = [];
  if (state.stage === 'quick') {
    const question = quickQuestions.find(question => value(state.quick[question.key]) == null);
    if (question) {
      prompt = question.text;
      options = question.ranges.map((label, index) => ({ action: 'range', label, range_key: question.key, range_index: index }));
    }
  } else if (state.stage === 'choice') {
    prompt = '上传还款计划截图或征信报告，我能算出每笔真实年化和先还哪笔。';
    options = [{ action: 'detail', label: '补充详细资料，算得更准' }, { action: 'skip_details', label: '先不补充，先问问题' }];
  } else if (state.stage === 'sources') {
    prompt = '你想用什么方式补充？还有其他借款时可以继续提供资料。';
    options = [{ action: 'upload_plan', label: '上传还款计划截图' }, { action: 'upload_credit', label: '上传征信报告' }, { action: 'manual', label: '一笔笔告诉我' }, { action: 'done', label: '没有其他借款，资料结束' }];
  } else if (state.stage === 'describe') prompt = '用一句话说说这笔借款的类型、剩余本金和每月还款，知道哪项就说哪项。';
  else if (state.stage === 'loan_fields') {
    prompt = `这笔的${labels[state.field]}是多少？知道哪项就说哪项。`;
    options = [{ action: 'skip_field', label: '不清楚', text: '不清楚' }];
    if (state.field === 'overdue') options.unshift({ action: 'text', text: '没有', label: '没有当前逾期' }, { action: 'text', text: '有', label: '有当前逾期' });
    if (state.drafts[0]?.origin === 'report') options.push({ action: 'skip_loan', text: '这笔已经还清了', label: '这笔已经还清了' });
  } else if (state.stage === 'loan_optional') {
    prompt = '当初借了多少、分多少期？这项选填。';
    options = [{ action: 'text', text: '跳过', label: '跳过' }];
  } else if (state.stage === 'loan_confirm') prompt = '我记下了，请核对。点“对的”后保存，也可以直接说要改哪项。';
  else if (state.stage === 'expense') {
    prompt = '每月必要生活支出是多少？工资沿用快速档案，也可以一起更正。';
    options = [{ action: 'skip_expense', label: '跳过生活支出' }];
  } else if (state.stage === 'difference') options = [{ action: 'difference_detail', label: '以逐笔合计为准' }, { action: 'difference_quick', label: '以开始说的为准' }];
  else options = state.options || [];
  const clarification = state.loan_intake_clarification;
  if (clarification?.loanId && clarification.loanId === state.drafts[0]?.loan_id) prompt = clarification.prompt;
  if (state.cannotHelp || state.optionOverride) options = state.options || [];
  return { prompt, options };
}

export const contactView = state => ({
  title: copy.contactTitle,
  phone: state.site?.product_release ? state.site.phone : state.site?.phone || copy.contactPhone,
  hours: state.site?.product_release ? state.site.service_hours : state.site?.service_hours || copy.contactHours,
  code: state.site?.product_release ? null : state.user_id,
  qr_path: state.site?.qr_path || '',
  placeholder: state.site?.product_release ? !state.site.contact_available : !state.site?.qr_path && (!state.site?.phone || state.site.phone === copy.contactPhone),
});

export function appendEntry(state, entry) {
  state.timeline.push({ entry_id: `entry-${state.timeline.length}`, ...structuredClone(entry) });
}

// Upgrade pre-fix sessions using their saved message anchors and timestamps.
// Old versions retained only the latest report/pressure values, so earlier
// overwritten values cannot be reconstructed. New entries always carry snapshots.
export function ensureTimeline(state) {
  if (Array.isArray(state.timeline)) return;
  state.timeline = [];
  for (const item of state.messages) {
    if (item.intent === 'pressure' && state.pressure) appendEntry(state, { kind: 'pressure', at: item.at, data: { display: state.pressure.display, pressure_points: state.pressure.pressure_points } });
    else {
      appendEntry(state, { kind: 'message', ...item, basis: undefined });
      if (item.intent === 'report' && state.report) appendEntry(state, { kind: 'report', at: item.at, data: state.report });
    }
  }
  for (const log of state.guideLogs || []) if (log.questions_shown) appendEntry(state, { kind: 'guides', at: log.at, labels: log.questions_shown });
  for (const contact of state.contacts || []) if (contact.shown_reason !== 'my_data') appendEntry(state, { kind: 'contact', at: contact.shown_at, data: contactView(state) });
  state.timeline.sort((a, b) => a.at.localeCompare(b.at));
  state.timeline.forEach((entry, index) => { entry.entry_id = `entry-${index}`; });
}

export function captureTurn(state, now) {
  ensureTimeline(state);
  if (!state.consent || state.paused || state.crisis || state.cannotHelp) return;
  const current = state.drafts[0] || state.creditDraft;
  const kind = state.drafts[0] ? 'draft' : 'credit';
  const signature = current ? JSON.stringify([kind, current]) : '';
  if (signature && signature !== state.draftSignature) {
    appendEntry(state, { kind, at: now, data: current, ...(kind === 'credit' && state.creditReview ? { review: true } : {}) });
  }
  state.draftSignature = signature;
  const { prompt } = currentTurn(state);
  const promptKey = JSON.stringify([state.stage, state.field, state.drafts[0]?.loan_id, prompt]);
  if (prompt && promptKey !== state.promptKey && state.timeline.at(-1)?.text !== prompt) appendEntry(state, { kind: 'message', role: 'assistant', text: prompt, at: now });
  state.promptKey = promptKey;
}

export function userLabel(state, request) {
  const options = currentTurn(state).options;
  const option = options.find(option => option.action === request.action && (request.text ? option.text === request.text : request.range_key ? option.range_key === request.range_key && option.range_index === request.range_index : true))
    || (!request.action && request.range_key ? options.find(option => option.range_key === request.range_key && option.range_index === request.range_index) : null);
  const fixed = { confirm_loan: '对的', skip_loan: '跳过这笔', skip_credit: '先不保存', confirm_credit: '确认保存', crisis_return: '我好一些了，回到管家' };
  return option?.label || request.text || fixed[request.action] || '';
}
