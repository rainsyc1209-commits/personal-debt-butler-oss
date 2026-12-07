import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

export function createRemoteMirror(store, {
  env = process.env, endpoint, pageSize = 100, debounceMs = 1000,
  retryBaseMs = 250, requestTimeoutMs = 2000, warn = console.warn,
} = {}) {
  const envId = env.CLOUDBASE_ENV_ID?.trim();
  const apiKey = env.CLOUDBASE_APIKEY?.trim();
  if (!envId || !apiKey) return null;

  const table = endpoint || 'https://' + envId + '.api.tcloudbasegateway.com/v1/rdb/rest/debt_sessions';
  const pending = new Map();
  const progress = new EventEmitter();
  let flushing = false;

  async function request(method, params, body) {
    const headers = { Authorization: 'Bearer ' + apiKey };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers.Prefer = 'resolution=merge-duplicates';
    }
    const started = performance.now();
    let status = 0;
    try {
      const url = new URL(table);
      url.search = new URLSearchParams(params);
      const response = await fetch(url, {
        method, headers, body, redirect: 'error', signal: AbortSignal.timeout(requestTimeoutMs),
      });
      status = response.status;
      if (response.ok && method === 'GET') return await response.json();
      await response.body?.cancel();
      if (response.ok) return;
    } catch {
      // Response bodies and errors may contain session data or credentials.
    }
    warn('[remote-mirror] ' + method + ' failed status=' + status + ' elapsed_ms=' + Math.round(performance.now() - started));
    throw new Error('remote mirror request failed');
  }

  async function readPage(offset) {
    for (let attempt = 0; ; attempt++) {
      try {
        const rows = await request('GET', { select: 'id,data,updated_at', order: 'id.asc', limit: pageSize, offset });
        if (!Array.isArray(rows)) throw new Error('invalid mirror response');
        return rows;
      } catch (error) {
        if (attempt === 2) throw error;
        await delay(retryBaseMs * 2 ** attempt);
      }
    }
  }

  async function restore() {
    const started = performance.now();
    let imported = 0, skipped = 0, invalid = 0;
    try {
      let offset = 0;
      while (true) {
        const rows = await readPage(offset);
        if (!rows.length) break;
        for (const row of rows) {
          const timestamp = Date.parse(row?.updated_at);
          const state = row?.data;
          if (typeof row?.id !== 'string' || !row.id || state?.user_id !== row.id || !Number.isFinite(timestamp)
              || !Array.isArray(state.contacts) || !Array.isArray(state.events)
              || state.events.some(event => typeof event?.name !== 'string')) {
            invalid++;
            continue;
          }
          if (Date.parse(store.updatedAt(row.id)) >= timestamp) {
            skipped++;
            continue;
          }
          store.save(state, { updatedAt: row.updated_at, notify: false });
          imported++;
        }
        offset += rows.length;
      }
      if (invalid) warn('[remote-mirror] restore skipped invalid_rows=' + invalid);
    } catch {
      warn('[remote-mirror] restore incomplete; continuing startup imported=' + imported
        + ' skipped=' + skipped + ' invalid=' + invalid + ' elapsed_ms=' + Math.round(performance.now() - started));
    }
  }

  function schedule(id, entry, wait) {
    clearTimeout(entry.timer);
    if (entry.running) return;
    entry.timer = setTimeout(() => run(id, entry), wait);
    if (!flushing) entry.timer.unref();
  }

  async function run(id, entry) {
    clearTimeout(entry.timer);
    entry.running = true;
    const operation = entry.operation;
    let failed = false;
    try {
      if (operation.body !== undefined) await request('POST', { on_conflict: 'id' }, operation.body);
      else await request('DELETE', { id: 'eq."' + id.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"' });
    } catch {
      failed = true;
    } finally {
      entry.running = false;
      if (entry.operation !== operation) {
        schedule(id, entry, flushing ? 0 : Math.max(0, entry.due - performance.now()));
      } else if (failed) {
        const wait = Math.min(30000, retryBaseMs * 2 ** entry.failures++);
        schedule(id, entry, flushing ? Math.min(wait, 500) : wait);
      } else {
        pending.delete(id);
      }
      progress.emit('settled');
    }
  }

  function enqueue(id, operation, wait) {
    const entry = pending.get(id) || {};
    Object.assign(entry, { operation, due: performance.now() + wait, failures: 0 });
    pending.set(id, entry);
    schedule(id, entry, flushing ? 0 : wait);
  }

  store.onSave = (data, updated_at) => {
    const id = data.user_id;
    enqueue(id, { body: JSON.stringify({ id, data, updated_at }) }, debounceMs);
  };
  store.onDelete = id => enqueue(id, {}, 0);

  async function flush(timeoutMs = 8000) {
    const started = performance.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    flushing = true;
    try {
      for (const [id, entry] of pending) schedule(id, entry, 0);
      while (pending.size) await once(progress, 'settled', { signal: controller.signal });
      return true;
    } catch {
      warn('[remote-mirror] flush incomplete pending=' + pending.size + ' elapsed_ms=' + Math.round(performance.now() - started));
      return false;
    } finally {
      clearTimeout(timer);
      flushing = false;
      for (const entry of pending.values()) entry.timer?.unref();
    }
  }

  return { restore, flush };
}
