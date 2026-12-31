#!/usr/bin/env node
/**
 * lets-test: how Claude hands its reading of a project to the window.
 *
 *   lets-test open <map.json>        --window <id> [--project <dir>]
 *   lets-test experiment <spec.json> --window <id>
 *   lets-test finding <finding.json> --window <id>
 *   lets-test answer <answer.json>   --window <id>
 *   lets-test context                --window <id> [--target t:<id>]
 *   lets-test fix-brief              --window <id>
 *   lets-test fix-done               --window <id> [--summary "..."]
 *   lets-test change-request         --window <id> --file <path> --reason "..."
 *   lets-test status                 --window <id>
 *   lets-test serve --port <host port>
 *
 * There is deliberately no command to run, save or authorize anything: those are
 * the human's presses in the window. Output is one line of JSON; exit 0 ok,
 * 2 the input was rejected, 1 anything else.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agent, safeId } from '../lib/daemon.mjs';
import { readJson, writeJson } from '../lib/files.mjs';
import { findHost, Lip, runFiles, TEST_HOME } from '../lib/lip.mjs';

const SELF = fileURLToPath(import.meta.url);
const MAX_INPUT = 2 * 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    else pos.push(argv[i]);
  }
  return { pos, opt };
}

// no process.exit(): on Windows it can race open sockets
const out = (o, code = 0) => { process.exitCode = code; process.stdout.write(`${JSON.stringify(o)}\n`); };

function input(file) {
  if (!file) throw new Error('a JSON file is required');
  if (fs.statSync(file).size > MAX_INPUT) throw new Error('the input file is larger than 2 MB');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const agentFile = (port) => path.join(TEST_HOME, `agent-${port}.json`);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function ensureAgent(port) {
  const running = () => { const j = readJson(agentFile(port)); return j && alive(j.pid) ? j : null; };
  if (running()) return;
  fs.mkdirSync(TEST_HOME, { recursive: true });
  const log = fs.openSync(path.join(TEST_HOME, 'agent.log'), 'a');
  spawn(process.execPath, [SELF, 'serve', '--port', String(port)], { detached: true, stdio: ['ignore', log, log], windowsHide: true }).unref();
  for (let i = 0; i < 50; i++) { await sleep(100); if (running()) return; }
  throw new Error(`the agent did not start; see ${path.join(TEST_HOME, 'agent.log')}`);
}

async function ask(cmd, window, data, root) {
  const lip = await findHost(window);
  await ensureAgent(lip.port);
  const base = path.join(TEST_HOME, 'inbox', `${process.pid}-${Date.now()}`);
  writeJson(`${base}.req`, { cmd, window, data, root });
  for (;;) {
    const res = readJson(`${base}.res`);
    if (res) { fs.rmSync(`${base}.res`, { force: true }); return res; }
    const agent = readJson(agentFile(lip.port));
    if (!agent || !alive(agent.pid)) throw new Error(`the agent stopped; see ${path.join(TEST_HOME, 'agent.log')}`);
    await sleep(100);
  }
}

async function serve(port) {
  const current = readJson(agentFile(port));
  if (current && current.pid !== process.pid && alive(current.pid)) return;          // one agent per host
  const run = runFiles().find((r) => r.port === port);
  if (!run) throw new Error(`no lets host on port ${port}`);
  const agent = new Agent({ lip: new Lip(run), log: (m) => console.error(`[test ${new Date().toISOString()}] ${m}`) });
  const cleanup = () => { if (readJson(agentFile(port))?.pid === process.pid) fs.rmSync(agentFile(port), { force: true }); };
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { agent.stop(); cleanup(); process.exit(0); });
  await agent.run({ onReady: () => writeJson(agentFile(port), { pid: process.pid, port, started: Date.now() }) });
  cleanup();
}

async function main() {
  const { pos, opt } = parseArgs(process.argv.slice(2));
  const [cmd, file] = pos;
  if (cmd === 'serve') return serve(Number(opt.port));
  const data = {
    open: () => input(file), experiment: () => input(file), finding: () => input(file), answer: () => input(file),
    context: () => ({ target: typeof opt.target === 'string' ? opt.target : '' }),
    'fix-brief': () => ({}), 'fix-done': () => ({ summary: String(opt.summary || '') }),
    'change-request': () => ({ file: String(opt.file || ''), reason: String(opt.reason || '') }),
    status: () => ({}),
  }[cmd];
  if (!data) return out({ ok: false, error: 'usage: lets-test open|experiment|finding|answer|context|fix-brief|fix-done|change-request|status|serve' }, 1);
  const window = safeId(typeof opt.window === 'string' ? opt.window : '');
  const res = await ask(cmd, window, data(), path.resolve(String(opt.project || process.cwd())));
  out(res, res.ok ? 0 : 2);
}

main().catch((err) => out({ ok: false, error: err.message }, 1));
