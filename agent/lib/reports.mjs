/**
 * Native test reports -> one framework-independent list of cases:
 * `{name, suite, status: 'passed'|'failed'|'skipped', message, details, ms}`.
 * Statuses only ever come from what the framework wrote; nothing is inferred.
 */
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (s) => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => {
  if (e[0] !== '#') return ENTITIES[e] ?? m;
  const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return n <= 0x10ffff ? String.fromCodePoint(n) : m;
});

/** JUnit XML (JUnit, Surefire, pytest, Vitest, node:test, gotestsum, ...). */
export function parseJUnit(xml) {
  if (!/<testsuites?[\s>/]|<testcase[\s>/]/.test(xml)) throw new Error('not a JUnit XML report');
  const cases = [];
  const suites = [];
  let current = null;
  let problem = null;
  const token = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  for (let m; (m = token.exec(xml));) {
    const [, cdata, closing, tag, rawAttrs, selfClosing, text] = m;
    if (cdata !== undefined) { if (problem) problem.details += cdata; continue; }
    if (text !== undefined) { if (problem) problem.details += unescapeXml(text); continue; }
    if (!tag) continue;
    if (closing) {
      if (tag === 'testsuite') suites.pop();
      else if (tag === 'testcase') current = null;
      else if (tag === 'failure' || tag === 'error' || tag === 'skipped') problem = null;
      continue;
    }
    const attrs = {};
    for (const a of rawAttrs.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = unescapeXml(a[2] ?? a[3]);
    if (tag === 'testsuite') { if (!selfClosing) suites.push(attrs.name || ''); }
    else if (tag === 'testcase') {
      const c = { name: attrs.name || '', suite: suites.filter(Boolean).join(' > ') || attrs.classname || '', classname: attrs.classname || '', status: 'passed', message: '', details: '', ms: Math.round(Number(attrs.time || 0) * 1000) };
      cases.push(c);
      current = selfClosing ? null : c;
    } else if (current && (tag === 'failure' || tag === 'error' || tag === 'skipped')) {
      current.status = tag === 'skipped' ? 'skipped' : 'failed';
      current.message = attrs.message || '';
      problem = selfClosing ? null : current;
    }
  }
  for (const c of cases) c.details = c.details.trim();
  return cases;
}

/** TAP 12/13. */
export function parseTap(text) {
  const cases = [];
  let last = null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(not )?ok\b\s*\d*\s*(?:-\s*)?(.*?)(?:\s+#\s*(skip|todo)\b.*)?$/i.exec(line);
    if (m) {
      last = { name: m[2].trim(), suite: '', status: m[3] ? 'skipped' : m[1] ? 'failed' : 'passed', message: '', details: '', ms: 0 };
      cases.push(last);
    } else if (last?.status === 'failed' && /^\s+\S/.test(line)) last.details += `${line.trim()}\n`;
  }
  if (!cases.length && !/^TAP version|^1\.\.\d+/m.test(text)) throw new Error('not a TAP report');
  return cases;
}

/** `jest --json` / `vitest --reporter=json`. */
export function parseJestJson(text) {
  const json = JSON.parse(text);
  if (!Array.isArray(json.testResults)) throw new Error('not a Jest JSON report');
  return json.testResults.flatMap((file) => {
    const list = file.assertionResults || [];
    if (!list.length && file.status === 'failed') return [{ name: file.name || 'test file', suite: '', status: 'failed', message: 'the test file failed to run', details: file.message || '', ms: 0 }];
    return list.map((a) => ({
      name: a.title, suite: (a.ancestorTitles || []).join(' > '), classname: file.name || '',
      status: a.status === 'passed' ? 'passed' : a.status === 'failed' ? 'failed' : 'skipped',
      message: (a.failureMessages?.[0] || '').split('\n')[0], details: (a.failureMessages || []).join('\n'), ms: Math.round(a.duration || 0),
    }));
  });
}

/** `python -m unittest -v`, which has no machine format without extra packages. */
export function parseUnittest(text) {
  const lines = text.replace(/\r/g, '').split('\n');
  const cases = [];
  const byId = new Map();
  let open = null;
  for (const line of lines) {
    const head = /^(\w+) \(([\w.]+)\)/.exec(line);
    if (head) {
      const [, name, full] = head;
      const id = full.endsWith(`.${name}`) ? full : `${full}.${name}`;
      open = { id, name, suite: id.slice(0, -(name.length + 1)) };
    }
    const end = /\.\.\. .*?\b(ok|FAIL|ERROR|skipped|expected failure|unexpected success)\b(?: (['"])(.*)\2)?\s*$/.exec(line) || /^(ok|FAIL|ERROR)$/.exec(line);
    if (end && open && !byId.has(open.id)) {
      const word = end[1];
      const c = { name: open.name, suite: open.suite, status: word === 'ok' || word === 'expected failure' ? 'passed' : word === 'skipped' ? 'skipped' : 'failed', message: end[3] || '', details: '', ms: 0 };
      cases.push(c);
      byId.set(open.id, c);
      open = null;
    }
  }
  for (const block of text.replace(/\r/g, '').split(/\n={20,}\n/).slice(1)) {
    const head = /^(FAIL|ERROR): (\w+) \(([\w.]+)\)/.exec(block);
    if (!head) continue;
    const id = head[3].endsWith(`.${head[2]}`) ? head[3] : `${head[3]}.${head[2]}`;
    let c = byId.get(id);
    if (!c) { c = { name: head[2], suite: id.slice(0, -(head[2].length + 1)), status: 'failed', message: '', details: '', ms: 0 }; cases.push(c); byId.set(id, c); }
    const body = block.split(/\n-{20,}\n/)[1] || '';
    c.status = 'failed';
    c.details = body.split(/\n-{20,}$/m)[0].trim();
    c.message = c.details.split('\n').filter((l) => /^\w*(Error|Exception|Failure|Exit)\b/.test(l)).at(-1) || c.message;
  }
  if (!cases.length && !/^Ran \d+ tests? in /m.test(text)) throw new Error('not unittest -v output');
  return cases;
}

export const FORMATS = { junit: parseJUnit, tap: parseTap, 'jest-json': parseJestJson, unittest: parseUnittest, 'exit-code': null };
