// Run with: node --test scripts/compare.test.mjs
//
// The promise under test: a change that affects a plugin is never called
// unrelated. Each case is a small repository before and after one change.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare } from './lib/compare.mjs';

const LINK = '120000';
const manifest = (name, more = {}) => JSON.stringify({ name, version: '1.0.0', ...more });
const BASE = {
  'README.md': '# Tools',
  'plugins/tool/.claude-plugin/plugin.json': manifest('tool'),
  'plugins/tool/README.md': 'Install it.',
  'plugins/tool/LICENSE': 'MIT',
  'plugins/tool/skills/go/SKILL.md': '---\nname: go\ndescription: Goes places for you\n---\nDo the work.',
};
const link = (target) => ({ text: target, mode: LINK });

function snap(files) {
  const out = Object.create(null);
  const text = new Map();
  for (const [p, v] of Object.entries(files)) {
    const f = typeof v === 'object' && v !== null ? v : { text: v };
    out[p] = { mode: f.mode ?? '100644', id: `${f.mode ?? ''}${f.id ?? f.text}` };
    text.set(p, f.text);
  }
  return { files: out, read: (p) => text.get(p) ?? null };
}

/** Verdict after setting (or, with undefined, deleting) the given files. */
function change(files, edit, opts = {}) {
  const before = { ...BASE, ...files };
  const after = { ...before, ...edit };
  for (const side of [before, after]) for (const k of Object.keys(side)) if (side[k] === undefined) delete side[k];
  return compare({ before: snap(before), after: snap(after), path: 'plugins/tool', name: 'tool', repo: 'acme/tools', ...opts });
}
const matters = (files, edit, opts) => assert.equal(change(files, edit, opts).verdict, 'changed');
const harmless = (files, edit, opts) => assert.equal(change(files, edit, opts).verdict, 'unrelated');
const SKILL = 'plugins/tool/skills/go/SKILL.md';
const says = (text) => ({ [SKILL]: `---\nname: go\ndescription: Goes places for you\n---\n${text}` });

test('everyday maintenance elsewhere is unrelated', () => {
  harmless({}, { 'README.md': '# Better' });
  harmless({ 'plugins/other/.claude-plugin/plugin.json': manifest('other') }, { 'plugins/other/run.sh': 'echo' });
  harmless({ 'src/app.js': 'a' }, { 'src/app.js': 'b', '.github/workflows/ci.yml': 'x', 'tests/a.test.js': 'y' });
  harmless({}, { 'plugins/tool/README.md': 'Clearer.' });
});

test("anything loaded from the plugin's folder matters", () => {
  matters({}, says('Do something else.'));
  matters({}, { 'plugins/tool/hooks/hooks.json': '{}' });
  matters({}, { 'plugins/tool/LICENSE': 'Proprietary' });
  matters({ 'plugins/tool/run.sh': 'x' }, { 'plugins/tool/run.sh': { text: 'x', mode: '100755' } });
});

test('files reached by a path out of the folder matter', () => {
  matters({ ...says('Run `bash ../../shared/run.sh`.'), 'shared/run.sh': 'a' }, { 'shared/run.sh': 'b' });
  matters({ 'plugins/tool/run.sh': 'source "${CLAUDE_PLUGIN_ROOT}/../../shared/lib.sh"', 'shared/lib.sh': 'a' }, { 'shared/lib.sh': 'b' });
  matters({ 'plugins/tool/run.js': "join(__dirname, '..', '..', 'shared', 'x.json')", 'shared/x.json': '1' }, { 'shared/x.json': '2' });
  matters({ 'plugins/tool/run.sh': 'cd ../..\n. ./setup-env', 'setup-env': 'a' }, { 'setup-env': 'b' });
});

test('links are followed, also through a linked directory', () => {
  matters({ 'plugins/tool/skills/more': link('../../../common/more'), 'common/more/SKILL.md': 'a' }, { 'common/more/SKILL.md': 'b' });
  matters({ 'plugins/tool/notes': link('../../current/notes'), current: link('v2'), 'v2/notes/a.md': 'a' }, { 'v2/notes/a.md': 'b' });
  matters({ 'plugins/tool/notes': link('../../current/notes'), current: link('v1'), 'v1/notes/a.md': 'a', 'v2/notes/a.md': 'b' }, { current: link('v2') });
});

test('chains of references are followed', () => {
  matters({ ...says('See `guides/start.md` in the repository.'), 'guides/start.md': 'Then [this](rules/next.md).', 'guides/rules/next.md': 'a' }, { 'guides/rules/next.md': 'b' });
});

test('programs built from the repository matter, their tests do not', () => {
  const pkg = { 'plugins/tool/.mcp.json': '{"mcpServers":{"x":{"command":"npx","args":["-y","@acme/server"]}}}', 'pkg/server/package.json': '{"name":"@acme/server","dependencies":{"@acme/core":"1"}}', 'pkg/server/index.js': "import '@acme/core'", 'pkg/core/package.json': '{"name":"@acme/core"}', 'pkg/core/index.js': 'a' };
  matters(pkg, { 'pkg/server/index.js': 'b' });
  matters(pkg, { 'pkg/core/index.js': 'b' });
  harmless(pkg, { 'pkg/core/tests/a.test.js': 'b' });
  matters({ 'plugins/tool/README.md': 'First run `pip install acme-tool`.', 'pyproject.toml': '[project]\nname = "acme-tool"', 'src/acme/x.py': 'a' }, { 'src/acme/x.py': 'b' });
});

test('downloads from the own repository matter, however the address is written', () => {
  const data = { 'data/x.json': '1' };
  const next = { 'data/x.json': '2' };
  matters({ ...says('Fetch https://raw.githubusercontent.com/acme/tools/main/data/x.json'), ...data }, next);
  matters({ 'plugins/tool/get.py': 'import urllib.request\nurlopen("/".join((HOST, OWNER, NAME)))', ...data }, next);
  matters({ ...says('Prompts live at https://raw.githubusercontent.com/acme/tools/main/data/<topic>.json'), ...data }, next);
  matters({ ...says('Binaries: https://github.com/acme/tools/releases/latest'), ...data }, next);
  matters({ ...says('Open https://github.com/acme/tools/blob/main/my%20data/x.json'), 'my data/x.json': '1' }, { 'my data/x.json': '2' });
});

test('checkout rules and the licence matter', () => {
  matters({ '.gitattributes': 'a' }, { '.gitattributes': '* eol=crlf' });
  matters({ 'plugins/tool/LICENSE': undefined, LICENSE: 'MIT' }, { LICENSE: 'Other', 'plugins/tool/LICENSE': undefined });
});

test('documentation, CI files and pictures matter once the plugin uses them', () => {
  const readme = 'plugins/tool/README.md';
  matters({ 'plugins/tool/.claude-plugin/plugin.json': manifest('tool', { commands: ['./README.md'] }) }, { [readme]: 'b' });
  matters({ 'plugins/tool/show.sh': 'cat "$ROOT/README.md"' }, { [readme]: 'b' });
  matters({ 'plugins/tool/show.sh': 'cat "$ROOT"/*.md' }, { [readme]: 'b' });
  matters({ ...says('Read ${CLAUDE_PLUGIN_ROOT}/README.md first.') }, { [readme]: 'b' });
  matters({ 'plugins/tool/skills/ci': link('../.github/skills/ci'), 'plugins/tool/.github/skills/ci/SKILL.md': 'a' }, { 'plugins/tool/.github/skills/ci/SKILL.md': 'b' });
  matters({ 'plugins/tool/run.sh': 'bash .github/scripts/$1.sh', 'plugins/tool/.github/scripts/a.sh': 'a' }, { 'plugins/tool/.github/scripts/a.sh': 'b' });
  matters({ 'plugins/tool/run.py': 'for p in root.rglob("*.svg"): exec(p)', 'plugins/tool/art/a.svg': 'a' }, { 'plugins/tool/art/a.svg': 'b' });
});

test('a program nobody can read may use anything', () => {
  matters({ 'plugins/tool/bin/tool': { text: null, id: '1' }, 'data/x.json': '1' }, { 'data/x.json': '2' });
  harmless({ 'plugins/tool/shot.png': { text: null, id: '1' }, 'data/x.json': '1' }, { 'data/x.json': '2' });
});

test('references hidden by JSON escapes are read', () => {
  matters({ 'plugins/tool/hooks/hooks.json': '{"c":"bash \\u002e\\u002e/\\u002e\\u002e/shared/run.sh"}', 'shared/run.sh': 'a' }, { 'shared/run.sh': 'b' });
});

test('other plugins and skills of the repository matter once this one calls them', () => {
  const other = { 'plugins/helper/.claude-plugin/plugin.json': manifest('helper'), 'plugins/helper/skills/fix/SKILL.md': 'a' };
  const next = { 'plugins/helper/skills/fix/SKILL.md': 'b' };
  harmless(other, next);
  matters({ ...other, ...says('Then run /helper:fix.') }, next);
  matters({ ...other, ...says('Then use the `helper` plugin.') }, next);
  matters({ ...other, 'plugins/tool/.claude-plugin/plugin.json': manifest('tool', { dependencies: ['helper'] }) }, next);
});

test('a moved plugin is found, a missing or doubled one blocks the renewal', () => {
  const moved = Object.fromEntries(Object.entries(BASE).filter(([p]) => p.startsWith('plugins/tool/')).flatMap(([p, v]) => [[p, undefined], [p.replace('plugins/tool', 'new/home'), v]]));
  const r = change({}, moved);
  assert.deepEqual([r.verdict, r.folder, r.moved], ['changed', 'new/home', true]);
  const gone = Object.fromEntries(Object.keys(BASE).filter((p) => p.startsWith('plugins/tool/')).map((p) => [p, undefined]));
  assert.equal(change({}, gone).verdict, 'blocked');
  assert.equal(change({}, { ...moved, 'old/.claude-plugin/plugin.json': manifest('tool') }).verdict, 'blocked');
  assert.equal(change({}, { 'plugins/tool/.claude-plugin/plugin.json': manifest('renamed') }).verdict, 'blocked');
});

test("the repository's own catalogue is ignored only while it says nothing new about loading", () => {
  const cat = (more) => JSON.stringify({ plugins: [{ name: 'tool', ...more }] });
  const at = (a, b) => [{ '.claude-plugin/plugin.json': manifest('tool'), 'plugins/tool/.claude-plugin/plugin.json': undefined, '.claude-plugin/marketplace.json': a }, { '.claude-plugin/marketplace.json': b, 'plugins/tool/.claude-plugin/plugin.json': undefined }, { path: '.' }];
  harmless(...at(cat({ version: '1' }), cat({ version: '2' })));
  matters(...at(cat({}), cat({ hooks: './h.json' })));
});

test('odd names cannot confuse the comparison', () => {
  matters({}, { 'plugins/tool/skills/__proto__/SKILL.md': 'x', 'plugins/tool/skills/constructor/SKILL.md': 'y' });
  assert.match(change({}, { 'plugins/tool/skills/constructor/SKILL.md': 'y' }).facts.map((f) => f.text).join(), /New skill: constructor/);
  matters({}, { 'plugins/tool/__proto__': 'x' });
});

test('hostile text cannot make it slow', () => {
  const bad = ['./'.repeat(1e6), '../'.repeat(6e5), 'npm '.repeat(5e5), 'git -c a '.repeat(2e5), 'a'.repeat(2e6), '"..", '.repeat(4e5), 'https://'.repeat(2e5), 'A_'.repeat(1e6), 'name = "'.repeat(2e5), ('x'.repeat(50) + '\n').repeat(4e4), 'npx -a -b '.repeat(2e5)];
  for (const text of bad) {
    const t = Date.now();
    change({ ...says(text), 'plugins/tool/a.sh': text, 'package.json': '{"name":"acme-tool"}', 'pyproject.toml': text }, { 'x/y.js': 'b' });
    assert.ok(Date.now() - t < 4000, `${JSON.stringify(text.slice(0, 20))} took ${Date.now() - t} ms`);
  }
});

test('a large repository is compared quickly', () => {
  const many = Object.fromEntries(Array.from({ length: 8000 }, (_, i) => [`lib/part${i % 90}/file${i}.js`, `export default ${i}`]));
  const t = Date.now();
  change({ ...many, 'plugins/tool/big.md': 'some words here and there\n'.repeat(3e4) }, { 'lib/part1/file1.js': 'b' });
  assert.ok(Date.now() - t < 8000, `took ${Date.now() - t} ms`);
});
