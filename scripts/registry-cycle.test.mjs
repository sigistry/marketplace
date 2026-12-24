// Run with: node --test scripts/registry-cycle.test.mjs
//
// The whole cycle on a small registry with local stand-ins for GitHub: an
// external plugin moves on, its badge goes outdated, the renewal is merged, and
// the badge returns. Then the same with things going wrong on the way.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { applyEdits } from './lib/renewal.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const boxes = [];
const servers = [];
after(() => {
  boxes.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
  servers.forEach((s) => s.close());
});

const README = `# Tool\n\nInstall with /plugin install tool.\n${'It helps with things. '.repeat(40)}`;
const plugin = (name) => ({ '.claude-plugin/plugin.json': JSON.stringify({ name, version: '1.0.0', license: 'MIT', description: 'A tool' }), 'README.md': README });
const write = (dir, files) => {
  for (const [p, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), text);
  }
};

async function setup() {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'cycle-'));
  boxes.push(box);
  const at = (...p) => path.join(box, ...p);
  const env = {
    PATH: process.env.PATH, HOME: box, GITHUB_ACTIONS: 'true', GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'market/place',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '2', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    GIT_CONFIG_KEY_0: `url.${at('github')}/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/',
    GIT_CONFIG_KEY_1: 'init.defaultBranch', GIT_CONFIG_VALUE_1: 'main',
  };
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=p', '-c', 'user.email=p@example.com', ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (dir, files, message = 'Change') => {
    write(dir, files);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', message);
    return git(dir, 'rev-parse', 'HEAD');
  };
  const ext = at('github/acme/tools.git');
  fs.mkdirSync(ext, { recursive: true });
  git(ext, 'init', '-q');
  const pin = commit(ext, Object.fromEntries(Object.entries(plugin('tool')).map(([p, t]) => [`plugin/${p}`, t])));

  const seed = at('seed');
  fs.mkdirSync(seed);
  git(seed, 'init', '-q');
  fs.cpSync(HERE, path.join(seed, 'scripts'), { recursive: true });
  const source = { source: 'git-subdir', url: 'https://github.com/acme/tools.git', path: 'plugin', ref: 'main', sha: pin };
  write(seed, {
    '.claude-plugin/marketplace.json': JSON.stringify({ name: 'm', plugins: [
      { name: 'here', version: '1.0.0', description: 'A tool', license: 'MIT', source: './plugins/here' },
      { name: 'tool', version: '1.0.0', description: 'A tool', license: 'MIT', source },
    ] }, null, 2) + '\n',
    ...Object.fromEntries(Object.entries(plugin('here')).map(([p, t]) => [`plugins/here/${p}`, t])),
  });
  for (const s of ['verify-plugins', 'generate-skills-index']) execFileSync(process.execPath, [path.join(seed, 'scripts', `${s}.mjs`)], { env, stdio: 'pipe' });
  commit(seed, {});
  git(box, 'clone', '-q', '--bare', seed, at('origin.git'));

  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    res.writeHead(204).end();
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  servers.push(server);
  env.GITHUB_API_URL = `http://127.0.0.1:${server.address().port}`;

  let n = 0;
  const clone = () => {
    const dir = at(`run${n++}`);
    git(box, 'clone', '-q', at('origin.git'), dir);
    return dir;
  };
  const start = (mode, dir = clone(), more = {}) =>
    new Promise((done) => execFile(process.execPath, [path.join(dir, 'scripts/commit-registry.mjs'), mode], { env: { ...env, ...more }, cwd: dir }, (e, out, err) => done({ code: e?.code ?? 0, log: out + err })));
  const main = (file) => git(at('origin.git'), 'show', `main:${file}`);
  return {
    at, ext, git, commit, clone, start, main, calls, pin,
    record: () => JSON.parse(main('.claude-plugin/verified.json')).plugins.tool,
    // What the badge is drawn from.
    badge: () => { const { status, commit } = JSON.parse(main('.claude-plugin/verified.json')).plugins.tool; return `${status} @${commit.slice(0, 7)}`; },
    merge: (head) => {
      const dir = clone();
      const file = path.join(dir, '.claude-plugin/marketplace.json');
      fs.writeFileSync(file, applyEdits(fs.readFileSync(file, 'utf8'), [{ name: 'tool', sha: head, path: 'plugin' }]));
      commit(dir, {}, 'Merge renewal');
      git(dir, 'push', '-q', 'origin', 'main');
    },
  };
}

test('outdated after a change, verified again after the merge', async () => {
  const r = await setup();
  assert.equal(r.badge(), `verified @${r.pin.slice(0, 7)}`);
  const head = r.commit(r.ext, { 'docs/a.md': 'x' });
  assert.equal((await r.start('drift')).code, 0);
  assert.equal(r.badge(), `stale @${r.pin.slice(0, 7)}`);
  r.merge(head);
  assert.equal((await r.start('sync')).code, 0);
  assert.equal(r.record().status, 'verified');
  assert.equal(r.badge(), `verified @${head.slice(0, 7)}`);
  const tip = r.git(r.at('origin.git'), 'rev-parse', 'main');
  await r.start('sync');
  await r.start('drift');
  assert.equal(r.git(r.at('origin.git'), 'rev-parse', 'main'), tip, 'nothing left to do');
});

test('two updates at the same time both land', async () => {
  const r = await setup();
  const head = r.commit(r.ext, { 'docs/a.md': 'x' });
  r.merge(head);
  // The first push to arrive is turned away, as if someone else had just pushed.
  const hook = r.at('origin.git/hooks/pre-receive');
  fs.writeFileSync(hook, `#!/bin/sh\nif [ ! -e "${r.at('raced')}" ]; then touch "${r.at('raced')}"; exit 1; fi\n`, { mode: 0o755 });
  const [a, b] = await Promise.all([r.start('sync'), r.start('drift')]);
  assert.deepEqual([a.code, b.code], [0, 0], a.log + b.log);
  assert.match(a.log + b.log, /starting again/);
  assert.equal(r.badge(), `verified @${head.slice(0, 7)}`);
});

test('a merge that was never registered is picked up by the daily run', async () => {
  const r = await setup();
  r.merge(r.commit(r.ext, { 'docs/a.md': 'x' }));
  assert.equal((await r.start('drift')).code, 0);
  assert.deepEqual(r.calls, ['POST /repos/market/place/actions/workflows/verify.yml/dispatches']);
});

test('a plugin whose repository is away keeps its record and holds up nobody', async () => {
  const r = await setup();
  fs.renameSync(r.ext, r.ext + '.away');
  const dir = r.clone();
  const p = 'plugins/here/.claude-plugin/plugin.json';
  const raise = (f) => fs.writeFileSync(path.join(dir, f), fs.readFileSync(path.join(dir, f), 'utf8').replace('1.0.0', '1.0.1'));
  raise(p);
  raise('.claude-plugin/marketplace.json');
  r.commit(dir, {});
  r.git(dir, 'push', '-q', 'origin', 'main');
  const run = await r.start('sync');
  assert.equal(run.code, 0, run.log);
  assert.equal(JSON.parse(r.main('.claude-plugin/verified.json')).plugins.here.version, '1.0.1');
  assert.equal(r.record().status, 'verified');
});

test('a new pin that cannot be fetched is not published', async () => {
  const r = await setup();
  r.merge('f'.repeat(40));
  assert.notEqual((await r.start('sync')).code, 0);
  assert.equal(r.record().commit, r.pin);
});

test('a repository that returns to the verified commit is verified again', async () => {
  const r = await setup();
  r.commit(r.ext, { 'docs/a.md': 'x' });
  await r.start('drift');
  assert.equal(r.record().status, 'stale');
  r.git(r.ext, 'reset', '-q', '--hard', r.pin);
  await r.start('drift');
  assert.equal(r.record().status, 'verified');
});

test('a renewal waiting for approval survives an outage of the repository', async () => {
  const r = await setup();
  r.commit(r.ext, { 'docs/a.md': 'x' });
  const dir = r.clone();
  const prepare = () => execFileSync(process.execPath, [path.join(dir, 'scripts/check-external-drift.mjs'), '--prepare', path.join(dir, 'out')], { env: { ...process.env, HOME: r.at('.'), GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${r.at('github')}/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/' }, encoding: 'utf8' });
  prepare();
  assert.ok(fs.existsSync(path.join(dir, 'out/acme__tools.json')));
  fs.rmSync(path.join(dir, 'out'), { recursive: true });
  fs.renameSync(r.ext, r.ext + '.away');
  prepare();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'out/pending.json'), 'utf8')), ['acme/tools']);
});

test('it refuses to run outside GitHub Actions', async () => {
  const r = await setup();
  assert.equal((await r.start('sync', r.clone(), { GITHUB_ACTIONS: '' })).code, 2);
});
