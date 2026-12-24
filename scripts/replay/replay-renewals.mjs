#!/usr/bin/env node
/*
 * Replays every outdated period in the history of verified.json through the
 * renewal code, using real commits of the external repositories.
 *
 * Usage: node scripts/replay/replay-renewals.mjs --mirrors <dir> --out <file> [--cases <cases.json>]
 * <dir> holds bare clones named <owner>_<repo>.git. --cases replays other
 * commit pairs instead: [{ id, repo_dir, repo, plugin, path, from, to }].
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { analyse, plan } from '../lib/renewal.mjs';

const arg = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null);
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] });
const RENAMED = { 'monitoringevaluationstudio/me-review': 'mestudiohq/me-review' };
const FILE = '.claude-plugin/verified.json';
const REF = 'e0cc03f'; // the history this replay is about; later commits do not change it

export function periods() {
  const open = new Map();
  const all = [];
  for (const row of git('log', '--first-parent', '--reverse', '--format=%H %cI', REF, '--', FILE).trim().split('\n')) {
    const [commit, date] = row.split(' ');
    const { plugins } = JSON.parse(git('show', `${commit}:${FILE}`));
    for (const [plugin, info] of Object.entries(plugins)) {
      const now = open.get(plugin);
      if (info.status === 'stale' && !now) {
        const p = { plugin, repo: info.repo, path: info.path, pin: info.commit, head: info.headCommit, latest: info.headCommit, start: date, end: null };
        open.set(plugin, p);
        all.push(p);
      } else if (info.status === 'stale') now.latest = info.headCommit;
      else if (now) {
        now.end = date;
        now.days = (new Date(date) - new Date(now.start)) / 864e5;
        open.delete(plugin);
      }
    }
  }
  return all;
}

/** The marketplace entry as it was when the pin was approved. */
function entryAt(p) {
  const { plugins } = JSON.parse(git('show', `${REF}:.claude-plugin/marketplace.json`));
  const entry = plugins.find((e) => e.name === p.plugin);
  const pinned = { source: 'git-subdir', url: `https://github.com/${p.repo}.git`, path: p.path, ref: 'main', sha: p.pin };
  const manifest = JSON.parse(git('-C', p.remote, 'show', `${p.pin}:${path.posix.join(p.path, '.claude-plugin/plugin.json')}`));
  return { ...entry, name: p.plugin, version: manifest.version, source: pinned };
}

const mirrors = arg('--mirrors') && path.resolve(arg('--mirrors'));
const cases = arg('--cases')
  ? JSON.parse(fs.readFileSync(arg('--cases'), 'utf8')).map((c) => ({ id: c.id, plugin: c.plugin, repo: c.repo, path: c.path, pin: c.from, remote: c.repo_dir, targets: { head: c.to } }))
  : periods().map((p, i) => ({ id: i + 1, ...p, targets: { head: p.head, ...(p.latest !== p.head ? { latest: p.latest } : {}) } }));

const out = [];
for (const c of cases) {
  const repo = RENAMED[c.repo] ?? c.repo;
  const remote = c.remote ?? path.join(mirrors, repo.replace('/', '_') + '.git');
  for (const [target, head] of Object.entries(c.targets)) {
    const t = Date.now();
    const entry = entryAt({ ...c, remote, repo });
    const results = analyse({ repo, remote, head, members: [{ name: c.plugin, entry }] });
    const [r] = results;
    const p = plan({ repo, head, results });
    out.push({
      id: c.id, target, plugin: c.plugin, repo, from: c.pin, to: head, start: c.start, end: c.end, days: c.days,
      verdict: r.verdict, ok: r.ok, moved: r.moved, folder: r.folder, version: r.version, facts: r.facts, notes: r.notes,
      files: r.files, checks: r.checks, heldBack: r.heldBack, pull: p.pull, issue: p.issue, ms: Date.now() - t,
    });
    console.log(`${String(c.id).padEnd(4)} ${c.plugin.padEnd(24)} ${target.padEnd(6)} ${r.verdict.padEnd(9)} checks ${r.ok ? 'pass' : 'FAIL'}  ${p.pull ? 'pull request' : 'issue'}`);
  }
}
fs.writeFileSync(arg('--out'), JSON.stringify(out, null, 1));
