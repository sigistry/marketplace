#!/usr/bin/env node
/*
 * Merges what the searches found with what marketplaces point to, into one list
 * of repositories to read.
 *
 * Usage: node targets.mjs <discovery-dir> <targets-out> [results.jsonl | database folder ...]
 * Repositories in collect/held-out.json are left out (see that file for why).
 */
import fs from 'node:fs';
import readline from 'node:readline';
import path from 'node:path';

const [dir, outFile, ...results] = process.argv.slice(2);
const heldFile = new URL('./held-out.json', import.meta.url);
const held = new Set(fs.existsSync(heldFile) ? JSON.parse(fs.readFileSync(heldFile, 'utf8')).repos.map((r) => r.toLowerCase()) : []);
const map = new Map();

export function repoOf(ref) {
  const s = typeof ref.repo === 'string' ? ref.repo : typeof ref.url === 'string' ? ref.url : '';
  const m = s.trim().match(/^(?:(?:https?:\/\/|git\+https:\/\/|git@|ssh:\/\/git@)?(?:www\.)?github\.com[/:])?([\w-]+)\/([\w.-]+?)(?:\.git)?\/?(?:[#?].*)?$/);
  if (m) return { repo: `${m[1]}/${m[2]}` };
  if (/^https:\/\/(gitlab\.com|bitbucket\.org)\/[\w./-]+$/.test(s)) return { url: s };
  return null;
}
const add = (t, pin) => {
  const k = (t.repo ?? t.url).toLowerCase();
  if (held.has(k)) return;
  if (!map.has(k)) map.set(k, { ...t, pins: [] });
  const e = map.get(k);
  if (pin && !e.pins.some((p) => p.sha === pin.sha && p.path === pin.path)) e.pins.push(pin);
};

for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'))) {
  for await (const l of readline.createInterface({ input: fs.createReadStream(path.join(dir, f)) })) {
    if (!l) continue;
    const r = JSON.parse(l);
    if (!r.fork) add({ repo: r.repo });
  }
}
let refs = 0;
for (const f of results) {
  if (!fs.existsSync(f)) continue;
  if (fs.statSync(f).isDirectory()) { // the database itself: look again at everything it knows
    for (const n of fs.readdirSync(f).filter((x) => /^[0-9a-f]{2}\.jsonl$/.test(x))) {
      for (const l of fs.readFileSync(path.join(f, n), 'utf8').split('\n')) if (l) { const r = JSON.parse(l).r; add(r.includes('://') ? { url: r } : { repo: r }); }
    }
    continue;
  }
  for await (const l of readline.createInterface({ input: fs.createReadStream(f) })) {
    if (!l) continue;
    for (const ref of JSON.parse(l).refs) {
      const t = repoOf(ref);
      if (!t) continue;
      refs++;
      add(t, /^[0-9a-f]{40}$/.test(ref.sha ?? '') ? { sha: ref.sha, path: ref.path ?? '', name: ref.name } : null);
    }
  }
}
fs.writeFileSync(outFile, [...map.values()].map((t) => JSON.stringify(t.pins.length ? t : { ...t, pins: undefined })).join('\n') + '\n');
console.log(`${map.size} repositories (${refs} marketplace references)`);
