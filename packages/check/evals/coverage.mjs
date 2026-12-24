#!/usr/bin/env node
/*
 * Coverage against public lists that were set aside before collecting began
 * (collect/held-out.json) and never used to find plugins.
 *
 * Usage: node coverage.mjs <db> <folder with a clone of each list> [missing-out.json]
 */
import fs from 'node:fs';
import path from 'node:path';

const [db, lists, missingOut] = process.argv.slice(2);
const have = new Set();
const places = new Set();
for (const n of fs.readdirSync(db).filter((x) => /^..\.jsonl$/.test(x))) {
  for (const l of fs.readFileSync(path.join(db, n), 'utf8').split('\n')) if (l) { const r = JSON.parse(l); if (r.h) continue; have.add(r.r.toLowerCase()); places.add(`${r.r}:${r.p}`.toLowerCase()); }
}
const gh = (u) => String(u).match(/github\.com[/:]([\w-]+\/[\w.-]+?)(?:\.git)?(?:[/)#?].*)?$/)?.[1] ?? (/^[\w-]+\/[\w.-]+$/.test(u) ? u : null);
const dir = (p) => path.posix.normalize(String(p || '.')).replace(/^\.(\/|$)|\/+$/g, '');
const out = {};

// 1. Anthropic's community marketplace: every entry names a repository, a folder and a commit.
const m = JSON.parse(fs.readFileSync(path.join(lists, 'anthropics_claude-plugins-community/.claude-plugin/marketplace.json'), 'utf8')).plugins;
out['anthropics/claude-plugins-community'] = m.filter((p) => typeof p.source === 'object').map((p) => [gh(p.source.url ?? p.source.repo), dir(p.source.path)]).filter(([r]) => r);
// 2. A catalog of marketplaces: the rows it marks as healthy.
out['Chat2AnyLLM/awesome-claude-plugins'] = fs.readFileSync(path.join(lists, 'Chat2AnyLLM_awesome-claude-plugins/README.md'), 'utf8').split('\n')
  .map((l) => l.match(/^\| \[([\w-]+\/[\w.-]+)\]\(https:\/\/github\.com.*\| ✅ ok \|/)?.[1]).filter(Boolean).map((r) => [r, null]);
// 3. An index of plugins that use Claude Code's newer "mods".
out['karanb192/awesome-claude-code-mods'] = JSON.parse(fs.readFileSync(path.join(lists, 'k192/data/mods.json'), 'utf8')).mods.filter((x) => x.hasManifest).map((x) => [x.repo, dir(x.path)]);

const missing = {};
for (const [name, rows] of Object.entries(out)) {
  const repos = new Set(rows.map(([r]) => r.toLowerCase()));
  const hit = [...repos].filter((r) => have.has(r));
  const exact = rows.filter(([r, p]) => p !== null && places.has(`${r}:${p}`.toLowerCase())).length;
  const known = rows.filter(([, p]) => p !== null).length;
  missing[name] = [...repos].filter((r) => !have.has(r));
  console.log(`${name}: ${hit.length} of ${repos.size} repositories (${(100 * hit.length / repos.size).toFixed(1)}%)${known ? `, ${exact} of ${known} plugins at the exact folder (${(100 * exact / known).toFixed(1)}%)` : ''}`);
}
if (missingOut) fs.writeFileSync(missingOut, JSON.stringify(missing));
