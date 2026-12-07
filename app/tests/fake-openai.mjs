import http from 'node:http';

export const textResponse = (text, extra = {}) => ({ choices: [{ message: { role: 'assistant', content: text } }], usage: { prompt_tokens: 24, completion_tokens: 12 }, ...extra });
export const toolResponse = (name, args, id = 'call-local') => ({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } }] } }] });
export async function startFake(handler = () => textResponse('请先核对已确认的资料。')) {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push(body);
      const result = await handler(body, requests.length, response);
      if (result !== undefined && !response.writableEnded) { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(result)); }
    } catch { if (!response.writableEnded) { response.writeHead(500); response.end('{}'); } }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  return { base, requests, env: { LLM_PROVIDER: 'openai-compatible', LLM_BASE_URL: base, LLM_API_KEY: 'local-fixture-key-do-not-log', LLM_MODEL: 'fixture-chat', LLM_VISION_MODEL: 'fixture-vision', LLM_TIMEOUT_MS: '1000', LLM_MAX_TOOL_ROUNDS: '4' }, close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}
