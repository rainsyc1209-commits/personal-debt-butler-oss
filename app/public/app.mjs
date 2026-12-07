import { escapeHTML, basis, renderTimeline, shouldSendOnEnter, scrollChatToEnd, typeLabels, creditLabels, creditValues, renderCreditConfirmation } from './chat-render.mjs';
const root = document.querySelector('#app');
const dialog = document.querySelector('#dialog');
const feedback = document.querySelector('#feedback');
const pilotSession = document.documentElement?.dataset.pilotSession;
const exampleSession = pilotSession === 'example';
const sessionKey = pilotSession ? `debt-${pilotSession}-session` : 'debt-session';
const workspaceKey = pilotSession ? `debt-${pilotSession}-workspace` : 'debt-workspace';
let sessionId = localStorage.getItem(sessionKey);
let state;
let page = 'home';
let mode = 'debt';
let lastMode = localStorage.getItem(workspaceKey);
const chatScroll = new Map();
const guideAnchors = new Map();
let navigationVersion = 0;
let consentNext;
let reviewEntry;
const composerDrafts = new Map();
const formDrafts = new Map();
let overview;
let currentLoan;
let busy = false;
let pendingRetry;
let quoteDraft = {};
let site = {};
let uploadNotice;
let uploadActive = false;
let uploadNoticeTimer;
const dwellPages = new Set(['chat', 'overview', 'data']);
let pageVisit;
let navigationEvents = Promise.resolve();

const workspaces = {
  debt: {
    title: '债务整理', description: '记下借款和还款信息，逐笔核对后看总览。',
    opening: '我可以帮你整理每笔欠款、月供和还款日，核对还款计划或征信摘要，再生成债务总览。你可以先告诉我总欠款、每月还款和月收入，也可以直接上传资料。',
    prompt: '说说你的欠款、月供，或者发一份资料',
  },
  knowledge: {
    title: '知识科普', description: '读懂年化、征信、还款方式和贷款术语。',
    opening: '我可以用通俗的话解释年化利率、还款方式、征信查询和贷款术语。你可以直接发来想弄懂的概念，也可以从下面选一个问题。',
    prompt: '想弄懂什么？',
    examples: ['什么是等额本息？', '名义年化和有效年化有什么区别？', '征信上的查询记录会有什么影响？'],
  },
  expert: {
    title: '专家咨询', description: '问具体的债务问题，梳理可行条件和下一步。',
    opening: '我可以帮你分析还款压力、梳理银行准入可能涉及的条件，也可以比较不同的还款方案。你可以先说最想解决的问题，需要时再补充个人情况。',
    prompt: '输入你最想解决的问题',
    examples: ['怎么才能把多笔网贷整合成一笔银行贷款？', '月供压力大时，应该先核对哪些信息？'],
  },
};
const secondaryPages = ['overview', 'data', 'refi'];
const pagesWithSession = [...secondaryPages, 'loan', 'quote', 'explain'];
const draftForms = '#loan-form, #profile-form, #refi-form, #quote-form, #prepay-form, #order-form, #credit-form';
const formKey = form => form.id + (form.id === 'loan-form' ? ':' + form.dataset.id : '') + (form.id === 'credit-form' ? ':' + JSON.stringify(state.creditDraft) : '');

const labels = { remaining_principal: '剩余本金', monthly_payment: '月供', remaining_terms: '剩余期数', due_day: '还款日', overdue: '是否逾期', original_principal: '借款本金（选填）', total_terms: '总期数（选填）' };

const e = escapeHTML;
// crypto.randomUUID is unavailable on plain-HTTP LAN origins (insecure context).
const randomId = () => globalThis.crypto?.randomUUID?.() ?? 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
const button = (label, action, extra = '', kind = 'secondary') => `<button type="button" class="btn btn--${kind}" data-action="${action}" ${extra}>${e(label)}</button>`;
const row = (label, display, field = '') => `<div class="field"><span class="field__label">${e(label)}</span><span class="field__value" ${field ? `data-field="${e(field)}"` : ''}>${e(display ?? '未知')}</span></div>`;
const input = (name, label, value = '', options = {}) => `<label class="form-field"><span class="form-field__label">${e(label)}</span><input class="input" name="${e(name)}" data-field="${e(name)}" value="${e(value ?? '')}" type="number" inputmode="decimal" min="${options.negative ? '' : '0'}" step="any" ${options.required ? 'required' : ''}></label>`;
const select = (name, label, choices, value = '') => `<label class="form-field"><span class="form-field__label">${e(label)}</span><select class="select" name="${e(name)}">${choices.map(([key, text]) => `<option value="${e(key)}" ${String(value) === String(key) ? 'selected' : ''}>${e(text)}</option>`).join('')}</select></label>`;

function errorMessage(error, retry) {
  feedback.hidden = false;
  feedback.innerHTML = `<p>${e(error.message || '暂时没有连上，请重试')}</p>${retry ? button('重试', 'retry') : ''}${button('关闭', 'dismiss')}`;
  pendingRetry = retry;
}

async function api(path, { method = 'GET', data, bytes, headers = {}, keepalive = false } = {}) {
  const response = await fetch(path, { method, headers: { ...(sessionId ? { 'X-Session-ID': sessionId } : {}), ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: bytes || (data ? JSON.stringify(data) : undefined), keepalive });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || '处理未完成，请重试'), { status: response.status });
  return result;
}

function sendNavigationEvent(data) {
  const headers = { 'X-Session-ID': sessionId };
  const request = navigationEvents.then(() => api('/api/events', { method: 'POST', data, headers, keepalive: true }));
  navigationEvents = request.catch(() => {});
  return navigationEvents;
}

function enterPage() {
  if (pageVisit || document.hidden || !state?.consent || !dwellPages.has(page)) return;
  pageVisit = { page, started_at: Date.now() };
  sendNavigationEvent({ name: 'page_enter', props: pageVisit });
}

function leavePage() {
  if (!pageVisit) return;
  const { page, started_at } = pageVisit;
  pageVisit = undefined;
  sendNavigationEvent({ name: 'page_leave', props: { page, duration_seconds: Math.round((Date.now() - started_at) / 1000) } });
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) leavePage();
  else enterPage();
});

async function run(work, { renderAfter = true, onSuccess, pendingText } = {}) {
  if (busy) return;
  busy = true;
  root.setAttribute('aria-busy', 'true');
  const pending = document.createElement('p');
  pending.className = 'pending';
  pending.setAttribute('role', 'status');
  pending.textContent = '正在分析…';
  const history = document.querySelector('#chat-history');
  let outgoing;
  if (history && pendingText) {
    outgoing = document.createElement('div');
    outgoing.className = 'bubble bubble--user';
    outgoing.textContent = pendingText;
    history.append(outgoing);
  }
  history?.append(pending);
  scrollChatToEnd(history);
  let succeeded = false;
  try {
    await work();
    feedback.hidden = true;
    if (renderAfter) render();
    succeeded = true;
  } catch (error) { errorMessage(error, () => run(work, { renderAfter, onSuccess, pendingText })); }
  finally { busy = false; outgoing?.remove(); pending.remove(); root.setAttribute('aria-busy', 'false'); }
  if (succeeded) await onSuccess?.();
}

async function chat(data) {
  if (Object.hasOwn(data, 'text') && !data.text?.trim() && !data.action) return;
  const originMode = mode;
  if (!state?.consent) return askConsent(() => chat(data));
  const request = { ...data, workspace: originMode, request_id: randomId() };
  const originPage = page;
  // Retrying closes over the same id, so a lost response cannot save twice.
  await run(async () => {
    state = await api('/api/chat', { method: 'POST', data: request });
    if (data.text != null && composerDrafts.get(originMode) === data.text) composerDrafts.delete(originMode);
    if (state.navigate && page === originPage && mode === originMode) {
      if (state.navigate === 'quote') quoteDraft = state.quoteDraft || {};
      await navigate(state.navigate);
    }
  }, { pendingText: data.text?.trim() });
}

function topbar(title, subtitle = '') {
  return `<header class="topbar workspace-topbar"><div class="topbar-inner">${button('‹ 返回', 'back', 'aria-label="返回上一页"', 'text')}<div class="topbar__title">${e(title)}${subtitle ? `<div class="topbar__subtitle">${e(subtitle)}</div>` : ''}</div>${page === 'chat' && state?.consent ? button('总览', 'page', 'data-page="overview"', 'text') : ''}</div></header>`;
}

function tabs() {
  return `<nav class="tabbar" aria-label="主导航">${[['chat', '管家'], ['overview', '总览'], ['data', '我的数据']].map(([id, text]) => `<button ${!state?.consent && id !== 'chat' ? 'disabled' : ''} class="tabbar__item ${page === id ? 'tabbar__item--active' : ''}" data-action="page" data-page="${id}" aria-current="${page === id ? 'page' : 'false'}">${text}</button>`).join('')}</nav>`;
}

function policy() {
  if (site.product_release) {
    const operator = site.contact_available ? `<p>服务提供者：${e(site.entity_name)}。联系方式：${e(site.phone)}。</p>` : '';
    return `<div class="stack">${operator}<p>为整理债务、测算和回答问题，服务处理你主动提交的借款、收入支出、对话和确认的征信摘要。</p><p>对话模型可能处理当前问题、近期对话和已确认资料摘要。截图由识别服务处理。文字版征信 PDF 由服务端解析，扫描版优先使用服务端文字识别，无法处理时会将页面图像交给识别服务。上传原件用于本次处理，结束后丢弃。</p><p>请先遮盖身份证号、手机号和账号。识别摘要经你确认才保存。你可在「我的数据」删除已保存内容或撤回同意。请妥善保管当前设备。</p></div>`;
  }
  if (site.demo_only_uploads) return '<div class="stack"><p>仅使用虚构资料体验。请勿输入真实姓名、账号或债务资料。</p><p>示例和对话暂存在内测服务的内存中，服务重启后会清除。你可以在「我的数据」里删除本次体验的数据。</p></div>';
  return `<div class="stack"><p>个人信息处理者为${e(site.entity_name || '【主体名称待法务确认】')}。联系信息：${e(site.phone || '待确认')}。</p><p>本地试用收集你主动提交的借款、快速档案、收入支出、勾选的征信摘要，以及对话和操作记录，用于你要求的债务计算与试用指标统计。</p><p>数据保存在本机服务端，直至你删除。浏览器只保存会话标识和当前页面。持有会话标识的人可以访问这份数据，请妥善保管当前设备。</p><p>${site.mode === 'openai-compatible' ? '当前问答和截图由已配置的模型处理。问答会发送当前问题、最近对话和已确认资料摘要。文字版征信 PDF 在本机解析，扫描版优先使用本机文字识别，本机识别引擎不可用时会发送渲染页面给已配置的模型。上传原件仅在内存中使用，结束后丢弃。' : '文字版征信 PDF 在本机解析。截图和扫描版 PDF 使用虚构识别结果，问答在本机模拟。上传原件仅在内存中使用，结束后丢弃。'}</p><p>识别摘要经你确认后保存。你可以在“我的数据”按组删除，或撤回同意并删除全部数据。全部删除包括可关联你的对话、联系记录和埋点。</p><p>隐私文本版本：${e(site.privacy_version)}。正式隐私文本与保存期限待法务确认，当前版本供本地验证。</p></div>`;
}

function homePage() {
  const resume = state?.messages?.length ? button('继续上次对话', 'workspace', 'data-mode="' + e(Object.hasOwn(workspaces, lastMode) ? lastMode : mode) + '"', 'secondary') : '';
  const pilotLink = site.demo_only_uploads ? exampleSession
    ? '<a class="btn btn--text" href="/phone">返回内测首页</a>'
    : '<a class="btn btn--text" href="/example">查看完整示例</a>' : '';
  return `<header class="workspace-topbar home-topbar"><div class="topbar-inner"><div class="workspace-brand"><span class="brand-mark" aria-hidden="true"></span>个人债务管家</div>${resume}</div></header>
    <main class="page__content workspace-home">
      <section class="home-intro"><div class="home-intro__copy"><h1>把债务理清楚</h1><p>从账单、一个概念，或你最想解决的问题开始。</p></div><div class="home-orb" aria-hidden="true"><span></span></div></section>
      <div class="workspace-cards">${Object.entries(workspaces).map(([id, workspace]) => `<button type="button" class="workspace-card workspace-card--${id}" data-action="workspace" data-mode="${id}"><span class="workspace-card__mark" aria-hidden="true"></span><strong>${e(workspace.title)}</strong><span class="workspace-card__text">${e(workspace.description)}</span><span class="workspace-card__arrow" aria-hidden="true">→</span></button>`).join('')}</div>
      <div class="home-footer">${button('隐私与数据说明', 'privacy', '', 'text')}${pilotLink}${site.demo_only_uploads ? '<p class="notice">朋友内测 · 请使用虚构资料</p>' : ''}</div>
    </main>`;
}

function askConsent(next) {
  if (state?.consent) return next();
  if (!state) return errorMessage(new Error('正在恢复会话，请稍后重试'));
  consentNext = next;
  showDialog(`<form id="consent-form" class="stack"><h2>提交前确认隐私设置</h2><p>同意后，才会提交你的消息或资料。</p><label class="checkbox"><input name="privacy" type="checkbox" data-consent="privacy"><span>我已阅读并同意隐私政策</span></label><label class="checkbox"><input name="sensitive" type="checkbox" data-consent="sensitive"><span>${site.demo_only_uploads ? '我同意以虚构债务和征信资料完成内测' : '我单独同意处理我主动提供的债务、征信等敏感个人信息'}</span></label><details><summary>隐私与数据说明</summary>${policy()}</details><div class="button-row"><button class="btn btn--primary" data-action="start" type="submit" disabled>同意并继续</button>${button('返回', 'close-dialog', '', 'text')}</div></form>`);
}

function pressure(result = state.pressure) {
  if (!result) return '';
  return `<article class="finding-card"><div class="card__header"><h2 class="card__title">你的压力主要在这里</h2><span class="estimate-badge">按所给资料</span></div>${row('月供收入比', result.display.R, 'payment_income_ratio')}${row('总负债约等于工资', result.display.Y, 'debt_years')}${row('还完月供每月剩余', result.display.S, 'remaining_income')}<div class="stack section">${result.pressure_points.map(point => `<p class="notice notice--warning">${e(point)}</p>`).join('')}</div><details class="basis-fold"><summary>依据</summary><div class="basis-fold__content">快速档案来自对话或区间选择，保留原有精度。区间数值按约数分析。计算调用 quick_pressure，生活底线使用已填支出或规则假设值。</div></details></article>`;
}

function options(items = state.options || []) {
  if (site.product_release && !site.contact_available) items = items.filter(option => option.action !== 'handoff');
  return `<div class="quick-replies quick-replies--vertical">${items.map(option => `<button class="quick-reply" data-action="option" data-index="${state.options.indexOf(option)}">${e(option.label)}</button>`).join('')}</div>`;
}

function confirmation(loan, active = true) {
  return `<article class="confirm-card" data-list="loans"><div class="card__header"><h2 class="card__title">我记下了 · ${e(loan.display_name)}</h2><span class="source-tag">${e(loan.type.display)}</span></div>${loan.fields.map(field => `<div class="field"><span class="field__label">${e(field.label)}</span><div class="field__side"><span class="field__value" data-field="${e(field.key)}">${e(field.display)}</span><span class="source-tag">${e(field.source_label)}</span><span class="precision-tag">${e(field.precision === '高' ? '明确' : field.precision === '中' ? '大概' : '未知')}</span></div></div>`).join('')}${!active || state.stage === 'credit_confirm' ? '' : state.stage === 'loan_confirm' ? `<div class="button-row section">${button('对的', 'confirm-loan', '', 'primary')}${button('改一下', 'edit-draft')}${button('跳过这笔', 'skip-loan', '', 'text')}</div>` : button('改一下', 'edit-draft', '', 'text')}</article>`;
}

function creditConfirmation(data = state.creditDraft, active = true, entry) {
  const mode = state.uploads.findLast(upload => upload.type === 'credit_report')?.recognition_mode;
  return renderCreditConfirmation(data, active, mode, entry?.review);
}

function contact(data = state.contact) {
  if (!data || site.product_release && data.placeholder) return '';
  if (site.product_release) return `<article class="contact-card"><h2 class="card__title">${e(data.title)}</h2><div class="contact-layout section">${data.qr_path ? `<img class="contact-qr" src="${e(data.qr_path)}" alt="企业微信二维码">` : ''}<div class="stack"><span>${e(data.phone)}</span><span>${e(data.hours)}</span>${button('查看联系方式', 'contact-click', '', 'text')}</div></div></article>`;
  return `<article class="contact-card"><h2 class="card__title">${e(data.title)}</h2><div class="contact-layout section">${data.qr_path ? `<img class="contact-qr" src="${e(data.qr_path)}" alt="企业微信二维码">` : '<div class="qr-placeholder" role="img" aria-label="企业微信二维码占位图">企业微信<br>二维码占位</div>'}<div class="stack"><span>${e(data.phone)}</span><span>${e(data.hours)}</span>${button('查看联系方式', 'contact-click', '', 'text')}</div></div><details class="basis-fold"><summary>联系标识</summary><div class="basis-fold__content">${e(data.code)}</div></details>${data.placeholder ? '<p class="notice section">联系方式待配置，当前无法实际添加或拨打。</p>' : ''}</article>`;
}

function report(result = state.report) {
  if (!result) return '';
  return `<article class="finding-card"><h2 class="card__title">我帮你理了一下</h2>${row('逐笔剩余本金', result.summary.display.total_debt)}${row('逐笔月供合计', result.summary.display.monthly_payment)}${row('逐笔月供收入比', result.summary.display.R)}${result.basisChoice === 'quick' ? '<p class="notice">压力与引导依据开始说的合计，逐笔明细用于展示具体还款计划。</p>' : ''}${row('可计算借款中最贵的一笔', result.highest ? `${result.highest.name} ${result.highest.rate}` : '信息不足')}${(result.loan_rates || []).map(rate => row(rate.name + '年化', rate.display)).join('')}${row('最近一次还款', result.calendar.events[0] ? `${result.calendar.events[0].date} ${result.calendar.events[0].display}` : '还款日未知')}${row('还款顺序', result.order.display)}<details class="basis-fold"><summary>依据</summary><div class="basis-fold__content">仅汇总已确认的逐笔资料。未知项目保留未知。调用 summary、loan_rate、order、calendar。</div></details>${button('查看完整总览', 'page', 'data-page="overview"', 'primary')}</article>`;
}

function uploadNoticeContent() {
  if (!uploadNotice) return '';
  return `${e(uploadNotice.text)}${uploadNotice.state === 'failed' ? button('关闭提示', 'dismiss-upload', '', 'text') : ''}`;
}

function uploadStatusBar() {
  return `<div id="upload-status-bar" class="notice" role="status" ${uploadNotice ? '' : 'hidden'}>${uploadNoticeContent()}</div>`;
}

function setUploadNotice(state, text) {
  clearTimeout(uploadNoticeTimer);
  uploadNotice = state ? { state, text } : null;
  const bar = document.querySelector('#upload-status-bar');
  if (bar) {
    bar.hidden = !uploadNotice;
    bar.innerHTML = uploadNoticeContent();
  }
  const modalStatus = dialog.querySelector('#upload-status');
  if (modalStatus) modalStatus.textContent = text || '';
  if (state === 'done') uploadNoticeTimer = setTimeout(() => setUploadNotice(), 5000);
}

function chatPage() {
  const workspace = workspaces[mode];
  const subtitle = site.mode === 'mock' ? '模拟模式' : mode === 'expert' ? 'AI 辅助分析' : '';
  const entries = [...(state?.timeline || [])];
  const cursor = Math.min(guideAnchors.get(mode) ?? entries.length, entries.length);
  entries.splice(cursor, 0, { kind: 'workspace-guide', entry_id: 'workspace-guide-' + mode });
  const examples = workspace.examples?.map(question => button(question, 'example', 'data-question="' + e(question) + '"', 'secondary')).join('') || button('上传资料', 'upload');
  const guide = () => `<div class="chat-opening" data-workspace-guide="${e(mode)}"><span class="guide-avatar" aria-hidden="true"></span><div class="chat-opening__body"><div class="bubble bubble--bot"><strong>${e(workspace.title)}</strong><p>${e(workspace.opening)}</p></div><div class="chat-examples">${examples}</div></div></div>`;
  const timeline = renderTimeline({ ...state, timeline: entries }, { pressure, report, contact, draft: confirmation, credit: creditConfirmation, 'workspace-guide': guide });
  const liveOptions = state?.consent
    ? options(mode === 'debt' ? state.options : state.options.filter(option => ['handoff', 'upload_plan', 'upload_credit'].includes(option.action)))
    : '';
  const showPrevious = (state?.timeline?.length ?? 0) > 1;
  return `${topbar(workspace.title, subtitle)}
    <main class="page__content chat workspace-chat" id="chat-history" aria-live="polite">${timeline}${liveOptions}</main>
    <div class="workspace-composer">${uploadStatusBar()}
      <form id="chat-form" class="chat-input">${button('+', 'upload', 'aria-label="上传资料"', 'text')}<textarea rows="1" class="chat-input__box" name="message" aria-label="告诉管家" placeholder="${e(workspace.prompt)}" maxlength="4000" required>${e(composerDrafts.get(mode) || '')}</textarea><button type="submit" class="btn btn--primary chat-send" data-action="send" aria-label="发送">↑</button></form>
      <div class="composer-tools">${state?.quoteDraft ? button('查看已识别报价', 'page', 'data-page="quote"', 'text') : ''}${showPrevious ? button('回看上一步', 'review-message', '', 'text') : ''}${state?.consent ? button('我的数据', 'page', 'data-page="data"', 'text') : ''}</div>
    </div>`;
}

function overviewPage() {
  if (!overview) return `${topbar('债务总览')}<main class="page__content"><div class="skeleton loading-card"></div></main>${tabs()}`;
  const data = overview;
  if (!data.loans.length) return `${topbar('债务总览')}<main class="page__content empty"><article class="card overview-empty stack"><span class="guide-avatar" aria-hidden="true"></span><h1>还没有已确认的借款</h1><p>确认第一笔借款后，就能在这里看到总览。</p>${button('回到管家', 'page', 'data-page="chat"', 'primary')}</article></main>${tabs()}`;
  return `${topbar('债务总览')}<main class="page__content stack workspace-overview"><article class="summary-card"><span class="muted">剩余本金合计</span><div class="summary-card__amount" data-field="total_principal">${e(data.summary.display.total_debt)}</div><div class="grid-2">${Object.entries({ monthly_payment: '月供合计', monthly_income: '月收入', R: '月供收入比', disposable: '每月可支配' }).map(([key, label]) => `<div class="metric"><div class="metric__label">${label}</div><div class="metric__value">${e(data.summary.display[key])}</div></div>`).join('')}</div></article><section class="stack overview-loans"><h2 class="section__title">你的借款</h2>${data.loans.map(loan => `<article class="loan-card"><div class="card__header"><button class="loan-link" data-action="loan" data-id="${e(loan.loan_id)}"><strong>${e(loan.display_name)}</strong></button><span class="source-tag">${e(loan.type.display)}</span></div>${loan.fields.filter(field => ['remaining_principal', 'monthly_payment', 'due_day', 'overdue'].includes(field.key)).map(field => row(field.label, field.display)).join('')}${row('真实年化', loan.rate.display)}</article>`).join('')}</section><article class="card stack"><h2 class="card__title">还款顺序</h2><form id="order-form" class="stack">${select('strategy', '比较方式', [['avalanche', '先还最贵（雪崩）'], ['snowball', '先还最少（雪球）']])}${input('extra', '每月可多还（元）', '0')}<button class="btn btn--secondary" type="submit">重算</button></form><p>${e(data.order.display)}</p>${data.order.comparison_display ? Object.entries(data.order.comparison_display).map(([key, display]) => row(key === 'avalanche' ? '先还最贵' : '先还最少', display)).join('') : ''}<p class="notice">模拟按当前利率与月供，月供释放后继续用于还款。未计新增借款、利率变化或违约金。</p></article><article class="card stack"><h2 class="card__title">未来三十天还款日历</h2>${data.calendar.events.map(event => `<div>${row(event.date, `${event.name} ${event.display}`)}${event.note ? `<p class="notice">${e(event.note)}</p>` : ''}</div>`).join('') || '<p>还款日未知，去补充。</p>'}${data.calendar.missing_due_days.length ? '<p class="notice">部分还款日未知，日历尚不完整。</p>' : ''}</article><div class="grid-2">${button('算一个报价', 'page', 'data-page="quote"')}${button('算算置换', 'page', 'data-page="refi"')}</div></main>${tabs()}`;
}

function loanEditor(loan) {
  const values = Object.fromEntries(loan.fields.map(field => [field.key, field.value]));
  const isSaved = loan.status === 'confirmed';
  return `${topbar(isSaved ? '借款详情' : '修改草稿')}<main class="page__content stack"><article class="result-card">${row('真实年化', loan.rate.display)}${row('剩余总利息', loan.rate.interest_display)}<p>按已确认现金流反推，保留原来源和精度。</p></article><form id="loan-form" data-id="${e(loan.loan_id)}" data-confirmed="${isSaved}" class="card stack">${select('type', '借款类型', Object.entries(typeLabels), loan.type.value)}${Object.entries(labels).map(([key, label]) => key === 'overdue' ? select(key, label, [['', '未知'], ['false', '否'], ['true', '是']], values[key] == null ? '' : String(values[key])) : input(key, label, values[key])).join('')}<p class="notice">修改的字段来源记录为手填。未知可留空。</p><button type="submit" class="btn btn--primary">${isSaved ? '保存并重算' : '更新草稿，返回核对'}</button></form>${isSaved ? `<form id="prepay-form" class="card stack"> <h2 class="card__title">提前还款测算</h2>${input('amount', '一次性提前还（元）', '', { required: true })}<button class="btn btn--primary" type="submit">测算前后差异</button><div id="prepay-result"></div></form>${button('删除这笔', 'delete-loan', `data-id="${e(loan.loan_id)}"`, 'danger')}` : ''}</main>`;
}

function feeRow() {
  return `<div class="fee-row stack" data-fee>${input('fee_amount', '费用金额（元）')}${input('fee_rate', '或费用率（百分数）')}${select('fee_mode', '收取周期', [['once', '一次性'], ['per_term', '每期']])}<label class="checkbox"><input type="checkbox" name="fee_included"><span>已经包含在本金或每期还款中</span></label>${button('删除这项费用', 'remove-fee', '', 'text')}</div>`;
}

function quotePage() {
  const draft = quoteDraft;
  return `${topbar('报价拆解')}${uploadStatusBar()}<main class="page__content stack"><p class="notice">请先核对计息口径。只填写你确认的数字，未知项留空。</p>${button(site.mode === 'openai-compatible' ? '上传报价截图' : '上传报价截图（模拟）', 'upload-quote')}<form id="quote-form" class="card stack">${input('amount', '借款金额（元）', draft.amount)}${input('received', '实际到账（元）', draft.received)}<div class="grid-2">${input('terms', '期数', draft.terms)}${input('payment', '每期还款（元）', draft.payment)}</div>${input('rate_value', '或填写利率数值', draft.rate_value)}${select('unit', '利率单位', [['monthly', '月息（百分数）'], ['daily_per_mille', '日息（千分之）'], ['daily_per_ten_thousand', '日息（万分之）'], ['annual', '年化（百分数）']], draft.unit || 'monthly')}${select('interest_basis', '利息按什么本金计算', [['', '尚未确认'], ['initial_principal', '按借款本金'], ['remaining_principal', '按剩余本金']])}<div id="fees" class="stack">${draft.fees?.length ? draft.fees.map(feeRow).join('') : ''}</div>${button('添加费用', 'add-fee')}<button type="submit" class="btn btn--primary">算一算</button></form><section id="quote-result" aria-live="polite"></section><p class="notice">这是对你提供的报价的计算，不代表对任何产品的评价或推荐。</p></main>`;
}

function methodSelect(name) {
  return select(name, '还款方式', [['等额本息', '等额本息'], ['等额本金', '等额本金'], ['先息后本', '先息后本'], ['等本等息', '等本等息']]);
}

function refiPage() {
  const loans = overview?.loans || [];
  return `${topbar('置换三情景')}<main class="page__content stack"><p class="notice notice--warning">按所填假设比较现金流，请结合实际合同和费用核对结果。</p><form id="refi-form" class="stack"><article class="card stack"><h2 class="card__title">要结清的旧债</h2>${loans.length ? loans.map(loan => `<div data-old-loan="${e(loan.loan_id)}" class="stack"><label class="checkbox"><input name="include" type="checkbox" checked><span>${e(loan.display_name)}</span></label>${input('principal', '剩余本金（元）', loan.fields.find(field => field.key === 'remaining_principal')?.value)}${input('annual_rate', '合同年化（百分数，需自行核对）')}${input('months_left', '剩余期数', loan.fields.find(field => field.key === 'remaining_terms')?.value)}${methodSelect('method')}${input('prepay_penalty', '提前结清违约金（元）', '0')}</div>`).join('') : '<p>请先回到管家录入并确认旧债。</p>'}</article><article class="card stack"><h2 class="card__title">新方案假设</h2>${input('new_principal', '本金（元）')}${input('new_rate', '合同年化（百分数）')}${input('new_months', '期数')}${methodSelect('new_method')}${input('upfront_fee', '前置费用（元）', '0')}</article><article class="card stack"><h2 class="card__title">垫资假设</h2><label class="checkbox"><input type="checkbox" name="use_bridge" id="bridge-toggle"><span>包含垫资</span></label><div id="bridge-fields" hidden class="stack">${input('bridge_payment', '垫资月供（元）')}${input('bridge_months', '垫资期数')}${input('front_rate', '前段费率（百分数）')}${input('back_rate', '后段费率（百分数）')}${input('financing', '融资金额（元）')}${input('settlement', '结清余额（元）')}${select('bridge_basis', '费用基数', [['当月代还月供', '当月代还月供'], ['累计已垫月供', '累计已垫月供'], ['最后一月一次性结清余额', '最后一月一次性结清余额'], ['累计月供且最后一月按结清余额', '累计月供且最后一月按结清余额']])}<label class="checkbox"><input type="checkbox" name="back_fee_on_failure"><span>失败时仍收后段费用</span></label></div></article><article class="card stack"><h2 class="card__title">现金与收入</h2>${input('initial_cash', '期初现金（元）', state.profile.fields.initial_cash?.value)}${input('monthly_income', '月收入（元）', state.profile.fields.monthly_income?.value)}${input('monthly_essentials', '每月必要支出（元）', state.profile.fields.essential_expense?.value)}<label class="checkbox"><input type="checkbox" name="relies"><span>依赖尚未落实的后续再融资</span></label></article><article class="card stack"><h2 class="card__title">风险情景</h2>${select('plan_type', '风险分支', [['拒贷', '没批下来'], ['部分获批', '只到一部分'], ['延迟到账', '晚到账']])}${input('approved_ratio', '部分到账比例（零到一）')}${input('delay_months', '延迟月数')}</article><button class="btn btn--primary" type="submit">算三种情况</button></form><section id="refi-result" aria-live="polite"></section>${button('了解置换和垫资', 'page', 'data-page="explain"', 'text')}</main>`;
}

function dataPage() {
  return `${topbar('我的数据')}<main class="page__content stack"><article class="card"><div class="card__header"><h2 class="card__title">借款</h2>${button('删除', 'delete-group', 'data-scope="loans"', 'text')}</div>${overview?.loans?.map(loan => row(loan.display_name, loan.fields.find(field => field.key === 'remaining_principal')?.display)).join('') || '<p>还没有已确认的借款</p>'}</article>${[...(state.drafts || []), ...(state.model_drafts || [])].map(loan => confirmation(loan, false)).join('')}<article class="card"><h2 class="card__title">已记录的欠款概况</h2>${row('总欠款', state.profile.display.total_debt)}${row('每月还款', state.profile.display.monthly_payment)}</article><article class="card"><div class="card__header"><h2 class="card__title">收入与支出</h2>${button('删除', 'delete-group', 'data-scope="profile"', 'text')}</div>${row('月收入', state.profile.display.monthly_income)}${row('必要生活支出', state.profile.display.essential_expense)}${button('修改收入与支出', 'edit-profile', '', 'text')}</article><article class="card"><div class="card__header"><h2 class="card__title">征信摘要</h2>${button('删除', 'delete-group', 'data-scope="credit"', 'text')}</div>${Object.entries(state.credit_summary || {}).map(([key, field]) => row(creditLabels[key], creditValues(key, field.value))).join('') || '<p>尚未保存摘要</p>'}</article><article class="card"><div class="card__header"><h2 class="card__title">上传记录</h2>${button('删除', 'delete-group', 'data-scope="uploads"', 'text')}</div>${state.uploads.map(upload => `<p>${e(upload.recognized_at)} · ${e(upload.type === 'credit_report' ? '征信摘要' : '计划或报价截图')}<br>原件已丢弃</p>`).join('') || '<p>没有上传记录</p>'}</article><details class="card"><summary>隐私政策</summary>${policy()}</details><details class="card"><summary>我的同意记录</summary>${row('隐私文本版本', state.consent.version)}${row('隐私同意时间', state.consent.privacy_at)}${row('敏感信息同意时间', state.consent.sensitive_consent_at)}</details>${contact()}${button('删除全部数据并撤回同意', 'delete-all', '', 'danger')}${button('退出本次使用', 'exit', '', 'text')}</main>${tabs()}`;
}

function editProfileDialog() {
  const fields = state.profile.fields;
  showDialog(`<form id="profile-form" class="stack"><h2>确认收入与支出</h2>${input('monthly_income', '月收入（元）', fields.monthly_income?.value)}${input('essential_expense', '必要生活支出（元）', fields.essential_expense?.value)}${input('initial_cash', '期初现金（元）', fields.initial_cash?.value)}<p>未知项留空。确认后按手填来源保存并重新计算。</p><button class="btn btn--primary" type="submit">确认保存</button>${button('返回', 'close-dialog')}</form>`);
  restoreFormDrafts(dialog);
}

function crisisPage() {
  return `<main class="page crisis-page"><div class="crisis-content"><div class="crisis-heading"><h1>先照顾好自己</h1><p class="section">钱的事情总有办法慢慢理，你现在的感受更重要。</p><p>先和一个能陪你的人说说话。</p></div><a class="crisis-card" href="tel:12356"><h2>全国心理援助热线</h2><strong>12356 · 点击拨打</strong></a><div class="crisis-card"><h2>紧急情况</h2><p>如果安全正受到威胁，请立即求助。</p><div class="button-row section"><a class="btn btn--secondary" href="tel:110">110</a><a class="btn btn--secondary" href="tel:120">120</a></div></div><a class="crisis-card" href="sms:"><h2>联系一个你信任的人</h2><p>发一条消息，让对方知道你想聊聊。</p></a>${button('我好一些了，回到管家', 'crisis-return', '', 'text')}</div></main>`;
}

let explanationHTML = '';

async function navigate(target, { workspace = mode, fromHistory = false, loanId = null, isDraft = false, guideAt } = {}) {
  if (pagesWithSession.includes(target) && !state?.consent) target = 'home';
  const version = ++navigationVersion;
  if (secondaryPages.includes(target) || target === 'loan' && !isDraft) {
    const data = await api('/api/overview');
    if (version !== navigationVersion) return;
    overview = data;
  }
  if (target === 'loan') {
    currentLoan = isDraft ? state.drafts.find(loan => loan.loan_id === loanId) : overview.loans.find(loan => loan.loan_id === loanId);
    if (!currentLoan) target = isDraft ? 'chat' : 'overview';
  }
  if (target === 'explain' && !explanationHTML) explanationHTML = await (await fetch('/explain.html')).text();
  if (version !== navigationVersion) return;
  if (page === 'chat') {
    const container = document.querySelector('#chat-history');
    if (container) chatScroll.set(mode, container.scrollTop);
  }
  if (target === 'quote' && state?.quoteDraft) quoteDraft = state.quoteDraft;
  if (target === 'chat') {
    guideAt ??= guideAnchors.get(workspace) ?? state?.timeline?.length ?? 0;
    guideAnchors.set(workspace, guideAt);
  }
  const route = { page: target, workspace, loanId, isDraft, ...(target === 'chat' ? { guideAt } : {}) };
  const current = history.state?.debtRoute;
  if (!fromHistory && JSON.stringify(route) !== JSON.stringify(current)) {
    history.pushState({ debtRoute: route }, '');
  }
  if (page !== target) leavePage();
  page = target;
  mode = Object.hasOwn(workspaces, workspace) ? workspace : 'debt';
  reviewEntry = undefined;
  if (page === 'chat') {
    lastMode = mode;
    localStorage.setItem(workspaceKey, mode);
  }
  const backToChat = fromHistory && page === 'chat' && chatScroll.has(mode);
  render({ scroll: !backToChat && page !== 'chat' });
  if (!backToChat && page === 'chat') {
    requestAnimationFrame(() => {
      if (version === navigationVersion) document.querySelector('[data-workspace-guide]')?.scrollIntoView?.({ block: 'end' });
    });
  }
  const chatHistory = backToChat && document.querySelector('#chat-history');
  if (chatHistory) chatHistory.scrollTop = chatScroll.get(mode);
  const previous = state;
  const toolOpen = !fromHistory && pagesWithSession.includes(target) && state?.consent
    ? sendNavigationEvent({ name: 'tool_open', page: target })
    : null;
  enterPage();
  if (toolOpen) {
    const next = await toolOpen;
    if (next && version === navigationVersion && state === previous) {
      state = next;
      if (target === 'data') render();
    }
  }
}

function go(target, options) {
  return navigate(target, options).catch(error => errorMessage(error, () => go(target, options)));
}

window.addEventListener('popstate', event => {
  if (dialog.open) dialog.close();
  consentNext = undefined;
  const route = event.state?.debtRoute;
  go(route?.page || 'home', { ...route, fromHistory: true });
});

function restoreFormDrafts(container = root) {
  container.querySelectorAll(draftForms).forEach(form => {
    const draft = formDrafts.get(formKey(form));
    if (!draft) return;
    const fees = form.querySelector('#fees');
    while (fees && fees.children.length < draft.fees) fees.insertAdjacentHTML('beforeend', feeRow());
    while (fees && fees.children.length > draft.fees) fees.lastElementChild.remove();
    const fields = Array.from(form.elements).filter(field => field.name);
    fields.forEach((field, index) => {
      const previous = draft.fields[index];
      if (previous?.name !== field.name) return;
      if (field.type === 'checkbox' || field.type === 'radio') field.checked = previous.checked;
      else field.value = previous.value;
    });
    if (form.id === 'refi-form') form.querySelector('#bridge-fields').hidden = !form.elements.use_bridge.checked;
  });
}

function saveFormDraft(form) {
  if (!form?.matches(draftForms)) return;
  formDrafts.set(formKey(form), {
    fields: Array.from(form.elements).filter(field => field.name).map(({ name, value, checked }) => ({ name, value, checked })),
    fees: form.querySelector('#fees')?.children.length || 0,
  });
}

function render({ scroll = true } = {}) {
  if (state?.crisis) { dialog.close(); root.innerHTML = crisisPage(); }
  else {
    const pages = { home: homePage, chat: chatPage, overview: overviewPage, loan: () => loanEditor(currentLoan), quote: quotePage, refi: refiPage, data: dataPage, explain: () => `${topbar('概念说明')}<main class="page__content">${explanationHTML}</main>` };
    root.innerHTML = `<div class="page workspace-page">${(pages[page] || homePage)()}</div>`;
    restoreFormDrafts();
  }
  root.setAttribute('aria-busy', 'false');
  if (scroll && page === 'chat' && state?.timeline?.length && !state.crisis) requestAnimationFrame(() => scrollChatToEnd(document.querySelector('#chat-history')));
}

function showDialog(html, sheet = false) {
  dialog.className = sheet ? 'sheet stack' : 'dialog stack';
  dialog.innerHTML = html;
  if (!dialog.open) dialog.showModal();
}

function uploadDialog(kind = site.mode === 'openai-compatible' ? 'auto' : 'repayment_plan') {
  if (!state?.consent) return askConsent(() => uploadDialog(kind));
  if (state.paused) return errorMessage(new Error('准备好后请主动输入，再继续提供资料。'));
  const visualNotice = site.mode === 'openai-compatible' ? '截图由已配置的模型识别。扫描版 PDF 优先在本机识别，本机引擎不可用时由已配置的模型识别。' : '截图和扫描版 PDF 当前使用虚构示例识别。';
  const guidance = site.demo_only_uploads ? '<p class="notice">选择虚构资料，体验识别和确认流程。</p>' : `<p class="notice">姓名、证件号、手机号会在解析后自动从报告中移除；解析完成后原件即删除。</p><p class="notice">征信 PDF 最多 20 MB、20 页。上传截图或扫描版 PDF 前，请遮盖姓名、证件号、手机号和账号。${visualNotice}</p>`;
  const fileOptions = site.demo_only_uploads ? '' : `<label class="btn btn--secondary">拍照<input type="file" data-upload="camera" accept="image/*" capture="environment" hidden></label><label class="btn btn--secondary">从相册选<input type="file" data-upload="album" accept="image/*" multiple hidden></label><label class="btn btn--secondary">选择 PDF（征信报告）<input type="file" data-upload="pdf" accept="application/pdf" hidden></label>`;
  const exampleOptions = site.product_release ? '' : `${button('用虚构示例演示', 'demo-upload')}${button('演示识别失败', 'fail-upload', '', 'text')}`;
  showDialog(`<div class="sheet__handle"></div><h2>${site.demo_only_uploads ? '加载示例资料' : '上传资料'}</h2>${guidance}${select('upload-kind', '截图资料类型', [...(site.mode === 'openai-compatible' ? [['auto', '自动判断']] : []), ['repayment_plan', '还款计划截图'], ['statement', '账户截图'], ['credit_report', '征信报告'], ['quote', '报价截图']], kind)}${fileOptions}${exampleOptions}${button('直接告诉我', 'tell-directly', '', 'text')}${button('关闭', 'close-dialog', '', 'text')}<p id="upload-status" role="status">${e(uploadNotice?.text)}</p>`, true);
}

const uploadKinds = { repayment_plan: '还款计划', statement: '账户截图', credit_report: '征信报告', credit_pdf_text: '征信报告', quote: '报价截图' };
const uploadDelay = (ms = 2000) => new Promise(resolve => setTimeout(resolve, ms));

async function pollUpload(job, kind) {
  const url = '/api/upload-status?job_id=' + encodeURIComponent(job.job_id);
  while (job.state === 'pending' || job.state === 'running') {
    setUploadNotice('running', `正在识别${uploadKinds[job.kind || kind] || '资料'}：${job.completed_pages}/${job.total_pages ?? '?'} 页，已用 ${job.elapsed_seconds} 秒`);
    await uploadDelay(job.poll_after_ms);
    job = await api(url);
  }
  if (job.state === 'done' && !job.view) job = await api(url);
  if (job.state === 'failed') throw new Error(job.error);
  return job.view;
}

async function trackUpload(work, kind) {
  if (uploadActive) return;
  uploadActive = true;
  const uploadSession = sessionId;
  const initialState = state;
  setUploadNotice('running', `正在提交${uploadKinds[kind] || '资料'}…`);
  try {
    let result = await work();
    const jobId = result.job_id;
    if (jobId) result = await pollUpload(result, kind);
    // A chat or tool request may have advanced the session during recognition.
    if (busy || state !== initialState) {
      let before;
      do {
        while (busy) await uploadDelay();
        if (sessionId !== uploadSession) return;
        before = state;
        result = jobId ? (await api('/api/upload-status?job_id=' + encodeURIComponent(jobId))).view : await api('/api/session');
      } while (busy || state !== before);
    }
    if (sessionId !== uploadSession) return;
    const composer = document.querySelector('#chat-form textarea');
    const composedText = composer?.value;
    const focused = document.activeElement === composer;
    state = result;
    if (dialog.open && dialog.querySelector('#upload-status')) dialog.close();
    if (state.stage === 'free' && state.quoteDraft
        && (kind === 'quote' || JSON.stringify(state.quoteDraft) !== JSON.stringify(initialState?.quoteDraft))
        && ['chat', 'quote'].includes(page)) {
      quoteDraft = state.quoteDraft;
      if (page === 'quote') formDrafts.delete('quote-form');
      await navigate('quote');
    } else render();
    const nextComposer = document.querySelector('#chat-form textarea');
    if (nextComposer && composedText) {
      nextComposer.value = composedText;
      if (focused) nextComposer.focus();
    }
    setUploadNotice('done', '识别完成');
  } catch (error) {
    if (sessionId === uploadSession) {
      try {
        while (busy) await uploadDelay();
        if (sessionId !== uploadSession) return;
        const before = state;
        const latest = await api('/api/session');
        if (sessionId === uploadSession && !busy && state === before) { state = latest; render(); }
      } catch {}
      setUploadNotice('failed', error.message || '识别未完成，请重试');
    }
  } finally {
    uploadActive = false;
  }
}

function uploadFiles(files, kind, fail = false) {
  if (uploadActive) return;
  if (files?.length > 9) return setUploadNotice('failed', '请分批上传，每批最多九张。');
  if (files?.some(file => file.size > 20 * 1024 * 1024)) {
    return setUploadNotice('failed', '文件最多支持 20 MB，请压缩后重试。');
  }
  const headers = { 'X-Request-ID': randomId(), 'X-Upload-Kind': kind, 'X-Workspace-Mode': mode };
  return trackUpload(async () => {
    try {
      if (files?.length > 1) {
        const batch = new FormData();
        for (const file of files) batch.append('files', file);
        return await api('/api/upload', { method: 'POST', bytes: batch, headers });
      }
      if (files?.length) {
        const file = files[0];
        const mime = kind === 'credit_pdf_text' ? 'application/pdf' : file.type || 'application/octet-stream';
        return await api('/api/upload', { method: 'POST', bytes: file, headers: { ...headers, 'Content-Type': mime } });
      }
      return await api('/api/upload', { method: 'POST', data: { kind, fail, demo: true }, headers });
    } finally {
      files = null;
    }
  }, kind);
}

function loanPayload(loan) {
  return { ...Object.fromEntries(loan.fields.map(field => [field.key, { value: field.value }])), type: loan.type, loan_id: loan.loan_id, display_name: loan.display_name };
}

document.addEventListener('input', event => {
  if (event.target.matches('#chat-form textarea')) composerDrafts.set(mode, event.target.value);
  else saveFormDraft(event.target.form);
});
document.addEventListener('change', event => {
  saveFormDraft(event.target.form);
  const form = document.querySelector('#consent-form');
  if (event.target.matches('[data-consent]') && form) form.querySelector('[data-action="start"]').disabled = !(form.elements.privacy.checked && form.elements.sensitive.checked);
  if (event.target.id === 'bridge-toggle') document.querySelector('#bridge-fields').hidden = !event.target.checked;
  if (event.target.matches('[data-upload]')) {
    const files = Array.from(event.target.files || []);
    const kind = event.target.dataset.upload === 'pdf' ? 'credit_pdf_text' : dialog.querySelector('[name="upload-kind"]').value;
    event.target.value = '';
    if (files.length) uploadFiles(files, kind);
  }
});

let composing = false;
document.addEventListener('compositionstart', event => { if (event.target.matches('#chat-form textarea')) composing = true; });
document.addEventListener('compositionend', event => { if (event.target.matches('#chat-form textarea')) composing = false; });
document.addEventListener('keydown', event => {
  if (event.target.matches('#chat-form textarea') && shouldSendOnEnter(event, composing)) {
    event.preventDefault();
    if (!busy) event.target.form.requestSubmit();
  }
});

document.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  const form = event.target;
  const data = Object.fromEntries(new FormData(form));
  if (form.id === 'consent-form') {
    const next = consentNext;
    const version = navigationVersion;
    const consentData = { privacy: form.elements.privacy.checked, sensitive: form.elements.sensitive.checked, workspace: mode };
    await run(async () => {
      state = await api('/api/consent', { method: 'POST', data: consentData });
      enterPage();
      consentNext = undefined;
      dialog.close();
    }, { onSuccess: () => navigationVersion === version && next?.() });
    return;
  }
  if (form.id === 'chat-form') await chat({ text: data.message });
  if (form.id === 'credit-form') await chat({ action: 'confirm_credit', selected: Object.keys(data) });
  if (form.id === 'profile-form') await run(async () => {
    state = await api('/api/profile', { method: 'PATCH', data });
    overview = await api('/api/overview');
    formDrafts.delete(formKey(form));
    dialog.close();
  });
  if (form.id === 'order-form') await run(async () => { overview = await api(`/api/overview?strategy=${encodeURIComponent(data.strategy)}&extra=${encodeURIComponent(data.extra || '0')}`); });
  if (form.id === 'loan-form') await run(async () => {
    data.overdue = data.overdue === '' ? null : data.overdue === 'true';
    data.confirmed = form.dataset.confirmed === 'true';
    state = await api(`/api/loans/${encodeURIComponent(form.dataset.id)}`, { method: 'PATCH', data });
    overview = await api('/api/overview');
    formDrafts.delete(formKey(form));
    history.back();
  });
  if (form.id === 'prepay-form') await run(async () => {
    const result = await api('/api/calc/prepay', { method: 'POST', data: { loan: loanPayload(currentLoan), amount: data.amount } });
    document.querySelector('#prepay-result').innerHTML = result.status === 'ok' ? `${row('当前', result.display.before)}${row('提前还后', result.display.after)}<p class="notice">${e(result.assumption)}</p>${basis({ basis: { layer: '逐笔资料', sources: ['已确认字段'], precision: '按已确认现金流估算', calls: ['loan_rate', 'schedule', 'prepay'] } })}` : `<p>还缺 ${e(result.missing_fields?.join('、'))}</p>`;
  }, { renderAfter: false });
  if (form.id === 'quote-form') await run(async () => {
    const fees = Array.from(form.querySelectorAll('[data-fee]')).map(fee => ({ amount: fee.querySelector('[name="fee_amount"]').value || null, rate: fee.querySelector('[name="fee_rate"]').value || null, mode: fee.querySelector('[name="fee_mode"]').value, included: fee.querySelector('[name="fee_included"]').checked }));
    const result = await api('/api/calc/quote', { method: 'POST', data: { ...data, fees } });
    document.querySelector('#quote-result').innerHTML = `<article class="result-card stack">${result.needClarify ? `<p>${e(result.question)}</p>` : result.display ? Object.entries(result.display).map(([key, value]) => row(key, value)).join('') : `<p>还缺 ${e(result.missing_fields?.join('、') || result.status)}</p>`}${basis({ basis: { layer: '报价输入', sources: ['手填'], precision: '按输入值计算，缺项保留未知', calls: ['quote', 'annualize'] } })}</article>`;
  }, { renderAfter: false });
  if (form.id === 'refi-form') await run(async () => {
    const old_debts = Array.from(form.querySelectorAll('[data-old-loan]')).filter(element => element.querySelector('[name="include"]').checked).map(element => {
      const value = name => element.querySelector(`[name="${name}"]`).value || null;
      return { name: '旧债', principal: value('principal'), annual_rate: value('annual_rate'), months_left: value('months_left') ? Number(value('months_left')) : null, method: value('method'), prepay_penalty: value('prepay_penalty') };
    });
    const value = name => data[name] === '' || data[name] == null ? null : data[name];
    const body = { percent_inputs: true, initial_cash: value('initial_cash'), monthly_income: value('monthly_income'), monthly_essentials: value('monthly_essentials'), old_debts,
      new_loans: [{ name: '新方案', principal: value('new_principal'), annual_rate: value('new_rate'), months: value('new_months') ? Number(value('new_months')) : null, method: value('new_method'), upfront_fee: value('upfront_fee') }],
      bridge: form.elements.use_bridge.checked ? { monthly_payment: value('bridge_payment'), months: value('bridge_months') ? Number(value('bridge_months')) : null, front_rate: value('front_rate'), back_rate: value('back_rate'), financing: value('financing'), settlement: value('settlement'), basis: value('bridge_basis') } : null,
      plan2: { type: data.plan_type, approved_ratio: value('approved_ratio'), delay_months: value('delay_months') ? Number(value('delay_months')) : null, back_fee_on_failure: form.elements.back_fee_on_failure.checked }, relies_on_unsecured_refinance: form.elements.relies.checked };
    const result = await api('/api/calc/refi', { method: 'POST', data: body });
    document.querySelector('#refi-result').innerHTML = `<article class="card"><h2>${e(result.grade)}</h2><p>${e(result.triggered_rules?.map(rule => rule.rule).join('、') || result.missing_fields?.join('、') || '请核对输入')}</p></article><div class="scenario-grid section">${(result.display_scenarios || []).map((scenario, index) => `<article class="result-card"><h3>${['维持原合同', '置换成功', '风险情景'][index]}</h3>${Object.entries(scenario).map(([key, display]) => row(key, display)).join('')}</article>`).join('')}</div>${basis({ basis: { layer: '置换假设', sources: ['手填'], precision: '基于合同与费用假设，资金流待专家复核', calls: ['refi_scenarios'] } })}`;
  }, { renderAfter: false });
});

document.addEventListener('click', async event => {
  const target = event.target.closest('[data-action]');
  if (!target || target.disabled) return;
  const action = target.dataset.action;
  if (action === 'close-dialog') { consentNext = undefined; return dialog.close(); }
  if (action === 'back') {
    if (dialog.open) dialog.close();
    else if (history.state?.debtRoute?.page !== 'home' && history.length > 1) history.back();
    else go('home');
    return;
  }
  if (action === 'dismiss-upload') return setUploadNotice();
  if (busy) return;
  if (action === 'dismiss') feedback.hidden = true;
  else if (action === 'retry') { feedback.hidden = true; pendingRetry?.(); }
  else if (action === 'page') go(target.dataset.page);
  else if (action === 'workspace') go('chat', { workspace: target.dataset.mode, guideAt: state?.timeline?.length ?? 0 });
  else if (action === 'example') {
    const question = target.dataset.question;
    composerDrafts.set(mode, question);
    const composer = document.querySelector('#chat-form textarea');
    composer.value = question;
    composer.focus();
  }
  else if (action === 'review-message') {
    const entries = Array.from(document.querySelectorAll('#chat-history .conversation-entry'));
    if (!entries.length) return;
    reviewEntry = Math.max(0, (reviewEntry ?? entries.length - 1) - 1);
    const entry = entries[reviewEntry];
    entry.tabIndex = -1;
    entry.focus({ preventScroll: true });
    entry.scrollIntoView({ block: 'center', behavior: 'auto' });
  }
  else if (action === 'privacy') showDialog(`<h2>隐私政策</h2>${policy()}${button('关闭', 'close-dialog')}`);
  else if (action === 'edit-profile') editProfileDialog();
  else if (action === 'upload') uploadDialog();
  else if (action === 'upload-quote') uploadDialog('quote');
  else if (action === 'demo-upload' || action === 'fail-upload') uploadFiles(null, dialog.querySelector('[name="upload-kind"]').value, action === 'fail-upload');
  else if (action === 'tell-directly') { dialog.close(); chat({ action: 'manual' }); }
  else if (action === 'option') {
    const option = state.options[Number(target.dataset.index)];
    if (option.action === 'upload_plan') uploadDialog();
    else if (option.action === 'upload_credit') uploadDialog('credit_report');
    else chat(option);
  }
  else if (action === 'confirm-loan') chat({ action: 'confirm_loan' });
  else if (action === 'skip-loan') chat({ action: 'skip_loan' });
  else if (action === 'skip-credit') chat({ action: 'skip_credit' });
  else if (action === 'crisis-return') chat({ action: 'crisis_return' });
  else if (action === 'edit-draft') go('loan', { loanId: state.drafts[0]?.loan_id, isDraft: true });
  else if (action === 'loan') go('loan', { loanId: target.dataset.id });
  else if (action === 'add-fee') { document.querySelector('#fees').insertAdjacentHTML('beforeend', feeRow()); saveFormDraft(document.querySelector('#quote-form')); }
  else if (action === 'remove-fee') { target.closest('[data-fee]').remove(); saveFormDraft(document.querySelector('#quote-form')); }
  else if (action === 'contact-click') await run(async () => { state = await api('/api/events', { method: 'POST', data: { name: 'contact_click' } }); showDialog(`<h2>联系方式</h2>${state.contact?.placeholder ? '<p>当前展示的电话和企业微信图为占位。</p>' : `<p>${e(state.contact?.hours)}</p><a class="btn btn--primary" href="tel:${e(state.contact?.phone.replace(/[^+0-9]/g, ''))}">拨打 ${e(state.contact?.phone)}</a>${state.contact?.qr_path ? `<img class="contact-qr" src="${e(state.contact.qr_path)}" alt="企业微信二维码">` : ''}`}${button('关闭', 'close-dialog')}`); });
  else if (action === 'delete-all') showDialog(`<h2>删除全部数据？</h2><p>删除后无法恢复，借款、对话、同意、联系和统计记录会一起清空。</p><div class="button-row">${button('确认删除', 'confirm-delete', '', 'danger')}${button('取消', 'close-dialog')}</div>`);
  else if (action === 'confirm-delete') await run(async () => {
    await api('/api/data?scope=all', { method: 'DELETE' });
    pageVisit = undefined;
    localStorage.removeItem(sessionKey);
    localStorage.removeItem('debt-page');
    localStorage.removeItem(workspaceKey);
    dialog.close();
    if (exampleSession && site.demo_only_uploads) {
      window.location.replace('/phone');
      return;
    }
    lastMode = null;
    chatScroll.clear();
    sessionId = null;
    setUploadNotice();
    state = null;
    overview = null;
    currentLoan = null;
    quoteDraft = {};
    composerDrafts.clear();
    formDrafts.clear();
    guideAnchors.clear();
    state = await api('/api/session', { method: 'POST' });
    sessionId = state.user_id;
    localStorage.setItem(sessionKey, sessionId);
    await navigate('home');
  }, { renderAfter: false });
  else if (action === 'delete-group') showDialog(`<h2>删除这组数据？</h2><p>相关对话与分析记录也会清空。</p>${button('确认删除', 'confirm-group', `data-scope="${e(target.dataset.scope)}"`, 'danger')}${button('取消', 'close-dialog')}`);
  else if (action === 'confirm-group') await run(async () => {
    state = await api(`/api/data?scope=${encodeURIComponent(target.dataset.scope)}`, { method: 'DELETE' });
    overview = await api('/api/overview');
    dialog.close();
  });
  else if (action === 'delete-loan') showDialog(`<h2>删除这笔借款？</h2>${button('确认删除', 'confirm-loan-delete', `data-id="${e(target.dataset.id)}"`, 'danger')}${button('取消', 'close-dialog')}`);
  else if (action === 'confirm-loan-delete') await run(async () => {
    state = await api(`/api/loans/${encodeURIComponent(target.dataset.id)}`, { method: 'DELETE' });
    overview = await api('/api/overview');
    formDrafts.delete('loan-form:' + target.dataset.id);
    dialog.close();
    history.back();
  });
  else if (action === 'exit') await run(async () => { state = await api('/api/events', { method: 'POST', data: { name: 'exit' } }); showDialog(`<h2>本次使用已结束</h2><p>你可以关闭页面，下次打开时继续。</p>${button('返回', 'close-dialog')}`); });
});

async function start() {
  try {
    site = await api('/api/site');
    if (sessionId) {
      try { state = await api('/api/session'); }
      catch (error) { if (!error.message.includes('会话已失效')) throw error; sessionId = null; }
    }
    if (!sessionId) {
      state = await api(exampleSession ? '/api/demo-session' : '/api/session', { method: 'POST' });
      sessionId = state.user_id;
      localStorage.setItem(sessionKey, sessionId);
    }
    const route = history.state?.debtRoute;
    quoteDraft = state.quoteDraft || {};
    if (!route) history.replaceState({ debtRoute: { page: 'home', workspace: mode, loanId: null, isDraft: false } }, '');
    if (!route && exampleSession) await navigate('overview');
    else if (!route && !pilotSession) await navigate('chat', { workspace: lastMode || mode });
    else await navigate(route?.page || 'home', { ...route, fromHistory: true });
    const job = state.upload_job;
    if (job?.state === 'pending' || job?.state === 'running') {
      await trackUpload(() => job, job.kind);
    } else if (job?.state === 'failed') {
      setUploadNotice('failed', job.error || '识别未完成，请重试');
    }
  } catch (error) { errorMessage(error, start); }
}
dialog.addEventListener('cancel', () => { consentNext = undefined; });
start();
