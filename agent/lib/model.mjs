/**
 * The framework-independent representation, and the rules that keep it honest.
 *
 * A *test map* (scope, runners, features, tests, findings, pull request) and an
 * *experiment* (one generated test file plus typed parameters) are written by Claude.
 * Everything in them is a reading of the code, not a fact; execution results are the
 * only verified thing, and they come from execute.mjs alone.
 */
import fs from 'node:fs';
import { safePath, TestError } from './files.mjs';
import { FORMATS } from './reports.mjs';

export const PARAMS_SLOT = '__LETS_PARAMS__';
export const PARAM_GROUPS = ['input', 'config', 'expected', 'mock', 'dependency', 'failure', 'timeout', 'precondition'];
const PARAM_TYPES = ['number', 'text', 'boolean', 'select', 'json'];
const DEPENDENCY_MODES = ['real', 'mock', 'fake', 'stub', 'unknown'];

const str = (v, max = 600) => (typeof v === 'string' ? v.slice(0, max) : v === undefined || v === null ? '' : JSON.stringify(v).slice(0, max));
const list = (v, max = 40) => (Array.isArray(v) ? v.slice(0, max) : []);
const ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;

function needId(v, what, seen) {
  if (typeof v !== 'string' || !ID_RE.test(v)) throw new TestError('definition', `${what}: "id" must match ${ID_RE}`);
  if (seen?.has(v)) throw new TestError('definition', `${what}: duplicate id "${v}"`);
  seen?.add(v);
  return v;
}

const dependency = (d) => ({ name: str(d?.name, 120), mode: DEPENDENCY_MODES.includes(d?.mode) ? d.mode : 'unknown', how: str(d?.how, 300) });

export function validateRunner(r, seen) {
  const id = needId(r?.id, 'runner', seen);
  const argv = (a, key) => {
    if (a === undefined) return [];
    if (!Array.isArray(a) || a.some((x) => typeof x !== 'string')) throw new TestError('definition', `runner ${id}: "${key}" must be a list of arguments`);
    return a;
  };
  const command = argv(r.command, 'command');
  if (!command.length) throw new TestError('definition', `runner ${id}: "command" is required`);
  const format = r.report?.format;
  if (!(format in FORMATS)) throw new TestError('definition', `runner ${id}: report.format must be one of ${Object.keys(FORMATS).join(', ')}`);
  const cwd = str(r.cwd, 300);
  if (cwd && cwd !== '.' && (/^([a-z]:|[\\/])/i.test(cwd) || cwd.split(/[\\/]/).includes('..'))) throw new TestError('definition', `runner ${id}: cwd must stay inside the project`);
  const env = {};
  for (const [k, v] of Object.entries(r.env || {})) if (/^[A-Za-z_]\w*$/.test(k)) env[k] = String(v);
  return { id, name: str(r.name, 80) || id, command, one: argv(r.one, 'one'), all: argv(r.all, 'all'), cwd: cwd || '.', env, report: { format }, timeoutMs: Math.min(Math.max(Number(r.timeoutMs) || 120_000, 1000), 900_000) };
}

/** Validate a test map against the real files. Problems are collected, not fixed silently. */
export function validateMap(map, root) {
  if (!map || typeof map !== 'object') throw new TestError('definition', 'the test map must be a JSON object');
  const problems = [];
  const collect = (fn) => { try { return fn(); } catch (e) { problems.push(e.message); return null; } };
  const runnerIds = new Set();
  const runners = list(map.runners, 12).map((r) => collect(() => validateRunner(r, runnerIds))).filter(Boolean);
  const testIds = new Set();
  const features = list(map.features, 200).map((f) => collect(() => ({ id: needId(f?.id, 'feature'), title: str(f.title, 160), summary: str(f.summary) }))).filter(Boolean);
  const tests = list(map.tests, 600).map((t) => collect(() => {
    const id = needId(t?.id, 'test', testIds);
    if (!runnerIds.has(t.runner)) throw new TestError('definition', `test ${id}: unknown runner "${t.runner}"`);
    const file = safePath(root, t.file);
    let source;
    try { source = fs.readFileSync(file, 'utf8').split('\n'); } catch { throw new TestError('definition', `test ${id}: ${t.file} does not exist`); }
    const line = Number(t.line) || 1;
    const endLine = Number(t.endLine) || Math.min(line + 40, source.length);
    if (line < 1 || line > source.length || endLine < line) throw new TestError('definition', `test ${id}: lines ${line}-${endLine} are not in ${t.file}`);
    if (!t.name) throw new TestError('definition', `test ${id}: "name" (as the framework reports it) is required`);
    // a parameterised test is reported under a filled-in name: then its title as written must be in the file
    const written = t.sourceName || t.name;
    if (!source.join('\n').includes(written)) throw new TestError('definition', `test ${id}: "${written}" does not appear in ${t.file}`);
    return {
      id, runner: t.runner, feature: str(t.feature, 64), name: str(t.name, 300), suite: str(t.suite, 200), file: t.file.replace(/\\/g, '/'), line, endLine,
      description: str(t.description), behavior: str(t.behavior), preconditions: list(t.preconditions).map((x) => str(x, 300)),
      inputs: list(t.inputs).map((x) => ({ label: str(x?.label, 120), value: str(x?.value, 300) })),
      expected: list(t.expected).map((x) => str(x, 300)), dependencies: list(t.dependencies).map(dependency),
    };
  })).filter(Boolean);
  if (problems.length) throw new TestError('definition', `the test map does not match the project (${problems.length} problem(s))`, problems);
  return {
    scope: str(map.scope, 200), title: str(map.title, 100) || "Let's Test", request: str(map.request, 400), runners, features, tests,
    findings: list(map.findings, 100).map((f, i) => normalizeFinding(f, i)),
    pr: map.pr ? { base: str(map.pr.base, 120), changes: list(map.pr.changes, 200).map((c) => ({ file: str(c?.file, 300), summary: str(c?.summary), covered: ['yes', 'no', 'unclear'].includes(c?.covered) ? c.covered : 'unclear', tests: list(c?.tests).map((x) => str(x, 64)), scenario: str(c?.scenario, 400) })) } : null,
  };
}

/** A finding is "suspected" until it points at a run that really happened (checked by the session). */
export function normalizeFinding(f, i) {
  return {
    id: ID_RE.test(f?.id) ? f.id : `f${i + 1}`, kind: str(f?.kind, 60), title: str(f?.title, 200), detail: str(f?.detail, 1200),
    tests: list(f?.tests).map((x) => str(x, 64)), refs: list(f?.refs, 12).map((r) => str(r, 200)), scenario: str(f?.scenario, 400), evidenceRun: str(f?.evidenceRun, 64),
  };
}

export function validateParamValue(p, value) {
  const bad = (why) => { throw new TestError('value', `${p.label}: ${why}`); };
  if (p.type === 'number') {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (typeof n !== 'number' || !Number.isFinite(n)) bad('needs a number');
    if (p.min !== undefined && n < p.min) bad(`must be at least ${p.min}`);
    if (p.max !== undefined && n > p.max) bad(`must be at most ${p.max}`);
    return n;
  }
  if (p.type === 'boolean') return typeof value === 'boolean' ? value : bad('needs true or false');
  if (p.type === 'select') return p.options.includes(value) ? value : bad(`must be one of ${p.options.join(', ')}`);
  if (p.type === 'text') return typeof value === 'string' && value.length <= 4000 ? value : bad('needs text');
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return bad('needs valid JSON'); }
}

export function validateExperiment(spec, { root, map }) {
  const id = needId(spec?.id, 'experiment');
  const fail = (m) => { throw new TestError('definition', `experiment ${id}: ${m}`); };
  if (!map.runners.some((r) => r.id === spec.runner)) fail(`unknown runner "${spec.runner}"`);
  const base = spec.testId ? map.tests.find((t) => t.id === spec.testId) || fail(`unknown test "${spec.testId}"`) : null;
  const file = String(spec.file || '').replace(/\\/g, '/');
  if (fs.existsSync(safePath(root, file))) fail(`${file} already exists; an experiment is always a new file`);
  if (typeof spec.content !== 'string' || !spec.content.trim() || spec.content.length > 200_000) fail('"content" (the generated test source) is required');
  if (!spec.name || !spec.content.includes(spec.name)) fail('"name" must be the test name as written in "content"');
  const seen = new Set();
  const params = list(spec.params, 60).map((p) => {
    const pid = needId(p?.id, `experiment ${id} parameter`, seen);
    if (!PARAM_TYPES.includes(p.type)) fail(`parameter ${pid}: type must be one of ${PARAM_TYPES.join(', ')}`);
    const out = { id: pid, label: str(p.label, 120) || pid, group: PARAM_GROUPS.includes(p.group) ? p.group : 'input', type: p.type, help: str(p.help, 300), options: list(p.options, 30), min: typeof p.min === 'number' ? p.min : undefined, max: typeof p.max === 'number' ? p.max : undefined };
    if (p.type === 'select' && !out.options.length) fail(`parameter ${pid}: select needs "options"`);
    out.default = validateParamValue(out, p.value);
    out.value = out.default;
    if (!spec.content.includes(pid)) fail(`parameter ${pid} never appears in "content", so editing it would do nothing`);
    return out;
  });
  if (params.length && !spec.content.includes(PARAMS_SLOT)) fail(`"content" must read its parameters from ${PARAMS_SLOT}`);
  return {
    id, testId: base?.id || '', runner: spec.runner, file, name: str(spec.name, 300), suite: str(spec.suite, 200), content: spec.content,
    title: str(spec.title, 160) || id, summary: str(spec.summary), scenario: str(spec.scenario, 600), params,
    dependencies: list(spec.dependencies).map(dependency),
    expectations: list(spec.expectations).map((e) => ({ text: str(e?.text, 400), source: ['existing-test', 'human', 'ai'].includes(e?.source) ? e.source : 'ai' })),
  };
}

/**
 * The parameters as one string literal that is valid and inert in JS, TS, Python, Java,
 * Kotlin, C#, Go, Ruby and PHP: the JSON inside is pure ASCII with `$`, `#` and `{`-style
 * interpolation starters escaped, so no value can ever become code.
 */
export function paramsLiteral(params) {
  const values = Object.fromEntries(params.map((p) => [p.id, p.value]));
  const inner = JSON.stringify(values).replace(/[$#\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return JSON.stringify(inner);
}

/** The exact source that runs, and that Save writes. */
export const renderExperiment = (e) => e.content.split(PARAMS_SLOT).join(paramsLiteral(e.params));
