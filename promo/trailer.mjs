// Records the trailer: the real window on a real lets host, the real agent running real node:test runs on the
// demo shop. Claude's side is scripted (it sends the recorded map and experiment, and makes the fix). The cards,
// captions and pointer are drawn over the page; everything else is the product.
//
//   node promo/trailer.mjs && node promo/cut.mjs
//
// Needs https://github.com/offensiveadhd/lets cloned next to this repo (for promo/lib), ffmpeg and Edge or Chrome.
// PROMO_FINAL=1 records at 1920x1080.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { materialize, recorded, ROOT } from '../demo/scenario.mjs';
import { FINAL, recorder, sleep, stage, startHost } from '../../lets/promo/lib/rig.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'footage');
const CLI = path.join(ROOT, 'agent', 'bin', 'lets-test.mjs');
const q = (v) => JSON.stringify(v);

// Cards cover the page; captions sit in the empty middle of the header. Both ignore the pointer.
const OVERLAY = `(() => {
  const css = document.createElement('style');
  css.textContent = \`
    #tr-card{position:fixed;inset:0;z-index:2147483000;pointer-events:none;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:22px;text-align:center;
      background:radial-gradient(circle at 50% 40%,#2c1455,#0d0719 70%);color:#fff;font:600 30px/1.3 'Segoe UI',system-ui,sans-serif;transition:opacity .35s;opacity:0}
    #tr-card h1{font-size:56px;margin:0;letter-spacing:-.5px;max-width:980px}
    #tr-card p{margin:0;color:#c9b6ff}
    #tr-card .pop{animation:tr-pop .45s cubic-bezier(.2,1.6,.4,1) both}
    #tr-card .term{font:500 26px Consolas,monospace;background:#05030a;border:1px solid #6b3fd1;border-radius:14px;padding:20px 28px;color:#6bf0ff;box-shadow:0 0 40px rgba(166,107,255,.35);min-width:780px;text-align:left}
    #tr-cap{position:fixed;left:50%;top:10px;z-index:2147482000;pointer-events:none;transform:translate(-50%,-140%);white-space:nowrap;
      font:700 23px 'Segoe UI',system-ui,sans-serif;color:#fff;background:#3b1d78;border:2px solid #a66bff;border-radius:999px;padding:9px 24px;box-shadow:0 8px 30px rgba(0,0,0,.6);transition:transform .35s cubic-bezier(.2,1.5,.4,1)}
    #tr-cap[data-on]{transform:translate(-50%,0)}
    #tr-cap[data-tone=bad]{background:#8a1538;border-color:#ff5d8f}
    #tr-cap[data-tone=good]{background:#0f5c3c;border-color:#5ef2a6}
    @keyframes tr-pop{from{transform:scale(.4);opacity:0}to{transform:scale(1);opacity:1}}
    @keyframes tr-shake{10%,90%{translate:-3px 0}30%,70%{translate:7px 0}50%{translate:-10px 0}}\`;
  document.head.append(css);
  const card = document.createElement('div'); card.id = 'tr-card';
  const cap = document.createElement('div'); cap.id = 'tr-cap';
  document.body.append(card, cap);
  window.confirm = () => true;   // headless: the human's "yes" to the dialog
})()`;

const host = await startHost({ uniques: { test: ROOT } });
process.env.LETS_HOME = host.home;
const shop = path.join(host.home, 'work', 'my-shop');
fs.mkdirSync(path.dirname(shop), { recursive: true });
fs.renameSync(materialize('shop-js', path.dirname(shop)), shop);
// the store's junction must not make the recording show this machine's paths: the project is a throwaway copy

const s = await stage({ host, unique: 'test', name: 'trailer', w: 1152, h: 648, scale: FINAL ? 5 / 3 : 1, debugPort: 9361 });
const { b, claude } = s;
const rec = recorder(b, 'trailer', { out: OUT });

const cli = (...args) => new Promise((resolve, reject) => execFile(process.execPath, [CLI, ...args, '--window', s.windowId], { env: process.env }, (err, out) => (err ? reject(new Error(out || err.message)) : resolve(out))));
const need = async (what, expr, timeout = 40_000) => { if (!(await s.waitFor(expr, { timeout }))) throw new Error(`waited for ${what}`); };
const card = (html) => b.eval(`(() => { const c = document.getElementById('tr-card'); c.innerHTML = ${q(html)}; c.style.opacity = 1; })()`);
const uncard = () => b.eval(`document.getElementById('tr-card').style.opacity = 0`);
const cap = (text, tone = '') => b.eval(`(() => { const c = document.getElementById('tr-cap'); c.textContent = ${q(text)}; c.dataset.tone = ${q(tone)}; c.dataset.on = ''; })()`);
const shake = () => b.eval(`document.querySelector('main').animate([{translate:'0'},{translate:'-9px 0'},{translate:'8px 0'},{translate:'-6px 0'},{translate:'4px 0'},{translate:'0'}], {duration:450})`);
const button = (label) => ({ js: `[...document.querySelectorAll('button')].find((e) => e.offsetParent && e.textContent.trim() === ${q(label)})` });
const reveal = async (target, block = 'center') => {
  await b.eval(`(${target.js || `document.querySelector(${q(target)})`})?.scrollIntoView({ block: ${q(block)}, behavior: 'smooth' })`);
  await sleep(600);
};
const press = async (target, o) => { await reveal(target, 'nearest'); await s.clickOn(target, { ms: 500, ...o }); rec.mark('click'); };
const top = async () => { await b.eval(`window.scrollTo({ top: 0, behavior: 'smooth' })`); await sleep(500); };
const status = (status) => `[...document.querySelectorAll('#detail .head .pill')].some((p) => p.dataset.s === ${q(status)} && !p.querySelector('em'))`;

try {
  await cli('open', path.join(ROOT, 'demo', 'maps', 'shop.map.json'), '--project', shop);
  await need('the tests', `document.querySelectorAll('#list .item').length >= 2`);
  await b.eval(OVERLAY);
  await b.move(900, 420);
  await card(`<h1 class="pop">Your tests are green. ✅</h1>`);
  await sleep(500);
  await rec.start();

  // ---- the hook ------------------------------------------------------------------------------------
  rec.mark('card.green');
  await sleep(1700);
  await card(`<h1 class="pop">So why did Karen pay 💳<br>and get… nothing? 👻</h1>`);
  rec.mark('card.karen');
  await sleep(2600);
  await card(`<p class="pop">Just ask, in plain words:</p><div class="term">&gt; <span id="tr-type"></span>▌</div>`);
  rec.mark('card.ask');
  await b.eval(`new Promise((done) => { const t = '/lets test what happens when saving a payment fails'; let i = 0; const el = document.getElementById('tr-type'); const id = setInterval(() => { el.textContent = t.slice(0, ++i); if (i >= t.length) { clearInterval(id); done(); } }, 34); })`);
  rec.mark('card.typed');
  await sleep(1100);

  // ---- the window ----------------------------------------------------------------------------------
  await uncard();
  rec.mark('window');
  await cap('Your tests, explained like a human 🧠');
  await sleep(2000);
  await press(button('Allow this command'));
  await cap('Real runs. Your own test runner.');
  await sleep(300);
  await press('#runAll');
  await need('green', `document.querySelectorAll('#list .pill[data-s=passed]').length === 2`);
  rec.mark('green');
  await cap('All green. Ship it? 😎', 'good');
  await sleep(2200);

  // ---- the scenario nobody tested ------------------------------------------------------------------
  rec.mark('scenario.start');
  await cap('…but what if SAVING fails? 🤔');
  const asked = claude.next('test.scenario', { timeout: 20_000 });
  await b.eval(`window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' })`);
  await sleep(600);
  await press('#scenario');
  await b.type('Payment works, saving fails', { cps: 26 });
  await press('#expected');
  await b.type('The customer is refunded', { cps: 26 });
  await press(button('Investigate'));
  if (!(await asked)) throw new Error('no test.scenario');
  rec.mark('asked');
  await cap('Claude writes the experiment 🧪');
  await sleep(1600);
  await cli('experiment', path.join(ROOT, 'demo', 'maps', 'shop.experiment.json'));
  await need('the experiment', `document.querySelector('#detail h2')?.textContent === ${q(recorded('shop.experiment.json').title)}`);
  rec.mark('exp.ready');
  await sleep(800);
  await press(button('Run experiment'));
  await need('red', status('failed'));
  await top();
  rec.mark('red');
  await shake();
  await cap('💥 Charged. No record. No refund.', 'bad');
  await sleep(1300);
  await reveal('#detail pre.msg');
  await sleep(1800);

  // ---- turn the knobs ------------------------------------------------------------------------------
  const select = '#p-save-fails-save';
  rec.mark('knob.start');
  await reveal(select);
  await cap('Turn the knobs 🎛️ (zero AI tokens)');
  await s.glideTo(select, { ms: 600 });
  await sleep(300);
  const refunds = async (n) => {
    const input = '#p-save-fails-expectedRefunds';
    await reveal(input, 'nearest');
    await s.glideTo(input, { ms: 400 });
    await b.eval(`(() => { const e = document.querySelector(${q(input)}); e.value = ${q(String(n))}; e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await sleep(500);
  };
  const pick = (value) => b.eval(`(() => { const e = document.querySelector(${q(select)}); e.selectedIndex = [...e.options].findIndex((o) => o.textContent.includes(${q(value)})); e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await pick('works');
  await sleep(700);
  await refunds(0);
  rec.mark('knob');
  await sleep(1100);
  await reveal(button('Run experiment'));
  await press(button('Run experiment'));
  await need('not refunded-but-saved', `document.querySelector('#detail .head .pill')?.dataset.s !== 'running' && !document.querySelector('#detail .head .pill em') && !document.querySelector('#list .spin')`);
  await top();
  await need('a pass when saving works', status('passed'));
  await cap('Saving works, no refund? Passes. ✅', 'good');
  await sleep(2200);
  rec.mark('knob.ran');
  await cap('Now break saving again…');
  await reveal(select);
  await pick('throws');
  await sleep(300);
  await refunds(1);
  await sleep(500);
  await reveal(button('Run experiment'));
  await press(button('Run experiment'));
  await need('red again', status('failed'));
  rec.mark('red2');
  await top();
  await cap('Saving fails? 💥 Red again.', 'bad');
  await sleep(1200);

  // ---- the fix -------------------------------------------------------------------------------------
  await cap('Only YOU can authorize a fix 🔐');
  await sleep(700);
  const fix = claude.next('test.fix', { timeout: 20_000 });
  await press(button('Fix this issue'));
  if (!(await fix)) throw new Error('no test.fix');
  rec.mark('authorized');
  await cap('Claude fixes the code… 🔧');
  await top();
  await sleep(1400);
  await cli('fix-brief');
  const file = path.join(shop, 'src', 'checkout.js');
  const from = 'await transactions.save({ orderId: order.id, amount: order.amount, chargeId: receipt.id });';
  const source = fs.readFileSync(file, 'utf8');
  if (!source.includes(from)) throw new Error('the demo shop changed: nothing to fix');
  fs.writeFileSync(file, source.replace(from, `try {\n    ${from}\n  } catch (err) {\n    await provider.refund(receipt.id);\n    throw err;\n  }`));
  await cli('fix-done', '--summary', 'Refund the customer when saving fails.');
  await need('verified', `!!document.querySelector('.fixbox .lt-banner.ok')`);
  await top();
  rec.mark('verified');
  await cap('✅ VERIFIED. The failing test was not touched.', 'good');
  await sleep(2600);
  rec.mark('diff.click');
  await press(button('Show diff'));
  await need('the diff', `!!document.querySelector('.fixbox .code')`);
  await reveal('.fixbox .code', 'center');
  rec.mark('diff');
  await sleep(2600);

  // ---- keep it -------------------------------------------------------------------------------------
  rec.mark('save.start');
  await press(button('Save as test…'));
  await need('the saved test', `!!document.querySelector('.tag.saved')`);
  await top();
  rec.mark('saved');
  await cap('Saved as a real test in your repo 🛡️', 'good');
  await sleep(2200);

  await card(`<h1 class="pop">🧪 Let's Test</h1><h1 class="pop" style="font-size:34px;color:#5ef2a6">Don't trust the green. Poke it.</h1><div class="term" style="min-width:0">/lets store test</div><p>Karen got her money back. 🎉</p>`);
  rec.mark('card.end');
  await sleep(4200);
  rec.mark('end');
  await rec.stop();
} catch (err) {
  console.error(err);
  console.log(claude.seen.map((e) => e.t + ' ' + JSON.stringify(e.data).slice(0, 120)).join('\n'));
  await b.shot(path.join(OUT, 'fail.png')).catch(() => {});
  process.exitCode = 1;
} finally {
  claude.stop();
  await b.close();
  // the agent this run started
  const home = path.join(host.home, 'test');
  for (const f of fs.existsSync(home) ? fs.readdirSync(home) : []) {
    if (/^agent-\d+\.json$/.test(f)) { try { process.kill(JSON.parse(fs.readFileSync(path.join(home, f), 'utf8')).pid); } catch { /* gone */ } }
  }
  await host.stop();
  process.exit(process.exitCode || 0);
}
