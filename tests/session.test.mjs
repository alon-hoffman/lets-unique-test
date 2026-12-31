import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Session } from '../agent/lib/session.mjs';
import { materialize, recorded } from '../demo/scenario.mjs';

function shop() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lt-session-')));
  const root = materialize('shop-js', tmp);
  const s = new Session({ home: path.join(tmp, 'home'), windowId: 'w1', root });
  const map = recorded('shop.map.json');
  map.pr = null;
  s.open(map);
  s.allow('node');
  return { s, root };
}
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const failing = async () => {
  const x = shop();
  x.s.addExperiment(recorded('shop.experiment.json'));
  await x.s.runExperiment('save-fails');
  assert.equal(x.s.s.results['e:save-fails'].status, 'failed');
  return x;
};

test('nothing runs before the human allows the command', async () => {
  const { s } = shop();
  fs.rmSync(s.consentFile);
  await assert.rejects(s.runTests(), /allow the command/);
});

test('"human" expectations are only the words a human typed', () => {
  const { s } = shop();
  s.addExperiment(recorded('shop.experiment.json'));
  assert.deepEqual(s.experiment('save-fails').expectations.map((e) => e.source), ['ai', 'ai']);
});

test('running never changes the repository, and results go stale when code or values move', async () => {
  const { s, root } = shop();
  const files = () => fs.readdirSync(root, { recursive: true }).sort().join();
  const before = files();
  s.addExperiment(recorded('shop.experiment.json'));
  await s.runTests();
  await s.runExperiment('save-fails');
  assert.equal(files(), before);
  assert.equal(s.view().tests[0].result.stale, false);
  s.setParam('save-fails', 'amount', 5);
  assert.equal(s.view().experiments[0].result.stale, true);
  fs.appendFileSync(path.join(root, 'src', 'checkout.js'), '// edit\n');
  s.refresh();
  assert.equal(s.view().tests[0].result.stale, true);
  assert.deepEqual(s.view().modified.production, ['src/checkout.js']);
});

test('a value the test never reports is shown as unconfirmed', async () => {
  const { s } = shop();
  const spec = recorded('shop.experiment.json');
  spec.content = spec.content.replace('used: P,', 'used: { amount: P.amount },');
  s.addExperiment(spec);
  const r = await s.runExperiment('save-fails');
  assert.equal(r.applied.amount, 'confirmed');
  assert.equal(r.applied.save, 'unconfirmed');
});

test('save writes once and never overwrites', () => {
  const { s, root } = shop();
  s.addExperiment(recorded('shop.experiment.json'));
  fs.writeFileSync(path.join(root, 'tests', 'checkout.save-fails.test.js'), 'mine');
  assert.throws(() => s.saveExperiment('save-fails'), /nothing was overwritten/);
  assert.equal(read(root, 'tests/checkout.save-fails.test.js'), 'mine');
});

test('fix needs a real failure and a press; a tampered test cannot turn it green', async () => {
  const passing = shop();
  await passing.s.runTests(['record']);
  assert.throws(() => passing.s.authorizeFix('t', 'record'), /no failing result/);

  const { s, root } = await failing();
  assert.throws(() => s.fixBrief(), /not pressed/);
  await assert.rejects(s.finishFix(), /no authorized fix/);
  s.authorizeFix('e', 'save-fails');
  // "fix" by gutting an existing test instead of the code
  const testFile = path.join(root, 'tests', 'checkout.test.js');
  fs.writeFileSync(testFile, "import { test } from 'node:test';\ntest('records the transaction after a successful charge', () => {});\n");
  const out = await s.finishFix('cheating');
  assert.equal(out.verdict, 'test-changed');
  assert.equal(out.target, 'failed', 'the preserved experiment still fails');
  assert.deepEqual(out.violations, ['tests/checkout.test.js']);
});

test('a test change the human allowed is not a violation, but the preserved failure still decides', async () => {
  const { s, root } = await failing();
  s.authorizeFix('e', 'save-fails');
  const c = s.requestTestChange('tests/checkout.test.js', 'outdated');
  s.decideChange(c.id, true);
  fs.appendFileSync(path.join(root, 'tests', 'checkout.test.js'), '// updated\n');
  const out = await s.finishFix('only the test');
  assert.equal(out.verdict, 'still-failing');
  assert.deepEqual(out.violations, []);
});

test('undo of a fix is refused once a fixed file moved on, and works otherwise', async () => {
  const { s, root } = await failing();
  const original = read(root, 'src/checkout.js');
  s.authorizeFix('e', 'save-fails');
  const file = path.join(root, 'src', 'checkout.js');
  fs.writeFileSync(file, `${original}// attempt\n`);
  await s.finishFix('attempt');
  fs.appendFileSync(file, '// your own edit\n');
  assert.throws(() => s.undoFix(), /nothing was undone/);
  fs.writeFileSync(file, `${original}// attempt\n`);
  s.undoFix();
  assert.equal(read(root, 'src/checkout.js'), original);
});

test('a cancelled verification stays unverified, and a fresh one is not reported stale', async () => {
  const { s, root } = await failing();
  s.authorizeFix('e', 'save-fails');
  fs.appendFileSync(path.join(root, 'src', 'checkout.js'), '// attempt\n');
  const pending = s.finishFix('attempt');
  s.cancel();
  await assert.rejects(pending, /cancelled/);
  assert.equal(s.s.fix.status, 'authorized');
  await s.finishFix('attempt');
  assert.equal(s.view().experiments[0].result.stale, false);
});

test('a new window for the same session keeps experiments and results', async () => {
  const { s } = await failing();
  const again = new Session({ home: s.home, windowId: 'w1' });
  again.refresh(true);
  assert.equal(again.view().experiments[0].result.status, 'failed');
});

test('an answer shows on the item that was asked about', async () => {
  const { s } = await failing();
  s.request('ask', { target: 't:x', text: 'Why?' });
  assert.deepEqual(s.view().answers['t:x'], { question: 'Why?', text: '' });
  s.answer({ target: 't:x', text: 'Because.' });
  assert.deepEqual(s.view().answers['t:x'], { question: 'Why?', text: 'Because.' });
  assert.throws(() => s.answer({ target: 't:x', text: ' ' }), /needs text/);
});
