# Let's Test — verify software by experimenting

A [lets](https://github.com/offensiveadhd/lets) unique. Say what you want to check in plain words; Claude investigates the project
and opens a window where you can see what the tests verify, run them, change their inputs and mocks, try scenarios nobody wrote a
test for, ask why, and authorize a fix. Pass or fail only ever comes from your own test framework running real code.

```
/lets test the authentication service
/lets test what happens when saving a payment fails
/lets test the new tests in this pull request
```

![The trailer: all tests are green, then the untested "saving fails" scenario shows a customer charged with no record; a fix is authorized and verified](assets/demo.gif)

[Watch the trailer with sound (1 min)](assets/demo.mp4). It records the real window with real test runs on the demo shop; Claude's side is
scripted, and the pacing is edited.

## Install

You need Claude Code, Node 20+, git, [lets](https://github.com/offensiveadhd/lets#readme) and your project's own test tools.

**This unique runs your project's test commands on your machine**, through a small Node agent (`agent/`). Each command is shown in
the window and must be allowed once. It runs in a copy of the project, which is not a sandbox: see
[what it does and does not protect](#what-it-does-and-does-not-protect). The store's permission list covers the window only.

Once this unique is listed in the store, inside Claude Code:

```
/lets store test
```

Until then, clone it into a folder of its own and start Claude Code with lets pointed at that folder. In PowerShell:

```powershell
git clone https://github.com/alon-hoffman/lets-unique-test.git "$HOME/lets-dev/test"
$env:LETS_UNIQUES_DIRS = "$HOME/lets-dev"; claude
```

In bash or zsh:

```bash
git clone https://github.com/alon-hoffman/lets-unique-test.git ~/lets-dev/test
LETS_UNIQUES_DIRS=~/lets-dev claude
```

Then, in the project you want to check, say `/lets test <what you want to check>`.

## Three states, never mixed

| State | Where it lives | How it gets there |
|---|---|---|
| Original | your repository, untouched | |
| Experiment | `~/.lets/test/<window>/`, run inside a copy of the project | Claude prepares it; you edit values and run it |
| Saved | one new file in your repository | you press **Save as test** (never overwrites) |

Production code changes only through **Fix this issue**, then shows as a diff. The failing test is preserved and re-run as it was,
so gutting a test cannot produce a "verified" verdict.

## How it is built

| Part | Where | Job |
|---|---|---|
| Window | `ui/` (static ES modules on the lets SDK shell) | shows the session, sends `test.*` events |
| Agent | `agent/` (plain Node, no dependencies, no model) | runs tests, applies values, diffs, saves, verifies fixes |
| Claude | `GUIDE.md` | understands the code, writes the test map and experiments, answers, fixes |

The representation is framework-independent; execution is not. A *runner* is the framework's own command plus the format of its
report (`junit`, `tap`, `jest-json`, `unittest`, or `exit-code`). An experiment is one generated test file whose values are spliced
in as a single escaped string literal, so changing them needs no model call. The test reports back which values it used, and the
window marks any it did not confirm.

## What it does and does not protect

- Runs happen in a copy of your working tree, including uncommitted changes. `.env*` files are not copied (except `.env.test` and
  `.env.example`), and environment variables that look like secrets or database addresses are withheld.
- **It is not a sandbox.** Test code runs as you, with your network and file access, and dependency folders (`node_modules`,
  `.venv`) are linked, not copied. A test that talks to a real service will reach it.
- Each runner command is shown and must be allowed once. That approves the command, not the code a test contains: read an
  experiment's code before running it if it matters.
- The descriptions, inputs, dependencies and coverage judgements are Claude's reading and are labelled so.
- lets shares one origin and token across uniques, so another installed unique could send `test.*` events. Install only uniques
  you trust.

## Limits

- Web window only; no native pane yet.
- Per-test status needs a report format above. With `exit-code`, run tests one at a time.
- Parameter application is confirmed by the generated test itself; it is evidence, not proof that the value was used correctly.
- Projects over 20,000 files or 500 MB must be opened at a sub-folder.
- Exercised with `node:test` and Python `unittest` on Windows. Jest, Vitest, pytest and JUnit use the same parsers but have not
  been run here.

## Develop

```bash
npm test                        # unit, session safeguards, and the 15 acceptance criteria against ../lets or LETS_REPO
npm run validate                # manifest and guide checks
node demo/run-demo.mjs          # the acceptance walk, printed
node demo/run-demo.mjs --serve  # open the demo shop in a browser
PROMO_FINAL=1 node promo/trailer.mjs && node promo/cut.mjs   # re-record the trailer (needs ../lets, ffmpeg, Edge or Chrome)
```

MIT licensed.
