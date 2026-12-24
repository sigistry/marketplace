#!/usr/bin/env node
/*
 * Finds public repositories that hold agent plugins, through GitHub search.
 *
 * GitHub returns at most 1,000 results for one query, so each query is cut into
 * slices (by file size, or by the day a repository was created) until every
 * slice fits. Finished slices are remembered: stop it and start it again freely.
 *
 * Usage: node discover.mjs <code|repos> <out-dir>
 * Needs the gh CLI, signed in.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

const [mode, outDir] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `${mode}.jsonl`);
const doneFile = path.join(outDir, `${mode}.done`);
const done = new Set(fs.existsSync(doneFile) ? fs.readFileSync(doneFile, 'utf8').split('\n') : []);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GAP = mode === 'code' ? 6200 : 2100; // 10 and 30 requests a minute
let last = 0;

async function search(q, page) {
  for (let attempt = 0; ; attempt++) {
    await sleep(Math.max(0, last + GAP - Date.now()));
    last = Date.now();
    const kind = mode === 'code' ? 'code' : 'repositories';
    const r = await new Promise((ok) =>
      execFile('gh', ['api', '-X', 'GET', `search/${kind}`, '-f', `q=${q}`, '-f', 'per_page=100', '-f', `page=${page}`],
        { maxBuffer: 1 << 28 }, (err, out, stderr) => ok({ err, out, stderr })));
    if (!r.err) return JSON.parse(r.out);
    if (attempt >= 8) throw new Error(`${q}: ${r.stderr}`);
    await sleep(/rate limit|secondary/i.test(r.stderr) ? 60000 : 3000 * (attempt + 1));
  }
}

function save(items) {
  const lines = items.map((i) => JSON.stringify(mode === 'code'
    ? { repo: i.repository.full_name, path: i.path, fork: i.repository.fork }
    : { repo: i.full_name, fork: i.fork, stars: i.stargazers_count, size: i.size, pushed: i.pushed_at }));
  if (lines.length) fs.appendFileSync(outFile, lines.join('\n') + '\n');
}

/** Read every page of one slice whose first page is already here. */
async function pages(q, first) {
  save(first.items);
  const n = Math.min(10, Math.ceil(first.total_count / 100));
  for (let p = 2; p <= n; p++) {
    const r = await search(q, p);
    save(r.items);
    if (!r.items.length) break;
  }
}

async function slice(base, lo, hi, fmt) {
  const q = `${base} ${fmt(lo, hi)}`;
  if (done.has(q)) return;
  const first = await search(q, 1);
  if (first.total_count > 1000 && hi > lo) {
    const mid = Math.floor((lo + hi) / 2);
    await slice(base, lo, mid, fmt);
    await slice(base, mid + 1, hi, fmt);
  } else {
    await pages(q, first);
    console.log(`${first.total_count}\t${q}`);
  }
  done.add(q);
  fs.appendFileSync(doneFile, q + '\n');
}

const day = (n) => new Date(n * 86400000).toISOString().slice(0, 10);
if (mode === 'code') {
  const bySize = (a, b) => `size:${a}..${b}`;
  // Narrow starting slices: most of these files are between 100 bytes and 2 KB.
  const step = (base, w) => (async () => {
    for (let a = 0; a < 2000; a += w) await slice(base, a, a + w - 1, bySize);
    await slice(base, 2000, 400000, bySize);
  })();
  await step('filename:plugin.json path:.claude-plugin', 16);
  await step('filename:marketplace.json path:.claude-plugin', 10);
} else {
  const today = Math.floor(Date.now() / 86400000);
  const start = Math.floor(Date.parse('2025-02-01') / 86400000);
  for (const t of ['claude-code-plugin', 'claude-plugin', 'claude-code-plugins', 'claude-plugins',
    'claude-code-marketplace', 'plugin-marketplace', 'claude-code-hooks', 'claude-code-skills', 'claude-skills',
    'claude-code-mods', 'claude-code-mod', 'claude-mods', 'claude-code-extension', 'claude-code-skill', 'claude-skill', 'claude-cowork',
    'claude-code-statusline', 'claude-code-agents', 'claude-code-commands', 'claude-code-subagents', 'agent-plugins', 'codex-plugin', 'agent-skill',
    'agent-skills', 'claude-code'])
    await slice(`topic:${t}`, start, today, (a, b) => `created:${day(a)}..${day(b)}`);
  for (const n of ['claude-code-plugin', 'claude-plugins', 'claude-plugin', 'claude-marketplace', 'claude-code', 'claude-skills', 'claude-mod', 'cc-plugin', 'agent-skills', 'claude'])
    await slice(`${n} in:name`, start, today, (a, b) => `created:${day(a)}..${day(b)}`);
}
console.log('finished');
