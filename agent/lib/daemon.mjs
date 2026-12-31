/**
 * The deterministic half of Let's Test: a zero-dependency process with no model and no
 * network beyond the loopback host. It applies the window's `test.*` events, and the
 * requests the CLI leaves in the inbox, so the session has exactly one writer.
 */
import fs from 'node:fs';
import path from 'node:path';
import { TestError, readJson, writeJson } from './files.mjs';
import { Session } from './session.mjs';
import { TEST_HOME } from './lip.mjs';

const UNIQUE = 'test';
const IDLE_EXIT_MS = 30 * 60_000;
const POLL_MS = 500;

export function safeId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('bad window id');
  return id;
}

export class Agent {
  constructor({ lip, home = TEST_HOME, log = () => {} }) {
    this.lip = lip;
    this.home = home;
    this.log = log;
    this.sessions = new Map();
    this.selection = new Map();
    this.pending = new Set();
    this.cursor = `test-${process.pid}-${Date.now().toString(36)}`;
    this.stopped = false;
    this.lastWindowSeen = Date.now();
    this.lastRefresh = 0;
  }

  send(window, type, data) { return this.lip.command(type, data, window).catch((e) => this.log(`${type}: ${e.message}`)); }

  session(window, root = null) {
    let s = this.sessions.get(window);
    if (s && root && s.root !== fs.realpathSync(root)) s = null;
    if (!s) {
      s = new Session({ home: this.home, windowId: window, root, notify: () => this.publish(window) });
      this.sessions.set(window, s);
      if (s.s.opened) s.refresh(true);
    }
    return s;
  }

  publish(window) {
    const s = this.sessions.get(window);
    if (s) this.send(window, 'test.state', { ...s.view(), selection: this.selection.get(window) || '' });
  }

  notice(window, level, message) { return this.send(window, 'test.notice', { level, message }); }

  /** Long runs go on in the background so cancel and browsing keep working. */
  background(window, promise) {
    const p = Promise.resolve(promise).catch((e) => this.notice(window, 'error', e.message)).finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  async handle(events) {
    for (const e of events) {
      if (typeof e?.type !== 'string' || !e.type.startsWith('test.')) continue;
      const m = /^unique:test#([A-Za-z0-9_-]{1,64})$/.exec(String(e.from));
      if (!m) continue;                                              // only the test window drives its session
      this.lastWindowSeen = Date.now();
      const w = m[1];
      const d = e.data && typeof e.data === 'object' ? e.data : {};
      try { await this.one(w, e.type.slice(5), d); }
      catch (err) { await this.notice(w, err.code === 'consent' ? 'warn' : 'error', err.message); this.publish(w); }
    }
  }

  async one(w, op, d) {
    let s;
    try { s = this.session(w); } catch { return this.send(w, 'test.state', null); }
    const [kind, id] = String(d.target || '').split(':');
    switch (op) {
      case 'hello': break;
      case 'select': this.selection.set(w, String(d.target || '')); return;
      case 'run': {
        s.needConsent(d.experiment ? [s.experiment(d.experiment).runner] : (d.ids?.length ? d.ids.map((i) => s.test(i).runner) : s.s.map.tests.map((t) => t.runner)));
        this.background(w, d.experiment ? s.runExperiment(d.experiment) : s.runTests(d.ids));
        return;
      }
      case 'cancel': s.cancel(); return;
      case 'allow': s.allow(d.runner); break;
      case 'show': return this.send(w, 'test.detail', s.detail(d.what, kind, id ?? d.target));
      case 'param': s.setParam(d.experiment, d.id, d.value); break;
      case 'reset': s.reset(d.experiment); break;
      case 'discard': s.discard(d.experiment); break;
      case 'save': { const saved = s.saveExperiment(d.experiment); await this.notice(w, 'ok', `Saved ${saved.file}. It is now a permanent test in your repository.`); break; }
      case 'expect': s.expect(d.experiment, d.text); break;
      case 'ask': case 'scope': case 'scenario': case 'experiment': case 'analyze': s.request(op, d); break;   // Claude reads these
      case 'fix': s.authorizeFix(kind, id, d.note); await this.notice(w, 'ok', 'Fix authorized. The failing test is preserved; Claude takes it from here.'); break;
      case 'fix_undo': s.undoFix(); break;
      case 'fix_dismiss': s.dismissFix(); break;
      case 'change_decision': s.decideChange(d.id, d.allow === true); break;
      default: return;
    }
    this.publish(w);
  }

  /** Requests from the CLI (Claude): one JSON file each, answered with a `.res` file. */
  async inbox() {
    const dir = path.join(this.home, 'inbox');
    let names = [];
    try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.req')); } catch { return; }
    for (const name of names) {
      const file = path.join(dir, name);
      const req = readJson(file);
      if (!req) continue;
      fs.rmSync(file, { force: true });
      const answer = (body) => writeJson(file.replace(/\.req$/, '.res'), body);
      const work = this.command(req).then((r) => answer({ ok: true, ...r }), (e) => answer({ ok: false, code: e instanceof TestError ? e.code : 'error', error: e.message, problems: e.problems }));
      this.pending.add(work);
      work.finally(() => this.pending.delete(work));
    }
  }

  async command({ cmd, window, root, data }) {
    const w = safeId(window);
    const s = this.session(w, cmd === 'open' ? root : null);
    let out;
    if (cmd === 'open') out = s.open(data);
    else if (cmd === 'experiment') { out = s.addExperiment(data); this.selection.set(w, `e:${out.id}`); }
    else if (cmd === 'finding') out = s.addFinding(data);
    else if (cmd === 'answer') out = s.answer(data);
    else if (cmd === 'context') return s.context(data?.target || this.selection.get(w));
    else if (cmd === 'fix-brief') return s.fixBrief();
    else if (cmd === 'change-request') out = s.requestTestChange(data.file, data.reason);
    else if (cmd === 'fix-done') out = await s.finishFix(data?.summary);
    else if (cmd === 'status') return { ...s.view(), testChangeRequests: s.s.changes };
    else throw new TestError('usage', `unknown command ${cmd}`);
    this.publish(w);
    return out;
  }

  async idle() { while (this.pending.size) await Promise.all([...this.pending]); }

  async run({ onReady } = {}) {
    for (let i = 0; i < 20; i++) { const r = await this.lip.listen(this.cursor, 0); if (!r.pending) break; }
    onReady?.();
    let failures = 0;
    while (!this.stopped) {
      try {
        await this.inbox();
        const r = await this.lip.listen(this.cursor, POLL_MS);
        failures = 0;
        const windows = (r.windows || []).filter((x) => x.unique === UNIQUE);
        if (windows.length) this.lastWindowSeen = Date.now();
        if (r.events?.length) await this.handle(r.events);
        if (Date.now() - this.lastRefresh > 4000) {                   // edits outside the window make results stale
          this.lastRefresh = Date.now();
          for (const x of windows) { const s = this.sessions.get(x.id); if (s && !s.running && s.refresh()) this.publish(x.id); }
        }
        if (Date.now() - this.lastWindowSeen > IDLE_EXIT_MS && !this.pending.size) { this.log('no test window for a while; exiting'); break; }
      } catch (err) {
        this.log(err.stack || err.message);
        if (++failures > 15) break;
        await new Promise((res) => setTimeout(res, 1000));
      }
    }
    for (const s of this.sessions.values()) s.cancel();
  }

  stop() { this.stopped = true; }
}
