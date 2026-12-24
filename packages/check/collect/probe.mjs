#!/usr/bin/env node
/*
 * Puts the repositories that offer plugins at the front of the queue.
 *
 * A marketplace or a single plugin has a manifest in the top .claude-plugin
 * folder. Asking for that one file is far quicker than reading a repository.
 *
 * Usage: node probe.mjs <targets.jsonl> <answers.jsonl> [--jobs 40] [--minutes 5] [--out ordered.jsonl]
 */
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : args.splice(i, 2)[1]; };
const JOBS = Number(opt('jobs', 40));
const MINUTES = Number(opt('minutes', 5));
const OUT = opt('out', null);
const [targets, answers] = args;
const known = new Map();
if (fs.existsSync(answers)) for (const l of fs.readFileSync(answers, 'utf8').split('\n')) if (l) { const [r, y] = JSON.parse(l); known.set(r, y); }
const rows = fs.readFileSync(targets, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const key = (t) => (t.repo ?? t.url).toLowerCase();
const ask = rows.filter((t) => t.repo && !t.pins && !known.has(key(t))).map((t) => t.repo);
const until = Date.now() + MINUTES * 60000;
const began = Date.now();
let n = 0;

/** One curl process asks for many files over the same connections. */
function batch(repos) {
  return new Promise((ok) => {
    const files = repos.flatMap((r) => ['marketplace', 'plugin'].map((f) => [r, `https://raw.githubusercontent.com/${r}/HEAD/.claude-plugin/${f}.json`]));
    const config = files.map(([, u]) => `url = "${u}"\noutput = "/dev/null"`).join('\n');
    const c = spawn('curl', ['-s', '-I', '--parallel', '--parallel-max', String(JOBS), '--max-time', '60', '-w', '%{http_code} %{url}\n', '-K', '-']);
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.on('close', () => {
      const code = new Map(out.split('\n').map((l) => l.split(' ')).filter((x) => x[1]).map(([s, u]) => [u, s]));
      const lines = [];
      for (const r of repos) {
        const s = files.filter(([x]) => x === r).map(([, u]) => code.get(u));
        if (s.includes('200')) { known.set(r.toLowerCase(), 1); lines.push(JSON.stringify([r.toLowerCase(), 1])); }
        else if (s.every((x) => x === '404')) { known.set(r.toLowerCase(), 0); lines.push(JSON.stringify([r.toLowerCase(), 0])); }
      }
      if (lines.length) fs.appendFileSync(answers, lines.join('\n') + '\n');
      ok(lines.length);
    });
    c.stdin.end(config);
  });
}
while (ask.length && Date.now() < until) n += await batch(ask.splice(0, 400));
const yes = [...known.values()].filter(Boolean).length;
console.log(`${n} answers in ${Math.round((Date.now() - began) / 1000)}s, ${ask.length} not asked yet; ${yes} of ${known.size} have a manifest`);
if (OUT) {
  const rank = (t) => (t.pins ? 0 : known.get(key(t)) === 1 ? 1 : known.has(key(t)) ? 3 : 2);
  fs.writeFileSync(OUT, rows.map((t, i) => [rank(t), i, t]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(([, , t]) => JSON.stringify(t)).join('\n') + '\n');
}
