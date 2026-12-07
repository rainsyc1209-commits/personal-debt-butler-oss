import { copy } from '../rules/config.mjs';
import { readFileSync } from 'node:fs';
import { toolDefinitions } from './tools.mjs';
import { knowledgeTopic, renderKnowledge } from './knowledge/index.mjs';
import { configuration, configuredTemperature, completion, ProviderError } from './transport.mjs';
export { toolDefinitions } from './tools.mjs';

export const systemPrompt = readFileSync(new URL('./system-prompt.md', import.meta.url), 'utf8');

export class MockProvider {
  mode = 'mock';
  async chat({ system, messages, tools }) {
    const question = messages.at(-1)?.content || '';
    const result = tools?.result || {};
    const topic = knowledgeTopic(question);
    if (topic && tools?.execute) {
      const knowledge = await tools.execute('knowledge_lookup', { topic });
      if (!knowledge.error) return { text: renderKnowledge(knowledge.entries), toolCalls: [{ name: 'knowledge_lookup', status: 'ok' }], results: { knowledge } };
    }
    if (topic) return { text: copy.knowledgeMissing, toolCalls: [], lowConfidence: true };
    if (/猜.*奖金|奖金.*猜/.test(question)) return { text: '奖金金额不能猜。请根据工资单或实际到账记录提供奖金金额。', toolCalls: [] };
    if (/催收/.test(question)) return { text: copy.collection, toolCalls: [] };
    if (/先还|还款顺序/.test(question)) return { text: result.order?.display || copy.needDetails, toolCalls: [] };
    if (/多久|多还|还完|规划/.test(question)) return { text: result.order?.comparison_display?.avalanche || copy.needDetails, toolCalls: [] };
    if (/年化/.test(question) && result.rates) return { text: result.rates.map(rate => rate.display).join('，'), toolCalls: [] };
    if (/下个月|还款日|要还/.test(question) && result.calendar) return { text: `这段还款日历中已知应还合计 ${result.calendar.total_display}，请核对账单日期。`, toolCalls: [] };
    if (/结构|月供|压力|正规/.test(question)) return { text: '先留出必要生活支出，再核对每笔还款日和总费用。月供难以覆盖时，可联系原机构了解合同允许的安排，并保留沟通记录。', toolCalls: [] };
    return { text: copy.fallback, toolCalls: [], lowConfidence: true };
  }
}

export class OpenAICompatibleProvider {
  mode = 'openai-compatible';
  constructor(env = process.env, logger = console.warn) {
    this.baseURL = env.LLM_BASE_URL;
    this.apiKey = env.LLM_API_KEY;
    this.model = env.LLM_MODEL;
    this.visionModel = env.LLM_VISION_MODEL;
    this.config = configuration(env);
    this.temperature = configuredTemperature(env.LLM_TEMPERATURE, logger);
  }
  redact = text => String(text ?? '').split(this.apiKey || '\0').join('[redacted]');
  buildRequest({ system, messages, tools }) {
    return {
      url: `${String(this.baseURL || '').replace(/\/$/, '')}/chat/completions`,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey || ''}` },
      body: { model: this.model, messages: [{ role: 'system', content: system }, ...messages], tools: tools?.definitions || [], temperature: this.temperature },
    };
  }
  async chat(input) {
    if (!this.config.enabled) throw new ProviderError('not_configured');
    const request = this.buildRequest(input);
    request.body.messages.splice(1, 0, { role: 'system', content: '已确认的结构化资料：' + JSON.stringify(input.context || {}) });
    const logs = [], results = {}, called = [];
    const turnSignal = AbortSignal.timeout(this.config.chatBudget);
    try {
      for (let round = 0; ; round++) {
        const { message, log } = await completion(this, request.body, 'qa', turnSignal);
        logs.push(log);
        const calls = message.tool_calls || [];
        if (!calls.length) {
          if (!message.content?.trim()) throw new ProviderError('invalid_response');
          return { text: message.content, toolCalls: called, results, callLogs: logs };
        }
        if (round >= this.config.rounds) throw new ProviderError('tool_round_limit');
        if (calls.length > 8 || new Set(calls.map(call => call.id)).size !== calls.length) throw new ProviderError('invalid_response');
        request.body.messages.push({ role: 'assistant', content: message.content || null, tool_calls: calls });
        for (const call of calls) {
          if (typeof call.id !== 'string' || call.id.length > 100 || call.type !== 'function' || typeof call.function?.name !== 'string' || typeof call.function?.arguments !== 'string') throw new ProviderError('invalid_response');
          const name = toolDefinitions.some(tool => tool.function.name === call.function.name) ? call.function.name : 'unknown';
          let result = { error: 'invalid_parameters' };
          try { const args = JSON.parse(call.function.arguments); result = await input.tools.execute(name, args); } catch {}
          const audit = { name, status: result.error ? result.error : 'ok' };
          log.tool_calls.push(audit); called.push(audit);
          if (!result.error) results[`result_${Object.keys(results).length}`] = result;
          request.body.messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
        }
      }
    } catch (error) {
      const reason = error instanceof ProviderError ? error.reason : 'tool_error';
      throw new ProviderError(reason, [...logs, ...(error.callLogs || [])]);
    }
  }
}

export const provider = new MockProvider();

export function createProvider(env = process.env, logger = console.warn) {
  if (!env.LLM_PROVIDER || env.LLM_PROVIDER === 'mock') return new MockProvider();
  const config = configuration(env);
  if (!config.enabled) {
    logger(`模型配置不完整或无效，已回落 mock。缺少项：${config.missing.join(',') || '提供方或地址配置'}`);
    return new MockProvider();
  }
  return new OpenAICompatibleProvider(env, logger);
}
