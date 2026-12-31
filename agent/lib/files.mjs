/**
 * Project files: safe paths, the walk, fingerprints and the isolated copy every run happens in.
 * The sandbox is a copy of the working tree (uncommitted changes included), so no test,
 * experiment or snapshot writer can touch the repository.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class TestError extends Error {
  constructor(code, message, problems = [message]) { super(message); this.code = code; this.problems = problems; }
}

/** Dependency folders: linked into the sandbox instead of copied. */
const LINKED = new Set(['node_modules', '.venv', 'venv']);
/** Never copied, never deleted from the sandbox. */
const SKIPPED = new Set(['.git', '__pycache__', '.pytest_cache', '.next', '.gradle', 'coverage', '.lets']);
const SECRET_RE = /^\.env(\..*)?$/i;
const SAFE_ENV_FILE_RE = /^\.env\.(test|testing|example|sample)$/i;
const MAX_FILES = 20_000;
const MAX_BYTES = 500 * 1024 * 1024;

export const isSecretFile = (name) => SECRET_RE.test(name) && !SAFE_ENV_FILE_RE.test(name);
export const isTestFile = (rel) => /(^|\/)(tests?|__tests__|specs?)\//i.test(rel) || /([._-](test|spec)s?\.[a-z]+$)|((^|\/)test_[^/]*$)|([a-z]Tests?\.(java|kt|cs)$)/i.test(rel);
export const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

export function inside(root, file) {
  const rel = path.relative(root, file);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Resolve a project-relative path, refusing escapes (also through links) and internal folders. */
export function safePath(root, rel) {
  if (typeof rel !== 'string' || !rel || path.isAbsolute(rel) || /[\0]/.test(rel)) throw new TestError('path', `not a project-relative path: ${rel}`);
  const parts = rel.replace(/\\/g, '/').split('/');
  if (parts.some((p) => p === '..' || p === '.git' || p === 'node_modules')) throw new TestError('path', `path not allowed: ${rel}`);
  if (isSecretFile(parts.at(-1))) throw new TestError('path', `secret files are never read or written: ${rel}`);
  const file = path.resolve(root, rel);
  if (!inside(root, file)) throw new TestError('path', `path leaves the project: ${rel}`);
  let probe = file;
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  const real = fs.realpathSync(probe);
  const realRoot = fs.realpathSync(root);
  if (real !== realRoot && !inside(realRoot, real)) throw new TestError('path', `path leaves the project through a link: ${rel}`);
  return file;
}

/** Every regular file of the project as `rel -> {size, mtimeMs}`, plus the dependency folders found. */
export function walk(root) {
  const files = new Map();
  const links = [];
  let bytes = 0;
  const visit = (dir, prefix) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      const abs = path.join(dir, e.name);
      if (LINKED.has(e.name)) { links.push(rel); continue; }
      if (SKIPPED.has(e.name) || e.isSymbolicLink()) continue;
      if (e.isDirectory()) visit(abs, rel);
      else if (e.isFile() && !isSecretFile(e.name)) {
        const st = fs.statSync(abs);
        bytes += st.size;
        files.set(rel, { size: st.size, mtimeMs: Math.round(st.mtimeMs) });
        if (files.size > MAX_FILES || bytes > MAX_BYTES) throw new TestError('too-large', `the project is too large to isolate (over ${MAX_FILES} files or ${MAX_BYTES >> 20} MB): open a sub-folder with --project`);
      }
    }
  };
  visit(root, '');
  return { files, links };
}

/** A cheap identity of the working tree: when it moves, earlier results are stale. */
export function fingerprint(root) {
  const h = crypto.createHash('sha256');
  for (const [rel, s] of [...walk(root).files].sort((a, b) => (a[0] < b[0] ? -1 : 1))) h.update(`${rel}\0${s.size}\0${s.mtimeMs}\n`);
  return h.digest('hex').slice(0, 16);
}

/** Content hashes of every file, to say what changed since a moment. */
export function hashTree(root) {
  const out = {};
  for (const rel of walk(root).files.keys()) out[rel] = sha(fs.readFileSync(path.join(root, rel)));
  return out;
}

/** Make `dir` an exact copy of the project (only changed files are copied again). */
export function syncSandbox(root, dir) {
  const src = walk(root);
  fs.mkdirSync(dir, { recursive: true });
  const prune = (d, prefix) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      const abs = path.join(d, e.name);
      if (LINKED.has(e.name) || SKIPPED.has(e.name)) continue;
      if (e.isSymbolicLink()) fs.unlinkSync(abs);
      else if (e.isDirectory()) { prune(abs, rel); if (!fs.readdirSync(abs).length) fs.rmdirSync(abs); }
      else if (!src.files.has(rel)) fs.unlinkSync(abs);
    }
  };
  prune(dir, '');
  for (const [rel, s] of src.files) {
    const to = path.join(dir, rel);
    let have = null;
    try { have = fs.statSync(to); } catch { /* new */ }
    if (have && have.size === s.size && Math.abs(have.mtimeMs - s.mtimeMs) < 2) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(root, rel), to);
    fs.utimesSync(to, new Date(), new Date(s.mtimeMs));
  }
  for (const rel of src.links) {
    const to = path.join(dir, rel);
    if (fs.existsSync(to)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.symlinkSync(path.join(root, rel), to, 'junction');
  }
  return dir;
}

/** Delete a sandbox without ever following a dependency link into the real project. */
export function removeSandbox(dir) {
  const unlink = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const abs = path.join(d, e.name);
      if (e.isSymbolicLink()) fs.unlinkSync(abs);
      else if (e.isDirectory()) unlink(abs);
    }
  };
  unlink(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
