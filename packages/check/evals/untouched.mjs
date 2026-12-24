#!/usr/bin/env node
/*
 * Installs real plugins with Claude Code itself and expects no alarm.
 *
 * Usage: node untouched.mjs <list.txt> <work-dir> [plugins per system, default 40] [seed]
 *   list.txt: public marketplaces to pick from, one owner/name on each line
 *
 * Three systems. Only the first is the real thing when run on Linux; the others
 * copy what differs there: Git's Windows line endings, missing program bits and
 * folder names on Windows; decomposed accents in file names on macOS.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [names, work, per = '40', seed = '1'] = process.argv.slice(2);
const BIN = fileURLToPath(new URL('../bin/sigistry.mjs', import.meta.url));
let s = Number(seed);
const rnd = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
const sh = (cmd, args, env, ms = 90000) => new Promise((ok) => {
  const c = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
  const t = setTimeout(() => c.kill('SIGKILL'), ms);
  c.on('close', (code) => { clearTimeout(t); ok({ code, out }); });
});

const repos = fs.readFileSync(names, 'utf8').split('\n').filter(Boolean).sort();
for (let i = repos.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [repos[i], repos[j]] = [repos[j], repos[i]]; }

const systems = {
  linux: { home: 'linux', git: '' },
  macos: { home: 'Users/Zoë Smith', git: '', platform: 'darwin', after: decompose },
  windows: { home: 'C Users/Jo & Co (work)', git: '[core]\n\tautocrlf = true\n', platform: 'win32', after: dropBits },
};
function each(dir, f) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) each(p, f); f(p, e); } }
function decompose(cache) { each(cache, (p) => { const q = path.join(path.dirname(p), path.basename(p).normalize('NFD')); if (q !== p) fs.renameSync(p, q); }); }
function dropBits(cache) { each(cache, (p, e) => { if (e.isFile()) fs.chmodSync(p, 0o666); }); }

async function one(name, sys) {
  const home = path.join(work, sys.home);
  if (!process.env.RECHECK) fs.rmSync(home, { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC|CCR_)/.test(k)));
  Object.assign(env, { HOME: home, GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'), GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', DISABLE_AUTOUPDATER: '1' });
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, sys.git);
  let installed = process.env.RECHECK ? Infinity : 0;
  const mine = Object.keys(systems).indexOf(name);
  for (let i = mine; installed < Number(per) && i < repos.length; i += 3) {
    const add = await sh('claude', ['plugin', 'marketplace', 'add', repos[i]], env);
    if (add.code !== 0) continue; // not a marketplace, or renamed since
    const known = JSON.parse(fs.readFileSync(path.join(home, '.claude/plugins/known_marketplaces.json'), 'utf8'));
    const [market, m] = Object.entries(known).find(([, x]) => x.source?.repo?.toLowerCase() === repos[i].toLowerCase()) ?? [];
    if (!m) continue;
    const names = JSON.parse(fs.readFileSync(path.join(m.installLocation, '.claude-plugin/marketplace.json'), 'utf8')).plugins.map((p) => p.name).slice(0, 2);
    for (const n of names) if ((await sh('claude', ['plugin', 'install', `${n}@${market}`], env)).code === 0) installed++;
  }
  if (!process.env.RECHECK) sys.after?.(path.join(home, '.claude/plugins/cache'));
  const pre = path.join(work, `${name}.mjs`);
  fs.writeFileSync(pre, sys.platform ? `Object.defineProperty(process, 'platform', { value: ${JSON.stringify(sys.platform)} });` : '');
  fs.mkdirSync(path.join(home, 'project'), { recursive: true });
  const r = await sh(process.execPath, ['--import', pre, BIN, 'check', '--json', '--no-save', '--home', home, '--project', path.join(home, 'project')], env, 300000);
  const j = JSON.parse(r.out);
  fs.writeFileSync(path.join(work, `${name}.json`), r.out);
  const alarms = j.results.filter((x) => ['changed', 'unreadable'].includes(x.status));
    // Packages that Claude Code itself installs are a notice. Any other added file here would be a mistake.
  for (const x of j.results.filter((x) => x.status === 'extra')) if (!x.files.every((f) => f.startsWith('node_modules/ '))) alarms.push(x);
  for (const a of alarms) console.log('  ', a.id, a.source?.repo, a.commit, a.status, a.detail, (a.files ?? []).slice(0, 4).join(', '));
  for (const x of j.results.filter((x) => x.kind === 'plugin' && ['unconfirmed', 'unreached'].includes(x.status))) console.log('   not confirmed:', x.id, x.detail);
  console.log(name, JSON.stringify(j.summary), 'alarms', alarms.length);
  return alarms.length;
}
const n = await Promise.all(Object.entries(systems).map(([k, v]) => one(k, v)));
process.exitCode = n.some(Boolean) ? 1 : 0;
