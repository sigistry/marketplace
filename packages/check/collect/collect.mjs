#!/usr/bin/env node
/*
 * Records fingerprints of every plugin in a list of public repositories.
 *
 * Reads git data only. Nothing from a repository is run, and no working copy is
 * ever written: files are read as git objects.
 *
 * Usage: node collect.mjs <targets.jsonl> <results.jsonl> [--jobs 16] [--depth 40] [--minutes N]
 *   targets: {"repo":"owner/name"} or {"url":"https://...git"}, optional "pins":[{"sha","path"}]
 * Repositories already present in results are skipped, so a run can be resumed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fingerprint, execCode, fileCode, parseLsTree } from '../lib/fingerprint.mjs';
import { signalsFromFiles, isSignalFile } from '../lib/signals.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : Number(args.splice(i, 2)[1]); };
const JOBS = opt('jobs', 16);
const DEPTH = opt('depth', 40);
const MINUTES = opt('minutes', 0);
const [targetsFile, resultsFile] = args;
const MAX_FILES = 20000;
const KEEP = 20;

const env = {
  ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', GIT_CONFIG_NOSYSTEM: '1',
  GIT_ASKPASS: 'true', GIT_NO_REPLACE_OBJECTS: '1',
};
const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=never', '-c', 'protocol.ext.allow=never',
  '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'transfer.fsckObjects=false'];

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

/** Fetch the given blobs in one request, then read them. */
async function readBlobs(dir, ids) {
  ids = [...new Set(ids)];
  if (!ids.length) return new Map();
  await git(dir, ['-c', 'fetch.negotiationAlgorithm=noop', 'fetch', '-q', '--no-tags', '--no-write-fetch-head',
    '--recurse-submodules=no', '--filter=blob:none', '--stdin', 'origin'], { input: ids.join('\n') + '\n' });
  const buf = await git(dir, ['cat-file', '--batch'], { input: ids.join('\n') + '\n', binary: true });
  const map = new Map();
  let i = 0;
  while (i < buf.length) {
    const nl = buf.indexOf(10, i);
    const [id, type, size] = buf.subarray(i, nl).toString().split(' ');
    if (type !== 'blob') { i = nl + 1; continue; }
    map.set(id, buf.subarray(nl + 1, nl + 1 + Number(size)));
    i = nl + 1 + Number(size) + 1;
  }
  return map;
}

const clean = (p) => {
  const n = path.posix.normalize(String(p || '.').replace(/\\/g, '/')).replace(/\/+$/, '').replace(/^\.\/?/, '');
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
  try {
    await git(dir, ['init', '-q', '--bare']);
    await git(dir, ['remote', 'add', 'origin', url]);
    await git(dir, ['config', 'remote.origin.promisor', 'true']);
    await git(dir, ['config', 'remote.origin.partialclonefilter', 'blob:none']);
    const fetch = (what, depth) => git(dir, ['fetch', '-q', '--no-tags', '--recurse-submodules=no', '--filter=blob:none', `--depth=${depth}`, 'origin', what]);
    await fetch('HEAD', DEPTH);
    const log = (await git(dir, ['log', '--first-parent', '--format=%H %cs', 'FETCH_HEAD'])).trim().split('\n').map((l) => l.split(' '));
    out.head = log[0][0];
    const { entries, submodules } = parseLsTree(await git(dir, ['ls-tree', '-r', '-z', out.head]));
    if (entries.length > 150000) throw new Error('too many files');

    const manifests = entries.filter((e) => /(^|\/)\.claude-plugin\/(plugin|marketplace)\.json$/.test(e.path) && !e.link).slice(0, 3000);
    const attrs = entries.filter((e) => /(^|\/)\.gitattributes$/.test(e.path) && !e.link).slice(0, 50);
    const blobs = await readBlobs(dir, [...manifests, ...attrs].map((e) => e.id));
    // These repositories have Windows line endings on every system, by their own choice.
    if (attrs.some((e) => /eol=crlf/.test(blobs.get(e.id) ?? ''))) out.crlf = true;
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
    const treeAt = await git(dir, ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
      { input: log.flatMap(([c]) => dirs.map((d) => `${c}:${d}\n`)).join('') });
    const rows = treeAt.split('\n');
    const lsCache = new Map([[out.head, { entries, submodules }]]);
    const ls = async (c, d) => {
      if (c === out.head) return describe(entries, d, submodules);
      const k = `${c}:${d}`;
      if (!lsCache.has(k)) lsCache.set(k, parseLsTree(await git(dir, ['ls-tree', '-r', '-z', d ? `${c}:${d}` : c])));
      const r = lsCache.get(k);
      lsCache.delete(k);
      return describe(r.entries, '', r.submodules);
    };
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
        const [id, type] = (rows[ci * dirs.length + di] || '').split(' ');
        if (type !== 'tree') break;
        if (id === prev) spans[spans.length - 1].first = ci;
        else { if (spans.length === KEEP) break; spans.push({ ci, first: ci }); prev = id; }
      }
      const limit = dirs.length > 60 ? 4 : now.n > 2000 ? 3 : KEEP;
      for (const s of spans.slice(0, limit)) {
        const v = s.ci === 0 ? now : await ls(log[s.ci][0], d);
        p.versions.push({ c: log[s.ci][0], ...(s.first !== s.ci ? { since: log[s.first][0] } : {}), d: log[s.first][1], fp: v.fp, x: v.x });
      }
      plugins.push(p);
      const files = under(entries, d);
      p._sig = files.filter((e) => !e.link && isSignalFile(e.path)).slice(0, 60);
      wanted.push(...p._sig.map((e) => e.id));
    }

    // Commits that marketplaces pin: that is the version people really install.
    for (const pin of (t.pins ?? []).slice(0, 40)) {
      const d = clean(pin.path);
      if (d === null) continue;
      try {
        const have = await git(dir, ['cat-file', '-e', `${pin.sha}^{commit}`], { timeout: 20000 }).then(() => true, () => false);
        if (!have) await fetch(pin.sha, 1);
        const r = parseLsTree(await git(dir, ['ls-tree', '-r', '-z', d ? `${pin.sha}:${d}` : pin.sha]));
        const v = describe(r.entries, '', r.submodules);
        const when = (await git(dir, ['log', '-1', '--format=%cs', pin.sha])).trim();
        let p = plugins.find((q) => q.path === d);
        if (!p) plugins.push(p = { path: d, names: [], count: v.n, files: v.files, skills: v.skills, versions: [], _sig: [] });
        if (pin.name && !p.names.includes(pin.name)) p.names.push(pin.name);
        if (!p.versions.some((w) => w.fp === v.fp && w.c === pin.sha)) p.versions.push({ c: pin.sha, d: when, fp: v.fp, x: v.x, pin: 1 });
        if (v.files && p.files) p.files = [...new Set([...p.files, ...v.files])];
      } catch (e) { (out.pinErrors ??= []).push(`${pin.sha}: ${e.message}`.slice(0, 200)); }
    }

    const bodies = await readBlobs(dir, wanted);
    for (const p of plugins) {
      p.signals = signalsFromFiles(p._sig.map((e) => ({ path: e.path, text: (bodies.get(e.id) ?? '').toString('utf8') }))).map((s) => s.code);
      p.signals = [...new Set(p.signals)];
      const pj = p._sig.find((e) => e.path === '.claude-plugin/plugin.json');
      const v = pj && json(bodies.get(pj.id) ?? Buffer.alloc(0))?.version;
      if (typeof v === 'string') p.version = v.slice(0, 40);
      delete p._sig;
      out.plugins.push(p);
    }
  } catch (e) {
    out.error = String(e.message).slice(0, 300);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return out;
}

const seen = new Set();
if (fs.existsSync(resultsFile)) {
  for (const l of fs.readFileSync(resultsFile, 'utf8').split('\n')) if (l) seen.add(JSON.parse(l).repo.toLowerCase());
}
const queue = fs.readFileSync(targetsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  .filter((t) => { const k = (t.repo ?? t.url).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
console.log(`${queue.length} repositories to read`);
const began = Date.now();
let n = 0, plugins = 0, errors = 0;
const stream = fs.createWriteStream(resultsFile, { flags: 'a' });
await Promise.all(Array.from({ length: JOBS }, async () => {
  while (queue.length && !(MINUTES && Date.now() - began > MINUTES * 60000)) {
    const r = await collect(queue.shift());
    stream.write(JSON.stringify(r) + '\n');
    n++; plugins += r.plugins.length; if (r.error) errors++;
    if (n % 200 === 0) console.log(`${n} read, ${plugins} plugins, ${errors} errors, ${queue.length} left, ${Math.round((Date.now() - began) / 1000)}s`);
  }
}));
stream.end();
console.log(`done: ${n} read, ${plugins} plugins, ${errors} errors, ${Math.round((Date.now() - began) / 1000)}s`);
