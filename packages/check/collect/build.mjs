#!/usr/bin/env node
/*
 * Turns collected results into the offline database.
 *
 * Usage: node build.mjs <out-dir> <results.jsonl> [more results ...]
 * Later files win when a repository appears twice; versions from an existing
 * database in <out-dir> are kept, so history grows with every run.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { shardOf } from '../lib/database.mjs';
import { commitCode, fingerprint, parseLsTree, execCode } from '../lib/fingerprint.mjs';

const [outDir, ...inputs] = process.argv.slice(2);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const VERSIONS = Number(process.env.VERSIONS ?? 6);
const FILES = Number(process.env.FILES ?? 1000);
const repos = new Map();
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

for (const f of inputs) {
  for await (const l of readline.createInterface({ input: fs.createReadStream(f) })) {
    if (!l) continue;
    const r = JSON.parse(l);
    if (r.error || !r.plugins.length) continue;
    repos.set(r.repo.toLowerCase(), r);
  }
}

const old = new Map();
const oldOrders = new Map();
if (fs.existsSync(path.join(outDir, 'index.json'))) {
  for (const f of fs.readdirSync(outDir).filter((n) => /^[0-9a-f]{2}\.jsonl$/.test(n))) {
    for (const l of fs.readFileSync(path.join(outDir, f), 'utf8').split('\n')) if (l) { const r = JSON.parse(l); if (r.h) { oldOrders.set(r.r.toLowerCase(), r.h); continue; } old.set(`${r.r.toLowerCase()}\n${r.p}`, r); }
  }
}

const records = new Map(old);
/** Does some commit lie inside a version? Only then is the order of commits worth keeping. */
const within = (h, vs) => { const o = h.match(/.{5}/g) ?? []; const at = (c) => o.indexOf(commitCode(c)); return vs.some((v) => v[1] && at(v[1]) - at(v[0]) > 1); };
for (const r of repos.values()) {
  for (const p of r.plugins) {
    if (!p.versions.length) continue;
    const key = `${r.repo.toLowerCase()}\n${p.path}`;
    const pins = p.versions.filter((v) => v.pin);
    const line = p.versions.filter((v) => !v.pin).slice(0, VERSIONS);
    const versions = [];
    for (const v of [...line, ...pins]) {
      if (versions.some((w) => w[3] === v.fp && w[4] === v.x)) continue;
      versions.push([v.c, v.since ? v.since.slice(0, 12) : 0, v.d, v.fp, v.x || 0, ...(v.crlf === undefined ? [] : [v.crlf])]);
    }
    const before = old.get(key);
    for (const v of before?.v ?? []) {
      const same = versions.find((w) => w[3] === v[3] && (w[4] || 0) === (v[4] || 0));
      if (!same) versions.push(v);
      else if (v[1] || v[0]) same[1] = v[1] || v[0].slice(0, 12); // it began earlier than this look could see
    }
    // Full commit ids for the newest version, 12 digits for the rest: enough to look one up.
    const v = versions.map((w, i) => { const c = i ? w[0].slice(0, 12) : w[0]; return w[5] !== undefined ? [c, ...w.slice(1)] : w[4] ? [c, w[1], w[2], w[3], w[4]] : [c, w[1], w[2], w[3]]; });
    // The same commits as Claude Code installs them, where links lead out of the folder.
    const inst = [];
    for (const w of [...(p.inst ?? []).slice(0, VERSIONS * 2).map((w) => [w.c.slice(0, 12), w.since ? w.since.slice(0, 12) : 0, w.d, w.fp, ...(w.x ? [w.x] : [])]), ...(before?.i ?? [])]) {
      if (!inst.some((q) => q[3] === w[3] && (q[4] || 0) === (w[4] || 0) && q[0] === w[0])) inst.push(w);
    }
    // The collector lists the newest version's files first. If all versions are too many, keep those.
    const newest = p.files && p.files.length > FILES && p.count <= FILES;
    let f = p.files && (newest || p.files.length <= FILES) ? [...new Set((newest ? p.files.slice(0, p.count) : p.files).map((c) => c.slice(0, 4)))].join('') : "";
    if (f && !newest && before?.f && !before.fn) { const s = new Set(p.files.map((c) => c.slice(0, 4))); f += (before.f.match(/.{4}/g) ?? []).filter((c) => !s.has(c)).join(''); }
    records.set(key, {
      r: r.repo, p: p.path, n: p.names, c: p.count, v, ...(inst.length ? { i: inst } : {}), ...(f ? { f } : {}), ...(f && newest ? { fn: 1 } : {}), ...(r.log === undefined ? { s: null } : p.signals.length ? { s: p.signals.sort() } : {}),
      ...(p.skills.length ? { k: [...new Set(p.skills.map((k) => k[1]))].sort() } : {}), ...(p.sub ? { sub: p.sub } : {}), ...(r.crlf ? { crlf: 1 } : {}),
    });
  }
}

fs.mkdirSync(outDir, { recursive: true });
const shards = Array.from({ length: 256 }, () => []);
for (const r of records.values()) shards[parseInt(shardOf(r.r), 16)].push(r);
const byRepo = new Map();
for (const r of records.values()) { const k = r.r.toLowerCase(); if (!byRepo.has(k)) byRepo.set(k, []); byRepo.get(k).push(r); }
for (const [k, rows] of byRepo) {
  const now = repos.get(k)?.log?.match(/.{5}/g) ?? [];
  const seen = new Set(now);
  const h = [...now, ...(oldOrders.get(k)?.match(/.{5}/g) ?? []).filter((c) => !seen.has(c))].slice(0, 2000).join('');
  if (h && rows.some((r) => within(h, [...r.v, ...(r.i ?? [])]))) shards[parseInt(shardOf(k), 16)].push({ r: rows[0].r, h });
}
let bytes = 0;
shards.forEach((rows, i) => {
  rows.sort((a, b) => cmp(a.r.toLowerCase(), b.r.toLowerCase()) || cmp(a.p ?? '', b.p ?? ''));
  const text = rows.map((r) => JSON.stringify(r) + '\n').join('');
  bytes += Buffer.byteLength(text);
  fs.writeFileSync(path.join(outDir, `${i.toString(16).padStart(2, '0')}.jsonl`), text);
});

// What Sigistry's own check has read: the exact files at the commit it names.
const verified = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'verified.json'), 'utf8')).plugins;
const market = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'marketplace.json'), 'utf8')).plugins;
const plugins = [];
const without = [];
for (const [id, v] of Object.entries(verified)) {
  const e = market.find((m) => m.name === id);
  if (!e || !['verified', 'stale', 'attested'].includes(v.status)) { without.push(id); continue; }
  if (typeof e.source === 'string') {
    const dir = e.source.replace(/^\.\//, '');
    const t = parseLsTree(execFileSync('git', ['-C', ROOT, 'ls-tree', '-r', '-z', `HEAD:${dir}`], { encoding: 'utf8' }));
    plugins.push({ id, repo: 'sigistry/marketplace', path: dir, commit: execFileSync('git', ['-C', ROOT, 'log', '-1', '--format=%H', '--', dir], { encoding: 'utf8' }).trim(), date: v.date, fp: fingerprint(t.entries), x: execCode(t.entries) });
  } else {
    const sha = e.source.sha ?? v.sha ?? v.commit;
    const repo = String(e.source.url ?? e.source.repo).replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '');
    const dir = String(e.source.path ?? '').replace(/^\.(\/|$)|\/$/g, '');
    const r = [...records.values()].find((x) => x.r.toLowerCase() === repo.toLowerCase() && x.p === dir);
    const hit = sha && r?.v.find((w) => sha.startsWith(w[0]) || (w[1] && sha.startsWith(w[1])));
    if (hit) plugins.push({ id, repo, path: dir, commit: sha, date: v.date, fp: hit[3], x: hit[4] || '' });
    else without.push(id);
  }
}
fs.writeFileSync(path.join(outDir, 'reviewed.json'), JSON.stringify({ about: 'Fingerprints of the exact files the Sigistry checks passed. See ../verified.json for the results.', methodology: 'https://sigistry.com/verification', plugins }, null, 1) + '\n');

const all = [...records.values()];
const signals = {};
for (const r of all) for (const s of r.s ?? []) signals[s] = (signals[s] ?? 0) + 1;
const index = {
  format: 1, date: new Date().toISOString().slice(0, 10), plugins: all.length, repositories: new Set(all.map((r) => r.r.toLowerCase())).size,
  distinct: new Set(all.map((r) => r.v[0][3])).size, versions: all.reduce((n, r) => n + r.v.length, 0),
  skills: new Set(all.flatMap((r) => r.k ?? [])).size, reviewed: plugins.length, signals,
  signalsReadFor: all.filter((r) => r.s !== null).length, canChange: all.filter((r) => (r.s ?? []).some((s) => s !== 'pinned-package')).length,
};
fs.writeFileSync(path.join(outDir, 'index.json'), JSON.stringify(index, null, 1) + '\n');
console.log(JSON.stringify(index), `${(bytes / 1e6).toFixed(1)} MB`, without.length ? `no reviewed fingerprint: ${without.join(', ')}` : '');
