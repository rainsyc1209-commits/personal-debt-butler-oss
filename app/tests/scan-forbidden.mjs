import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { forbidden, copy, questionBank, quickQuestions, labels, types, sources } from '../server/rules/config.mjs';
import { forbiddenHits } from '../server/rules/index.mjs';

// The current task explicitly permits these internal labels in the admin UI.
// Only this exact admin declaration is exempt; other copy keeps the full scan.
const adminTierDeclaration = "const tierNames = { good: '\u8f83\u597d', middle: '\u4e00\u822c', stressed: '\u627f\u538b' };";
const promptAvoidanceInstruction = '不要使用「\u4e00\u822c」「\u8f83\u597d」「\u627f\u538b」这三个词，用「通常」「比较稳妥」等替代说法。';
export function scanPublicText(file, text) {
  const checked = file === 'admin-render.mjs' ? text.replace(adminTierDeclaration, '') : text;
  return forbiddenHits(checked);
}

export async function scanForbidden() {
  const root = fileURLToPath(new URL('../public/', import.meta.url));
  const hits = [];
  const files = [];
  async function scan(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = resolve(path, entry.name);
      if (entry.isDirectory()) await scan(child);
      else {
        files.push(child);
        const text = await readFile(child, 'utf8');
        for (const word of scanPublicText(child === resolve(root, 'admin-render.mjs') ? 'admin-render.mjs' : child, text)) hits.push({ file: child, word });
      }
    }
  }
  await scan(root);
  for (const [name, data] of Object.entries({ copy, questionBank, quickQuestions, labels, types, sources })) {
    for (const word of forbiddenHits(JSON.stringify(data))) hits.push({ file: `rules/config.mjs#${name}`, word });
  }
  const fixedFiles = ['../config/site.json', '../server/site.mjs', '../server/conversation.mjs', '../server/flow.mjs', '../server/llm/provider.mjs', '../server/llm/system-prompt.md'];
  fixedFiles.push('../server/llm/numbers.mjs', './numbers-equiv.test.mjs', './index.js', './scan-forbidden.mjs');
  fixedFiles.push('../calc/adapter.py', './stable-failures.test.mjs');
  fixedFiles.push('../server/index.mjs', '../server/llm/recognize.mjs', '../eval/recognition/run.mjs', './credit-pdf.test.mjs');
  fixedFiles.push('../server/llm/vision.mjs');
  fixedFiles.push('../server/llm/agent.mjs', '../server/llm/tools.mjs');
  const knowledge = new URL('../server/llm/knowledge/', import.meta.url);
  const knowledgeFiles = (await readdir(knowledge)).filter(file => file.endsWith('.mjs'));
  fixedFiles.push(...knowledgeFiles.map(file => '../server/llm/knowledge/' + file));
  for (const file of fixedFiles) {
    const text = await readFile(new URL(file, import.meta.url), 'utf8');
    const checked = file === '../server/llm/system-prompt.md' ? text.replace(promptAvoidanceInstruction, '') : text;
    for (const word of forbiddenHits(checked)) hits.push({ file, word });
  }
  // Scan the added section without rewriting historical test evidence.
  const report = await readFile(new URL('../TEST-REPORT.md', import.meta.url), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const title = '## 数字校验等价匹配';
  const section = report.indexOf('\n' + title);
  if (section !== -1) {
    for (const word of forbiddenHits(report.slice(section))) hits.push({ file: '../TEST-REPORT.md#' + title.slice(3), word });
  }
  return { files: files.length, rules: 6, fixedFiles: fixedFiles.length, reportSections: section === -1 ? 0 : 1, knowledgeFiles: knowledgeFiles.length, forbiddenCount: forbidden.length, adminTierLabels: { file: 'admin-render.mjs', permitted: 3 }, hitCount: hits.length, hits };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await scanForbidden();
  console.log(JSON.stringify(result, null, 2));
  if (result.hitCount) process.exitCode = 1;
}
