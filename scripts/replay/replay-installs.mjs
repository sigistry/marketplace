#!/usr/bin/env node
/*
 * Proves with the real Claude Code CLI that an update reaches people who
 * installed a hosted plugin at any time in the past.
 *
 * For every past state of every hosted plugin: install that old copy from a
 * local git marketplace, move the marketplace to its new state, refresh it and
 * run `claude plugin update` as a user would, then compare the installed files
 * with the new ones byte for byte, executable bit included.
 *
 * Every state is run twice: once with the marketplace moving to this working
 * tree ("repaired") and once moving to the last commit before the version
 * repair ("unrepaired"), which shows who would have stayed on old files.
 *
 * Usage:
 *   node scripts/replay/replay-installs.mjs --out <file.json>
 *     [--plugin <name>] [--limit <states per plugin>] [--jobs <n>]
 *     [--work <empty dir>] [--claude <path to the CLI>]
 *
 * Each run gets its own HOME and never sees yours. No login or model call.
 * The old marketplace is rebuilt under today's name: it was once called
 * "clauderegistry", and Claude Code files an install under the name it was
 * added with, so the name has no part in the update decision.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { HISTORY_END, pluginHistory } from './replay-versions.mjs';

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MANIFEST = '.claude-plugin/marketplace.json';
const URL = 'https://git.example.test/marketplace.git'; // rewritten to a local path, never contacted
const WHO = { GIT_AUTHOR_NAME: 'replay', GIT_AUTHOR_EMAIL: 'replay@example.test', GIT_COMMITTER_NAME: 'replay', GIT_COMMITTER_EMAIL: 'replay@example.test' };

function parseArgs(argv) {
  const opts = { jobs: Math.max(2, os.availableParallelism()), claude: 'claude', limit: Infinity };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, '');
    if (!['out', 'plugin', 'limit', 'jobs', 'work', 'claude'].includes(key) || argv[i + 1] === undefined) {
      console.error(`Unknown or incomplete option "${argv[i]}". See the top of this file for usage.`);
      process.exit(2);
    }
    opts[key] = ['limit', 'jobs'].includes(key) ? Number(argv[i + 1]) : argv[i + 1];
  }
  if (!opts.out || !(opts.limit >= 1) || !(opts.jobs >= 1)) {
    console.error('Usage: node scripts/replay/replay-installs.mjs --out <file.json> [--plugin <name>] [--limit <n>] [--jobs <n>] [--work <dir>] [--claude <path>]');
    process.exit(2);
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const work = opts.work ? path.resolve(opts.work) : fs.mkdtempSync(path.join(os.tmpdir(), 'replay-installs-'));
fs.mkdirSync(work, { recursive: true });

// One local repository holds every state. It borrows the objects of this
// repository and writes only to itself.
const store = path.join(work, 'store.git');
const storeEnv = { ...process.env, ...WHO, GIT_DIR: store, GIT_INDEX_FILE: path.join(work, 'index') };
const git = (args, extra = {}) =>
  execFileSync('git', args, { cwd: ROOT, env: storeEnv, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'pipe'], ...extra });
const repoObjects = path.resolve(ROOT, execFileSync('git', ['rev-parse', '--git-path', 'objects'], { cwd: ROOT, encoding: 'utf8' }).trim());
execFileSync('git', ['init', '-q', '--bare', store]);
fs.writeFileSync(path.join(store, 'objects', 'info', 'alternates'), repoObjects + '\n');

const commitTree = (tree, ...parents) => git(['commit-tree', tree, '-m', 'state', ...parents.flatMap((p) => ['-p', p])]).trim();

/** The working tree as it is now, frozen so that later edits cannot blur the result. */
function freezeWorkingTree() {
  git(['read-tree', '--empty']);
  git(['--work-tree', ROOT, 'add', '-A', '--', '.claude-plugin', 'plugins']);
  return git(['write-tree']).trim();
}

/** A marketplace that offers one plugin exactly as it was at `commit`. */
function oldMarketplace({ name, dir }, commit, today) {
  let entry = null;
  try {
    const entries = JSON.parse(git(['show', `${commit}:${MANIFEST}`])).plugins;
    entry = entries.find((e) => typeof e.source === 'string' && path.posix.normalize(e.source) === dir) ?? null;
  } catch {
    // The manifest did not exist yet or could not be read at this commit.
  }
  const listed = entry !== null && entry.name === name;
  const plugin = listed ? entry : today;
  const manifest = JSON.stringify({ name: 'sigistry', owner: { name: 'Sigistry' }, plugins: [plugin] }, null, 2);
  const blob = git(['hash-object', '-w', '--stdin'], { input: manifest }).trim();
  git(['read-tree', '--empty']);
  git(['--work-tree', work, 'read-tree', `--prefix=${dir}/`, `${commit}:${dir}`]);
  git(['update-index', '--add', '--cacheinfo', `100644,${blob},${MANIFEST}`]);
  return { tree: git(['write-tree']).trim(), listed };
}

/** Files of a plugin in a tree: Map(path -> { exec, bytes }). */
function filesInTree(tree, dir) {
  const files = new Map();
  for (const row of git(['ls-tree', '-r', '-z', `${tree}:${dir}`]).split('\0').filter(Boolean)) {
    const [meta, file] = row.split('\t');
    const [mode, , id] = meta.split(' ');
    files.set(file, { exec: mode === '100755', bytes: git(['cat-file', 'blob', id], { encoding: 'buffer' }) });
  }
  return files;
}

function filesOnDisk(dir) {
  const files = new Map();
  for (const item of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (item.isDirectory()) continue;
    const full = path.join(item.parentPath, item.name);
    files.set(path.relative(dir, full).split(path.sep).join('/'), {
      exec: (fs.statSync(full).mode & 0o100) !== 0,
      bytes: fs.readFileSync(full),
    });
  }
  return files;
}

function differences(want, have) {
  const names = new Set([...want.keys(), ...have.keys()]);
  return [...names]
    .filter((f) => !want.has(f) || !have.has(f) || want.get(f).exec !== have.get(f).exec || !want.get(f).bytes.equals(have.get(f).bytes))
    .sort();
}

const versionIn = (files) => JSON.parse(files.get('.claude-plugin/plugin.json').bytes.toString('utf8')).version;

async function replay(job, n) {
  const { plugin, state, scenario, target } = job;
  const box = path.join(work, `run-${n}`);
  const remote = path.join(box, 'marketplace.git');
  const home = path.join(box, 'home');
  const config = path.join(home, '.claude');
  fs.mkdirSync(home, { recursive: true });
  const id = `${plugin.name}@sigistry`;
  const row = { plugin: plugin.name, commit: state.commit, scenario, old_version: versionIn(state.files), entry_from_history: state.listed };
  try {
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    fs.writeFileSync(path.join(remote, 'objects', 'info', 'alternates'), `${path.join(store, 'objects')}\n${repoObjects}\n`);
    const point = (commit) => execFileSync('git', ['--git-dir', remote, 'update-ref', 'refs/heads/main', commit]);
    fs.writeFileSync(path.join(home, '.gitconfig'), `[url "file://${remote}"]\n\tinsteadOf = ${URL}\n`);

    // A clean environment: nothing from the caller but PATH.
    const env = {
      PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: config, TMPDIR: box,
      GIT_CONFIG_NOSYSTEM: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    };
    const claude = async (...args) => (await run(opts.claude, ['plugin', ...args], { cwd: box, env, timeout: 180000 })).stdout.trim();
    const installed = () => {
      const list = JSON.parse(fs.readFileSync(path.join(config, 'plugins', 'installed_plugins.json'), 'utf8')).plugins[id];
      return { version: list[0].version, files: filesOnDisk(list[0].installPath) };
    };

    point(state.marketplace);
    await claude('marketplace', 'add', URL);
    await claude('install', id);
    const start = installed();
    const wrongStart = differences(state.files, start.files);
    if (wrongStart.length > 0) throw new Error(`the old copy did not install as it was: ${wrongStart.slice(0, 5).join(', ')}`);

    point(state.next[scenario]);
    await claude('marketplace', 'update', 'sigistry');
    row.cli = JSON.parse((await claude('update', id, '--json')).split('\n').pop()).message;
    const end = installed();
    const differ = differences(target.files.get(plugin.name), end.files);
    row.installed_version = end.version;
    row.marketplace_version = target.versions.get(plugin.name);
    row.version_matches = row.installed_version === row.marketplace_version;
    row.differing_files = differ;
    row.result = differ.length === 0 ? 'current' : differ.every((f) => f === 'README.md') ? 'old README only' : 'stuck on old files';
  } catch (e) {
    row.result = 'error';
    row.error = String(e.stderr || e.message).trim().slice(0, 500);
  }
  fs.rmSync(box, { recursive: true, force: true });
  return row;
}

const history = pluginHistory().filter((p) => !opts.plugin || p.name === opts.plugin);
if (history.length === 0) {
  console.error(`No hosted plugin is called "${opts.plugin}".`);
  process.exit(2);
}
const trees = { repaired: freezeWorkingTree(), unrepaired: git(['rev-parse', `${HISTORY_END}^{tree}`]).trim() };
const targets = {};
for (const [scenario, tree] of Object.entries(trees)) {
  const entries = JSON.parse(git(['show', `${tree}:${MANIFEST}`])).plugins;
  targets[scenario] = {
    files: new Map(history.map((p) => [p.name, filesInTree(tree, p.dir)])),
    versions: new Map(entries.map((e) => [e.name, e.version])),
    entries: new Map(entries.map((e) => [e.name, e])),
  };
}

const queue = [];
for (const plugin of history) {
  for (const commit of plugin.commits.slice(0, opts.limit)) {
    const old = oldMarketplace(plugin, commit, targets.unrepaired.entries.get(plugin.name));
    const marketplace = commitTree(old.tree);
    const next = Object.fromEntries(Object.entries(trees).map(([s, tree]) => [s, commitTree(tree, marketplace)]));
    const state = { commit, listed: old.listed, marketplace, next, files: filesInTree(old.tree, plugin.dir) };
    for (const scenario of Object.keys(trees)) queue.push({ plugin, state, scenario, target: targets[scenario] });
  }
}

const rows = new Array(queue.length);
let next = 0;
await Promise.all(
  Array.from({ length: Math.min(opts.jobs, queue.length) }, async () => {
    while (next < queue.length) {
      const n = next++;
      rows[n] = await replay(queue[n], n);
    }
  }),
);
const cli = (await run(opts.claude, ['--version'], { env: { PATH: process.env.PATH, HOME: work } })).stdout.trim();
if (!opts.work) fs.rmSync(work, { recursive: true, force: true });

const summary = {};
for (const scenario of Object.keys(trees)) {
  const mine = rows.filter((r) => r.scenario === scenario);
  const count = (result) => mine.filter((r) => r.result === result).length;
  summary[scenario] = {
    past_copies: mine.length,
    current: count('current'),
    old_readme_only: count('old README only'),
    stuck: count('stuck on old files'),
    stuck_plugins: new Set(mine.filter((r) => r.result === 'stuck on old files').map((r) => r.plugin)).size,
    errors: count('error'),
    version_differs_from_marketplace: mine.filter((r) => r.version_matches === false).length,
  };
}
fs.writeFileSync(opts.out, JSON.stringify({ cli, history_end: HISTORY_END, plugins: history.length, summary, rows }, null, 2) + '\n');
console.log(`${cli}, ${history.length} plugins`);
console.table(summary);
const good = rows.filter((r) => r.scenario === 'repaired').every((r) => r.result === 'current' && r.version_matches) && !rows.some((r) => r.result === 'error');
console.log(good ? 'Every past copy ends up on the current files and version.' : 'Some past copies do not end up on the current files and version, see the output file.');
process.exitCode = good ? 0 : 1;
