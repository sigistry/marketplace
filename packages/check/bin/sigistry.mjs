#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inventory } from '../lib/inventory.mjs';
import { check } from '../lib/check.mjs';
import { render } from '../lib/report.mjs';

const HELP = `sigistry check            check everything your coding agents load
sigistry check <folder>   check one plugin or skill folder
sigistry accept <name>    you made or expected this change: remember it as it is now

  --json          machine-readable result
  --offline       do not look anything up; compare only with what is on this computer
  --strict        also fail when something is not confirmed or has added files
  --project <dir> project to look at (default: this folder)
  --no-save       do not remember what was seen
  --all           list every file

Exit code: 0 nothing changed, 1 something changed or could not be read,
2 the check could not run, or a source did not answer.

Each plugin is looked up at its own public source, usually github.com, with git.
That host sees which plugins you check. Nothing is sent to Sigistry.`;

function parse(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (['--project', '--home'].includes(a)) { if (argv[i + 1] === undefined) throw new Error(`${a} needs a folder`); o[a.slice(2)] = path.resolve(argv[++i]); }
    else if (['--json', '--strict', '--all', '--offline', '--no-save', '--help', '--version'].includes(a)) o[a.slice(2)] = true;
    else if (a.startsWith('-') && a !== '-h') throw new Error(`Unknown option ${a}`);
    else if (a === '-h') o.help = true;
    else o._.push(a);
  }
  return o;
}

try {
  const o = parse(process.argv.slice(2));
  const [cmd, target] = o._;
  if (o.version) { console.log(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version); process.exit(0); }
  if (o.help || !cmd) { console.log(HELP); process.exit(0); }
  if (cmd !== 'check' && cmd !== 'accept') throw new Error(`Unknown command "${cmd}". Try: sigistry check`);
  if (cmd === 'accept' && !target) throw new Error('Which one? Try: sigistry accept <name>');

  const home = o.home ?? os.homedir();
  const memory = path.join(home, '.sigistry', 'seen.json');
  let seen = {};
  if (fs.existsSync(memory)) {
    try { seen = JSON.parse(fs.readFileSync(memory, 'utf8')); } catch { throw new Error(`${memory} is damaged. Move it away to start again.`); }
  }
  let found;
  if (cmd === 'check' && target) {
    const dir = path.resolve(target);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`${dir} is not a folder`);
    found = { items: [{ kind: fs.existsSync(path.join(dir, 'SKILL.md')) && !fs.existsSync(path.join(dir, '.claude-plugin')) ? 'skill' : 'plugin', agent: 'Claude Code', id: path.basename(dir), name: path.basename(dir), dir, loose: true, enabled: true }], problems: [] };
  } else found = inventory({ home, project: o.project ?? process.cwd() });

  if (cmd === 'accept') found.items = found.items.filter((x) => x.id === target || x.id.split('@')[0] === target);
  const r = await check(found.items, { seen, offline: !!o.offline });
  if (r.problem) console.error(r.problem);
  let keep = r.seen;
  if (cmd === 'accept') {
    const hits = r.results.filter((x) => x.id === target || x.id.split('@')[0] === target);
    if (!hits.length) throw new Error(`Nothing installed is called "${target}"`);
    keep = { ...seen };
    for (const h of hits) if (h.packages) keep[`${h.key}|packages`] = { print: h.packages, date: new Date().toISOString().slice(0, 10) };
    for (const h of hits) if (h.print) keep[h.key] = { print: h.print, date: new Date().toISOString().slice(0, 10), accepted: true };
  }
  if (!o['no-save'] && !(cmd === 'check' && target)) {
    fs.mkdirSync(path.dirname(memory), { recursive: true });
    const tmp = `${memory}.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(keep, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, memory);
  }
  if (cmd === 'accept') { console.log(`Remembered ${target} as it is now.`); process.exit(0); }

  const results = r.results.map(({ key, print, packages, ...x }) => x);
  const count = (...s) => results.filter((x) => s.includes(x.status)).length;
  const bad = count('changed', 'unreadable') + found.problems.length + (o.strict ? count('unknown', 'unconfirmed', 'extra') : 0);
  if (o.json) {
    const summary = Object.fromEntries(['changed', 'unreadable', 'extra', 'unreached', 'unconfirmed', 'unknown', 'accepted', 'matches', 'reviewed', 'yours'].map((s) => [s, count(s)]));
    console.log(JSON.stringify({ format: 1, offline: !!o.offline, summary, problems: found.problems, results }, null, 2));
  } else console.log(render({ results, problems: found.problems, offline: o.offline }, { color: process.stdout.isTTY && !process.env.NO_COLOR, all: o.all }));
  process.exitCode = bad ? 1 : count('unreached') ? 2 : 0;
} catch (e) {
  console.error(e.message);
  process.exitCode = 2;
}
