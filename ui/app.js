/**
 * Let's Test window. Everything shown comes from the agent's `test.state`; every
 * action is a `test.*` event. Text from the project is only ever set as textContent.
 */
import { Lets } from '/sdk/lets-client.js';
import { Shell } from '/sdk/lets-shell.js';
import { byFeature, byFile, canFix, counts, diffClass, dotoItems, elapsed, MODE_LABEL, showValue, SOURCE_LABEL, statusOf, stillWaiting, VERDICT } from './view-model.js';

const lets = Lets.connect({ unique: 'test', version: '0.1.0', caps: ['entity', 'chat', 'components'] });
const $ = (id) => document.getElementById(id);

let state = null;
let tab = 'behaviour';
let selected = '';
let detail = null;                               // {what, kind, id, title, text}
const closed = new Set();
let run = null;                                  // {key, at, cancelling}: shown from the press, before the agent says so
let waiting = [];                                // requests Claude has not delivered yet

const shell = Shell.mount(lets, {
  root: document.body,
  context: () => ({ selection: selected, scope: state?.scope }),
  quickSuggestions: () => dotoItems(selected, state?.tests || []).map((i) => ({ id: i.id, label: i.label, hint: 'Asks Claude', run: () => toClaude(i.op, i.data) })),
});

function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false) continue;
    if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v; else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) n.append(c);
  return n;
}
const btn = (label, onclick, extra = {}) => el('button', { type: 'button', class: `lets-btn lets-btn-sm ${extra.class || ''}`, onclick, disabled: extra.disabled, title: extra.title }, label);
const send = (op, data = {}) => lets.emitNow(`test.${op}`, data);

function toClaude(op, data) {
  // already answered: show it instead of calling the model again
  const had = op === 'ask' && state?.answers?.[data.target || ''];
  if (had && had.text && had.question === data.text) return showAnswer();
  send(op, data);
  if (REQUEST[op] && state) {
    waiting.push({ op, text: data.text || '', at: Date.now(), experiments: state.experiments.map((e) => e.id), findings: state.findings.length, scope: state.scope, tests: state.tests.length });
    render();
  }
  const away = !shell.listening;
  $('away').hidden = !away;
  const waits = 'Claude is not listening right now, so this waits. Send any message in Claude Code to pick it up.';
  if (away) $('away').textContent = waits;
  shell.entity.say(away ? { text: waits, mood: 'sleepy', ttl: 10_000 } : { text: 'Asked Claude.', mood: 'thinking' });
}

function select(key) {
  selected = key;
  detail = null;
  send('select', { target: key });
  render();
}
const show = (what, target) => send('show', { what, target });

// ---- progress: every slow action shows that it is working --------------------------

const busy = () => !!(run || state?.running);
const isRunning = (key) => busy() && !!run?.keys.includes(key);
const clock = (since) => el('span', { 'data-since': since }, elapsed(since, Date.now()));
const spinner = () => el('span', { class: 'spin', 'aria-hidden': 'true' });
const working = (text, since) => el('span', { class: 'working' }, spinner(), `${text} · `, clock(since));
setInterval(() => { for (const n of document.querySelectorAll('[data-since]')) n.textContent = elapsed(Number(n.dataset.since), Date.now()); }, 1000);

function startRun(data, keys) {
  if (busy()) return;
  run = { keys, at: Date.now(), cancelling: false, confirmed: false };
  send('run', data);
  render();
  // the agent never confirmed (it refused or is gone): stop claiming that something runs
  const mine = run;
  setTimeout(() => { if (run === mine && !mine.confirmed && !state?.running) { run = null; render(); } }, 15_000);
}
const runTestIds = (ids) => startRun({ ids }, ids.map((i) => `t:${i}`));
const runExperiment = (id) => startRun({ experiment: id }, [`e:${id}`]);
function cancelRun() { if (run) run.cancelling = true; send('cancel'); render(); }

const REQUEST = { experiment: 'Claude is preparing a variation', scenario: 'Claude is building your scenario', analyze: 'Claude is looking for weak or missing tests', scope: 'Claude is widening the tests' };

function progressBar() {
  const rows = [];
  if (busy()) {
    const since = state.running?.started || run.at;
    rows.push(el('div', { class: 'progress' },
      working(run?.cancelling ? 'Cancelling' : `Running ${state.running?.label || (run.keys.length === 1 ? '' : `${run.keys.length} tests`)}`.trim(), since),
      el('small', { class: 'dim' }, 'In a copy of your project. A first run can take a minute.'),
      btn('Cancel', cancelRun, { disabled: run?.cancelling })));
  }
  for (const w of waiting) {
    rows.push(el('div', { class: 'progress' },
      shell.listening ? working(REQUEST[w.op], w.at) : el('span', { class: 'working' }, 'Waiting for Claude: send any message in Claude Code.'),
      w.text && el('small', { class: 'dim' }, `“${w.text.slice(0, 120)}”`),
      btn('Hide', () => { waiting = waiting.filter((x) => x !== w); render(); })));
  }
  return rows;
}

// ---- small parts ------------------------------------------------------------------

function pill(result, key) {
  if (key && isRunning(key)) return el('span', { class: 'pill', 'data-s': 'running' }, spinner(), 'Running');
  const s = statusOf(result);
  return el('span', { class: 'pill', 'data-s': s.key }, s.label, s.stale && el('em', { title: 'The code or the values changed after this run' }, ' · stale'));
}
const aiTag = () => el('span', { class: 'tag ai', title: 'Claude’s reading of the code, not a verified fact' }, 'AI reading');
const verifiedTag = () => el('span', { class: 'tag run', title: 'Produced by the test framework running real code' }, 'From execution');
const section = (title, tag, ...kids) => el('section', { class: 'card' }, el('h3', {}, title, tag), ...kids);
const bullets = (items) => el('ul', {}, items.map((x) => el('li', {}, x)));

function codeView() {
  if (!detail) return null;
  const isDiff = detail.what === 'diff' || detail.what === 'fix-diff';
  const lines = detail.text.split('\n');
  return el('section', { class: 'card code' },
    el('h3', {}, detail.title, btn('Close', () => { detail = null; render(); })),
    el('pre', {}, lines.map((l, i) => el('div', { class: isDiff ? diffClass(l) : '' }, detail.start !== undefined && el('span', { class: 'ln' }, String(detail.start + i)), l || ' '))));
}

function dependencies(list) {
  return el('ul', { class: 'deps' }, list.map((d) => el('li', {}, el('span', { class: 'mode', 'data-m': d.mode }, MODE_LABEL[d.mode] || d.mode), el('b', {}, d.name), d.how && el('span', { class: 'dim' }, ` ${d.how}`))));
}

const runningCard = () => section('Latest result', null, el('p', {}, working(run.cancelling ? 'Cancelling' : 'Running now', state.running?.started || run.at)));

function resultCard(result) {
  if (!result) return section('Latest result', null, el('p', { class: 'dim' }, 'Not executed in this session.'));
  return section('Latest result', verifiedTag(),
    el('p', {}, pill(result), ` ${result.ms ?? 0} ms · ${new Date(result.at).toLocaleTimeString()}`),
    result.stale && el('p', { class: 'lt-banner warn' }, 'Stale: the code or the values changed after this run. Run again.'),
    result.reason && el('p', { class: 'lt-banner warn' }, result.reason),
    result.message && el('pre', { class: 'msg' }, result.message),
    result.details && el('details', {}, el('summary', {}, 'Failure details'), el('pre', {}, result.details)),
    el('details', {}, el('summary', {}, 'What actually ran'),
      el('p', { class: 'mono' }, result.command || ''),
      el('p', { class: 'dim' }, `In an isolated copy of your working tree, exit ${result.exit ?? 'none'}.`),
      result.removedEnv?.length > 0 && el('p', { class: 'dim' }, `Hidden from the test: ${result.removedEnv.join(', ')}`)));
}

function answerCard(key) {
  const a = state.answers?.[key];
  if (!a) return null;
  return el('section', { class: 'card answer', id: 'answer' },
    el('h3', {}, a.question ? a.question.split('?')[0] + '?' : 'Answer', a.text && aiTag()),
    a.text ? el('p', { class: 'said' }, a.text)
      : el('p', { class: 'dim' }, shell.listening ? [spinner(), 'Claude is answering… it will appear here.'] : 'Waiting for Claude. Send any message in Claude Code and the answer will appear here.'));
}
const showAnswer = () => document.getElementById('answer')?.scrollIntoView({ block: 'nearest' });

// ---- detail views -----------------------------------------------------------------

function testDetail(t) {
  const mine = state.experiments.filter((e) => e.testId === t.id);
  const target = `t:${t.id}`;
  return [
    el('p', { class: 'dim fine' }, 'Click Doto to ask why this test exists, or to try a variation of it.'),
    el('div', { class: 'head' }, el('span', { class: 'tag original' }, 'Original test'), pill(t.result), t.fileChanged && el('span', { class: 'tag warn' }, 'file changed this session')),
    el('h2', {}, t.description || t.name),
    el('p', { class: 'mono dim' }, `${t.name} · ${t.file}:${t.line}`),
    answerCard(target),
    el('div', { class: 'row' },
      btn(isRunning(target) ? working('Running', state.running?.started || run.at) : 'Run', () => runTestIds([t.id]), { class: 'lets-btn-primary', disabled: busy() }),
      btn('Source', () => show('source', target)),
      t.result?.hasOutput && btn('Output', () => show('output', target)),
      canFix(t.result) && btn('Fix this issue', () => confirmFix(target), { class: 'fix' })),
    codeView(),
    isRunning(target) ? runningCard() : resultCard(t.result),
    t.behavior && section('Behaviour verified', aiTag(), el('p', {}, t.behavior)),
    t.preconditions.length > 0 && section('Preconditions', aiTag(), bullets(t.preconditions)),
    t.inputs.length > 0 && section('Inputs', aiTag(), bullets(t.inputs.map((i) => `${i.label}: ${i.value}`))),
    t.expected.length > 0 && section('Expected by the existing test', aiTag(), bullets(t.expected)),
    t.dependencies.length > 0 && section('Dependencies', aiTag(), dependencies(t.dependencies)),
    mine.length > 0 && section('Experiments on this test', null, mine.map((e) => el('button', { type: 'button', class: 'link', onclick: () => select(`e:${e.id}`) }, e.title))),
  ];
}

function paramControl(e, p) {
  const id = `p-${e.id}-${p.id}`;
  const set = (value) => send('param', { experiment: e.id, id: p.id, value });
  const common = { id, disabled: !!e.saved };
  if (p.type === 'boolean') return el('input', { ...common, type: 'checkbox', checked: p.value, onchange: (ev) => set(ev.target.checked) });
  if (p.type === 'select') {
    const s = el('select', { ...common, onchange: (ev) => set(p.options[ev.target.selectedIndex]) }, p.options.map((o) => el('option', {}, showValue(o))));
    s.selectedIndex = p.options.indexOf(p.value);
    return s;
  }
  if (p.type === 'json') return el('textarea', { ...common, rows: 3, onchange: (ev) => set(ev.target.value) }, JSON.stringify(p.value, null, 2));
  return el('input', { ...common, type: p.type === 'number' ? 'number' : 'text', value: String(p.value), step: 'any', min: p.min, max: p.max, onchange: (ev) => set(ev.target.value) });
}

function experimentDetail(e) {
  const target = `e:${e.id}`;
  const base = state.tests.find((t) => t.id === e.testId);
  const groups = [...new Set(e.params.map((p) => p.group))];
  const r = e.result;
  const expectation = el('input', { type: 'text', maxlength: 400, placeholder: 'What do you expect to happen?', 'aria-label': 'Your expectation', id: `x-${e.id}` });
  return [
    el('div', { class: 'head' }, e.saved ? el('span', { class: 'tag saved' }, `Saved: ${e.saved.file}`) : el('span', { class: 'tag exp' }, 'Experiment · not in your repository'), pill(r)),
    el('h2', {}, e.title),
    answerCard(target),
    e.scenario && el('p', {}, `Scenario: ${e.scenario}`),
    el('p', { class: 'dim' }, e.summary),
    base && el('button', { type: 'button', class: 'link', onclick: () => select(`t:${base.id}`) }, `Based on: ${base.name}`),
    el('div', { class: 'row' },
      btn(isRunning(target) ? working('Running', state.running?.started || run.at) : 'Run experiment', () => runExperiment(e.id), { class: 'lets-btn-primary', disabled: busy() }),
      !e.saved && btn('Reset values', () => send('reset', { experiment: e.id }), { disabled: !e.changed }),
      btn('Code', () => show('source', target)),
      btn('Diff', () => show('diff', target)),
      r?.hasOutput && btn('Output', () => show('output', target)),
      !e.saved && btn('Save as test…', () => { if (confirm(`Create ${e.file} in your repository with the current values? Nothing existing is overwritten.`)) send('save', { experiment: e.id }); }, { class: 'save' }),
      btn(e.saved ? 'Remove from list' : 'Discard', () => { send('discard', { experiment: e.id }); select(''); }),
      canFix(r) && btn('Fix this issue', () => confirmFix(target), { class: 'fix' })),
    codeView(),
    section('Values', null, e.params.length === 0 && el('p', { class: 'dim' }, 'This experiment has no editable values.'),
      groups.map((g) => el('fieldset', {}, el('legend', {}, g), e.params.filter((p) => p.group === g).map((p) => el('label', { class: 'param', for: `p-${e.id}-${p.id}` },
        el('span', {}, p.label, p.help && el('small', { class: 'dim' }, p.help)), paramControl(e, p),
        JSON.stringify(p.value) !== JSON.stringify(p.default) && el('small', { class: 'changed' }, `was ${showValue(p.default)}`))))),
      !e.saved && el('p', { class: 'dim' }, 'Need something these controls cannot change? ', el('button', { type: 'button', class: 'link', onclick: () => toClaude('experiment', { target, text: 'I need a new variation of this experiment.' }) }, 'Ask for a new variation'))),
    section('Expectations', null,
      el('ul', {}, e.expectations.map((x) => el('li', {}, el('span', { class: 'tag', 'data-src': x.source }, SOURCE_LABEL[x.source]), x.text, x.afterResult && el('em', { class: 'dim' }, ' (written after a result)')))),
      !e.saved && el('form', { class: 'row', onsubmit: (ev) => { ev.preventDefault(); if (expectation.value.trim()) send('expect', { experiment: e.id, text: expectation.value }); } }, expectation, el('button', { type: 'submit', class: 'lets-btn lets-btn-sm' }, 'Set mine')),
      el('p', { class: 'dim fine' }, 'Pass or fail comes from the assertions in the code. Sentences here are for you to compare with what happened.')),
    isRunning(target) ? runningCard() : resultCard(r),
    !isRunning(target) && r?.values && section('Values used in that run', verifiedTag(), el('ul', {}, Object.entries(r.values).map(([k, v]) => el('li', {}, `${k} = ${showValue(v)} `, el('span', { class: 'tag', 'data-a': r.applied?.[k] }, r.applied?.[k] === 'confirmed' ? 'confirmed by the test' : r.applied?.[k] === 'different' ? 'test reported another value' : 'not confirmed by the test'))))),
    !isRunning(target) && r?.observed && section('Observed behaviour', verifiedTag(), el('pre', {}, JSON.stringify(r.observed, null, 2))),
    e.dependencies.length > 0 && section('Dependencies', aiTag(), dependencies(e.dependencies)),
  ];
}

function findingDetail(f) {
  return [
    el('div', { class: 'head' }, el('span', { class: 'tag', 'data-f': f.status }, f.status === 'confirmed' ? 'Backed by a run' : 'Suspected'), el('span', { class: 'tag' }, f.kind)),
    el('h2', {}, f.title),
    answerCard(`f:${f.id}`),
    el('p', {}, f.detail), aiTag(),
    f.refs.length > 0 && section('Look at', null, bullets(f.refs)),
    el('div', { class: 'row' },
      f.scenario && btn('Turn into an experiment', () => toClaude('scenario', { text: f.scenario, target: `f:${f.id}` }), { class: 'lets-btn-primary' }),
      btn('Ask about it', () => $('ask').focus())),
    f.tests.length > 0 && section('Related tests', null, f.tests.map((id) => state.tests.find((t) => t.id === id)).filter(Boolean).map((t) => el('button', { type: 'button', class: 'link', onclick: () => select(`t:${t.id}`) }, t.name))),
  ];
}

function confirmFix(target) {
  if (confirm('Authorize Claude to change production code to fix this? The failing test is preserved and may not be altered.')) send('fix', { target });
}

function fixPanel() {
  const f = state.fix;
  if (!f) return null;
  const [tone, text] = VERDICT[f.verdict] || ['warn', f.status === 'authorized' ? 'You authorized a fix. Claude is working on production code.' : f.status === 'verifying' ? 'Running the preserved test and regressions…' : 'The fix was undone.'];
  const v = f.verification;
  return el('section', { class: 'card fixbox' },
    el('h3', {}, `Code change: ${f.title}`),
    el('p', { class: `lt-banner ${tone}` }, text),
    el('p', { class: 'dim' }, `Before: ${f.evidence.status} ${f.evidence.message}`),
    f.summary && el('p', {}, f.summary, ' ', aiTag()),
    v && el('ul', {}, el('li', {}, `Preserved failing test: ${v.target.status}`), v.regressions.map((r) => el('li', {}, `${r.runner}: ${r.passed}/${r.total} passed (${r.status})`, r.newlyFailing.length > 0 && ` · newly failing: ${r.newlyFailing.join(', ')}`, r.failedBefore.length > 0 && ` · already failing before: ${r.failedBefore.join(', ')}`))),
    f.diffs.length > 0 && el('ul', {}, f.diffs.map((d) => el('li', {}, el('span', { class: `tag ${d.kind === 'test' ? (d.violation ? 'err' : 'warn') : 'exp'}` }, d.violation ? 'test altered without permission' : d.kind === 'test' ? (d.added ? 'new test file' : 'test (you allowed)') : 'production'), d.file))),
    el('div', { class: 'row' },
      f.diffs.length > 0 && btn('Show diff', () => show('fix-diff', `x:${f.id}`)),
      f.status === 'done' && f.diffs.length > 0 && btn('Undo this fix', () => { if (confirm('Put the files this fix changed back as they were?')) send('fix_undo'); }),
      f.status !== 'verifying' && btn('Dismiss', () => send('fix_dismiss'))),
    detail?.what === 'fix-diff' && codeView());
}

// ---- lists ------------------------------------------------------------------------

const item = (key, title, sub, side) => el('button', { type: 'button', class: 'item', 'aria-current': key === selected ? 'true' : false, onclick: () => select(key) }, el('span', {}, title, sub && el('small', {}, sub)), side);

function testGroups(groups) {
  return groups.map((g) => el('details', { class: 'group', open: !closed.has(g.key), ontoggle: (ev) => { if (ev.target.open) closed.delete(g.key); else closed.add(g.key); } },
    el('summary', { title: g.summary }, g.title, el('small', {}, ` ${g.tests.filter((t) => t.result?.status === 'passed').length}/${g.tests.length}`)),
    el('div', { class: 'row' }, btn('Run group', () => runTestIds(g.tests.map((t) => t.id)), { disabled: busy() }), g.key.startsWith('g:') && g.key !== 'g:' && btn('Ask', () => { select(g.key); $('ask').focus(); })),
    g.tests.map((t) => item(`t:${t.id}`, t.description || t.name, tab === 'files' ? `line ${t.line}` : '', pill(t.result, `t:${t.id}`)))));
}

const TABS = [['behaviour', 'Behaviours'], ['files', 'Files'], ['experiments', 'Experiments'], ['findings', 'Findings'], ['pr', 'Pull request']];

function listFor() {
  if (tab === 'files') return testGroups(byFile(state));
  if (tab === 'experiments') return state.experiments.length ? state.experiments.map((e) => item(`e:${e.id}`, e.title, e.saved ? 'saved' : 'experiment', pill(e.result, `e:${e.id}`))) : [el('p', { class: 'dim' }, 'No experiments yet. Pick a test and ask Doto for a variation, or describe a scenario below.')];
  if (tab === 'findings') return [btn('Look for weak or missing tests', () => toClaude('analyze', { text: 'Find weak or missing tests.', target: selected })), ...state.findings.map((f) => item(`f:${f.id}`, f.title, f.kind, el('span', { class: 'tag', 'data-f': f.status }, f.status === 'confirmed' ? 'run-backed' : 'suspected')))];
  if (tab === 'pr') {
    if (!state.pr) return [el('p', { class: 'dim' }, 'No pull request in scope. Ask: “Let’s Test the new tests in this pull request”.')];
    return [el('p', { class: 'dim' }, `Changes against ${state.pr.base}. “Covered” is Claude’s reading, not measured coverage.`), ...state.pr.changes.map((c) => el('div', { class: 'card' },
      el('p', {}, el('span', { class: 'tag', 'data-c': c.covered }, c.covered === 'yes' ? 'appears covered' : c.covered === 'no' ? 'no test found' : 'unclear'), el('b', { class: 'mono' }, c.file)),
      el('p', {}, c.summary),
      el('div', { class: 'row' }, c.tests.map((id) => state.tests.find((t) => t.id === id)).filter(Boolean).map((t) => el('button', { type: 'button', class: 'link', onclick: () => select(`t:${t.id}`) }, t.name)),
        c.scenario && btn('Experiment', () => toClaude('scenario', { text: c.scenario, target: 'p:' })),
        btn('Ask', () => { select('p:'); $('ask').value = `About ${c.file}: `; $('ask').focus(); }))))];
  }
  return state.tests.length ? testGroups(byFeature(state)) : [el('p', { class: 'dim' }, 'No tests in scope yet. A scenario below still works.')];
}

function detailFor() {
  const [kind, id] = selected.split(':');
  const found = kind === 't' ? state.tests.find((t) => t.id === id) : kind === 'e' ? state.experiments.find((e) => e.id === id) : kind === 'f' ? state.findings.find((f) => f.id === id) : null;
  if (!found) return [answerCard(selected), el('p', { class: 'dim' }, 'Select a test, an experiment or a finding.')];
  return kind === 't' ? testDetail(found) : kind === 'e' ? experimentDetail(found) : findingDetail(found);
}

function banners() {
  const out = [];
  for (const r of state.runners.filter((x) => !x.allowed)) {
    out.push(el('div', { class: 'lt-banner warn' }, el('p', {}, `To run ${r.name} tests, Let’s Test will execute this on your machine, in a copy of the project:`), el('p', { class: 'mono' }, r.command, r.one && ` (single test: ${r.one})`), btn('Allow this command', () => send('allow', { runner: r.id }), { class: 'lets-btn-primary' })));
  }
  for (const c of state.changes) {
    out.push(el('div', { class: 'lt-banner err' }, el('p', {}, `Claude asks to change a TEST: ${c.file}`), el('p', {}, c.reason), el('div', { class: 'row' }, btn('Allow this test change', () => send('change_decision', { id: c.id, allow: true })), btn('Deny', () => send('change_decision', { id: c.id, allow: false })))));
  }
  const { production, tests } = state.modified;
  if (production.length || tests.length) out.push(el('p', { class: 'lt-banner' }, `Changed since this session opened · production: ${production.join(', ') || 'none'} · tests: ${tests.join(', ') || 'none'}`));
  return out;
}

function render() {
  if (!state) return;
  const focus = document.activeElement?.id;
  const scroll = scrollY;
  $('title').textContent = state.title;
  $('scope').textContent = state.scope ? `${state.project} · ${state.scope}` : 'Ask Claude what to test.';
  const c = counts(state.tests);
  $('counts').textContent = state.running ? `Running: ${state.running.label}…` : `${c.passed} passed · ${c.failed} failed · ${c.skipped} skipped · ${c['not-run']} not run${c.other ? ` · ${c.other} could not finish` : ''}${c.stale ? ` · ${c.stale} stale` : ''}`;
  $('runAll').disabled = busy() || !state.tests.length;
  $('progress').replaceChildren(...progressBar());
  $('banners').replaceChildren(...banners());
  const n = { experiments: state.experiments.length, findings: state.findings.length, pr: state.pr?.changes.length };
  $('tabs').replaceChildren(...TABS.map(([k, label]) => el('button', { type: 'button', 'aria-pressed': String(tab === k), onclick: () => { tab = k; render(); } }, n[k] ? `${label} (${n[k]})` : label)));
  $('list').replaceChildren(...listFor().flat().filter(Boolean));
  $('detail').replaceChildren(...[fixPanel(), ...detailFor()].flat().filter(Boolean));
  if (focus) document.getElementById(focus)?.focus({ preventScroll: true });
  scrollTo(0, scroll);
}

// ---- messages ---------------------------------------------------------------------

let lastState = '';
lets.on('test.state', (d) => {
  $('agent').dataset.state = 'on';
  $('agent').textContent = 'agent online';
  if (!d?.tests) return;                        // nothing opened for this window yet
  const json = JSON.stringify(d);
  if (json === lastState) return;
  lastState = json;
  const first = !state;
  const newExperiment = state && d.experiments.find((e) => !state.experiments.some((x) => x.id === e.id));
  const answered = Object.keys(d.answers || {}).find((k) => d.answers[k].text && d.answers[k].text !== state?.answers?.[k]?.text);
  const asked = Object.keys(d.answers || {}).find((k) => !d.answers[k].text && !state?.answers?.[k]);
  const known = !!state;
  state = d;
  if (run) {
    if (state.running) run.confirmed = true;
    else if (run.confirmed || run.keys.some((k) => { const [kind, id] = k.split(':'); return (kind === 't' ? d.tests : d.experiments).find((x) => x.id === id)?.result?.at >= run.at; })) run = null;
  }
  waiting = waiting.filter((w) => stillWaiting(w, d));
  if (first) selected = d.selection || (d.tests[0] ? `t:${d.tests[0].id}` : '');
  if (newExperiment) { selected = `e:${newExperiment.id}`; tab = 'experiments'; detail = null; shell.entity.react('nod'); }
  render();
  if (known && (answered ?? asked) === selected) showAnswer();
  else if (known && answered !== undefined) shell.toast(`Answered: ${d.tests.find((t) => `t:${t.id}` === answered)?.description || 'your question'}`, 'ok', 6000);
});
lets.on('test.detail', (d) => { detail = d; render(); });
lets.on('test.notice', (d) => {
  if (d.level !== 'ok' && run && !state?.running) { run = null; render(); }
  const n = $('notice');
  n.textContent = d.message;
  n.className = `lt-banner ${d.level === 'error' ? 'err' : d.level}`;
  n.hidden = false;
  shell.toast(d.message, d.level, 6000);
  setTimeout(() => { n.hidden = true; }, 12_000);
});
// the client runs this before the shell's `session.*` handler, so redraw after it has updated shell.listening
lets.on('session.listening', (d) => { if (d?.on) $('away').hidden = true; if (waiting.length) queueMicrotask(render); });

$('runAll').addEventListener('click', () => startRun({}, state.tests.map((t) => `t:${t.id}`)));
$('scenarioForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const text = $('scenario').value.trim();
  if (!text) return;
  toClaude('scenario', { text, expected: $('expected').value.trim(), target: selected });
  $('scenario').value = '';
  $('expected').value = '';
});
$('askForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const text = $('ask').value.trim();
  if (!text) return;
  toClaude('ask', { text, target: selected });
  $('ask').value = '';
});
$('widen').addEventListener('click', () => {
  const text = $('ask').value.trim();
  if (!text) { $('ask').placeholder = 'Say what to add, then press Add to scope'; $('ask').focus(); return; }
  toClaude('scope', { text });
  $('ask').value = '';
});

lets.onStatus((s) => {
  if (s === 'open') send('hello');
  else { $('agent').dataset.state = 'off'; $('agent').textContent = 'disconnected'; }
});
// the agent may start after the window: ask again until it answers
const retry = setInterval(() => { if (state) clearInterval(retry); else send('hello'); }, 2000);
