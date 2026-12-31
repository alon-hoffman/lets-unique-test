import assert from 'node:assert/strict';
import { dotoItems, elapsed, stillWaiting } from '../ui/view-model.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { unifiedDiff } from '../agent/lib/diff.mjs';
import { buildArgv, cleanEnv, execute, matchCase } from '../agent/lib/execute.mjs';
import { fingerprint, isTestFile, removeSandbox, safePath, syncSandbox } from '../agent/lib/files.mjs';
import { paramsLiteral, validateExperiment, validateMap, validateParamValue } from '../agent/lib/model.mjs';
import { parseJestJson, parseJUnit, parseTap, parseUnittest } from '../agent/lib/reports.mjs';
import { byFeature, counts, diffClass, statusOf } from '../ui/view-model.js';
import { python } from '../demo/scenario.mjs';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lt-core-')));
const put = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };

test('JUnit: nested suites, failures, errors, skips, CDATA and entities', () => {
  const cases = parseJUnit(`<?xml version="1.0"?><testsuites><testsuite name="outer"><testsuite name="in">
    <testcase name="a &amp; b" time="0.002"/>
    <testcase name="f"><failure message="x &lt; 1"><![CDATA[trace <here>]]></failure></testcase>
    <testcase name="e"><error message="boom">at line</error></testcase>
    <testcase name="s"><skipped/></testcase></testsuite></testsuite></testsuites>`);
  assert.deepEqual(cases.map((c) => [c.name, c.status]), [['a & b', 'passed'], ['f', 'failed'], ['e', 'failed'], ['s', 'skipped']]);
  assert.equal(cases[0].suite, 'outer > in');
  assert.equal(cases[1].message, 'x < 1');
  assert.equal(cases[1].details, 'trace <here>');
  assert.throws(() => parseJUnit('Segmentation fault'));
});

test('TAP and Jest JSON', () => {
  assert.deepEqual(parseTap('TAP version 13\nok 1 - a\nnot ok 2 - b\nok 3 - c # SKIP later\n1..3').map((c) => c.status), ['passed', 'failed', 'skipped']);
  const jest = parseJestJson(JSON.stringify({ testResults: [{ assertionResults: [{ title: 't', ancestorTitles: ['S'], status: 'pending' }] }, { name: 'broken.js', status: 'failed', message: 'SyntaxError', assertionResults: [] }] }));
  assert.deepEqual(jest.map((c) => c.status), ['skipped', 'failed']);
  assert.throws(() => parseTap('command not found'));
});

test('unittest -v: docstrings, errors, skips', () => {
  const out = `test_a (tests.t.T.test_a) ... ok
test_b (tests.t.T.test_b)
With a docstring ... FAIL
test_c (tests.t.T.test_c) ... skipped 'no network'

======================================================================
FAIL: test_b (tests.t.T.test_b)
With a docstring
----------------------------------------------------------------------
Traceback (most recent call last):
  File "x", line 1
AssertionError: 1 != 2

----------------------------------------------------------------------
Ran 3 tests in 0.001s
`;
  const c = parseUnittest(out);
  assert.deepEqual(c.map((x) => [x.name, x.status]), [['test_a', 'passed'], ['test_b', 'failed'], ['test_c', 'skipped']]);
  assert.equal(c[1].message, 'AssertionError: 1 != 2');
});

test('a parameter value is data in the generated source, never code', () => {
  const nasty = '"); process.exit(1); //\n\\ ${x} #{y} é \u2028 \'\'\'';
  const literal = paramsLiteral([{ id: 'v', value: nasty }]);
  assert.match(literal, /^[\x20-\x7e]+$/);
  assert.doesNotMatch(literal, /[$#]/);
  assert.equal(JSON.parse(JSON.parse(literal)).v, nasty);                       // JavaScript and friends
  assert.equal(JSON.parse(new Function(`return ${literal}`)()).v, nasty);
  const py = python();
  if (py) assert.equal(execFileSync(py, ['-c', `import json\nprint(json.dumps(json.loads(${literal})["v"]))`], { encoding: 'utf8' }).trim().length > 0, true);
});

test('typed values are enforced', () => {
  const n = { label: 'n', type: 'number', min: 0, max: 10 };
  assert.equal(validateParamValue(n, '7'), 7);
  for (const bad of ['', 'x', 11, -1]) assert.throws(() => validateParamValue(n, bad));
  assert.throws(() => validateParamValue({ label: 's', type: 'select', options: ['a'] }, 'b'));
  assert.deepEqual(validateParamValue({ label: 'j', type: 'json' }, '{"a":1}'), { a: 1 });
});

test('paths stay inside the project and secrets are never touched', () => {
  const root = tmp();
  for (const bad of ['../x', '/etc/passwd', 'a/../../x', '.git/config', 'node_modules/a.js', '.env', 'config/.env.production']) assert.throws(() => safePath(root, bad), undefined, bad);
  assert.ok(safePath(root, '.env.example'));
  assert.ok(safePath(root, 'tests/new.test.js'));
});

test('the sandbox mirrors the tree, drops secrets, and removing it keeps linked dependencies', () => {
  const root = tmp();
  put(root, 'src/a.js', '1');
  put(root, 'node_modules/dep/index.js', 'dep');
  put(root, '.env', 'DATABASE_URL=prod');
  const box = path.join(tmp(), 'box');
  syncSandbox(root, box);
  assert.equal(fs.existsSync(path.join(box, '.env')), false);
  assert.equal(fs.readFileSync(path.join(box, 'node_modules/dep/index.js'), 'utf8'), 'dep');
  put(box, 'tests/experiment.js', 'x');
  const before = fingerprint(root);
  put(root, 'src/a.js', '22');
  assert.notEqual(fingerprint(root), before);
  syncSandbox(root, box);
  assert.equal(fs.existsSync(path.join(box, 'tests/experiment.js')), false, 'leftovers are pruned');
  assert.equal(fs.readFileSync(path.join(box, 'src/a.js'), 'utf8'), '22');
  removeSandbox(box);
  assert.equal(fs.existsSync(path.join(root, 'node_modules/dep/index.js')), true);
});

test('test files are recognised across ecosystems', () => {
  for (const f of ['tests/a.py', 'src/__tests__/a.ts', 'a.test.js', 'a.spec.ts', 'test_a.py', 'pkg/a_test.go', 'src/PayTest.java']) assert.ok(isTestFile(f), f);
  for (const f of ['src/checkout.js', 'src/latest.py', 'contest.ts']) assert.ok(!isTestFile(f), f);
});

test('risky environment variables are withheld unless the runner sets them', () => {
  const { env, removed } = cleanEnv({ PATH: 'p', DATABASE_URL: 'prod', STRIPE_API_KEY: 'k', GITHUB_TOKEN: 't' }, { DATABASE_URL: 'sqlite::memory:' });
  assert.equal(env.PATH, 'p');
  assert.equal(env.DATABASE_URL, 'sqlite::memory:');
  assert.equal(env.STRIPE_API_KEY, undefined);
  assert.equal(removed.length, 3);
});

const runner = (command, format = 'exit-code', extra = {}) => ({ id: 'r', name: 'r', command, one: [], all: [], cwd: '.', env: {}, report: { format }, timeoutMs: 20_000, ...extra });

test('execution reports missing tools, timeouts, cancellation and empty reports honestly', async () => {
  const dir = tmp();
  const go = (r, signal) => execute({ runner: r, sandbox: dir, workDir: path.join(dir, 'w'), signal });
  assert.equal((await go(runner(['definitely-not-installed-xyz']))).status, 'error');
  assert.equal((await go(runner(['node', '-e', 'setTimeout(()=>{}, 30000)'], 'exit-code', { timeoutMs: 1000 }))).status, 'timeout');
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 200);
  assert.equal((await go(runner(['node', '-e', 'setTimeout(()=>{}, 30000)']), stop.signal)).status, 'cancelled');
  assert.equal((await go(runner(['node', '-e', ''], 'junit'))).status, 'error', 'exit 0 without a report is not a pass');
  assert.equal((await go(runner(['node', '-e', 'console.log("TAP version 13\\n1..0")'], 'tap'))).status, 'error', 'no test ran');
  assert.equal((await go(runner(['node', '-e', 'console.log("ok 1 - a");process.exit(3)'], 'tap'))).status, 'error', 'passing cases with a failing exit');
});

test('placeholders are filled per test and never invented', () => {
  const r = runner(['t'], 'tap', { one: ['{file}', '{module}', '^{nameRegex}$'] });
  assert.deepEqual(buildArgv(r, { file: 'tests/test_a.py', name: 'a (b)' }, 'rep'), ['t', 'tests/test_a.py', 'tests.test_a', '^a \\(b\\)$']);
  assert.throws(() => buildArgv(runner(['t', '{file}']), null, 'rep'));
});

test('a result is never borrowed from another test with the same name', () => {
  const cases = [{ name: 'works', suite: 'a', classname: '', status: 'passed' }, { name: 'works', suite: 'b', classname: '', status: 'failed' }];
  assert.equal(matchCase(cases, { name: 'works', file: 'x.js' }, 2), null);
  assert.equal(matchCase(cases, { name: 'works', suite: 'b', file: 'x.js' }, 2).status, 'failed');
});

test('a map that does not match the files is rejected with every problem', () => {
  const root = tmp();
  put(root, 't/a.test.js', "test('real', () => {});\n");
  const map = { runners: [{ id: 'n', command: ['node'], report: { format: 'tap' } }], tests: [{ id: 'a', runner: 'n', name: 'imagined', file: 't/a.test.js', line: 1 }, { id: 'b', runner: 'n', name: 'real', file: 'gone.js' }] };
  assert.throws(() => validateMap(map, root), (e) => e.problems.length === 2);
  put(root, 't/each.test.js', "it.each(cases)('rejects %s', () => {});\n");
  assert.equal(validateMap({ runners: map.runners, tests: [{ id: 'c', runner: 'n', name: 'rejects zero', sourceName: 'rejects %s', file: 't/each.test.js' }] }, root).tests.length, 1);
  assert.throws(() => validateMap({ runners: [{ id: 'n', command: ['x'], cwd: '../..', report: { format: 'tap' } }] }, root));
});

test('an experiment cannot offer a control that does nothing, or overwrite a file', () => {
  const root = tmp();
  put(root, 'a.test.js', 'x');
  const map = { runners: [{ id: 'n' }], tests: [] };
  const spec = (extra) => ({ id: 'e', runner: 'n', file: 'b.test.js', name: 'n1', content: 'n1 __LETS_PARAMS__ amount', params: [{ id: 'amount', type: 'number', value: 1 }], ...extra });
  assert.equal(validateExperiment(spec(), { root, map }).params.length, 1);
  assert.throws(() => validateExperiment(spec({ params: [{ id: 'unused', type: 'number', value: 1 }] }), { root, map }), /never appears/);
  assert.throws(() => validateExperiment(spec({ content: 'n1 amount' }), { root, map }), /__LETS_PARAMS__/);
  assert.throws(() => validateExperiment(spec({ file: 'a.test.js' }), { root, map }), /already exists/);
});

test('unified diff', () => {
  assert.equal(unifiedDiff('a\nb\n', 'a\nb\n'), '');
  assert.equal(unifiedDiff('a\r\nb\r\n', 'a\nb\n'), '');
  const d = unifiedDiff('a\nb\nc\n', 'a\nB\nc\n', { from: 'x', to: 'y' });
  assert.match(d, /@@ -1,3 \+1,3 @@\n a\n-b\n\+B\n c/);
  assert.match(unifiedDiff('', 'n\n'), /@@ -0,0 \+1,1 @@\n\+n/);
});

test('window logic: statuses, counts and grouping', () => {
  assert.equal(statusOf(null).key, 'not-run');
  assert.equal(statusOf({ status: 'made-up' }).key, 'not-run');
  assert.equal(statusOf({ status: 'passed', stale: true }).stale, true);
  const tests = [{ feature: 'f', result: { status: 'passed' } }, { feature: 'zz' }];
  assert.equal(counts(tests)['not-run'], 1);
  assert.deepEqual(byFeature({ features: [{ id: 'f', title: 'F' }], tests }).map((g) => g.title), ['F', 'Other behaviour']);
  assert.deepEqual(['+a', '-b', '@@', '+++ y'].map(diffClass), ['add', 'del', 'hunk', 'meta']);
});

test('Doto offers "why this test" first for a selected test, and no test questions otherwise', () => {
  const tests = [{ id: 'a', result: { status: 'failed' } }, { id: 'b', result: null }];
  assert.deepEqual(dotoItems('t:b', tests).map((i) => i.id), ['why', 'vary', 'gaps']);
  assert.deepEqual(dotoItems('t:a', tests).map((i) => i.id), ['why', 'why-fail', 'vary', 'gaps']);
  assert.deepEqual(dotoItems('', tests).map((i) => i.id), ['gaps']);
});

test('a request to Claude stays pending until its result arrives; elapsed time reads plainly', () => {
  const req = { op: 'scenario', experiments: ['a'], findings: 0, scope: 's', tests: 1 };
  assert.equal(stillWaiting(req, { experiments: [{ id: 'a' }] }), true);
  assert.equal(stillWaiting(req, { experiments: [{ id: 'a' }, { id: 'b' }] }), false);
  assert.equal(stillWaiting({ ...req, op: 'analyze' }, { findings: [{}] }), false);
  assert.equal(elapsed(0, 12_300), '12 s');
  assert.equal(elapsed(0, 75_000), '1 min 15 s');
});
