import { readdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { createProvider } from '../../server/llm/provider.mjs';
import { recognizeImage } from '../../server/llm/vision.mjs';
import { recognize, validateRecognition } from '../../server/llm/recognize.mjs';

const root = fileURLToPath(new URL('./', import.meta.url));
const money = /(?:principal|payment|amount|received|balance|limit|used|rate)$/;
export function compare(expected, actual, prefix = '') {
  if (Array.isArray(expected)) {
    const rows = expected.flatMap((value, index) => compare(value, actual?.[index], `${prefix}[${index}]`));
    if (actual?.length > expected.length) rows.push(...actual.slice(expected.length).map((value, index) => ({ path: `${prefix}[${index + expected.length}]`, correct: false, money: false, null_expected: false, hallucinated: true })));
    return rows;
  }
  if (expected && typeof expected === 'object') {
    const fields = Object.entries(expected).flatMap(([key, value]) => compare(value, actual?.[key], prefix ? prefix + '.' + key : key));
    if (prefix.endsWith('.by_reason')) {
      if (actual == null && !fields.length) fields.push({ path: prefix, correct: false, money: false, null_expected: false, hallucinated: false });
      for (const reason of Object.keys(actual ?? {})) {
        if (!Object.hasOwn(expected, reason)) fields.push({ path: `${prefix}.${reason}`, correct: false, money: false, null_expected: false, hallucinated: true });
      }
    }
    return fields;
  }
  return [{ path: prefix, correct: expected === actual, money: money.test(prefix), null_expected: expected === null, hallucinated: expected === null && actual != null }];
}

export async function evaluateRecognition({ provider, samples = resolve(root, 'samples'), write = true }) {
  const results = [];
  const suffix = '.expected.json';
  const files = readdirSync(samples);
  const ids = new Set(files.filter(file => file.endsWith(suffix)).map(file => file.slice(0, -suffix.length)));
  for (const file of files) if (file.endsWith('.pdf')) ids.add(file.slice(0, -4));
  for (const id of ids) {
    const annotation = resolve(samples, id + suffix);
    let bytes;
    let source;
    try {
      const annotated = existsSync(annotation);
      const raw = annotated ? JSON.parse(readFileSync(annotation, 'utf8')) : null;
      if (annotated && (!raw || typeof raw !== 'object' || Array.isArray(raw))) throw new Error('标注格式有误');
      source = !annotated || raw.source === 'pdf' ? 'pdf' : 'image';
      if (source === 'pdf') {
        const pdf = resolve(samples, id + '.pdf');
        if (!existsSync(pdf)) { results.push({ id, source, status: 'missing_pdf' }); continue; }
        bytes = readFileSync(pdf);
        const actual = await recognize({ kind: 'credit_pdf_text', bytes, today: raw?.as_of });
        const notes = actual.credit_summary.queries_3m == null ? ['缺少报告时间或可用的查询记录，近三个月查询次数留空。'] : [];
        if (raw) {
          const expected = validateRecognition(raw, { pdf: Object.hasOwn(raw, 'pages') });
          // Keep the historical null in the annotation. The annotated window
          // supplies the new expected value of the compatibility field.
          if (expected.credit_summary?.queries_3m === null && expected.credit_summary.query_windows?.['3m']) {
            expected.credit_summary.queries_3m = expected.credit_summary.query_windows['3m'].total;
          }
          results.push({ id, source, status: 'evaluated', fields: compare(expected, actual), notes });
        } else {
          results.push({ id, source, status: 'awaiting_annotation', actual, notes });
        }
      } else {
        const image = ['png', 'jpg', 'jpeg', 'webp'].map(ext => resolve(samples, id + '.' + ext)).find(existsSync);
        if (!image) { results.push({ id, source, status: 'missing_image' }); continue; }
        const expected = validateRecognition(raw);
        bytes = readFileSync(image);
        const actual = await recognizeImage(provider, { kind: expected.doc_type, bytes, mime: image.endsWith('.png') ? 'image/png' : image.endsWith('.webp') ? 'image/webp' : 'image/jpeg' });
        results.push({ id, source, status: 'evaluated', fields: compare(expected, actual) });
      }
    } catch { results.push({ id, source, status: 'failed' }); }
    finally { bytes = null; }
  }
  const rows = results.flatMap(result => result.fields || []), amounts = rows.filter(row => row.money), unknown = rows.filter(row => row.null_expected);
  const rate = rows => rows.length ? rows.filter(row => row.correct).length / rows.length : null;
  const byPath = {};
  for (const row of rows) (byPath[row.path] ||= []).push(row);
  const report = { provider: provider.mode, sample_count: results.filter(result => result.status === 'evaluated').length, missing_images: results.filter(result => result.status === 'missing_image').length, failures: results.filter(result => result.status === 'failed').length,
    pdf_parsed: results.filter(result => result.source === 'pdf' && ['evaluated', 'awaiting_annotation'].includes(result.status)).length,
    pdf_awaiting_annotation: results.filter(result => result.status === 'awaiting_annotation').length,
    missing_pdfs: results.filter(result => result.status === 'missing_pdf').length,
    field_accuracy: rate(rows), amount_error_rate: amounts.length ? 1 - rate(amounts) : null, null_accuracy: rate(unknown), hallucinated_fields: rows.length ? rows.filter(row => row.hallucinated).length : null, per_field: Object.fromEntries(Object.entries(byPath).map(([path, values]) => [path, { total: values.length, accuracy: rate(values) }])), results,
    limitation: '清洗后逐字段比较；schema外字段会被丢弃，无法用此结果评价模型原始schema外内容。合成mock不代表真实图片准确率。' };
  const name = 'results-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
  if (write) writeFileSync(resolve(root, name), JSON.stringify(report, null, 2) + '\n');
  if (!report.sample_count) console.log('没有已配对的人工标注样本，当前不计算识别准确率。');
  console.log(JSON.stringify({ ...report, results: undefined, file: write ? name : undefined }, null, 2));
  return report;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), requested = args.includes('--provider') ? args[args.indexOf('--provider') + 1] : 'mock';
  const provider = createProvider({ ...process.env, LLM_PROVIDER: requested });
  if (!['mock', 'openai-compatible'].includes(requested) || requested === 'openai-compatible' && provider.mode !== requested) { console.error('识别评测配置不完整，已停止。'); process.exitCode = 1; }
  else evaluateRecognition({ provider, write: !args.includes('--no-write') }).catch(() => { console.error('识别评测未完成，请检查样本格式；未输出原图或远端错误正文。'); process.exitCode = 1; });
}
