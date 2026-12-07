import answers from './answers.mjs';
import boundary from './boundary.mjs';
import credit from './credit.mjs';
import refi from './refi.mjs';
import pricing from './pricing.mjs';
import paths from './paths.mjs';
import questions from './questions.mjs';
import intake from './intake.mjs';

export const pendingNotice = '这部分专家还在校准，仅供参考。';
const catalog = [...answers, ...boundary, ...credit, ...refi, ...pricing, ...paths, ...questions, ...intake];
const publicCards = new Map(catalog.filter(entry => !entry.internal).map(entry => [entry.topic, entry]));
export const knowledgeTopics = [...publicCards.keys()];

export function lookupKnowledge(topic) {
  const entry = publicCards.get(topic);
  if (!entry) return { error: 'knowledge_not_found' };
  const { text, disclaimer, pending, numbers, chineseNumbers = [] } = entry;
  return { kind: 'knowledge', entries: [{ topic, text, disclaimer, pending, numbers, chineseNumbers }] };
}

export function renderKnowledge(entries) {
  return entries.map(({ text, disclaimer }) => [text, disclaimer].filter(Boolean).join('\n')).join('\n\n');
}

// Common entry points also drive the offline provider. Other concepts can
// still use the full topic enum through the compatible model.
const routes = [
  ['bank_consolidation', /(?:网贷|借款|贷款|负债).*(?:整合|合并|归并|换成|转成|置换|结清).*(?:银行|一笔)|(?:银行|一笔).*(?:整合|合并|归并|结清).*(?:网贷|借款|贷款|负债)/],
  ['refi', /什么是置换(?:和垫资)?[，,、？?]|^什么是置换$/],
  ['credit_overdue_detail_pending', /逾期.*结清.*(?:多久|何时|什么时候).*(?:置换|评估)/],
  ['credit_structure_detail_pending', /(?:哪几种|哪种|哪些).*负债结构.*(?:最难|不能)置换/],
  ['credit_income_detail_pending', /哪些收入证明.*(?:认可|质疑)/],
  ['refi_criteria_pending', /置换.*除了.*(?:成本|现金流)/],
  ['refi_criteria', /置换.*判断口径|置换.*(?:什么情况|什么条件).*(?:划算|不成立)/],
  ['credit_wait', /查询.*(?:停一停|等多久|等待|等几个月)/],
  ['credit_queries', /(?:征信|查询记录|查询次数|硬查询).*查询|(?:查询|硬查询).*(?:审批|贷|影响|次数)/],
  ['credit_lenders', /银行[、，和与及/ ]+消(?:费金融|金).*(?:网贷|区别)/],
  ['credit_income', /公积金.*(?:一定|被拒|基数高|就能贷)/],
  ['credit_structure_detail', /负债率.*(?:怎么算|多少|口径)|信用卡使用率.*(?:过高|多少|怎么看)/],
  ['credit_structure', /(?:债务|负债)结构.*(?:合理|怎么看)|合理.*(?:债务|负债)结构/],
  ['credit', /重组.*(?:拒贷|贷不下来|被拒|不能获贷)|(?:这种|这种负债|欠网贷).*还能不能申请银行贷款|贷款准入/],
  ['pricing_identity', /(?:手机|人脸|亲友信息|通讯录).*(?:给|提供|给吗)|(?:要|交出).*(?:手机|人脸|通讯录)/],
  ['pricing_upfront', /定金|前置费|预付.*费/],
  ['pricing_changes', /报价.*(?:加价|改方案|改价|多版)|还原.*(?:总费用|真实费用)/],
  ['pricing_limit', /额度.*(?:收回|被取消).*(?:还|到期)/],
  ['pricing_rate', /名义年化.*有效年化|有效年化.*名义年化/],
  ['pricing', /\d+\s*[+＋]\s*\d+|前几后几|前段费.*后段费|(?:垫资费|过桥费).*(?:怎么算|计费)|千分.*(?:周期|怎么|基数)|(?:垫资|过桥).*报价.*(?:怎么计|什么意思)/],
  ['repayment_methods', /还款方式.*区别|什么是等额(?:本息|本金)/],
  ['refi_balloon', /先息后本/],
  ['refi_large_example', /大额置换.*(?:举例|成本|费用|本金)|置换.*多出来的本金.*(?:例子|举例)/],
  ['refi_cost', /置换.*(?:总成本|总利息|更省|月供低|划不划算|值不值得)/],
  ['refi_failure', /(?:垫资|置换).*(?:没批|拒贷|少批|批得少|晚到账|少到账|延迟|失败|风险)|垫资.*(?:要注意|是什么意思)|什么是垫资|垫资.*到期本金/],
  ['intake_family', /瞒着家人.*(?:借款|网贷)|(?:家人|家庭).*(?:准备沟通|怎么沟通)/],
  ['intake_stop', /减少新增|避免再扩大|(?:置换|重组).*又开始借/],
  ['intake_order', /多笔欠款.*(?:预算|次序)|多平台欠款怎么应对/],
  ['intake_term', /按收入和债务.*还多久|工资.*网贷.*多久能还清|还款要持续多久/],
  ['intake_budget', /收入.*(?:覆盖不了|不足以覆盖).*还款|生活预算.*缺口|为什么还款要留生活费|月供压力大时.*信息/],
  ['intake_lower_payment', /(?:正规.*(?:降.*月供|办法)|月供.*(?:高|压力).*正规的办法)/],
  ['intake', /刚逾期.*第一步|快还不上.*整理/],
  ['boundary_channel', /内部通道|找中介.*(?:更容易|好批|能批|靠谱)|中介.*(?:更容易|更好批|内部)|推荐通道|人工放水|通融/],
  ['refi', /(?:置换|垫资|过桥).*(?:是啥|是什么|怎么|如何|什么)|什么是.*(?:置换|垫资|过桥)|^(?:置换|垫资|过桥)[？?]?$/],
];

export function knowledgeTopic(question) {
  if (/算算置换|算一下.*置换/.test(question)) return null;
  return routes.find(([, pattern]) => pattern.test(question))?.[0] || null;
}
