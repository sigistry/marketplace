// Run with: node --test scripts/check-version-bumps.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CannotCheck, checkVersionBumps, compareVersions, nextVersion } from './check-version-bumps.mjs';

const SCRIPT = fileURLToPath(new URL('./check-version-bumps.mjs', import.meta.url));
const boxes = [];
after(() => boxes.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

/** A throwaway marketplace with one hosted plugin, "demo" 1.0.0, already committed. */
function market() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'version-gate-')));
  boxes.push(root);
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const entries = new Map();
  const list = () => write('.claude-plugin/marketplace.json', JSON.stringify({ name: 'm', plugins: [...entries.values()] }));
  const m = {
    root,
    git,
    write,
    remove: (name) => (entries.delete(name), list(), fs.rmSync(path.join(root, 'plugins', name), { recursive: true })),
    version(name, inPlugin, inEntry = inPlugin) {
      write(`plugins/${name}/.claude-plugin/plugin.json`, JSON.stringify({ name, version: inPlugin }));
      entries.set(name, { name, version: inEntry, source: `./plugins/${name}` });
      list();
    },
    commit: () => (git('add', '-A'), git('commit', '-q', '--allow-empty', '-m', 'x'), git('rev-parse', 'HEAD')),
    check: (base = 'HEAD', head = null) => checkVersionBumps({ root, base, head }).problems,
    rules: (base, head) => m.check(base, head).map((p) => p.rule),
    cli: (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: root, encoding: 'utf8' }),
  };
  git('init', '-q', '-b', 'main');
  m.version('demo', '1.0.0');
  write('plugins/demo/README.md', 'read me');
  write('plugins/demo/commands/go.md', 'go');
  write('plugins/demo/scripts/run.sh', 'run');
  m.commit();
  return m;
}

test('nothing changed passes', () => assert.deepEqual(market().rules(), []));

test('changed, added, deleted and executable files all need a new version', () => {
  const edits = {
    'commands/go.md': (m) => m.write('plugins/demo/commands/go.md', 'gone'),
    'commands/new.md': (m) => m.write('plugins/demo/commands/new.md', 'new'),
    'scripts/run.sh': (m) => fs.rmSync(path.join(m.root, 'plugins/demo/scripts/run.sh')),
    'commands/README.md': (m) => m.write('plugins/demo/commands/README.md', 'a README that is not the root one'),
    'a file, with\ttab.md': (m) => m.write('plugins/demo/a file, with\ttab.md', 'x'),
  };
  if (process.platform !== 'win32') {
    edits['commands/go.md '] = (m) => fs.chmodSync(path.join(m.root, 'plugins/demo/commands/go.md'), 0o755);
  }
  for (const [file, edit] of Object.entries(edits)) {
    const m = market();
    edit(m);
    const [found, ...rest] = m.check();
    assert.equal(rest.length, 0);
    assert.equal(found.rule, 'unraised', file);
    assert.deepEqual(found.changed_files, [file.trim()]);
    const base = m.git('rev-parse', 'HEAD');
    assert.deepEqual(m.rules(base, m.commit()), ['unraised'], `${file}, committed`);
    m.version('demo', '1.0.1');
    assert.deepEqual(m.rules(base), [], `${file}, raised`);
  }
});

test('a change to the root README.md alone passes', () => {
  const m = market();
  m.write('plugins/demo/README.md', 'better');
  assert.deepEqual(m.rules(), []);
});

test('the message names the plugin, at most five files, the version and the fix', () => {
  const m = market();
  for (let i = 1; i <= 7; i++) m.write(`plugins/demo/f${i}.md`, 'x');
  const [{ message }] = m.check();
  assert.match(message, /^demo: files changed but the version is still 1\.0\.0/);
  assert.match(message, /Changed: f1\.md, f2\.md, f3\.md, f4\.md, f5\.md and 2 more/);
  assert.match(message, /set "version" to "1\.0\.1" in plugins\/demo\/\.claude-plugin\/plugin\.json and in the "demo" entry/);
});

test('a file name cannot forge lines in the CI log', { skip: process.platform === 'win32' }, () => {
  const m = market();
  m.write('plugins/demo/x\n::error::forged', 'x');
  m.commit();
  const base = m.git('rev-parse', 'HEAD~1');
  assert.doesNotMatch(m.check(base, 'HEAD')[0].message, /\n::error/);
});

test('raising only marketplace.json is not enough', () => {
  const m = market();
  m.write('plugins/demo/commands/go.md', 'v2');
  m.version('demo', '1.0.0', '1.0.1');
  assert.deepEqual(m.rules(), ['unraised', 'mismatch']);
});

test('raising only plugin.json is reported as a mismatch', () => {
  const m = market();
  m.version('demo', '1.0.1', '1.0.0');
  const [found, ...rest] = m.check();
  assert.equal(rest.length, 0);
  assert.equal(found.rule, 'mismatch');
  assert.match(found.message, /set "version" to "1\.0\.1"/);
});

test('a missing or malformed version is reported', () => {
  for (const version of [undefined, 'v2', '1.0', '']) {
    const m = market();
    m.version('demo', version);
    assert.deepEqual(m.rules(), ['invalid'], String(version));
  }
});

test('the version cannot go down', () => {
  const m = market();
  m.version('demo', '0.9.0');
  assert.deepEqual(m.rules(), ['lowered']);
  m.version('demo', '1.0.0-rc.1');
  assert.deepEqual(m.rules(), ['lowered']);
});

test('a version from the past cannot come back with other files', () => {
  const m = market();
  m.version('demo', '2.0.0');
  m.write('plugins/demo/commands/go.md', 'v2');
  m.commit();
  m.version('demo', '1.0.0');
  m.commit();
  m.version('demo', '2.0.0');
  assert.deepEqual(m.rules(), [], 'the very same files under 2.0.0 are fine');
  m.write('plugins/demo/commands/go.md', 'something else');
  const [found] = m.check();
  assert.equal(found.rule, 'reused');
  assert.match(found.message, /set "version" to "2\.0\.1"/);
});

test('+sigistry.<n> counts as a new version and leaves the next upstream one free', () => {
  const m = market();
  const step = (version, text) => {
    m.version('demo', version);
    m.write('plugins/demo/commands/go.md', text);
    const rules = m.rules();
    m.commit();
    return rules;
  };
  assert.deepEqual(step('1.0.0+sigistry.1', 'a'), []);
  assert.deepEqual(step('1.0.0+sigistry.2', 'b'), []);
  assert.deepEqual(step('1.0.1', 'c'), []);
  assert.deepEqual(step('1.0.1+other', 'd'), ['unraised'], 'other build metadata has no order');
  assert.deepEqual(step('1.0.1+sigistry.1', 'e'), []);
  assert.deepEqual(step('1.0.1', 'f'), ['lowered']);
});

test('new and removed plugins pass, but a new one still needs matching versions', () => {
  const m = market();
  m.version('fresh', '1.0.0');
  assert.deepEqual(m.rules(), []);
  m.version('fresh', '1.0.0', '2.0.0');
  assert.deepEqual(m.rules(), ['mismatch']);
  m.remove('fresh');
  m.remove('demo');
  assert.deepEqual(m.rules(), []);
});

test('a plugin moved to another folder is still the same plugin', () => {
  const m = market();
  m.git('mv', 'plugins/demo', 'plugins/moved');
  const move = () => {
    const file = path.join(m.root, '.claude-plugin/marketplace.json');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('./plugins/demo', './plugins/moved'));
  };
  move();
  assert.deepEqual(m.rules(), []);
  m.write('plugins/moved/commands/go.md', 'v2');
  assert.deepEqual(m.rules(), ['unraised']);
});

test('externally hosted plugins and ignored files are left alone', () => {
  const m = market();
  m.write('.gitignore', '*.log\n');
  m.write('plugins/demo/debug.log', 'x');
  const file = path.join(m.root, '.claude-plugin/marketplace.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  manifest.plugins.push({ name: 'elsewhere', version: 'x', source: { source: 'url', url: 'https://example.test/a.git' } });
  fs.writeFileSync(file, JSON.stringify(manifest));
  assert.deepEqual(m.rules(), []);
});

test('versions are ordered as semantic versioning says', () => {
  const ordered = ['0.9.9', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.0+sigistry.1', '1.0.0+sigistry.10', '1.0.1', '1.10.0', '10.0.0'];
  ordered.forEach((a, i) => ordered.forEach((b, j) => assert.equal(compareVersions(a, b), Math.sign(i - j), `${a} and ${b}`)));
  assert.equal(compareVersions('1.0', '1.0.0'), null);
  assert.equal(nextVersion('1.0.0', new Set(['1.0.1', '1.0.2'])), '1.0.3');
  assert.equal(nextVersion('1.0.0-rc.1'), '1.0.0');
  assert.equal(nextVersion('0.8.3+sigistry.1'), '0.8.3+sigistry.2');
});

test('command line: 0 when fine, 1 when a plugin needs a change', () => {
  const m = market();
  assert.equal(m.cli('--base', 'HEAD').status, 0);
  m.write('plugins/demo/commands/go.md', 'v2');
  const bad = m.cli('--base', 'HEAD', '--json');
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).problems[0].rule, 'unraised');
});

test('command line: a base that cannot be used is an error, never a pass', () => {
  const m = market();
  for (const args of [[], ['--base'], ['--base', ''], ['--base', '0'.repeat(40)], ['--base', 'f'.repeat(40)], ['--base', 'no-such-branch'], ['--base', '--all'], ['--base', 'HEAD', '--head', ''], ['--bse', 'HEAD']]) {
    const run = m.cli(...args);
    assert.equal(run.status, 2, JSON.stringify(args));
    assert.match(run.stderr, /could not run/);
  }
  assert.match(m.cli('--base', '0'.repeat(40)).stderr, /all zeros/);
  assert.throws(() => m.check('0'.repeat(40)), CannotCheck);
});

test('command line: unrelated history and a broken manifest are errors too', () => {
  const m = market();
  m.git('checkout', '-q', '--orphan', 'other');
  m.write('notes.txt', 'x');
  m.commit();
  assert.equal(m.cli('--base', 'main').status, 2);
  m.write('.claude-plugin/marketplace.json', '{');
  assert.equal(m.cli('--base', 'HEAD').status, 2);
});

test('command line: a shallow clone is an error, because old versions cannot be looked up', () => {
  const m = market();
  m.commit();
  const clone = path.join(m.root, 'clone');
  m.git('clone', '-q', '--depth', '1', `file://${m.root}`, clone);
  const run = spawnSync(process.execPath, [SCRIPT, '--base', 'HEAD'], { cwd: clone, encoding: 'utf8' });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /fetch-depth: 0/);
});

test('command line: work merged to the base branch meanwhile does not count', () => {
  const m = market();
  m.git('checkout', '-q', '-b', 'feature');
  m.write('notes.txt', 'x');
  m.commit();
  m.git('checkout', '-q', 'main');
  m.version('demo', '1.1.0');
  m.write('plugins/demo/commands/go.md', 'v1.1');
  m.commit();
  assert.equal(m.cli('--base', 'main', '--head', 'feature').status, 0);
});
