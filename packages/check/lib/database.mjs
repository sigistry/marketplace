/*
 * The offline database: one JSON record per line, in files named after the
 * first two hex digits of SHA-256(lower-case repository name).
 *
 *   r  repository ("owner/name" on GitHub, or a full address)
 *   p  folder of the plugin inside it ("" is the top folder)
 *   n  names it is published under
 *   v  versions, newest first: [commit, first commit with the same files or 0, date, fingerprint, executable code]
 *   i  the same as v, for the files that an installed copy holds when links lead out of the folder (see installed.mjs)
 *   f  4-character codes of every file in the recorded versions, joined (left out for very large plugins)
 *   fn  1 when f lists only the files of the newest version
 *   s  what can fetch code later (codes in signals.mjs); left out when nothing was found, null when not looked at yet
 *   k  fingerprints of the skill folders inside the newest version
 *   sub  folders that are git submodules, whose files are not recorded
 *   crlf  1 when the author chose Windows line endings, on every system, for some files;
 *         a sixth part of each version then holds the 5-character codes of their paths
 *
 * A line with only r and h gives the order of a repository's commits, newest
 * first, as 5-character codes. It ties a commit that lies between two changes of
 * a plugin to the version that was current then.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const PLACES = [path.join(here, '..', 'data'), path.join(here, '..', '..', '..', '.claude-plugin', 'fingerprints')];

export const shardOf = (repo) => crypto.createHash('sha256').update(repo.toLowerCase()).digest('hex').slice(0, 2);

export function openDatabase(dir) {
  dir = dir ?? PLACES.find((d) => fs.existsSync(path.join(d, 'index.json')));
  if (!dir || !fs.existsSync(path.join(dir, 'index.json'))) throw new Error('The fingerprint database is missing. Reinstall sigistry, or give its folder with --db.');
  const index = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
  const reviewed = JSON.parse(fs.readFileSync(path.join(dir, 'reviewed.json'), 'utf8')).plugins;
  const text = new Map();
  const shard = (id) => {
    if (!text.has(id)) {
      const f = path.join(dir, `${id}.jsonl`);
      text.set(id, fs.existsSync(f) ? fs.readFileSync(f, 'latin1') : '');
    }
    return text.get(id);
  };
  const parse = (line) => JSON.parse(Buffer.from(line, 'latin1').toString('utf8'));
  const memo = new Map();
  return {
    dir, index, reviewed,
    /** Every plugin recorded for one repository. */
    repo(name) {
      const k = name.toLowerCase();
      if (!memo.has(k)) {
        const out = [];
        for (const line of shard(shardOf(name)).split('\n')) {
          if (line.slice(0, k.length + 20).toLowerCase().includes(`"${k}"`)) { const r = parse(line); if (r.r.toLowerCase() === k) out.push(r); }
        }
        const h = out.find((r) => r.h)?.h;
        memo.set(k, out.filter((r) => r.v).map((r) => (h ? { ...r, h } : r)));
      }
      return memo.get(k);
    },
    /** Records that hold any of these fingerprints: Map(fingerprint -> record). Reads every file once. */
    byFingerprint(fps) {
      const found = new Map();
      if (!fps.length) return found;
      for (let i = 0; i < 256; i++) {
        const t = shard(i.toString(16).padStart(2, '0'));
        for (const fp of fps) {
          if (found.has(fp)) continue;
          const at = t.indexOf(`"${fp}"`);
          if (at < 0) continue;
          const end = t.indexOf('\n', at);
          found.set(fp, parse(t.slice(t.lastIndexOf('\n', at) + 1, end < 0 ? undefined : end)));
        }
      }
      return found;
    },
  };
}
