#!/usr/bin/env node
/*
 * Version gate for the plugins hosted in this repository.
 *
 * Claude Code decides whether to update an installed plugin by comparing the
 * version in the plugin's plugin.json with the installed one. It is a plain
 * string comparison: same string, no update, whatever else changed. So a change
 * that ships without a new version never reaches anyone who already installed
 * the plugin. This check fails such a change before it is merged.
 *
 * Usage:
 *   node scripts/check-version-bumps.mjs --base <ref> [--head <ref>] [--json]
 *
 * Without --head the working tree is checked, uncommitted files included.
 * The comparison starts where head branched off base (the merge base).
 * Exit codes: 0 all good, 1 a plugin needs a change, 2 the check could not run.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MANIFEST = '.claude-plugin/marketplace.json';
const PLUGIN_JSON = '.claude-plugin/plugin.json';
const MAX_FILES = 5;

/** The check could not run at all. Never to be read as "nothing to report". */
export class CannotCheck extends Error {}

function git(root, args, input) {
  return execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd: root,
    input,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

// ---------------------------------------------------------------- versions

// SemVer plus one convention: `<upstream version>+sigistry.<n>`. It is for a
// plugin whose version numbers belong to another project: 0.8.3+sigistry.1 is
// new to Claude Code, yet leaves 0.8.4 free for the project itself.
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function parseVersion(version) {
  const m = typeof version === 'string' ? SEMVER.exec(version) : null;
  if (!m) return null;
  const rebuild = /^sigistry\.(\d+)$/.exec(m[5] ?? '');
  return {
    core: [BigInt(m[1]), BigInt(m[2]), BigInt(m[3])],
    pre: m[4] === undefined ? [] : m[4].split('.'),
    rebuild: rebuild ? BigInt(rebuild[1]) : 0n,
  };
}

const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** SemVer order, with +sigistry.<n> as the tie-break. Null if either is not a version. */
export function compareVersions(a, b) {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return order(x.core[i], y.core[i]);
  if (x.pre.length === 0 || y.pre.length === 0) {
    if (x.pre.length !== y.pre.length) return x.pre.length === 0 ? 1 : -1;
  }
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const [p, q] = [x.pre[i], y.pre[i]];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const [pn, qn] = [/^\d+$/.test(p), /^\d+$/.test(q)];
    if (pn && qn) {
      if (BigInt(p) !== BigInt(q)) return order(BigInt(p), BigInt(q));
    } else if (pn !== qn) return pn ? -1 : 1;
    else return order(p, q);
  }
  return order(x.rebuild, y.rebuild);
}

/** The smallest sensible next version that is not in `used`. */
export function nextVersion(version, used = new Set()) {
  const v = parseVersion(version);
  if (!v) return '1.0.0';
  let [major, minor, patch] = v.core;
  if (v.rebuild > 0n) {
    const base = version.split('+')[0];
    let n = v.rebuild + 1n;
    while (used.has(`${base}+sigistry.${n}`)) n++;
    return `${base}+sigistry.${n}`;
  }
  if (v.pre.length === 0) patch++;
  while (used.has(`${major}.${minor}.${patch}`)) patch++;
  return `${major}.${minor}.${patch}`;
}

// --------------------------------------------------------------- snapshots

/** Path of a hosted plugin relative to the repository, or null if it is hosted elsewhere. */
function hostedDir(entry) {
  if (typeof entry?.source !== 'string') return null;
  const dir = path.posix.normalize(entry.source).replace(/\/+$/, '');
  if (dir === '.' || dir === '..' || dir.startsWith('../') || path.posix.isAbsolute(dir)) return null;
  return dir;
}

function parseManifest(text, where) {
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (e) {
    throw new CannotCheck(`${MANIFEST} in ${where} is not valid JSON (${e.message}).`);
  }
  if (!Array.isArray(manifest?.plugins)) throw new CannotCheck(`${MANIFEST} in ${where} has no "plugins" list.`);
  return manifest;
}

/** Everything the check needs to know about one state: entries, file ids, file text. */
function commitState(root, commit) {
  const files = new Map();
  for (const row of git(root, ['ls-tree', '-r', '-z', '--full-tree', commit]).split('\0')) {
    if (!row) continue;
    const [meta, file] = [row.slice(0, row.indexOf('\t')), row.slice(row.indexOf('\t') + 1)];
    const [mode, , id] = meta.split(' ');
    files.set(file, `${mode} ${id}`);
  }
  const text = (file) => (files.has(file) ? git(root, ['cat-file', 'blob', files.get(file).split(' ')[1]]) : null);
  return { files, text, where: commit.slice(0, 8) };
}

function worktreeState(root) {
  const text = (file) => {
    try {
      return fs.readFileSync(path.join(root, file), 'utf8');
    } catch {
      return null;
    }
  };
  const where = 'the working tree';
  const dirs = parseManifest(text(MANIFEST) ?? '', where).plugins.map(hostedDir).filter(Boolean);
  const files = new Map();
  if (dirs.length === 0) return { files, text, where };
  const listed = git(root, ['--literal-pathspecs', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...new Set(dirs)]);
  const regular = [];
  for (const file of new Set(listed.split('\0').filter(Boolean))) {
    const stat = fs.lstatSync(path.join(root, file), { throwIfNoEntry: false });
    if (!stat) continue; // deleted
    if (stat.isSymbolicLink()) {
      const id = git(root, ['hash-object', '--stdin'], fs.readlinkSync(path.join(root, file))).trim();
      files.set(file, `120000 ${id}`);
    } else if (stat.isFile()) {
      regular.push([file, stat.mode & 0o100 ? '100755' : '100644']);
    }
  }
  // git hashes the files itself, so line-ending rules apply as in a commit.
  for (let i = 0; i < regular.length; i += 200) {
    const chunk = regular.slice(i, i + 200);
    const ids = git(root, ['hash-object', '--', ...chunk.map(([file]) => file)]).trim().split('\n');
    chunk.forEach(([file, mode], n) => files.set(file, `${mode} ${ids[n]}`));
  }
  return { files, text, where };
}

function hostedPlugins(state) {
  const text = state.text(MANIFEST);
  if (text === null) return new Map();
  const plugins = new Map();
  for (const entry of parseManifest(text, state.where).plugins) {
    const dir = hostedDir(entry);
    if (dir && typeof entry.name === 'string') plugins.set(entry.name, { dir, entryVersion: entry.version });
  }
  return plugins;
}

function pluginVersion(state, dir) {
  try {
    return JSON.parse(state.text(`${dir}/${PLUGIN_JSON}`))?.version;
  } catch {
    return undefined;
  }
}

/** Files of a plugin by path inside the plugin, without its root README.md. */
function shippedFiles(state, dir) {
  const out = new Map();
  for (const [file, id] of state.files) {
    if (file.startsWith(`${dir}/`) && file !== `${dir}/README.md`) out.set(file.slice(dir.length + 1), id);
  }
  return out;
}

function changedFiles(before, after) {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((f) => before.get(f) !== after.get(f)).sort();
}

const fingerprint = (files) =>
  crypto.createHash('sha256').update(JSON.stringify([...files].sort((a, b) => order(a[0], b[0])))).digest('hex');

/** Every version the plugin has had up to `commit`: Map(version -> Set(fingerprint)). */
function pastVersions(root, commit, dir) {
  const past = new Map();
  const log = git(root, ['--literal-pathspecs', 'log', '--first-parent', '-m', '--format=%H', commit, '--', dir]);
  for (const c of new Set(log.split('\n').filter(Boolean))) {
    const state = commitState(root, c);
    const version = pluginVersion(state, dir);
    if (typeof version !== 'string') continue;
    if (!past.has(version)) past.set(version, new Set());
    past.get(version).add(fingerprint(shippedFiles(state, dir)));
  }
  return past;
}

// ------------------------------------------------------------------- check

// File names and versions come from a pull request and end up in a CI log.
const clean = (v) => String(v).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '?').slice(0, 200);
const fileList = (files) =>
  files.slice(0, MAX_FILES).map(clean).join(', ') +
  (files.length > MAX_FILES ? ` and ${files.length - MAX_FILES} more` : '');

export function resolveCommit(root, ref, label) {
  if (typeof ref !== 'string' || ref.trim() === '') {
    throw new CannotCheck(`No ${label} commit was given, so there is nothing to compare with. Pass --${label} <commit or branch>.`);
  }
  if (/^0+$/.test(ref)) {
    throw new CannotCheck(
      `The ${label} commit is all zeros. GitHub sends that when a branch is pushed for the first time, so there is no earlier state to compare with. Pass --${label} origin/main instead.`,
    );
  }
  try {
    return git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]).trim();
  } catch {
    throw new CannotCheck(
      `The ${label} commit "${clean(ref)}" is not in this clone. Fetch it first; in GitHub Actions use actions/checkout with fetch-depth: 0.`,
    );
  }
}

/** The commit where head branched off base, so changes made on base since then do not count. */
export function mergeBase(root, base, head) {
  try {
    return git(root, ['merge-base', base, head]).trim();
  } catch {
    throw new CannotCheck(
      `No common history between ${base.slice(0, 8)} and ${head.slice(0, 8)}. In GitHub Actions use actions/checkout with fetch-depth: 0.`,
    );
  }
}

/**
 * Compares the hosted plugins at `base` and `head` exactly as given (no merge
 * base). `head` null means the working tree.
 *
 * Returns { plugins, problems }. `plugins` has one row per hosted plugin at head.
 * Each problem has a rule:
 *   unraised  files changed, version did not
 *   lowered   the version went down
 *   reused    the version was already used for different files
 *   invalid   the version is missing or not semantic versioning
 *   mismatch  plugin.json and marketplace.json state different versions
 */
export function checkVersionBumps({ root, base, head = null }) {
  const baseCommit = resolveCommit(root, base, 'base');
  const before = commitState(root, baseCommit);
  const after = head === null ? worktreeState(root) : commitState(root, resolveCommit(root, head, 'head'));
  if (after.text(MANIFEST) === null) throw new CannotCheck(`${after.where} has no ${MANIFEST}.`);

  const old = hostedPlugins(before);
  const plugins = [];
  const problems = [];
  for (const [name, { dir, entryVersion }] of hostedPlugins(after)) {
    const prior = old.get(name);
    const to = pluginVersion(after, dir);
    const from = prior ? pluginVersion(before, prior.dir) ?? prior.entryVersion : undefined;
    const files = prior ? changedFiles(shippedFiles(before, prior.dir), shippedFiles(after, dir)) : [];
    const row = { plugin: name, new: !prior, from_version: from ?? null, to_version: to ?? null, changed_files: files };
    plugins.push(row);

    const report = (rule, message) => problems.push({ ...row, rule, message });
    let target = to; // the version the author should end up with
    const fix = (version) => {
      target = version;
      return `  Fix:     set "version" to "${version}" in ${clean(dir)}/${PLUGIN_JSON} and in the "${clean(name)}" entry of ${MANIFEST}.`;
    };
    const changed = `  Changed: ${fileList(files)}`;

    if (!parseVersion(to)) {
      report(
        'invalid',
        `${clean(name)}: ${to === undefined ? 'plugin.json states no version' : `the version "${clean(to)}" is not semantic versioning`}. Claude Code needs one to tell an update from the copy a user already has.\n` +
          fix(parseVersion(from) ? (files.length ? nextVersion(from) : from) : '1.0.0'),
      );
      continue;
    }

    if (prior && files.length > 0) {
      const direction = compareVersions(to, from);
      const suggest = () => nextVersion(from, new Set(pastVersions(root, baseCommit, prior.dir).keys()));
      if (to === from || direction === 0) {
        const version = suggest();
        report(
          'unraised',
          (to === from
            ? `${clean(name)}: files changed but the version is still ${clean(to)}. Claude Code skips an update when the version is the same, so everyone who already installed this plugin would keep the old files.\n`
            : `${clean(name)}: files changed, but ${clean(to)} does not count as higher than ${clean(from)}.\n`) +
            `${changed}\n${fix(version)}` +
            (version.includes('+')
              ? ''
              : `\n           If another project owns this plugin's version numbers, use "${to.split('+')[0]}+sigistry.1" instead.`),
        );
      } else if (direction === -1) {
        report(
          'lowered',
          `${clean(name)}: the version goes down, from ${clean(from)} to ${clean(to)}. Claude Code would install it, but an older number can bring back the older files it still has stored.\n` +
            `${changed}\n${fix(suggest())}`,
        );
      } else {
        const past = pastVersions(root, baseCommit, prior.dir);
        const seen = past.get(to);
        const same = fingerprint(shippedFiles(after, dir));
        if (seen && [...seen].some((f) => f !== same)) {
          report(
            'reused',
            `${clean(name)}: version ${clean(to)} was already published with different files. Claude Code keeps old versions on disk and would bring back the old files.\n` +
              `${changed}\n${fix(nextVersion(to, new Set(past.keys())))}`,
          );
        }
      }
    }

    if (entryVersion !== to) {
      report(
        'mismatch',
        `${clean(name)}: plugin.json says version ${clean(to)}, marketplace.json says ${entryVersion === undefined ? 'nothing' : clean(entryVersion)}. Claude Code goes by plugin.json, so the marketplace would show a version nobody gets.\n` +
          fix(target),
      );
    }
  }
  return { base: baseCommit, plugins, problems };
}

// --------------------------------------------------------------------- CLI

function parseArgs(argv) {
  const opts = { json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--base' || arg === '--head') {
      const value = argv[++i];
      if (value === undefined) throw new CannotCheck(`${arg} needs a commit or branch.`);
      opts[arg.slice(2)] = value;
    } else throw new CannotCheck(`Unknown option "${clean(arg)}". Usage: check-version-bumps.mjs --base <ref> [--head <ref>] [--json]`);
  }
  return opts;
}

function main() {
  const json = process.argv.includes('--json');
  try {
    const opts = parseArgs(process.argv.slice(2));
    const root = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
    const base = resolveCommit(root, opts.base, 'base');
    const head = opts.head === undefined ? null : resolveCommit(root, opts.head, 'head');
    if (git(root, ['rev-parse', '--is-shallow-repository']).trim() === 'true') {
      throw new CannotCheck(
        'This clone has only part of the history, so versions used in the past cannot be looked up. Run git fetch --unshallow; in GitHub Actions use actions/checkout with fetch-depth: 0.',
      );
    }
    const from = mergeBase(root, base, head ?? resolveCommit(root, 'HEAD', 'head'));
    const result = checkVersionBumps({ root, base: from, head });
    if (json) {
      console.log(JSON.stringify({ ok: result.problems.length === 0, head, ...result }, null, 2));
    } else {
      for (const p of result.problems) console.error(`${p.message}\n`);
      const touched = result.plugins.filter((p) => p.changed_files.length > 0).length;
      const failing = new Set(result.problems.map((p) => p.plugin)).size;
      console.log(
        failing > 0
          ? `${failing} of ${result.plugins.length} hosted plugins need a change before this can be merged.`
          : `OK: ${result.plugins.length} hosted plugins checked, ${touched} changed, every change has a new version.`,
      );
    }
    process.exitCode = result.problems.length === 0 ? 0 : 1;
  } catch (e) {
    const message = e instanceof CannotCheck ? e.message : `Unexpected error: ${e.stack ?? e}`;
    if (json) console.log(JSON.stringify({ ok: false, error: message }, null, 2));
    console.error(`The version check could not run. ${message}`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
