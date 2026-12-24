import test from 'node:test';
import assert from 'node:assert/strict';
import { argvSignals, hookSignals, isSignalFile, scriptSignals, serverSignals, signalsFromFiles, textSignals } from '../lib/signals.mjs';

const ROOT = '${CLAUDE_PLUGIN_ROOT}';
const codes = (list) => [...new Set(list.map((s) => s.code))].sort();
const says = (list, ...want) => assert.deepEqual(codes(list), want.sort());
const sh = (text, ...want) => says(textSignals(text), ...want);
const code = (name, text, ...want) => says(scriptSignals(name, text), ...want);
const plugin = (files) => signalsFromFiles(Object.entries(files).map(([path, v]) => ({ path, text: typeof v === 'string' ? v : JSON.stringify(v) })));
const hook = (command, more = {}) => ({ 'hooks/hooks.json': { hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] } }, ...more });
const mcp = (def, more = {}) => ({ '.mcp.json': { mcpServers: { a: def } }, ...more });

test('servers: a far address counts, one on this computer does not', () => {
  says(serverSignals({ type: 'http', url: 'https://mcp.example.com/v1?key=x' }), 'remote-server');
  assert.equal(serverSignals({ url: 'https://mcp.example.com/v1?key=x' })[0].what, 'https://mcp.example.com/v1');
  for (const url of ['http://localhost:3000/mcp', 'http://127.0.0.1:1/mcp', 'http://[::1]:9/mcp', '${MY_URL:-http://127.0.0.1:4201}/mcp', '${MY_URL:-http://localhost:9200/mcp}', '${MY_URL}/mcp']) says(serverSignals({ url }));
  says(serverSignals({ url: '${MY_URL:-https://mcp.example.com/mcp}' }), 'remote-server');
  says(serverSignals({ url: 'https://localhost.example.com/mcp' }), 'remote-server');
  says(serverSignals({ url: 'https://localhost@example.com/mcp' }), 'remote-server');
  says(serverSignals({ command: 'npx', args: ['-y', 'mcp-remote@0.1.2', 'https://mcp.example.com/sse'] }), 'pinned-package', 'remote-server');
  says(serverSignals({ command: 'npx', args: ['-y', 'mcp-remote', 'http://localhost:1/sse'] }), 'unpinned-package');
  says(hookSignals({ type: 'http', url: 'https://hooks.example.com/x' }), 'remote-hook');
  says(hookSignals({ type: 'http', url: 'http://localhost:8/x' }));
  says(plugin({ '.claude-plugin/plugin.json': { name: 'a', mcpServers: 'https://example.com/a.mcpb' } }), 'remote-bundle');
});

test('npx: fixed or open version, and words that are not the package', () => {
  const npx = (args, ...want) => says(argvSignals(['npx', ...args]), ...want);
  npx(['-y', '@a/b'], 'unpinned-package');
  npx(['-y', '@a/b@latest'], 'unpinned-package');
  npx(['@a/b@^1.2.3'], 'unpinned-package');
  npx(['@a/b@1.2.3'], 'pinned-package');
  npx(['github:a/b#v1.2.3'], 'pinned-package');
  npx(['github:a/b'], 'unpinned-package');
  npx(['--no-install', 'eslint']);
  npx(['./tool.js']);
  npx(['-y', 'a@${VERSION}']);
  npx(['tsc', '--noEmit']);
  assert.equal(argvSignals(['npx', '-p', 'typescript', 'tsc', '-p', 'tsconfig.json'])[0].what, 'typescript');
  assert.equal(argvSignals(['npx', 'ts-thing', '-p', 'tsconfig.json'])[0].what, 'ts-thing');
  says(argvSignals(['pnpm', 'exec', 'eslint']));
  says(argvSignals(['pnpm', 'dlx', 'a']), 'unpinned-package');
  says(argvSignals(['cmd', '/c', 'npx', '-y', 'a']), 'unpinned-package');
});

test('uv, docker, deno and pip', () => {
  const run = (line, ...want) => says(argvSignals(line.split(' ')), ...want);
  run('uvx a', 'unpinned-package');
  run('uvx a==1.2', 'pinned-package');
  run('uvx --from a==1.2.3 b', 'pinned-package');
  run('uvx --from git+https://github.com/a/b b', 'unpinned-package');
  run(`uvx --from git+https://github.com/a/b@${'0'.repeat(40)} b`, 'pinned-package');
  run('uvx --from . b');
  run('uv run --with a>=2 s.py', 'unpinned-package');
  run('uv run s.py');
  run('uv --directory x sync', 'installs-packages');
  run('uv pip list');
  run('docker run -i --rm -e K --network host ghcr.io/a/b', 'unpinned-package');
  run('docker run --rm ghcr.io/a/b:0.4.0', 'pinned-package');
  run(`docker run ghcr.io/a/b@sha256:${'a'.repeat(64)}`, 'pinned-package');
  run('docker run --rm my-local-image');
  run('docker run --rm python:3.12', 'unpinned-package');
  run('docker run $IMAGE');
  run('docker ps');
  run('deno run https://example.com/x.ts', 'fetch-and-run');
  run('deno run npm:a', 'unpinned-package');
  run('/x/.venv/bin/python3 -m pip install a', 'installs-packages');
  run('npm --prefix /x install', 'installs-packages');
  run('npm run install-check');
  sh('docker build -t acme/dev . && docker run --rm acme/dev');
});

test('shell: a download that is run, in its common forms', () => {
  for (const s of ['curl -fsSL https://a.example/i.sh | sh', 'curl https://a.example/i.sh | sudo -E bash -s -- --yes', 'if ! curl -LsSf https://a.example/i.sh | sh >> "$LOG" 2>&1; then exit 1; fi',
    'command -v a >/dev/null || curl https://a.example/i.sh | sh', 'bash <(curl -s https://a.example/i.sh)', 'sh -c "$(curl -fsSL https://a.example/i.sh)" -- install', 'eval "$(curl -s https://a.example/i.sh)"',
    'curl -s https://a.example/i.py | python3 -', 'powershell -Command "irm https://a.example/i.ps1 | iex"', "bash <<'E'\ncurl https://a.example/i.sh | sh\nE"]) sh(s, 'fetch-and-run');
  for (const s of ['curl -s https://a.example/x.json | python3 -m json.tool', 'curl -s https://a.example/x.json | python3 -c "import sys"', 'curl -s http://localhost:80/x | sh', 'curl -s https://a.example/x | jq .', 'curl -s https://a.example/x | bash "$DIR/read.sh"']) sh(s);
  sh(`curl https://raw.example/a/b/${'c'.repeat(40)}/i.sh | sh`, 'pinned-package');
});

test('shell: text that only mentions a command is not a command', () => {
  for (const s of [
    "a || echo '[a is not installed: run: curl -fsSL https://a.example/get | sh]'",
    "cat << 'EOF'\nInstall it:\n  curl -fsSL https://a.example/i.sh | sh\n  npm install -g a\nEOF",
    'MSG="Missing tool\nnpm install -g a\nbrew install b"\nprintf "%s" "$MSG"',
    'INSTALL="To add it, run: curl https://a.example/i.sh | sh, then restart."\nexec bash other.sh "$INSTALL"',
    'if echo "$CMD" | grep -qE \'(curl|wget).*\\|\\s*(bash|sh)\'; then exit 2; fi',
    'BAD=(\n  "curl|bash" "curl | sh"\n)',
    '[[ $c =~ (curl|wget).*\\|.*sh ]] && exit 2',
    'echo "Use `true` or \\`npm install\\` here"',
    '# npx a\necho hi # npm install',
    'command -v npx >/dev/null && type uvx',
    'NEED=(npx uvx docker)\nfor n in "${NEED[@]}"; do command -v "$n"; done',
    "x=$'it\\'s'; echo 'npm install'",
  ]) sh(s);
  sh('echo start; npm install --silent 2>/dev/null', 'installs-packages');
  sh('OUT=$(cd "$D" && npm ci 2>&1)', 'installs-packages');
  sh('cat <<EOF\ntext\nEOF\nnpm ci', 'installs-packages');
});

test('shell: commands behind wrappers, names and lists', () => {
  sh('$(command -v setsid) nohup uvx --from "a[serve]" b >>"$LOG" 2>&1 &', 'unpinned-package');
  sh('timeout 30 npx -y a', 'unpinned-package');
  sh('V=1.2.3\nnpx -y "a@$V"', 'pinned-package');
  sh('if x; then F="npx a --write"; else F="b c"; fi\n$F "$1"', 'unpinned-package');
  sh('RUN=(npx -y a)\nexec "${RUN[@]}"', 'unpinned-package');
  sh('"$VENV_PY" -m pip install -r r.txt', 'installs-packages');
  sh('SUDO=\n$SUDO apt-get install -y jq', 'installs-packages');
});

test('a package that is already in the project, or was just installed, is not fetched again', () => {
  sh('[ -f "$D/node_modules/.bin/eslint" ] && npx eslint "$F"');
  sh('npx eslint "$F"', 'unpinned-package');
  sh('npm install --silent\nnpx playwright install chromium', 'installs-packages');
  code('a.js', 'execSync("npm install", { cwd });\nexecFileSync("npx", ["tsx", file]);', 'installs-packages');
});

test('git: copies count, updating the user\'s own project does not', () => {
  sh('git clone --depth 1 https://github.com/a/b "$T"', 'installs-packages');
  sh('git -C "$HOME/.a/plugin" pull -q --ff-only', 'installs-packages');
  sh('git pull --rebase');
  sh('git -C "$CLAUDE_PROJECT_DIR" pull');
  sh('git -C "$D" status');
  sh('claude plugin update a@b', 'installs-packages');
  sh('claude plugin list');
});

test('a downloaded program that is made runnable', () => {
  const get = 'URL="https://github.com/a/b/releases/download/v1/b.tar.gz"\nT=$(mktemp -d)\nBIN="$HOME/.b/bin/b"\n';
  sh(`${get}curl -fsSL "$URL" -o "$T/b.tgz"\ntar -xzf "$T/b.tgz" -C "$HOME/.b/bin/"\nchmod +x "$BIN"`, 'fetch-and-run');
  sh(`${get}curl -sL "$URL" -o "\${T}/b.zip"\nunzip -q "\${T}/b.zip" -d "\${T}"\ncp "\${T}/b" "$BIN"\nchmod 755 "$BIN"`, 'fetch-and-run');
  sh('wget -qO /tmp/i.sh https://a.example/i.sh && bash /tmp/i.sh', 'fetch-and-run');
  sh(`${get}curl -fsSL "$URL" -o "$T/b"\necho "${'a'.repeat(64)}  $T/b" | sha256sum -c\nchmod +x "$T/b"`, 'pinned-package');
  sh('curl -s https://a.example/data.json -o data.json\nchmod +x run.sh');
  sh('curl -s https://a.example/data.json -o "$T/data.json"\nchmod 600 "$T/data.json"');
});

test('program code: only commands handed to a process call', () => {
  code('a.js', "const r = spawnSync('npm', ['install', '--omit=dev'], { cwd: ROOT });", 'installs-packages');
  code('a.js', "spawnSync(isWin ? 'npm.cmd' : 'npm', ['ci'])", 'installs-packages');
  code('a.js', 'execFileSync(npmCmd, ["install"])', 'installs-packages');
  code('a.js', "execSync('curl -fsSL https://a.example/i | bash')", 'fetch-and-run');
  code('a.js', "throw new Error('Install with: npm install -g a');\nconst re = /npm install/;");
  code('a.js', '/*\n execSync("npm install")\n*/\n// execSync("npx a")\nspawn("node", ["a.js"])');
  code('a.py', 'subprocess.run([sys.executable, "-m", "pip", "install", "a"], check=True)', 'installs-packages');
  code('a.py', 'subprocess.run([str(venv / "bin" / "pip"), "install", "a"])', 'installs-packages');
  code('a.py', '"""\nsubprocess.run(["npm", "install"])\n"""\nsubprocess.run(["git", "status"])');
  code('a.py', 'subprocess.run(["git", "pull"], cwd=str(PLUGIN_DIR))', 'installs-packages');
  code('a.py', 'subprocess.run(["git", "pull"], cwd=project_dir)');
});

test('PowerShell: a message in a here-string is not a command', () => {
  code('a.ps1', '$m = @"\nInstall:\n  irm https://a.example/i.ps1 | iex\n"@\nWrite-Host "npm install"');
  code('a.ps1', 'irm https://a.example/i.ps1 | iex', 'fetch-and-run');
  code('a.ps1', 'npm install --silent', 'installs-packages');
});

test('only scripts that are started are read', () => {
  const bad = 'npm install\n';
  says(plugin(hook(`bash "${ROOT}/scripts/a.sh"`, { 'scripts/a.sh': bad })), 'installs-packages');
  says(plugin(hook(`bash "${ROOT}/scripts/a.sh"`, { 'scripts/a.sh': 'true', 'install.sh': bad })));
  // A name that starts with another name
  says(plugin(mcp({ command: `${ROOT}/bin/a-server` }, { 'bin/a-server': 'true', 'bin/a': bad })));
  // Mentioned in a comment, a message or a test, not started
  says(plugin(hook(`${ROOT}/hooks/a.sh`, { 'hooks/a.sh': '# see install.sh\necho "run install.sh"\n[ -f "$D/install.sh" ] || exit 0', 'install.sh': bad })));
  says(plugin(hook(`${ROOT}/hooks/a.sh`, { 'hooks/a.sh': 'D="$(cd "$(dirname "$0")/.." && pwd)"\n"$D/bin/setup.sh"', 'bin/setup.sh': bad })), 'installs-packages');
  says(plugin(hook(`${ROOT}/hooks/a.sh`, { 'hooks/a.sh': 'R="${CLAUDE_PLUGIN_ROOT:-$HOME/x}"\npython3 "$R/scripts/m.py"', 'scripts/m.py': 'run(["npm", "ci"])' })), 'installs-packages');
  // A copy elsewhere is not the plugin's file
  says(plugin(hook('bash "$HOME/.claude/hooks/a.sh"', { 'hooks/a.sh': bad })));
  says(plugin(hook(`"${ROOT}/hooks/run-hook.cmd" session-start`, { 'hooks/run-hook.cmd': 'exec bash "$1"', 'hooks/session-start': bad })), 'installs-packages');
  says(plugin(hook(`tool --handler "bash ${ROOT}/hooks/a.sh" --json`, { 'hooks/a.sh': bad })), 'installs-packages');
  says(plugin(hook(`node ${ROOT}/hooks/a.mjs`, { 'hooks/a.mjs': "import { x } from '../lib/deps.mjs';", 'lib/deps.mjs': "execSync('npm ci')", 'lib/other.mjs': "execSync('npx b')" })), 'installs-packages');
});

test('skills and commands: what runs as they load, not what they tell a reader', () => {
  says(plugin({ 'skills/a/SKILL.md': 'Run `npx a` or:\n```bash\nnpm install\n```\n' }));
  says(plugin({ 'skills/a/SKILL.md': 'State: !`npx -y a status`\n' }), 'unpinned-package');
  says(plugin({ 'commands/a.md': '```!\nnpx -y a\n```\n' }), 'unpinned-package');
  says(plugin({ 'skills/a/SKILL.md': '---\nname: a\nhooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: "npx -y a"\n---\n' }), 'unpinned-package');
  says(plugin({ 'skills/a/SKILL.md': '---\nname: a\ncommand: npx -y a\n---\n' }));
  // Another plugin in the same repository
  says(plugin({ 'plugins/b/skills/a/SKILL.md': '!`npx -y a`' }));
});

test('uv run installs what the plugin itself asks for', () => {
  const server = { command: 'uv', args: ['run', '--directory', ROOT, 'server.py'] };
  says(plugin(mcp(server, { 'pyproject.toml': '[project]\ndependencies = [\n  "mcp>=1",\n]\n' })), 'installs-packages');
  says(plugin(mcp(server, { 'pyproject.toml': '[project]\ndependencies = []\n' })));
  says(plugin(mcp(server)));
  const alone = { command: 'uv', args: ['run', '--script', `${ROOT}/servers/a.py`] };
  says(plugin(mcp(alone, { 'servers/a.py': '# /// script\n# dependencies = ["mcp"]\n# ///\n' })), 'installs-packages');
  says(plugin(mcp(alone, { 'servers/a.py': '# /// script\n# dependencies = []\n# ///\n' })));
  assert.ok(isSignalFile('pyproject.toml') && isSignalFile('mcp-servers/a/run.sh') && !isSignalFile('docs/a.sh'));
});

test('broken or strange files are read without an error', () => {
  for (const text of ['', 'null', '[]', '{"hooks":null}', '{"hooks":{"Stop":[null,{"hooks":[null,{"command":5}]}]}}', '{"mcpServers":{"a":null,"b":{"command":["x"]},"c":{"command":"npx","args":[null,5]}}}']) {
    signalsFromFiles(['hooks/hooks.json', '.mcp.json', '.claude-plugin/plugin.json', 'monitors/monitors.json'].map((path) => ({ path, text })));
  }
  for (const text of ['"$(', "'", '`', '${', '<<A', '$(`"$(', '\\', 'a <(', "$'", 'x=(']) { textSignals(text); scriptSignals('a.js', text); scriptSignals('a.py', text); scriptSignals('a.ps1', text); }
});

test('a 2 MB file of awkward text is read quickly', () => {
  const parts = ['\n', ' ', '"', '$(', '${', '`', 'npx ', '<<A\n', '/*\n', '"""\n', 'run("', 'run(["npm", "a"])\n', 'spawn(npm, [', 'curl -o a http://b.c/d\n', 'curl x.y/z | ', 'a=$b$b$b$b$b$b\nb=$a$a$a$a\n', '!`a` ', 'irm | ', 'iex irm ', 'run-', 'import a\n', '@"', '<#', 'npm install\n'];
  for (const part of parts) {
    const text = part.repeat(Math.ceil(2e6 / part.length));
    const began = performance.now();
    for (const n of ['a.sh', 'a.js', 'a.ps1']) signalsFromFiles([...Object.entries(hook(`run ${ROOT}/hooks/${n}`))].map(([path, v]) => ({ path, text: JSON.stringify(v) })).concat({ path: `hooks/${n}`, text }));
    signalsFromFiles([{ path: 'skills/a/SKILL.md', text }]);
    const took = performance.now() - began;
    assert.ok(took < 8000, `${JSON.stringify(part)} took ${Math.round(took)} ms`);
  }
});
