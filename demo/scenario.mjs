/**
 * The acceptance walk, headless: a real lets host, the real agent process, the real
 * CLI, and real node:test and unittest runs. Only Claude is played by this script
 * (it sends the recorded maps in maps/ and makes the two production edits).
 */
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMO = path.join(ROOT, 'demo');
const CLI = path.join(ROOT, 'agent', 'bin', 'lets-test.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const letsRepo = () => [process.env.LETS_REPO, path.join(ROOT, '..', 'lets'), path.join(ROOT, 'lets')]
  .find((d) => d && fs.existsSync(path.join(d, 'engine', 'src', 'host.mjs')));
export const python = () => ['python', 'python3'].find((p) => spawnSync(p, ['-c', 'import unittest'], { windowsHide: true }).status === 0);

/** A throwaway copy of a demo project; `.py.txt` files become `.py`. */
export function materialize(name, into) {
  const dir = path.join(into, name);
  fs.cpSync(path.join(DEMO, name), dir, { recursive: true });
  for (const f of fs.readdirSync(dir, { recursive: true })) if (String(f).endsWith('.py.txt')) fs.renameSync(path.join(dir, f), path.join(dir, String(f).slice(0, -4)));
  return fs.realpathSync(dir);
}

export const recorded = (name) => JSON.parse(fs.readFileSync(path.join(DEMO, 'maps', name), 'utf8'));
const edit = (file, from, to) => { const s = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'); assert.ok(s.includes(from), `${file} lacks ${from}`); fs.writeFileSync(file, s.replace(from, to)); };

async function until(fn, what, ms = 40_000) {
  const t0 = Date.now();
  for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await sleep(40); }
}

async function fakeWindow(host, id) {
  const got = [];
  const ctl = new AbortController();
  const res = await fetch(`${host.origin}/lip/stream?w=${id}&u=test&t=${host.token}`, { signal: ctl.signal });
  (async () => {
    const dec = new TextDecoder();
    let buf = '';
    try {
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) {
          const line = buf.slice(0, i).split('\n').find((l) => l.startsWith('data: '));
          if (line) got.push(JSON.parse(line.slice(6)));
        }
      }
    } catch { /* closed */ }
  })();
  const last = (type) => [...got].reverse().find((m) => m.type === type)?.data;
  return {
    id, got, last, close: () => ctl.abort(), state: () => last('test.state'),
    emit: (type, data = {}) => fetch(`${host.origin}/lip/event?w=${id}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-lets-token': host.token }, body: JSON.stringify({ lip: 1, id: `ev_${Math.random().toString(36).slice(2)}`, ts: Date.now(), dir: 'up', from: `unique:test#${id}`, type: `test.${type}`, data }) }),
  };
}

const cli = (...args) => new Promise((resolve) => {
  execFile(process.execPath, [CLI, ...args], { encoding: 'utf8', env: process.env }, (err, stdout, stderr) => {
    try { resolve(JSON.parse(stdout.trim().split('\n').pop())); } catch { resolve({ ok: false, error: stderr || err?.message }); }
  });
});

export async function start() {
  const lets = letsRepo();
  if (!lets) throw new Error('clone https://github.com/offensiveadhd/lets next to this repo, or set LETS_REPO');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lets-test-demo-')));
  process.env.LETS_HOME = path.join(tmp, 'home');                    // before the engine is imported
  fs.mkdirSync(path.join(tmp, 'uniques'));
  fs.symlinkSync(ROOT, path.join(tmp, 'uniques', 'test'), 'junction');
  process.env.LETS_UNIQUES_DIRS = path.join(tmp, 'uniques');
  const { Host } = await import(pathToFileURL(path.join(lets, 'engine', 'src', 'host.mjs')).href);
  const host = new Host({ projectDir: tmp });
  await host.start(0);
  const stop = () => {
    for (const f of fs.existsSync(path.join(process.env.LETS_HOME, 'test')) ? fs.readdirSync(path.join(process.env.LETS_HOME, 'test')) : []) {
      if (f.startsWith('agent-') && f.endsWith('.json')) { try { process.kill(JSON.parse(fs.readFileSync(path.join(process.env.LETS_HOME, 'test', f), 'utf8')).pid); } catch { /* gone */ } }
    }
    host.stop();
  };
  return { host, tmp, stop };
}

/** The shop, as a git repository with a pull-request branch that changes production code. */
export function shopWithPullRequest(tmp) {
  const dir = materialize('shop-js', tmp);
  const git = (...a) => execFileSync('git', ['-c', 'user.name=demo', '-c', 'user.email=demo@example.invalid', '-c', 'core.autocrlf=false', ...a], { cwd: dir, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'checkout');
  git('checkout', '-qb', 'loyalty');
  edit(path.join(dir, 'src', 'checkout.js'), 'const receipt = await chargeWithRetry(provider, order.amount);', 'const amount = order.loyal ? order.amount * 0.9 : order.amount;\n  const receipt = await chargeWithRetry(provider, amount);');
  git('commit', '-qam', 'loyalty discount');
  return dir;
}

export async function walkthrough({ log = () => {} } = {}) {
  const { host, tmp, stop } = await start();
  const done = [];
  const ok = (n, text) => { done.push(n); log(`ok ${String(n).padStart(2)}  ${text}`); };
  try {
    const shop = shopWithPullRequest(tmp);
    const win = await fakeWindow(host, 'demo1');
    const w = ['--window', win.id];
    const json = (name, value) => { const f = path.join(tmp, name); fs.writeFileSync(f, JSON.stringify(value)); return f; };
    const test = (id) => win.state()?.tests.find((t) => t.id === id);
    const exp = (id) => win.state()?.experiments.find((e) => e.id === id);
    const settled = (read, what) => until(() => { const s = win.state(); return s && !s.running && read()?.result && !read().result.stale && read().result; }, what);
    const detail = async (what, target) => {
      const before = win.got.length;
      await win.emit('show', { what, target });
      return until(() => win.got.slice(before).find((m) => m.type === 'test.detail'), `${what} of ${target}`).then((m) => m.data);
    };

    const opened = await cli('open', path.join(DEMO, 'maps', 'shop.map.json'), ...w, '--project', shop);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    ok(1, 'a natural-language request became a scoped window (map recorded from Claude)');
    await until(() => win.state()?.tests.length === 2, 'the tests');
    ok(2, 'two relevant tests presented by behaviour');

    await win.emit('run', { ids: ['record'] });
    await until(() => win.got.some((m) => m.type === 'test.notice' && /allow the command/.test(m.data.message)), 'the consent gate');
    await win.emit('allow', { runner: 'node' });
    await win.emit('run', {});
    assert.equal((await settled(() => test('record'), 'record')).status, 'passed');
    assert.equal((await settled(() => test('retry'), 'retry')).status, 'passed');
    ok(3, 'existing tests ran through node:test, after the command was allowed');

    assert.match((await detail('source', 't:record')).text, /assert\.deepEqual\(saved/);
    ok(4, 'original source and assertions shown');

    await win.emit('scenario', { text: 'The provider succeeds but saving fails', expected: 'The customer is refunded' });
    const added = await cli('experiment', path.join(DEMO, 'maps', 'shop.experiment.json'), ...w);
    assert.equal(added.ok, true, JSON.stringify(added));
    await until(() => exp('save-fails'), 'the experiment');
    assert.deepEqual(exp('save-fails').expectations.map((x) => x.source), ['human', 'ai']);
    ok(9, 'a scenario with no test became an experiment, with human and AI expectations kept apart');

    await win.emit('param', { experiment: 'save-fails', id: 'amount', value: '75' });
    await win.emit('run', { experiment: 'save-fails' });
    let r = await settled(() => exp('save-fails'), 'first experiment run');
    assert.equal(r.status, 'failed');
    assert.equal(r.values.amount, 75);
    assert.equal(r.applied.amount, 'confirmed');
    ok(5, 'a changed input ran in isolation and the test confirmed it used it');

    await win.emit('param', { experiment: 'save-fails', id: 'save', value: 'works' });
    await win.emit('param', { experiment: 'save-fails', id: 'expectedRefunds', value: 0 });
    await win.emit('run', { experiment: 'save-fails' });
    r = await until(() => { const x = exp('save-fails')?.result; return x && !x.stale && x.values.save === 'works' && x; }, 'mocked success');
    assert.equal(r.status, 'passed');
    ok(6, 'changing the mocked dependency changed the real outcome');

    await win.emit('reset', { experiment: 'save-fails' });
    assert.match((await detail('source', 'e:save-fails')).text, /JSON\.parse\("\{/);
    assert.match((await detail('diff', 'e:save-fails')).text, /^\+/m);
    ok(7, 'generated code and its diff against the original shown');
    assert.equal(fs.existsSync(path.join(shop, 'tests', 'checkout.save-fails.test.js')), false, 'an experiment must not be in the repository');

    await win.emit('select', { target: 't:retry' });
    await win.emit('ask', { text: 'Is this testing the real retry?', target: 't:retry' });
    await sleep(700);
    const context = await cli('context', ...w);
    assert.equal(context.test.id, 'retry');
    assert.equal(context.result.status, 'passed');
    ok(10, 'the selection, its source location and its result reach Claude');

    assert.equal(win.state().pr.changes[0].covered, 'no');
    assert.equal(win.state().findings.every((f) => f.status === 'suspected'), true);
    const run = (await cli('status', ...w)).experiments[0];
    await win.emit('run', { experiment: 'save-fails' });
    r = await until(() => { const x = exp('save-fails')?.result; return x && !x.stale && x.values.save === 'throws' && x; }, 'the failure');
    assert.equal(r.status, 'failed');
    const finding = await cli('finding', json('f.json', { id: 'charged', title: 'Charged without a record', evidenceRun: r.run }), ...w);
    assert.equal(finding.status, 'confirmed');
    assert.ok(run);
    ok(11, 'the pull request change is flagged as untested; findings stay suspected without a run');

    const refused = await cli('fix-brief', ...w);
    assert.equal(refused.ok, false);
    await win.emit('fix', { target: 'e:save-fails' });
    await until(() => win.state()?.fix?.status === 'authorized', 'authorization');
    assert.equal((await cli('fix-brief', ...w)).ok, true);
    ok(12, 'production code was off limits until the human pressed Fix');

    edit(path.join(shop, 'src', 'checkout.js'), "await transactions.save({ orderId: order.id, amount: order.amount, chargeId: receipt.id });", "try {\n    await transactions.save({ orderId: order.id, amount, chargeId: receipt.id });\n  } catch (err) {\n    await provider.refund(receipt.id);\n    throw err;\n  }");
    const fixed = await cli('fix-done', ...w, '--summary', 'Refund when saving fails.');
    assert.equal(fixed.verdict, 'verified', JSON.stringify(fixed));
    await until(() => win.state()?.fix?.verdict === 'verified', 'the verdict');
    assert.match((await detail('fix-diff', 'x:fix')).text, /\+ {4}await provider\.refund/);
    ok(13, 'the production diff is shown');
    assert.deepEqual(win.state().fix.verification.regressions.map((x) => x.status), ['passed']);
    ok(14, 'the preserved failing test and the regressions were rerun for real');

    await win.emit('save', { experiment: 'save-fails' });
    const saved = path.join(shop, 'tests', 'checkout.save-fails.test.js');
    await until(() => fs.existsSync(saved), 'the saved test');
    execFileSync(process.execPath, ['--test', saved], { stdio: 'ignore', env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
    ok(8, 'the experiment was saved as a permanent test that runs on its own');
    win.close();

    // ---- a second, materially different framework -------------------------------------
    const py = python();
    if (!py) { log('skipped 15: no Python on this machine'); return { done, tmp }; }
    const auth = materialize('auth-py', tmp);
    const win2 = await fakeWindow(host, 'demo2');
    const map = recorded('auth.map.json');
    map.runners[0].command[0] = py;
    const opened2 = await cli('open', json('auth.json', map), '--window', win2.id, '--project', auth);
    assert.equal(opened2.ok, true, JSON.stringify(opened2));
    assert.equal((await cli('experiment', path.join(DEMO, 'maps', 'auth.experiment.json'), '--window', win2.id)).ok, true);
    await win2.emit('allow', { runner: 'py' });
    await win2.emit('run', {});
    await until(() => { const s = win2.state(); return s && !s.running && s.tests.every((t) => t.result?.status === 'passed'); }, 'the unittest run');
    await win2.emit('run', { experiment: 'boundary' });
    const boundary = await until(() => { const s = win2.state(); return !s.running && s.experiments[0]?.result; }, 'the boundary experiment');
    assert.equal(boundary.status, 'failed');
    assert.equal(boundary.observed.outcome, 'accepted');
    assert.equal(boundary.applied.failures, 'confirmed');
    await win2.emit('param', { experiment: 'boundary', id: 'store', value: 'times out' });
    await win2.emit('param', { experiment: 'boundary', id: 'expectedOutcome', value: 'Unavailable' });
    await win2.emit('run', { experiment: 'boundary' });
    const slow = await until(() => { const x = win2.state()?.experiments[0]?.result; return x && !x.stale && x.values.store === 'times out' && x; }, 'the timeout variation');
    assert.equal(slow.status, 'passed');
    ok(15, 'the same window and model drove Python unittest and found an off-by-one in the lockout');
    win2.close();
    return { done, tmp };
  } finally {
    stop();
  }
}
