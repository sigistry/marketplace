/*
 * Compares what is on disk with the offline database and with what this command
 * saw before. Makes no network request: nothing here can open a connection, and
 * the one program it starts (git, on a local copy) is told not to fetch.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { alternativeIds, execCode, fileCode, fingerprint, parseLsTree, readFolder } from './fingerprint.mjs';
import { hookSignals, isSignalFile, scriptSignals, serverSignals, signalsFromFiles, SIGNALS } from './signals.mjs';

const WINDOWS = process.platform === 'win32';
/** Files that appear by themselves after a plugin is used. They are always listed, never called a match. */
const GENERATED = /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$|(^|\/)__pycache__\/[^/]+\.pyc$/;
const DEPENDENCIES = /(^|\/)(node_modules|\.venv|venv)\//;
/** Claude Code installs the npm packages of a plugin that has a package.json and one of these. */
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'bun.lock', 'bun.lockb'];
const installedByClaude = (entries) => entries.some((e) => e.path === 'package.json') && entries.some((e) => LOCKFILES.includes(e.path));

const codes = (f) => new Set((f ?? '').match(/.{5}/g) ?? []);

/** What a local marketplace copy says the installed commit held. */
function fromLocalClone(item) {
  if (!item.clone || !item.commit || !/^[0-9a-f]{40}$/.test(item.commit) || !fs.existsSync(path.join(item.clone, '.git'))) return null;
  try {
    const out = execFileSync('git', ['-c', 'protocol.allow=never', '--no-optional-locks', 'ls-tree', '-r', '-z', item.path ? `${item.commit}:${item.path}` : item.commit], {
      cwd: item.clone, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000,
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    });
    return parseLsTree(out);
  } catch { return null; }
}

/** Replace ids that differ only by line endings or Git LFS with the committed id. */
function settle(entries, known, all) {
  const notes = new Set();
  const out = entries.map((e) => {
    if (e.link || (known && known.has(fileCode(e)))) return e;
    for (const a of alternativeIds(e.file)) {
      const b = { ...e, id: a.id };
      if (known ? known.has(fileCode(b)) : all && a.why === 'line endings') { notes.add(a.why); return b; }
    }
    return e;
  });
  return { entries: out, notes };
}

function split(entries) {
  return { kept: entries.filter((e) => !GENERATED.test(e.path)), generated: entries.filter((e) => GENERATED.test(e.path)) };
}

/** Compare a folder with a list of accepted versions. Returns the version it equals, if any. */
function compare(disk, versions, known, { crlf, sub = [], installs }) {
  const tries = [];
  const base = disk.filter((e) => !sub.some((s) => e.path.startsWith(s + '/')));
  tries.push([base, []]);
  const g = split(base);
  if (g.generated.length) tries.push([g.kept, g.generated]);
  const packages = installs ? DEPENDENCIES : installedByClaude(base) ? /^node_modules\// : null;
  if (packages) {
    const kept = g.kept.filter((e) => !packages.test(e.path));
    if (kept.length < g.kept.length) tries.push([kept, base.filter((e) => !kept.includes(e))]);
  }
  for (const [set, extra] of tries) {
    for (const s of [{ entries: set, notes: new Set() }, settle(set, known, true)]) {
      const fp = fingerprint(s.entries);
      const x = execCode(s.entries);
      const same = versions.filter((v) => v.fp === fp);
      if (!same.length) continue;
      const hit = same.find((v) => WINDOWS || v.x === x) ?? same[0];
      const lines = s.notes.has('line endings') && !WINDOWS && !crlf;
      return { hit, same, extra, modes: !WINDOWS && hit.x !== x, lines };
    }
  }
  return null;
}

/** Name the files that are not in the record. */
function differences(disk, known, count) {
  if (!known) return null;
  const s = settle(disk, known, false).entries;
  const odd = s.filter((e) => !known.has(fileCode(e))).map((e) => e.path);
  return { files: odd, missing: Math.max(0, (count ?? 0) - (s.length - odd.length)) };
}

/** Files that were added and cannot be compared, with package folders as one line. */
function added(extra) {
  const packages = extra.filter((e) => DEPENDENCIES.test(e.path));
  const rest = extra.filter((e) => !DEPENDENCIES.test(e.path));
  const folders = new Map();
  for (const e of packages) { const f = e.path.match(/^(.*?(?:node_modules|\.venv|venv)\/)/)[1]; folders.set(f, (folders.get(f) ?? 0) + 1); }
  return {
    status: 'extra',
    detail: packages.length ? 'the published files are intact; the packages installed with it have no public record here' : 'the published files are intact; files added since cannot be compared',
    files: [...[...folders].map(([f, n]) => `${f} (${n} files)`), ...rest.map((e) => e.path)],
    // Remembered, so an edit inside the packages is noticed from the second check on.
    packages: packages.length ? fingerprint(packages.filter((e) => !GENERATED.test(e.path))) : undefined,
  };
}

const unpack = (r) => r.v.map(([c, since, d, fp, x]) => ({ c, since: since || c, d, fp, x: x ?? '' }));
const sameCommit = (a, b) => !!a && !!b && (a.startsWith(b) || b.startsWith(a));
const hash = (s) => crypto.createHash('sha256').update(s).digest('base64url').slice(0, 22);

function pluginSignals(entries) {
  const files = entries.filter((e) => !e.link && isSignalFile(e.path)).slice(0, 2000).map((e) => {
    try { return fs.statSync(e.file).size > 2e6 ? null : { path: e.path, text: fs.readFileSync(e.file, 'utf8') }; } catch { return null; }
  }).filter(Boolean);
  return signalsFromFiles(files);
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
  const later = pluginSignals(entries);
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
    if (m.extra.length) return { ...res, ...added(m.extra), match: label(r, v) };
    const review = db.reviewed.find((x) => x.fp === v.fp);
    return { ...res, status: review ? 'reviewed' : 'recorded', match: label(r, v), ...(review ? { review: { id: review.id, date: review.date } } : {}) };
  };

  if (record) {
    const versions = unpack(record);
    const known = record.f ? codes(record.f) : null;
    const at = versions.filter((v) => sameCommit(v.c, item.commit) || sameCommit(v.since, item.commit));
    const m = compare(entries, versions, known, { crlf: record.crlf, sub: record.sub, installs });
    if (m) {
      if (at.length && !m.same.some((v) => at.includes(v))) {
        return { ...res, status: 'changed', detail: `installed as commit ${item.commit.slice(0, 7)}, but holds the files of ${m.hit.c.slice(0, 7)}`, match: label(record, at[0]), files: [] };
      }
      return accept(m, record, m.hit);
    }
    const diff = differences(entries, known, record.c);
    if (at.length) return { ...res, status: 'changed', detail: `differs from what ${record.r} published at ${at[0].c.slice(0, 7)}`, match: label(record, at[0]), files: diff?.files ?? null, missing: diff?.missing };
    item.near = diff && { files: diff.files, missing: diff.missing };
  } else {
    const raw = found.get(fingerprint(entries)) ?? found.get(fingerprint(split(entries).kept));
    if (raw && !item.repo) {
      const versions = [...unpack(raw), ...(raw.k ?? []).map(([, fp]) => ({ c: raw.v[0][0], since: raw.v[0][0], d: raw.v[0][2], fp, x: null }))];
      const m = compare(entries, versions, raw.f ? codes(raw.f) : null, { installs: false });
      if (m) return accept({ ...m, modes: m.hit.x === null ? false : m.modes }, raw, m.hit);
    }
  }

  const local = fromLocalClone(item);
  if (local) {
    const known = new Set(local.entries.map(fileCode));
    const m = compare(entries, [{ fp: fingerprint(local.entries), x: execCode(local.entries), c: item.commit }], known, { crlf: true, sub: local.submodules, installs });
    if (!m || m.modes) {
      const diff = differences(entries, known, local.entries.length);
      return { ...res, status: 'changed', detail: `differs from commit ${item.commit.slice(0, 7)} in the marketplace copy on this computer`, files: diff.files, missing: diff.missing };
    }
    if (m.extra.length) return { ...res, ...added(m.extra) };
    return { ...res, status: record ? 'unrecorded' : 'unknown', detail: `${record ? 'this version is not in the database' : 'not in the database'}; it equals the marketplace copy on this computer`, near: item.near };
  }
  if (record) return { ...res, status: 'unrecorded', detail: 'this plugin is in the database, this version is not', near: item.near };
  return { ...res, status: 'unknown', detail: item.repo ? `${item.repo} is not in the database` : 'no public record has these files' };
}

/** What makes an item the same item next time. A new commit is an update, not a change. */
const keyOf = (i) => [i.agent, i.kind, i.scope ?? '', i.from ?? '', i.id, i.kind === 'plugin' && !i.loose ? i.commit ?? i.version ?? '' : i.loose ? i.dir : ''].join('|');

export function check(items, db, { seen = {}, now = new Date() } = {}) {
  for (const i of items) {
    if (i.kind === 'hook' || i.kind === 'mcp') continue;
    if (!fs.existsSync(i.dir)) { i.missing = true; continue; }
    i.disk = readFolder(i.dir);
    if (i.ignore) i.disk.entries = i.disk.entries.filter((e) => !i.ignore.includes(e.path));
  }
  // Skills and plugins with no known source are looked up by their files.
  const loose = items.filter((i) => i.disk && !i.repo);
  const found = db.byFingerprint([...new Set(loose.flatMap((i) => [fingerprint(i.disk.entries), fingerprint(split(i.disk.entries).kept)]))]);
  const next = { ...seen };
  const results = items.map((i) => {
    const r = i.def ? checkDefinition(i) : checkFolder(i, db, found);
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
  });
  return { results, seen: next };
}
