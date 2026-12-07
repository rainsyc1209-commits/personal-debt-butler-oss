import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, extname, sep } from 'node:path';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { Store } from './store.mjs';
import { calculate } from './calc.mjs';
import { newState, consentState, transition, publicView, loanView, recognitionDrafts, addEvent, showContact, refreshReport, workspaceMode } from './flow.mjs';
import { pdfError, recognize } from './llm/recognize.mjs';
import { copy, labels, types } from './rules/config.mjs';
import { forbiddenHits } from './rules/index.mjs';
import { appendEntry, captureTurn, ensureTimeline } from './conversation.mjs';
import { createProvider, MockProvider } from './llm/provider.mjs';
import { recognizeImage } from './llm/vision.mjs';
import { loadSite } from './site.mjs';
import { adminRoute, selectCohort } from './admin.mjs';

const appRoot = fileURLToPath(new URL('../', import.meta.url));
const publicRoot = resolve(appRoot, 'public');
const calcOperations = new Set(['quick_pressure', 'summary', 'loan_rate', 'order', 'calendar', 'prepay', 'quote', 'refi', 'admission', 'detail_tier', 'align_accounts', 'progress']);
const clientEvents = new Set(['tool_open', 'contact_click', 'exit', 'page_enter', 'page_leave']);
const dwellEventCounts = new Map([['page_enter', 'started_at'], ['page_leave', 'duration_seconds']]);
const dwellPages = new Set(['chat', 'overview', 'data']);
const adminEvents = new Set(['contact_made', 'tier_review']);
const maxUploadBytes = 20 * 1024 * 1024;
const maxImages = 9;
const pausedUpload = '采集已暂停，请准备好后主动输入再继续';
const screenshotFailed = '识别失败，请重新上传清晰截图，或改为直接告诉我';
const pdfFailed = 'PDF 识别失败，请核对文件后重试，或改为直接告诉我';

function uploadMime(prefix) {
  if (prefix.subarray(0, 5).toString() === '%PDF-') return 'application/pdf';
  if (prefix.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (prefix[0] === 255 && prefix[1] === 216 && prefix[2] === 255) return 'image/jpeg';
  if (prefix.subarray(0, 4).toString() === 'RIFF' && prefix.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  return '';
}

function tooLarge() {
  return Object.assign(new Error('文件最多支持 20 MB，请压缩后重试'), { status: 413 });
}

async function* uploadChunks(request, limit) {
  if (Number(request.headers['content-length']) > limit) {
    request.resume();
    throw tooLarge();
  }
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      request.resume();
      throw tooLarge();
    }
    yield chunk;
  }
}

async function readImageBatch(request, contentType) {
  let files;
  try {
    const body = new Response(uploadChunks(request, maxUploadBytes * maxImages + 65536), { headers: { 'Content-Type': contentType } });
    files = (await body.formData()).getAll('files');
  } catch (error) {
    if (error.status === 413) throw error;
    throw new Error('提交格式有误');
  }
  if (!files.length || files.length > maxImages) throw new Error('请分批上传，每批最多九张');
  return Promise.all(files.map(async file => {
    if (!(file instanceof File)) throw new Error('提交格式有误');
    if (file.size > maxUploadBytes) throw tooLarge();
    const bytes = Buffer.from(await file.arrayBuffer());
    const mime = uploadMime(bytes);
    if (!mime || mime === 'application/pdf') throw Object.assign(new Error('请上传 PNG、JPEG 或 WebP 截图'), { status: 415 });
    return { bytes, mime };
  }));
}

const uploadLabels = { credit_report: '征信报告', repayment_plan: '还款计划', statement: '账户截图', quote: '报价截图' };

function uploadReceipt(state, kind, now, { pages, reply } = {}) {
  const label = uploadLabels[kind] || '资料';
  const text = reply || (pages > 1 ? '提交了' + pages + '份' + label : '提交了' + label);
  const item = { message_id: 'message-' + state.messages.length, role: reply ? 'assistant' : 'user', text, at: now, intent: 'upload' };
  ensureTimeline(state);
  state.messages.push(item);
  appendEntry(state, { kind: 'message', ...item });
}

function saveRecognition(state, result, kind, mode, now) {
  const upload_id = randomUUID();
  recognitionDrafts(state, result, { id: randomUUID(), upload_id });
  const fields = result.pages ? result.credit_summary : result.loans[0] || result.credit_summary || result.quote;
  const fields_count = Object.keys(fields || {}).length;
  state.uploads.push({ upload_id, type: kind, recognition_mode: mode, recognized_at: now, deleted_at: now, fields_recognized: fields_count, fields_corrected: 0 });
  return fields_count;
}

function completeRecognition(state, results, kind, mode, now, workspace) {
  const loanCount = results.reduce((total, result) => total + result.loans.length, 0);
  const credit = results.findLast(result => result.credit_summary)?.credit_summary;
  // Put newly recognized loans first so the live confirmation controls target them.
  const previousDrafts = loanCount && !credit ? state.drafts.splice(0) : [];
  const previousQuote = workspace ? state.quoteDraft : null;
  let loanStage;
  let fieldsCount = 0;
  for (const result of results) {
    fieldsCount += saveRecognition(state, result, workspace ? result.doc_type : kind, mode, now);
    if (result.loans.length) loanStage = state.stage;
  }
  state.drafts.push(...previousDrafts);
  if (workspace) {
    const quote = results.findLast(result => result.quote)?.quote;
    state.quoteDraft = quote || previousQuote;
    if (!credit && loanStage) state.stage = loanStage;
    if (quote) {
      uploadReceipt(state, 'quote', now, { reply: '报价已识别，请在报价页面核对并补充费用。' });
    }
    if (results.length > 1) {
      const items = results.map((result, index) => '第' + (index + 1) + '份：' + uploadLabels[result.doc_type]);
      uploadReceipt(state, kind, now, { reply: items.join('；') + '。' });
    }
  }
  if (credit || loanCount) {
    state.cannotHelp = false;
    state.optionOverride = false;
    state.options = [];
    ensureTimeline(state);
    let text = `已识别 ${loanCount} 笔借款，请逐笔核对`;
    if (credit) {
      const count = credit.open_accounts.length;
      text = `已识别 ${count} 个账户，请核对`;
      if (mode === 'credit_pdf_ocr') text = count
        ? `已读出 ${count} 个账户。请对照原报告核对金额和是否有漏项。`
        : '已读出部分征信字段。可以补传“未结清账户”页，或在对话中补录借款。';
    }
    const message = { message_id: `message-${state.messages.length}`, role: 'assistant', text, at: now, intent: 'flow' };
    state.messages.push(message);
    appendEntry(state, { kind: 'message', ...message });
  }
  if (credit) {
    state.creditDraft = credit;
    state.stage = 'credit_confirm';
    state.creditReview = mode === 'credit_pdf_ocr';
    appendEntry(state, { kind: 'credit', at: now, data: credit, review: state.creditReview });
    state.draftSignature = JSON.stringify(['credit', credit]);
  } else {
    captureTurn(state, now);
  }
  return fieldsCount;
}

function activeUpload(job) {
  return job?.state === 'pending' || job?.state === 'running';
}

function uploadStatus(job, now) {
  const { job_id, kind, state, completed_pages, total_pages, started_at, finished_at, error, error_code, error_status, poll_after_ms } = job;
  return { job_id, kind, state, completed_pages, total_pages, elapsed_seconds: Math.max(0, Math.floor((Date.parse(finished_at || now) - Date.parse(started_at)) / 1000)), error, error_code, error_status, poll_after_ms };
}

function isAdmin(request, token) {
  const actual = request.headers.authorization || '';
  const wanted = `Bearer ${token || ''}`;
  return Boolean(token) && Buffer.byteLength(actual) === Buffer.byteLength(wanted) && timingSafeEqual(Buffer.from(actual), Buffer.from(wanted));
}

async function jsonBody(request, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('内容过大，请分批提交'), { status: 413 });
    chunks.push(chunk);
  }
  try { return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; }
  catch { throw new Error('提交格式有误'); }
}

function sanitizeLoan(data, previous, now, id) {
  const typeInput = data.type?.value ?? data.type;
  const type = Object.hasOwn(types, typeInput) ? typeInput : previous?.type?.value || 'other';
  const result = { loan_id: previous?.loan_id || id, display_name: types[type], status: data.confirmed === true ? 'confirmed' : 'draft', type: previous?.type?.value === type ? previous.type : { value: type, source: 'manual', precision: '高', confirmed_at: data.confirmed ? now : null }, origin: 'manual' };
  for (const key of Object.keys(labels).filter(key => !['monthly_income', 'essential_expense', 'initial_cash', 'type'].includes(key))) {
    if (!Object.hasOwn(data, key) && previous?.[key]) {
      result[key] = previous[key];
      continue;
    }
    const raw = data[key] && typeof data[key] === 'object' ? data[key].value : data[key];
    const value = raw === '' || raw == null ? null : key === 'overdue' ? raw : Number(raw);
    if (value != null && (key === 'overdue' ? typeof value !== 'boolean' : !Number.isFinite(value) || value < 0 || value > 1e12)) throw new Error('借款字段有误');
    if (value != null && ['remaining_terms', 'total_terms', 'due_day'].includes(key) && (!Number.isInteger(value) || value < 1 || value > (key === 'due_day' ? 31 : 600))) throw new Error('期数或还款日有误');
    result[key] = previous?.[key]?.value === value ? previous[key] : { value, source: 'manual', precision: value == null ? '未知' : '高', confirmed_at: data.confirmed ? now : null };
  }
  return result;
}

export function createApp({ dbPath = resolve(appRoot, 'data/app.sqlite'), adminToken = process.env.ADMIN_TOKEN, clock = () => new Date(), provider, env = process.env, logger = console.warn, sitePath, dialogue = false, pdfLocalOcr, pdfTimeoutMs = 9400, demoOnlyUploads = false, productRelease = false } = {}) {
  provider ||= createProvider(env, logger);
  if (productRelease && (provider.mode !== 'openai-compatible' || demoOnlyUploads)) {
    throw new Error('产品发布模式需要配置可用于对话和识别的模型服务');
  }
  pdfLocalOcr ??= provider.mode === 'openai-compatible' && env.PDF_LOCAL_OCR !== '0';
  const site = { ...loadSite(sitePath, logger), mode: provider.mode || 'mock' };
  if (demoOnlyUploads) site.demo_only_uploads = true;
  if (productRelease) {
    site.product_release = true;
    site.contact_available = site.phone !== copy.contactPhone || Boolean(site.qr_path);
    if (site.phone === copy.contactPhone) site.phone = '';
    if (site.service_hours === copy.contactHours) site.service_hours = '';
  }
  const store = new Store(dbPath);
  // Preserve ordering within a session. A slow model call must not block
  // static assets or another user's conversation.
  const queues = new Map();
  const workers = new Map();
  function enqueue(sessionId, work) {
    const result = (queues.get(sessionId) || Promise.resolve()).then(work);
    const tail = result.catch(() => {});
    queues.set(sessionId, tail);
    void tail.then(() => {
      if (queues.get(sessionId) === tail) queues.delete(sessionId);
    });
    return result;
  }
  const server = http.createServer((request, response) => {
    const pathname = URL.parse(request.url, 'http://localhost')?.pathname || '';
    const work = () => route(request, response);
    if (!pathname.startsWith('/api/') || pathname === '/api/site' || pathname === '/api/metrics') {
      void work();
      return;
    }
    const adminSession = /^\/api\/admin\/sessions\/([^/]+)/.exec(pathname)?.[1];
    const sessionId = pathname.startsWith('/api/admin/') ? adminSession : request.headers['x-session-id'];
    if (typeof sessionId === 'string' && sessionId) void enqueue(sessionId, work);
    else void work();
  });

  function interruptOrphanedUpload(state, now) {
    const job = state.upload_jobs?.findLast(activeUpload);
    if (!job || workers.get(state.user_id)?.jobId === job.job_id) return;
    Object.assign(job, { state: 'failed', error: '识别已中断，请重新上传', error_code: 'upload_interrupted', error_status: 503, finished_at: now });
    store.save(state);
  }

  function updateJob(sessionId, jobId, update) {
    return enqueue(sessionId, () => {
      const current = store.get(sessionId);
      const job = current?.upload_jobs?.find(item => item.job_id === jobId);
      if (!activeUpload(job)) return false;
      update(current, job, clock().toISOString());
      store.save(current);
      return true;
    });
  }

  async function processUpload(sessionId, jobId, input, { today, sample, pdfSignal }) {
    const pdf = !input.images;
    const kind = pdf ? 'credit_report' : input.kind;
    const modelLogs = [];
    const record = log => modelLogs.push(log);
    const results = [];
    let pages = pdf ? null : input.images.length;
    let mode = provider.mode || 'mock';
    const update = fn => updateJob(sessionId, jobId, fn);
    const saveEvents = (current, now) => {
      addEvent(current, 'upload_submit', { type: kind, pages }, now);
      for (const log of modelLogs) addEvent(current, 'model_call', log, now);
    };
    const markProgress = async (completed, total) => {
      const active = await update((_current, job) => {
        job.completed_pages = completed ?? job.completed_pages + 1;
        job.total_pages = total;
      });
      if (!active) throw new Error('上传任务已结束');
    };
    try {
      await nextTurn();
      if (!await update((_current, job) => { job.state = 'running'; })) return;
      if (pdf) {
        const recognizePage = async page => {
          try {
            const result = await recognizeImage(provider, page, record);
            await markProgress(null, pages);
            return result;
          } catch (error) {
            if (error.reason === 'unreadable_image') await markProgress(null, pages);
            throw error;
          }
        };
        const result = await recognize(Object.assign(input, {
          today, pdfLocalOcr, pdfSignal, recognizePage,
          sameMockFixture: provider.mode !== 'openai-compatible',
          onPdfMode: parsedMode => { mode = parsedMode; },
          onScan: async total => { pages = total; await markProgress(0, total); },
        }));
        pages = result.pages;
        results.push(result);
      } else {
        for (const [index, image] of input.images.entries()) {
          results.push(await recognizeImage(provider, { ...image, kind, sample: sample + Number(kind === 'repayment_plan') * index }, record));
          image.bytes = null;
          await markProgress(index + 1, pages);
        }
      }
      await update((current, job, now) => {
        if (pdfSignal?.aborted) throw pdfError('pdf_timeout');
        if (current.crisis || current.paused) throw Object.assign(new Error(pausedUpload), { status: 409, code: 'upload_paused' });
        saveEvents(current, now);
        const fields_count = completeRecognition(current, results, kind, mode, now, job.workspace);
        addEvent(current, 'upload_result', { type: kind, pages, success: true, fields_count }, now);
        Object.assign(job, { state: 'done', completed_pages: pages, total_pages: pages, finished_at: now });
      });
    } catch (error) {
      await update((current, job, now) => {
        saveEvents(current, now);
        addEvent(current, 'upload_result', { type: kind, pages, success: false }, now);
        const publicError = error.status ? error.message : pdf ? pdfFailed : screenshotFailed;
        if (job.workspace) uploadReceipt(current, kind, now, { reply: publicError });
        Object.assign(job, {
          state: 'failed', finished_at: now,
          error: publicError,
          error_code: error.code || error.reason || (pdf ? 'pdf_failed' : 'recognition_failed'),
          error_status: error.status || 422,
        });
      });
    } finally {
      input.bytes = null;
      for (const image of input.images || []) image.bytes = null;
    }
  }

  function send(response, status, body) {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    response.end(JSON.stringify(body));
  }

  async function route(request, response) {
    try {
      const url = new URL(request.url, 'http://localhost');
      const now = clock().toISOString();
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
      const context = { now, today, id: randomUUID(), provider, dialogue };
      if (!url.pathname.startsWith('/api/')) {
        if (request.method !== 'GET') return send(response, 405, { error: '请求方式有误' });
        const relative = decodeURIComponent(url.pathname === '/' ? '/index.html' : ['/admin', '/admin/'].includes(url.pathname) ? '/admin.html' : url.pathname);
        const path = resolve(publicRoot, '.' + relative);
        if (!path.startsWith(publicRoot + sep)) return send(response, 404, { error: '页面不存在' });
        try {
          const file = await readFile(path);
          const mime = { '.html': 'text/html', '.css': 'text/css', '.mjs': 'text/javascript', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }[extname(path)];
          if (!mime) return send(response, 404, { error: '页面不存在' });
          response.writeHead(200, { 'Content-Type': mime + '; charset=utf-8', 'Cache-Control': 'no-cache', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'", 'X-Content-Type-Options': 'nosniff' });
          response.end(file);
        } catch { send(response, 404, { error: '页面不存在' }); }
        return;
      }
      if (url.pathname === '/api/site' && request.method === 'GET') return send(response, 200, site);
      if (url.pathname.startsWith('/api/admin/')) {
        if (!isAdmin(request, adminToken)) return send(response, 401, { error: '需要管理凭证' });
        return await adminRoute(request, response, url, { store, send, jsonBody, now });
      }
      if (url.pathname === '/api/metrics') {
        if (!isAdmin(request, adminToken)) return send(response, 401, { error: '需要管理凭证' });
        const dormant = user => {
          const last = user.last_activity_at || user.created_at;
          return Date.parse(now) - Date.parse(last) >= 7 * 86400000 && user.dormant_exit_for !== last;
        };
        await Promise.all(store.all().filter(dormant).map(({ user_id }) => enqueue(user_id, () => {
          const user = store.get(user_id);
          if (!user || !dormant(user)) return;
          addEvent(user, 'exit', { last_step: user.stage, reason: 'seven_days_inactive' }, now);
          user.dormant_exit_for = user.last_activity_at || user.created_at;
          store.save(user);
        })));
        return send(response, 200, await calculate('metrics', selectCohort(store.all(), url.searchParams)));
      }
      if (url.pathname === '/api/session' && request.method === 'POST' && !request.headers['x-session-id']) {
        const state = newState(randomUUID(), now);
        state.site = site;
        store.save(state);
        return send(response, 201, await publicView(state));
      }
      const id = request.headers['x-session-id'];
      const state = typeof id === 'string' ? store.get(id) : null;
      if (!state) return send(response, 401, { error: '会话已失效，请重新开始' });
      state.site = site;
      state.last_activity_at = now;
      if (url.pathname === '/api/session' && ['GET', 'POST'].includes(request.method)) {
        interruptOrphanedUpload(state, now);
        store.save(state);
        const view = await publicView(state);
        const lastUpload = state.upload_jobs?.at(-1);
        if (lastUpload) view.upload_job = uploadStatus(lastUpload, now);
        return send(response, 200, view);
      }
      if (url.pathname === '/api/consent' && request.method === 'POST') {
        const next = consentState(state, await jsonBody(request), now, dialogue);
        store.save(next);
        return send(response, 200, await publicView(next));
      }
      if (!state.consent) return send(response, 403, { error: '请先完成隐私同意' });
      if (url.pathname === '/api/chat' && request.method === 'POST') {
        const input = await jsonBody(request);
        if (typeof input.text !== 'undefined' && (typeof input.text !== 'string' || input.text.length > 4000)) throw new Error('消息过长或格式有误');
        const requestId = typeof input.request_id === 'string' ? input.request_id.slice(0, 100) : null;
        if (requestId && state.receipts[requestId]) return send(response, 200, await publicView(state));
        const next = await transition(state, input, context);
        if (requestId) next.receipts[requestId] = true;
        store.save(next);
        return send(response, 200, await publicView(next));
      }
      if (url.pathname === '/api/upload-status' && request.method === 'GET') {
        interruptOrphanedUpload(state, now);
        const job = state.upload_jobs?.find(item => item.job_id === url.searchParams.get('job_id'));
        if (!job) return send(response, 404, { error: '上传任务不存在' });
        const result = uploadStatus(job, now);
        if (job.state === 'done') result.view = await publicView(state);
        return send(response, 200, result);
      }
      if (url.pathname === '/api/upload' && request.method === 'POST') {
        const contentType = request.headers['content-type'] || '';
        if (productRelease && contentType.startsWith('application/json')) {
          request.resume();
          return send(response, 415, { error: '请选择图片或 PDF 文件' });
        }
        if (demoOnlyUploads && !contentType.startsWith('application/json')) {
          request.resume();
          return send(response, 415, { error: '内测只接受虚构示例资料' });
        }
        interruptOrphanedUpload(state, now);
        const requestId = request.headers['x-request-id']?.slice(0, 100);
        const retriedJob = requestId && state.upload_jobs?.findLast(job => job.request_ids?.includes(requestId));
        const existingJob = retriedJob || state.upload_jobs?.findLast(activeUpload);
        if (existingJob) {
          request.resume();
          if (requestId && !retriedJob) {
            (existingJob.request_ids ??= []).push(requestId);
            store.save(state);
          }
          return send(response, 202, uploadStatus(existingJob, now));
        }
        if (workers.has(state.user_id)) {
          request.resume();
          return send(response, 409, { error: '上一份资料仍在结束处理，请稍后重试' });
        }
        if (state.crisis || state.paused) return send(response, 409, { error: pausedUpload });
        const workspace = workspaceMode(request.headers['x-workspace-mode']);
        const quickReady = ['total_debt', 'monthly_payment', 'monthly_income'].every(key => state.quick[key]?.value != null);
        if (!quickReady && !workspace) {
          const missing = Object.entries({ total_debt: '总欠款', monthly_payment: '月供', monthly_income: '月收入' })
            .filter(([key]) => state.quick[key]?.value == null)
            .map(([, label]) => label);
          return send(response, 409, { error: missing.length ? `请先补充：${missing.join('、')}` : '请先完成快速三问' });
        }
        if (requestId && state.receipts[requestId]) {
          request.resume();
          return send(response, 200, await publicView(state));
        }
        const batch = contentType.startsWith('multipart/form-data');
        let input;
        if (contentType.startsWith('application/json')) {
          input = await jsonBody(request);
          if (demoOnlyUploads) {
            if (input?.demo !== true) return send(response, 415, { error: '内测只接受虚构示例资料' });
            input = { demo: true, kind: input.kind, fail: input.fail === true };
          }
        }
        else if (batch) {
          const images = await readImageBatch(request, contentType);
          input = { kind: request.headers['x-upload-kind'] || 'repayment_plan', images };
        } else {
          const chunks = [];
          let prefix = Buffer.alloc(0);
          for await (const chunk of uploadChunks(request, maxUploadBytes)) {
            if (prefix.length < 12) prefix = Buffer.concat([prefix, chunk.subarray(0, 12 - prefix.length)]);
            if (prefix.length < 5 || prefix.subarray(0, 5).toString() === '%PDF-' || provider.mode === 'openai-compatible') chunks.push(chunk);
            else chunks.length = 0;
          }
          input = { kind: request.headers['x-upload-kind'], mime: uploadMime(prefix), bytes: chunks.length ? Buffer.concat(chunks) : null, pages: 1 };
        }
        const pdf = !batch && (input.mime === 'application/pdf' || ['credit_pdf_text', 'pdf'].includes(input.kind) || contentType.startsWith('application/pdf'));
        if (pdf || batch) {
          if (pdf) input = { kind: 'credit_pdf_text', bytes: input.bytes };
          const acceptedAt = clock().toISOString();
          const job = { job_id: randomUUID(), kind: pdf ? 'credit_report' : input.kind, request_ids: requestId ? [requestId] : [], state: 'pending', completed_pages: 0, total_pages: pdf ? null : input.images.length, started_at: acceptedAt, workspace, ...(pdf ? { poll_after_ms: 350 } : {}) };
          if (workspace) uploadReceipt(state, job.kind, acceptedAt, { pages: pdf ? 1 : input.images.length });
          (state.upload_jobs ??= []).push(job);
          store.save(state);
          send(response, 202, uploadStatus(job, acceptedAt));
          const sessionId = state.user_id;
          const sample = state.uploads.filter(upload => upload.type === 'repayment_plan').length;
          const worker = processUpload(sessionId, job.job_id, input, { today, sample, pdfSignal: pdf ? AbortSignal.timeout(pdfTimeoutMs) : undefined })
            .catch(() => logger('上传任务状态保存失败'))
            .finally(() => workers.delete(sessionId));
          workers.set(sessionId, { jobId: job.job_id, worker });
          return;
        }
        if (provider.mode === 'openai-compatible' && input.bytes && !input.mime) { input.bytes = null; return send(response, 415, { error: '请上传 PNG、JPEG 或 WebP 截图' }); }
        const pages = input.pages ?? 1;
        if (!Number.isInteger(pages) || pages < 1 || pages > maxImages) throw new Error('请分批上传，每批最多九张');
        const kind = input.kind || 'repayment_plan';
        addEvent(state, 'upload_submit', { type: kind, pages }, now);
        if (workspace) uploadReceipt(state, kind, now, { pages });
        try {
          const results = [];
          const sample = state.uploads.filter(upload => upload.type === 'repayment_plan').length;
          for (let index = 0; index < pages; index++) {
            results.push(await recognizeImage(input.demo === true ? new MockProvider() : provider, { kind, mime: input.mime, bytes: input.bytes, sample: sample + Number(kind === 'repayment_plan') * index, fail: input.fail === true }, log => addEvent(state, 'model_call', log, now)));
          }
          const fields_count = completeRecognition(state, results, kind, input.demo === true ? 'mock' : provider.mode || 'mock', now, workspace);
          addEvent(state, 'upload_result', { type: kind, pages, success: true, fields_count }, now);
        } catch (error) {
          addEvent(state, 'upload_result', { type: kind, pages, success: false }, now);
          if (workspace) uploadReceipt(state, kind, now, { reply: screenshotFailed });
          store.save(state);
          return send(response, 422, { error: screenshotFailed });
        } finally { input.bytes = null; }
        if (requestId) state.receipts[requestId] = true;
        store.save(state);
        return send(response, 200, await publicView(state));
      }
      if (url.pathname === '/api/loans' && request.method === 'GET') return send(response, 200, { loans: await Promise.all(state.loans.map(loan => loanView(loan))) });
      if (url.pathname === '/api/profile' && request.method === 'PATCH') {
        if (state.crisis || state.paused) return send(response, 409, { error: '采集已暂停' });
        const input = await jsonBody(request);
        for (const key of ['monthly_income', 'essential_expense', 'initial_cash']) {
          if (!Object.hasOwn(input, key)) continue;
          const value = input[key] === '' || input[key] == null ? null : Number(input[key]);
          if (value !== null && (!Number.isFinite(value) || value < 0 || value > 1e12)) throw new Error('收入与支出字段有误');
          state.profile[key] = { value, source: 'manual', precision: value == null ? '未知' : '高', confirmed_at: now };
        }
        if (state.profile.monthly_income) state.quick.monthly_income = state.profile.monthly_income;
        const pressure = await calculate('quick_pressure', { ...state.quick, essential_expense: state.profile.essential_expense });
        if (pressure.status === 'ok') { state.pressure = pressure; state.quickTier = pressure.quick_tier; }
        else state.pressure = null;
        if (state.report) await refreshReport(state, now);
        store.save(state);
        return send(response, 200, await publicView(state));
      }
      if (url.pathname.startsWith('/api/loans') && ['POST', 'PATCH', 'DELETE'].includes(request.method)) {
        if (state.crisis || state.paused) return send(response, 409, { error: '采集已暂停' });
        const loanId = url.pathname.split('/')[3];
        const existing = [...state.loans, ...state.drafts].find(loan => loan.loan_id === loanId);
        const hadReport = Boolean(state.report);
        if (loanId && !existing) return send(response, 404, { error: '这笔借款不存在' });
        if (request.method === 'DELETE') {
          state.loans = state.loans.filter(loan => loan.loan_id !== loanId);
          state.drafts = state.drafts.filter(loan => loan.loan_id !== loanId);
        } else {
          const data = await jsonBody(request);
          const loan = sanitizeLoan(data, existing, now, randomUUID());
          state.loans = state.loans.filter(item => item.loan_id !== loan.loan_id);
          state.drafts = state.drafts.filter(item => item.loan_id !== loan.loan_id);
          if (loan.status === 'confirmed') {
            state.loans.push(loan);
            if (!state.events.some(event => event.name === 'task_start')) addEvent(state, 'task_start', { channel: state.channel }, now);
            addEvent(state, 'loan_confirm', { source: ['manual'], corrected_fields: Object.keys(data).filter(key => Object.hasOwn(labels, key)), human_assisted: false }, now);
          } else {
            state.drafts.unshift(loan);
            state.stage = 'loan_confirm';
          }
        }
        state.no_other_loans = existing ? state.no_other_loans : false;
        state.detailed = false;
        state.report = null;
        state.differenceChoice = null;
        if (request.method === 'DELETE') {
          state.messages = [];
          state.timeline = [];
          state.promptKey = null;
          state.draftSignature = null;
        }
        state.options = [];
        if (hadReport && !state.drafts.length) await refreshReport(state, now);
        else if (!state.drafts.length) state.stage = 'sources';
        captureTurn(state, now);
        store.save(state);
        return send(response, 200, await publicView(state));
      }
      if (url.pathname === '/api/overview' && request.method === 'GET') {
        const confirmed = state.loans.filter(loan => loan.status !== 'draft');
        const payload = { loans: confirmed, ...state.profile, today: context.today, strategy: url.searchParams.get('strategy') || 'avalanche', extra_payment: url.searchParams.get('extra') || '0' };
        const [summary, order, calendar, loans, progress] = await Promise.all([calculate('summary', payload), calculate('order', payload), calculate('calendar', payload), Promise.all(confirmed.map(loan => loanView(loan))), calculate('progress', { ...state, loans: confirmed })]);
        return send(response, 200, { summary, order, calendar, loans, progress });
      }
      if (url.pathname.startsWith('/api/calc/') && request.method === 'POST') {
        const op = url.pathname.split('/')[3];
        if (!calcOperations.has(op)) return send(response, 404, { error: '计算不存在' });
        const data = await jsonBody(request);
        if (state.crisis) return send(response, 409, { error: '请先照顾好自己' });
        // Tier and internal flags never leave this API.
        const result = await calculate(op, data);
        delete result.quick_tier;
        delete result.detail_tier;
        delete result.internal_flags;
        return send(response, 200, result);
      }
      if (url.pathname === '/api/events' && request.method === 'POST') {
        const data = await jsonBody(request);
        if (adminEvents.has(data.name)) {
          if (!isAdmin(request, adminToken)) return send(response, 401, { error: '需要管理凭证' });
          if (data.name === 'tier_review') {
            if (![1, 2, 3, 4].includes(data.tier)) throw new Error('分层有误');
            state.tierHistory = [...(state.tierHistory || []), { tier: state.reviewed_tier || 'unknown', updated_at: now }];
            state.reviewed_tier = data.tier;
            state.tierReview = { reviewer: 'local-admin', basis: String(data.basis || '').slice(0, 1000), version: 'v1.1', updated_at: now };
            if (data.tier === 4) { state.layer4 = true; state.contacts = []; }
          }
          if (data.name === 'contact_made' && state.layer4) throw new Error('该用户不展示联系方式');
          if (data.name === 'contact_made' && state.contacts.at(-1)) state.contacts.at(-1).contacted_at = now;
          addEvent(state, data.name, { method: data.method || 'manual_verified' }, now);
        } else {
          if (!clientEvents.has(data.name)) throw new Error('事件不允许由前端提交');
          if (data.name === 'contact_click' && state.layer4) throw new Error('当前没有联系方式');
          if (data.name === 'contact_click' && state.contacts.at(-1)) state.contacts.at(-1).clicked_at = now;
          if (data.name === 'tool_open' && data.page === 'data' && !state.layer4) showContact(state, 'my_data', now);
          const dwellCount = dwellEventCounts.get(data.name);
          if (dwellCount) {
            const { page, [dwellCount]: count } = data.props || {};
            if (!dwellPages.has(page) || !Number.isSafeInteger(count) || count < 0) throw new Error('停留事件参数有误');
            addEvent(state, data.name, { page, [dwellCount]: count }, now);
          } else {
            addEvent(state, data.name, { page: String(data.page || '').slice(0, 30), method: 'placeholder' }, now);
          }
        }
        store.save(state);
        return send(response, 200, await publicView(state));
      }
      if (url.pathname === '/api/data' && request.method === 'DELETE') {
        const scope = url.searchParams.get('scope');
        if (scope === 'all') {
          store.delete(state.user_id);
          return send(response, 200, { deleted: true, page: 'consent' });
        }
        if (!['loans', 'profile', 'credit', 'uploads'].includes(scope)) throw new Error('删除分组有误');
        if (scope === 'loans') { state.loans = []; state.quick = {}; }
        if (scope === 'profile') { state.profile = {}; state.quick = {}; }
        if (scope === 'credit') state.credit_summary = null;
        if (scope === 'uploads') state.uploads = [];
        // Remove derived and conversational copies too, including analytics
        // properties that may contain the deleted figures.
        state.messages = [];
        state.timeline = [];
        state.promptKey = null;
        state.draftSignature = null;
        state.events = state.events.filter(event => ['consent_accept', 'task_start'].includes(event.name));
        state.drafts = [];
        delete state.loan_intake_clarification;
        state.creditDraft = null;
        delete state.creditReview;
        state.quoteDraft = null;
        state.report = null;
        state.pressure = null;
        state.options = [];
        state.guideLogs = [];
        state.guideClicked = [];
        state.contacts = [];
        state.detailed = false;
        state.detailTier = null;
        state.quickTier = null;
        state.differenceChoice = null;
        state.differences = null;
        state.no_other_loans = false;
        state.receipts = {};
        delete state.upload_jobs;
        state.queueUpdates = {};
        state.contactRegistrations = [];
        state.stage = ['profile', 'loans'].includes(scope) ? 'quick' : 'sources';
        addEvent(state, 'data_delete', { scope }, now);
        store.save(state);
        return send(response, 200, await publicView(state));
      }
      send(response, 404, { error: '接口不存在' });
    } catch (error) {
      if (!response.headersSent) send(response, error.status || 400, { error: forbiddenHits(error.message).length ? '处理未完成，请核对输入后重试' : error.message });
      else response.end();
    }
  }
  return { server, store, close: async () => {
    await new Promise(resolveClose => { server.close(resolveClose); server.closeIdleConnections(); });
    await Promise.allSettled([...queues.values()]);
    await Promise.allSettled([...workers.values()].map(({ worker }) => worker));
    store.close();
  } };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const provider = createProvider();
  // Dialogue is the default when a real model is configured; DIALOGUE_MODE=0 opts back into the staged wizard.
  const dialogue = provider.mode === 'openai-compatible' && process.env.DIALOGUE_MODE !== '0';
  const app = createApp({ provider, dialogue, productRelease: process.env.APP_PRODUCT_RELEASE === '1' });
  const port = Number(process.env.PORT || 5180);
  app.server.listen(port, '127.0.0.1', () => console.log(`个人债务管家 http://localhost:${port}`));
}
