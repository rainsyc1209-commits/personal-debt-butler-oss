import { escapeHTML } from './chat-render.mjs';

const tierNames = { good: '较好', middle: '一般', stressed: '承压' };
const typeNames = { credit_card: '信用卡', online_loan: '网贷', installment: '消费分期', bank_loan: '银行借款', other: '其他借款' };
const sourceNames = { chat: '对话', range: '区间选择', manual: '手填', plan_image: '还款计划截图', statement_image: '账户截图', report: '征信', human: '人工' };
const precisionNames = { high: '高', medium: '中', low: '低', estimated: '估算', unknown: '未知' };
const pathNames = { quick: '快速', detail: '详细' };
const contactNames = { phone: '电话', wechat: '企业微信', other: '其他', manual_verified: '人工核实', placeholder: '占位联系卡' };
const toolNames = { quick_pressure: '快速压力分析', summary: '借款汇总', loan_rate: '单笔年化', order: '还款排序', prepay: '提前还款', calendar: '还款日历', progress: '资料完整度', quote: '报价计算', refi: '置换情景' };
const reasonNames = {
  crisis: '危机支持', legal: '诉讼或代理协商', product: '具体产品或机构', agent: '代办借款或置换', approval: '获批或承诺判断',
  cannot_help: '无法帮助后转人工', fallback: '连续无法回答', manual: '用户主动转人工', number_validation: '数字缺少计算依据',
  output_forbidden: '回答含受限用语', timeout: '模型回复超时', http_error: '模型服务请求失败', network_error: '模型网络连接失败',
  invalid_json: '模型响应格式错误', invalid_response: '模型响应内容无效', tool_round_limit: '工具调用轮次超限',
  tool_error: '工具执行失败', secret_output: '模型回复含敏感配置', not_configured: '模型配置缺失', provider_error: '模型服务异常',
  invalid_parameters: '工具参数有误', unconfirmed_loan: '借款尚未确认', need_confirmed_details: '缺少已确认逐笔资料', calculation_failed: '计算失败',
  recognition_json: '识别内容格式错误', recognition_schema: '识别字段校验失败', unreadable_image: '图片内容无法识别',
  recognition_failed: '识别失败', failed: '校验失败', passed: '校验通过', ok: '成功', crisis_pending_local_review: '危机待人工处理',
};

function unbox(field) {
  return field && typeof field === 'object' && !Array.isArray(field) ? field.value : field;
}

function numeric(field) {
  const value = unbox(field);
  if (typeof value !== 'number' && typeof value !== 'string' || String(value).trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function text(value) {
  const raw = unbox(value);
  if (raw == null || raw === '') return '未知';
  if (typeof raw === 'boolean') return raw ? '是' : '否';
  return ['string', 'number'].includes(typeof raw) ? String(raw) : '未知';
}

function cell(value) {
  return escapeHTML(text(value));
}

export function formatCount(value) {
  const number = numeric(value);
  return number == null ? '未知' : number.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

export function formatMoney(value) {
  const number = numeric(value);
  return number == null ? '未知' : `${formatCount(number)} 元`;
}

// Ratios from the dashboard use 0–1; pressure.R is already in percent units.
export function formatPercent(value, multiplier = 100) {
  const number = numeric(value);
  return number == null ? '未知' : `${(number * multiplier).toFixed(1)}%`;
}

export function formatRatio(entry) {
  if (numeric(entry?.denominator) === 0) return '暂无数据';
  if (numeric(entry?.denominator) == null) return '未知';
  return formatPercent(entry?.ratio);
}

export function formatBoolean(value) {
  const raw = unbox(value);
  return typeof raw === 'boolean' ? (raw ? '是' : '否') : '未知';
}

export function formatTime(value) {
  const raw = unbox(value);
  if (typeof raw !== 'string' || !raw.trim()) return '未知';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return '未知';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day} ${values.hour}:${values.minute}`;
}

export function beijingInputToISO(value) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) throw new Error('请填写有效的北京时间');
  const date = new Date(value + ':00+08:00');
  if (Number.isNaN(date.getTime()) || formatTime(date.toISOString()) !== value.replace('T', ' ')) throw new Error('请填写有效的北京时间');
  return date.toISOString();
}

function reasonName(reason) {
  const code = typeof reason === 'string' ? reason.replace(/^model_/, '') : '';
  return reasonNames[code] || '未知原因';
}

function tierLabel(tier) {
  return [1, 2, 3, 4].includes(tier) ? `层 ${tier}` : '无法分层';
}

function table(headings, rows, empty = '暂无记录') {
  const body = rows.length ? rows.map(row => `<tr>${row.map(value => `<td>${value}</td>`).join('')}</tr>`).join('')
    : `<tr><td colspan="${headings.length}" class="empty-state">${cell(empty)}</td></tr>`;
  return `<div class="table-scroll"><table><thead><tr>${headings.map(heading => `<th scope="col">${cell(heading)}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function section(title, content, id = '') {
  return `<section class="card admin-section"${id ? ` id="${escapeHTML(id)}"` : ''}><h3>${cell(title)}</h3>${content}</section>`;
}

function rawData(data) {
  return `<details class="card raw-data" data-raw-data><summary>查看原始数据</summary><pre>${escapeHTML(JSON.stringify(data, null, 2))}</pre></details>`;
}

function fraction(entry) {
  return `${formatCount(entry?.numerator)}/${formatCount(entry?.denominator)}`;
}

function metricCard(title, entry) {
  return `<article class="card metric-card"><h3>${cell(title)}</h3><p class="metric-value">${cell(formatRatio(entry))}</p><p class="metric-fraction">${cell(fraction(entry))}</p></article>`;
}

export function renderDashboard(data = {}) {
  const ratios = data.ratios || {};
  const tiers = [1, 2, 3, 4].map(tier => {
    const entry = ratios.tier_distribution?.[tier];
    return [cell(`层 ${tier}`), cell(formatCount(entry?.numerator)), `<strong class="tier-percent">${cell(formatRatio(entry))}</strong><small class="metric-fraction">${cell(fraction(entry))}</small>`];
  });
  const funnel = Object.entries(data.funnel || {}).map(([step, count], index, steps) => {
    const previous = index > 0 ? numeric(steps[index - 1][1]) : null;
    const current = numeric(count);
    let conversion = '—';
    if (index > 0) conversion = previous === 0 ? '暂无数据' : current == null || previous == null ? '未知' : formatPercent(current / previous);
    return [cell(step), cell(formatCount(count)), cell(conversion)];
  });
  const guides = (data.guides || []).map(item => [cell(item.question), cell(formatCount(item.shown)), cell(formatCount(item.clicks)), cell(formatRatio(item.rate))]);
  const refusals = Object.entries(data.cannot_help || {}).map(([kind, count]) => [cell(reasonName(kind)), cell(formatCount(count))]);
  const model = data.model || {};
  return `<div class="view-heading"><h2>研究指标</h2><p class="muted">按北京时间筛选创建会话及范围内事件</p></div>
    <div class="metric-grid">
      ${metricCard('清单完成率', ratios.list_completion_rate)}
      ${metricCard('主动第二问率', ratios.active_second_question_rate)}
      ${metricCard('主动联系率', ratios.active_contact_rate)}
      <article class="card metric-card tier-card"><h3>人工四层分布</h3>${table(['分层', '人数', '占比'], tiers)}<p class="muted">已复核 ${cell(formatCount(data.core?.reviewed_users))} 人</p></article>
    </div>
    ${section('使用漏斗', table(['步骤', '人数', '相对上一步转化率'], funnel))}
    ${section('引导问题展示与点击', table(['问题', '展示次数', '点击次数', '点击率'], guides))}
    <div class="admin-columns">
      ${section('无法帮助触发', table(['触发类型', '次数'], refusals))}
      ${section('转人工', table(['指标', '次数'], [[cell('转人工点击'), cell(formatCount(data.handoff_clicks))]]))}
    </div>
    ${section('模型调用统计', table(['指标', '数值'], [
      [cell('调用次数'), cell(formatCount(model.calls))], [cell('失败次数'), cell(formatCount(model.failures))],
      [cell('失败率'), `${cell(formatRatio(model.failure_rate))}<small class="cell-meta">${cell(fraction(model.failure_rate))}</small>`],
      [cell('平均耗时'), cell(numeric(model.average_ms) == null ? '未知' : `${formatCount(model.average_ms)} 毫秒`)],
    ]))}${rawData(data)}`;
}

function metadata(field) {
  const source = Array.isArray(field?.source) ? field.source.map(value => sourceNames[value] || '未知').join('、') : sourceNames[field?.source] || '未知';
  return { source, precision: precisionNames[field?.precision] || text(field?.precision) };
}

function fieldTable(fields, data = {}) {
  return table(['字段', '数值', '来源', '精度'], fields.map(([key, label, formatter = text]) => {
    const field = data?.[key];
    const meta = metadata(field);
    return [cell(label), cell(formatter(field)), cell(meta.source), cell(meta.precision)];
  }));
}

function fieldCell(field, formatter = text) {
  const meta = metadata(field);
  return `${cell(formatter(field))}<small class="cell-meta">${cell(meta.source)} · ${cell(meta.precision)}</small>`;
}

function withUnit(value, unit) {
  return numeric(value) == null ? '未知' : `${formatCount(value)} ${unit}`;
}

function renderPressure(pressure = {}) {
  const metrics = [
    ['月供收入比', formatPercent(pressure?.R, 1)], ['总负债相当于工资', numeric(pressure?.Y) == null ? '未知' : `${numeric(pressure.Y).toFixed(1)} 年`],
    ['扣除月供后余额', formatMoney(pressure?.S)], ['生活费参考底线', formatMoney(pressure?.L)],
  ];
  const points = (pressure?.pressure_points || []).map(point => [cell(point)]);
  return table(['指标', '数值'], metrics.map(row => row.map(cell))) + table(['压力点'], points, '暂无压力分析');
}

function renderLoans(loans = []) {
  return table(['名称', '类型', '剩余本金', '月供', '剩余期数', '还款日', '逾期', '借款本金', '总期数'], loans.map(loan => [
    `${cell(loan.display_name)}<small class="cell-meta">${cell(loan.loan_id)}</small>`,
    fieldCell(loan.type, field => typeNames[unbox(field)] || '未知'), fieldCell(loan.remaining_principal, formatMoney),
    fieldCell(loan.monthly_payment, formatMoney), fieldCell(loan.remaining_terms, value => withUnit(value, '期')),
    fieldCell(loan.due_day, value => numeric(value) == null ? '未知' : `每月 ${formatCount(value)} 日`),
    fieldCell(loan.overdue, formatBoolean), fieldCell(loan.original_principal, formatMoney), fieldCell(loan.total_terms, value => withUnit(value, '期')),
  ]), '暂无已确认借款');
}

function renderCredit(credit) {
  if (!credit) return '<p class="empty-state">暂无征信摘要</p>';
  const fields = fieldTable([
    ['queries_1m', '近 1 个月查询次数', formatCount], ['queries_3m', '近三月查询次数', formatCount], ['overdue_2y_count', '近两年逾期次数', formatCount],
    ['overdue_2y_max_days', '近两年最长逾期', value => withUnit(value, '天')], ['current_overdue', '当前逾期', formatBoolean],
  ], credit);
  const accounts = unbox(credit.open_accounts) || [];
  const accountMeta = metadata(credit.open_accounts);
  return fields + '<h4>账户摘要</h4>' + table(['类型', '余额', '额度', '已用', '来源', '精度'], accounts.map(account => [
    cell(typeNames[unbox(account.kind)] || '未知'), cell(formatMoney(account.balance)), cell(formatMoney(account.limit)), cell(formatMoney(account.used)), cell(accountMeta.source), cell(accountMeta.precision),
  ]));
}

function renderGuides(logs = []) {
  const rows = logs.flatMap(log => {
    const clicked = Boolean(log.question_clicked);
    const questions = clicked ? [log.question_clicked] : log.questions_shown || [];
    return questions.map(question => [cell(formatTime(log.at)), cell(clicked ? '点击' : '展示'), cell(question), cell(pathNames[log.tier_type]), cell(tierNames[log.tier])]);
  });
  return table(['北京时间', '操作', '问题', '资料路径', '内部档位'], rows);
}

function renderMessages(messages = []) {
  if (!messages.length) return '<p class="empty-state">暂无对话</p>';
  return `<div class="conversation-log">${messages.map(message => {
    const blocked = Boolean(message.blocked_text);
    const validation = message.validation === 'passed' ? '' : message.validation;
    const warning = blocked || message.failure_reason || validation;
    return `<article class="chat-record ${message.role === 'user' ? 'from-user' : 'from-assistant'}${warning ? ' blocked-record' : ''}">
      <div class="record-meta"><strong>${message.role === 'user' ? '用户' : '管家'}</strong><time>${cell(formatTime(message.at))}</time></div>
      <p class="message-text">${cell(message.text)}</p>
      ${warning ? `<div class="blocked-reason"><strong>${blocked ? '已拦截' : '回复异常'}</strong><p>${cell(reasonName(message.failure_reason || validation))}</p>${blocked ? `<p class="message-text">拦截原文</p><blockquote>${cell(message.blocked_text)}</blockquote>` : ''}</div>` : ''}
    </article>`;
  }).join('')}</div>`;
}

function renderModelCalls(events = []) {
  const rows = events.filter(event => event.name === 'model_call').map(event => {
    const log = event.props || {};
    const calls = (log.tool_calls || []).map(call => `${toolNames[call.name] || '未知工具'}（${reasonName(call.status)}）`).join('、') || '无';
    return [cell(formatTime(event.at)), cell(log.kind === 'vision' ? '图片识别' : '问答'), cell(log.model),
      cell(numeric(log.duration_ms) == null ? '未知' : `${formatCount(log.duration_ms)} 毫秒`), cell(formatCount(log.input_tokens)), cell(formatCount(log.output_tokens)),
      cell(calls), cell(formatBoolean(log.success)), cell(reasonName(log.error || log.validation))];
  });
  return table(['北京时间', '用途', '模型', '耗时', '输入词元', '输出词元', '工具与执行结果', '成功', '校验或失败原因'], rows);
}

function reviewForm(state) {
  const choices = [[null, '无法分层'], [1, '层 1'], [2, '层 2'], [3, '层 3'], [4, '层 4']];
  const selected = state.reviewed_tier ?? null;
  return `<form id="review" class="card stack"><h3>人工复核</h3><label>分层<select name="tier">${choices.map(([tier, label]) => `<option value="${tier ?? ''}"${selected === tier ? ' selected' : ''}>${label}</option>`).join('')}</select></label><label>复核依据<textarea name="basis" required maxlength="2000"></textarea></label><button class="btn btn--primary">保存复核</button></form>`;
}

function contactForm() {
  return '<form id="contact" class="card stack"><h3>实际联系登记</h3><label>方式<select name="method"><option value="phone">电话</option><option value="wechat">企业微信</option><option value="other">其他</option></select></label><label>实际联系时间（北京时间）<input name="contacted_at" type="datetime-local" required></label><label>备注<textarea name="basis" required maxlength="2000"></textarea></label><button class="btn btn--primary">登记实际联系</button></form>';
}

export function renderDetail(state = {}) {
  const suggestion = state.suggested || {};
  const tier = tierNames[state.detailTier || state.quickTier] || '未知';
  const reviews = (state.tierHistory || []).map(item => [cell(formatTime(item.at || item.updated_at)), cell(tierLabel(item.tier)), cell(item.basis), cell(item.reviewer), cell(item.version)]);
  const contacts = state.contactRegistrations || (state.events || []).filter(event => event.name === 'contact_made').map(event => ({ ...event.props, at: event.at }));
  const contactRows = contacts.map(item => [cell(formatTime(item.contacted_at || item.at)), cell(contactNames[item.method]), cell(item.basis), cell(item.reviewer), cell(formatTime(item.at)), cell(item.version)]);
  return `<button data-back class="btn btn--text">返回列表</button><div class="view-heading"><h2>会话详情</h2><p class="session-id">${cell(state.user_id)}</p></div>
    <article class="card suggestion-card"><h3>建议：${[1, 2, 3, 4].includes(suggestion.tier) ? `层 ${suggestion.tier}` : '无法分层'}</h3><p>${cell(suggestion.basis)}</p>
      ${suggestion.living_assumed ? `<p class="assumption">生活费按底线 ${formatMoney(3000)}假设</p>` : ''}
      <dl class="summary-pairs"><div><dt>内部档位</dt><dd>${cell(tier)}</dd></div><div><dt>人工复核</dt><dd>${cell(state.tierReview ? tierLabel(state.reviewed_tier) : '未复核')}</dd></div></dl>
    </article>
    <div class="admin-columns">${reviewForm(state)}${contactForm()}</div>
    ${section('分层历史', table(['北京时间', '分层', '依据', '研究员', '版本'], reviews))}
    ${section('联系登记记录', table(['实际联系时间', '方式', '备注', '登记人', '登记时间', '版本'], contactRows))}
    <div class="admin-columns">${section('快速档案', fieldTable([['total_debt', '总负债', formatMoney], ['monthly_payment', '月供合计', formatMoney], ['monthly_income', '月工资', formatMoney]], state.quick))}
      ${section('收入与支出', fieldTable([['monthly_income', '月收入', formatMoney], ['essential_expense', '必要生活支出', formatMoney], ['initial_cash', '期初现金', formatMoney]], state.profile))}</div>
    ${section('压力分析', renderPressure(state.pressure))}
    ${section('已确认借款', renderLoans(state.loans))}
    ${section('征信摘要', renderCredit(state.credit_summary))}
    ${section('引导展示与点击', renderGuides(state.guideLogs))}
    ${section('对话与拦截记录', renderMessages(state.messages))}
    ${section('模型调用留痕', renderModelCalls(state.events))}${rawData(state)}`;
}

export function renderSessions(data = {}) {
  const queueNames = { crisis: '危机', legal: '法律支持', handoff: '转人工' };
  const rows = (data.items || []).map(item => [
    `<button class="session-link" data-session="${escapeHTML(item.user_id)}">${cell(item.user_id)}</button>`,
    cell(formatTime(item.created_at)), cell(formatTime(item.last_activity_at)), cell(pathNames[item.path]), cell(formatBoolean(item.list_complete)),
    cell((item.pending || []).map(kind => queueNames[kind] || '未知').join('、') || '无'), cell(item.reviewed ? tierLabel(item.reviewed_tier) : '未复核'),
  ]);
  return `<div class="view-heading"><h2>会话列表</h2><p class="muted">时间均为北京时间</p></div>${section('会话', table(['匿名编号', '创建时间', '最后活动', '路径', '清单完成', '待处理', '人工层'], rows))}${rawData(data)}`;
}

export function renderQueue(data = {}) {
  const items = data.items || [];
  const cards = items.map(item => {
    const title = item.kind === 'crisis' ? '危机 · 优先处理' : item.kind === 'legal' ? '法律支持' : '转人工';
    const rows = [['发生时间', formatTime(item.at)], ['原因', reasonName(item.reason)], ['处理人', item.reviewer], ['处理时间', formatTime(item.processed_at)], ['处理备注', item.basis]];
    return `<article class="card stack ${item.kind === 'crisis' ? 'urgent' : ''}"><h3>${title} · ${item.status === 'handled' ? '已处理' : '待处理'}</h3>
      <button class="session-link" data-session="${escapeHTML(item.user_id)}">${cell(item.user_id)}</button>${table(['项目', '记录'], rows.map(row => row.map(cell)))}
      <form class="stack" data-queue="${escapeHTML(item.event_id)}" data-id="${escapeHTML(item.user_id)}"><label>状态<select name="status"><option value="handled"${item.status === 'handled' ? ' selected' : ''}>已处理</option><option value="pending"${item.status === 'pending' ? ' selected' : ''}>待处理</option></select></label><label>处理备注<textarea name="basis" required maxlength="2000"></textarea></label><button class="btn btn--primary">保存处理</button></form></article>`;
  }).join('');
  return `<div class="view-heading"><h2>待处理队列</h2></div>${cards || '<p class="empty-state">暂无待办记录</p>'}${rawData(data)}`;
}
