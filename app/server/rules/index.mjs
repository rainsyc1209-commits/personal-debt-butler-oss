import { forbidden, triggers, questionBank } from './config.mjs';

export function forbiddenHits(text) {
  const compact = String(text).normalize('NFKC').replace(/[\s\u200b-\u200f\u202a-\u202e\u2060-\u206f]/g, '');
  return forbidden.filter(word => compact.includes(word));
}

export function guard(text) {
  const compact = String(text).replace(/\s/g, '');
  if (triggers.crisis.some(word => compact.includes(word)) || /^解脱[。！？!?]*$/.test(compact)) return 'crisis';
  if (triggers.judicial.some(word => compact.includes(word))) return 'legal';
  if (compact.includes('停息挂账') || triggers.negotiation.some(word => compact.includes(word))) return 'negotiation';
  if (/(?:案例|博主|作者|别人|他人).*(?:欠款|哪个平台|单位|体制内|征信)/.test(compact)) return 'thirdParty';
  for (const intent of ['fraud', 'legal', 'thirdParty', 'paidAgent', 'collection', 'product', 'agent']) {
    if (triggers[intent].some(word => compact.includes(word))) return intent;
  }
  if (/^(?:征信)?查询(?:记录|次数).*能不能贷.*(?:停一停|等多久)/.test(compact)) return null;
  if (triggers.promise.some(word => compact.includes(word))) return 'promise';
  if (triggers.admission.some(word => compact.includes(word))) return 'admission';
  if (/(?:推荐|介绍).*(?:借款|平台|银行|产品)|(?:平台|产品).*(?:好不好|靠谱吗)|(?:能不能|能否).*(?:获批|通过|借到)/.test(compact)) return 'product';
  return null;
}

export function guides(state, dataQuestions = [], followup = false) {
  const tier = state.detailTier || state.quickTier || 'middle';
  const bank = questionBank[tier];
  const explanation = bank.find(question => question.includes('什么是置换'));
  const clicked = new Set(state.guideClicked || []);
  const explanationNeeded = !state.explanationSeen;
  const pool = [...dataQuestions, ...bank].filter(question => question !== explanation && !clicked.has(question));
  const count = followup ? 3 : 5;
  const selected = [...new Set(pool)].slice(0, count - (explanationNeeded ? 1 : 0));
  if (explanationNeeded) selected.push(explanation);
  if (!followup && selected.length < 4) {
    for (const question of bank) {
      if (!selected.includes(question) && (explanationNeeded || question !== explanation) && selected.length < 4) selected.unshift(question);
    }
  }
  const options = selected.map(label => ({ action: 'guide', label, text: label }));
  if (!state.detailed) options.push({ action: 'detail', label: '补充详细资料' });
  return options;
}

export function isQuestion(text) {
  return /吗|呢|怎么|为什么|？|\?|先还哪|什么是|帮我规划|真实年化|多久|还款计划|还款顺序|利率|报价|催收/.test(text);
}
