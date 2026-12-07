import { appendFile, readFile } from 'node:fs/promises';
import { createApp } from '../app/server/index.mjs';
import { publicView } from '../app/server/flow.mjs';
import { MockProvider } from '../app/server/llm/provider.mjs';
import { createDemoScenario } from './demo-scenario.mjs';

const publicPilot = process.env.PHONE_DEMO_PUBLIC === '1';
const host = process.env.PHONE_DEMO_HOST || '127.0.0.1';
if (host !== '127.0.0.1' && !publicPilot) throw new Error('公网内测启动需要设置 PHONE_DEMO_PUBLIC=1');
const metricsPath = process.env.PHONE_DEMO_METRICS;
const measuredRoutes = new Map([
  ['POST /api/session', 'session_created'],
  ['POST /api/demo-session', 'example_opened'],
  ['GET /api/overview', 'overview'],
  ['POST /api/chat', 'chat'],
  ['POST /api/upload', 'mock_upload'],
  ['POST /api/calc/quote', 'quote'],
]);
const app = createApp({ dbPath: ':memory:', adminToken: null, provider: new MockProvider(), env: {}, demoOnlyUploads: publicPilot });
const index = await readFile(new URL('../app/public/index.html', import.meta.url), 'utf8');
const entry = mode => index.replace('<html lang="zh-CN">', `<html lang="zh-CN" data-pilot-session="${mode}">`);
const pilot = entry('practice');
const example = entry('example');
const phone = `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>个人债务管家 · 完整示例</title><link rel="stylesheet" href="/phone.css">
<main>
  <header><strong>个人债务管家 · 完整示例</strong><span>虚构资料 · 本地模拟</span></header>
  <iframe title="个人债务管家手机演示" src="/demo"></iframe>
</main>
</html>`;
const css = `*{box-sizing:border-box}body{margin:0;background:#e9eff8;color:#20324b;font:14px system-ui,sans-serif}
main{width:min(100%,414px);margin:auto;padding:12px;min-height:100dvh;display:flex;flex-direction:column;justify-content:center}
header{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin:0 0 10px}
header span{font-size:12px;color:#526881}
iframe{display:block;width:100%;height:min(844px,calc(100dvh - 76px));border:0;border-radius:22px;background:#f6f9ff;box-shadow:0 12px 36px #274f7826}
@media(max-width:414px){main{padding:0;justify-content:flex-start}header{padding:10px 12px;margin:0}iframe{flex:1;min-height:calc(100dvh - 65px);border-radius:0}}`;
function send(response, type, body, { status = 200, embedded = false } = {}) {
  response.writeHead(status, {
    'Content-Type': `${type}; charset=utf-8`,
    'Content-Security-Policy': `default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors ${embedded ? "'self'" : "'none'"}`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
  });
  response.end(body);
}

function record(request, response, path) {
  const event = measuredRoutes.get(`${request.method} ${path}`);
  if (!metricsPath || !event) return;
  const start = performance.now();
  response.once('finish', () => {
    const line = JSON.stringify({
      at: new Date().toISOString(), event, status: response.statusCode, ms: Math.round(performance.now() - start),
    });
    void appendFile(metricsPath, line + '\n').catch(() => console.warn('内测事件写入失败'));
  });
}

const original = app.server.listeners('request')[0];
app.server.removeListener('request', original);
app.server.on('request', async (request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  if (request.method === 'GET' && path === '/healthz') return send(response, 'text/plain', 'ok');
  if (request.method === 'GET' && path === '/phone.css') return send(response, 'text/css', css);
  record(request, response, path);
  if (request.method === 'GET') {
    if (path === '/' || path === '/phone') return send(response, 'text/html', publicPilot ? pilot : phone);
    if (path === '/example') return send(response, 'text/html', example);
    if (path === '/demo') return send(response, 'text/html', example, { embedded: true });
  }
  if (path === '/api/demo-session' && request.method === 'POST' && !request.headers['x-session-id']) {
    request.resume();
    try {
      const state = await createDemoScenario();
      const view = await publicView(state);
      app.store.save(state);
      return send(response, 'application/json', JSON.stringify(view), { status: 201 });
    } catch (error) {
      console.error(error);
      return send(response, 'application/json', JSON.stringify({ error: '演示数据初始化失败' }), { status: 500 });
    }
  }
  original(request, response);
});

const port = Number(process.env.PORT || process.env.PHONE_DEMO_PORT || 5192);
app.server.listen(port, host, () => console.log(`手机演示已监听 ${host}:${app.server.address().port}`));
