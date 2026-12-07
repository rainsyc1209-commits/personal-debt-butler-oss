export function escapeHTML(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

export const typeLabels = { credit_card: '信用卡', online_loan: '网贷', installment: '消费分期', bank_loan: '银行借款', other: '其他借款' };

const inline = text => text
  .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  .replace(/`([^`\n]+)`/g, '<code>$1</code>');

// Assistant replies arrive as light Markdown. Render bold, inline code and
// bullet/numbered lists so users see structure instead of literal ** and -.
export function formatMessage(text) {
  const lines = escapeHTML(text).split('\n');
  const parts = [];
  let list = null;
  let paragraph = [];
  const flushParagraph = () => {
    if (paragraph.length) parts.push(`<p>${paragraph.map(inline).join('<br>')}</p>`);
    paragraph = [];
  };
  const closeList = () => { if (list) parts.push(`</${list}>`); list = null; };
  for (const line of lines) {
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
    const numbered = /^\s*(\d{1,2})[.、)]\s+(.*)$/.exec(line);
    const heading = /^\s*#{1,6}\s+(.*)$/.exec(line);
    if (bullet || numbered) {
      flushParagraph();
      const kind = bullet ? 'ul' : 'ol';
      if (list !== kind) { closeList(); parts.push(`<${kind}>`); list = kind; }
      parts.push(`<li>${inline(bullet ? bullet[1] : numbered[2])}</li>`);
    } else {
      closeList();
      if (!line.trim()) flushParagraph();
      else if (heading) { flushParagraph(); parts.push(`<p class="bubble-line"><strong>${inline(heading[1])}</strong></p>`); }
      else paragraph.push(line);
    }
  }
  flushParagraph();
  closeList();
  return parts.join('');
}
export const creditLabels = {
  queries_1m: '近 1 个月查询次数',
  queries_3m: '近三个月查询次数', query_windows: '近 1/3/6 个月查询', open_accounts: '未结清账户与余额',
  overdue_2y_count: '近两年逾期次数', overdue_2y_max_days: '最长逾期天数', current_overdue: '当前是否逾期',
};

export function creditValues(key, value) {
  if (value == null) return '未知';
  if (key === 'queries_1m') return `${value} 次`;
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (key === 'open_accounts') return value.map(account => `${typeLabels[account.kind]}　余额 ${account.balance ?? '未知'}　已用 ${account.used ?? '未知'}　总限额 ${account.limit ?? '未知'}`).join('\n');
  if (key === 'query_windows') return [1, 3, 6].map(months => {
    const window = value[`${months}m`];
    return `${months} 个月：${window ? `${window.total} 次（其中贷款审批等硬查询 ${window.hard} 次）` : '未知'}`;
  }).join('\n');
  return String(value);
}

export function renderCreditConfirmation(data, active = true, mode, review = false) {
  const fields = Object.entries(data)
    .filter(([key, value]) => !review || (key !== 'open_accounts' || value.length > 0))
    .map(([key, value]) =>
    `<label class="checkbox"><input type="checkbox" name="${escapeHTML(key)}" ${review ? '' : 'checked'} ${active ? '' : 'disabled'}><span><strong>${escapeHTML(creditLabels[key])}</strong><span class="data-display">${escapeHTML(creditValues(key, value))}</span></span></label>`
  ).join('');
  const actions = active ? '<button type="submit" class="btn btn--primary">确认保存</button><button type="button" class="btn btn--text" data-action="skip-credit">先不保存</button>' : '';
  return `<form ${active ? 'id="credit-form"' : ''} class="card stack"><h2 class="card__title">征信摘要确认</h2><p>只保存你勾选的摘要，不保存姓名、证件号、机构全称、账号。</p><p class="notice">${review ? '扫描件可能漏读账户或金额。请对照原报告，勾选核对过的字段。缺失的借款可在对话中补录。' : mode === 'mock' ? '当前为虚构示例识别结果，请逐项核对。' : '识别结果请逐项核对，确认后才保存。'}</p>${fields}${actions}</form>`;
}

export function basis(message) {
  if (!message.basis) return '';
  const data = message.basis;
  return `<details class="basis-fold"><summary>依据</summary><div class="basis-fold__content">${escapeHTML(data.layer)}<br>${escapeHTML(data.sources.join('、') || '通用说明')}<br>${escapeHTML(data.precision)}<br>${escapeHTML(data.calls?.join('、') || '规则固定话术')}</div></details>`;
}

export function renderTimeline(state, cards) {
  const entries = state.timeline || [];
  const liveGuides = state.options?.some(option => option.action === 'guide');
  const currentGuides = entries.findLastIndex(entry => entry.kind === 'guides');
  return entries.map((entry, index) => {
    let html = '';
    if (entry.kind === 'message') html = `<div class="bubble bubble--${entry.role === 'user' ? 'user' : 'bot'}">${entry.role === 'user' ? escapeHTML(entry.text) : formatMessage(entry.text)}${entry.role === 'assistant' ? basis(entry) : ''}</div>`;
    else if (entry.kind === 'guides') {
      if (index === currentGuides && liveGuides) return '';
      html = `<article class="card guide-history"><ul>${entry.labels.map(label => `<li>${escapeHTML(label)}</li>`).join('')}</ul></article>`;
    } else html = cards[entry.kind]?.(entry.data, entry.active, entry) || '';
    return `<div class="conversation-entry" data-entry-id="${escapeHTML(entry.entry_id)}" data-kind="${escapeHTML(entry.kind)}">${html}</div>`;
  }).join('');
}

export function shouldSendOnEnter(event, composing = false) {
  return event.key === 'Enter' && !event.shiftKey && !event.isComposing && !composing && event.keyCode !== 229;
}

export function scrollChatToEnd(container) {
  if (container) container.scrollTop = container.scrollHeight;
}
