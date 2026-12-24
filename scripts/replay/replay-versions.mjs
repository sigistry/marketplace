#!/usr/bin/env node
/*
 * Replays every past change to a hosted plugin through the version gate and
 * compares the verdict, commit by commit, with one worked out separately from
 * git alone.
 *
 * Usage: node scripts/replay/replay-versions.mjs --out <file.json>
 *
 * The history ends at a fixed commit, the last one before the gate existed, so
 * the totals stay the same whatever is merged later.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkVersionBumps } from '../check-version-bumps.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const HISTORY_END = 'e0cc03fe4a1832877c4d049dcce8104a54a88db1';
const EXPECTED = { changes: 70, blocked: 37, plugins: 18 };

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
const lines = (text) => text.split('\n').filter(Boolean);

/** Past commits that touched each hosted plugin, oldest first, its first commit included. */
export function pluginHistory(end = HISTORY_END) {
  const manifest = JSON.parse(git('show', `${end}:.claude-plugin/marketplace.json`));
  return manifest.plugins
    .filter((entry) => typeof entry.source === 'string')
    .map((entry) => {
      const dir = path.posix.normalize(entry.source);
      const log = git('log', '--first-parent', '-m', '--reverse', '--format=%H', end, '--', dir);
      return { name: entry.name, dir, commits: [...new Set(lines(log))] };
    });
}

/** The right answer without the gate: files from diff-tree, version from the raw line in plugin.json. */
function expectedVerdict(commit, dir) {
  const files = lines(git('diff-tree', '-r', '--name-only', '--no-renames', `${commit}^1`, commit, '--', dir));
  const version = (rev) => /"version"\s*:\s*"([^"]*)"/.exec(git('show', `${rev}:${dir}/.claude-plugin/plugin.json`))?.[1] ?? null;
  const [from, to] = [version(`${commit}^1`), version(commit)];
  return { from, to, files, blocked: from === to && files.some((f) => f !== `${dir}/README.md`) };
}

function main() {
  const at = process.argv.indexOf('--out');
  const out = at === -1 ? null : process.argv[at + 1];
  if (!out) {
    console.error('Usage: node scripts/replay/replay-versions.mjs --out <file.json>');
    process.exit(2);
  }

  const rows = [];
  const mismatches = [];
  const wrong = [];
  for (const { name, dir, commits } of pluginHistory()) {
    for (const commit of commits.slice(1)) {
      const { plugins, problems } = checkVersionBumps({ root: ROOT, base: `${commit}^1`, head: commit });
      const seen = plugins.find((p) => p.plugin === name);
      const mine = problems.filter((p) => p.plugin === name);
      const stop = mine.find((p) => p.rule !== 'mismatch');
      const expected = expectedVerdict(commit, dir);
      const [date, subject] = git('show', '-s', '--format=%cs%x00%s', commit).trim().split('\0');
      const row = {
        plugin: name,
        commit,
        date,
        subject,
        from_version: seen?.from_version ?? null,
        to_version: seen?.to_version ?? null,
        changed_files: expected.files.map((f) => f.slice(dir.length + 1)),
        blocked: Boolean(stop),
        reason: stop
          ? stop.message
          : seen?.changed_files.length === 0
            ? 'Only the README.md of the plugin changed.'
            : `The version was raised from ${seen?.from_version} to ${seen?.to_version}.`,
      };
      rows.push(row);
      const mismatch = mine.find((p) => p.rule === 'mismatch');
      if (mismatch) mismatches.push({ plugin: name, commit, date, reason: mismatch.message });

      const differs =
        !seen || seen.new || (stop && stop.rule !== 'unraised') || row.blocked !== expected.blocked ||
        row.from_version !== expected.from || row.to_version !== expected.to ||
        JSON.stringify(seen.changed_files) !== JSON.stringify(row.changed_files.filter((f) => f !== 'README.md').sort());
      if (differs) wrong.push({ plugin: name, commit, expected, got: { seen, rule: stop?.rule } });
    }
  }
  fs.writeFileSync(out, JSON.stringify(rows, null, 2) + '\n');

  const blocked = rows.filter((r) => r.blocked);
  const totals = { changes: rows.length, blocked: blocked.length, plugins: new Set(blocked.map((r) => r.plugin)).size };
  console.log(`${totals.changes} past changes replayed: ${totals.blocked} blocked across ${totals.plugins} plugins, ${rows.length - blocked.length} passed.`);
  console.log(`Verdicts that differ from the answer worked out from git alone: ${wrong.length}.`);
  console.log(
    `Counted separately: ${mismatches.length} of these changes also left plugin.json and marketplace.json with different versions (${[...new Set(mismatches.map((m) => m.plugin))].join(', ') || 'none'}).`,
  );
  assert.deepEqual(wrong, []);
  assert.deepEqual(totals, EXPECTED);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
