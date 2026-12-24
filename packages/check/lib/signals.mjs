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
  'fetch-and-run': { change: true, text: 'downloads a script and runs it' },
  'unpinned-package': { change: true, text: 'runs a package with no fixed version: the next start can run different code' },
  'pinned-package': { change: false, text: 'downloads a package at a fixed version when it starts' },
  'installs-packages': { change: true, text: 'installs packages or copies a repository when it runs' },
};

const json = (t) => { try { return JSON.parse(String(t).replace(/^\uFEFF/, '')); } catch { return null; } };
const SCRIPT = /\.(sh|bash|zsh|mjs|cjs|js|ts|mts|py|rb|ps1|cmd|bat)$/i;

/** Files worth reading for signals, given a path inside a plugin. */
export function isSignalFile(p) {
  return /^(\.claude-plugin\/plugin\.json|\.mcp\.json|\.lsp\.json|monitors\/monitors\.json)$/.test(p)
    || /(^|\/)hooks?\/[^/]+\.json$/.test(p) || /^[^/]+\.(mcp|hooks?)\.json$/.test(p)
    || (/^(hooks?|scripts?|bin|servers?|mcp|src|lib|commands|skills)\//.test(p) && p.split('/').length <= 4 && SCRIPT.test(p))
    || /^[^/]+\.(sh|mjs|cjs|js|py)$/.test(p)
    || /^commands\/.*\.md$|(^|\/)SKILL\.md$/.test(p) || (/^(hooks|bin)\/[^/.]+$/.test(p));
}

const isLocal = (u) => /^(https?|wss?):\/\/(localhost|127\.|0\.0\.0\.0|\[::1\]|host\.docker\.internal)/i.test(u);
const EXACT = /^v?\d+\.\d+\.\d+([-+.][\w.-]+)?$/;

/** Split a shell line into words, keeping quoted text together. */
function words(s) {
  return (s.match(/"(?:\\.|[^"])*"|'[^']*'|[^\s"']+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ''));
}

function packagePinned(tool, name) {
  if (/^(git\+|https?:|github:|gh:)/.test(name)) return /[#@][0-9a-f]{40}$/.test(name);
  if (tool === 'py') { const m = name.match(/^[\w.-]+(?:\[[^\]]*\])?(?:==|@)(.+)$/); return !!m && EXACT.test(m[1].replace(/^(\d+\.\d+)$/, '$1.0')); }
  const at = name.lastIndexOf('@');
  return at > 0 && EXACT.test(name.slice(at + 1));
}

/** One program with its arguments. Returns [{ code, what }]. */
export function argvSignals(argv) {
  let a = argv.map(String);
  while (a.length && /^(sudo|exec|command|nohup|time|env|then|do|else|if|!|\{|\(|cross-env|&)$|^[A-Za-z_]\w*=/.test(a[0])) a = a.slice(1);
  if (!a.length) return [];
  const cmd = a[0].replace(/\\/g, '/').split('/').pop().replace(/\.(cmd|exe|ps1)$/i, '').toLowerCase();
  const rest = a.slice(1);
  const verb = rest.find((w) => !w.startsWith('-'));
  const one = (tool, name) => name && !/^[.$~/%]|^[A-Za-z]:[\\/]/.test(name)
    ? [{ code: packagePinned(tool, name) ? 'pinned-package' : 'unpinned-package', what: name }] : [];
  const pkgs = (flags) => {
    for (let i = 0; i < rest.length; i++) {
      const m = rest[i].match(/^(--package|--from|-p|--spec)(?:=(.*))?$/);
      if (m && flags.includes(m[1])) return m[2] ?? rest[i + 1];
    }
    return null;
  };
  const firstArg = (withValue = []) => {
    for (let i = 0; i < rest.length; i++) {
      if (rest[i].startsWith('-')) { if (withValue.includes(rest[i])) i++; continue; }
      return rest[i];
    }
    return null;
  };
  if (/^(cmd|powershell|pwsh)$/.test(cmd)) {
    const i = rest.findIndex((w) => /^(\/c|\/k|-c|-command)$/i.test(w));
    return i < 0 ? [] : rest.length === i + 2 ? textSignals(rest[i + 1]) : argvSignals(rest.slice(i + 1));
  }
  if (/^(ba|z|da|k)?sh$/.test(cmd)) {
    const i = rest.findIndex((w) => /^-\w*c$/.test(w));
    return i < 0 ? [] : textSignals(rest[i + 1] ?? '');
  }
  if (cmd === 'npx' || cmd === 'bunx' || cmd === 'pnpx') {
    if (rest.includes('--no-install') || rest.includes('--no')) return [];
    return one('js', pkgs(['--package', '-p']) ?? firstArg(['-c', '--call', '--registry', '--prefix']));
  }
  if ((cmd === 'pnpm' || cmd === 'yarn' || cmd === 'bun' || cmd === 'npm') && /^(dlx|x|exec)$/.test(verb ?? '')) {
    if (cmd === 'pnpm' && verb === 'exec') return [];
    return one('js', pkgs(['--package', '-p']) ?? rest.slice(rest.indexOf(verb) + 1).find((w) => !w.startsWith('-')));
  }
  if (cmd === 'uvx' || (cmd === 'uv' && verb === 'tool' && rest.includes('run')) || (cmd === 'pipx' && verb === 'run')) {
    const r = cmd === 'uvx' ? null : rest.slice(rest.indexOf('run') + 1).find((w) => !w.startsWith('-'));
    return one('py', pkgs(['--from', '--spec']) ?? r ?? firstArg(['--python', '--with', '-p', '--index-url', '--refresh-package']));
  }
  if (cmd === 'uv' && verb === 'run') {
    const w = rest.flatMap((x, i) => (x === '--with' ? [rest[i + 1]] : x.startsWith('--with=') ? [x.slice(7)] : [])).filter(Boolean);
    return w.flatMap((x) => x.split(',')).flatMap((x) => one('py', x));
  }
  if ((cmd === 'docker' || cmd === 'podman') && verb === 'run') {
    const takes = /^(-e|--env|-v|--volume|-p|--publish|--name|--network|--net|-w|--workdir|-u|--user|--mount|--entrypoint|--env-file|-l|--label|--platform|--add-host|--memory|-m|--cpus|--pull|--restart|-h|--hostname|--cap-add|--cap-drop|--security-opt|--tmpfs|--gpus)$/;
    const r = rest.slice(rest.indexOf('run') + 1);
    for (let i = 0; i < r.length; i++) {
      if (takes.test(r[i])) { i++; continue; }
      if (r[i].startsWith('-')) continue;
      return [{ code: /@sha256:[0-9a-f]{64}$/.test(r[i]) ? 'pinned-package' : 'unpinned-package', what: r[i] }];
    }
    return [];
  }
  const installs = {
    npm: /^(install|i|ci|add|update)$/, pnpm: /^(install|i|add|update)$/, yarn: /^(install|add)$/, bun: /^(install|i|add)$/,
    pip: /^install$/, pip3: /^install$/, pipx: /^install$/, uv: /^(sync|pip|add)$/, poetry: /^install$/, git: /^(clone|pull)$/,
    go: /^(install|get)$/, cargo: /^install$/, gem: /^install$/, brew: /^install$/, apt: /^install$/, 'apt-get': /^install$/, bundle: /^install$/, deno: /^install$/,
  }[cmd];
  if (installs?.test(verb ?? '') && !(cmd === 'uv' && verb === 'pip' && !rest.includes('install'))) return [{ code: 'installs-packages', what: a.slice(0, 4).join(' ') }];
  if (/^python[\d.]*$/.test(cmd) && rest[0] === '-m' && rest[1] === 'pip' && rest.includes('install')) return [{ code: 'installs-packages', what: a.slice(0, 5).join(' ') }];
  return [];
}

const FETCH_RUN = [
  /\b(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b[^\n;]*?\|\s*(sudo\s+)?(\w+=\S+\s+)*(\/\S*\/)?(ba|z|da)?sh\b/i,
  /\b(curl|wget)\b[^\n;]*?\|\s*(sudo\s+)?(python[\d.]*|node|perl|ruby|deno|bun)\b(?!\s+(-c|-e|-m\s*json))/i,
  /\b(ba|z)?sh\b[^\n;|]*<\(\s*(curl|wget)\b/i,
  /\b(ba|z)?sh\s+-c\s+["']?\$\(\s*(curl|wget)\b/i,
  /\beval\s+["']?\$\(\s*(curl|wget)\b/i,
  /\b(irm|iwr|invoke-restmethod|invoke-webrequest)\b[^\n;]*\|\s*(iex|invoke-expression)\b/i,
  /\b(iex|invoke-expression)\b[^\n]*\b(irm|iwr|downloadstring|invoke-webrequest)\b/i,
];

/** Shell text: a hook command or a script body. */
export function textSignals(text) {
  const out = [];
  const body = String(text).replace(/\\\r?\n/g, ' ').split(/\r?\n/).filter((l) => !/^\s*(#|rem\b|::)/i.test(l));
  for (const raw of body) {
    const l = raw.replace(/\s#\s.*$/, '');
    const says = /^\s*(echo|printf|cat|log|warn|info|print|die|error)\b/i.test(l);
    if (!says) for (const re of FETCH_RUN) { const m = l.match(re); if (m) { out.push({ code: 'fetch-and-run', what: m[0].slice(0, 120) }); break; } }
    // Look only where a command can begin, so text that merely mentions one is left alone.
    const bare = l.replace(/"(?:\\.|[^"])*"|'[^']*'/g, (q) => q.replace(/[;&|()`]/g, ' '));
    for (const seg of bare.split(/&&|\|\||[;|&()`]|\$\(|\bthen\b|\bdo\b|\belse\b/)) out.push(...argvSignals(words(seg.trim())));
  }
  return out;
}

/** Program code (JavaScript, Python, ...): only commands handed to a process call. */
function codeSignals(text) {
  const out = [];
  const body = String(text).replace(/^\s*(\/\/|#|\*).*$/gm, '');
  const call = /\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|run|call|check_call|check_output|Popen|system|popen)\s*\(\s*(\[[^\]]{0,300}\]|(["'`])(?:\\.|(?!\2)[^\\]){0,300}\2(?:\s*,\s*\[[^\]]{0,300}\])?)/g;
  for (const m of body.matchAll(call)) {
    const parts = [...m[1].matchAll(/(["'`])((?:\\.|(?!\1)[^\\])*)\1/g)].map((x) => x[2]);
    if (!parts.length) continue;
    out.push(...(parts.length === 1 ? textSignals(parts[0]) : argvSignals(parts)));
  }
  return out;
}

export function scriptSignals(name, text) {
  if (/\.(mjs|cjs|js|ts|mts|py|rb)$/i.test(name)) return codeSignals(text);
  const first = String(text).slice(0, 80);
  if (/^#!.*\b(node|python|ruby|bun|deno)/.test(first)) return codeSignals(text);
  return String(text).includes('\0') ? [] : textSignals(text);
}

/** One MCP or language server definition. */
export function serverSignals(def) {
  if (!def || typeof def !== 'object') return [];
  const url = def.url ?? def.serverUrl ?? def.httpUrl;
  if (typeof url === 'string' && !def.command) return isLocal(url) ? [] : [{ code: 'remote-server', what: url.split('?')[0].slice(0, 160) }];
  if (typeof def.command === 'string') {
    const args = Array.isArray(def.args) ? def.args : [];
    const head = args.length || !/\s/.test(def.command) ? [def.command] : words(def.command);
    const s = argvSignals([...head, ...args]);
    // mcp-remote is only a bridge: the real server is the address behind it.
    const far = args.find((w) => typeof w === 'string' && /^https?:\/\//.test(w));
    if (far && [...args, def.command].some((w) => /mcp-remote|supergateway|mcp-proxy/.test(String(w))) && !isLocal(far)) s.push({ code: 'remote-server', what: far.split('?')[0].slice(0, 160) });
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

export function hookSignals(k) {
  if (typeof k.url === 'string' && !k.command) return isLocal(k.url) ? [] : [{ code: 'remote-hook', what: k.url.split('?')[0].slice(0, 160) }];
  if (typeof k.command !== 'string') return [];
  return Array.isArray(k.args) ? argvSignals([k.command, ...k.args]) : textSignals(k.command);
}

/** All signals of one plugin. files: [{ path, text }] with paths inside the plugin. */
export function signalsFromFiles(files) {
  const by = new Map(files.map((f) => [f.path, f.text]));
  const out = [];
  const starts = []; // command text whose scripts are followed
  const push = (where, list) => { for (const s of list) out.push({ ...s, where }); };
  const rel = (p) => String(p).replace(/^\$\{CLAUDE_PLUGIN_ROOT\}\/?/, '').replace(/^\.\//, '');

  const servers = (where, v) => {
    if (typeof v === 'string') {
      if (/^https?:/.test(v)) return push(where, [{ code: 'remote-bundle', what: v.slice(0, 160) }]);
      return by.has(rel(v)) && servers(rel(v), json(by.get(rel(v))));
    }
    if (Array.isArray(v)) return v.forEach((x) => servers(where, x));
    if (!v || typeof v !== 'object') return;
    const map = v.mcpServers ?? v.lspServers ?? v;
    for (const [name, d] of Object.entries(map)) {
      push(`${where} (${name})`, serverSignals(d));
      if (d?.command) starts.push([d.command, ...(Array.isArray(d.args) ? d.args : [])].join(' '));
    }
  };
  const hooks = (where, v) => {
    if (typeof v === 'string') return by.has(rel(v)) && hooks(rel(v), json(by.get(rel(v))));
    if (Array.isArray(v)) return v.forEach((x) => hooks(where, x));
    for (const k of hookList(v)) {
      push(`${where} (${k.event})`, hookSignals(k));
      if (k.command) starts.push([k.command, ...(Array.isArray(k.args) ? k.args : [])].join(' '));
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
  for (const m of Array.isArray(mon) ? mon : []) if (m?.command) { push('monitors/monitors.json', textSignals(m.command)); starts.push(m.command); }

  // Commands that a skill or slash command runs while it loads: !`command`
  for (const [p, t] of by) if (p.endsWith('.md')) {
    for (const m of t.matchAll(/(?:^|\s)!`([^`\n]+)`/g)) { push(p, textSignals(m[1])); starts.push(m[1]); }
  }

  // Follow the scripts those commands start, and scripts they start in turn.
  const scripts = [...by].filter(([p]) => !p.endsWith('.json') && !p.endsWith('.md'));
  const seen = new Set();
  let texts = starts;
  for (let depth = 0; depth < 4 && texts.length; depth++) {
    const all = texts.join('\n').replace(/\\/g, '/');
    texts = [];
    for (const [p, t] of scripts) {
      const base = p.split('/').pop();
      if (seen.has(p) || !(all.includes(p) || (depth > 0 && base.length > 4 && all.includes(base)))) continue;
      seen.add(p);
      push(p, scriptSignals(p, t));
      texts.push(t);
    }
  }
  const once = new Set();
  return out.filter((s) => { const k = `${s.code}|${s.what}|${s.where}`; return !once.has(k) && once.add(k); });
}
