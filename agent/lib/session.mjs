/**
 * One window's testing session. It is the only thing that runs tests, writes to the
 * repository (Save, and Undo of a fix) and decides what a result, a finding or an
 * expectation may be called.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { execute, matchCase, shown } from './execute.mjs';
import { unifiedDiff } from './diff.mjs';
import { fingerprint, hashTree, isTestFile, readJson, removeSandbox, safePath, sha, syncSandbox, TestError, writeJson } from './files.mjs';
import { normalizeFinding, renderExperiment, validateExperiment, validateMap, validateParamValue } from './model.mjs';

const EMPTY_MAP = { scope: '', title: "Let's Test", request: '', runners: [], features: [], tests: [], findings: [], pr: null };
const FAILED = new Set(['failed', 'error', 'timeout']);
const clone = (v) => JSON.parse(JSON.stringify(v));

export class Session {
  constructor({ home, windowId, root = null, notify = () => {} }) {
    this.home = home;
    this.dir = path.join(home, windowId);
    this.stateFile = path.join(this.dir, 'state.json');
    this.consentFile = path.join(home, 'consent.json');
    this.sandbox = path.join(this.dir, 'sandbox');
    this.fixBase = path.join(this.dir, 'fix-base');
    this.notify = notify;
    this.abort = null;
    this.running = null;
    const saved = readJson(this.stateFile);
    const realRoot = root ? fs.realpathSync(root) : null;
    this.s = saved && (!realRoot || saved.root === realRoot) ? saved : {
      root: realRoot, map: clone(EMPTY_MAP), experiments: {}, results: {}, runs: [], seq: 0, requests: [], fix: null, changes: [], opened: null,
    };
    if (!this.s.root) throw new TestError('no-session', 'nothing is open for this window yet');
    this.tree = '';
    this.modified = { tests: [], production: [] };
  }

  get root() { return this.s.root; }
  save() { writeJson(this.stateFile, this.s); }
  nextId(prefix) { this.s.seq += 1; return `${prefix}${this.s.seq}`; }

  // ---- the map and experiments (written by Claude, checked here) ------------------

  open(map) {
    const valid = validateMap(map, this.root);
    for (const c of this.gitChanges(valid.pr?.base)) {
      if (!valid.pr.changes.some((x) => x.file === c)) valid.pr.changes.push({ file: c, summary: 'changed in this pull request; Claude has not analysed it', covered: 'unclear', tests: [], scenario: '' });
    }
    // results survive a wider scope only for tests that are still the same test
    for (const key of Object.keys(this.s.results)) {
      if (!key.startsWith('t:')) continue;
      const before = this.s.map.tests.find((t) => `t:${t.id}` === key);
      const after = valid.tests.find((t) => `t:${t.id}` === key);
      if (!before || !after || before.file !== after.file || before.name !== after.name) delete this.s.results[key];
    }
    this.s.map = valid;
    this.s.opened ||= hashTree(this.root);
    this.refresh(true);
    this.save();
    return { tests: valid.tests.length, runners: valid.runners.length };
  }

  gitChanges(base) {
    if (!base || !/^[\w./~^-]+$/.test(base) || base.startsWith('-')) return [];
    const git = (...args) => execFileSync('git', args, { cwd: this.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).split('\n').filter(Boolean);
    try {
      return [...new Set([...git('diff', '--name-only', '--relative', `${base}...HEAD`), ...git('diff', '--name-only', '--relative', 'HEAD')])].filter((f) => !isTestFile(f)).slice(0, 200);
    } catch { return []; }
  }

  addExperiment(spec) {
    const e = validateExperiment(spec, { root: this.root, map: this.s.map });
    // "human-defined" is only ever what a human typed into the window
    const typed = new Set(this.s.requests.flatMap((r) => (r.expected ? [r.expected.trim()] : [])));
    for (const x of e.expectations) if (x.source === 'human' && !typed.has(x.text.trim())) x.source = 'ai';
    const old = this.s.experiments[e.id];
    if (old?.saved) throw new TestError('saved', `experiment ${e.id} is already saved; use a new id`);
    if (old) e.expectations.push(...old.expectations.filter((x) => x.source === 'human' && !e.expectations.some((y) => y.text === x.text)));
    this.s.experiments[e.id] = { ...e, saved: null };
    delete this.s.results[`e:${e.id}`];
    this.save();
    return { id: e.id, params: e.params.length };
  }

  addFinding(finding) {
    const f = normalizeFinding(finding, this.s.map.findings.length);
    this.s.map.findings = this.s.map.findings.filter((x) => x.id !== f.id).concat(f);
    this.save();
    return { id: f.id, status: this.findingStatus(f) };
  }

  findingStatus(f) {
    const run = this.s.runs.find((r) => r.id === f.evidenceRun);
    return run && (run.status === 'passed' || run.status === 'failed') ? 'confirmed' : 'suspected';
  }

  experiment(id) {
    const e = this.s.experiments[id];
    if (!e) throw new TestError('unknown', `no experiment "${id}"`);
    return e;
  }

  test(id) {
    const t = this.s.map.tests.find((x) => x.id === id);
    if (!t) throw new TestError('unknown', `no test "${id}"`);
    return t;
  }

  setParam(id, paramId, value) {
    const e = this.experiment(id);
    if (e.saved) throw new TestError('saved', 'this experiment is saved; its values are now part of the file');
    const p = e.params.find((x) => x.id === paramId);
    if (!p) throw new TestError('unknown', `no parameter "${paramId}"`);
    p.value = validateParamValue(p, value);
    this.save();
  }

  reset(id) { for (const p of this.experiment(id).params) p.value = p.default; this.save(); }

  discard(id) { this.experiment(id); delete this.s.experiments[id]; delete this.s.results[`e:${id}`]; this.save(); }

  expect(id, text) {
    const e = this.experiment(id);
    const value = String(text || '').trim().slice(0, 400);
    if (!value) return;
    const ran = !!this.s.results[`e:${id}`];
    e.expectations = e.expectations.filter((x) => x.source !== 'human').concat({ text: value, source: 'human', afterResult: ran });
    this.save();
  }

  /** A request typed into the window: scenario, question, wider scope. */
  request(kind, data) {
    const r = { id: this.nextId('q'), kind, text: String(data.text || '').slice(0, 1000), expected: String(data.expected || '').slice(0, 400), target: data.target || null, at: Date.now() };
    this.s.requests = this.s.requests.concat(r).slice(-30);
    if (kind === 'ask') (this.s.answers ||= {})[r.target || ''] = { question: r.text, text: '' };
    this.save();
    return r;
  }

/** Claude's reply, shown on the thing that was asked about. */
  answer({ target, text } = {}) {
    const key = String(target || '');
    const body = String(text || '').trim().slice(0, 4000);
    if (!body) throw new TestError('definition', 'an answer needs text');
    const asked = (this.s.answers ||= {})[key];
    this.s.answers[key] = { question: asked?.question || '', text: body };
    this.save();
    return { target: key };
  }

  /** The one explicit permanent change: write an experiment as a new test file. */
  saveExperiment(id) {
    const e = this.experiment(id);
    if (e.saved) return e.saved;
    const file = safePath(this.root, e.file);
    const code = renderExperiment(e);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { fs.writeFileSync(file, code, { flag: 'wx' }); } catch (err) { throw new TestError('exists', err.code === 'EEXIST' ? `${e.file} exists already; nothing was overwritten` : err.message); }
    e.saved = { file: e.file, sha: sha(code), at: Date.now() };
    this.refresh(true);
    this.save();
    return e.saved;
  }

  // ---- consent ------------------------------------------------------------------

  consentKey(r) { return sha(JSON.stringify([this.root, r.command, r.one, r.all, r.cwd, r.env])); }
  allowed(r) { return (readJson(this.consentFile, []) || []).includes(this.consentKey(r)); }
  allow(runnerId) {
    const r = this.runner(runnerId);
    const all = new Set(readJson(this.consentFile, []) || []);
    all.add(this.consentKey(r));
    writeJson(this.consentFile, [...all]);
  }
  runner(id) {
    const r = this.s.map.runners.find((x) => x.id === id);
    if (!r) throw new TestError('unknown', `no runner "${id}"`);
    return r;
  }
  needConsent(ids) {
    const r = [...new Set(ids)].map((id) => this.runner(id)).find((x) => !this.allowed(x));
    if (r) throw new TestError('consent', `allow the command for "${r.name}" first (it is shown at the top of the window)`);
  }

  // ---- running ------------------------------------------------------------------

  async exclusive(label, fn) {
    if (this.running) throw new TestError('busy', 'a run is already in progress; cancel it first');
    this.abort = new AbortController();
    this.running = { label, started: Date.now() };
    this.notify();
    try { return await fn(this.abort.signal); }
    finally {
      this.running = null;
      this.abort = null;
      this.refresh();                                 // otherwise a result of a just-edited tree reads as stale
      this.save();
      this.notify();
    }
  }

  cancel() { this.abort?.abort(); }

  record(kind, target, result, extra = {}) {
    const run = { id: this.nextId('r'), kind, target, status: result.status, at: Date.now() };
    this.s.runs = this.s.runs.concat(run).slice(-200);
    this.s.results[`${kind}:${target}`] = { run: run.id, at: run.at, ...result, ...extra };
    return this.s.results[`${kind}:${target}`];
  }

  /** Run existing tests through their native framework, in an isolated copy. */
  async runTests(ids) {
    const tests = (ids?.length ? ids : this.s.map.tests.map((t) => t.id)).map((id) => this.test(id));
    this.needConsent(tests.map((t) => t.runner));
    return this.exclusive(`${tests.length} test(s)`, async (signal) => {
      const tree = fingerprint(this.root);
      syncSandbox(this.root, this.sandbox);
      for (const runner of this.s.map.runners) {
        const mine = tests.filter((t) => t.runner === runner.id);
        if (!mine.length || signal.aborted) continue;
        const whole = (runner.one.length === 0) || (mine.length > 1 && mine.length === this.s.map.tests.filter((t) => t.runner === runner.id).length);
        const batches = whole ? [{ test: null, tests: mine }] : mine.map((t) => ({ test: t, tests: [t] }));
        for (const b of batches) {
          if (signal.aborted) break;
          this.running.label = b.test ? b.test.name : runner.name;
          this.notify();
          const r = await execute({ runner, test: b.test, sandbox: this.sandbox, workDir: path.join(this.dir, 'work'), signal });
          for (const t of b.tests) {
            const fileCount = new Set(this.s.map.tests.filter((x) => x.name === t.name).map((x) => x.file)).size;
            this.record('t', t.id, this.caseResult(r, runner, t, fileCount, !!b.test), { tree });
          }
          this.save();
          this.notify();
        }
      }
    });
  }

  caseResult(r, runner, test, fileCount, alone) {
    const shared = { command: r.command, exit: r.exit, ms: r.ms, output: r.output, removedEnv: r.removedEnv };
    if (r.status === 'cancelled' || r.status === 'timeout') return { ...shared, status: r.status, reason: r.reason, message: '', details: '' };
    if (runner.report.format === 'exit-code') {
      return { ...shared, status: alone ? r.status : 'not-run', reason: alone ? r.reason : 'this framework reports no per-test status; run this test on its own', message: '', details: '' };
    }
    const c = matchCase(r.cases, test, fileCount);
    if (c) return { ...shared, status: c.status, ms: c.ms || r.ms, message: c.message, details: c.details, reason: '' };
    return { ...shared, status: r.status === 'error' ? 'error' : 'not-run', reason: r.reason || 'the report of this run has no test with this name', message: '', details: '' };
  }

  async runExperiment(id) {
    const e = this.experiment(id);
    this.needConsent([e.runner]);
    return this.exclusive(e.title, async (signal) => {
      const tree = fingerprint(this.root);
      syncSandbox(this.root, this.sandbox);
      const code = renderExperiment(e);
      const values = Object.fromEntries(e.params.map((p) => [p.id, p.value]));
      const result = await this.executeFile({ e, code, sandbox: this.sandbox, signal });
      return this.record('e', id, result, { tree, values, sha: sha(code), expectations: clone(e.expectations) });
    });
  }

  /** Write one experiment file into a sandbox and run exactly it. */
  async executeFile({ e, code, sandbox, signal }) {
    const runner = this.runner(e.runner);
    const target = path.join(sandbox, e.file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, code);
    const work = path.join(this.dir, 'work');
    const usedFile = path.join(work, 'used.json');
    fs.rmSync(usedFile, { force: true });
    const test = { file: e.file, name: e.name, suite: e.suite };
    const r = await execute({ runner, test, sandbox, workDir: work, signal, extraEnv: { LETS_TEST_USED_FILE: usedFile } });
    const reported = readJson(usedFile);
    const applied = Object.fromEntries(e.params.map((p) => {
      if (!reported?.used || !(p.id in reported.used)) return [p.id, 'unconfirmed'];
      return [p.id, JSON.stringify(reported.used[p.id]) === JSON.stringify(p.value) ? 'confirmed' : 'different'];
    }));
    const one = this.caseResult(r, runner, test, 1, runner.one.length > 0);
    if (one.status === 'not-run') Object.assign(one, { status: 'error', reason: `the experiment's test did not run: ${one.reason}` });
    return { ...one, applied, used: reported?.used ?? null, observed: reported?.observed ?? null };
  }

  // ---- the fix flow ----------------------------------------------------------------

  /** Called only for a press of "Fix this issue" in the window. Preserves the evidence first. */
  authorizeFix(kind, id, note = '') {
    if (this.s.fix && ['authorized', 'verifying'].includes(this.s.fix.status)) throw new TestError('busy', 'a fix is already in progress');
    const result = this.s.results[`${kind}:${id}`];
    if (!result || !FAILED.has(result.status)) throw new TestError('no-failure', 'there is no failing result to fix: run it first');
    const exp = kind === 'e' ? this.experiment(id) : null;
    const test = kind === 't' ? this.test(id) : null;
    removeSandbox(this.fixBase);
    syncSandbox(this.root, this.fixBase);
    this.s.fix = {
      id: this.nextId('x'), status: 'authorized', kind, target: id, note: String(note).slice(0, 600), at: Date.now(),
      title: exp ? exp.title : test.name, runner: (exp || test).runner, file: (exp || test).file,
      code: exp ? renderExperiment(exp) : fs.readFileSync(path.join(this.root, test.file), 'utf8'),
      evidence: clone(result), summary: '', diffs: [], verification: null, verdict: '',
    };
    this.save();
    return this.s.fix;
  }

  fixBrief() {
    const f = this.s.fix;
    if (!f || f.status !== 'authorized') throw new TestError('not-authorized', 'the human has not pressed "Fix this issue": do not change production code');
    return { fix: f.id, title: f.title, note: f.note, testFile: f.file, testSource: f.code, result: f.evidence, rule: 'Change production code only. Never edit, delete or skip a test. If the test is wrong, request authorization with change-request.' };
  }

  requestTestChange(file, reason) {
    safePath(this.root, file);
    const c = { id: this.nextId('c'), file: String(file).replace(/\\/g, '/'), reason: String(reason || '').slice(0, 1000), decision: 'pending' };
    this.s.changes.push(c);
    this.save();
    return c;
  }

  decideChange(id, allow) {
    const c = this.s.changes.find((x) => x.id === id && x.decision === 'pending');
    if (!c) throw new TestError('unknown', 'no pending request');
    c.decision = allow ? 'allowed' : 'denied';
    c.fix = this.s.fix?.id || '';
    this.save();
    return c;
  }

  /** What differs between the fix's starting point and the working tree. */
  changedSince(base) {
    const before = hashTree(base);
    const after = hashTree(this.root);
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((f) => before[f] !== after[f]).sort().map((file) => ({ file, before: before[file] || null, after: after[file] || null }));
  }

  /** Claude says it is done. Verification is real runs against the preserved tests. */
  async finishFix(summary = '') {
    const f = this.s.fix;
    if (!f || f.status !== 'authorized') throw new TestError('not-authorized', 'there is no authorized fix to finish');
    this.needConsent(this.s.map.runners.map((r) => r.id));
    const testFiles = new Set(this.s.map.tests.map((t) => t.file));
    const allowed = new Set(this.s.changes.filter((c) => c.decision === 'allowed' && c.fix === f.id).map((c) => c.file));
    const changed = this.changedSince(this.fixBase);
    const text = (dir, file) => { try { return fs.readFileSync(path.join(dir, file), 'utf8'); } catch { return ''; } };
    f.diffs = changed.map((c) => {
      const isTest = testFiles.has(c.file) || isTestFile(c.file);
      return {
        file: c.file, after: c.after, kind: isTest ? 'test' : 'production', added: !c.before, deleted: !c.after,
        authorized: allowed.has(c.file), violation: isTest && !!c.before && !allowed.has(c.file),
        diff: unifiedDiff(text(this.fixBase, c.file), text(this.root, c.file), { from: `before/${c.file}`, to: `after/${c.file}` }).slice(0, 60_000),
      };
    });
    f.summary = String(summary).slice(0, 2000);
    f.status = 'verifying';
    this.save();
    try {
      f.verification = await this.exclusive('verifying the fix', (signal) => this.verify(f, signal));
    } catch (err) {
      f.status = 'authorized';
      this.save();
      throw err;
    }
    f.status = 'done';
    const v = f.verification;
    f.verdict = f.diffs.some((d) => d.violation) ? 'test-changed'
      : v.target.status !== 'passed' ? 'still-failing'
      : v.regressions.some((r) => r.status !== 'passed' && r.status !== 'skipped') ? 'regressions'
      : v.regressions.some((r) => r.newlyFailing.length) ? 'regressions'
      : 'verified';
    this.save();
    this.notify();
    return { verdict: f.verdict, target: v.target.status, regressions: v.regressions.map((r) => ({ runner: r.runner, status: r.status, newlyFailing: r.newlyFailing })), production: f.diffs.filter((d) => d.kind === 'production').map((d) => d.file), violations: f.diffs.filter((d) => d.violation).map((d) => d.file) };
  }

  async verify(f, signal) {
    const tree = fingerprint(this.root);
    const work = path.join(this.dir, 'work');
    // tests as they were before the fix, unless the human authorized a change: tampering cannot turn them green
    const restore = (dir) => {
      for (const d of f.diffs) {
        if (d.kind !== 'test' || d.authorized || d.added) continue;
        fs.mkdirSync(path.dirname(path.join(dir, d.file)), { recursive: true });
        fs.copyFileSync(path.join(this.fixBase, d.file), path.join(dir, d.file));
      }
    };
    syncSandbox(this.root, this.sandbox);
    restore(this.sandbox);
    const runner = this.runner(f.runner);
    let target;
    if (f.kind === 'e') {
      target = await this.executeFile({ e: this.experiment(f.target), code: f.code, sandbox: this.sandbox, signal });
    } else {
      fs.writeFileSync(path.join(this.sandbox, f.file), f.code);       // the preserved failing test, byte for byte
      const test = this.test(f.target);
      const r = await execute({ runner, test: runner.one.length ? test : null, sandbox: this.sandbox, workDir: work, signal });
      target = this.caseResult(r, runner, test, 1, runner.one.length > 0);
    }
    this.record(f.kind, f.target, target, { tree, ...(f.kind === 'e' ? { values: f.evidence.values, sha: f.evidence.sha, expectations: f.evidence.expectations } : {}) });

    const regressions = [];
    const beforeDir = path.join(this.dir, 'before');
    for (const r of this.s.map.runners) {
      if (signal.aborted) break;
      syncSandbox(this.root, this.sandbox);
      restore(this.sandbox);
      const after = await execute({ runner: r, sandbox: this.sandbox, workDir: work, signal });
      let newlyFailing = [];
      let failedBefore = [];
      if (after.status !== 'passed') {
        removeSandbox(beforeDir);
        syncSandbox(this.fixBase, beforeDir);
        const before = await execute({ runner: r, sandbox: beforeDir, workDir: work, signal });
        const key = (c) => `${c.suite} > ${c.name}`;
        const was = new Set(before.cases.filter((c) => c.status === 'failed').map(key));
        newlyFailing = after.cases.filter((c) => c.status === 'failed' && !was.has(key(c))).map(key);
        failedBefore = after.cases.filter((c) => c.status === 'failed' && was.has(key(c))).map(key);
      }
      // a run that fails only where it already failed before is not a regression of this fix
      const status = after.status === 'failed' && !newlyFailing.length && failedBefore.length ? 'passed' : after.status;
      regressions.push({ runner: r.name, status, command: after.command, total: after.cases.length, passed: after.cases.filter((c) => c.status === 'passed').length, newlyFailing, failedBefore, reason: after.reason });
    }
    removeSandbox(beforeDir);
    if (signal.aborted) throw new TestError('cancelled', 'verification was cancelled; the fix is still unverified');
    return { target: { status: target.status, message: target.message, details: target.details, reason: target.reason, command: target.command }, regressions, tree };
  }

  /** Put back what the fix changed; refused if a file moved on since. */
  undoFix() {
    const f = this.s.fix;
    if (!f || f.status !== 'done') throw new TestError('unknown', 'there is no finished fix to undo');
    for (const d of f.diffs) {
      const file = path.join(this.root, d.file);
      const now = fs.existsSync(file) ? sha(fs.readFileSync(file)) : null;
      if (now !== d.after) throw new TestError('moved', `${d.file} changed after the fix; nothing was undone`);
    }
    for (const d of f.diffs) {
      const file = safePath(this.root, d.file);
      if (d.added) fs.unlinkSync(file);
      else { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.copyFileSync(path.join(this.fixBase, d.file), file); }
    }
    f.status = 'undone';
    this.refresh(true);
    this.save();
  }

  dismissFix() { this.s.fix = null; removeSandbox(this.fixBase); this.save(); }

  // ---- what the window sees ----------------------------------------------------------

  /** Re-fingerprint the tree; returns true when it moved. */
  refresh(force = false) {
    const now = fingerprint(this.root);
    if (now === this.tree && !force) return false;
    this.tree = now;
    const before = this.s.opened || {};
    const after = hashTree(this.root);
    const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((f) => before[f] !== after[f]);
    const tests = new Set(this.s.map.tests.map((t) => t.file));
    this.modified = { tests: changed.filter((f) => tests.has(f) || isTestFile(f)), production: changed.filter((f) => !tests.has(f) && !isTestFile(f)) };
    return true;
  }

  summarize(key) {
    const r = this.s.results[key];
    if (!r) return null;
    const { output, ...rest } = r;
    let stale = r.tree !== this.tree;
    if (key.startsWith('e:')) {
      const e = this.s.experiments[key.slice(2)];
      if (e && r.values && e.params.some((p) => JSON.stringify(r.values[p.id]) !== JSON.stringify(p.value))) stale = true;
    }
    return { ...rest, details: (rest.details || '').slice(0, 1500), stale, hasOutput: !!output };
  }

  view() {
    const m = this.s.map;
    const f = this.s.fix;
    return {
      project: path.basename(this.root), scope: m.scope, title: m.title, request: m.request,
      runners: m.runners.map((r) => ({ id: r.id, name: r.name, command: shown([...r.command, ...r.all]), one: r.one.join(' '), allowed: this.allowed(r), format: r.report.format })),
      features: m.features,
      tests: m.tests.map((t) => ({ ...t, result: this.summarize(`t:${t.id}`), fileChanged: this.modified.tests.includes(t.file) })),
      experiments: Object.values(this.s.experiments).map(({ content, ...e }) => ({ ...e, result: this.summarize(`e:${e.id}`), changed: e.params.some((p) => JSON.stringify(p.value) !== JSON.stringify(p.default)) })),
      findings: m.findings.map((x) => ({ ...x, status: this.findingStatus(x) })),
      pr: m.pr,
      answers: this.s.answers || {},
      fix: f ? { id: f.id, status: f.status, verdict: f.verdict, kind: f.kind, target: f.target, title: f.title, summary: f.summary, verification: f.verification, evidence: { status: f.evidence.status, message: f.evidence.message }, diffs: f.diffs.map(({ diff, ...d }) => d) } : null,
      changes: this.s.changes.filter((c) => c.decision === 'pending'),
      modified: this.modified,
      running: this.running,
    };
  }

  /** Source, diff or output, sent on demand so the state stays small. */
  detail(what, kind, id) {
    const code = (title, text, extra = {}) => ({ what, kind, id, title, text: text.slice(0, 200_000), ...extra });
    const read = (rel) => fs.readFileSync(safePath(this.root, rel), 'utf8');
    if (what === 'fix-diff') return code(this.s.fix?.title || '', (this.s.fix?.diffs || []).map((d) => d.diff).join('\n'));
    if (what === 'output') return code('Output of the run', this.s.results[`${kind}:${id}`]?.output || '(no output)');
    if (kind === 't') {
      const t = this.test(id);
      return code(`${t.file}:${t.line}-${t.endLine}`, read(t.file).split('\n').slice(t.line - 1, t.endLine).join('\n'), { start: t.line });
    }
    const e = this.experiment(id);
    const rendered = renderExperiment(e);
    if (what === 'source') return code(e.saved ? `${e.file} (saved)` : `${e.file} (experiment, not in your repository)`, rendered, { start: 1 });
    const base = e.testId ? this.test(e.testId) : null;
    return code(base ? `${base.file} → experiment` : 'new file (no original test)', unifiedDiff(base ? read(base.file) : '', rendered, { from: base ? base.file : '/dev/null', to: e.file }) || '(identical to the original)');
  }

  /** Full detail of what the human has selected, for Claude to answer questions from. */
  context(selection) {
    const [kind, id] = String(selection || '').split(':');
    const out = { project: this.root, scope: this.s.map.scope, selection: selection || null, modified: this.modified, recentRequests: this.s.requests.slice(-3) };
    if (kind === 't') Object.assign(out, { test: this.test(id), result: this.s.results[selection] || null });
    if (kind === 'e') { const { content, ...e } = this.experiment(id); Object.assign(out, { experiment: e, source: renderExperiment(this.experiment(id)), result: this.s.results[selection] || null }); }
    if (kind === 'g') Object.assign(out, { feature: this.s.map.features.find((x) => x.id === id), tests: this.s.map.tests.filter((t) => t.feature === id).map((t) => ({ ...t, status: this.s.results[`t:${t.id}`]?.status || 'not-run' })) });
    if (kind === 'f') Object.assign(out, { finding: this.s.map.findings.find((x) => x.id === id) });
    if (kind === 'p') Object.assign(out, { pr: this.s.map.pr });
    if (!kind) out.tests = this.s.map.tests.map((t) => ({ id: t.id, name: t.name, file: t.file, status: this.s.results[`t:${t.id}`]?.status || 'not-run' }));
    return out;
  }
}
