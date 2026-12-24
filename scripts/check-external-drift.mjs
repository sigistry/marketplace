#!/usr/bin/env node
/*
 * Drift watchdog for externally-hosted verified plugins.
 *
 * For every external plugin in verified.json that is "verified" or already
 * "stale", compares the repository's current HEAD (git ls-remote) with the
 * pinned, verified commit. If the repository has moved past the pin, the status
 * becomes "stale" (the pinned commit remains verified) and the new HEAD is
 * recorded. Stale becomes verified again only when a renewal is merged, or when
 * the repository returns to the very commit that was verified.
 *
 * With --prepare <dir> it also writes one renewal per moved repository: what
 * changed for the plugin, the checks at the new commit, and the pull request
 * text. open-renewals.mjs opens them for the owner to approve.
 *
 * Run daily by .github/workflows/verify-drift.yml, which commits the change.
 * Exit 1 only when a renewal could not be prepared, after all others are done.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyse, plan } from './lib/renewal.mjs';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const REPO = /^[\w.-]+\/[\w.-]+$/;
const remoteOf = (repo) => `https://github.com/${repo}.git`;
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

// Child mode: one repository per process, so that a repository built to be slow
// can only cost its own renewal.
if (process.argv[2] === '--one') {
  const [, , , input, output] = process.argv;
  const job = readJson(input);
  fs.writeFileSync(output, JSON.stringify(plan({ ...job, results: analyse(job) }), null, 2));
  process.exit(0);
}

const prepareAt = process.argv.indexOf('--prepare');
const outDir = prepareAt < 0 ? null : path.resolve(process.argv[prepareAt + 1]);

const verifiedPath = path.join(ROOT, '.claude-plugin', 'verified.json');
const data = readJson(verifiedPath);
const entries = new Map(readJson(path.join(ROOT, '.claude-plugin', 'marketplace.json')).plugins.map((p) => [p.name, p]));
const heads = new Map();
const moved = new Map();
const unreachable = new Set();
let changed = 0;
let trouble = 0;

for (const [name, info] of Object.entries(data.plugins)) {
  if (info.hosting !== 'external' || !['verified', 'stale'].includes(info.status)) continue;
  if (!REPO.test(info.repo ?? '')) continue;
  if (!heads.has(info.repo)) {
    let head = null;
    try {
      head = execFileSync('git', ['ls-remote', remoteOf(info.repo), 'HEAD'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        timeout: 60000,
      })
        .trim()
        .split(/\s+/)[0];
    } catch {
      /* reported below, per plugin */
    }
    heads.set(info.repo, /^[0-9a-f]{40}$/.test(head ?? '') ? head : null);
  }
  const head = heads.get(info.repo);
  if (!head) {
    console.log(`SKIP   ${name}: could not reach ${info.repo} (leaving status as-is)`);
    unreachable.add(info.repo);
    continue;
  }
  if (head === info.commit) {
    if (info.status === 'stale' && entries.get(name)?.source?.sha === head) {
      info.status = 'verified';
      info.headCommit = head;
      changed++;
    }
    console.log(`OK     ${name} @${head.slice(0, 7)}`);
    continue;
  }
  if (info.status !== 'stale' || info.headCommit !== head) {
    info.status = 'stale';
    info.headCommit = head;
    changed++;
  }
  console.log(`STALE  ${name}: verified @${info.commit.slice(0, 7)}, repo HEAD now ${head.slice(0, 7)}`);
  const entry = entries.get(name);
  // The marketplace entry decides what people install. If it is already pinned to
  // the new commit, a merge is waiting for the registry update, not for a renewal.
  if (!/^[0-9a-f]{40}$/.test(entry?.source?.sha ?? '') || entry.source.sha === head) continue;
  if (!moved.has(info.repo)) moved.set(info.repo, { repo: info.repo, remote: remoteOf(info.repo), head, members: [] });
  moved.get(info.repo).members.push({ name, entry });
}

if (changed > 0) {
  fs.writeFileSync(verifiedPath, JSON.stringify(data, null, 2) + '\n');
  console.log(`\n${changed} plugin(s) changed status -> verified.json updated.`);
} else {
  console.log('\nNo new drift.');
}

if (outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  for (const job of moved.values()) {
    const file = path.join(outDir, job.repo.replace('/', '__') + '.json');
    const input = file + '.input';
    fs.writeFileSync(input, JSON.stringify(job));
    try {
      execFileSync(process.execPath, [SELF, '--one', input, file], { timeout: 120000, stdio: ['ignore', 'inherit', 'inherit'] });
      console.log(`READY  ${job.repo}: ${readJson(file).pull?.title ?? readJson(file).issue?.title}`);
    } catch (e) {
      trouble++;
      fs.rmSync(file, { force: true });
      console.log(`::error::Could not prepare the renewal of ${job.repo}: ${e.code ?? e.status ?? 'failed'}`);
    }
    fs.rmSync(input, { force: true });
  }
  // The open renewals of every other repository are finished business. One that
  // could not be reached is not.
  fs.writeFileSync(path.join(outDir, 'pending.json'), JSON.stringify([...moved.keys(), ...unreachable]));
}
process.exit(trouble ? 1 : 0);
