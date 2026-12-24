/*
 * Compares what is on disk with what source.mjs found at the public source, and
 * with what this command saw before. Nothing in this file uses the network.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { alternativeIds, blobId, execCode, fingerprint, parseLsTree, readFolder } from './fingerprint.mjs';
import { installedForm } from './installed.mjs';
import { lookUp } from './source.mjs';
import { hookSignals, isSignalFile, scriptSignals, serverSignals, signalsFromFiles, SIGNALS } from './signals.mjs';

const WINDOWS = process.platform === 'win32';
/** Files that appear by themselves after a plugin is used. They are always listed, never called a match. */
const GENERATED = /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$|(^|\/)__pycache__\/[^/]+\.pyc$/;
const DEPENDENCIES = /(^|\/)(node_modules|\.venv|venv)\//;
/** Claude Code installs the npm packages of a plugin that has a package.json and one of these. */
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'bun.lock', 'bun.lockb'];
const installedByClaude = (entries) => entries.some((e) => e.path === 'package.json') && entries.some((e) => LOCKFILES.includes(e.path));

/** What a local marketplace copy says the installed commit held. Used only when the public source gives no answer. */
function fromLocalClone(item) {
  if (!item.clone || !item.commit || !/^[0-9a-f]{40}$/.test(item.commit) || !fs.existsSync(path.join(item.clone, '.git'))) return null;
  const git = (...a) => execFileSync('git', ['-c', 'protocol.allow=never', '--no-optional-locks', ...a], {
    cwd: item.clone, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000,
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  });
  try {
    const local = parseLsTree(git('ls-tree', '-r', '-z', item.path ? `${item.commit}:${item.path}` : item.commit));
    const forms = [local.entries];
    if (local.entries.some((e) => e.link)) {
      const texts = new Map();
      const read = (id) => { if (!texts.has(id)) { try { texts.set(id, git('cat-file', 'blob', id)); } catch { texts.set(id, null); } } return texts.get(id); };
      const all = parseLsTree(git('ls-tree', '-r', '-z', item.commit)).entries;
      for (const wide of [true, false]) { const f = installedForm(all, item.path ?? '', read, { wide }); if (f) forms.push(f.entries); }
    }
    return { forms, sub: local.submodules, crlf: null };
  } catch { return null; }
}

const row = (e) => `${e.id} ${e.link ? 1 : 0} ${e.path}`;

/** Replace ids that differ only by line endings or Git LFS with the published id. */
function settle(entries, known) {
  let lines = false;
  const out = entries.map((e) => {
    if (e.link || known.has(row(e))) return e;
    for (const a of alternativeIds(e.file)) {
      const b = { ...e, id: a.id, link: !!a.link, lfs: a.why === 'Git LFS' };
      if (known.has(row(b))) { lines ||= a.why === 'line endings'; return b; }
    }
    return e;
  });
  return { entries: out, lines };
}

/** Compare a folder on disk with every genuine form of the published one. */
function compare(disk, { forms, sub, crlf }, installs) {
  const known = new Set(forms.flat().map(row));
  // Git records only the address of a submodule, not its files.
  const base = disk.filter((e) => !sub.some((s) => e.path.startsWith(s + '/')));
  const outside = disk.filter((e) => !base.includes(e));
  const tries = [[base, outside]];
  // What the author published is never set aside, even when it looks like a cache or a package.
  const published = new Set(forms.flat().map((e) => e.path));
  const generated = base.filter((e) => GENERATED.test(e.path) && !published.has(e.path));
  const kept = base.filter((e) => !generated.includes(e));
  if (generated.length) tries.push([kept, [...outside, ...generated]]);
  const packages = installs ? DEPENDENCIES : installedByClaude(base) ? /^node_modules\// : null;
  if (packages) {
    const rest = new Set(kept.filter((e) => !packages.test(e.path) || published.has(e.path)));
    if (rest.size < kept.length) tries.push([[...rest], disk.filter((e) => !rest.has(e))]);
  }
  const wanted = forms.map((f) => ({ fp: fingerprint(f), x: execCode(f) }));
  for (const [set, extra] of tries) {
    const settled = settle(set, known);
    const fp = fingerprint(settled.entries);
    const same = wanted.filter((w) => w.fp === fp);
    if (!same.length) continue;
    const x = execCode(settled.entries);
    let lines = false;
    if (!WINDOWS && crlf) {
      // The author chose Windows line endings for exactly these files: no more, and no fewer.
      const raw = new Map(set.map((e) => [e.path, e.id]));
      lines = settled.entries.some((e) => {
        const converted = raw.get(e.path) !== e.id;
        if (!crlf.has(e.path)) return converted && !e.lfs;
        if (converted || e.link) return false;
        const b = fs.readFileSync(e.file);
        return b.includes(10) && !b.includes('\r\n') && !b.subarray(0, 8000).includes(0);
      });
    }
    return { extra, modes: !WINDOWS && !same.some((w) => w.x === x), lines };
  }
  return null;
}

/** Name the files that differ from the published ones, in the form that is closest. */
function differences(disk, { forms }) {
  let best;
  for (const f of forms) {
    const known = new Set(f.map(row));
    const now = settle(disk, known).entries;
    const here = new Set(now.map((e) => e.path));
    const d = { files: now.filter((e) => !known.has(row(e))).map((e) => e.path), missing: f.filter((e) => !here.has(e.path)).map((e) => e.path) };
    if (!best || d.files.length + d.missing.length < best.files.length + best.missing.length) best = d;
  }
  return best;
}

/** Files that were added and cannot be compared, with package folders as one line. */
function added(extra, sub) {
  const packages = extra.filter((e) => DEPENDENCIES.test(e.path));
  const rest = extra.filter((e) => !DEPENDENCIES.test(e.path));
  const folders = new Map();
  for (const e of packages) { const f = e.path.match(/^(.*?(?:node_modules|\.venv|venv)\/)/)[1]; folders.set(f, (folders.get(f) ?? 0) + 1); }
  return {
    status: 'extra',
    detail: sub ? 'the published files are intact; it includes other repositories (submodules) whose files are not compared' : packages.length ? 'the published files are intact; the packages installed with it have no public record here' : 'the published files are intact; files added since cannot be compared',
    files: [...[...folders].map(([f, n]) => `${f} (${n} files)`), ...rest.map((e) => e.path)],
    // Remembered, so an edit inside the packages is noticed from the second check on.
    packages: packages.length ? fingerprint(packages.filter((e) => !GENERATED.test(e.path))) : undefined,
  };
}

const hash = (s) => crypto.createHash('sha256').update(s).digest('base64url').slice(0, 22);

function pluginSignals(entries, entry) {
  const files = entries.filter((e) => !e.link && isSignalFile(e.path)).slice(0, 2000).map((e) => {
    try { return fs.statSync(e.file).size > 2e6 ? null : { path: e.path, text: fs.readFileSync(e.file, 'utf8') }; } catch { return null; }
  }).filter(Boolean);
  // Hooks and servers written in the marketplace list run like the plugin's own.
  const listed = entry && Object.fromEntries(['hooks', 'mcpServers', 'lspServers'].filter((k) => entry[k] && typeof entry[k] === 'object').map((k) => [k, entry[k]]));
  if (!listed || !Object.keys(listed).length) return signalsFromFiles(files);
  const rest = files.filter((f) => f.path !== '.claude-plugin/plugin.json');
  const more = signalsFromFiles([...rest, { path: '.claude-plugin/plugin.json', text: JSON.stringify(listed) }]).map((s) => ({ ...s, where: s.where.replace('.claude-plugin/plugin.json', 'marketplace list') }));
  return [...signalsFromFiles(files), ...more];
}

/** Local files that a hook or server definition starts, so that editing the script counts as a change. */
function startedFiles(def, from) {
  const text = [def.command, ...(Array.isArray(def.args) ? def.args : [])].filter((s) => typeof s === 'string').join(' ');
  const project = path.dirname(/[\\/]\.claude[\\/]/.test(from) ? path.dirname(from) : from);
  const out = [];
  for (const w of text.match(/"[^"]*"|'[^']*'|[^\s"';|&]+/g) ?? []) {
    let p = w.replace(/^["']|["']$/g, '').replace(/^~(?=[\\/])|\$\{?HOME\}?/, process.env.HOME ?? process.env.USERPROFILE ?? '~').replace(/\$\{?CLAUDE_PROJECT_DIR\}?/, project);
    if (!/[\\/.]/.test(p) || p.startsWith('-')) continue;
    p = path.resolve(project, p);
    try { const st = fs.statSync(p); if (st.isFile() && st.size < 5e6 && !/^\/(usr|bin|opt|nix)\//.test(p)) out.push(p); } catch { /* not a file */ }
  }
  return [...new Set(out)];
}

function checkDefinition(item) {
  const { event, ...def } = item.def;
  const files = startedFiles(def, item.from);
  const stable = JSON.stringify(def, (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v));
  // Settings can hold keys and tokens: only a hash of them is ever kept.
  const print = hash([event ?? '', stable, ...files.map((f) => hash(fs.readFileSync(f)))].join('\n'));
  const later = item.kind === 'mcp' ? serverSignals(def) : hookSignals(def);
  for (const f of files) later.push(...scriptSignals(f, fs.readFileSync(f, 'utf8')).map((s) => ({ ...s, where: f })));
  return { status: 'yours', print, later, detail: files.length ? `starts ${files.map((f) => path.basename(f)).join(', ')}` : undefined };
}

function checkFolder(item) {
  if (item.missing) return { status: 'unreadable', detail: `its folder is missing: ${item.dir}`, later: [] };
  const { entries, unreadable } = item.disk;
  const later = pluginSignals(entries, item.entry);
  if (unreadable.length) return { status: 'unreadable', detail: `could not read ${unreadable.slice(0, 3).join(', ')}`, later, files: unreadable };
  const res = { print: fingerprint(entries) + '.' + execCode(entries), later };
  const installs = later.some((s) => s.code === 'installs-packages');

  const s = item.source;
  if (s?.forms) {
    const match = { repo: item.repo, path: item.path, commit: s.commit, date: s.date };
    const short = s.commit.slice(0, 7);
    const m = compare(entries, s, installs);
    if (!m && s.guessed) return { ...res, status: 'unconfirmed', detail: `${s.guessed}, and the files differ from its newest version` };
    if (!m) return { ...res, status: 'changed', detail: `differs from what ${item.repo} published at ${short}`, match, ...differences(entries, s) };
    if (m.modes) return { ...res, status: 'changed', detail: `which files may be run as programs differs from ${item.repo} at ${short}`, match, files: [] };
    if (m.lines) return { ...res, status: 'changed', detail: `line endings differ from ${item.repo} at ${short}`, match, files: [] };
    if (m.extra.length) return { ...res, ...added(m.extra, m.extra.some((e) => s.sub.some((d) => e.path.startsWith(d + '/')))), match };
    return { ...res, status: s.review ? 'reviewed' : 'matches', match, note: s.note, ...(s.review ? { review: s.review } : {}) };
  }

  // No answer from the public source. A marketplace copy on this computer can still show a change, but proves no match.
  const why = s?.detail ?? (item.offline ? 'not looked up (--offline)' : !item.repo ? (item.entry?.source?.package ? `installed from the package ${item.entry.source.package}, which is not compared yet` : 'nothing here says where it came from') : `${item.repo} is not a public address`);
  const status = s?.unreached ? 'unreached' : item.repo ? 'unconfirmed' : 'unknown';
  const local = fromLocalClone(item);
  if (local) {
    const m = compare(entries, local, installs);
    if (!m || m.modes) return { ...res, status: 'changed', detail: `${why}; it differs from commit ${item.commit.slice(0, 7)} in the marketplace copy on this computer`, ...(m ? { files: [] } : differences(entries, local)) };
    if (m.extra.length) return { ...res, ...added(m.extra, local.sub.length > 0) };
    return { ...res, status, detail: `${why}; it equals the marketplace copy on this computer` };
  }
  return { ...res, status, detail: why };
}

/** A marketplace list that differs from the commit it was downloaded at. */
function checkMarketplace(item) {
  const rel = path.relative(item.clone, item.from).replace(/\\/g, '/');
  const quiet = { status: 'matches', later: [], hide: true };
  if (!fs.existsSync(path.join(item.clone, '.git'))) return quiet;
  let want;
  try {
    want = execFileSync('git', ['-c', 'protocol.allow=never', '--no-optional-locks', 'rev-parse', '--verify', '-q', `HEAD:${rel}`], {
      cwd: item.clone, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000, env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
    }).trim();
  } catch { return quiet; }
  if (blobId(fs.readFileSync(item.from)) === want || alternativeIds(item.from).some((a) => a.id === want)) return quiet;
  return { status: 'changed', detail: 'this marketplace list was edited on this computer; it can add hooks and servers to a plugin', later: [], files: [rel] };
}

/** What makes an item the same item next time. A new commit is an update, not a change. */
const keyOf = (i) => [i.agent, i.kind, i.scope ?? '', i.from ?? '', i.id, i.kind === 'plugin' && !i.loose ? i.commit ?? i.version ?? '' : i.loose ? i.dir : ''].join('|');

export async function check(items, { seen = {}, now = new Date(), offline = false } = {}) {
  for (const i of items) {
    if (!i.dir) continue;
    if (!fs.existsSync(i.dir)) { i.missing = true; continue; }
    i.disk = readFolder(i.dir, { git: i.loose || i.git });
    if (i.ignore) i.disk.entries = i.disk.entries.filter((e) => !i.ignore.includes(e.path));
  }
  for (const i of items) i.offline = offline;
  const { problem } = offline ? {} : await lookUp(items);
  const next = { ...seen };
  const results = items.map((i) => {
    const r = i.kind === 'marketplace' ? checkMarketplace(i) : i.def ? checkDefinition(i) : checkFolder(i);
    if (r.hide) return null;
    const key = keyOf(i);
    const before = seen[key];
    if (r.packages) {
      const old = seen[`${key}|packages`];
      if (old && old.print !== r.packages) {
        r.status = 'changed';
        r.detail = `the packages installed with it changed since you checked on ${old.date}`;
      } else next[`${key}|packages`] = old ?? { print: r.packages, date: now.toISOString().slice(0, 10) };
    }
    if (r.print) {
      const settled = r.status === 'reviewed' || r.status === 'matches' || r.status === 'extra' || r.status === 'changed';
      if (before && before.print !== r.print && !settled) {
        r.was = r.status;
        r.status = 'changed';
        r.detail = `changed since you checked it on ${before.date}`;
      } else if (before?.accepted && before.print === r.print && r.status === 'changed') {
        r.status = 'accepted';
        r.detail = `differs from the published files; you accepted this on ${before.date}`;
      } else if (r.status !== 'changed' && before?.print !== r.print) next[key] = { print: r.print, date: now.toISOString().slice(0, 10) };
    }
    const once = new Map();
    for (const s of r.later ?? []) { const k = `${s.code}|${s.what}`; if (!once.has(k)) once.set(k, { ...s, canChange: SIGNALS[s.code].change }); }
    return {
      kind: i.kind, agent: i.agent, id: i.id, ...(i.version ? { version: i.version } : {}), ...(i.commit ? { commit: i.commit } : {}), scope: i.scope, enabled: i.enabled,
      ...(i.dir ? { path: i.dir } : { path: i.from }), ...(i.repo ? { source: { repo: i.repo, path: i.path } } : {}),
      status: r.status, detail: r.detail, match: r.match, review: r.review, files: r.files, missing: r.missing?.length ? r.missing : undefined, note: r.note, later: [...once.values()], key, print: r.print, packages: r.packages,
    };
  }).filter(Boolean);
  return { results, seen: next, problem };
}
