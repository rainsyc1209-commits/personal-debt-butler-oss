import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from './index.mjs';
import { createProvider } from './llm/provider.mjs';
import { createRemoteMirror } from './remote-mirror.mjs';

const provider = createProvider();
const dialogue = provider.mode === 'openai-compatible' && process.env.DIALOGUE_MODE !== '0';
const productRelease = process.env.APP_PRODUCT_RELEASE === '1';
const app = createApp({ provider, dialogue, productRelease });
const { server, store } = app;
const mirror = createRemoteMirror(store);

if (mirror) {
  await mirror.restore();
  let stopping = false;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    const deadline = performance.now() + 8000;
    await Promise.race([app.close(), delay(2000, undefined, { ref: false })]);
    await mirror.flush(Math.max(0, deadline - performance.now()));
    process.exit(0);
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

const port = Number(process.env.PORT || 10000);
server.listen(port, '0.0.0.0', () => console.log(`debt-butler container http://0.0.0.0:${port} mode=${provider.mode} dialogue=${dialogue} product=${productRelease}`));
