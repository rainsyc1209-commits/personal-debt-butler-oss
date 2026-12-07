import { completion, ProviderError } from './transport.mjs';
import { validateRecognition, recognize } from './recognize.mjs';

export const recognitionInstruction = `识别用户上传的借款页面。仅输出一个JSON对象，不要Markdown。
结构为 {"doc_type":"repayment_plan|statement|credit_report|quote|unknown","loans":[{"type":"credit_card|online_loan|installment|bank_loan|other","original_principal":null,"total_terms":null,"remaining_principal":null,"monthly_payment":null,"remaining_terms":null,"due_day":null,"overdue":null,"uncertain_fields":[]}],"credit_summary":null,"quote":null}。
credit_summary字段为queries_1m（以报告日期为准的近1个月查询总次数，须有明确统计或完整的该期明细，否则填null）、queries_3m、open_accounts数组（kind:bank_loan|online_loan|credit_card，balance、limit、used）、overdue_2y_count、overdue_2y_max_days、current_overdue。不要把单页记录数或仅贷款审批次数当成近1个月查询总次数。
quote字段为amount、received、terms、payment、rate_text、fees数组（name、amount、rate、mode:once|per_term）。
金额和期数必须是数字或null，布尔值必须是boolean或null；看不清留null，不猜测。不输出姓名、机构名、证件号、账号或其他字段。无相关内容用unknown和空loans。
借款已结清或已还完的，remaining_terms 填 0，balance 填 0；不确定是否结清时留 null。
报告明确列出“借款金额”“借款本金”或“发放…元”时，才将实际借出的本金填入 original_principal。
“授信额度”“账户授信额度”“授信总额”是可借上限，只填入 credit_summary.open_accounts[].limit。若账户未借款（余额为 0），original_principal 填 0 或 null。
已结清或已销户账户的 remaining_principal 和 remaining_terms 均填 0。`;

export async function recognizeImage(provider, input, record = () => {}) {
  if (provider.mode !== 'openai-compatible') return recognize(input);
  if (input.signal?.aborted) throw new ProviderError('timeout');
  if (!input.bytes?.length) throw new ProviderError('missing_image');
  let dataURL = `data:${input.mime};base64,${input.bytes.toString('base64')}`;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      let log;
      try {
        const response = await completion(provider, { model: provider.visionModel, response_format: { type: 'json_object' }, messages: [
          { role: 'system', content: recognitionInstruction },
          { role: 'user', content: [{ type: 'text', text: input.kind === 'auto' ? '请判断属于哪一类资料，按实际内容提取。' : '请识别这张截图。用户选择的资料类型提示是' + input.kind + '，与画面不一致时以画面内容为准。' }, { type: 'image_url', image_url: { url: dataURL } }] },
        ] }, 'vision', input.signal);
        log = response.log;
        let parsed;
        try { parsed = JSON.parse(response.message.content); } catch { throw new ProviderError('recognition_json'); }
        let result;
        try { result = validateRecognition(parsed); } catch { throw new ProviderError('recognition_schema'); }
        if (result.doc_type === 'unknown' || !result.loans.length && !result.credit_summary && !result.quote) throw new ProviderError('unreadable_image');
        record({ ...log, validation: 'passed' });
        return result;
      } catch (error) {
        const reason = error instanceof ProviderError ? error.reason : 'recognition_failed';
        for (const entry of log ? [log] : error.callLogs || []) record({ ...entry, success: false, error: reason, validation: 'failed' });
        if (['recognition_json', 'invalid_json'].includes(reason) && attempt === 0) continue;
        throw new ProviderError(reason);
      }
    }
  } finally { dataURL = null; input.bytes = null; }
}
