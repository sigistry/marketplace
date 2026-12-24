/*
 * Reads a commit of a repository as data, without checking it out. Links stay
 * links (a file in an untrusted repository can point at anything on this
 * machine) and no hook, filter or script of the repository can run.
 */
import { execFileSync } from 'node:child_process';

const MAX_TEXT = 2 * 1024 * 1024;

export const git = (dir, args, opts = {}) =>
  execFileSync('git', ['-C', dir, '-c', 'core.hooksPath=/dev/null', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
    timeout: 300000,
    ...opts,
  });

export function snapshot(dir, commit) {
  if (!/^[0-9a-f]{40}$/i.test(commit)) throw new Error(`not a full commit id: ${commit}`);
  const files = Object.create(null);
  for (const row of git(dir, ['ls-tree', '-r', '-l', '-z', commit]).split('\0')) {
    const m = row.match(/^(\d+) (\w+) ([0-9a-f]+)\s+(\d+|-)\t([\s\S]+)$/);
    if (m) files[m[5]] = { mode: m[1], id: m[3], size: Number(m[4]) || 0 };
  }
  const cache = new Map();
  const read = (p) => {
    const f = files[p];
    if (!f || f.mode === '160000' || f.size > MAX_TEXT) return null;
    if (!cache.has(f.id)) {
      const buf = git(dir, ['cat-file', 'blob', f.id], { encoding: 'buffer' });
      cache.set(f.id, buf.includes(0) ? null : buf.toString('utf8'));
    }
    return cache.get(f.id);
  };
  return { files, read };
}
