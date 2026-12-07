import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const loanFields = ['original_principal', 'total_terms', 'remaining_principal', 'monthly_payment', 'remaining_terms', 'due_day'];
const kinds = ['credit_card', 'online_loan', 'installment', 'bank_loan', 'other'];
const creditFields = ['queries_1m', 'queries_3m', 'overdue_2y_count', 'overdue_2y_max_days'];
const queryPeriods = ['1m', '3m', '6m'];
const queryCountFields = ['total', 'hard', 'soft'];
const queryReasons = ['贷款审批', '信用卡审批', '担保资格审查', '贷后管理', '本人查询',
  '保前审查', '资信审查', '融资审批', '法人代表、负责人、高管等资信审查', '其他'];
const integerFields = new Set(['total_terms', 'remaining_terms', 'due_day', ...creditFields, ...queryCountFields]);

function numeric(value, key) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1e12 || integerFields.has(key) && !Number.isInteger(value)) throw new Error('识别字段类型有误');
  if (key === 'due_day' && (value < 1 || value > 31)) throw new Error('还款日有误');
  if ((key === 'total_terms' && value === 0) ||
      (['total_terms', 'remaining_terms'].includes(key) && value > 600)) throw new Error('期数有误');
  return value;
}

function boolean(value) {
  if (value == null) return null;
  if (typeof value !== 'boolean') throw new Error('逾期字段类型有误');
  return value;
}

function queryCount(value) {
  const count = numeric(value, 'total');
  if (count === null) throw new Error('查询次数缺失');
  return count;
}

function queryObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('查询窗口格式有误');
  return value;
}

function validateQueryWindows(input) {
  const windows = queryObject(input);
  return Object.fromEntries(queryPeriods.map(period => {
    if (windows[period] == null) return [period, null];
    const window = queryObject(windows[period]);
    const byReason = queryObject(window.by_reason);
    const counts = Object.fromEntries(queryCountFields.map(key => [key, queryCount(window[key])]));
    counts.by_reason = Object.fromEntries(queryReasons.filter(reason => Object.hasOwn(byReason, reason))
      .map(reason => [reason, queryCount(byReason[reason])]));
    return [period, counts];
  }));
}

export function validateRecognition(input, { pdf = false } = {}) {
  if (!input || !['repayment_plan', 'statement', 'credit_report', 'quote', 'unknown'].includes(input.doc_type) || !Array.isArray(input.loans)) throw new Error('识别结果格式有误');
  const loans = input.loans.slice(0, 50).map(item => {
    const type = kinds.includes(item.type) ? item.type : null;
    const loan = { display_name: null, type, overdue: boolean(item.overdue), uncertain_fields: (Array.isArray(item.uncertain_fields) ? item.uncertain_fields : []).filter(key => [...loanFields, 'type', 'overdue'].includes(key)) };
    for (const key of loanFields) loan[key] = numeric(item[key], key);
    return loan;
  });
  let credit_summary = null;
  if (input.credit_summary) {
    const credit = input.credit_summary;
    credit_summary = { current_overdue: boolean(credit.current_overdue), open_accounts: [] };
    for (const key of creditFields) credit_summary[key] = numeric(credit[key], key);
    if (credit.query_windows != null) credit_summary.query_windows = validateQueryWindows(credit.query_windows);
    credit_summary.queries_1m = credit_summary.query_windows?.['1m']?.total ?? credit_summary.queries_1m;
    if (!Array.isArray(credit.open_accounts)) throw new Error('账户摘要格式有误');
    credit_summary.open_accounts = credit.open_accounts.slice(0, 100).map(account => {
      if (!['bank_loan', 'online_loan', 'credit_card'].includes(account.kind) && !(pdf && account.kind === 'other')) throw new Error('账户类型有误');
      return { kind: account.kind, balance: numeric(account.balance), limit: numeric(account.limit), used: numeric(account.used) };
    });
    const limits = new Set(credit_summary.open_accounts.map(account => account.limit));
    for (const loan of loans) {
      if (loan.original_principal !== null && limits.has(loan.original_principal) &&
          loan.remaining_principal === 0 && loan.monthly_payment === null && loan.remaining_terms === 0) {
        loan.original_principal = null;
        if (!loan.uncertain_fields.includes('original_principal')) loan.uncertain_fields.push('original_principal');
      }
    }
  }
  let quote = null;
  if (input.quote) {
    quote = {};
    for (const key of ['amount', 'received', 'terms', 'payment']) quote[key] = numeric(input.quote[key], key === 'terms' ? 'total_terms' : key);
    // Free-form model language is discarded, including names and rate prose.
    quote.rate_text = null;
    quote.fees = (input.quote.fees || []).slice(0, 20).map(fee => {
      if (!['once', 'per_term'].includes(fee.mode)) throw new Error('费用周期有误');
      return { name: '费用', amount: numeric(fee.amount), rate: numeric(fee.rate), mode: fee.mode };
    });
  }
  const result = { doc_type: input.doc_type, loans, credit_summary, quote };
  // Only the local PDF path can attach the verified page count.
  if (pdf) {
    if (!Number.isInteger(input.pages) || input.pages < 1 || input.pages > 20) throw new Error('PDF 页数有误');
    result.pages = input.pages;
  }
  return result;
}

const pdfErrors = {
  invalid_pdf: [415, '无法打开 PDF，请上传完整且未加密的征信报告'],
  page_limit: [413, 'PDF 最多支持 20 页'],
  size_limit: [413, 'PDF 文件最多支持 20 MB'],
  not_credit_report: [422, '未找到征信报告，请核对上传的文件'],
  pdf_timeout: [504, 'PDF 未能在 10 秒内完成识别。请上传有文字层的 PDF，或分批上传清晰截图。'],
  ocr_uncertain: [422, '扫描件中未读出可供核对的征信字段。可以上传带文字层的原版 PDF，或上传“未结清账户”页的清晰截图。'],
  scan_required: [422, 'PDF 没有文字层，需要逐页识别'],
  render_limit: [422, 'PDF 页面尺寸过大，无法渲染'],
  pdf_failed: [422, 'PDF 识别失败，请核对文件后重试，或改为直接告诉我'],
};

export function pdfError(code) {
  const [status, message] = Object.hasOwn(pdfErrors, code) ? pdfErrors[code] : pdfErrors.pdf_failed;
  return Object.assign(new Error(message), { status, code });
}

function pdfCommand(script, bytes, { signal } = {}, ...args) {
  return new Promise((resolve, reject) => {
    const path = fileURLToPath(new URL('../../calc/' + script + '.py', import.meta.url));
    const child = spawn(process.env.PYTHON || 'python', ['-B', path, ...args], {
      signal, windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    const timeout = setTimeout(() => child.kill(), 15000);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      // Only one rendered page is returned per call; cap stdout separately
      // from the input size because PNG can be larger than its PDF stream.
      if (stdout.length + chunk.length > 84 * 1024 * 1024) child.kill();
      else stdout += chunk;
    });
    child.stderr.resume();
    child.on('error', () => { clearTimeout(timeout); reject(pdfError(signal?.aborted ? 'pdf_timeout' : 'pdf_failed')); });
    child.on('close', code => {
      clearTimeout(timeout);
      try {
        if (signal?.aborted) throw pdfError('pdf_timeout');
        if (code !== 0) throw pdfError('pdf_failed');
        const result = JSON.parse(stdout);
        if (result.error) throw pdfError(result.error);
        resolve(result);
      } catch (error) {
        reject(pdfError(error.code));
      } finally { stdout = ''; }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(bytes);
  });
}

function mergeCreditPage(merged, page, sameFixture) {
  // The mock returns the same ordered credit fixture for each page, so its
  // row index supplies known cross-page identity. With unknown institutions,
  // similar balances alone supply insufficient evidence for merging.
  for (const [index, account] of page.open_accounts.entries()) {
    const existing = sameFixture ? merged.open_accounts[index] : null;
    const balance = account.balance ?? account.used, previous = existing?.balance ?? existing?.used;
    if (existing?.kind === account.kind && balance != null && previous != null && Math.abs(previous - balance) * 10 <= balance) {
      for (const key of ['balance', 'limit', 'used']) existing[key] ??= account[key];
    } else {
      merged.open_accounts.push(account);
    }
  }
  if (page.current_overdue === true) merged.current_overdue = true;
  else if (merged.current_overdue == null) merged.current_overdue = page.current_overdue;
  for (const key of creditFields) if (page[key] != null) merged[key].add(page[key]);
}

async function recognizePdf(input) {
  try {
    if (!Buffer.isBuffer(input.bytes) || !input.bytes.length) throw pdfError('invalid_pdf');
    if (input.bytes.length > 20 * 1024 * 1024) throw pdfError('size_limit');
    const options = { signal: input.pdfSignal };
    const probe = await pdfCommand('credit_pdf_fast', input.bytes, options, input.today || '', ...(input.pdfLocalOcr ? ['--local-ocr'] : []));
    if (probe.summary) {
      input.onPdfMode?.(probe.mode);
      return validateRecognition(probe.summary, { pdf: true });
    }
    if (!input.recognizePage) throw pdfError('scan_required');
    await input.onScan?.(probe.pages);
    const credit = { open_accounts: [], current_overdue: null, ...Object.fromEntries(creditFields.map(key => [key, new Set()])) };
    const recognizePage = async index => {
      if (input.pdfSignal?.aborted) throw pdfError('pdf_timeout');
      const images = await pdfCommand('pdf_render', input.bytes, options, String(index));
      const page = { kind: 'credit_report', mime: 'image/png', bytes: Buffer.from(images.pop(), 'base64'), signal: input.pdfSignal };
      try {
        return validateRecognition(await input.recognizePage(page)).credit_summary;
      } catch (error) {
        // Cover and explanatory pages can have no summary. Transport and
        // schema errors still fail the upload rather than saving a partial one.
        if (input.pdfSignal?.aborted) throw pdfError('pdf_timeout');
        if (error.reason !== 'unreadable_image') throw error;
        return null;
      } finally { page.bytes = null; }
    };
    const batchSize = 3;
    const summaries = [];
    for (let start = 0; start < probe.pages; start += batchSize) {
      // Wait for every task in the batch before propagating a failure or releasing input.bytes.
      const batch = await Promise.all(Array.from({ length: Math.min(batchSize, probe.pages - start) },
        async (_, offset) => {
          try { return { summary: await recognizePage(start + offset) }; }
          catch (error) { return { failed: true, error }; }
        }));
      for (const result of batch) {
        if (result.failed) throw result.error;
        if (result.summary) summaries.push(result.summary);
      }
    }
    input.bytes = null;
    if (!summaries.length) throw pdfError('pdf_failed');
    for (const summary of summaries) mergeCreditPage(credit, summary, input.sameMockFixture);
    for (const key of creditFields) credit[key] = credit[key].size === 1 ? [...credit[key]][0] : null;
    return validateRecognition({ doc_type: 'credit_report', loans: [], credit_summary: credit, pages: probe.pages }, { pdf: true });
  } finally { input.bytes = null; }
}

export async function recognize(input) {
  const { kind, sample = 0, fail = false } = input;
  if (kind === 'credit_pdf_text') return recognizePdf(input);
  // Uploaded bytes and text are intentionally unused by the mock and are never
  // persisted or interpreted. Only sanitized fictional fixture data is returned.
  if (fail || kind === 'unknown') throw new Error('模拟识别失败，请重试或直接告诉我');
  if (kind === 'credit_report') return validateRecognition({ doc_type: kind, loans: [], credit_summary: { queries_3m: 4, overdue_2y_count: 1, overdue_2y_max_days: 30, current_overdue: false, open_accounts: [
    { kind: 'online_loan', balance: 9000, limit: null, used: null },
    { kind: 'online_loan', balance: 24600, limit: null, used: null },
    { kind: 'bank_loan', balance: 28300, limit: null, used: null },
    { kind: 'online_loan', balance: 6000, limit: null, used: null },
  ] } });
  if (kind === 'quote') return validateRecognition({ doc_type: 'quote', loans: [], quote: { amount: 20000, received: 19400, terms: 12, payment: 1966.67, rate_text: null, fees: [{ name: '费用', amount: 600, rate: null, mode: 'once' }] } });
  const fixtures = [
    { type: 'online_loan', remaining_principal: 9000, monthly_payment: 1050, remaining_terms: 9, due_day: 8, overdue: false, original_principal: 12000, total_terms: 12, uncertain_fields: ['original_principal', 'total_terms'] },
    { type: 'online_loan', remaining_principal: 24600, monthly_payment: 1800, remaining_terms: 18, due_day: 20, overdue: false, original_principal: 30000, total_terms: 24, uncertain_fields: [] },
  ];
  return validateRecognition({ doc_type: kind === 'statement' ? 'statement' : 'repayment_plan', loans: [fixtures[sample % fixtures.length]] });
}
