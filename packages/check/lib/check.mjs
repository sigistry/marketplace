/*
 * Compares what is on disk with the offline database and with what this command
 * saw before. Makes no network request: nothing here can open a connection, and
 * the one program it starts (git, on a local copy) is told not to fetch.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { alternativeIds, blobId, CODE, commitCode, execCode, fileCode, fingerprint, parseLsTree, pathCode, readFolder } from './fingerprint.mjs';
import { installedForm } from './installed.mjs';
import { hookSignals, isSignalFile, scriptSignals, serverSignals, signalsFromFiles, SIGNALS } from './signals.mjs';

const WINDOWS = process.platform === 'win32';
/** Files that appear by themselves after a plugin is used. They are always listed, never called a match. */
const GENERATED = /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$|(^|\/)__pycache__\/[^/]+\.pyc$/;
const DEPENDENCIES = /(^|\/)(node_modules|\.venv|venv)\//;
/** Claude Code installs the npm packages of a plugin that has a package.json and one of these. */
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'bun.lock', 'bun.lockb'];
const installedByClaude = (entries) => entries.some((e) => e.path === 'package.json') && entries.some((e) => LOCKFILES.includes(e.path));

const codes = (f, n = CODE) => new Set((f ?? '').match(n === 5 ? /.{5}/g : /.{4}/g) ?? []);

/** What a local marketplace copy says the installed commit held. */
function fromLocalClone(item) {
  if (!item.clone || !item.commit || !/^[0-9a-f]{40}$/.test(item.commit) || !fs.existsSync(path.join(item.clone, '.git'))) return null;
  const git = (...a) => execFileSync('git', ['-c', 'protocol.allow=never', '--no-optional-locks', ...a], {
    cwd: item.clone, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000,
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  });
  try {
    const local = parseLsTree(git('ls-tree', '-r', '-z', item.path ? `${item.commit}:${item.path}` : item.commit));
    local.forms = [local.entries];
    if (local.entries.some((e) => e.link)) {
      const texts = new Map();
      const read = (id) => { if (!texts.has(id)) { try { texts.set(id, git('cat-file', 'blob', id)); } catch { texts.set(id, null); } } return texts.get(id); };
      const all = parseLsTree(git('ls-tree', '-r', '-z', item.commit)).entries;
      for (const wide of [true, false]) { const f = installedForm(all, item.path ?? '', read, { wide }); if (f) local.forms.push(f.entries); }
    }
    return local;
  } catch { return null; }
}

/** The files of a local copy, by their whole ids: short codes collide in plugins with many thousand files. */
const exactly = (forms) => { const s = new Set(forms.flat().map((e) => `${e.id} ${e.link ? 1 : 0} ${e.path}`)); return { hasFile: (e) => s.has(`${e.id} ${e.link ? 1 : 0} ${e.path}`) }; };
const recordedCodes = (f) => { const s = codes(f); return { hasFile: (e) => s.has(fileCode(e)) }; };

/** Replace ids that differ only by line endings or Git LFS with the committed id. */
function settle(entries, known, all, convert = false) {
  const notes = new Set();
  const out = entries.map((e) => {
    if (e.link || e.done || (known && !convert && known.hasFile(e))) return e;
    for (const a of alternativeIds(e.file)) {
      const b = { ...e, id: a.id, link: !!a.link, lfs: a.why === 'Git LFS' };
      if (known ? known.hasFile(b) : all && a.why === 'line endings') { notes.add(a.why); return b; }
    }
    return e;
  });
  return { entries: out, notes };
}

function split(entries) {
  return { kept: entries.filter((e) => !GENERATED.test(e.path)), generated: entries.filter((e) => GENERATED.test(e.path)) };
}

/** The ways to read a folder whose line endings Git may have changed. The fingerprint decides which one is right. */
function* readings(set, known) {
  yield { entries: set, notes: new Set() };
  // The second round is for a file that only looks known, because its short code equals another file's by chance.
  for (const convert of known ? [false, true] : [false]) {
    const settled = settle(set, known, true, convert);
    yield settled;
    if (!known) return;
    // For a version whose files are not all listed: take every remaining Windows line ending as Git's.
    const rest = settle(settled.entries.map((e) => ({ ...e, done: known.hasFile(e) })), null, true);
    for (const n of settled.notes) rest.notes.add(n);
    yield rest;
  }
}

/** Compare a folder with a list of accepted versions. Returns the version it equals, if any. */
function compare(disk, versions, known, { crlf, sub = [], installs }) {
  const tries = [];
  // Git records only the address of a submodule, not its files.
  const base = disk.filter((e) => !sub.some((s) => e.path.startsWith(s + '/')));
  const outside = disk.filter((e) => !base.includes(e));
  tries.push([base, outside]);
  const g = split(base);
  if (g.generated.length) tries.push([g.kept, [...outside, ...g.generated]]);
  const packages = installs ? DEPENDENCIES : installedByClaude(base) ? /^node_modules\// : null;
  if (packages) {
    const kept = g.kept.filter((e) => !packages.test(e.path));
    if (kept.length < g.kept.length) { const k = new Set(kept); tries.push([kept, disk.filter((e) => !k.has(e))]); }
  }
  for (const [set, extra] of tries) {
    for (const s of readings(set, known)) {
      const fp = fingerprint(s.entries);
      const x = execCode(s.entries);
      const same = versions.filter((v) => v.fp === fp);
      if (!same.length) continue;
      const hit = same.find((v) => WINDOWS || v.x === x) ?? same[0];
      let lines = s.notes.has('line endings') && !WINDOWS && !crlf;
      if (typeof hit.crlf === 'string' && !WINDOWS) {
        // The author chose Windows line endings for exactly these files: no more, and no fewer.
        const want = codes(hit.crlf, 5);
        const raw = new Map(set.map((e) => [e.path, e.id]));
        lines = s.entries.some((e) => {
          const converted = raw.get(e.path) !== e.id;
          if (!want.has(pathCode(e.path))) return converted && !e.lfs;
          if (converted || e.link) return false;
          const b = fs.readFileSync(e.file);
          return b.includes(10) && !b.includes('\r\n') && !b.subarray(0, 8000).includes(0);
        });
      }
      return { hit, same, extra, modes: !WINDOWS && hit.x !== x, lines };
    }
  }
  return null;
}

/** Name the files that are not in the record. */
function differences(disk, known, count) {
  if (!known) return null;
  const s = settle(disk, known, false).entries;
  const odd = s.filter((e) => !known.hasFile(e)).map((e) => e.path);
  return { files: odd, missing: Math.max(0, (count ?? 0) - (s.length - odd.length)) };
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

const unpack = (r) => [...r.v, ...(r.i ?? [])].map(([c, since, d, fp, x, crlf]) => ({ c, since: since || c, d, fp, x: x || '', crlf }));
const sameCommit = (a, b) => typeof b === 'string' && b.length >= 7 && !!a && (a.startsWith(b) || b.startsWith(a));

/** The recorded versions that a commit belongs to. Usually a plugin did not change in the very commit that was installed. */
function versionsAt(record, versions, commit) {
  if (typeof commit !== 'string') return [];
  const exact = versions.filter((v) => sameCommit(v.c, commit) || sameCommit(v.since, commit));
  if (exact.length || !record.h || !/^[0-9a-f]{40}$/.test(commit)) return exact;
  const order = record.h.match(/.{5}/g);
  const place = (sha) => order.indexOf(commitCode(sha));
  const i = place(commit);
  return i < 0 ? [] : versions.filter((v) => { const a = place(v.c), b = place(v.since); return a >= 0 && b >= 0 && a <= i && i <= b; });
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

function checkFolder(item, db, found) {
  if (item.missing) return { status: 'unreadable', detail: `its folder is missing: ${item.dir}`, later: [] };
  const { entries, unreadable } = item.disk;
  const later = pluginSignals(entries, item.entry);
  if (unreadable.length) return { status: 'unreadable', detail: `could not read ${unreadable.slice(0, 3).join(', ')}`, later, files: unreadable };
  const print = fingerprint(entries) + '.' + execCode(entries);
  const installs = later.some((s) => s.code === 'installs-packages');
  const res = { print, later };

  const own = item.repo ? db.repo(item.repo) : [];
  const record = own.find((r) => r.p === item.path) ?? (own.length ? own.find((r) => r.n.includes(item.name) && !item.path) : undefined);
  const label = (r, v) => ({ repo: r.r, path: r.p, commit: v.c, date: v.d });
  const accept = (m, r, v) => {
    if (m.modes) return { ...res, status: 'changed', detail: 'which files may be run as programs differs from the recorded version', match: label(r, v), files: [] };
    if (m.lines) return { ...res, status: 'changed', detail: 'line endings differ from the recorded version', match: label(r, v), files: [] };
    if (m.extra.length) return { ...res, ...added(m.extra, record?.sub && m.extra.some((e) => record.sub.some((s) => e.path.startsWith(s + '/')))), match: label(r, v) };
    const review = db.reviewed.find((x) => x.fp === v.fp);
    return { ...res, status: review ? 'reviewed' : 'recorded', match: label(r, v), ...(review ? { review: { id: review.id, date: review.date } } : {}) };
  };

  if (record) {
    const versions = unpack(record);
    let known = record.f ? recordedCodes(record.f) : null;
    // Codes only guide how line endings are read; the proof is the fingerprint. So a local copy may stand in for them.
    if (!known && WINDOWS) { const local = fromLocalClone(item); if (local) known = exactly(local.forms); }
    const at = versionsAt(record, versions, item.commit);
    const m = compare(entries, versions, known, { crlf: record.crlf, sub: record.sub, installs });
    if (m) {
      if (at.length && !m.same.some((v) => at.includes(v))) {
        return { ...res, status: 'changed', detail: `installed as commit ${item.commit.slice(0, 7)}, but holds the files of ${m.hit.c.slice(0, 7)}`, match: label(record, at[0]), files: [] };
      }
      return accept(m, record, m.hit);
    }
    const diff = record.f && !(record.fn && at.length && at[0].fp !== versions[0].fp) ? differences(entries, known, record.c) : null;
    // Links that lead out of the folder were copied, and the record does not say what they held at this commit.
    if (at.length && !(record.i && versionsAt(record, unpack({ v: record.i }), item.commit).length)) {
      const local = fromLocalClone(item);
      if (local && local.forms.length > 1 && at.some((v) => v.fp === fingerprint(local.entries)) && local.forms.slice(1).some((f) => fingerprint(f) === fingerprint(entries) && (WINDOWS || execCode(f) === execCode(entries)))) {
        return { ...res, status: 'unrecorded', detail: 'it holds copies of files from outside its folder that are not in the database; they equal the marketplace copy on this computer', match: label(record, at[0]) };
      }
    }
    if (at.length) return { ...res, status: 'changed', detail: `differs from what ${record.r} published at ${at[0].c.slice(0, 7)}`, match: label(record, at[0]), files: diff?.files ?? null, missing: diff?.missing };
    item.near = diff && { files: diff.files, missing: diff.missing };
  } else {
    const raw = found.get(fingerprint(entries)) ?? found.get(fingerprint(split(entries).kept));
    if (raw && !item.repo) {
      const versions = [...unpack(raw), ...(raw.k ?? []).map((fp) => ({ c: raw.v[0][0], since: raw.v[0][0], d: raw.v[0][2], fp, x: null }))];
      const m = compare(entries, versions, raw.f ? recordedCodes(raw.f) : null, { installs: false });
      if (m) return accept({ ...m, modes: m.hit.x === null ? false : m.modes }, raw, m.hit);
    }
  }

  const local = fromLocalClone(item);
  if (local) {
    const known = exactly(local.forms);
    const m = compare(entries, local.forms.map((f) => ({ fp: fingerprint(f), x: execCode(f), c: item.commit })), known, { crlf: true, sub: local.submodules, installs });
    if (!m || m.modes) {
      const diff = differences(entries, known, local.entries.length);
      return { ...res, status: 'changed', detail: `differs from commit ${item.commit.slice(0, 7)} in the marketplace copy on this computer`, files: diff.files, missing: diff.missing };
    }
    if (m.extra.length) return { ...res, ...added(m.extra, local.submodules.length > 0) };
    return { ...res, status: record ? 'unrecorded' : 'unknown', detail: `${record ? 'this version is not in the database' : 'not in the database'}; it equals the marketplace copy on this computer`, near: item.near };
  }
  if (record) return { ...res, status: 'unrecorded', detail: 'this plugin is in the database, this version is not', near: item.near };
  return { ...res, status: 'unknown', detail: !item.repo ? 'no public record has these files' : own.length ? `${item.repo} is in the database, this plugin of it is not` : `${item.repo} is not in the database` };
}

/** A marketplace list that differs from the commit it was downloaded at. */
function checkMarketplace(item) {
  const rel = path.relative(item.clone, item.from).replace(/\\/g, '/');
  const quiet = { status: 'recorded', later: [], hide: true };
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

export function check(items, db, { seen = {}, now = new Date() } = {}) {
  for (const i of items) {
    if (!i.dir) continue;
    if (!fs.existsSync(i.dir)) { i.missing = true; continue; }
    i.disk = readFolder(i.dir, { git: i.loose || i.git });
    if (i.ignore) i.disk.entries = i.disk.entries.filter((e) => !i.ignore.includes(e.path));
  }
  // Skills and plugins with no known source are looked up by their files.
  const loose = items.filter((i) => i.disk && !i.repo);
  const found = db.byFingerprint([...new Set(loose.flatMap((i) => [fingerprint(i.disk.entries), fingerprint(split(i.disk.entries).kept)]))]);
  const next = { ...seen };
  const results = items.map((i) => {
    const r = i.kind === 'marketplace' ? checkMarketplace(i) : i.def ? checkDefinition(i) : checkFolder(i, db, found);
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
      const settled = r.status === 'reviewed' || r.status === 'recorded' || r.status === 'extra' || r.status === 'changed';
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
      status: r.status, detail: r.detail, match: r.match, review: r.review, files: r.files, missing: r.missing || undefined, near: r.near, later: [...once.values()], key, print: r.print, packages: r.packages,
    };
  }).filter(Boolean);
  return { results, seen: next };
}
