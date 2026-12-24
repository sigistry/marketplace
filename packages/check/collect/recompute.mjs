#!/usr/bin/env node
/* Recompute a fingerprint from the public repository. Usage: recompute.mjs <owner/name | https address> <folder or .> <commit> */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fingerprint, parseLsTree } from '../lib/fingerprint.mjs';

const [repo, folder, commit] = process.argv.slice(2);
if (!/^[0-9a-f]{40}$/.test(commit ?? '')) { console.error('Usage: recompute.mjs <owner/name> <folder or .> <full commit id>'); process.exit(2); }
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recompute-'));
try {
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 28 });
  git('init', '-q', '--bare');
  git('fetch', '-q', '--depth=1', '--filter=blob:none', '--', repo.includes('://') ? repo : `https://github.com/${repo}`, commit);
  const where = folder === '.' || folder === '' ? commit : `${commit}:${folder}`;
  console.log(fingerprint(parseLsTree(git('ls-tree', '-r', '-z', where)).entries));
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
