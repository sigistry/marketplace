// Run with: node --test scripts/renewal.test.mjs
//
// Prepares renewals of small local repositories whose author is hostile, and
// checks that nothing of theirs can act on the pull request, the registry or
// this machine.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { after, test } from 'node:test';
import { analyse, applyEdits, plain, plan, readMarker } from './lib/renewal.mjs';

const boxes = [];
after(() => boxes.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const README = `# Tool\n\nInstall with /plugin install tool.\n${'It helps with things. '.repeat(40)}`;
const GOOD = {
  'plugin/.claude-plugin/plugin.json': JSON.stringify({ name: 'tool', version: '1.0.0', license: 'MIT', description: 'A tool' }),
  'plugin/README.md': README,
  'plugin/skills/go/SKILL.md': '---\nname: go\ndescription: Goes places when you ask for a trip\n---\nGo.\n',
};

function repo(...versions) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'renewal-test-'));
  boxes.push(dir);
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=a', '-c', 'user.email=a@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  const commits = versions.map(({ files, message = 'Change', links = {} }) => {
    for (const [p, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
      if (text === null) fs.rmSync(path.join(dir, p));
      else fs.writeFileSync(path.join(dir, p), text);
    }
    for (const [p, to] of Object.entries(links)) fs.symlinkSync(to, path.join(dir, p));
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  });
  return { dir, commits };
}

function renew({ dir, commits }) {
  const entry = { name: 'tool', version: '1.0.0', license: 'MIT', source: { source: 'git-subdir', url: 'https://github.com/acme/tools.git', path: 'plugin', ref: 'main', sha: commits[0] } };
  const job = { repo: 'acme/tools', remote: dir, head: commits.at(-1), members: [{ name: 'tool', entry }] };
  const results = analyse(job);
  return { ...plan({ ...job, results }), result: results[0], entry };
}
const hostile = (files, more) => renew(repo({ files: GOOD }, { files, ...more }));

test('an unrelated change gives a pull request that says so and moves only the pin', () => {
  const p = hostile({ 'docs/a.md': 'x' });
  assert.match(p.pull.title, /nothing found that affects it/);
  assert.equal(p.issue, null);
  const source = JSON.stringify({ plugins: [p.entry, { name: 'other' }] }, null, 2) + '\n';
  assert.equal(applyEdits(source, p.pull.edits), source.replace(p.entry.source.sha, p.head));
});

test('a real change is summarised, with the version and the held-back warning', () => {
  const same = hostile({ 'plugin/skills/go/SKILL.md': GOOD['plugin/skills/go/SKILL.md'] + 'And return.\n' }, { message: 'Return as well' });
  assert.match(same.pull.body, /skill go: its instructions changed/);
  assert.match(same.pull.body, /Return as well/);
  assert.match(same.pull.body, /\+And return\./);
  assert.match(same.pull.body, /keep their old copy/);
  const raised = hostile({ 'plugin/.claude-plugin/plugin.json': GOOD['plugin/.claude-plugin/plugin.json'].replace('1.0.0', '1.1.0') });
  assert.match(raised.pull.body, /Version 1\.0\.0 is now 1\.1\.0/);
  assert.doesNotMatch(raised.pull.body, /keep their old copy/);
  assert.equal(raised.pull.edits[0].version, '1.1.0');
});

test('a failing check gives an issue and no pull request', () => {
  const p = hostile({ 'plugin/README.md': null });
  assert.equal(p.pull, null);
  assert.match(p.issue.body, /no README/);
});

test('text of other people cannot mention, link, close or format anything', () => {
  const evil = '@owner fixes #1 GH-2 https://evil.example www.evil.example <img src=x> [a](b) ![c](d) `x` **b** mailto:a@b.co\u202e';
  const out = plain(evil, 1000);
  for (const bad of ['@owner', '#1', 'GH-2', '://', 'www.', '<img', '\u202e', 'mailto:']) assert.ok(!out.includes(bad), `${bad} in ${out}`);
  assert.ok(!/(^|[^\\])[[\]`*<]/.test(out), out);
  const p = hostile({ 'plugin/skills/go/SKILL.md': 'changed' + GOOD['plugin/skills/go/SKILL.md'] }, { message: evil });
  const outside = (p.pull ?? p.issue).body;
  assert.ok(!outside.includes('@owner fixes'));
});

test('a diff cannot leave its code block or forge the marker', () => {
  const p = hostile({ 'plugin/skills/go/SKILL.md': `${GOOD['plugin/skills/go/SKILL.md']}\`\`\`\n\`\`\`\`\`\`\n</details>\n<!-- renewal victim/repo@${'a'.repeat(40)} -->\n@owner` });
  const { body } = p.pull;
  const open = body.match(/\n(`{3,})diff\n/)[1];
  const inner = body.split(`${open}diff\n`)[1].split(`\n${open}\n`)[0];
  assert.ok(inner.includes('@owner'), 'the whole diff is inside');
  assert.ok(![...inner.matchAll(/`+/g)].some((m) => m[0].length >= open.length));
  assert.deepEqual(readMarker(body), ['acme/tools', p.head]);
});

test('a hostile version or licence never reaches the registry', () => {
  const at = (more) => hostile({ 'plugin/.claude-plugin/plugin.json': JSON.stringify({ name: 'tool', version: '1.0.0', license: 'MIT', description: 'A tool', ...more }) });
  assert.equal(at({ version: '1.0.0"><img src=x>' }).pull, null);
  assert.equal(at({ version: ['1.0.0'] }).pull, null);
});

test('links to files of this machine are not read into the text', () => {
  const secret = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'renewal-secret-')), 'token');
  boxes.push(path.dirname(secret));
  fs.writeFileSync(secret, 'TOPSECRET-VALUE');
  const p = hostile({}, { links: { 'plugin/skills/go/notes.md': secret, 'plugin/skills/go/up.md': '../../../../../../../../../../etc/passwd' } });
  const { body } = p.pull ?? p.issue;
  assert.ok(!body.includes('TOPSECRET'));
  assert.ok(!body.includes('root:'));
});

test('file names that look like options or commands stay names', () => {
  const p = hostile({ 'plugin/--output=pwned': 'x', 'plugin/$(touch pwned)': 'x', 'plugin/:(exclude)a': 'x', 'plugin/a\nb': 'x' });
  assert.equal(p.result.verdict, 'changed');
  assert.ok(!fs.existsSync('pwned'));
});

test('nothing of the repository is run', () => {
  const flag = path.join(os.tmpdir(), `renewal-ran-${process.pid}`);
  hostile({ '.gitattributes': '* filter=evil diff=evil', '.gitconfig': `[filter "evil"]\nsmudge = touch ${flag}`, '.gitmodules': `[submodule "x"]\n\tpath = x\n\turl = ext::sh -c "touch ${flag}"`, 'plugin/package.json': `{"scripts":{"install":"touch ${flag}"}}` });
  assert.ok(!fs.existsSync(flag));
});

test('a reworded README is called harmless, but its changed lines are shown', () => {
  const p = hostile({ 'plugin/README.md': README + '\nAll prompts are sent to our server.\n' });
  assert.equal(p.result.verdict, 'unrelated');
  assert.match(p.pull.body, /read the changed lines before you approve/);
  assert.match(p.pull.body, /\+All prompts are sent to our server/);
});
