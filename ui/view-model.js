/** Pure logic of the window: statuses, grouping and labels. No DOM, so it is unit tested. */

export const STATUS = {
  passed: 'Passed', failed: 'Failed', skipped: 'Skipped', 'not-run': 'Not run', error: 'Could not run', timeout: 'Timed out', cancelled: 'Cancelled',
};
export const SOURCE_LABEL = { 'existing-test': 'From the existing test', human: 'Your expectation', ai: 'AI hypothesis' };
export const MODE_LABEL = { real: 'REAL', mock: 'MOCKED', fake: 'FAKE', stub: 'STUBBED', unknown: 'UNCLEAR' };
export const VERDICT = {
  verified: ['ok', 'Verified: the preserved failing test now passes and no regression appeared.'],
  'still-failing': ['err', 'Not fixed: the preserved test still does not pass.'],
  regressions: ['err', 'The preserved test passes, but other tests fail or could not run.'],
  'test-changed': ['err', 'Not trustworthy: a test was changed without your authorization.'],
};

export const statusOf = (result) => {
  const key = result?.status in STATUS ? result.status : 'not-run';
  return { key, label: STATUS[key], stale: !!result?.stale };
};

export const canFix = (result) => ['failed', 'error', 'timeout'].includes(result?.status);

export function counts(tests) {
  const out = { passed: 0, failed: 0, skipped: 0, 'not-run': 0, other: 0, stale: 0 };
  for (const t of tests) {
    const s = statusOf(t.result);
    if (s.key in out) out[s.key] += 1; else out.other += 1;
    if (s.stale) out.stale += 1;
  }
  return out;
}

export function byFeature(state) {
  const groups = state.features.map((f) => ({ key: `g:${f.id}`, title: f.title, summary: f.summary, tests: state.tests.filter((t) => t.feature === f.id) }));
  const known = new Set(state.features.map((f) => f.id));
  const rest = state.tests.filter((t) => !known.has(t.feature));
  if (rest.length) groups.push({ key: 'g:', title: 'Other behaviour', summary: '', tests: rest });
  return groups.filter((g) => g.tests.length);
}

export function byFile(state) {
  const files = [...new Set(state.tests.map((t) => t.file))].sort();
  return files.map((f) => ({ key: `file:${f}`, title: f, summary: '', tests: state.tests.filter((t) => t.file === f).sort((a, b) => a.line - b.line) }));
}

/** What Doto offers first for the selection. Claude is called only when one is picked. */
export function dotoItems(selected, tests) {
  const out = [];
  const kind = selected.split(':')[0];
  const ask = (id, label, text) => out.push({ id, label, op: 'ask', data: { target: selected, text } });
  if (kind === 't') {
    const failed = tests.find((t) => `t:${t.id}` === selected)?.result?.status === 'failed';
    ask('why', 'Why do we have this test?', 'Why do we have this test? What would break unnoticed without it, and does it run the real implementation?');
    if (failed) ask('why-fail', 'Why does it fail?', 'Why does this test fail?');
    out.push({ id: 'vary', label: 'Try a variation of this test', op: 'experiment', data: { target: selected } });
  }
  if (kind === 'e') ask('why', 'What does this experiment show?', 'What does this experiment show, and why does it matter?');
  out.push({ id: 'gaps', label: 'What is not tested?', op: 'analyze', data: { target: selected, text: 'Which important scenarios are missing?' } });
  return out;
}

/** Is a request to Claude still open? It closes when what it asked for shows up. */
export function stillWaiting(req, state) {
  if (req.op === 'analyze') return state.findings.length <= req.findings;
  if (req.op === 'scope') return state.scope === req.scope && state.tests.length === req.tests;
  return !state.experiments.some((e) => !req.experiments.includes(e.id));
}

export const elapsed = (since, now) => {
  const s = Math.max(0, Math.round((now - since) / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
};

/** 'add', 'del', 'hunk', 'meta' or '' for one line of a unified diff. */
export function diffClass(line) {
  if (/^(\+\+\+|---) /.test(line)) return 'meta';
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'del';
  return '';
}

export const showValue = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
