/**
 * Real execution: build the native framework's command, run it in the sandbox with a
 * timeout and cancellation, and read its report. No model, no shell unless Windows
 * needs one for a .cmd shim.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { FORMATS } from './reports.mjs';
import { TestError } from './files.mjs';

const MAX_OUTPUT = 2 * 1024 * 1024;
/** Variables that could point a test at a real service. A runner's own `env` is applied after this. */
const RISKY_ENV = /(SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|DATABASE_URL|DB_URL|CONNECTION_?STRING|_DSN$|(MONGO|REDIS|POSTGRES|MYSQL|AMQP|KAFKA).*(URL|URI|HOST))/i;

export function cleanEnv(base = process.env, extra = {}) {
  const env = {};
  const removed = [];
  for (const [k, v] of Object.entries(base)) {
    if (RISKY_ENV.test(k)) removed.push(k); else env[k] = v;
  }
  delete env.NODE_TEST_CONTEXT;                       // a nested `node --test` would otherwise report to its parent
  Object.assign(env, { CI: '1', NODE_ENV: 'test', LETS_TEST: '1', PYTHONDONTWRITEBYTECODE: '1' }, extra);
  return { env, removed };
}

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Placeholders: {report} {file} {module} {name} {nameRegex} {suite}. */
export function buildArgv(runner, test, report) {
  const vars = test ? {
    file: test.file, module: test.file.replace(/\.[^./]+$/, '').replace(/\//g, '.'),
    name: test.name, nameRegex: escapeRegex(test.name), suite: test.suite || '',
  } : {};
  vars.report = report;
  const template = [...runner.command, ...(test ? runner.one || [] : runner.all || [])];
  return template.map((a) => a.replace(/\{(\w+)\}/g, (m, key) => {
    if (vars[key] === undefined) throw new TestError('runner', `runner "${runner.id}" uses ${m} where it has no value`);
    return vars[key];
  }));
}

export const shown = (argv) => argv.map((a) => (/^[\w./:=\\-]+$/.test(a) ? a : JSON.stringify(a))).join(' ');

function spawnable(argv) {
  if (process.platform !== 'win32') return { file: argv[0], args: argv.slice(1) };
  const found = spawnSync('where', [argv[0]], { encoding: 'utf8', windowsHide: true }).stdout?.split(/\r?\n/).find((l) => /\.(exe|cmd|bat)$/i.test(l));
  if (!found || /\.exe$/i.test(found)) return { file: found || argv[0], args: argv.slice(1) };
  const bad = argv.slice(1).find((a) => /[&|<>^%!"\r\n]/.test(a));
  if (bad) throw new TestError('runner', `"${argv[0]}" is a Windows .cmd shim and cannot safely take ${JSON.stringify(bad)}: point the runner at the tool's own executable`);
  return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `""${found}" ${argv.slice(1).map((a) => `"${a}"`).join(' ')}"`], verbatim: true };
}

function killTree(child) {
  if (child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
}

function runProcess(argv, { cwd, env, timeoutMs, signal }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let output = '';
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    const done = (exit, error = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ exit, output, timedOut, cancelled, error, ms: Date.now() - started });
    };
    let child;
    let timer;
    const onAbort = () => { cancelled = true; if (child) killTree(child); };
    if (signal?.aborted) { cancelled = true; return done(null); }
    try {
      const s = spawnable(argv);
      child = spawn(s.file, s.args, { cwd, env, windowsHide: true, windowsVerbatimArguments: !!s.verbatim, detached: process.platform !== 'win32' });
    } catch (err) { return done(null, err.message); }
    const take = (chunk) => { if (output.length < MAX_OUTPUT) output += chunk.toString('utf8'); };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (err) => done(null, err.code === 'ENOENT' ? `"${argv[0]}" is not installed or not on PATH` : err.message));
    child.on('close', (code) => done(code));
    timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    signal?.addEventListener('abort', onAbort);
  });
}

/**
 * Run one test (or all of a runner's tests) in `sandbox`.
 * `status` is about the run: passed | failed | skipped | error | timeout | cancelled.
 */
export async function execute({ runner, test = null, sandbox, workDir, signal, extraEnv = {}, envBase = process.env }) {
  fs.mkdirSync(workDir, { recursive: true });
  const report = path.join(workDir, 'report.out');
  fs.rmSync(report, { force: true });
  const argv = buildArgv(runner, test, report);
  const cwd = path.join(sandbox, runner.cwd || '.');
  const { env, removed } = cleanEnv(envBase, { ...(runner.env || {}), ...extraEnv });
  const r = await runProcess(argv, { cwd, env, timeoutMs: runner.timeoutMs || 120_000, signal });
  const base = { command: shown(argv), exit: r.exit, ms: r.ms, output: r.output.slice(-20_000), removedEnv: removed, cases: [] };
  if (r.cancelled) return { ...base, status: 'cancelled', reason: 'you cancelled this run' };
  if (r.timedOut) return { ...base, status: 'timeout', reason: `stopped after ${Math.round((runner.timeoutMs || 120_000) / 1000)} s` };
  if (r.error) return { ...base, status: 'error', reason: r.error };

  if (runner.report.format === 'exit-code') return { ...base, status: r.exit === 0 ? 'passed' : 'failed', reason: 'this framework gives only an exit code, so single tests have no status of their own' };
  let cases;
  try {
    const usesFile = [...runner.command, ...(runner.one || []), ...(runner.all || [])].some((a) => a.includes('{report}'));
    cases = FORMATS[runner.report.format](usesFile ? fs.readFileSync(report, 'utf8') : r.output);
  } catch (err) {
    return { ...base, status: 'error', reason: `no readable ${runner.report.format} report (exit ${r.exit}): ${err.code === 'ENOENT' ? 'the report file was not written' : err.message}` };
  }
  base.cases = cases.map((c) => ({ ...c, details: c.details.slice(0, 4000) }));
  if (!cases.length) return { ...base, status: 'error', reason: `no test ran (exit ${r.exit})` };
  if (cases.some((c) => c.status === 'failed')) return { ...base, status: 'failed', reason: '' };
  if (r.exit !== 0) return { ...base, status: 'error', reason: `every reported test passed but the command exited ${r.exit}` };
  return { ...base, status: cases.every((c) => c.status === 'skipped') ? 'skipped' : 'passed', reason: '' };
}

/** The case of a report that belongs to one known test, or null. Never guesses between two. */
export function matchCase(cases, test, fileCount = 1) {
  const named = cases.filter((c) => c.name === test.name);
  if (named.length === 1 && fileCount === 1) return named[0];
  const key = (s) => String(s || '').toLowerCase();
  const stem = key(path.basename(test.file).replace(/\.[^.]+$/, ''));
  const close = named.filter((c) => {
    const where = `${key(c.suite)} ${key(c.classname)}`;
    return (test.suite && where.includes(key(test.suite))) || where.includes(stem);
  });
  if (close.length === 1) return close[0];
  return named.length === 1 ? named[0] : null;
}
