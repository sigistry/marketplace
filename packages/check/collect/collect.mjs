#!/usr/bin/env node
/*
 * Records fingerprints of every plugin in a list of public repositories.
 *
 * Reads git data only. Nothing from a repository is run, and no working copy is
 * ever written: files are read as git objects.
 *
 * Usage: node collect.mjs <targets.jsonl> <results.jsonl> [--jobs 16] [--depth 40] [--minutes N] [--part I --parts N]
 *   targets: {"repo":"owner/name"} or {"url":"https://...git"}, optional "pins":[{"sha","path"}]
 * Repositories already present in results are skipped, so a run can be resumed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { commitCode, fingerprint, execCode, fileCode, pathCode } from '../lib/fingerprint.mjs';
import { installedForm } from '../lib/installed.mjs';
import { signalsFromFiles, isSignalFile } from '../lib/signals.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : Number(args.splice(i, 2)[1]); };
const JOBS = opt('jobs', 16);
const DEPTH = opt('depth', 40);
const DEEPER = opt('deeper', 300);
const MINUTES = opt('minutes', 0);
const PART = opt('part', 0); // with --parts N, take every Nth repository, so several can run side by side
const PARTS = opt('parts', 1);
const [targetsFile, resultsFile] = args;
const MAX_FILES = 20000;
const KEEP = 20;

const env = {
  ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', GIT_CONFIG_NOSYSTEM: '1',
  GIT_ASKPASS: 'true', GIT_NO_REPLACE_OBJECTS: '1',
};
const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=never', '-c', 'protocol.ext.allow=never',
  '-c', 'core.fsync=none', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'transfer.fsckObjects=false'];

function git(dir, a, { input, timeout = 120000, binary } = {}) {
  return new Promise((ok, no) => {
    const c = spawn('git', [...SAFE, ...a], { cwd: dir, env });
    const out = [];
    let err = '';
    let size = 0;
    const t = setTimeout(() => c.kill('SIGKILL'), timeout);
    c.stdout.on('data', (d) => { size += d.length; if (size > 4e8) c.kill('SIGKILL'); else out.push(d); });
    c.stderr.on('data', (d) => { if (err.length < 2000) err += d; });
    c.stdin.on('error', () => {});
    c.on('error', no);
    c.on('close', (code) => {
      clearTimeout(t);
      const b = Buffer.concat(out);
      if (code === 0) ok(binary ? b : b.toString('utf8'));
      else no(new Error(err.trim().split('\n').pop() || `git ${a[0]} stopped`));
    });
    c.stdin.end(input ?? '');
  });
}

/** One long-lived git process that hands out objects: starting git for each would dominate the run. */
class Objects {
  constructor(dir) {
    this.child = spawn('git', [...SAFE, 'cat-file', '--batch'], { cwd: dir, env: { ...env, GIT_NO_LAZY_FETCH: '1' }, stdio: ['pipe', 'pipe', 'ignore'] });
    this.wait = [];
    this.parts = [];
    this.size = 0;
    this.need = 0;
    this.flat = new Map();
    this.child.stdin.on('error', () => {});
    this.child.stdout.on('data', (d) => { this.parts.push(d); this.size += d.length; if (this.size >= this.need) this.read(); });
    this.child.on('error', () => this.end());
    this.child.on('close', () => this.end());
    this.timer = setTimeout(() => this.child.kill('SIGKILL'), 300000);
  }
  end() { clearTimeout(this.timer); this.dead = true; for (const w of this.wait.splice(0)) w(null); }
  close() { this.child.kill('SIGKILL'); }
  read() {
    let buf = Buffer.concat(this.parts);
    this.need = 0;
    while (buf.length) {
      const nl = buf.indexOf(10);
      if (nl < 0) break;
      const [, type, size] = buf.subarray(0, nl).toString().split(' ');
      if (type === 'missing' || size === undefined) { buf = buf.subarray(nl + 1); this.wait.shift()?.(null); continue; }
      const end = nl + 1 + Number(size);
      if (buf.length < end + 1) { this.need = end + 1; break; }
      this.wait.shift()?.({ type, body: buf.subarray(nl + 1, end) });
      buf = buf.subarray(end + 1);
    }
    this.parts = buf.length ? [buf] : [];
    this.size = buf.length;
  }
  get(id) {
    if (this.dead) return Promise.resolve(null);
    return new Promise((ok) => { this.wait.push(ok); this.child.stdin.write(id + '\n'); });
  }
  /** The rows of one tree object. */
  async rows(id) {
    const o = await this.get(id);
    if (o?.type !== 'tree') throw new Error(`tree ${id} is missing`);
    const rows = [];
    for (let i = 0; i < o.body.length;) {
      const sp = o.body.indexOf(32, i);
      const z = o.body.indexOf(0, sp);
      rows.push({ mode: o.body.toString('latin1', i, sp), name: o.body.toString('utf8', sp + 1, z), id: o.body.toString('hex', z + 1, z + 21) });
      i = z + 21;
    }
    return rows;
  }
  /** Everything under a tree, as `git ls-tree -r` lists it. Shared subfolders are read once. */
  tree(id) {
    if (!this.flat.has(id)) this.flat.set(id, this.walk(id));
    return this.flat.get(id);
  }
  async walk(id) {
    const entries = [];
    const submodules = [];
    const rows = await this.rows(id);
    const below = await Promise.all(rows.map((r) => (r.mode === '40000' ? this.tree(r.id) : null)));
    rows.forEach((r, i) => {
      const name = r.name.normalize('NFC');
      if (below[i]) {
        for (const e of below[i].entries) entries.push({ ...e, path: `${name}/${e.path}` });
        for (const p of below[i].submodules) submodules.push(`${name}/${p}`);
      } else if (r.mode === '160000') submodules.push(name);
      else entries.push({ path: name, id: r.id, link: r.mode === '120000', exec: r.mode === '100755' });
    });
    if (entries.length > 150000) throw new Error('too many files');
    return { entries, submodules };
  }
  /** The tree id of a folder inside a root tree, or null. */
  async find(root, dir) {
    let id = root;
    for (const part of dir ? dir.split('/') : []) {
      this.names ??= new Map();
      if (!this.names.has(id)) this.names.set(id, this.rows(id));
      const hit = (await this.names.get(id)).find((r) => r.name === part && r.mode === '40000');
      if (!hit) return null;
      id = hit.id;
    }
    return id;
  }
}

/** Fetch the given blobs in one request, then read them. */
async function readBlobs(dir, objects, ids) {
  ids = [...new Set(ids)];
  const map = new Map();
  if (!ids.length) return map;
  await git(dir, ['-c', 'fetch.negotiationAlgorithm=noop', 'fetch', '-q', '--no-tags', '--no-write-fetch-head',
    '--recurse-submodules=no', '--filter=blob:none', '--stdin', 'origin'], { input: ids.join('\n') + '\n' });
  await Promise.all(ids.map(async (id) => { const o = await objects.get(id); if (o?.type === 'blob') map.set(id, Buffer.from(o.body)); }));
  return map;
}

const clean = (p) => {
  const n = path.posix.normalize(String(p || '.').replace(/\\/g, '/')).replace(/\/+$/, '').replace(/^\.(\/|$)/, '');
  return n.startsWith('..') || n.startsWith('/') ? null : n;
};
const json = (b) => { try { return JSON.parse(b.toString('utf8').replace(/^\uFEFF/, '')); } catch { return null; } };
const under = (entries, dir) => dir === '' ? entries
  : entries.filter((e) => e.path.startsWith(dir + '/')).map((e) => ({ ...e, path: e.path.slice(dir.length + 1) }));

function describe(entries, dir, submodules) {
  const files = under(entries, dir);
  const skills = files.filter((e) => /(^|\/)SKILL\.md$/i.test(e.path)).slice(0, 400).map((e) => {
    const d = path.posix.dirname(e.path);
    return d === '.' ? null : [d, fingerprint(under(files, d))];
  }).filter(Boolean);
  const sub = submodules.filter((s) => dir === '' || s.startsWith(dir + '/')).map((s) => (dir ? s.slice(dir.length + 1) : s));
  return {
    fp: fingerprint(files), x: execCode(files), n: files.length,
    files: files.length <= 3000 ? files.map(fileCode) : null, skills, ...(sub.length ? { sub } : {}),
  };
}

async function collect(t) {
  const url = t.url ?? `https://github.com/${t.repo}`;
  const out = { repo: t.repo ?? t.url, plugins: [], refs: [] };
  const dir = fs.mkdtempSync(path.join(process.env.COLLECT_TMP || os.tmpdir(), 'c-'));
  let objects;
  try {
    // The same as git init --bare with a blobless remote, without starting git four times.
    if (/[\s"\\\u0000-\u001f]/.test(url)) throw new Error('unusual address');
    for (const d of ['objects/info', 'objects/pack', 'refs/heads', 'refs/tags']) fs.mkdirSync(path.join(dir, d), { recursive: true });
    fs.writeFileSync(path.join(dir, 'HEAD'), 'ref: refs/heads/none\n');
    fs.writeFileSync(path.join(dir, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = true\n[remote "origin"]\n\turl = ${url}\n\tpromisor = true\n\tpartialclonefilter = blob:none\n`);
    const fetch = (what, depth) => git(dir, ['fetch', '-q', '--no-tags', '--recurse-submodules=no', '--filter=blob:none', `--depth=${depth}`, 'origin', what]);
    await fetch('HEAD', DEPTH);
    const history = async (from) => (await git(dir, ['log', '--first-parent', '--format=%H %cs %T', from])).trim().split('\n').map((l) => l.split(' '));
    let log = await history('FETCH_HEAD');
    out.head = log[0][0];
    objects = new Objects(dir);
    const { entries, submodules } = await objects.tree(log[0][2]);

    const manifests = entries.filter((e) => /(^|\/)\.claude-plugin\/(plugin|marketplace)\.json$/.test(e.path) && !e.link).slice(0, 3000);
    const attrs = entries.filter((e) => /(^|\/)\.gitattributes$/.test(e.path) && !e.link).slice(0, 50);
    const blobs = await readBlobs(dir, objects, [...manifests, ...attrs].map((e) => e.id));
    // These repositories have Windows line endings on every system, by their own choice.
    if (attrs.some((e) => /eol=crlf/.test(blobs.get(e.id) ?? ''))) out.crlf = true;
    /** Codes of the files that this commit gives Windows line endings on every system. */
    const windowsFiles = async (commit, d, files) => {
      const at = d ? d + '/' : '';
      const rows = (await git(dir, ['check-attr', `--source=${commit}`, '-z', '--stdin', 'eol'], { input: files.filter((e) => !e.link).map((e) => at + e.path + '\0').join('') })).split('\0');
      const o = [];
      for (let i = 0; i + 2 < rows.length; i += 3) if (rows[i + 2] === 'crlf') o.push(pathCode(rows[i].slice(at.length)));
      return o.join('');
    };
    const found = new Map(); // folder -> { names }
    const add = (d, name) => {
      if (d === null || d === undefined) return;
      if (!found.has(d)) found.set(d, new Set());
      if (name) found.get(d).add(String(name).slice(0, 100));
    };
    for (const m of manifests) {
      const root = path.posix.dirname(path.posix.dirname(m.path)).replace(/^\.$/, '');
      const j = json(blobs.get(m.id) ?? Buffer.alloc(0));
      if (m.path.endsWith('plugin.json')) { add(root, j?.name); continue; }
      if (!j || !Array.isArray(j.plugins)) continue;
      out.marketplace ??= typeof j.name === 'string' ? j.name.slice(0, 100) : undefined;
      for (const p of j.plugins.slice(0, 20000)) {
        if (!p || typeof p !== 'object') continue;
        const s = p.source;
        if (typeof s === 'string') {
          // A bare name is looked up under metadata.pluginRoot.
          const base = !s.startsWith('.') && typeof j.metadata?.pluginRoot === 'string' ? `${j.metadata.pluginRoot}/${s}` : s;
          const d = clean(`${root ? root + '/' : ''}${base}`);
          if (d !== null && (d === '' || entries.some((e) => e.path.startsWith(d + '/')))) add(d, p.name);
        } else if (s && typeof s === 'object') {
          out.refs.push({ name: String(p.name ?? '').slice(0, 100), kind: s.source, repo: s.repo, url: s.url, path: s.path, ref: s.ref, sha: s.sha, package: s.package, version: s.version });
        }
      }
    }

    // Past versions: every first-parent commit where the plugin folder has a new tree.
    const dirs = [...found.keys()];
    // A shared repository moves on without each plugin changing: look further back in those.
    if (log.length >= DEPTH && dirs.some((d) => d !== '') && DEEPER > DEPTH) {
      try {
        await git(dir, ['fetch', '-q', '--no-tags', '--recurse-submodules=no', '--filter=blob:none', `--depth=${DEEPER}`, 'origin', out.head], { timeout: 60000 });
        log = await history(out.head);
      } catch { /* the first look is enough */ }
    }
    out.log = log.map(([c]) => commitCode(c)).join('');
    const wanted = [];
    const plugins = [];
    for (let di = 0; di < dirs.length; di++) {
      const d = dirs[di];
      const now = describe(entries, d, submodules);
      if (!now.n) continue;
      const p = { path: d, names: [...found.get(d)], count: now.n, files: now.files, skills: now.skills, ...(now.sub ? { sub: now.sub } : {}), versions: [] };
      if (now.n > MAX_FILES) p.big = true;
      // Walk from the newest commit; a version starts at the oldest commit that has its tree.
      let prev = null;
      const spans = [];
      for (let ci = 0; ci < log.length; ci++) {
        const id = await objects.find(log[ci][2], d);
        if (!id) break;
        if (id === prev) spans[spans.length - 1].first = ci;
        else { if (spans.length === KEEP) break; spans.push({ ci, first: ci, id }); prev = id; }
      }
      const limit = dirs.length > 60 ? 8 : now.n > 2000 ? 3 : KEEP;
      const codes = new Set(now.files ?? []);
      for (const s of spans.slice(0, limit).slice(0, KEEP)) {
        const v = s.ci === 0 ? now : await objects.tree(s.id).then((t) => {
          // Codes of older files too, so that a change in an old install is named correctly.
          if (p.files && t.entries.length <= 3000) for (const e of t.entries) codes.add(fileCode(e));
          return { fp: fingerprint(t.entries), x: execCode(t.entries) };
        });
        p.versions.push({ c: log[s.ci][0], ...(s.first !== s.ci ? { since: log[s.first][0] } : {}), d: log[s.first][1], fp: v.fp, x: v.x, ...(out.crlf && now.n <= 3000 ? { crlf: await windowsFiles(log[s.ci][0], d, (await objects.tree(s.id)).entries) } : {}) });
      }
      if (p.files) p.files = [...codes];
      plugins.push(p);
      const files = under(entries, d);
      p._sig = files.filter((e) => !e.link && isSignalFile(e.path)).slice(0, 60);
      wanted.push(...p._sig.map((e) => e.id));
    }

    // Links that lead out of a plugin's folder: record what an installed copy holds instead (see lib/installed.mjs).
    const texts = new Map();
    const linkTexts = async (list) => {
      const ids = [...new Set(list.filter((e) => e.link).map((e) => e.id))].filter((id) => !texts.has(id)).slice(0, 5000);
      for (const [id, b] of await readBlobs(dir, objects, ids)) texts.set(id, b.length < 4096 ? b.toString('utf8') : null);
    };
    const forms = (p, all, c, d, at) => {
      if (!all.some((e) => e.link && (p.path === '' || e.path.startsWith(p.path + '/')))) return true;
      const plain = fingerprint(under(all, p.path));
      let self = true;
      for (const wide of [true, false]) {
        const f = installedForm(all, p.path, (id) => texts.get(id), { wide });
        if (!f || !f.entries.length) continue;
        self &&= f.self;
        const fp = fingerprint(f.entries);
        if (fp === plain) continue;
        const x = execCode(f.entries);
        const last = (p.inst ??= []).find((v) => v.fp === fp && v.x === x && v.at === at - 1);
        if (last) { last.since = c; last.d = d; last.at = at; } else p.inst.push({ c, d, fp, x, at });
        if (p.files && f.entries.length <= 3000) p.files = [...new Set([...p.files, ...f.entries.map(fileCode)])];
      }
      return self;
    };
    const linked = [];
    for (const p of plugins) {
      let any = false;
      for (const v of p.versions) { const id = await objects.find(log.find(([c]) => c === v.c)[2], p.path); any ||= (await objects.tree(id)).entries.some((e) => e.link); }
      if (any) linked.push(p);
    }
    if (linked.length) {
      const reach = Math.max(1, Math.min(log.length, Math.floor(3e6 / (entries.length * Math.min(linked.length, 40) + 1))));
      const roots = [];
      for (const l of log.slice(0, reach)) roots.push([l, (await objects.tree(l[2])).entries]);
      await linkTexts(roots.flatMap(([, all]) => all.filter((e) => e.link)));
      for (const p of linked) {
        const settled = new Set(); // folder trees whose links never leave the folder: other commits cannot change them
        for (let i = 0; i < roots.length; i++) {
          const [[c, d, root], all] = roots[i];
          const id = await objects.find(root, p.path);
          if (!id) break;
          if (settled.has(id)) { for (const v of p.inst ?? []) if (v.tree === id && v.at === i - 1) { v.since = c; v.d = d; v.at = i; } continue; }
          const before = new Set(p.inst ?? []);
          if (forms(p, all, c, d, i)) settled.add(id);
          for (const v of p.inst ?? []) if (!before.has(v)) v.tree = id;
        }
        if (p.inst) p.inst = p.inst.slice(0, KEEP * 2);
      }
    }

    // Commits that marketplaces pin: that is the version people really install.
    for (const pin of (t.pins ?? []).slice(0, 40)) {
      const d = clean(pin.path);
      if (d === null) continue;
      try {
        const have = await git(dir, ['cat-file', '-e', `${pin.sha}^{commit}`], { timeout: 20000 }).then(() => true, () => false);
        if (!have) await fetch(pin.sha, 1);
        const [root, when] = (await git(dir, ['log', '-1', '--format=%T %cs', pin.sha])).trim().split(' ');
        const id = await objects.find(root, d);
        if (!id) throw new Error(`no folder ${d}`);
        const r = await objects.tree(id);
        const v = describe(r.entries, '', r.submodules);
        let p = plugins.find((q) => q.path === d);
        if (!p) plugins.push(p = { path: d, names: [], count: v.n, files: v.files, skills: v.skills, versions: [], _sig: [] });
        if (pin.name && !p.names.includes(pin.name)) p.names.push(pin.name);
        if (!p.versions.some((w) => w.fp === v.fp && w.c === pin.sha)) p.versions.push({ c: pin.sha, d: when, fp: v.fp, x: v.x, pin: 1, ...(out.crlf ? { crlf: await windowsFiles(pin.sha, d, r.entries) } : {}) });
        if (v.files && p.files) p.files = [...new Set([...p.files, ...v.files])];
        if (r.entries.some((e) => e.link)) {
          const all = (await objects.tree(root)).entries;
          await linkTexts(all);
          forms(p, all, pin.sha, when, -9);
        }
      } catch (e) { (out.pinErrors ??= []).push(`${pin.sha}: ${e.message}`.slice(0, 200)); }
    }

    const bodies = await readBlobs(dir, objects, wanted);
    for (const p of plugins) {
      p.signals = signalsFromFiles(p._sig.map((e) => ({ path: e.path, text: (bodies.get(e.id) ?? '').toString('utf8') }))).map((s) => s.code);
      p.signals = [...new Set(p.signals)];
      const pj = p._sig.find((e) => e.path === '.claude-plugin/plugin.json');
      const v = pj && json(bodies.get(pj.id) ?? Buffer.alloc(0))?.version;
      if (typeof v === 'string') p.version = v.slice(0, 40);
      delete p._sig;
      for (const w of p.inst ?? []) { delete w.at; delete w.tree; }
      out.plugins.push(p);
    }
  } catch (e) {
    out.error = String(e.message).slice(0, 300);
  } finally {
    objects?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return out;
}

const seen = new Set();
if (fs.existsSync(resultsFile)) {
  for (const l of fs.readFileSync(resultsFile, 'utf8').split('\n')) if (l) seen.add(JSON.parse(l).repo.toLowerCase());
}
const queue = fs.readFileSync(targetsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  .filter((t, i) => i % PARTS === PART)
  .filter((t) => { const k = (t.repo ?? t.url).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
console.log(`${queue.length} repositories to read`);
const began = Date.now();
let n = 0, plugins = 0, errors = 0;
const stream = fs.createWriteStream(resultsFile, { flags: 'a' });
await Promise.all(Array.from({ length: JOBS }, async () => {
  while (queue.length && !(MINUTES && Date.now() - began > MINUTES * 60000)) {
    const t = queue.shift();
    let r = await collect(t);
    if (r.error && /packfile|flush|unable to access|early EOF|RPC|stopped|hung up|429|50\d/.test(r.error)) {
      await new Promise((ok) => setTimeout(ok, 5000));
      r = await collect(t);
    }
    stream.write(JSON.stringify(r) + '\n');
    n++; plugins += r.plugins.length; if (r.error) errors++;
    if (n % 200 === 0) console.log(`${n} read, ${plugins} plugins, ${errors} errors, ${queue.length} left, ${Math.round((Date.now() - began) / 1000)}s`);
  }
}));
stream.end();
console.log(`done: ${n} read, ${plugins} plugins, ${errors} errors, ${Math.round((Date.now() - began) / 1000)}s`);
