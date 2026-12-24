#!/usr/bin/env node
/*
 * Updates the generated registry files on main and pushes them, for the two
 * workflows that do so:
 *   sync    after a merge: folds submissions, verifies everything, regenerates
 *           verified.json, skills.json and badges/
 *   drift   once a day: marks moved external plugins stale and updates badges/
 *
 * Both can run at the same time, and people push too. So each try starts from
 * the newest main, and a rejected push is simply tried again.
 *
 * Usage: node scripts/commit-registry.mjs sync|drift
 * It discards local changes, so it only runs in GitHub Actions.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mode = process.argv[2];
if (!['sync', 'drift'].includes(mode)) {
  console.error('Usage: node scripts/commit-registry.mjs sync|drift');
  process.exit(2);
}
if (process.env.GITHUB_ACTIONS !== 'true') {
  console.error('This discards local changes, so it only runs in GitHub Actions.');
  process.exit(2);
}

const FILES = ['.claude-plugin', 'badges', 'submissions'];
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const passes = (script, ...args) => spawnSync(process.execPath, [path.join('scripts', script), ...args], { cwd: ROOT, stdio: 'inherit' }).status === 0;
const run = (script, ...args) => {
  if (!passes(script, ...args)) throw new Error(`${script} ${args.join(' ')} failed; nothing was pushed`);
};
const dirty = () => git('status', '--porcelain', '--', ...FILES) !== '';

const MESSAGE = { sync: 'Update registry files after merge', drift: 'Drift watch: mark externally-hosted plugins stale' };
const STEPS = {
  sync() {
    run('fold-submissions.mjs');
    if (!dirty() && passes('verify-plugins.mjs', '--ci') && passes('generate-badges.mjs', '--check')) return;
    run('verify-plugins.mjs');
    run('generate-skills-index.mjs');
    run('generate-badges.mjs');
    run('verify-plugins.mjs', '--ci'); // never publish a result the strict gate would reject
  },
  drift() {
    run('check-external-drift.mjs');
    run('generate-badges.mjs');
  },
};

let pushed = false;
for (let attempt = 1; attempt <= 5 && !pushed; attempt++) {
  git('fetch', '-q', 'origin', 'main');
  git('checkout', '-q', '--force', '-B', 'main', 'origin/main');
  STEPS[mode]();
  if (!dirty()) {
    console.log('Registry files are current.');
    pushed = true;
    break;
  }
  git('add', '-A', '--', ...FILES.filter((f) => git('ls-files', '-c', '-o', '--', f)));
  git('-c', 'user.name=sigistry-bot', '-c', 'user.email=actions@users.noreply.github.com', 'commit', '-q', '-m', MESSAGE[mode]);
  pushed = spawnSync('git', ['push', '-q', 'origin', 'main'], { cwd: ROOT, stdio: 'inherit' }).status === 0;
  if (!pushed) console.log(`main moved on during try ${attempt}; starting again from the newest version.`);
}
if (!pushed) {
  console.error('::error::Could not push the registry files after 5 tries.');
  process.exit(1);
}

// A renewal that was merged but never made it into verified.json would keep its
// "outdated" badge for good. The daily run notices and starts the update.
if (mode === 'drift') {
  const read = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', f), 'utf8'));
  const { plugins } = read('verified.json');
  const behind = read('marketplace.json').plugins.filter((e) => e.source?.sha && plugins[e.name]?.commit !== e.source.sha).map((e) => e.name);
  if (behind.length) {
    console.log(`Merged but not yet in verified.json: ${behind.join(', ')}. Starting the registry update.`);
    const { GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_API_URL = 'https://api.github.com' } = process.env;
    const res = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/workflows/verify.yml/dispatches`, {
      method: 'POST',
      headers: { authorization: `Bearer ${GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': 'sigistry-renewals', 'content-type': 'application/json' },
      body: JSON.stringify({ ref: 'main' }),
    });
    if (!res.ok) {
      console.error(`::error::Could not start the registry update: ${res.status}`);
      process.exit(1);
    }
  }
}
