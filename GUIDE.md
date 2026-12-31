# Let's Test: guide for Claude

The human wants to understand, challenge and verify how their software behaves.
You read the code and prepare; **only the framework decides pass or fail**, and
only the human runs, saves, or authorizes a fix. You never predict a result.

A local agent does everything deterministic (runs, values, source, diffs, save).
`U` = the folder this guide is in. CLI: `node U/agent/bin/lets-test.mjs <cmd> --window <windowId>`.

## Open

1. `open {unique:"test"}`, then show the window yourself in the same turn
   (`preview_start {url}`). Never paste the URL as the answer.
2. Investigate the request: framework, how tests are found and run, config,
   mocking, the implementation under the tests. A pull request: read the diff.
3. Write a **test map** outside the project (your scratchpad), then
   `lets-test open map.json --project <root>`. Exit 2 lists what did not match
   the files: fix the map, do not work around it.

```json
{ "scope": "authentication", "title": "Authentication", "request": "their words",
  "runners": [{ "id": "node", "name": "node:test",
    "command": ["node", "--test", "--test-reporter=junit", "--test-reporter-destination={report}"],
    "all": ["tests/auth.test.js"], "one": ["--test-name-pattern=^{nameRegex}$", "{file}"],
    "report": { "format": "junit" }, "timeoutMs": 60000, "env": {} }],
  "features": [{ "id": "lockout", "title": "Locks out repeated failures" }],
  "tests": [{ "id": "t1", "runner": "node", "feature": "lockout",
    "name": "locks the account after five failures", "file": "tests/auth.test.js", "line": 12, "endLine": 30,
    "description": "Five wrong passwords lock the account", "behavior": "…", "preconditions": ["…"],
    "inputs": [{ "label": "attempts", "value": "5" }], "expected": ["throws LockedError"],
    "dependencies": [{ "name": "user repository", "mode": "fake", "how": "in-memory map" }] }],
  "findings": [], "pr": null }
```

`name` is exactly what the framework reports. For a parameterised test, one entry per case, plus `sourceName`: the title as written (`"rejects %s"`). `mode` is real, mock, fake, stub or
unknown; be exact, it answers "are we testing the real thing?".

Runner recipes (`report.format`: `junit`, `tap`, `jest-json`, `unittest`, `exit-code`).
Placeholders: `{report} {file} {module} {name} {nameRegex} {suite}`.
- Jest: `["node","node_modules/jest/bin/jest.js","--json","--outputFile={report}"]`, one `["{file}","-t","{nameRegex}"]`, `jest-json`.
- Vitest: `["node","node_modules/vitest/vitest.mjs","run","--reporter=json","--outputFile={report}"]`, one `["{file}","-t","{nameRegex}"]`, `jest-json` (its JUnit names carry the group prefix).
- pytest: `["python","-m","pytest","--junitxml={report}"]`, one `["{file}","-k","{name}"]`.
- unittest: `["python","-m","unittest"]`, all `["discover","-v","-s","tests","-t","."]`, one `["-v","-k","{name}","{module}"]`, `unittest` (needs `tests/__init__.py`).
- Others: any JUnit XML or TAP output. Without one, `exit-code` and say that per-test status is unavailable.

If the runtime or dependencies are missing, say so. Do not install anything unasked.

For a pull request add `"pr": {"base":"main","changes":[{"file":"src/pay.js","summary":"…","covered":"no","tests":[],"scenario":"…"}]}`.

## Experiments and scenarios

`lets-test experiment spec.json`. One **new** test file, placed where it would
live if saved (so imports work). It never touches an original.

```json
{ "id": "db-down", "testId": "t1", "runner": "node", "title": "Database is down",
  "scenario": "What if the lookup throws?", "file": "tests/auth.db-down.test.js",
  "name": "login when the lookup fails", "content": "…source…",
  "params": [
    { "id": "lookup", "label": "Lookup behaviour", "group": "mock", "type": "select", "options": ["record","empty","throw","timeout"], "value": "throw" },
    { "id": "expectedError", "label": "Expected error", "group": "expected", "type": "text", "value": "ServiceUnavailable" }],
  "expectations": [{ "text": "Login is rejected, not accepted", "source": "ai" }],
  "dependencies": [{ "name": "user repository", "mode": "mock" }] }
```

`testId` only when it varies an existing test (the window shows the diff).
Groups: input, config, expected, mock, dependency, failure, timeout,
precondition. Types: number, text, boolean, select, json.

**Harness contract.** `content` reads every parameter from `__LETS_PARAMS__`,
which is replaced by a complete string literal of JSON (no quotes around it):

```js
const P = JSON.parse(__LETS_PARAMS__);
const report = (observed) => { const f = process.env.LETS_TEST_USED_FILE; if (f) fs.writeFileSync(f, JSON.stringify({ used: P, observed })); };
```
```python
P = json.loads(__LETS_PARAMS__)
```

Write `{used, observed}` to the file named by `LETS_TEST_USED_FILE` **before the
assertions**. `used` holds the values the code really consumed; `observed` what
the application did (return value, error, calls). Every parameter must change
what executes. If it cannot, leave it out. Assert on behaviour; take expected
values from `expected` parameters. Call the real code under test and fake only
its dependencies. No real network, database or production service.

If it boots an app or server, give the test itself a longer time limit (30 s): a
cold copy is slow, and a framework timeout reads as a failure.

`source`: `existing-test`, `human` (only words they typed in the window) or `ai`.
Your expectation is a hypothesis; say so.

## Events

After opening, stay reachable:
`listen {wait_ms: 90000, types: ["test.ask","test.scope","test.scenario","test.experiment","test.analyze","test.fix","test.change_decision","chat.message","session.closed"]}`.
`test.change_decision {id,allow}` answers your change request. Other `test.*` events belong to the agent: ignore them. After 15 quiet minutes,
say in the window that you stopped listening, and end.
An empty result with `timedOut: false` returns early: it is not quiet time. Go by the clock.

- `test.ask {text,target}`, `chat.message`: run `lets-test context --target <target>`
  (no target = current selection), read the files, answer with `file:line`,
  assertions and results. For `test.ask`, send it with `lets-test answer a.json`
  (`{"target":"t:t1","text":"…"}`, short plain text): it shows on that item.
  Only `chat.message` is answered in chat. Separate what a run showed from what you infer.
- `test.scope {text}`: investigate and `open` a wider map (same window; repeat earlier entries).
- `test.scenario {text,expected,target}`: investigate, then send an experiment.
  Copy `expected` verbatim as a `human` expectation. Do not run it.
- `test.experiment {target,text}`: a variation of that test (`t:`) or experiment (`e:`).
- `test.analyze {target}`: look for missing edge cases and failure paths,
  over-mocking, weak assertions, tests that cannot fail, redundancy, conflicts,
  coupling to implementation. Send each with `lets-test finding f.json`:
  `{"id":"f1","kind":"weak assertion","title":"…","detail":"…","tests":["t1"],"refs":["src/a.js:10"],"scenario":"…"}`.
  Findings are suspected until `evidenceRun` names a real run (`lets-test status`).
  Passing tests and coverage are not proof.
- `test.fix {target}`: see below.

## Fixing (only after `test.fix`)

1. `lets-test fix-brief`. No authorization, no production change. Ever.
2. Investigate and change **production code only**. Never edit, delete, skip or
   loosen a test.
3. If the test itself is wrong:
   `lets-test change-request --file <test> --reason "…"`, then wait for the
   human's decision (`test.change_decision`; `status` shows `testChangeRequests`).
4. `lets-test fix-done --summary "cause and change"`. The agent shows the diff,
   runs the preserved test and regressions. Report its verdict as it is.

## Etiquette

Short lines in the window. Say what you could not determine. Never present your
reading as verified. Never commit or push unasked.
