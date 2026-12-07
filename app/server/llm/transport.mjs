export class ProviderError extends Error {
  constructor(reason, callLogs = []) { super('模型暂时无法回复，请转人工'); this.reason = reason; this.callLogs = callLogs; }
}

export function configuration(env) {
  const missing = ['LLM_BASE_URL', 'LLM_API_KEY', 'LLM_MODEL', 'LLM_VISION_MODEL'].filter(key => !env[key]?.trim());
  let validURL = false;
  try { const url = new URL(env.LLM_BASE_URL); validURL = ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash; } catch {}
  return { enabled: env.LLM_PROVIDER === 'openai-compatible' && !missing.length && validURL, missing,
    timeout: bounded(env.LLM_TIMEOUT_MS, 20000, 10, 120000),
    chatBudget: bounded(env.LLM_CHAT_BUDGET_MS, 20000, 10, 120000),
    visionTimeout: bounded(env.LLM_VISION_TIMEOUT_MS, 120000, 1000, 180000),
    rounds: bounded(env.LLM_MAX_TOOL_ROUNDS, 4, 1, 10) };
}
function bounded(value, fallback, min, max) { const n = Number(value); return Number.isInteger(n) && n >= min && n <= max ? n : fallback; }

const DEFAULT_TEMPERATURE = 0.2;

export function configuredTemperature(value, logger) {
  if (value === undefined) return DEFAULT_TEMPERATURE;
  const input = String(value).trim();
  const temperature = Number(input);
  if (input && temperature >= 0 && temperature <= 2) return temperature;
  logger('LLM_TEMPERATURE 无效，使用默认值 0.2（有效范围 0–2）');
  return DEFAULT_TEMPERATURE;
}

export async function completion(provider, body, kind, operationSignal) {
  if (!provider.config.enabled) throw new ProviderError('not_configured');
  const started = performance.now();
  const log = { kind, model: provider.redact(body.model), duration_ms: 0, input_tokens: null, output_tokens: null, tool_calls: [], success: false };
  const controller = new AbortController();
  const timeout = kind === 'vision' ? provider.config.visionTimeout : provider.config.timeout;
  const timer = setTimeout(() => controller.abort(), timeout);
  const signal = operationSignal ? AbortSignal.any([operationSignal, controller.signal]) : controller.signal;
  try {
    const response = await fetch(provider.baseURL.replace(/\/$/, '') + '/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${provider.apiKey}` }, body: JSON.stringify({ ...body, temperature: provider.temperature }), signal, redirect: 'error' });
    if (!response.ok) throw new ProviderError('http_error');
    const chunks = []; let size = 0;
    for await (const chunk of response.body) { size += chunk.length; if (size > 2 * 1024 * 1024) { controller.abort(); throw new ProviderError('invalid_response'); } chunks.push(chunk); }
    let data;
    try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ProviderError('invalid_json'); }
    const message = data.choices?.[0]?.message;
    if (!message || message.role !== 'assistant' || !Array.isArray(message.tool_calls || []) || message.content != null && typeof message.content !== 'string') throw new ProviderError('invalid_response');
    if (typeof message.content === 'string' && message.content.includes(provider.apiKey)) throw new ProviderError('secret_output');
    for (const key of ['prompt_tokens', 'completion_tokens']) if (Number.isInteger(data.usage?.[key]) && data.usage[key] >= 0) log[key === 'prompt_tokens' ? 'input_tokens' : 'output_tokens'] = data.usage[key];
    log.success = true;
    return { message, log };
  } catch (error) {
    log.error = signal.aborted && !(error instanceof ProviderError) ? 'timeout' : error instanceof ProviderError ? error.reason : 'network_error';
    throw new ProviderError(log.error, [log]);
  } finally { clearTimeout(timer); log.duration_ms = Math.round(performance.now() - started); }
}
