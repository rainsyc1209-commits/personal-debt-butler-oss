import { createHash } from 'node:crypto';
import { calculate } from './calc.mjs';
import { addEvent } from './flow.mjs';
import { toolDefinitions } from './llm/tools.mjs';

export function selectCohort(users, search) {
  const from = search.get('from'), to = search.get('to');
  for (const day of [from, to]) if (day && (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day)) throw new Error('日期格式有误');
  if (from && to && from > to) throw new Error('日期范围有误');
  const day = at => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at));
  const inRange = at => (!from || day(at) >= from) && (!to || day(at) <= to);
  const cohort = users.filter(state => inRange(state.created_at));
  return { users: cohort, events: cohort.flatMap(state => state.events.filter(event => inRange(event.at))) };
}

export function queueFor(state) {
  return state.events.flatMap((event, index) => {
    const crisis = event.name === 'crisis_trigger';
    const legal = event.name === 'user_question' && event.props.intent === 'legal';
    const handoff = event.name === 'human_handoff' && event.props.reason !== 'crisis_pending_local_review';
    if (!crisis && !legal && !handoff) return [];
    return [{ user_id: state.user_id, event_id: String(index), kind: crisis ? 'crisis' : legal ? 'legal' : 'handoff', reason: crisis ? 'crisis' : legal ? 'legal' : event.props.reason, at: event.at, status: 'pending', ...state.queueUpdates?.[index] }];
  });
}

export function csv(rows) {
  return '\uFEFF' + rows.map(row => row.map(value => {
    let text = String(value ?? '');
    if (/^[\s]*[=+\-@]/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
  }).join(',')).join('\r\n');
}

function reviewFields(body) {
  if (typeof body.reviewer !== 'string' || !body.reviewer.trim() || body.reviewer.length > 80) throw new Error('请填写研究员代号');
  if (typeof body.basis !== 'string' || !body.basis.trim() || body.basis.length > 2000) throw new Error('请填写依据或处理备注');
  return { reviewer: body.reviewer.trim(), basis: body.basis.trim() };
}

const usageClock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const usageModes = new Set(['mock', 'openai-compatible', 'unknown']);
const uploadModes = new Set([...usageModes, 'credit_pdf_text', 'credit_pdf_ocr', 'credit_pdf_vision', 'scan']);
const usageTools = new Set([
  ...toolDefinitions.map(tool => tool.function.name),
  'align_accounts', 'detail_tier', 'discrepancy', 'progress',
]);
const usageEvents = new Set(('cannot_help_shown consent_accept contact_click contact_made contact_shown crisis_trigger ' +
  'data_delete detail_choice exit first_result_shown guide_click guide_shown handoff_click human_handoff list_complete ' +
  'loan_confirm model_call page_enter page_leave pressure_shown queue_update quick_profile_complete report_shown task_start tier_review ' +
  'tool_open upload_result upload_submit user_question').split(' '));
const usageIntents = new Set(('admission agent cannot_help collection crisis dialogue flow fraud legal loan_intake_clarification ' +
  'loan_intake_receipt model_failure need_details negotiation paidAgent pressure product promise qa question report thirdParty upload').split(' '));
const usageValidation = new Set(('passed failed number_validation output_forbidden knowledge_missing knowledge_disclosure ' +
  'timeout http_error network_error invalid_json invalid_response tool_round_limit tool_error secret_output not_configured provider_error').split(' '));
const usageTypes = new Set(['auto', 'credit_report', 'credit_pdf_text', 'repayment_plan', 'statement', 'quote', 'unknown']);
const usageCategories = {
  kind: new Set(['qa', 'vision']),
  validation: usageValidation,
  type: usageTypes,
  reason: new Set([...usageValidation, ...[...usageValidation].map(reason => 'model_' + reason),
    'fallback', 'other', 'cannot_help', 'crisis_pending_local_review', 'seven_days_inactive']),
  trigger_type: usageIntents,
  intent: usageIntents,
  tier_type: new Set(['quick', 'detail']),
  choice: new Set(['detail', 'skip']),
  page: new Set(['chat', 'overview', 'data']),
  scope: new Set(['all', 'loans', 'profile', 'credit', 'uploads']),
  channel: new Set(['local']),
};
const usageTiers = new Set(['low', 'middle', 'high', 'unknown', 1, 2, 3, 4]);
const usageCounts = ['duration_ms', 'duration_seconds', 'started_at', 'input_tokens', 'output_tokens', 'pages', 'fields_count'];

function usageAt(value) {
  const at = Date.parse(value);
  return Number.isFinite(at) ? usageClock.format(at) : '';
}

function usageToolNames(calls) {
  return (Array.isArray(calls) ? calls : []).map(call => typeof call === 'string' ? call : call?.name)
    .filter(name => usageTools.has(name));
}

function usageEventProps(name, props = {}) {
  const source = props || {};
  const p = {};
  for (const [key, allowed] of Object.entries(usageCategories)) {
    if (allowed.has(source[key])) p[key] = source[key];
  }
  for (const key of usageCounts) {
    if (source[key] === null || Number.isSafeInteger(source[key]) && source[key] >= 0) p[key] = source[key];
  }
  for (const key of ['success', 'substantive']) {
    if (typeof source[key] === 'boolean') p[key] = source[key];
  }
  for (const key of ['tier', 'quick_tier']) {
    if (usageTiers.has(source[key])) p[key] = source[key];
  }
  if (name === 'model_call') {
    // The provider records the server-configured model identifier.
    if (typeof source.model === 'string' && /^[A-Za-z][A-Za-z0-9._:/-]{0,127}$/.test(source.model)) p.model = source.model;
    p.tools = usageToolNames(source.tool_calls);
  }
  return p;
}

function usageReport(states, now) {
  const users = [], tools = [], uploads = [], events = [];
  for (const state of states) {
    // The raw session ID is also an access credential.
    const u = createHash('sha256').update('usage:' + state.user_id).digest('hex');
    const mode = state.site?.mode;
    users.push({ u, mode: usageModes.has(mode) ? mode : 'unknown', at: usageAt(state.created_at) });
    for (const message of state.messages || []) {
      for (const name of usageToolNames(message.tool_calls)) {
        tools.push({ u, at: usageAt(message.at), name, intent: usageIntents.has(message.intent) ? message.intent : '',
          ok: message.numbers_checked !== false });
      }
    }
    for (const upload of state.uploads || []) {
      uploads.push({ u, type: usageTypes.has(upload.type) ? upload.type : null,
        mode: uploadModes.has(upload.recognition_mode) ? upload.recognition_mode : 'unknown',
        fields: Number.isSafeInteger(upload.fields_recognized) && upload.fields_recognized >= 0 ? upload.fields_recognized : null,
        at: usageAt(upload.recognized_at) });
    }
    for (const { name, at, props } of state.events) {
      if (usageEvents.has(name)) events.push({ u, name, at: usageAt(at), p: usageEventProps(name, props) });
    }
  }
  return { generated: usageAt(now), users, tools, uploads, events };
}

export async function adminRoute(request, response, url, { store, send, jsonBody, now }) {
  if (request.method === 'GET' && url.pathname === '/api/admin/usage') {
    return send(response, 200, usageReport(store.all(), now));
  }
  const parts = url.pathname.split('/').slice(3);
  if (request.method === 'GET' && ['dashboard', 'export.csv'].includes(parts[0])) {
    const cohort = selectCohort(store.all(), url.searchParams);
    const dashboard = await calculate('research_metrics', cohort);
    if (parts[0] === 'dashboard') return send(response, 200, dashboard);
    const rows = [['section', 'item', 'value', 'denominator', 'ratio']];
    for (const [key, ratio] of Object.entries(dashboard.ratios)) {
      if (key === 'tier_distribution') for (const [tier, entry] of Object.entries(ratio)) rows.push(['tier', tier, entry.numerator, entry.denominator, entry.ratio]);
      else rows.push(['core', key, ratio.numerator, ratio.denominator, ratio.ratio]);
    }
    for (const [key, value] of Object.entries(dashboard.funnel)) rows.push(['funnel', key, value]);
    for (const item of dashboard.guides) rows.push(['guide', item.question, item.clicks, item.shown, item.rate.ratio]);
    for (const [key, value] of Object.entries(dashboard.cannot_help)) rows.push(['cannot_help', key, value]);
    rows.push(['handoff', 'clicks', dashboard.handoff_clicks]);
    for (const [key, value] of Object.entries(dashboard.model)) if (typeof value !== 'object') rows.push(['model', key, value]);
    rows.push(['model', 'failure_rate', dashboard.model.failure_rate.numerator, dashboard.model.failure_rate.denominator, dashboard.model.failure_rate.ratio]);
    for (const state of cohort.users) rows.push(['session', state.user_id, state.reviewed_tier ?? 'unknown', state.detailed ? 'detail' : 'quick']);
    response.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="research.csv"', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    return response.end(csv(rows));
  }
  if (parts[0] === 'queue' && request.method === 'GET') {
    const cohort = selectCohort(store.all(), url.searchParams).users;
    const items = cohort.flatMap(queueFor).filter(item => !url.searchParams.get('status') || item.status === url.searchParams.get('status'));
    items.sort((a, b) => Number(b.kind === 'crisis') - Number(a.kind === 'crisis') || b.at.localeCompare(a.at));
    return send(response, 200, { items });
  }
  if (parts[0] !== 'sessions') return send(response, 404, { error: '接口不存在' });
  if (!parts[1] && request.method === 'GET') {
    let users = selectCohort(store.all(), url.searchParams).users;
    const path = url.searchParams.get('path'), reviewed = url.searchParams.get('reviewed'), pending = url.searchParams.get('pending');
    users = users.filter(state => (!path || (state.detailed ? 'detail' : 'quick') === path) && (!reviewed || (state.tierReview ? 'yes' : 'no') === reviewed) && (!pending || String(queueFor(state).some(item => item.status === 'pending')) === pending));
    const items = await Promise.all(users.map(async state => ({ user_id: state.user_id, created_at: state.created_at, last_activity_at: state.last_activity_at || state.created_at,
      path: state.detailed ? 'detail' : 'quick', list_complete: (await calculate('progress', state)).list_complete, pending: queueFor(state).filter(item => item.status === 'pending').map(item => item.kind), reviewed: Boolean(state.tierReview), reviewed_tier: state.reviewed_tier ?? null })));
    items.sort((a, b) => b.last_activity_at.localeCompare(a.last_activity_at) || a.user_id.localeCompare(b.user_id));
    return send(response, 200, { items });
  }
  const state = store.get(parts[1]);
  if (!state) return send(response, 404, { error: '会话不存在或已删除' });
  if (request.method === 'GET' && !parts[2]) return send(response, 200, { ...state, suggested: await calculate('research_tier', { state }), queue: queueFor(state) });
  if (request.method !== 'POST') return send(response, 405, { error: '请求方式有误' });
  const body = await jsonBody(request);
  const audit = { ...reviewFields(body), at: now, version: 'stage2-v1.1' };
  if (parts[2] === 'review') {
    if (![1, 2, 3, 4, null].includes(body.tier)) throw new Error('请选择分层或无法分层');
    state.tierHistory = [...(state.tierHistory || []), { ...audit, tier: body.tier }];
    state.reviewed_tier = body.tier;
    state.tierReview = audit;
    state.layer4 = body.tier === 4 || state.tierCandidate === 4;
    if (state.layer4) state.contacts = [];
    addEvent(state, 'tier_review', { ...audit, tier: body.tier }, now);
  } else if (parts[2] === 'contact') {
    if (state.layer4) throw new Error('该用户不展示联系方式，请在专业支持队列记录跟进');
    if (!['phone', 'wechat', 'other'].includes(body.method) || typeof body.contacted_at !== 'string' || Number.isNaN(Date.parse(body.contacted_at))) throw new Error('联系信息有误');
    const contact = { ...audit, method: body.method, contacted_at: new Date(body.contacted_at).toISOString() };
    state.contactRegistrations = [...(state.contactRegistrations || []), contact];
    if (state.contacts.at(-1)) state.contacts.at(-1).contacted_at = contact.contacted_at;
    addEvent(state, 'contact_made', contact, now);
  } else if (parts[2] === 'queue') {
    if (!queueFor(state).some(item => item.event_id === parts[3]) || !['pending', 'handled'].includes(body.status)) throw new Error('待办状态有误');
    state.queueUpdates = { ...state.queueUpdates, [parts[3]]: { reviewer: audit.reviewer, basis: audit.basis, processed_at: now, version: audit.version, status: body.status } };
    addEvent(state, 'queue_update', { ...audit, event_id: parts[3], status: body.status }, now);
  } else return send(response, 404, { error: '接口不存在' });
  store.save(state);
  return send(response, 200, { saved: true });
}
