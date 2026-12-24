/*
 * Lists what coding agents load on this computer: plugins, skills, hooks and
 * MCP servers. Reads settings files only.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hookList } from './signals.mjs';

const json = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; } };
const isDir = (d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } };
const list = (d) => { try { return fs.readdirSync(d); } catch { return []; } };

/** "owner/name" for a GitHub source, or the address itself. */
export function repoName(s) {
  if (!s) return null;
  if (typeof s === 'object') s = s.repo ?? s.url;
  if (typeof s !== 'string') return null;
  const m = s.trim().match(/^(?:(?:git\+)?https?:\/\/|git@|ssh:\/\/git@)?(?:[^@/]+@)?(?:www\.)?github\.com[/:]([\w-]+)\/([\w.-]+?)(?:\.git)?\/?$/) ?? s.trim().match(/^([\w-]+)\/([\w.-]+?)(?:\.git)?$/);
  return m ? `${m[1]}/${m[2]}` : s;
}
const folder = (p) => path.posix.normalize(String(p || '.').replace(/\\/g, '/')).replace(/^\.(\/|$)|\/+$/g, '');

/** Where a plugin came from, as its marketplace says. */
function origin(marketplace, name, install) {
  const m = marketplace?.manifest;
  const entry = m?.plugins?.find?.((p) => p?.name === name);
  const relative = install.entryDeclarations?.relativeSource ?? (typeof entry?.source === 'string' ? entry.source : null);
  if (relative !== null && relative !== undefined) {
    const root = m?.metadata?.pluginRoot;
    const p = !relative.startsWith('.') && typeof root === 'string' ? `${root}/${relative}` : relative;
    return { repo: repoName(marketplace?.source), path: folder(p), clone: marketplace?.location, entry };
  }
  if (entry?.source && typeof entry.source === 'object') return { repo: repoName(entry.source), path: folder(entry.source.path), entry };
  return { repo: null, path: '', entry };
}

export function inventory({ home = os.homedir(), project = process.cwd(), env = process.env } = {}) {
  const items = [];
  const problems = [];
  const config = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const plugins = path.join(config, 'plugins');
  const settingsFiles = [
    ['user', path.join(config, 'settings.json')],
    ['project', path.join(project, '.claude', 'settings.json')],
    ['project, local', path.join(project, '.claude', 'settings.local.json')],
    ['managed', process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode/managed-settings.json'
      : process.platform === 'win32' ? 'C:\\Program Files\\ClaudeCode\\managed-settings.json' : '/etc/claude-code/managed-settings.json'],
  ].filter(([, f], i, all) => all.findIndex((x) => x[1] === f) === i);
  const settings = settingsFiles.map(([scope, file]) => {
    const value = json(file);
    if (!value && fs.existsSync(file)) problems.push(`${file} could not be read`);
    return { scope, file, value: value ?? {} };
  });
  const enabled = Object.assign({}, ...settings.map((s) => s.value.enabledPlugins ?? {}));

  // Plugins
  const known = json(path.join(plugins, 'known_marketplaces.json')) ?? {};
  const marketplaces = {};
  for (const [name, m] of Object.entries(known)) {
    const location = m?.installLocation;
    const manifest = location && (json(path.join(location, '.claude-plugin', 'marketplace.json')) ?? json(location));
    marketplaces[name] = { source: m?.source, location, manifest };
  }
  // A marketplace list can carry hooks and servers of its own, so an edited list matters as much as an edited plugin.
  for (const [name, m] of Object.entries(marketplaces)) {
    const at = { github: 1, git: 1 }[m.source?.source] && path.join(m.location ?? '', String(m.source.path ?? '.claude-plugin/marketplace.json'));
    if (at && fs.existsSync(at)) items.push({ kind: 'marketplace', agent: 'Claude Code', id: name, clone: m.location, from: at, repo: repoName(m.source), path: '', enabled: true });
  }
  const registry = path.join(plugins, 'installed_plugins.json');
  const installed = json(registry);
  if (!installed && fs.existsSync(registry)) problems.push(`${registry} could not be read`);
  for (const [id, value] of Object.entries(installed?.plugins ?? {})) {
    const at = id.lastIndexOf('@');
    const [name, market] = at > 0 ? [id.slice(0, at), id.slice(at + 1)] : [id, ''];
    const seen = new Set();
    for (const i of Array.isArray(value) ? value : [value]) {
      if (typeof i?.installPath !== 'string') { problems.push(`${registry}: the entry of ${id} is damaged`); continue; }
      if ( seen.has(i.installPath)) continue;
      seen.add(i.installPath);
      items.push({
        kind: 'plugin', agent: 'Claude Code', id, name, dir: i.installPath, version: i.version, commit: typeof i.gitCommitSha === 'string' ? i.gitCommitSha.toLowerCase() : undefined,
        scope: i.scope, enabled: enabled[id] !== false, ...origin(marketplaces[market], name, i),
      });
    }
  }

  // Skills copied straight into an agent's folder. A folder with a plugin manifest loads as a plugin.
  const skillFolders = [
    ['Claude Code', path.join(config, 'skills')], ['Claude Code', path.join(project, '.claude', 'skills')],
    ['Codex', path.join(env.CODEX_HOME || path.join(home, '.codex'), 'skills')], ['Codex and others', path.join(home, '.agents', 'skills')],
    ['Codex and others', path.join(project, '.agents', 'skills')], ['Cursor', path.join(home, '.cursor', 'skills')], ['Gemini CLI', path.join(home, '.gemini', 'skills')],
  ];
  const seenDirs = new Set();
  for (const [agent, dir] of skillFolders) {
    for (const n of list(dir)) {
      const d = path.join(dir, n);
      let real; try { real = fs.realpathSync(d); } catch { continue; }
      if (n.startsWith('.') || !isDir(d) || seenDirs.has(real)) continue;
      const plugin = fs.existsSync(path.join(d, '.claude-plugin', 'plugin.json'));
      if (!plugin && !fs.existsSync(path.join(d, 'SKILL.md'))) continue;
      seenDirs.add(real);
      items.push({ kind: plugin ? 'plugin' : 'skill', agent, id: n, name: n, dir: real, loose: true, enabled: true });
    }
  }
  const ext = path.join(home, '.gemini', 'extensions');
  for (const n of list(ext)) {
    const d = path.join(ext, n);
    if (!fs.existsSync(path.join(d, 'gemini-extension.json'))) continue;
    const meta = json(path.join(d, '.gemini-extension-install.json'));
    items.push({ kind: 'plugin', agent: 'Gemini CLI', id: n, name: n, dir: d, git: true, enabled: true, repo: repoName(meta?.source), path: '', ignore: ['.gemini-extension-install.json'] });
  }

  // Hooks in settings
  for (const s of settings) {
    for (const h of hookList(s.value.hooks ?? {})) items.push({ kind: 'hook', agent: 'Claude Code', id: `${h.event}: ${String(h.command ?? h.url ?? h.type).slice(0, 80)}`, def: h, scope: s.scope, from: s.file, enabled: true });
    const line = s.value.statusLine;
    if (line?.command) items.push({ kind: 'hook', agent: 'Claude Code', id: `statusLine: ${line.command.slice(0, 80)}`, def: { event: 'statusLine', ...line }, scope: s.scope, from: s.file, enabled: true });
  }

  // MCP servers
  const servers = (agent, scope, from, map) => {
    for (const [name, def] of Object.entries(map ?? {})) if (def && typeof def === 'object') items.push({ kind: 'mcp', agent, id: name, def, scope, from, enabled: def.disabled !== true });
  };
  const dot = env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(home, '.claude.json');
  const state = json(dot) ?? {};
  servers('Claude Code', 'user', dot, state.mcpServers);
  servers('Claude Code', 'this project', dot, state.projects?.[project]?.mcpServers);
  servers('Claude Code', 'project', path.join(project, '.mcp.json'), json(path.join(project, '.mcp.json'))?.mcpServers);
  servers('Cursor', 'user', path.join(home, '.cursor', 'mcp.json'), json(path.join(home, '.cursor', 'mcp.json'))?.mcpServers);
  servers('Cursor', 'project', path.join(project, '.cursor', 'mcp.json'), json(path.join(project, '.cursor', 'mcp.json'))?.mcpServers);
  servers('Gemini CLI', 'user', path.join(home, '.gemini', 'settings.json'), json(path.join(home, '.gemini', 'settings.json'))?.mcpServers);
  const codex = path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml');
  if (fs.existsSync(codex)) servers('Codex', 'user', codex, codexServers(fs.readFileSync(codex, 'utf8')));
  return { items, problems, config };
}

/** Just enough TOML to read [mcp_servers.<name>] with its command, args and url. */
function codexServers(text) {
  const out = {};
  let cur = null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i].match(/^\s*\[(.+)\]\s*$/);
    if (head) { const m = head[1].match(/^mcp_servers\.(?:"([^"]+)"|([\w-]+))$/); cur = m ? (out[m[1] ?? m[2]] = {}) : null; continue; }
    const kv = cur && lines[i].match(/^\s*(command|url|args)\s*=\s*(.*)$/);
    if (!kv) continue;
    let v = kv[2];
    while (kv[1] === 'args' && !v.includes(']') && i + 1 < lines.length) v += lines[++i];
    const strings = [...v.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'/g)].map((m) => m[2] ?? m[1].replace(/\\(["\\])/g, '$1'));
    cur[kv[1]] = kv[1] === 'args' ? strings : strings[0];
  }
  return out;
}
