/**
 * A minimal client for the documented LIP host routes (protocol/LIP.md §4), after
 * the one in lets-unique-tweak. The agent reads on its own named cursor and never
 * touches `claude` or `hook`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOME = process.env.LETS_HOME || path.join(os.homedir(), '.lets');
export const TEST_HOME = path.join(HOME, 'test');

export function runFiles() {
  const dir = path.join(HOME, 'run');
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => /^host-\d+\.json$/.test(f)); } catch { return []; }
  return names.flatMap((f) => {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      return j?.port && j?.token ? [{ port: j.port, token: j.token }] : [];
    } catch { return []; }
  });
}

export class Lip {
  constructor({ port, token }) { this.port = port; this.token = token; this.base = `http://127.0.0.1:${port}`; }

  async req(method, url, body, timeoutMs = 10_000) {
    const res = await fetch(this.base + url, {
      method, headers: { 'x-lets-token': this.token, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`${method} ${url.split('?')[0]} -> ${res.status}`);
    return res.json();
  }

  windows() { return this.req('GET', '/lip/windows'); }
  listen(cursor, waitMs = 0) { return this.req('GET', `/lip/listen?cursor=${encodeURIComponent(cursor)}&wait_ms=${waitMs}&max=200`, null, waitMs + 8000); }
  command(type, data, to) { return this.req('POST', '/lip/command', { type, data, to, ttl: 60_000 }); }
}

export async function findHost(windowId) {
  for (const run of runFiles()) {
    const lip = new Lip(run);
    try { if ((await lip.windows()).some((w) => w.id === windowId)) return lip; } catch { /* stale run file */ }
  }
  throw new Error(`no running lets host has a window "${windowId}" (open it first with /lets test)`);
}
