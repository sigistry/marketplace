/*
 * Finds what will fetch code later: things that start by themselves (hooks, MCP
 * and language servers, monitors, commands a skill runs as it loads) and that
 * bring in code no file on disk shows.
 *
 * Reads text only. Nothing is run and nothing is looked up.
 */
export const SIGNALS = {
  'remote-server': { change: true, text: 'uses a remote server: it can change without any file here changing' },
  'remote-hook': { change: true, text: 'a hook calls a web address, and its answer can change' },
  'remote-bundle': { change: true, text: 'loads a server bundle from a web address' },
  'fetch-and-run': { change: true, text: 'downloads a program or script and runs it' },
  'unpinned-package': { change: true, text: 'runs a package with no fixed version: the next start can run different code' },
  'pinned-package': { change: false, text: 'downloads a package at a fixed version when it starts' },
  'installs-packages': { change: true, text: 'installs packages or copies a repository when it runs' },
};

const json = (t) => { try { return JSON.parse(String(t).replace(/^\uFEFF/, '')); } catch { return null; } };
const SCRIPT = /\.(sh|bash|zsh|mjs|cjs|js|ts|mts|py|rb|ps1|cmd|bat)$/i;
const CODE = /\.(mjs|cjs|js|ts|mts|py|rb)$/i;

/** Files worth reading for signals, given a path inside a plugin. */
export function isSignalFile(p) {
  return /^(\.claude-plugin\/plugin\.json|\.mcp\.json|\.lsp\.json|monitors\/monitors\.json)$/.test(p)
    || /(^|\/)hooks?\/[^/]+\.json$/.test(p) || /^[^/]+\.(mcp|hooks?)\.json$/.test(p)
    || (/^(hooks?|scripts?|bin|servers?|mcp|mcp[-_]servers?|src|lib|commands|skills)\//.test(p) && p.split('/').length <= 4 && SCRIPT.test(p))
    || /^[^/]+\.(sh|mjs|cjs|js|py)$/.test(p)
    || /^commands\/.*\.md$|(^|\/)SKILL\.md$/.test(p) || (/^(hooks|bin|scripts)\/[^/.]+$/.test(p))
    || /^([\w.-]+\/){0,2}pyproject\.toml$/.test(p);
}

/** Fill in ${NAME:-value} with its value, as a shell or Claude does when NAME is not set. */
const defaults = (s) => String(s).slice(0, 100000).replace(/\$\{\w+:?-([^{}]*)\}/g, '$1');

function isLocal(u) {
  const host = String(u).match(/^\w+:\/\/(?:[^/?#@]*@)?(\[[^\]]*\]|[^/:?#]*)/)?.[1].toLowerCase() ?? '';
  return /^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\]|host\.docker\.internal)$/.test(host);
}
const isFar = (u) => /^(https?|wss?):\/\/[^/$]/i.test(u) && !isLocal(u);
const clip = (s, n = 160) => s.split('?')[0].slice(0, n);

const EXACT = /^v?\d+\.\d+\.\d+([-+.][\w.-]+)?$/;
const PY_EXACT = /^\d+(\.\d+)*((a|b|rc|\.?post|\.?dev)\d+)*(\+[\w.]+)?$/;

function packagePinned(tool, name) {
  if (/^(git\+|https?:|github:|gitlab:|gh:)/.test(name)) {
    const ref = name.match(/[#@]([^#@/:]+)(?:#.*)?$/)?.[1].replace(/^semver:/, '');
    return !!ref && (/^[0-9a-f]{40}$/.test(ref) || EXACT.test(ref));
  }
  if (tool === 'py') { const m = name.match(/^[\w.-]+(?:\[[^\]]*\])?(?:===?|@)([^,;]+)$/); return !!m && PY_EXACT.test(m[1].trim()); }
  const at = name.lastIndexOf('@');
  return at > 0 && EXACT.test(name.slice(at + 1));
}

/** A package name, or nothing when it is a local path or a value this text does not show. */
function onePackage(tool, raw) {
  const name = defaults(raw ?? '');
  if (/[$%{}\s]/.test(name)) return [];
  const ok = /^(git\+(https?|ssh)|https?|github|gitlab|gh):/.test(name) || (tool === 'py' ? /^[A-Za-z0-9][\w.-]*(\[[\w,.-]*\])?([=<>!~@].*)?$/ : /^(@[\w.-]+\/)?[A-Za-z0-9][\w.-]*(@.+)?$|^[\w-]+\/[\w.-]+(#.+)?$/).test(name);
  if (!ok || (/^https?:/.test(name) && isLocal(name))) return [];
  if (tool === 'py' ? /\.(whl|py|tar\.gz)$/.test(name) && !/^https?:/.test(name) : /\.(js|mjs|cjs|ts|tgz)$/.test(name) && !/^https?:/.test(name)) return [];
  return [{ code: packagePinned(tool, name) ? 'pinned-package' : 'unpinned-package', what: name.slice(0, 160) }];
}

const WRAPPERS = /^(sudo|doas|exec|command|builtin|nohup|time|env|nice|setsid|stdbuf|timeout|gtimeout|xargs|then|do|else|elif|if|while|until|!|\{|\(|cross-env|&)$/;
const WRAPPER_VALUE = /^(-u|-n|-I|-P|-L|-k|-s|-C|--unset|--signal|--user)$/;

/** Drop what stands before the program itself: assignments, sudo, timeout 30, then ... */
function program(argv) {
  let i = 0;
  while (i < argv.length) {
    const w = argv[i];
    if (w === '') { i++; continue; } // an empty $SUDO
    // $SUDO npm install, or $(command -v setsid) uvx x
    if (/^\$(\(\)|\w+|\{\w+(:[-+][^}]*)?\})$/.test(w) && /^[\w./-]*[a-z]$/.test(argv[i + 1] ?? '') && KNOWN.test(nameOf(argv[i + 1]))) { i++; continue; }
    if (/^[A-Za-z_]\w*\+?=/.test(w)) { i++; continue; }
    if (!WRAPPERS.test(w)) break;
    i++;
    if (w === 'command' && /^-[vV]/.test(argv[i] ?? '')) return [];
    if (/^(sudo|doas|env|nice|stdbuf|timeout|gtimeout|xargs)$/.test(w)) {
      while (i < argv.length && /^-/.test(argv[i])) i += WRAPPER_VALUE.test(argv[i]) ? 2 : 1;
      if (/timeout/.test(w)) i++;
    }
  }
  return argv.slice(i).map((w) => (w.length > 3000 && !/\s/.test(w) ? w.slice(0, 3000) : w));
}
const KNOWN = /^(npm|npx|pnpm|yarn|bun|bunx|uv|uvx|pipx|pip3?|docker|podman|git|curl|wget|brew|apt|apt-get|dnf|yum|apk|cargo|go|nohup|env|timeout)$/;
const nameOf = (w) => String(w ?? '').replace(/\\/g, '/').split('/').pop().replace(/\.(cmd|exe|ps1)$/i, '').toLowerCase();

/** Options that take a value, so that the value is not read as the command. */
const VALUE = {
  npm: /^(--prefix|-C|--registry|-w|--workspace|--cache|--loglevel|--userconfig)$/, pnpm: /^(--dir|-C|--filter|-F|--registry)$/, yarn: /^(--cwd|--registry)$/, bun: /^(--cwd|--filter|--registry)$/,
  npx: /^(-p|--package|-c|--call|--registry|--prefix|--cache|-w|--workspace|--userconfig)$/,
  uvx: /^(--from|--with|--with-editable|--with-requirements|--python|-p|--index|--index-url|-i|--default-index|--extra-index-url|--refresh-package|--directory|--project|--env-file|--cache-dir|--find-links|-f|--constraints|-c|--spec)$/,
  uv: /^(--directory|--project|--python|-p|--with|--with-editable|--with-requirements|--from|--extra|--group|--env-file|--index|--index-url|--default-index|--cache-dir|--config-file|--color|--package)$/,
  git: /^(-C|-c|--git-dir|--work-tree|--namespace)$/,
};
VALUE.pnpx = VALUE.bunx = VALUE.npx;
VALUE.pipx = VALUE.uvx;

/** Positions of the words that are not options or their values. */
function plain(tool, rest) {
  const out = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--') { if (i + 1 < rest.length) out.push(i + 1); break; }
    if (rest[i].startsWith('-')) { if (VALUE[tool]?.test(rest[i])) i++; continue; }
    out.push(i);
    if (out.length === 3) break;
  }
  return out;
}

const DOCKER_VALUE = /^(-[evplhuwm]|--(env|volume|publish|name|network|net|network-alias|workdir|user|mount|entrypoint|env-file|label|label-file|platform|add-host|memory|memory-swap|cpus|cpu-shares|cpuset-cpus|pull|restart|hostname|cap-add|cap-drop|security-opt|tmpfs|gpus|dns|volumes-from|pids-limit|ulimit|device|shm-size|stop-timeout|stop-signal|log-driver|log-opt|group-add|cidfile|ipc|pid|userns|uts|link|expose|annotation|runtime|sysctl|health-cmd|health-interval|health-retries|health-timeout|ip|cgroupns|isolation))$/;
/** Images on Docker Hub that have no owner in their name. Any other bare name may have been built on this computer. */
const HUB = /^(alpine|ubuntu|debian|fedora|busybox|bash|node|python|ruby|golang|rust|php|perl|openjdk|eclipse-temurin|gradle|maven|postgres|mysql|mariadb|mongo|redis|neo4j|elasticsearch|memcached|rabbitmq|nginx|httpd|traefik|caddy|docker)$/;

function image(raw) {
  const name = defaults(raw);
  if (!/^[\w.-]+(:\d+)?(\/[\w.-]+)*(:[\w.-]+)?(@sha256:[0-9a-f]{64})?$/.test(name) || /^(localhost|127\.0\.0\.1)[:/]/.test(name)) return [];
  if (!name.includes('/') && !HUB.test(name.split(/[:@]/)[0])) return [];
  const tag = name.split('/').pop().split('@')[0].split(':')[1];
  return [{ code: name.includes('@sha256:') || EXACT.test(tag ?? '') ? 'pinned-package' : 'unpinned-package', what: name.slice(0, 200) }];
}

const INSTALLS = {
  npm: /^(install|i|ci|add|update|clean-install)$/, pnpm: /^(install|i|add|update|up)$/, yarn: /^(install|add)$/, bun: /^(install|i|add|update)$/,
  pip: /^install$/, pip3: /^install$/, pipx: /^(install|upgrade)$/, uv: /^(sync|add)$/, poetry: /^(install|add)$/, git: /^clone$/, conda: /^install$/, mamba: /^install$/,
  go: /^(install|get)$/, cargo: /^(install|binstall)$/, gem: /^install$/, brew: /^(install|upgrade)$/, apt: /^install$/, 'apt-get': /^install$/, dnf: /^install$/, yum: /^install$/, apk: /^add$/, bundle: /^install$/, composer: /^(install|require)$/,
  winget: /^install$/, choco: /^install$/, scoop: /^install$/,
};
const PROJECT = /PROJECT|\bPWD\b|\bCWD\b|getcwd|process\.cwd|^\.$/i;

/** One program with its arguments. Returns [{ code, what }]. */
export function argvSignals(argv, ctx = {}) {
  const a = program(argv.map(String));
  if (!a.length) return [];
  // "$PYTHON" -m pip install, "$NPM" ci
  const cmd = /^\$\{?[A-Z_]*(PYTHON|PY|NPM|NPX|PIP|UV|UVX|BUN)3?(_BIN|_CMD|_PATH)?\}?$/i.test(a[0]) ? /(PYTHON|PY|NPM|NPX|PIP|UVX|UV|BUN)3?(_BIN|_CMD|_PATH)?\}?$/i.exec(a[0])[1].toLowerCase() : nameOf(a[0]);
  const rest = a.slice(1);
  if (/^(--help|--version)$/.test(rest[0] ?? '')) return [];
  if (cmd === 'cmd' || cmd === 'powershell' || cmd === 'pwsh') {
    const i = rest.findIndex((w) => /^(\/c|\/k|-c|-command)$/i.test(w));
    if (i < 0) return [];
    if (cmd !== 'cmd') return windowsSignals(rest.slice(i + 1).join(' '));
    return rest.length === i + 2 ? windowsSignals(rest[i + 1]) : argvSignals(rest.slice(i + 1), ctx);
  }
  if (/^(ba|z|da|k)?sh$/.test(cmd) || cmd === 'eval') {
    const i = cmd === 'eval' ? -1 : rest.findIndex((w) => /^-\w*c$/.test(w));
    return i < 0 && cmd !== 'eval' ? [] : textSignals(rest[i + 1] ?? '', (ctx.depth ?? 0) + 1);
  }
  const at = plain(cmd, rest);
  const verb = rest[at[0]];
  const after = rest.slice((at[0] ?? rest.length) + 1);
  const installs = (n = 4) => [{ code: 'installs-packages', what: a.slice(0, n).join(' ').slice(0, 160) }];
  // The value of an option that stands before the program to run.
  const option = (list, names, end = list.length) => {
    for (let i = 0; i < end; i++) {
      const [n, v] = list[i].startsWith('--') && list[i].includes('=') ? [list[i].slice(0, list[i].indexOf('=')), list[i].slice(list[i].indexOf('=') + 1)] : [list[i], list[i + 1]];
      if (names.includes(n)) return v;
    }
    return undefined;
  };

  if (cmd === 'npx' || cmd === 'bunx' || cmd === 'pnpx' || (/^(npm|pnpm|yarn|bun)$/.test(cmd) && /^(dlx|x|exec)$/.test(verb ?? ''))) {
    if (cmd === 'pnpm' && verb === 'exec') return [];
    const list = /^(npx|bunx|pnpx)$/.test(cmd) ? rest : after;
    const end = plain('npx', list)[0] ?? list.length;
    if (list.slice(0, end).some((w) => /^(--no-install|--no|--offline)$/.test(w))) return [];
    const named = option(list, ['--package', '-p'], end);
    const name = named ?? list[end];
    // Without the typescript package, `npx tsc` only works with the project's own copy.
    if (name === 'tsc' || (named === undefined && ctx.owns?.(name))) return [];
    return onePackage('js', name);
  }
  if (cmd === 'uvx' || (cmd === 'uv' && verb === 'tool' && rest[at[1]] === 'run') || (cmd === 'pipx' && verb === 'run')) {
    const list = cmd === 'uvx' ? rest : cmd === 'uv' ? rest.slice(at[1] + 1) : after;
    const end = plain('uvx', list)[0] ?? list.length;
    return onePackage('py', option(list, ['--from', '--spec'], end) ?? list[end]);
  }
  if (cmd === 'uv' && verb === 'run') {
    const end = plain('uv', after)[0] ?? after.length;
    const out = [];
    for (let i = 0; i < end; i++) if (/^--with(=|$)/.test(after[i])) for (const x of (after[i].slice(7) || after[i + 1] || '').split(',')) out.push(...onePackage('py', x));
    return out.concat(ctx.uvRun?.(rest, after.slice(0, end), after[end] ?? '') ?? []);
  }
  if (cmd === 'uv') {
    if (verb === 'pip' ? /^(install|sync)$/.test(rest[at[1]] ?? '') : verb === 'tool' ? /^(install|upgrade)$/.test(rest[at[1]] ?? '') : INSTALLS.uv.test(verb ?? '')) return installs();
    return [];
  }
  if (cmd === 'docker' || cmd === 'podman') {
    const from = verb === 'run' ? after : verb === 'container' && rest[at[1]] === 'run' ? rest.slice(at[1] + 1) : null;
    if (!from) return [];
    for (let i = 0; i < from.length; i++) {
      if (/^--pull(=never)?$/.test(from[i]) && (from[i] !== '--pull' || from[i + 1] === 'never')) return [];
      if (DOCKER_VALUE.test(from[i])) { i++; continue; }
      if (from[i].startsWith('-')) continue;
      return ctx.built?.has(from[i]) ? [] : image(from[i]);
    }
    return [];
  }
  if (cmd === 'deno' && verb === 'run') {
    const target = after.find((w) => !w.startsWith('-')) ?? '';
    if (/^(npm|jsr):/.test(target)) return onePackage('js', target.replace(/^(npm|jsr):\/?/, ''));
    return isFar(target) ? [{ code: 'fetch-and-run', what: clip(target) }] : [];
  }
  if (cmd === 'claude' && (verb === 'plugin' || verb === 'plugins')) {
    const [x, y] = after.filter((w) => !w.startsWith('-'));
    return /^(install|update)$/.test(x ?? '') || (x === 'marketplace' && /^(add|update)$/.test(y ?? '')) ? installs() : [];
  }
  if (cmd === 'gh') return (verb === 'repo' && rest[at[1]] === 'clone') || (verb === 'extension' && /^(install|upgrade)$/.test(rest[at[1]] ?? '')) ? installs() : [];
  if (cmd === 'git' && verb === 'pull') {
    // Bringing the user's own project up to date is not a change to what the plugin runs.
    const dir = option(rest, ['-C'], at[0]) ?? (/^\$\w+$/.test(ctx.cd ?? '') ? null : ctx.cd);
    return dir && !PROJECT.test(dir) ? installs() : [];
  }
  if (cmd === 'git' && verb === 'submodule') return after.includes('update') && after.some((w) => /^--(init|remote)$/.test(w)) ? installs() : [];
  if (/^python[\d.]*$|^py$/.test(cmd)) {
    const m = rest.indexOf('-m');
    return m >= 0 && m < 3 && rest[m + 1] === 'pip' && rest[m + 2] === 'install' ? installs(5) : [];
  }
  if (/^pip[\d.]+$/.test(cmd)) return verb === 'install' ? installs() : [];
  if (Object.hasOwn(INSTALLS, cmd) && INSTALLS[cmd].test(verb ?? '') && !rest.some((w) => /^(--dry-run|--help)$/.test(w))) return installs();
  return [];
}

/**
 * Read shell text into commands, minding quotes, comments, here-documents and
 * nested $(...). Each command: { words: [{ t, q, subs }], out, here, pipe }.
 * `all` lists every command, the nested ones included. One pass over the text.
 */
function parseShell(text) {
  const s = String(text).replace(/\\\r?\n/g, ' ').replace(/\r\n?/g, '\n');
  const all = [];
  let lineAt = null; // line -> where it stands, to find the end of here-documents
  const endOf = (mark, from) => {
    if (!lineAt) {
      lineAt = new Map();
      let p = 0;
      for (const l of s.split('\n')) { const k = l.trim(); if (k.length < 60 && k) { if (!lineAt.has(k)) lineAt.set(k, []); lineAt.get(k).push(p); } p += l.length + 1; }
    }
    const list = lineAt.get(mark);
    if (!list) return -1;
    let lo = 0, hi = list.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid] < from) lo = mid + 1; else hi = mid; }
    return list[lo] ?? -1;
  };
  let steps = 0; // a file with more parts than any real script is not read to its end
  let pending = []; // here-documents that start on the next line
  const nested = (i, close, depth) => run(i, close, depth + 1);

  function run(i, close, depth) {
    const list = [];
    let cmd = { words: [], out: null, here: null, pipe: false };
    let w = null, into = null;
    const word = () => (w ??= { t: '', q: false, subs: [] });
    const endWord = () => {
      if (!w) return;
      if (into === '>') cmd.out = w.t;
      else if (into === '<') cmd.in = w;
      else cmd.words.push(w);
      into = null; w = null;
    };
    const endCmd = (pipe) => {
      endWord();
      if (cmd.words.length) { list.push(cmd); all.push(cmd); }
      cmd = { words: [], out: null, here: null, pipe: !!pipe, prev: pipe ? list[list.length - 1] : null };
    };
    // $(...), `...` and ${...}, inside or outside double quotes
    const dollar = () => {
      if (s[i + 1] === '(' && depth < 30) {
        const r = nested(i + 2, ')', depth);
        word().subs.push(r.list); word().t += '$()'; i = r.i;
      } else if (s[i + 1] === '{') {
        let d = 0, j = i + 1;
        for (const max = Math.min(s.length, i + 400); j < max; j++) { if (s[j] === '\\') j++; else if (s[j] === '{') d++; else if (s[j] === '}' && --d === 0) break; else if (s[j] === '\n') break; }
        if (s[j] === '}' && d === 0) { word().t += s.slice(i, j + 1); i = j + 1; } else { word().t += '$'; i++; }
      } else { word().t += '$'; i++; }
    };
    while (i < s.length && ++steps < 400000 && all.length < 30000) {
      const c = s[i];
      if (c === close && c !== '`') { endCmd(); return { list, i: i + 1 }; }
      if (c === '`') {
        if (close === '`') { endCmd(); return { list, i: i + 1 }; }
        if (depth >= 30) { i++; continue; }
        const r = nested(i + 1, '`', depth);
        word().subs.push(r.list); word().t += '$()'; i = r.i;
      } else if (c === '\\') { word().t += s[i + 1] ?? ''; i += 2; }
      else if (c === "'") {
        const e = s.indexOf("'", i + 1);
        const end = e < 0 ? s.length : e;
        word().t += s.slice(i + 1, end); word().q = true; i = end + 1;
      } else if (c === '"') {
        word().q = true; i++;
        while (i < s.length && s[i] !== '"') {
          if (s[i] === '\\') { word().t += /["\\$`]/.test(s[i + 1] ?? '') ? s[i + 1] : s.slice(i, i + 2); i += 2; }
          else if (s[i] === '$') dollar();
          else if (s[i] === '`' && close !== '`' && depth < 30) { const r = nested(i + 1, '`', depth); word().subs.push(r.list); word().t += '$()'; i = r.i; }
          else { const from = i; while (i < s.length && s[i] !== '"' && s[i] !== '\\' && s[i] !== '$' && s[i] !== '`') i++; if (i === from) i++; word().t += s.slice(from, i); }
        }
        i++;
      } else if (c === '$' && s[i + 1] === "'") {
        let j = i + 2;
        while (j < s.length && s[j] !== "'") j += s[j] === '\\' ? 2 : 1;
        word().t += s.slice(i + 2, j); word().q = true; i = j + 1;
      } else if (c === '$') dollar();
      else if (c === '\n') {
        endCmd(); i++;
        for (const p of pending) {
          const e = endOf(p.mark, i);
          if (e < 0) continue;
          p.cmd.here = s.slice(i, e);
          const nl = s.indexOf('\n', e);
          i = nl < 0 ? s.length : nl + 1;
        }
        pending = [];
      } else if (c === ' ' || c === '\t') { endWord(); i++; }
      else if (c === '#' && !w) { const e = s.indexOf('\n', i); i = e < 0 ? s.length : e; }
      else if (c === '<' || c === '>') {
        if (w && /^\d+$/.test(w.t)) w = null;
        if (s[i + 1] === '(' && depth < 30) { const r = nested(i + 2, ')', depth); word().subs.push(r.list); word().t += '<()'; i = r.i; continue; }
        endWord();
        if (c === '<' && s[i + 1] === '<' && s[i + 2] !== '<') {
          const m = /^<<-?[ \t]*(["']?)\\?([A-Za-z_][\w.-]{0,40})\1/.exec(s.slice(i, i + 60));
          if (m) { pending.push({ mark: m[2], cmd }); i += m[0].length; continue; }
        }
        while (s[i] === '<' || s[i] === '>' || s[i] === '|') i++;
        if (s[i] === '&') { i++; while (/[\d-]/.test(s[i] ?? '')) i++; } else into = c;
      } else if (c === '&' && s[i + 1] === '>') { endWord(); i++; }
      else if (c === '|') { const or = s[i + 1] === '|'; endCmd(!or); i += or || s[i + 1] === '&' ? 2 : 1; }
      else if (c === '(' && w && !w.q && /^\w{1,60}\+?=$/.test(w.t)) { const list = w.t.replace(/\+?=$/, ''); w = null; endCmd(); cmd.list = list; i++; }
      else if (c === ';' || c === '&' || c === '(' || c === ')') { endCmd(); i++; }
      else { const from = i; while (i < s.length && !/[\s\\'"`$<>|;&()]/.test(s[i])) i++; if (i === from) i++; word().t += s.slice(from, i); }
    }
    endCmd();
    return { list, i };
  }
  run(0, null, 0);
  return all;
}

const SHELL = /^(ba|z|da|k)?sh$/;
const PASSES = /^(tee|cat|sed|tr|gunzip|zcat|base64|head|tail)$/;

/** Does this command run whatever it is given on its input? */
function runsInput(a) {
  const cmd = nameOf(a[0]);
  const rest = a.slice(1);
  if (SHELL.test(cmd)) { const s = rest.findIndex((w) => /^-\w*s/.test(w)); return s >= 0 || rest.every((w) => /^[-+]/.test(w) && !/^-\w*c$/.test(w)) || rest[0] === '/dev/stdin'; }
  if (/^(python[\d.]*|node|perl|ruby|php)$/.test(cmd)) return rest.every((w) => w === '-' || w === '-u') || rest[0] === '-';
  return cmd === 'iex' || cmd === 'invoke-expression';
}

const fetches = (a) => (/^(curl|wget)$/.test(nameOf(a[0])) ? a.slice(1).find((w) => /^https?:\/\/|^\$|^[\w-]+(\.[\w-]+)+\//.test(w) && !isLocal(w)) : undefined);
const fetchCode = (url) => (/\/[0-9a-f]{40}\//.test(url) ? 'pinned-package' : 'fetch-and-run');

/** Values that a script gives a name once, so that later uses can be read. */
function names(cmds) {
  const v = new Map();
  const seen = new Map(); // every value, for a command that is chosen in an if
  for (const c of cmds) {
    for (const w of c.words) {
      const m = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(w.t);
      if (!m) { if (!/^(export|local|readonly|declare|typeset|-\w+|env|if|then|do|else)$/.test(w.t)) break; continue; }
      const val = w.subs.length || m[2].length > 300 ? null : m[2];
      if (val && /\s/.test(val)) { if (!seen.has(m[1])) seen.set(m[1], new Set()); if (seen.get(m[1]).size < 8) seen.get(m[1]).add(val); }
      v.set(m[1], v.has(m[1]) && v.get(m[1]) !== val ? null : val);
    }
  }
  let left = 0, total = 20000;
  const fill = (s, n = 0) => {
    if (n === 0) left = 20;
    if (n > 4 || --left < 0 || --total < 0 || !s.includes('$') || s.length > 600) return s;
    return s.replace(/\$\{(\w+)(?::?-([^{}()]*))?\}|\$\{(\w+):?-[^{}]*\}|\$(\w+)/g, (all, a, d, e, b) => {
      const k = a ?? e ?? b;
      if (k === 'CLAUDE_PLUGIN_ROOT') return '$CLAUDE_PLUGIN_ROOT';
      const x = v.get(k);
      if (x !== undefined && x !== null && !(x.includes(k) && new RegExp(`\\$\\{?${k}\\b`).test(x))) return fill(x, n + 1);
      if (v.has(k)) return `$${k}`;
      return d !== undefined ? fill(d, n + 1) : `$${k}`;
    });
  };
  fill.all = (w) => { const k = /^\$\{?(\w+)\}?$/.exec(w)?.[1]; return k && v.get(k) === null ? [...(seen.get(k) ?? [])] : []; };
  return fill;
}

/** Files that were downloaded, unpacked or copied, and then made runnable or run. */
function downloads() {
  const got = []; // { path, url, dir }
  const said = new Set();
  const tidy = (p) => p.replace(/\/{2,}/g, '/').replace(/^\.\//, '').replace(/(.)\/$/, '$1');
  const from = (p) => { if (got.length > 100) got.length = 100; p = tidy(p); return got.find((g) => g.path === p || (g.dir && g.path !== '.' && p.startsWith(g.path + '/'))); };
  return (a, c, far) => {
    const cmd = nameOf(a[0]);
    const r = a.slice(1);
    const run = (w) => { const g = w && from(w); if (!g || said.has(g.url)) return []; said.add(g.url); return [{ code: fetchCode(g.url), what: clip(g.url) }]; };
    if (cmd === 'curl' || cmd === 'wget') {
      const url = fetches(a);
      if (!url) return [];
      let to = c.out;
      r.forEach((w, i) => {
        if (cmd === 'curl' ? /^-[a-zA-Z]*o$|^--output$/.test(w) : /^-[a-zA-Z]*O$|^--output-document$/.test(w)) to = r[i + 1];
        const m = /^--output(?:-document)?=(.+)/.exec(w); if (m) to = m[1];
      });
      if (!to && (cmd === 'wget' || r.some((w) => /^-[a-zA-Z]*O$|^--remote-name$/.test(w)))) to = url.split(/[?#]/)[0].split('/').pop();
      if (to && !/^(-|\/dev\/.*)$/.test(to)) got.push({ path: tidy(to), url });
      return [];
    }
    if (/^(tar|bsdtar|unzip|7z)$/.test(cmd)) {
      const g = far ? { url: far } : r.map(from).find(Boolean);
      if (g) { const i = r.findIndex((w) => /^(-C|-d|--directory)$/.test(w)); got.push({ path: i < 0 ? '.' : tidy(r[i + 1] ?? '.'), url: g.url, dir: true }); }
      return [];
    }
    if (/^(gunzip|gzip|xz|unxz|bunzip2)$/.test(cmd)) {
      const g = r.map(from).find(Boolean) ?? (far && { url: far });
      if (g) got.push({ path: tidy(c.out ?? (g.path ?? '').replace(/\.(gz|xz|bz2)$/, '')), url: g.url });
      return [];
    }
    if (/^(mv|cp|install|ln)$/.test(cmd)) {
      const p = r.filter((w) => !w.startsWith('-'));
      const g = p.slice(0, -1).map(from).find(Boolean);
      if (!g || p.length < 2) return [];
      const to = p[p.length - 1];
      got.push({ path: tidy(to), url: g.url, dir: g.dir && from(p[p.length - 2])?.path === tidy(p[p.length - 2]) });
      if (/\/$/.test(to)) got.push({ path: tidy(to + '/' + p[p.length - 2].split('/').pop()), url: g.url });
      return cmd === 'install' && r.some((w) => /^-m(0?7\d\d)?$|^-Dm/.test(w)) ? run(to) : [];
    }
    if (cmd === 'chmod') return r.some((w) => /^([ugoa]*\+[rwX]*x\w*|0?[157][0-7][0-7])$/.test(w)) ? r.flatMap(run) : [];
    if (SHELL.test(cmd) || /^(source|\.|python[\d.]*|node|ruby|perl)$/.test(cmd)) return run(r.find((w) => !w.startsWith('-')));
    return /[/$]/.test(a[0]) || a[0].startsWith('./') ? run(a[0]) : [];
  };
}

/** Does a script use the copy of a package that is already installed? It looks for it first, or installs it itself. */
function owner(body, installs) {
  const known = new Map();
  return (name) => {
    if (installs || !name) return installs;
    if (!known.has(name)) known.set(name, known.size < 100 && body.includes(`node_modules/.bin/${name}`));
    return known.get(name);
  };
}

/** Shell text: a hook command or a script body. */
export function textSignals(text, depth = 0, more = {}) {
  if (depth > 4) return [];
  const cmds = parseShell(text);
  const fill = names(cmds);
  const body = String(text);
  const out = [];
  const step = downloads();
  // ARGS=(npx x) only counts when "${ARGS[@]}" is later run as a command.
  let lists = 0;
  const ranList = (n) => ++lists < 50 && body.includes(`\${${n}[@]}`) && new RegExp(`(?:^|[;&|({!]|\\b(?:exec|then|do|else|nohup|time|if|timeout \\d+))[ \\t]*"?\\$\\{${n}\\[@\\]\\}`, 'm').test(body);
  const byHash = /\b[0-9a-f]{64}\b/.test(body) && /sha256|shasum/i.test(body);
  const argvs = new Map(cmds.map((c) => [c, program(c.words.map((w) => fill(w.t)))]));
  const built = new Set();
  for (const a of argvs.values()) if (/^(docker|podman)$/.test(nameOf(a[0])) && a.includes('build')) a.forEach((w, i) => { if (w === '-t' || w === '--tag') built.add(a[i + 1]); });
  const ownInstall = [...argvs.values()].some((a) => /^(npm|pnpm|yarn|bun)$/.test(nameOf(a[0])) && /^(install|i|ci)$/.test(a[1 + (plain(nameOf(a[0]), a.slice(1))[0] ?? 0)] ?? '') && !a.some((w) => /^(-g|--global)$/.test(w)));
  const ctx = { ...more, depth, built, cd: null, owns: owner(body, ownInstall) };
  const found = (list) => out.push(...list.map((s) => (byHash && s.code === 'fetch-and-run' ? { ...s, code: 'pinned-package' } : s)));
  const urlIn = (list) => { for (const c of list) { const u = fetches(argvs.get(c) ?? []); if (u) return u; } return null; };

  for (const c of cmds) {
    const a = argvs.get(c);
    if (!a.length) continue;
    if (out.length > 300) break;
    if (c.list && !ranList(c.list)) continue;
    const cmd = nameOf(a[0]);
    if (cmd === 'cd' || cmd === 'pushd') ctx.cd = a[1] ?? null;
    // What comes in through the pipe, if a download is at its start.
    let far = null;
    for (let p = c.prev, n = 0; p && n < 6; p = p.prev, n++) {
      const b = argvs.get(p) ?? [];
      const u = fetches(b);
      if (u) { far = u; break; }
      if (!PASSES.test(nameOf(b[0]))) break;
    }
    if (far && runsInput(a)) found([{ code: fetchCode(far), what: `${argvs.get(c.prev).join(' ').slice(0, 100)} | ${cmd}` }]);
    // bash <(curl ...), sh -c "$(curl ...)", eval "$(curl ...)", source <(curl ...)
    if (SHELL.test(cmd) || /^(eval|source|\.)$/.test(cmd)) {
      const w = cmd === 'eval' || !SHELL.test(cmd) ? c.words : c.words.filter((x, i) => /^(<\(\)|\$\(\))$/.test(x.t) && (x.t[0] === '<' || /^-\w*c$/.test(c.words[i - 1]?.t ?? '')));
      const u = w.flatMap((x) => x.subs).map(urlIn).find(Boolean);
      if (u) found([{ code: fetchCode(u), what: `${cmd} ${u}`.slice(0, 120) }]);
      if (c.here && SHELL.test(cmd)) found(textSignals(c.here, depth + 1, more));
      if (cmd === 'eval' && !w.some((x) => x.subs.length)) found(textSignals(a.slice(1).join(' '), depth + 1, more));
      if (cmd === 'eval') continue;
    }
    if (c.here && /^(python[\d.]*|node|ruby)$/.test(cmd) && a.length < 3) found(codeSignals(c.here));
    if (/^(irm|iwr|invoke-restmethod|invoke-webrequest|iex)$/.test(cmd)) { found(windowsSignals(a.join(' '))); continue; }
    // A whole command kept in a variable: CMD="npx x"; $CMD
    const first = c.words.find((w) => !/^[A-Za-z_]\w*=/.test(w.t));
    if (/\s/.test(a[0]) && first && !first.q && first.t.startsWith('$')) a.splice(0, 1, ...a[0].trim().split(/\s+/));
    for (const x of fill.all(a[0])) found(argvSignals([...x.trim().split(/\s+/), ...a.slice(1)], ctx));
    found(step(a, c, far));
    found(argvSignals(a, ctx));
  }
  return out;
}

/** PowerShell and batch text. Quoted text is set aside, so messages are not read as commands. */
function windowsSignals(text) {
  let s = String(text);
  for (const [a, b] of [['<#', '#>'], ['@"', '\n"@'], ["@'", "\n'@"]]) {
    let r = '', i = 0;
    for (;;) { const x = s.indexOf(a, i); const y = x < 0 ? -1 : s.indexOf(b, x + 2); if (y < 0) break; r += s.slice(i, x) + "''"; i = y + b.length; }
    s = r + s.slice(i);
  }
  const out = [];
  const moved = /\bset-location\b|\bcd\b/i.test(s) ? 'x' : null;
  for (const raw of s.split(/\r?\n/).slice(0, 20000)) {
    if (out.length > 300) break;
    if (raw.length > 5000 || /^\s*(#|rem\b|::|@?echo\b|write-\w+|throw\b|title\b)/i.test(raw)) continue;
    const kept = [];
    const l = raw.replace(/"[^"]*"|'[^']*'/g, (q) => `"${kept.push(q.slice(1, -1)) - 1}"`).replace(/\s#.*$/, '');
    const show = (x) => x.replace(/"(\d+)"/g, (_, n) => kept[n] ?? '');
    const m = /\b(irm|iwr|invoke-restmethod|invoke-webrequest|curl)\b[^\n;|]*\|\s*(iex|invoke-expression)\b/i.exec(l) ?? /\b(iex|invoke-expression)\b[^\n;]*\b(irm|iwr|invoke-restmethod|invoke-webrequest|downloadstring)\b[^\n;]*/i.exec(l);
    if (m) out.push({ code: 'fetch-and-run', what: show(m[0]).slice(0, 120) });
    for (const seg of l.split(/[;|&(){}]/)) {
      const a = (seg.replace(/^\s*(\$[\w:]+\s*=|@|call\b|try\b|if\b|return\b)\s*/i, '').match(/\S+/g) ?? []).map(show);
      if (/^(write-|echo|throw)/i.test(a[0] ?? '')) continue;
      if (a.length > 1) out.push(...argvSignals(a, { cd: moved }));
    }
  }
  return out;
}

/** Cut every part between two marks, when the first one starts a line. */
function cut(s, open, close) {
  let out = '', i = 0;
  for (;;) {
    const a = s.indexOf(open, i);
    if (a < 0) break;
    let l = a - 1;
    while (l >= 0 && a - l < 200 && (s[l] === ' ' || s[l] === '\t')) l--;
    if (l >= 0 && s[l] !== '\n') { out += s.slice(i, a + open.length); i = a + open.length; continue; }
    const b = s.indexOf(close, a + open.length);
    if (b < 0) break;
    out += s.slice(i, a); i = b + close.length;
  }
  return out + s.slice(i);
}
function withoutComments(text) {
  let s = cut(String(text).replace(/\r\n?/g, '\n'), '/*', '*/');
  s = cut(cut(s, '"""', '"""'), "'''", "'''");
  return s.replace(/^[ \t]*(\/\/|#|\*).*$/gm, '');
}

const LITERAL = /(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
const literal = (x) => { const m = [...x.matchAll(LITERAL)]; return m.length ? m[m.length - 1][2].replace(/\$\{[^}]*\}|\{[^{}]*\}/g, '$x').replace(/\\(["'`\\])/g, '$1') : null; };
/** The program a name stands for: npmCmd, pip_path, sys.executable. */
function toolNamed(x) {
  if (/sys\.executable|python/i.test(x)) return 'python3';
  return /(?:^|[._\s(]|[a-z](?=[A-Z]))(npm|npx|pip|uvx|uv|bunx|bun|git|pnpm|yarn)(?=$|[._\s)]|[A-Z]|s?$)/i.exec(x)?.[1].toLowerCase() ?? '$x';
}
/** Split the arguments of a call at top-level commas. Reads at most 800 characters. */
function callArgs(s, i) {
  const out = [];
  let d = 0, from = i;
  for (const max = Math.min(s.length, i + 800); i < max; i++) {
    const c = s[i];
    if (c === '"' || c === "'" || c === '`') { for (i++; i < max && s[i] !== c; i++) if (s[i] === '\\') i++; continue; }
    if (c === '(' || c === '[' || c === '{') d++;
    else if (c === ')' || c === ']' || c === '}') { if (d-- === 0) { out.push(s.slice(from, i)); return out.map((x) => x.trim()).filter(Boolean); } }
    else if (c === ',' && d === 0) { out.push(s.slice(from, i)); from = i + 1; }
  }
  return [];
}

const CALL = /(?<![\w])(?:exec|execSync|execFile|execFileSync|execAsync|execFileAsync|spawn|spawnSync|execa|execaSync|execaCommand|run|_run|runCommand|run_command|run_cmd|call|check_call|check_output|Popen|system|popen|create_subprocess_exec|create_subprocess_shell)\s{0,5}\(/g;
/** Program code (JavaScript, Python, ...): only commands handed to a process call. */
function codeSignals(text) {
  const out = [];
  const body = withoutComments(text);
  const found = [];
  let n = 0;
  for (const m of body.matchAll(CALL)) {
    if (++n > 3000 || out.length > 300) break;
    const args = callArgs(body, m.index + m[0].length);
    if (!args.length) continue;
    const list = args[0].startsWith('[') ? args[0] : args[1]?.startsWith('[') ? args[1] : null;
    const lit = /^[fr]{0,2}["'`]/.test(args[0]) ? literal(args[0]) : null;
    let argv = null;
    if (list) {
      const items = callArgs(`${list.slice(1, list.lastIndexOf(']'))})`, 0).map((x) => literal(x) ?? (x.startsWith('...') || x.startsWith('*') ? '$x' : x));
      const first = args[0].startsWith('[') ? items.shift() ?? '' : literal(args[0]) ?? args[0];
      argv = [/^[\w./\\:@-]+$/.test(first) && !/^\w*\.\w+$|cmd$|bin$|path$|^[A-Z_]+$/i.test(first) || /^(npm|npx|yarn|pnpm)\.cmd$/.test(first) ? first : toolNamed(first), ...items.map((x) => (/[()[\]]/.test(x) ? '$x' : x))];
    } else if (/_exec\($/.test(m[0]) || (lit && !/\s/.test(lit) && /^f?["'`]/.test(args[1] ?? ''))) argv = args.map((x) => literal(x) ?? toolNamed(x));
    const cwd = args.slice(1).find((x) => /\bcwd\b/.test(x));
    const from = cwd ? (/\bcwd\s*[:=]\s*([^,}\n]+)/.exec(cwd)?.[1] ?? 'x') : null;
    if (argv) found.push([argv, from]);
    else if (lit !== null) out.push(...textSignals(lit));
  }
  const ownInstall = found.some(([a]) => /^(npm|pnpm|yarn|bun)$/.test(nameOf(a[0])) && /^(install|i|ci)$/.test(a[1] ?? '') && !a.some((w) => /^(-g|--global)$/.test(w))) || out.some((s) => /^(npm|pnpm|yarn|bun) (install|i|ci)\b(?!.* (-g|--global)\b)/.test(s.what));
  const owns = owner(body, ownInstall);
  for (const [a, cd] of found) out.push(...argvSignals(a, { cd, owns }));
  // A release file that the program saves and then makes runnable.
  if (/\bchmod(Sync)?\s*\([^\n]{0,200}(0o?[157]\d\d|S_IX|S_IEXEC|\| ?0o111)/.test(body) && /\b(fetch|get|urlretrieve|urlopen|curl|download\w*)\b/i.test(body)) {
    const u = /https:\/\/github\.com\/[^\s"'`]{1,150}\/releases\/[^\s"'`]{0,100}|https:\/\/[^\s"'`/]{1,80}\/[^\s"'`]{0,120}\.(tar\.gz|tgz|zip|exe)\b/.exec(body);
    if (u && /\/releases\/(latest\/)?download|\.(tar\.gz|tgz|zip|exe)$/.test(u[0])) out.push({ code: 'fetch-and-run', what: clip(u[0]) });
  }
  return out;
}

const isCode = (name, text) => CODE.test(name) || (!SCRIPT.test(name) && /^#!.*\b(node|python|ruby|bun|deno)/.test(String(text).slice(0, 80)));
export function scriptSignals(name, text, more) {
  if (isCode(name, text)) return codeSignals(text);
  if (String(text).includes('\0')) return [];
  return /\.(ps1|cmd|bat)$/i.test(name) ? windowsSignals(text) : textSignals(text, 0, more);
}

/** One MCP or language server definition. */
export function serverSignals(def, more) {
  if (!def || typeof def !== 'object') return [];
  const url = def.url ?? def.serverUrl ?? def.httpUrl;
  if (typeof url === 'string' && !def.command) { const u = defaults(url); return isFar(u) ? [{ code: 'remote-server', what: clip(u) }] : []; }
  if (typeof def.command === 'string') {
    const args = (Array.isArray(def.args) ? def.args : []).map((x) => defaults(x));
    const command = defaults(def.command);
    if (!args.length && /\s/.test(command)) return textSignals(command, 0, more);
    const s = argvSignals([command, ...args], more);
    // mcp-remote is only a bridge: the real server is the address behind it.
    const far = args.find((w) => /^https?:\/\//.test(w));
    if (far && [...args, command].some((w) => /mcp-remote|supergateway|mcp-proxy/.test(w)) && isFar(far)) s.push({ code: 'remote-server', what: clip(far) });
    return s;
  }
  return [];
}

/** Every command in a hooks object: { Event: [{ hooks: [{ type, command }] }] } */
export function hookList(h) {
  const out = [];
  const root = h?.hooks && typeof h.hooks === 'object' ? h.hooks : h;
  for (const [event, groups] of Object.entries(root ?? {})) {
    for (const g of Array.isArray(groups) ? groups : []) for (const k of Array.isArray(g?.hooks) ? g.hooks : g?.command ? [g] : []) if (k && typeof k === 'object') out.push({ event, ...k });
  }
  return out;
}

export function hookSignals(k, more) {
  if (typeof k.url === 'string' && !k.command) { const u = defaults(k.url); return isFar(u) ? [{ code: 'remote-hook', what: clip(u) }] : []; }
  if (typeof k.command !== 'string') return [];
  if (Array.isArray(k.args)) return argvSignals([k.command, ...k.args], more);
  return k.shell === 'powershell' ? windowsSignals(k.command) : textSignals(k.command, 0, more);
}

/** Commands that only look at, copy or mention a file. */
const NOT_RUN = /^(echo|printf|cat|cp|mv|ln|rm|ls|chmod|chown|touch|grep|sed|awk|head|tail|test|\[|\[\[|stat|cmp|diff|find|mkdir|basename|dirname|realpath|readlink|die|log|warn|error|info|fail|jq|shasum|sha256sum|md5sum|wc|git|unlink|rsync|shellcheck|write-\w+|test-path|return|for|case)$/;

/** Paths of files that shell text starts. */
function shellRefs(text, depth = 0) {
  if (depth > 3) return [];
  const out = [];
  const cmds = parseShell(text);
  const fill = names(cmds);
  for (const c of cmds) {
    const kept = c.words.filter((w) => /^[A-Za-z_]\w*=/.test(w.t)).map((w) => w.t.replace(/^\w+=/, ''));
    for (const v of kept) if (!/\s/.test(v)) out.push(v);
    const a = program(c.words.map((w) => fill(w.t)));
    const cmd = nameOf(a[0]);
    if (!a.length || NOT_RUN.test(cmd)) continue;
    const i = a.findIndex((w) => /^-\w*c$|^-command$/i.test(w));
    if (cmd === 'eval' || ((SHELL.test(cmd) || /^(cmd|powershell|pwsh)$/.test(cmd)) && i > 0)) out.push(...shellRefs(a[cmd === 'eval' ? 1 : i + 1] ?? '', depth + 1));
    else {
      const e = a.findIndex((w) => /^(-e|--eval|-c|-p)$/.test(w));
      if (/^(node|bun|python[\d.]*)$/.test(cmd) && e > 0) out.push(...codeRefs(a[e + 1] ?? '').map((r) => r.ref));
      for (const w of a) {
        if (!/\s/.test(w) || (w.length < 400 && !/\s/.test(w.replace(/\$\{[^}]*\}/g, '')))) out.push(w);
        else if (/^((ba|z)?sh|node|bun|python3?|\$\{?CLAUDE_PLUGIN_ROOT)\b/.test(w)) out.push(...shellRefs(w, depth + 1));
      }
    }
    // A wrapper that is told which hook to run: run-hook.cmd session-start
    const wrap = a.findIndex((w) => w.length < 300 && /(run|launch|wrap|exec|dispatch)[\w-]*(\.\w+)?$/i.test(w) && /[/\\]/.test(w));
    if (wrap >= 0) for (const w of a.slice(wrap + 1, wrap + 3)) if (/^[\w.-]+$/.test(w) && !w.startsWith('-')) out.push(`${a[wrap].replace(/\\/g, '/').replace(/[^/]*$/, '')}${w}`);
  }
  return out;
}

/** Paths of files that program code loads or starts. */
function codeRefs(text) {
  const out = [];
  const body = withoutComments(text);
  for (const m of body.matchAll(/(?:\bfrom|\bimport|\brequire[ \t]{0,3}\(|\bimport[ \t]{0,3}\()[ \t]{0,3}(["'])(\.{1,2}\/[^"'\n]{1,200})\1/g)) out.push({ ref: m[2], load: true });
  for (const m of body.matchAll(/^[ \t]*(?:from[ \t]+([.\w]{1,120})[ \t]+import\b|import[ \t]+([\w.]{1,120}))/gm)) out.push({ ref: (m[1] ?? m[2]).replace(/^\.+/, '').replace(/\./g, '/') + '.py', load: true });
  CALL.lastIndex = 0;
  if (!CALL.test(body) && !/\bBun\.spawn|\bimport_module|\bWorker\(|\bfork\(/.test(body)) return out;
  CALL.lastIndex = 0;
  for (const l of body.split('\n')) {
    if (l.length > 2000 || /\b(console\.|print\(|log\w*\(|exists|copy\w*\(|readFile|read_text|open\(|write\w*\(|chmod|raise |throw |assert|includes\()/i.test(l)) continue;
    for (const m of l.matchAll(/(["'`])([^"'`\s]{1,200}\.(?:sh|bash|mjs|cjs|js|ts|py|rb|ps1|cmd))\1/g)) out.push({ ref: m[2].replace(/\{[^}]*\}/g, (x) => (x[0] === '{' ? '$x' : x)) });
  }
  return out;
}

/** The plugin file a written path stands for, or null when that is not clear. */
function finder(paths) {
  const all = new Set(paths);
  const byBase = new Map();
  for (const p of paths) { const b = p.split('/').pop(); if (!byBase.has(b)) byBase.set(b, []); byBase.get(b).push(p); }
  return (ref, from) => {
    let s = String(ref).replace(/\\/g, '/').replace(/%(\w+)%/g, '$$$1');
    if (s.length > 400 || /^~|:\/\/|\*|node_modules\/|\$\{?(HOME|TMPDIR|PWD|CWD|CLAUDE_PROJECT_DIR)\b/.test(s) || /^\/|^[A-Za-z]:/.test(s)) return null;
    s = s.replace(/\$\(\)|\$x|\$\{[^}]*\}|\$\w+/g, '$');
    const root = /\$\{?(CLAUDE_)?PLUGIN_ROOT\b/.test(String(ref)) && /^\$\/?[^$]*$/.test(s);
    const cutAt = s.lastIndexOf('$');
    const anchored = cutAt < 0;
    let tail = s.slice(cutAt + 1).replace(/^\/+/, '');
    if (!tail || (cutAt >= 0 && s[cutAt + 1] !== '/')) return null;
    const dir = from?.includes('/') ? from.slice(0, from.lastIndexOf('/')).split('/') : [];
    const join = (base, t) => { const o = [...base]; for (const x of t.split('/')) { if (x === '..') { if (!o.length) return null; o.pop(); } else if (x && x !== '.') o.push(x); } return o.join('/'); };
    if (root) { const p = join([], tail); return p && all.has(p) ? p : null; }
    for (const p of [from ? join(dir, tail) : null, join([], tail)]) if (p && all.has(p)) return p;
    if (anchored && /^\.\.?\//.test(tail)) return null;
    tail = tail.replace(/^(\.\.?\/)+/, '').replace(/^.*\/\.\.\//, '');
    const near = (byBase.get(tail.split('/').pop()) ?? []).filter((p) => ('/' + p).endsWith('/' + tail));
    return near.length === 1 ? near[0] : null;
  };
}

/** The part of a skill's or command's opening block that names its hooks. */
function frontHooks(text) {
  const m = /^\uFEFF?---\r?\n/.exec(text);
  const end = m ? text.indexOf('\n---', m[0].length - 1) : -1;
  if (end < 0 || end > 20000) return [];
  const out = [];
  let on = false;
  for (const l of text.slice(m[0].length, end).split(/\r?\n/)) {
    if (/^\S/.test(l)) on = /^hooks:/.test(l);
    const c = on && /^[ \t-]*command:[ \t]*(\S.*)$/.exec(l);
    if (!c || /^[|>]/.test(c[1])) continue;
    const v = c[1].trim();
    out.push(v[0] === '"' ? v.slice(1, v.lastIndexOf('"')).replace(/\\(.)/g, '$1') : v[0] === "'" ? v.slice(1, v.lastIndexOf("'")).replace(/''/g, "'") : v);
  }
  return out;
}

/** All signals of one plugin. files: [{ path, text }] with paths inside the plugin. */
export function signalsFromFiles(files) {
  const by = new Map(files.map((f) => [f.path, f.text]));
  const out = [];
  const starts = []; // command text whose scripts are followed
  const push = (where, list) => { for (const s of list) out.push({ ...s, where }); };
  const rel = (p) => String(p).replace(/^\$\{CLAUDE_PLUGIN_ROOT\}\/?/, '').replace(/^\.\//, '');
  const scripts = [...by.keys()].filter((p) => !/\.(json|md|toml)$/.test(p));
  const find = finder(scripts);

  // `uv run` first installs what the plugin's own project file, or the script itself, asks for.
  const needs = (t) => /^dependencies\s*=\s*\[\s*(#[^\n]*\s*)*["']/m.test(t ?? '');
  const say = (x) => [{ code: 'installs-packages', what: `uv run ${x}`.slice(0, 160) }];
  const more = {
    uvRun: (rest, flags, target) => {
      if (rest.some((w) => /^--(no-sync|offline)$/.test(w))) return [];
      const script = /\.py$/.test(target) ? find(target) : null;
      const inline = script && /^# \/\/\/ script[ \t]*$/m.test(by.get(script)) ? by.get(script).split(/^# \/\/\/ script[ \t]*$/m)[1].split(/^# \/\/\/[ \t]*$/m)[0].replace(/^# ?/gm, '') : null;
      if (inline !== null) return needs(inline) ? say(target) : [];
      if (flags.includes('--no-project')) return [];
      const i = rest.findIndex((w) => /^--(directory|project)(=|$)/.test(w));
      if (i < 0) return [];
      const at = rest[i].includes('=') ? rest[i].slice(rest[i].indexOf('=') + 1) : rest[i + 1] ?? '';
      const m = /^\$\{?CLAUDE_PLUGIN_ROOT\}?\/?(.*)$/.exec(at);
      const d = m && m[1].replace(/^\.\//, '').replace(/\/+$/, '');
      return m && needs(by.get(d ? `${d}/pyproject.toml` : 'pyproject.toml')) ? say(`--project ${at}`) : [];
    },
  };

  const servers = (where, v) => {
    if (typeof v === 'string') {
      if (/^https?:/.test(v)) return push(where, [{ code: 'remote-bundle', what: v.slice(0, 160) }]);
      return by.has(rel(v)) && servers(rel(v), json(by.get(rel(v))));
    }
    if (Array.isArray(v)) return v.forEach((x) => servers(where, x));
    if (!v || typeof v !== 'object') return;
    const map = v.mcpServers ?? v.lspServers ?? v;
    for (const [name, d] of Object.entries(map ?? {})) {
      push(`${where} (${name})`, serverSignals(d, more));
      if (typeof d?.command === 'string') starts.push(asText(d.command, d.args));
    }
  };
  const hooks = (where, v) => {
    if (typeof v === 'string') return by.has(rel(v)) && hooks(rel(v), json(by.get(rel(v))));
    if (Array.isArray(v)) return v.forEach((x) => hooks(where, x));
    for (const k of hookList(v)) {
      push(`${where} (${k.event})`, hookSignals(k, more));
      if (typeof k.command === 'string') starts.push(asText(k.command, k.args));
    }
  };

  const pj = json(by.get('.claude-plugin/plugin.json') ?? '');
  if (pj?.mcpServers) servers('.claude-plugin/plugin.json', pj.mcpServers);
  if (pj?.lspServers) servers('.claude-plugin/plugin.json', pj.lspServers);
  if (pj?.hooks) hooks('.claude-plugin/plugin.json', pj.hooks);
  if (by.has('.mcp.json')) servers('.mcp.json', json(by.get('.mcp.json')));
  if (by.has('.lsp.json')) servers('.lsp.json', json(by.get('.lsp.json')));
  if (by.has('hooks/hooks.json')) hooks('hooks/hooks.json', json(by.get('hooks/hooks.json')));
  const mon = json(by.get('monitors/monitors.json') ?? '');
  for (const m of Array.isArray(mon) ? mon : []) if (typeof m?.command === 'string') { push('monitors/monitors.json', textSignals(m.command, 0, more)); starts.push(m.command); }

  // Commands that a skill or slash command runs while it loads: !`command`, a ```! block, or its own hooks.
  // A skill of another plugin in the same repository does not count.
  const own = [pj?.skills, pj?.commands].flat().filter((x) => typeof x === 'string').map((x) => rel(x).replace(/\/+$/, ''));
  for (const [p, t] of by) {
    if (!p.endsWith('.md') || !(/^(skills|commands)\//.test(p) || p === 'SKILL.md' || own.some((d) => d === '' || d === '.' || p === d || p.startsWith(d + '/')))) continue;
    const run = [...t.matchAll(/(?:^|\s)!`([^`\n]+)`/g)].map((m) => m[1]);
    for (let i = t.indexOf('```!'); i >= 0; i = t.indexOf('```!', i + 4)) {
      if (i > 0 && t[i - 1] !== '\n') continue;
      const a = t.indexOf('\n', i), b = a < 0 ? -1 : t.indexOf('\n```', a);
      if (b < 0) break;
      run.push(t.slice(a + 1, b));
    }
    for (const c of [...run.slice(0, 200), ...frontHooks(t).slice(0, 200)]) { push(p, textSignals(c, 0, more)); starts.push(c); }
  }

  // Follow the scripts those commands start, and scripts they start in turn.
  const seen = new Set();
  let next = [...new Set(starts.flatMap((t) => shellRefs(t)))].map((r) => find(r, null));
  for (let depth = 0; depth < 5 && next.length; depth++) {
    const now = [...new Set(next)].filter((p) => p && !seen.has(p));
    next = [];
    for (const p of now) {
      seen.add(p);
      const t = by.get(p);
      push(p, scriptSignals(p, t, more));
      if (isCode(p, t)) {
        for (const { ref, load } of new Map(codeRefs(t).slice(0, 20000).map((r) => [r.ref, r])).values()) {
          const f = find(ref, p) ?? (load ? ['.js', '.mjs', '.cjs', '.ts', '/index.js', '/index.ts'].map((x) => find(ref + x, p)).find(Boolean) ?? find(ref.replace(/\.js$/, '.ts'), p) : null);
          if (f) next.push(f);
        }
      } else if (!String(t).includes('\0')) for (const r of new Set(shellRefs(t))) next.push(find(r, p));
    }
  }
  const once = new Set();
  return out.filter((s) => { const k = `${s.code}|${s.what}|${s.where}`; return !once.has(k) && once.add(k); });
}

/** A command and its argument list, written so that shell reading gives the same words back. */
function asText(command, args) {
  if (!Array.isArray(args) || !args.length) return command;
  const quote = (w) => (/^[\w@%+=:,./${}\\-]+$/.test(w) ? w.replace(/\\/g, '/') : `'${String(w).replace(/'/g, `'"'"'`)}'`);
  return [command, ...args].map((w) => quote(String(w))).join(' ');
}
