import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { client } from './helpers.mjs';
import { startFake, textResponse } from './fake-openai.mjs';
import { recognize, validateRecognition } from '../server/llm/recognize.mjs';
import { compare, evaluateRecognition } from '../eval/recognition/run.mjs';
import { renderCreditConfirmation, renderTimeline } from '../public/chat-render.mjs';
import * as chatRender from '../public/chat-render.mjs';

function makePdf(pages, { distinctWidths = false, withQueries = false } = {}) {
  // Without a page count, generate a fictional text report.
  const script = pages ? [
    'import pymupdf, sys',
    'with pymupdf.open() as source, pymupdf.open() as doc:',
    '    first = source.new_page(width=144, height=72)',
    '    first.insert_text((20, 20), "Synthetic scan")',
    '    png = first.get_pixmap().tobytes("png")',
    '    for index in range(int(sys.argv[1])):',
    '        page = doc.new_page(width=144 + index * int(sys.argv[2]), height=72)',
    '        page.insert_image(page.rect, stream=png)',
    '    sys.stdout.buffer.write(doc.tobytes())',
  ].join('\n') : [
    'import pymupdf, sys',
    'with pymupdf.open() as doc:',
    '    txt = "个人信用报告\\n2025年01月01日虚构银行发放的1000元其他贷款。余额38935。\\n2025年02月01日虚构银行发放的1100元其他贷款。余额1190。"',
    ...(withQueries ? [
      '    txt += "\\n报告时间：2025-12-04 09:00:00\\n查询记录\\n机构查询记录明细\\n编号\\n查询日期\\n查询机构\\n查询原因\\n1\\n2025年11月24日\\n虚构银行\\n贷款审批"',
    ] : []),
    '    doc.new_page().insert_text((25, 35), txt, fontname="china-s", fontsize=9)',
    '    sys.stdout.buffer.write(doc.tobytes())',
  ].join('\n');
  const result = spawnSync(process.env.PYTHON || 'python', ['-B', '-c', script, ...(pages ? [String(pages), distinctWidths ? '72' : '0'] : [])], { windowsHide: true });
  assert.equal(result.status, 0);
  return result.stdout;
}

async function fake(t, handler) {
  const local = await startFake(handler);
  t.after(() => local.close());
  return local;
}

const upload = (c, body, mime = 'application/pdf') => fetch(c.base + '/api/upload', {
  method: 'POST', headers: { 'X-Session-ID': c.id, 'Content-Type': mime }, body,
});

async function accepted(response) {
  assert.equal(response.status, 202);
  const job = await response.json();
  assert.match(job.job_id, /^[0-9a-f-]{36}$/);
  assert.equal(job.state, 'pending');
  return job;
}

async function waitUpload(c, job, matches = status => ['done', 'failed'].includes(status.state)) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const status = await c.ok('/api/upload-status?job_id=' + job.job_id);
    if (matches(status)) return status;
    await delay(25);
  }
  assert.fail('上传任务未达到预期状态');
}

async function pdfView(c, response) {
  const job = await accepted(response);
  const status = await waitUpload(c, job);
  assert.equal(status.state, 'done', status.error);
  return status.view;
}

test('文字 PDF 进入确认草稿，保留 null 与页数且不调用视觉模型', async t => {
  const local = await fake(t);
  const c = await client(t, { env: local.env });
  await c.quick();
  const bytes = makePdf();
  const expected = await recognize({ kind: 'credit_pdf_text', bytes, today: '2026-11-13' });
  const response = await upload(c, bytes, 'application/octet-stream');
  const state = await pdfView(c, response);
  assert.equal(state.stage, 'credit_confirm');
  assert.deepEqual(state.creditDraft, expected.credit_summary);
  assert.equal(state.credit_summary, null);
  assert.equal(state.uploads[0].recognition_mode, 'credit_pdf_text');
  const stored = c.app.store.get(c.id);
  assert.equal(stored.events.find(event => event.name === 'upload_result').props.pages, 1);
  assert.equal(local.requests.length, 0);
  assert.doesNotMatch(JSON.stringify(stored), /%PDF-|per_page_text_len|base64/);
  assert.equal(validateRecognition({ ...expected, pages: 99 }).pages, undefined);
});

test('本机 PDF 识别可保留暂未识别类型的借款余额', () => {
  const input = {
    doc_type: 'credit_report', loans: [], pages: 1,
    credit_summary: { open_accounts: [{ kind: 'other', balance: 3500.25 }] },
  };
  const result = validateRecognition(input, { pdf: true });
  assert.deepEqual(result.credit_summary.open_accounts, [{ kind: 'other', balance: 3500.25, limit: null, used: null }]);
  assert.throws(() => validateRecognition(input), /账户类型有误/);
});

test('查询窗口仅保留白名单中的窗口、字段和原因，并校验整数计数', () => {
  const input = {
    doc_type: 'credit_report', loans: [],
    credit_summary: {
      open_accounts: [], private_note: 'discard-me',
      query_windows: {
        '1m': { total: 2, hard: 1, soft: 1, by_reason: { 贷款审批: 1, 本人查询: 1, private_note: 'discard-me' }, private_note: 'discard-me' },
        '3m': null, '2m': { total: 9 },
      },
    },
  };
  const summary = validateRecognition(input).credit_summary;
  assert.equal(Object.hasOwn(summary, 'private_note'), false);
  assert.deepEqual(summary.query_windows, {
    '1m': { total: 2, hard: 1, soft: 1, by_reason: { 贷款审批: 1, 本人查询: 1 } }, '3m': null, '6m': null,
  });
  input.credit_summary.query_windows['1m'].by_reason.贷款审批 = 1.5;
  assert.throws(() => validateRecognition(input), /字段类型/);
});

test('P06 渲染查询窗口复选框，提交时按勾选结果保存或跳过', async t => {
  const c = await client(t, { env: {} });
  await c.quick();
  const bytes = makePdf(undefined, { withQueries: true });
  const response = await upload(c, bytes);
  const state = await pdfView(c, response);
  const html = renderTimeline(state, { credit: renderCreditConfirmation });
  assert.equal(state.creditDraft.queries_1m, 1);
  assert.match(html, /name="queries_1m" checked [^>]*><span><strong>近 1 个月查询次数<\/strong><span class="data-display">1 次/);
  assert.match(html, /name="query_windows" checked [^>]*><span><strong>近 1\/3\/6 个月查询/);
  for (const months of [1, 3, 6]) {
    const window = state.creditDraft.query_windows[`${months}m`];
    assert.ok(html.includes(`${months} 个月：${window.total} 次（其中贷款审批等硬查询 ${window.hard} 次）`));
  }
  const partial = renderCreditConfirmation({ query_windows: { '1m': null, '3m': { total: 0, hard: 0 }, '6m': null } });
  assert.match(partial, /1 个月：未知\n3 个月：0 次（其中贷款审批等硬查询 0 次）\n6 个月：未知/);
  await c.chat({ action: 'confirm_credit', selected: ['queries_3m'] });
  assert.equal(c.app.store.get(c.id).credit_summary.query_windows, undefined);
  assert.equal(c.app.store.get(c.id).credit_summary.queries_1m, undefined);

  const again = await upload(c, bytes);
  await pdfView(c, again);
  await c.chat({ action: 'confirm_credit', selected: ['query_windows', 'queries_1m'] });
  assert.deepEqual(c.app.store.get(c.id).credit_summary.query_windows.value, state.creditDraft.query_windows);
  assert.equal(c.app.store.get(c.id).credit_summary.queries_1m.value, 1);
});

test('扫描 PDF 核对卡默认不勾选，未确认的识别字段不入档', async t => {
  const c = await client(t);
  await c.quick();
  const stored = c.app.store.get(c.id);
  stored.stage = 'credit_confirm';
  stored.creditReview = true;
  stored.creditDraft = { current_overdue: true, queries_3m: 3, open_accounts: [] };
  c.app.store.save(stored);

  const declined = await c.chat({ workspace: 'debt', action: 'confirm_credit', selected: ['open_accounts'] });
  assert.equal(declined.credit_summary, null);
  assert.deepEqual(declined.creditDraft, stored.creditDraft);
  const card = declined.timeline.findLast(entry => entry.kind === 'credit');
  assert.equal(card.review, true);
  const html = renderCreditConfirmation(card.data, true, 'credit_pdf_ocr', card.review);
  assert.match(html, /可能漏读/);
  assert.doesNotMatch(html, / checked|name="open_accounts"/);

  const confirmed = await c.chat({ workspace: 'debt', action: 'confirm_credit', selected: ['current_overdue'] });
  assert.equal(confirmed.credit_summary.current_overdue.value, true);
  assert.equal(confirmed.credit_summary.queries_3m, undefined);
  assert.equal(confirmed.creditDraft, null);
});

test('查询原因评测计入多识别的原因', () => {
  const fields = compare({ 贷款审批: 1 }, { 贷款审批: 1, 贷后管理: 1 }, 'credit_summary.query_windows.1m.by_reason');
  assert.deepEqual(fields.map(({ correct, hallucinated }) => [correct, hallucinated]), [[true, false], [false, true]]);
});

test('扫描 PDF 逐页渲染走 mock，同一虚构账户只进一次确认草稿', async t => {
  const c = await client(t, { env: {} });
  await c.quick();
  const response = await upload(c, makePdf(2));
  const state = await pdfView(c, response);
  assert.equal(state.stage, 'credit_confirm');
  assert.equal(state.creditDraft.open_accounts.length, 4);
  assert.equal(state.uploads[0].recognition_mode, 'mock');
  assert.equal(c.app.store.get(c.id).events.find(event => event.name === 'upload_result').props.pages, 2);
});

test('扫描 PDF 给视觉适配层发送逐页 PNG，机构未知的相近账户各自保留', async t => {
  const local = await fake(t, (_body, index) => textResponse(JSON.stringify({
    doc_type: 'credit_report', loans: [],
    credit_summary: { open_accounts: [{ kind: 'bank_loan', balance: 1000 + index, private_note: 'discard-me' }] },
  })));
  const c = await client(t, { env: local.env });
  await c.quick();
  const response = await upload(c, makePdf(2));
  const state = await pdfView(c, response);
  assert.equal(state.creditDraft.open_accounts.length, 2);
  assert.equal(local.requests.length, 2);
  for (const request of local.requests) {
    assert.match(request.messages.at(-1).content[1].image_url.url, /^data:image\/png;base64,iVBORw0KGgo/);
  }
  assert.doesNotMatch(JSON.stringify(c.app.store.get(c.id)), /discard-me|base64/);
});

test('PDF 超时会终止慢速识别，不生成部分草稿，且可重新上传', async t => {
  let notifyClosed;
  const closed = new Promise(resolve => { notifyClosed = resolve; });
  const local = await fake(t, (_body, index, response) => {
    if (index === 1) return textResponse(JSON.stringify({
      doc_type: 'credit_report', loans: [],
      credit_summary: { open_accounts: [{ kind: 'bank_loan', balance: 500 }] },
    }));
    response.once('close', notifyClosed);
  });
  const c = await client(t, { env: local.env, pdfTimeoutMs: 3000 });
  await c.quick();
  const job = await accepted(await upload(c, makePdf(2)));
  assert.equal(job.poll_after_ms, 350);
  const status = await waitUpload(c, job);
  assert.equal(status.state, 'failed');
  assert.equal(status.error_code, 'pdf_timeout');
  assert.equal(status.error_status, 504);
  assert.equal(local.requests.length, 2);
  await closed;
  const stored = c.app.store.get(c.id);
  assert.equal(stored.uploads.length, 0);

  const recovered = await pdfView(c, await upload(c, makePdf()));
  assert.equal(recovered.creditDraft.open_accounts.length, 2);
});

test('扫描 PDF 每批最多并发三页，乱序完成后仍按原页序合并', async () => {
  const finished = [];
  let active = 0;
  let peak = 0;
  let releaseFirstBatch;
  const firstBatchReady = new Promise(resolve => { releaseFirstBatch = resolve; });
  const deadline = setTimeout(() => releaseFirstBatch(), 5000);
  const input = {
    kind: 'credit_pdf_text',
    bytes: makePdf(4, { distinctWidths: true }),
    async recognizePage(page) {
      // PNG IHDR width identifies the physical page regardless of render timing.
      const number = page.bytes.readUInt32BE(16) / 150 - 1;
      peak = Math.max(peak, ++active);
      if (active === 3) releaseFirstBatch();
      if (number < 4) await firstBatchReady;
      else assert.equal(active, 1);
      if (number === 1) await new Promise(resolve => setImmediate(resolve));
      active--;
      finished.push(number);
      return { doc_type: 'credit_report', loans: [], credit_summary: {
        open_accounts: [{ kind: 'bank_loan', balance: number * 1000 }],
      } };
    },
  };
  try {
    const result = await recognize(input);
    assert.equal(peak, 3);
    assert.equal(finished.indexOf(1), 2);
    assert.equal(finished[3], 4);
    assert.deepEqual(result.credit_summary.open_accounts.map(account => account.balance), [1000, 2000, 3000, 4000]);
    assert.equal(result.pages, 4);
    assert.equal(input.bytes, null);
  } finally { clearTimeout(deadline); }
});

test('PDF 上传服务端拒绝超字节数及超页数，不生成草稿', async t => {
  const c = await client(t, { env: {} });
  await c.quick();
  const tooManyPages = await accepted(await upload(c, makePdf(21)));
  const failed = await waitUpload(c, tooManyPages);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.error_status, 413);
  assert.equal(failed.error_code, 'page_limit');
  assert.match(failed.error, /20 页/);
  const tooManyBytes = await upload(c, Buffer.alloc(20 * 1024 * 1024 + 1));
  assert.equal(tooManyBytes.status, 413);
  assert.match((await tooManyBytes.json()).error, /20 MB/);
  assert.equal(c.app.store.get(c.id).creditDraft, null);
});

const imageBytes = index => Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from('private-image-' + index),
]);

function uploadImages(c, requestId) {
  const body = new FormData();
  for (const index of [1, 2]) body.append('files', new Blob([imageBytes(index)], { type: 'image/png' }), `private-${index}.png`);
  return fetch(c.base + '/api/upload', {
    method: 'POST', headers: { 'X-Session-ID': c.id, 'X-Request-ID': requestId, 'X-Upload-Kind': 'repayment_plan' }, body,
  });
}

test('PDF 受理返回 job_id 并保存到会话，任务仅供本会话查询', async t => {
  const c = await client(t, { env: {} });
  await c.quick();
  const job = await accepted(await upload(c, makePdf()));
  assert.equal(job.completed_pages, 0);
  assert.equal(job.view, undefined);
  assert.equal(c.app.store.get(c.id).upload_jobs[0].job_id, job.job_id);
  assert.equal((await c.ok('/api/session')).upload_job.job_id, job.job_id);
  const created = await fetch(c.base + '/api/session', { method: 'POST' });
  const other = await created.json();
  await c.ok('/api/consent', 'POST', { privacy: true, sensitive: true }, { 'X-Session-ID': other.user_id });
  assert.equal((await c.request('/api/upload-status?job_id=' + job.job_id, 'GET', undefined, { 'X-Session-ID': other.user_id })).status, 404);
  assert.equal((await waitUpload(c, job)).state, 'done');
});

test('扫描 PDF 轮询从 running 到 done，逐页保存进度且并入最新状态', async t => {
  const gate = Promise.withResolvers();
  const local = await fake(t, async (_body, index) => {
    if (index === 2) await gate.promise;
    return textResponse(JSON.stringify({ doc_type: 'credit_report', loans: [], credit_summary: { open_accounts: [] } }));
  });
  const start = Date.parse('2026-11-13T03:00:00Z');
  let now = start;
  const c = await client(t, { env: { ...local.env, LLM_VISION_TIMEOUT_MS: '10000' }, clock: () => new Date(now) });
  await c.quick();
  try {
    const job = await accepted(await upload(c, makePdf(2)));
    now += 7000;
    const running = await waitUpload(c, job, status => status.completed_pages === 1 || status.state === 'failed');
    assert.equal(running.state, 'running');
    assert.equal(running.total_pages, 2);
    assert.equal(running.elapsed_seconds, 7);
    assert.equal(running.view, undefined);
    assert.equal((await c.ok('/api/session')).upload_job.completed_pages, 1);
    assert.equal(c.app.store.get(c.id).upload_jobs[0].completed_pages, 1);
    await c.ok('/api/profile', 'PATCH', { essential_expense: 4000 });
    gate.resolve();
    const done = await waitUpload(c, job);
    assert.equal(done.state, 'done', done.error);
    assert.equal(done.completed_pages, 2);
    assert.equal(done.total_pages, 2);
    assert.equal(done.view.stage, 'credit_confirm');
    assert.equal(done.view.profile.fields.essential_expense.value, 4000);
  } finally { gate.resolve(); }
});

test('多图识别失败保存后端错误码和进度，不写部分草稿', async t => {
  const fixture = await recognize({ kind: 'repayment_plan' });
  const local = await fake(t, (_body, index) => textResponse(JSON.stringify(index === 1 ? fixture : { doc_type: 'unknown', loans: [] })));
  const c = await client(t, { env: local.env });
  await c.quick();
  const job = await accepted(await uploadImages(c, 'failed-batch'));
  const failed = await waitUpload(c, job);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.total_pages, 2);
  assert.equal(failed.completed_pages, 1);
  assert.equal(failed.error_code, 'unreadable_image');
  assert.equal(failed.error_status, 422);
  assert.match(failed.error, /识别失败/);
  assert.equal(failed.view, undefined);
  const stored = c.app.store.get(c.id);
  assert.equal(stored.upload_jobs[0].error_code, failed.error_code);
  assert.equal(stored.drafts.length, 0);
  assert.equal(stored.uploads.length, 0);
  assert.doesNotMatch(JSON.stringify(stored), /private-\d\.png|base64/);
});

test('多图重复提交复用进行中的 job_id，同请求重试不会重复识别', async t => {
  const gate = Promise.withResolvers();
  const fixture = await recognize({ kind: 'repayment_plan' });
  const local = await fake(t, async () => {
    await gate.promise;
    return textResponse(JSON.stringify(fixture));
  });
  const c = await client(t, { env: { ...local.env, LLM_VISION_TIMEOUT_MS: '10000' } });
  await c.quick();
  try {
    const job = await accepted(await uploadImages(c, 'first-batch'));
    for (const requestId of ['first-batch', 'other-batch']) {
      const response = await uploadImages(c, requestId);
      assert.equal(response.status, 202);
      assert.equal((await response.json()).job_id, job.job_id);
    }
    gate.resolve();
    assert.equal((await waitUpload(c, job)).state, 'done');
    for (const requestId of ['first-batch', 'other-batch']) {
      const retry = await uploadImages(c, requestId);
      assert.equal(retry.status, 202);
      assert.equal((await retry.json()).job_id, job.job_id);
    }
    assert.equal(local.requests.length, 2);
    for (const [index, request] of local.requests.entries()) {
      assert.equal(request.messages.at(-1).content[1].image_url.url, 'data:image/png;base64,' + imageBytes(index + 1).toString('base64'));
    }
    const stored = c.app.store.get(c.id);
    assert.equal(stored.upload_jobs.length, 1);
    assert.equal(stored.drafts.length, 2);
  } finally { gate.resolve(); }
});

test('恢复会话时将没有运行任务的旧记录标记为中断，可重新上传', async t => {
  const c = await client(t, { env: {} });
  await c.quick();
  const state = c.app.store.get(c.id);
  state.upload_jobs = [{ job_id: 'interrupted', state: 'running', started_at: state.created_at, completed_pages: 1, total_pages: 2 }];
  c.app.store.save(state);
  const restored = (await c.ok('/api/session')).upload_job;
  assert.equal(restored.state, 'failed');
  assert.equal(restored.error_code, 'upload_interrupted');
  assert.equal(restored.completed_pages, 1);
  assert.equal((await c.ok('/api/upload-status?job_id=interrupted')).state, 'failed');
  const retry = await accepted(await uploadImages(c, 'retry-after-interruption'));
  assert.equal((await waitUpload(c, retry)).state, 'done');
});

test('识别期间删除上传记录，旧任务结束后才可重新上传', async t => {
  const gate = Promise.withResolvers();
  const fixture = await recognize({ kind: 'repayment_plan' });
  const local = await fake(t, async () => {
    await gate.promise;
    return textResponse(JSON.stringify(fixture));
  });
  const c = await client(t, { env: local.env });
  await c.quick();
  try {
    const job = await accepted(await uploadImages(c, 'delete-during-upload'));
    await waitUpload(c, job, status => status.state === 'running' && local.requests.length === 1);
    await c.ok('/api/data?scope=uploads', 'DELETE');
    assert.equal((await uploadImages(c, 'after-deletion')).status, 409);
    gate.resolve();
    assert.equal((await c.request('/api/upload-status?job_id=' + job.job_id)).status, 404);
    assert.equal(c.app.store.get(c.id).drafts.length, 0);
    let response;
    for (let attempt = 0; attempt < 200; attempt++) {
      response = await uploadImages(c, 'after-deletion');
      if (response.status === 202) break;
      assert.equal(response.status, 409);
      await response.json();
      await delay(25);
    }
    const retry = await accepted(response);
    assert.equal((await waitUpload(c, retry)).state, 'done');
    assert.equal(c.app.store.get(c.id).drafts.length, 2);
    assert.equal(local.requests.length, 3);
  } finally { gate.resolve(); }
});

test('PDF 评测比较已标注字段，未标注样本只输出解析值', async t => {
  const dir = await mkdtemp(fileURLToPath(new URL('./pdf-eval-', import.meta.url)));
  const names = ['annotated.pdf', 'annotated.expected.json', 'unannotated.pdf'];
  t.after(async () => {
    await Promise.all(names.map(name => unlink(join(dir, name)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    })));
    await rmdir(dir);
  });
  const bytes = makePdf();
  await Promise.all(['annotated.pdf', 'unannotated.pdf'].map(name => writeFile(join(dir, name), bytes)));
  await writeFile(join(dir, 'annotated.expected.json'), JSON.stringify({
    source: 'pdf', doc_type: 'credit_report', loans: [], pages: 1,
    credit_summary: {
      queries_3m: null, current_overdue: null, overdue_2y_count: null, overdue_2y_max_days: null,
      open_accounts: [{ kind: 'bank_loan', balance: 38936, limit: null, used: null }],
    },
  }));
  const report = await evaluateRecognition({ provider: { mode: 'mock' }, samples: dir, write: false });
  assert.equal(report.sample_count, 1);
  assert.equal(report.pdf_parsed, 2);
  assert.equal(report.pdf_awaiting_annotation, 1);
  assert.equal(report.amount_error_rate, 1 - 2 / 3);
  assert.equal(report.null_accuracy, 1);
  assert.equal(report.hallucinated_fields, 1);
  assert.deepEqual(report.results[1].actual, await recognize({ kind: 'credit_pdf_text', bytes }));
});


test('采集中上传征信在时间线追加消息和可提交的确认卡', async t => {
  const c = await client(t, { env: {} });
  await c.quick();
  await c.chat({ action: 'manual' });
  const collecting = await c.chat('网贷，剩余本金5000元');
  assert.equal(collecting.stage, 'loan_fields');
  const job = await accepted(await upload(c, makePdf()));
  const done = await waitUpload(c, job);
  assert.equal(done.state, 'done', done.error);
  assert.equal(done.kind, 'credit_report');
  const { view } = done;
  const text = `已识别 ${view.creditDraft.open_accounts.length} 个账户，请核对`;
  assert.equal(view.timeline.at(-2).text, text);
  assert.equal(view.timeline.at(-2).role, 'assistant');
  assert.equal(view.timeline.at(-1).kind, 'credit');
  assert.equal(view.timeline.at(-1).active, true);
  assert.equal(view.drafts[0].loan_id, collecting.drafts[0].loan_id);
  assert.equal(view.credit_summary, null);
  assert.equal((await c.ok('/api/session')).messages.filter(message => message.text === text).length, 1);
  const confirmed = await c.chat({ action: 'confirm_credit', selected: ['open_accounts'] });
  assert.ok(confirmed.credit_summary.open_accounts);
});

test('还款计划在各对话阶段追加识别消息，优先显示新草稿并保留旧草稿', async t => {
  const c = await client(t, { env: {} });
  await c.quick();
  await c.chat({ action: 'manual' });
  const collecting = await c.chat('信用卡剩余本金5000元');
  const original = c.app.store.get(c.id);
  for (const stage of ['quick', 'choice', 'loan_fields', 'loan_confirm', 'free']) {
    c.app.store.save({ ...structuredClone(original), stage });
    const job = await accepted(await uploadImages(c, 'plan-' + stage));
    const done = await waitUpload(c, job);
    assert.equal(done.state, 'done', done.error);
    const { view } = done;
    const announcement = view.timeline.findIndex(entry => entry.text === '已识别 2 笔借款，请逐笔核对');
    assert.ok(announcement >= 0, stage);
    assert.equal(view.timeline[announcement + 1].kind, 'draft', stage);
    assert.equal(view.timeline[announcement + 1].active, true, stage);
    assert.equal(view.timeline[announcement + 1].data.loan_id, view.drafts[0].loan_id, stage);
    assert.notEqual(view.drafts[0].loan_id, collecting.drafts[0].loan_id, stage);
    assert.equal(c.app.store.get(c.id).drafts.at(-1).loan_id, collecting.drafts[0].loan_id);
  }
});

async function uploadPage({ failed = false } = {}) {
  const source = await readFile(new URL('../public/app.mjs', import.meta.url), 'utf8');
  const view = {
    user_id: 'local-test', consent: {}, progress: { percent: 20 }, uploads: [],
    timeline: [], options: [], stage: 'choice',
  };
  const completed = { ...view, stage: 'credit_confirm', timeline: [
    { kind: 'message', role: 'assistant', text: '已识别 0 个账户，请核对' },
    { kind: 'credit', data: { open_accounts: [] }, active: true },
  ] };
  const job = { job_id: 'test-job', kind: 'credit_report', state: 'pending', completed_pages: 0, total_pages: 8, elapsed_seconds: 0 };
  const root = { innerHTML: '', setAttribute() {}, querySelectorAll: () => [] };
  const bar = { hidden: true, innerHTML: '' };
  const modalStatus = {};
  const dialog = {
    open: false, innerHTML: '', addEventListener() {}, showModal() { this.open = true; }, close() { this.open = false; },
    querySelector: selector => selector === '#upload-status' ? modalStatus : { value: 'credit_report' },
  };
  const handlers = {};
  const timers = new Map();
  let nextTimer = 0;
  let polls = 0;
  const error = '图片内容无法识别，请重新上传';
  const responses = {
    '/api/site': () => ({}),
    '/api/session': () => view,
    '/api/upload': () => job,
    '/api/upload-status?job_id=test-job': () => ++polls === 1
      ? { ...job, state: 'running', completed_pages: 3, elapsed_seconds: 45 }
      : failed ? { ...job, state: 'failed', error } : { ...job, state: 'done', view: completed },
  };
  await runInNewContext(source.replace(/import (.+) from '.+';/, 'const $1 = chatRender;'), {
    chatRender, document: {
      querySelector: selector => ({ '#app': root, '#dialog': dialog, '#upload-status-bar': bar })[selector] ?? null,
      addEventListener: (name, handler) => { handlers[name] = handler; },
    },
    localStorage: { getItem: key => key === 'debt-session' ? view.user_id : null, setItem() {} },
    window: { addEventListener() {} },
    history: { state: { debtRoute: { page: 'chat', workspace: 'debt' } } },
    crypto: { randomUUID: () => 'upload-request' },
    fetch: async path => ({ ok: true, json: async () => responses[path]() }),
    requestAnimationFrame() {},
    setTimeout: (callback, ms) => { timers.set(++nextTimer, { callback, ms }); return nextTimer; },
    clearTimeout: id => timers.delete(id),
  });
  const click = action => handlers.click({ target: { closest: () => ({ dataset: { action } }) } });
  async function tick(ms) {
    const timer = [...timers].find(([, task]) => task.ms === ms);
    assert.ok(timer, 'expected timer at ' + ms);
    timers.delete(timer[0]);
    timer[1].callback();
    await new Promise(resolve => setImmediate(resolve));
  }
  await click('upload');
  await click('demo-upload');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(dialog.open, true);
  await click('close-dialog');
  assert.equal(dialog.open, false);
  assert.match(root.innerHTML, /id="upload-status-bar"[^>]*>[\s\S]*?<\/div>\s*<form id="chat-form"/);
  return { bar, root, timers, error, tick, click };
}

test('关闭上传弹层后状态条继续轮询，完成后渲染确认卡并在五秒后消失', async () => {
  const page = await uploadPage();
  assert.equal(page.bar.hidden, false);
  assert.match(page.bar.innerHTML, /正在识别征信报告：0\/8 页/);
  await page.tick(2000);
  assert.match(page.bar.innerHTML, /正在识别征信报告：3\/8 页，已用 45 秒/);
  await page.tick(2000);
  assert.match(page.bar.innerHTML, /识别完成/);
  assert.match(page.root.innerHTML, /已识别 0 个账户，请核对.*id="credit-form"/);
  assert.equal(page.bar.hidden, false);
  await page.tick(5000);
  assert.equal(page.bar.hidden, true);
});

test('关闭上传弹层后状态条保留识别错误，直到用户关闭提示', async () => {
  const page = await uploadPage({ failed: true });
  await page.tick(2000);
  await page.tick(2000);
  assert.equal(page.bar.hidden, false);
  assert.ok(page.bar.innerHTML.includes(page.error));
  assert.equal(page.timers.size, 0);
  assert.doesNotMatch(page.root.innerHTML, /id="credit-form"/);
  await page.click('dismiss-upload');
  assert.equal(page.bar.hidden, true);
});
