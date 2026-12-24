/*
 * Decides whether a change in an external repository affects a plugin, and
 * describes what is different in what the plugin can do.
 *
 * Pure functions, no Node APIs and nothing is executed. A snapshot is
 *   { files: { [path]: { id, mode } }, read(path) -> string | null }
 * where read returns null for anything that is not readable text.
 *
 * The rule that settles every doubt: when unsure, it matters. A change is only
 * called irrelevant when no rule below can connect the file to the plugin.
 */

const SYMLINK = '120000';
const SUBMODULE = '160000';

const dirname = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const basename = (p) => p.slice(p.lastIndexOf('/') + 1);
const join = (dir, rel) => {
  const out = dir ? dir.split('/') : [];
  for (const part of rel.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!out.length) return null; // leaves the repository
      out.pop();
    } else out.push(part);
  }
  return out.join('/');
};
const cleanFolder = (p) => join('', p ?? '.') ?? '';
const inside = (p, folder) => !folder || p === folder || p.startsWith(folder + '/');
const relTo = (p, folder) => (folder ? p.slice(folder.length + 1) : p);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
const stringify = (v) => {
  try {
    return JSON.stringify(v, null, 1) ?? '';
  } catch {
    return ''; // nested too deeply
  }
};
const listOf = (v) => (Array.isArray(v) ? v : []);
const uniq = (list) => [...new Set(list)];

/** Mentions of a name that is not part of a longer name or path segment. */
const mentions = (text, name) =>
  new RegExp(`(?<![\\w-])${escapeRe(name)}(?![\\w-]|\\.\\w)`, 'i').test(text);

/** The words of a text, for looking up file names. Everything a path can hold stays together. */
function wordsOf(text) {
  const words = new Set();
  for (const [w] of text.toLowerCase().matchAll(/[\p{L}\p{N}_.@+~-]+/gu)) {
    words.add(w);
    if (w.endsWith('.')) words.add(w.slice(0, -1));
  }
  return words;
}
const PLAIN_NAME = /^[\p{L}\p{N}_.@+~-]+$/u;

/** Text as a program would see it: JSON escapes and %20 resolved, and very long
 * lines (minified code) cut so that no pattern can run away. */
function readable(file, text) {
  let out = text;
  if (/\.json$/i.test(file) && text.includes('\\u')) out += '\n' + stringify(parse(text) ?? '');
  if (/%[0-9a-f]{2}/i.test(text)) out += '\n' + text.replace(/(?:%[0-9a-f]{2})+/gi, (m) => { try { return decodeURIComponent(m); } catch { return m; } });
  if (/\\[\w.]/.test(text) && /\w\\\w|\.\.\\/.test(text)) out += '\n' + text.replace(/\\+/g, '/'); // Windows paths
  // The pieces overlap, so that no path is cut in two.
  return out.replace(/[^\n]{1000}/g, (m) => `${m}\n${m.slice(-300)}`);
}

// Files nobody loads or runs: they describe or test the project.
const isProse = (p) => !basename(p).includes('.') || /\.(md|mdx|markdown|txt|rst|adoc)$/i.test(p);
const isReadme = (p) => /^readme/i.test(basename(p)) && isProse(p);
const isDocOrCi = (p) =>
  isReadme(p) || (/^(changelog|changes|history)([._-]|$)/i.test(basename(p)) && isProse(p)) || /(^|\/)\.github\//.test(p);
/** In the plugin's folder only the ones at its root: commands/readme.md is a command. */
const isOwnDoc = (rel) => /^\.github\//.test(rel) || (!rel.includes('/') && isDocOrCi(rel));
const isLicence = (p) => /(licen[cs]e|copying|copyright|^notice|^eula|^terms\b)/i.test(basename(p)) && !/\.(m?js|cjs|ts|py|rb|sh|json|ya?ml|toml)$/i.test(p);
const licenceHome = (p) => dirname(p).replace(/(^|\/)licen[cs]es$/i, '');
const isTest = (p) => /(^|\/)(tests?|__tests__)\/|[._-](test|spec)\.\w+$/i.test(p);
/** What a rule that covers the whole repository leaves out, unless the plugin names it. */
const isAside = (p) => isDocOrCi(p) || isTest(p);


// Names so common that a mention almost always means the user's own file. Only a
// path that resolves to the file counts for these.
const GENERIC = new Set(
  ('readme.md changelog.md license license.md contributing.md security.md claude.md agents.md gemini.md skill.md ' +
    'package.json package-lock.json tsconfig.json pyproject.toml setup.py setup.cfg requirements.txt cargo.toml go.mod ' +
    'makefile dockerfile .gitignore .env index.js index.ts index.html index.md main.py main.js __init__.py config.json ' +
    'settings.json plugin.json marketplace.json hooks.json .mcp.json ci.yml').split(' ')
);

// Words next to a link that make it more than "this is where the project lives".
const FETCHES =
  /\b(clone|curl|wget|fetch|download|install|npx|bunx|uvx|uv|pipx?|npm|pnpm|yarn|docker|podman|cargo|go get|submodule|run|follow|read|load|see|consult|refer|guide|guidelines|rules|schema|template|instructions|docs|documentation|check|visit|open|latest|copy|use|using|from)\b|git\+|ghcr\.io/i;

// Code that can go online or fetch a repository. The address may be put together
// from pieces, so no search of the text can prove that it leads elsewhere.
const ONLINE =
  /\b(urllib\d?|urlopen|httpx|aiohttp|http\.client|ftplib|pycurl|XMLHttpRequest|axios|undici|node-fetch|WebSocket|Net::HTTP|open-uri|HTTParty|Faraday|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|WebClient)\b|\b(import|from)\s+(requests|socket)\b|\brequests\.\w+\s*\(|["'](got|https?-proxy|ky|superagent|request|needle)["']|\/dev\/tcp\/|\bfetch\s*\(|\bhttps?\.(get|request)\b|(?:require\(|from |import )\s*["'](?:node:)?https?["']|\b(curl|wget|aria2c)\b[ "',[\]]+\S|\bgh\b[ "',[\]]+(api|repo|release|gist|extension)|(?<![.\w/-])git["', ]+(?:-\S+["', ]+(?:[^\s"',-]\S*["', ]+)?){0,4}(clone|fetch|pull|archive|submodule|remote|ls-remote)\b|raw\.githubusercontent|api\.github|jsdelivr|unpkg|codeload/i;
const COMMON_DIR = /^(src|lib|test|tests|docs?|dist|build|out|bin|scripts|node_modules|public|assets|app|components|examples?|skills|commands|agents|hooks|plugins)$/i;
const HARMLESS_BINARY = /\.(png|jpe?g|gif|webp|avif|ico|icns|bmp|pdf|woff2?|ttf|otf|eot|mp[34]|m4a|wav|ogg|webm|mov)$/i;
const isCode = (p) => /\.(sh|bash|zsh|fish|mjs|cjs|mts|cts|jsx?|tsx?|py|pyw|rb|pl|php|lua|go|rs|ps1|bat|cmd|json|toml|ya?ml)$/i.test(p) || /(^|\/)bin\//.test(p) || !basename(p).includes('.');

// Code that puts together the commands it runs: what those are, nobody can tell.
const PUBLIC_HOST = /(^|\.)(github\.com|githubusercontent\.com|gitlab\.com|npmjs\.(com|org)|pypi\.org|shields\.io|claude\.com|anthropic\.com|sigistry\.com)$/;
const BUILT = /\beval\s*(?:\((?!\?)|["'$`])|\beval\s+\w+\s*$|\bexec\s*\(|\bFunction\s*\(|base64\s+(-d|-D|--decode)|b64decode|\batob\s*\(|\$\{\w+\}[a-z]+\s+["'$-]/m;

// Commands in a README that people are told to run.
const COMMAND = /(?<![\w-])(curl|wget|git|npx|bunx|uvx|uv|pipx?|pip3|npm|pnpm|yarn|cargo|go|brew|gem|docker|podman|make|bash|sh|zsh|sudo|claude|\/plugin|export|rm|source|chmod|python3?|node|powershell|iwr|irm)\s+\S/i;

/** What a README has people run (programs, packages, addresses) and its licence lines. */
function actsOn(text) {
  const out = new Set();
  const lines = (text ?? '').split('\n');
  lines.forEach((l, i) => {
    const bare = (x) => x.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[\s*\]\([^)]*\)/g, '').replace(/\]\([^)]*\)/g, ' ').replace(/<[^>]*>/g, ' ').replace(/\W+/g, ' ').trim();
    if (!/licen[cs]e/i.test(bare(l))) return;
    for (const x of [l, ...(/^#/.test(l) ? lines.slice(i + 1).filter((y) => y.trim()).slice(0, 1) : [])]) if (bare(x)) out.add(`licence: ${bare(x)}`);
  });
  const code = [...(text ?? '').matchAll(/```[^\n]*\n([\s\S]*?)```|~~~[^\n]*\n([\s\S]*?)~~~|`([^`\n]+)`|^(?: {4}|\t)(.+)$/gm)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4]).join('\n');
  for (const part of code.split(/\n|\|\|?|&&|;/)) {
    const risky = part.match(/--?[\w-]*(skip|danger|force|yes|allow|upload|trust|insecure)[\w-]*/gi) ?? [];
    risky.forEach((w) => out.add(w));
    for (const m of part.matchAll(/"(?:url|command|allow|args)"\s*:.*/g)) out.add(m[0]);
    const words = part.trim().replace(/^[$>]\s*/, '').split(/\s+/).filter((w) => w && !w.startsWith('-'));
    if (!COMMAND.test(part)) continue;
    const at = words.findIndex((w) => /^(install|add|i|export)$/.test(w));
    if (at >= 0 && !words.includes('skills')) words.slice(at + 1).filter((w) => !/^[\w-]+@[\w-]+$/.test(w)).forEach((w) => out.add(w));
    words.forEach((w, i) => {
      if (/^[\w-]+@[\w-]+$/.test(w)) out.add(w.replace(/^[^@]*/, '')); // another plugin of a known marketplace is no news
      else if (i === 0 || w.includes('/') || /^(install|add|npx|bunx|uvx|run|exec|clone|pull|tap|get|make|python3?|node|bash|sh|sudo)$/.test(words[i - 1])) out.add(w);
    });
  }
  for (const l of lines) if (/\b(download|install|get)\b/i.test(l)) for (const m of l.matchAll(/https?:\/\/[^\s)"'<>]+\.(zip|tgz|gz|exe|dmg|pkg|msi|sh|ps1|whl|deb|rpm)\b/gi)) out.add(m[0]);
  out.delete('');
  return out;
}

// ---------------------------------------------------------------------------
// Where the plugin lives
// ---------------------------------------------------------------------------

/** Folder of the plugin in a snapshot, following a move. */
export function locatePlugin(snap, path, name) {
  const folder = cleanFolder(path);
  const manifestAt = (dir) => (dir ? dir + '/' : '') + '.claude-plugin/plugin.json';
  const here = snap.files[manifestAt(folder)];
  if (here && (parse(snap.read(manifestAt(folder)) ?? '')?.name ?? name) === name) return { folder };
  const found = Object.keys(snap.files)
    .filter((p) => p === '.claude-plugin/plugin.json' || p.endsWith('/.claude-plugin/plugin.json'))
    .map((p) => ({ dir: dirname(dirname(p)), manifest: parse(snap.read(p) ?? '') }))
    .filter((c) => c.manifest?.name === name);
  if (found.length === 1) return { folder: found[0].dir, moved: true };
  if (found.length > 1) return { folder: null, problem: `the plugin now exists in ${found.length} folders` };
  return {
    folder: null,
    problem: here ? 'the plugin in this folder has a different name now' : 'the plugin is no longer in the repository',
  };
}

// ---------------------------------------------------------------------------
// Which files outside the folder the plugin uses
// ---------------------------------------------------------------------------

/** Programs and packages that the repository builds, with the files that go into them. */
function packagesIn(snap, folder, owner) {
  const out = [];
  for (const p of Object.keys(snap.files)) {
    if (folder && inside(p, folder)) continue;
    const base = basename(p);
    const names = [];
    if (/^(.*\.)?(dockerfile|containerfile)(\..*)?$|^(docker-)?compose[\w.-]*\.ya?ml$/i.test(base)) {
      const dir = dirname(p);
      const image = /compose/i.test(base) ? null : new RegExp(`(ghcr\\.io/|docker\\.io/|\\b(docker|podman|nerdctl|image)\\b[\\s\\S]{0,300}["'\\s])${escapeRe(owner)}/`, 'i');
      out.push({ manifest: p, names: image ? [] : [base], image, holds: (f) => inside(f, dir) && !isDocOrCi(f) && !isTest(f) });
      continue;
    }
    const text = /^(package\.json|pyproject\.toml|setup\.(py|cfg)|Cargo\.toml|go\.mod|composer\.json|deno\.json|jsr\.json|action\.ya?ml)$|\.(gemspec|csproj)$/.test(base)
      ? snap.read(p)
      : null;
    if (text === null) continue;
    if (/\.json$/.test(base)) {
      const j = parse(text) ?? {};
      if (typeof j.name === 'string') names.push(j.name);
      if (j.bin && typeof j.bin === 'object') names.push(...Object.keys(j.bin).slice(0, 200));
      else if (typeof j.bin === 'string' && typeof j.name === 'string') names.push(basename(j.name));
    } else if (base === 'go.mod') {
      const m = text.match(/^module\s+(\S+)/m);
      if (m) names.push(m[1], basename(m[1]));
      const root = dirname(p) ? dirname(p) + '/' : '';
      for (const f of Object.keys(snap.files)) if (f.startsWith(root + 'cmd/')) names.push(f.slice(root.length + 4).split('/')[0].replace(/\.go$/, ''));
    } else {
      for (const m of text.matchAll(/^[ \t]*(?:\w+\.)?name[ \t]*=[ \t]*["']?([\w@/.-]+)["']?[ \t]*$/gm)) names.push(m[1]);
      for (const m of text.matchAll(/\bname\s*=\s*["']([^"']+)["']/g)) names.push(m[1]);
      const scripts = text.match(/\[(?:project\.scripts|project\.gui-scripts|tool\.poetry\.scripts)\]([\s\S]*?)(?:\n\[|$)/);
      for (const m of scripts?.[1].matchAll(/^[ \t]*["']?([\w.-]+)["']?[ \t]*=/gm) ?? []) names.push(m[1]);
      for (const m of text.matchAll(/(?:^[ \t]*|["'])([\w.-]+)[ \t]*=[ \t]*["']?[\w.]+:[\w.]+/gm)) names.push(m[1]);
      if (base === 'Cargo.toml') for (const f of Object.keys(snap.files)) if (inside(f, dirname(p))) names.push(...(relTo(f, dirname(p)).match(/^src\/bin\/([\w-]+)/)?.slice(1) ?? []));
    }
    const dir = dirname(p);
    const src = (dir ? dir + '/' : '') + 'src/';
    const python = /^(pyproject\.toml|setup\.)/.test(base);
    const hasSrc = python && Object.keys(snap.files).some((f) => f.startsWith(src));
    // Python "src layout" says exactly what is packaged. Anywhere else, all of it could be.
    const holds = (f) => {
      if (!inside(f, dir) || isDocOrCi(f)) return false;
      if (isTest(f)) return text.includes(relTo(f, dir));
      if (!hasSrc) return true;
      return (
        f.startsWith(src) ||
        /^(pyproject\.toml|setup\.(py|cfg)|MANIFEST\.in|requirements[\w.-]*\.txt|uv\.lock|poetry\.lock)$/.test(relTo(f, dir)) ||
        text.includes(relTo(f, dir)) ||
        (dirname(relTo(f, dir)) && new RegExp(`["'/]${escapeRe(relTo(f, dir).split('/')[0])}["'/]`).test(text))
      );
    };
    const all = uniq(names.flatMap((n) => [n, n.replace(/-/g, '_')])).filter((n) => n.length > 1);
    if (all.length) out.push({ manifest: p, names: all, holds });
  }
  return out;
}

const LABELS = ['homepage', 'repository', 'bugs', 'author', 'name', '$schema', 'supportUrl', 'documentationUrl', 'privacyPolicyUrl', 'termsOfServiceUrl'];

/** Text without the "where this project lives" fields and install lines: they are labels, not use. */
function activeText(rel, text) {
  if (/(^|\/)\.[\w-]+-plugin\/plugin\.json$|^plugin\.json$/.test(rel)) {
    const j = parse(text);
    if (!j || typeof j !== 'object') return text;
    return stringify(Object.fromEntries(Object.entries(j).filter(([k]) => !LABELS.includes(k))));
  }
  return isProse(rel) ? text.replace(/(?:\/|\bclaude )?\bplugins? (marketplace add|install)\s+[^\s`]+/g, '') : text;
}

/**
 * Returns why(path) -> reason or null for files outside the plugin folder,
 * following references from file to file.
 */
export function outsideUse(snap, folder, { name, repo }) {
  const paths = Object.keys(snap.files);
  const outside = folder ? paths.filter((p) => !inside(p, folder)) : [];
  const own = paths.filter((p) => inside(p, folder));
  const ownNames = new Set(own.map((p) => basename(p).toLowerCase()));
  const used = new Map();
  const broad = []; // [test(path), reason]
  if (!outside.length) return () => null;

  const manifest = parse(snap.read((folder ? folder + '/' : '') + '.claude-plugin/plugin.json') ?? '') ?? {};
  const slugs = uniq(
    [repo, manifest.repository?.url ?? manifest.repository, manifest.homepage]
      .map((s) => String(s ?? '').match(/(?:^|github\.com[/:])([\w.-]+\/[\w.-]+?)(?:\.git)?(?:[/#?].*)?$/)?.[1])
      .filter(Boolean)
  );
  const hosts = uniq(
    [manifest.homepage, ...paths.filter((p) => basename(p) === 'CNAME').map((p) => `https://${(snap.read(p) ?? '').trim()}`)]
      .map((u) => String(u ?? '').match(/^https?:\/\/(?:www\.)?([\w.-]+\.[a-z]{2,})/i)?.[1]?.toLowerCase())
      .filter((h) => h && !/(^|\.)(github\.com|gitlab\.com|npmjs\.com|pypi\.org)$/.test(h))
  );
  const related = uniq([...repo.split('/'), name].map((w) => w.toLowerCase().replace(/[^a-z0-9]/g, ''))).filter((w) => w.length > 3);
  const packages = packagesIn(snap, folder, repo.split('/')[0]);
  // What the other plugins of the repository are called, and what they offer.
  const offers = (dir) => paths.filter((p) => inside(p, dir) && /^(skills|commands|agents)\//.test(relTo(p, dir)) && !inside(p, folder));
  const offered = (p, dir) => relTo(p, dir).match(/^skills\/(?:.+\/)?([^/]+)\/SKILL\.md$|^(?:commands|agents)\/(?:.+\/)?([^/]+)\.md$/)?.slice(1).find(Boolean);
  const ownOffers = new Set(own.map((p) => offered(p, folder)).filter(Boolean));
  const found = outside
    .filter((p) => /(^|\/)\.claude-plugin\/plugin\.json$/.test(p))
    .map((p) => ({ dir: dirname(dirname(p)), name: parse(snap.read(p) ?? '')?.name }));
  for (const e of listOf(parse(snap.read('.claude-plugin/marketplace.json') ?? '')?.plugins))
    if (typeof e?.source === 'string' && e.source.startsWith('.')) found.push({ dir: join('', e.source) ?? '', name: e.name });
  const siblings = found
    .filter((x) => typeof x.name === 'string' && x.name !== name && x.dir !== folder)
    .map((x) => {
      const files = offers(x.dir);
      const titles = files.map((p) => (/\.md$/.test(p) ? snap.read(p)?.match(/^---\n(?:.*\n)*?name:[ \t]*["']?([\w-]+)/)?.[1] : null));
      return { ...x, files, parts: uniq([...files.map((p) => offered(p, x.dir)), ...titles]).filter((n) => n && n.length > 1 && !ownOffers.has(n)) };
    });

  const index = outside.map((p) => {
    const low = p.toLowerCase();
    const stem = low.replace(/\.\w+$/, '');
    return { p, low, base: basename(low), stem, dotted: stem.replace(/\//g, '.'), module: stem.replace(/^(.*\/)?src\//, '').replace(/\//g, '.') };
  });
  // Looked up by the words of a text, so that a large repository stays quick.
  const byWord = new Map();
  const oddNames = [];
  for (const x of index) {
    const keys = uniq([x.base, basename(x.stem), x.dotted, x.module]).filter(Boolean);
    if (!PLAIN_NAME.test(x.base)) oddNames.push(x);
    for (const k of keys) byWord.has(k) ? byWord.get(k).push(x) : byWord.set(k, [x]);
  }
  const inDir = new Map();
  for (const p of outside)
    for (let d = dirname(p); d; d = dirname(d)) inDir.has(d) ? inDir.get(d).push(p) : inDir.set(d, [p]);
  const spread = new Set();
  const byStem = new Map(index.map((x) => [x.stem, x.p]));
  const queue = [];
  const push = broad.push.bind(broad);
  const reasons = new Set();
  broad.push = (row) => (reasons.has(row[1]) ? 0 : (reasons.add(row[1]), push(row)));
  const use = (p, reason) => {
    if (used.has(p) || !snap.files[p]) return;
    used.set(p, reason);
    queue.push(p);
    // Code usually loads its neighbours in ways no pattern catches (imports, globs).
    const dir = dirname(p);
    if (dir && !spread.has(dir) && !/\.(md|txt|png|jpe?g|svg|gif|webp)$/i.test(p) && spread.add(dir))
      for (const q of inDir.get(dir)) if (!isTest(q) && !isReadme(q)) use(q, reason.startsWith('part of') ? reason : `sits next to ${p}, which the plugin uses`);
  };
  const useTree = (target, reason, hops = 0) => {
    // A folder on the way may itself be a link.
    const parts = target.split('/');
    for (let i = 1; i <= parts.length && hops < 10; i++) {
      const at = parts.slice(0, i).join('/');
      if (snap.files[at]?.mode === SUBMODULE) return use(at, reason);
      if (snap.files[at]?.mode !== SYMLINK) continue;
      use(at, reason);
      const next = join(dirname(at), [(snap.read(at) ?? '').trim(), ...parts.slice(i)].join('/'));
      if (next !== null && !inside(next, folder)) useTree(next, reason, hops + 1);
      return;
    }
    if (snap.files[target]) return use(target, reason);
    if (target === '') broad.push([(p) => !isDocOrCi(p) && !isTest(p), reason]);
    else if (inDir.has(target)) for (const p of inDir.get(target)) use(p, reason);
    else {
      // "../../util" for util.js, and "./x.js" for x.ts
      const low = target.toLowerCase();
      const hit = byStem.get(low) ?? byStem.get(low.replace(/\.\w+$/, ''));
      if (hit) use(hit, reason);
    }
  };

  const ownDirs = new Set(own.map((p) => dirname(relTo(p, folder)).toLowerCase()));

  /** The file's path, its folder, or its distinctive name, written anywhere in the text. */
  const scanWords = (file, text, from, isManifest, readme) => {
    if (readme) {
      for (const m of text.matchAll(/^\s*(?:[$>]\s*)?\.\/([\w./-]+)/gm)) use(m[1], from); // after a clone
      for (const m of text.matchAll(/\]\((\.\.\/[^)#?\s]+)/g)) {
        const target = join(dirname(file), m[1]);
        if (target && !inside(target, folder) && !isAside(target) && !isLicence(target)) use(target, from);
      }
    }
    const lower = text.toLowerCase();
    const words = wordsOf(text);
    const local = inside(file, folder);
    const has = (n) => (PLAIN_NAME.test(n) ? words.has(n) : lower.includes(n));
    if (/\bmake\s+\w/.test(text)) for (const { p, base } of index) if (base === 'makefile') use(p, `${file} runs make`);
    for (const m of text.matchAll(/^[ \t]*from[ \t]+(\.+)([\w.]*)[ \t]+import/gm)) {
      const up = '../'.repeat(m[1].length - 1);
      const target = join(dirname(file), up + m[2].replace(/\./g, '/'));
      if (target && !inside(target, folder)) useTree(target, `${file} imports it`);
    }
    const lines = lower.split('\n');
    for (const token of new Set([...text.matchAll(/[\p{L}\p{N}_@.+~/-]+/gu)].map((m) => m[0]))) {
      if (!token.includes('/')) continue;
      if (!local && !isManifest) {
        const near = join(dirname(file), token.replace(/\.+$/, ''));
        if (near && snap.files[near] && (!isTest(near) || (isCode(file) && !isTest(file)))) use(near, `${file} refers to it`);
      }
      const dir = token.replace(/^(\.?\/)+|[/.]+$/g, '');
      const deep = dir.includes('/') || (/\/$/.test(token) && (!COMMON_DIR.test(dir) || lines.some((l) => l.includes(dir.toLowerCase() + '/') && /\brepo(sitory)?\b/.test(l))));
      if (!isManifest && deep && inDir.has(dir) && !ownDirs.has(dir.toLowerCase())) useTree(dir, `${file} points to the folder ${dir}`);
      if (/^\.\.?\//.test(token)) {
        const target = join(dirname(file), token);
        const hit = target && (snap.files[target] ? target : byStem.get(target.toLowerCase()) ?? byStem.get(target.toLowerCase().replace(/\.\w+$/, '')));
        if (hit && !inside(hit, folder) && (local || !isTest(hit) || (isCode(file) && !isTest(file)))) use(hit, `${file} loads it`);
      }
    }
    const candidates = new Set(oddNames);
    for (const w of words) for (const x of byWord.get(w) ?? []) candidates.add(x);
    for (const { p, low, base, stem, dotted, module } of candidates) {
      if (used.has(p) || ((isManifest || !local) && (isTest(p) || (isManifest && isDocOrCi(p))))) continue;
      const named = has(base);
      if (!named && !(stem && (has(basename(stem)) || words.has(dotted) || words.has(module)))) continue;
      // "scripts/x.sh" is the plugin's own file when it has one by that path.
      if (local && snap.files[`${folder}/${p}`]) continue;
      if (named && low.includes('/') && lower.includes(low)) use(p, from);
      else if (stem.includes('/') && stem.length > 6 && (words.has(dotted) || (module.includes('.') && words.has(module)) || lower.includes(stem))) use(p, from);
      else if (named && !GENERIC.has(base) && !ownNames.has(base)) use(p, from);
      else if (!local && dirname(file) !== '' && dirname(p) === dirname(file)) use(p, from);
      // "the AGENTS.md at the root of the repository" may be ours.
      else if (named && !low.includes('/') && local && !ownNames.has(base) && lines.some((l) => l.includes(base) && /\b(root|repo|repository)\b/.test(l))) use(p, from);
    }
  };

  /** Code that finds the repository by counting folders upwards. */
  const climbInCode = (file, text) => {
    const depth = inside(file, folder) ? relTo(file, folder).split('/').length - 1 : -1;
    const ups = [
      ...[...text.matchAll(/parents\[(\d+)\]/g)].map((m) => Number(m[1])),
      ...[...text.matchAll(/(?:\.parent\b){2,20}/g)].map((m) => m[0].length / 7 - 1),
      ...[...text.matchAll(/(?:dirname["']?\s*\(?\s*["']?(?:\$\()?\s*(?:os\.path\.|path\.)?){2,20}/g)].map((m) => m[0].split('dirname').length - 2),
    ];
    if (ups.some((n) => n > depth) || /show-toplevel[^\n]{0,20}\//.test(text)) useTree('', `${file} reaches the repository root`);
  };

  const scan = (file, raw, readme) => {
    const text = readable(file, activeText(folder && inside(file, folder) ? relTo(file, folder) : file, raw));
    const lines = text.split('\n');
    const from = `mentioned in ${file}`;

    const low = text.toLowerCase();
    // Packages first: a README saying "pip install x" is a real dependency.
    for (const pkg of packages) {
      if (pkg.hit) continue;
      const hit = pkg.hit = pkg.image?.test(text) || pkg.names.some((n) => {
        const e = escapeRe(n);
        const runs = n !== name && !readme ? null : new RegExp(
          `\\b(npx|bunx|uvx|uv|pipx?|pip3|npm|pnpm|yarn|cargo|go|brew|gem|docker|composer|deno|jsr|python3? -m|import|from|require|uses:)\\b[^\\n]*(?<![\\w-])${e}(?![\\w-])` +
            `|(^\\s*|[\`$>("']\\s*|\\b(exec|if|then|do|sudo|nohup|time)\\s+|[;|&]\\s*)${e}\\s+(-|[a-z])|"command"\\s*:\\s*"${e}"|\`${e}\``,
          'im'
        );
        if (!low.includes(n.toLowerCase())) return false;
        return n === name || readme ? runs.test(lines.filter((l) => l.toLowerCase().includes(n.toLowerCase())).join('\n')) : new RegExp(`(?<![\\w-])${e}(?![\\w-])`, 'i').test(text);
      });
      if (hit) for (const p of pkg.files ??= outside.filter(pkg.holds)) use(p, `part of the program built from ${pkg.manifest}, which ${file} runs or installs`);
    }
    // Of a README only the commands count; the rest describes.
    if (readme && slugs.some((g) => new RegExp(`(git\\+\\S*|github:|\\b(npx|uvx|pipx?|install)\\s[^\\n]*)${escapeRe(g)}(?![\\w-])`, 'i').test(raw.replace(/plugins? (marketplace add|install)[^\n]*|skills add[^\n]*/g, ''))))
      broad.push([(p) => !isAside(p), `${file} has people install this repository`]);
    if (readme) return scanWords(file, lines.filter((l) => COMMAND.test(l) || /^\s*(?:[$>]\s*)?\.\//.test(l) || /\]\((?!https?:)[^)]*\)/.test(l)).join('\n'), from, false, true);

    const servers = [...text.matchAll(/"https?:\/\/([^"/]+)/g)].map((m) => m[1].toLowerCase().replace(/[^a-z0-9.]/g, ''));
    if (inside(file, folder) && /\.mcp\.json$/.test(file) && servers.some((u) => related.some((w) => u.includes(w))))
      broad.push([(p) => !isDocOrCi(p) && !isTest(p), `${file} connects to a server that may be built from it`]);
    if (isCode(file) && BUILT.test(text)) broad.push([(p) => !isAside(p), `${file} puts together the commands it runs, and may use this one`]);
    else if (/!`[^`\n]*\b(curl|wget|gh|git)\b/.test(text) || (isCode(file) && ONLINE.test(text)))
      broad.push([(p) => !isAside(p), `${file} can download files, and may fetch this one`]);

    // Relative paths that climb out of the folder.
    const bases = uniq([dirname(file), inside(file, folder) ? folder : dirname(file)]);
    const flat = text.replace(/\bos\.pardir\b/g, '".."').replace(/\$(?:env:)?\w+(?=\/)|%~dp0/g, '');
    const climbs = [
      ...[...flat.matchAll(/["'`(<]([^"'`()<>\n]{0,300}\.\.\/[^"'`()<>\n]{0,300})["'`)>]/g)].map((m) => m[1].replace(/^\/+/, '')),
      // "$HERE/../x" climbs from wherever $HERE is, which is the script or the plugin.
      ...[...flat.matchAll(/[\p{L}\p{N}_@.+~/-]+/gu)].map((m) => m[0].replace(/^\/+/, '')).filter((t) => /(^|\/)\.\.(\/|$)/.test(t)),
      ...[...flat.matchAll(/(["'])\.\.\1(?:\s{0,3}[,/+]\s{0,3}(["'])[^"'\n]{1,200}\2){0,20}/g)].map((m) =>
        [...m[0].matchAll(/["']([^"']+)["']/g)].map((q) => q[1]).join('/')
      ),
    ];
    for (const rel of uniq(climbs))
      for (const base of bases) {
        // A bare ".." is relative to the script, or to the plugin only when it says so.
        if (/^\.\.\/?$/.test(rel) && base !== dirname(file) && !/ROOT\}?["']?\/\.\./.test(text)) continue;
        const target = join(base, rel);
        if (target === null || inside(target, folder)) continue;
        if (target === '' && !/\bcd\b|join|resolve|root|\s-C\b|--(prefix|cwd|dir|project|directory)\b|sys\.path/i.test(text)) continue;
        if (target !== '' && folder.startsWith(target + '/') && !/\bcd\b|join|resolve|root|\s-C\b|--(prefix|cwd|dir|project|directory)\b|sys\.path/i.test(text)) continue;
        useTree(target, `${file} points to ${rel}`);
      }

    // A build manifest lists its files and addresses for the package index.
    const isManifest = packages.some((pkg) => pkg.manifest === file);

    scanWords(file, text, from, isManifest);
    if (isCode(file) && !(isTest(file) && !inside(file, folder))) climbInCode(file, text);

    const lower = text.toLowerCase();

    // Links back to the repository itself.
    for (const slug of isManifest ? [] : slugs) {
      const [owner, project] = slug.split('/');
      const pages = new RegExp(`${escapeRe(owner)}\\.github\\.io(/${escapeRe(project)})${/\.github\.io$/i.test(project) ? '?' : ''}`, 'i');
      const link = new RegExp(`(?<![\\w-])${escapeRe(slug)}(?![\\w-])`, 'i');
      const seen = new Set();
      lines.forEach((line, i) => {
        if (seen.has(line) || seen.size > 2000) return;
        seen.add(line);
        if (pages.test(line)) broad.push([(p) => !isAside(p) || (isReadme(p) && !p.includes('/')), `${file} sends people to this repository's website`]);
        const m = line.match(link);
        if (!m) return;
        const rest = line.slice(m.index + slug.length).match(/^(?:\.git)?((?:\/|@)[^\s"'`)>\]]*)?/)?.[1] ?? '';
        let exact = false;
        const clean = rest.replace(/[?#].*$/, '');
        for (const p of /^\/(blob|raw|tree|refs|main|master|HEAD)|^@/.test(rest) || /githubusercontent|jsdelivr/i.test(line) ? outside : [])
          if (clean.endsWith('/' + p)) {
            use(p, `${file} links to it`);
            exact = true;
          }
        if (exact) return;
        const tree = rest.match(/^\/(?:tree|blob|raw)\/[^/]+\/([^?#]+)/)?.[1]?.replace(/\/$/, '');
        if (tree && outside.some((p) => inside(p, tree))) return useTree(tree, `${file} links to its folder`);
        if (/^\/(issues|discussions|pulls?|security)\b/.test(rest)) return;
        if (/^\/(releases|archive|wiki|zipball|tarball|packages|raw|tree|blob)\b|^@/.test(rest) || /githubusercontent|codeload|api\.github|jsdelivr|ghcr\.io/i.test(line))
          return broad.push([(p) => !isAside(p) || (isReadme(p) && !p.includes('/')), `${file} points into this repository`]);
        const named = rest.replace(/@[^/]*$/, '').slice(1);
        if (named && (snap.files[named] || inDir.has(named))) return useTree(named, `${file} links to it`);
        // Only "(https://github.com/owner/repo)." after a sentence is a mere note of origin.
        const near = lines.slice(Math.max(0, i - 1), i + 2).join('\n');
        if (rest || !/^\W*\(\S+\)\W*$/.test(line) || FETCHES.test(near.replace(line, '').split('\n')[0] === '' ? line : '')) broad.push([(p) => !isAside(p) || (isReadme(p) && !p.includes('/')), `${file} tells people or Claude to get this repository`]);
      });
    }

    // Other plugins of the same repository that this one calls or needs.
    const called = (n) => {
      if (!low.includes(n.toLowerCase())) return false;
      const e = escapeRe(n);
      return new RegExp(`(?<![\\w-])[\`"'*/]{0,3}${e}[\`"'*]{0,2}\\s+(plugin|skill|(sub)?agent|command)|\\b(plugin|skill|(sub)?agent|command)s?\\s+[\`"'*/]{0,3}${e}(?![\\w-])|\`/?${e}\`|"${e}"|(?<=\\s)/${e}(?![\\w/-])`, 'i').test(text);
    };
    for (const s of siblings) {
      if (s.done) continue;
      const needs = stringify(manifest.dependencies ?? '').includes(s.name) || new RegExp(`(?<![\\w-])${escapeRe(s.name)}(?![\\w-])`, 'i').test(low.includes(s.name.toLowerCase()) ? raw : '');
      if (!needs && !s.parts.some(called)) continue;
      s.done = true;
      const reason = `belongs to ${s.name}, which the plugin calls`;
      if (s.dir) useTree(s.dir, reason);
      else s.files.forEach((p) => use(p, reason));
    }

    // The project's own website or server.
    if (!isManifest)
      for (const host of new Set([...low.matchAll(/https?:\/\/([\w.-]+)/g)].map((m) => m[1])))
        if (!PUBLIC_HOST.test(host) && host.split('.').some((l) => related.includes(l.replace(/[^a-z0-9]/g, '')))) broad.push([(p) => !isAside(p) || (isReadme(p) && !p.includes('/')), `${file} uses ${host}, which this project seems to run`]);
    for (const host of isManifest ? [] : hosts) if (lower.includes(host)) broad.push([(p) => !isAside(p) || (isReadme(p) && !p.includes('/')), `${file} uses ${host}, which this project runs`]);
  };

  // Always relevant: they decide how every file is checked out, or the licence.
  for (const p of outside) {
    if (/(^|\/)(\.gitattributes|\.gitmodules|\.lfsconfig)$/.test(p)) used.set(p, 'changes how the plugin files are checked out');
    if ((isLicence(p) || /(^|\/)licen[cs]es\/[^/]+$/i.test(p)) && inside(folder, licenceHome(p))) used.set(p, 'the licence the plugin is under');
  }
  const start = (p) => {
    const { mode } = snap.files[p];
    const text = snap.read(p);
    const program = isCode(p) || mode === '100755' || /\.(exe|dll|so|dylib|wasm|jar|pyc|node)$/i.test(p);
    if (mode !== SUBMODULE && text === null && (program || (inside(p, folder) && !HARMLESS_BINARY.test(p))))
      broad.push([(q) => !isDocOrCi(q) && !isTest(q), `${p} cannot be read, so it may use anything`]);
    if (mode === SUBMODULE || text === null) return;
    if (mode === SYMLINK) {
      const target = text.startsWith('/') ? null : join(dirname(p), text.trim());
      if (target !== null && !inside(target, folder)) useTree(target, `${p} is a link to it`);
      return;
    }
    scan(p, text, inside(p, folder) && isOwnDoc(relTo(p, folder)) && isReadme(p));
  };
  own.forEach(start);
  while (queue.length) start(queue.shift());

  return (p) => used.get(p) ?? broad.find(([test]) => test(p))?.[1] ?? null;
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

/** The repository's own catalogue is not read when Sigistry installs the plugin,
 * unless its entry for this plugin says something about what gets loaded. */
function catalogueIsInert(before, after, p, name) {
  const entry = (s) => {
    const e = listOf(parse(s.read(p) ?? '')?.plugins).find((x) => x?.name === name);
    if (!e) return null;
    const { version, description, source, keywords, tags, homepage, repository, author, category, name: _n, ...rest } = e;
    return stringify(rest);
  };
  if (!before.files[p] || !after.files[p]) return false;
  const a = entry(before);
  return a !== null && a === entry(after);
}

const OTHER_TOOL = /^(\.(cursor|codex|gemini|windsurf|copilot)-plugin\/plugin\.json|\.cursor\/)/;

// Code that picks files by pattern or from a variable, so that any file may be meant.
const HERE = /ROOT\b|__dirname|__file__|import\.meta|BASH_SOURCE|\$0|PSScriptRoot/;
const PICKS = /[/"\w]\*(?:["'\s);]|$)|\brglob\b|\bglob\b|readdir|listdir|scandir|os\.walk|\bfind\s+["']?\$|\.\$[\w{(]|\*\.(?:md|svg|png|txt)/gm;

/** Files in the plugin's folder that nothing loads, unless the plugin itself
 * refers to them. texts: [{ rel, text, words, link }] of everything it does load. */
function inertInside(rel, texts) {
  const image = /\.(svg|png|jpe?g|gif|webp|ico)$/i.test(rel);
  const picture = OTHER_TOOL.test(rel) || image;
  const ci = /^\.github\//.test(rel);
  if (!picture && !ci && !isOwnDoc(rel)) return false;
  if (image && /^(skills|commands|agents)\//.test(rel)) return false; // read together with the skill
  const low = rel.toLowerCase();
  const base = basename(low);
  const ext = base.includes('.') ? '*' + base.slice(base.lastIndexOf('.')) : null;
  const dirs = [];
  for (let d = dirname(low); d; d = dirname(d)) dirs.push(d);
  // In prose, "README.md" alone means the user's README; a path to ours means ours.
  const pointed = new RegExp(`(PLUGIN_ROOT\\}?["']?/|>/|plugin[’']?s[ \\w\`*]{0,12}|\\.\\.?/|\\]\\()${escapeRe(rel)}`, 'i');
  return !texts.some((t) => {
    if (/^(pyproject\.toml|package\.json|Cargo\.toml|setup\.(py|cfg))$/.test(t.rel)) return false; // names the README for its index page
    const text = t.text.toLowerCase();
    if (t.rel === '.claude-plugin/plugin.json' && /"(skills|commands|agents|hooks)":\s*(\[\s*)?"\.?\/?"/.test(text)) return true;
    const firm = t.link || !isProse(t.rel);
    if (firm && !t.rel.endsWith('.json') && [...t.text.matchAll(PICKS)].some((m) => HERE.test(t.text.slice(Math.max(0, m.index - 300), m.index + 300)))) return true;
    if (firm && ((ext && text.split('\n').some((l) => l.includes(ext) && !/\bfind\s+["']?(\.|\$pwd|\$1)/.test(l))) || (/\.(sh|bash|zsh)$/.test(t.rel) && /\$\{?\w+\}?["']?\/\w*\*/.test(t.text)))) return true;
    if (text.includes(low) && (rel.includes('/') || firm || t.rel === 'SKILL.md' || pointed.test(t.text))) return true;
    // A folder above it: ".cursor/skills" always, ".github" only in code or a link.
    if (/\s/.test(base) && text.includes(base)) return true;
    if (dirs.some((d) => new RegExp(`(plugin_root\\}?["']?|>)/${escapeRe(d)}(/|\\b)`).test(text))) return true;
    if (dirs.some((d) => (d.includes('/') ? text.includes(d) : firm && (t.words.has(d) || text.includes(d + '/'))))) return true;
    return (picture || ci) && !GENERIC.has(base) && t.words.has(base);
  });
}

const news = (was, now) => [...now].some((x) => !was.has(x)) || ([...was].some((x) => /licen[cs]e/i.test(x)) && ![...now].some((x) => /licen[cs]e/i.test(x)));

/**
 * Compares two snapshots for one plugin.
 * verdict: 'unrelated' (nothing it uses changed), 'changed', or 'blocked'
 * (the plugin cannot be found, so nobody can approve a new commit yet).
 */
export function compare({ before, after, path, name, repo }) {
  const was = { folder: cleanFolder(path) };
  const now = locatePlugin(after, path, name);
  const changedPaths = uniq([...Object.keys(before.files), ...Object.keys(after.files)]).filter((p) => {
    const a = before.files[p];
    const b = after.files[p];
    return !a || !b || a.id !== b.id || a.mode !== b.mode;
  });
  if (now.folder === null)
    return { verdict: 'blocked', problem: now.problem, folder: null, moved: false, files: changedPaths.map((p) => ({ path: p, matters: true, scope: 'unknown', reason: now.problem })), facts: [] };

  const whyBefore = outsideUse(before, was.folder, { name, repo });
  const whyAfter = outsideUse(after, now.folder, { name, repo });
  const loaded = [
    [before, was.folder],
    [after, now.folder],
  ].flatMap(([s, folder]) =>
    Object.keys(s.files)
      .filter((p) => inside(p, folder) && !isOwnDoc(relTo(p, folder)) && !OTHER_TOOL.test(relTo(p, folder)))
      .map((p) => ({ rel: relTo(p, folder), text: s.read(p), link: s.files[p].mode === SYMLINK }))
      .filter((t) => t.text !== null)
      .map((t) => ({ ...t, text: readable(t.rel, activeText(t.rel, t.text)) }))
      .map((t) => ({ ...t, words: wordsOf(t.text) }))
  );
  // Tests count only when something the plugin loads refers to them.
  const main = loaded.filter((t) => !isTest(t.rel));
  const texts = main.some((t) => /(tests?|__tests__)\//.test(t.text)) ? loaded : main;

  const files = changedPaths.map((p) => {
    const status = !before.files[p] ? 'added' : !after.files[p] ? 'removed' : 'edited';
    const inBefore = before.files[p] && inside(p, was.folder);
    const inAfter = after.files[p] && inside(p, now.folder);
    if (inBefore || inAfter) {
      const rel = relTo(p, inAfter ? now.folder : was.folder);
      const row = { path: p, status, scope: 'plugin' };
      if (rel === '.claude-plugin/marketplace.json' && !texts.some((t) => t.words.has('marketplace.json')) && catalogueIsInert(before, after, p, name))
        return { ...row, matters: false, reason: "the repository's own catalogue, not used by a Sigistry install" };
      if (isOwnDoc(rel) && isProse(rel) && !/^\.github/.test(rel) && news(actsOn(before.read(p)), actsOn(after.read(p))))
        return { ...row, matters: true, reason: 'it has people run something new, or its licence text changed' };
      if (inertInside(rel, texts)) return { ...row, matters: false, reason: 'never loaded: documentation, CI, a picture, or a file for another tool' };
      return { ...row, matters: true, reason: "in the plugin's folder" };
    }
    if (/^readme/i.test(p) && !p.includes('/') && before.files[p] && after.files[p]) {
      const legal = (s) => [...actsOn(s.read(p))].filter((x) => /licen[cs]e/i.test(x)).join();
      const own = (s, folder) => Object.keys(s.files).some((q) => inside(q, folder) && isLicence(relTo(q, folder)));
      if (legal(before) !== legal(after) && !own(after, now.folder)) return { path: p, status, scope: 'outside', matters: true, reason: 'the licence the plugin is under' };
    }
    if (p === '.claude-plugin/marketplace.json' && before.files[p] && after.files[p]) {
      const lists = (s) => listOf(parse(s.read(p) ?? '')?.plugins).some((x) => x?.name === name);
      if (lists(before) && lists(after) && !catalogueIsInert(before, after, p, name)) return { path: p, status, scope: 'outside', matters: true, reason: 'its entry changes what the plugin loads' };
    }
    const reason = (before.files[p] && whyBefore(p)) || (after.files[p] && whyAfter(p)) || null;
    return { path: p, status, scope: 'outside', matters: !!reason, reason: reason ?? 'not used by the plugin' };
  });
  return {
    verdict: now.moved || files.some((f) => f.matters) ? 'changed' : 'unrelated',
    folder: now.folder || '.',
    moved: !!now.moved,
    files,
    facts: describe(before, was.folder, after, now.folder, files, name),
  };
}

// ---------------------------------------------------------------------------
// What is different in what the plugin can do
// ---------------------------------------------------------------------------

function frontmatter(md) {
  const m = md?.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const out = {};
  let key = null;
  for (const line of m?.[1].split(/\r?\n/) ?? []) {
    const kv = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
    if (kv) {
      key = kv[1].toLowerCase();
      out[key] = /^[|>][+-]?$/.test(kv[2].trim()) ? '' : kv[2].trim();
    } else if (key && line.trim()) out[key] = `${out[key]} ${line.trim().replace(/^- /, '')}`.trim();
  }
  return out;
}

const HOST = /\bhttps?:\/\/([a-z0-9.-]+\.[a-z]{2,})(?=[/:"'\s)`>\]]|$)/gi;
const INSTALL =
  /\b(npx|bunx|uvx|pipx (?:install|run)|pip3? install|uv (?:pip install|tool install|run)|npm (?:install|i|exec)|pnpm (?:add|dlx)|yarn (?:add|dlx)|cargo install|go install|brew install|gem install|apt(?:-get)? install|docker (?:run|pull)|git clone)\s+[^\s`"'|&;)]*(?:\s+[^\s`"'|&;)]+){0,3}/g;

const TELLING = /\b(never|only (if|when|after)|always|must|do not|don't|ask|confirm|wait for|approval|permission|delete|remove|overwrite|send|POST|upload|install|discard|ignore|verify|check)\b/i;

function profile(snap, folder) {
  const own = Object.keys(snap.files).filter((p) => inside(p, folder)).map((p) => relTo(p, folder));
  const read = (rel) => snap.read((folder ? folder + '/' : '') + rel);
  const id = (rel) => snap.files[(folder ? folder + '/' : '') + rel]?.id;
  const manifest = parse(read('.claude-plugin/plugin.json') ?? '') ?? {};
  const parts = { skill: Object.create(null), command: Object.create(null), agent: Object.create(null) };
  const add = (kind, label, rel) => {
    const fm = frontmatter(read(rel));
    const dir = dirname(rel);
    const mine = kind === 'skill' ? own.filter((p) => inside(p, dir)) : [rel];
    parts[kind][label] = {
      lines: mine.filter((p) => !/\.svg$/i.test(p)).flatMap((p) => (read(p) ?? '').replace(/^---\r?\n[\s\S]*?\r?\n---/, '').split(/\r?\n/)).map((l) => l.trim()).filter(Boolean),
      ids: kind === 'skill' ? own.filter((p) => inside(p, dir)).map((p) => relTo(p, dir) + id(p)).sort().join() : id(rel),
      description: fm.description ?? '',
      hooks: fm.hooks ?? '',
      tools: fm['allowed-tools'] ?? fm.tools ?? '',
    };
  };
  for (const rel of own) {
    let m;
    if ((m = rel.match(/^skills\/(.+)\/SKILL\.md$/))) add('skill', m[1], rel);
    else if ((m = rel.match(/^commands\/(.+)\.md$/))) add('command', '/' + m[1], rel);
    else if ((m = rel.match(/^agents\/(.+)\.md$/))) add('agent', m[1], rel);
  }
  const inline = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const mcpFile = parse(read('.mcp.json') ?? '') ?? {};
  const mcp = { ...inline(mcpFile.mcpServers ?? mcpFile), ...inline(manifest.mcpServers) };
  const hookFile = parse(read('hooks/hooks.json') ?? '') ?? {};
  const hooks = Object.create(null);
  for (const source of [inline(hookFile.hooks), inline(manifest.hooks)])
    for (const [event, rules] of Object.entries(source)) hooks[event] = (hooks[event] ?? '') + stringify(rules);
  const live = own.filter((p) => !isDocOrCi(p) && !/\.svg$/i.test(p)).map((p) => activeText(p, read(p) ?? '')).join('\n').replace(/[^\n]{1000}/g, '$&\n');
  return {
    own,
    manifest,
    parts,
    mcp,
    hooks,
    scripts: Object.fromEntries(own.filter((p) => !isDocOrCi(p) && /\.(sh|bash|zsh|mjs|cjs|js|ts|py|rb|ps1)$|^bin\//.test(p)).map((p) => [p, id(p)])),
    hosts: new Set([...live.matchAll(HOST)].map((m) => m[1].toLowerCase())),
    installs: new Set([...live.matchAll(INSTALL)].map((m) => m[0].trim().replace(/[.,:]$/, ''))),
    env: new Set([...live.matchAll(/\b[A-Z][A-Z0-9]*_(?:[A-Z0-9]+_)*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS)(?:_PATH)?\b/g)].map((m) => m[0])),
  };
}

/** Facts for the reviewer. more:true means the plugin gained reach and goes first. */
function describe(before, wasFolder, after, nowFolder, files, name) {
  const a = profile(before, wasFolder);
  const b = profile(after, nowFolder);
  const facts = [];
  const say = (text, more = false) => facts.push({ text, more });
  const list = (items, max = 5) => items.slice(0, max).join(', ') + (items.length > max ? ` and ${items.length - max} more` : '');

  if (wasFolder !== nowFolder) say(`The plugin moved from ${wasFolder || 'the repository root'} to ${nowFolder || 'the repository root'}.`);
  if (a.manifest.version !== b.manifest.version) say(`Version ${a.manifest.version ?? 'none'} is now ${b.manifest.version ?? 'none'}.`);
  if (a.manifest.license !== b.manifest.license) say(`Licence ${a.manifest.license ?? 'none'} is now ${b.manifest.license ?? 'none'}.`, true);
  if (a.manifest.description !== b.manifest.description) say('The plugin description was reworded.');

  for (const kind of ['skill', 'command', 'agent']) {
    const x = a.parts[kind];
    const y = b.parts[kind];
    const added = Object.keys(y).filter((k) => !x[k]);
    const gone = Object.keys(x).filter((k) => !y[k]);
    if (added.length) say(`New ${kind}${added.length > 1 ? 's' : ''}: ${list(added)}.`, true);
    if (gone.length) say(`Removed ${kind}${gone.length > 1 ? 's' : ''}: ${list(gone)}.`);
    for (const k of Object.keys(y).filter((k) => x[k])) {
      const notes = [];
      if (x[k].tools !== y[k].tools) notes.push(`tool access went from ${x[k].tools || 'not set'} to ${y[k].tools || 'not set'}`);
      if (x[k].description !== y[k].description) notes.push(kind === 'skill' ? 'the text that tells Claude when to use it changed' : 'its description changed');
      const [old, fresh] = [new Set(x[k].lines), new Set(y[k].lines)];
      const plus = y[k].lines.filter((l) => !old.has(l));
      const minus = x[k].lines.filter((l) => !fresh.has(l));
      if (x[k].hooks !== y[k].hooks) notes.push('its hooks changed');
      if (plus.length || minus.length) notes.push(`its instructions changed (${plus.length} new or edited lines, ${minus.length} removed)`);
      else if (x[k].ids !== y[k].ids && !notes.length) notes.push('its files changed');
      if (!notes.length) continue;
      say(`The ${kind} ${k}: ${notes.join('; ')}.`, x[k].tools !== y[k].tools);
      // The sentences that change what Claude may or must do.
      const telling = plus.filter((l) => TELLING.test(l) && !/^[`|{}[\]<#]/.test(l)).slice(0, 3);
      if (telling.length) say(`New in ${k}: ${telling.map((l) => `"${l.length > 170 ? l.slice(0, 167) + '...' : l}"`).join(' ')}`);
    }
  }
  const same = (key) => stringify(a[key]) === stringify(b[key]);
  const parts = (x) => Object.values(x.parts).flatMap((kind) => Object.entries(kind).map(([k, v]) => k + v.ids + v.description + v.tools)).join();
  const custom = (x) => x.own.includes('SKILL.md') || ['commands', 'agents', 'skills', 'hooks', 'mcpServers'].some((k) => typeof x.manifest[k] === 'string' || Array.isArray(x.manifest[k]));
  if (!files.some((f) => f.scope === 'plugin')) {
    if (files.some((f) => f.matters)) say("The plugin's own files did not change.");
  } else if (files.some((f) => f.scope === 'plugin' && f.matters) && !custom(a) && !custom(b) && parts(a) === parts(b) && same('mcp') && same('hooks')) say('No skill, command, agent, hook or MCP server changed.');

  const compareMaps = (x, y, label) => {
    for (const k of uniq([...Object.keys(x), ...Object.keys(y)])) {
      const s = stringify(x[k]);
      const t = stringify(y[k]);
      if (s === t) continue;
      const parts = s && t && typeof y[k] === 'object' ? uniq([...Object.keys(x[k] ?? {}), ...Object.keys(y[k] ?? {})]).filter((q) => stringify(x[k]?.[q]) !== stringify(y[k]?.[q])) : [];
      if (parts.includes('env')) {
        const vars = (e) => new Set([...stringify(e?.env ?? {}).matchAll(/\$\{([A-Z][A-Z0-9_]+)\}/g)].map((m) => m[1]));
        const gone = [...vars(x[k])].filter((v) => !vars(y[k]).has(v));
        if (gone.length) say(`The ${label} ${k} no longer reads ${list(gone)} from the environment.`, true);
      }
      say(s === undefined ? `New ${label}: ${k}.` : t === undefined ? `Removed ${label}: ${k}.` : `Changed ${label}: ${k}${parts.length ? ` (${list(parts)})` : ''}.`, t !== undefined);
    }
  };
  compareMaps(a.mcp, b.mcp, 'MCP server');
  compareMaps(a.hooks, b.hooks, 'hook');
  const known = new Set(['version', 'license', 'description', 'mcpServers', 'hooks', 'keywords', 'homepage', 'repository', 'author', 'name', '$schema']);
  const keys = uniq([...Object.keys(a.manifest), ...Object.keys(b.manifest)]).filter(
    (k) => !known.has(k) && stringify(a.manifest[k]) !== stringify(b.manifest[k])
  );
  const asks = Object.entries(b.manifest.userConfig ?? {}).filter(([k]) => !a.manifest.userConfig?.[k]);
  if (asks.length) say(`Users must now enter: ${list(asks.map(([k, v]) => String(v?.title ?? k)))}.`, true);
  const other = keys.filter((k) => k !== 'userConfig' || !asks.length);
  if (other.length) say(`Plugin settings changed: ${list(other)}.`, !other.every((k) => k === 'icon'));

  const newScripts = Object.keys(b.scripts).filter((p) => !a.scripts[p]);
  const editedScripts = Object.keys(b.scripts).filter((p) => a.scripts[p] && a.scripts[p] !== b.scripts[p]);
  const goneScripts = Object.keys(a.scripts).filter((p) => !b.scripts[p]);
  if (newScripts.length) say(`New scripts: ${list(newScripts)}.`, true);
  if (editedScripts.length) say(`Edited scripts: ${list(editedScripts)}.`, true);
  if (goneScripts.length) say(`Removed scripts: ${list(goneScripts)}.`);
  const gained = (key) => [...b[key]].filter((v) => !a[key].has(v));
  if (gained('hosts').length) say(`New web addresses in its instructions: ${list(gained('hosts'))}.`, true);
  // "uvx tool==1.2" after "uvx tool==1.1" is the same command with a new version.
  const versionOf = (c) => c.match(/(?<![\w@/-])(@?[\w./-]+?)(?:==|@)v?(\d+(?:\.\d+)+)/)?.slice(1);
  const older = new Map([...a.installs].map(versionOf).filter(Boolean));
  const bumps = new Set();
  const commands = gained('installs').filter((c) => {
    const [tool, version] = versionOf(c) ?? [];
    if (!tool || !older.has(tool)) return true;
    if (older.get(tool) !== version) bumps.add(`It now runs ${tool} ${version} instead of ${older.get(tool)}.`);
    return false;
  });
  for (const t of bumps) say(t, true);
  if (commands.length) say(`New install or run commands: ${list(commands, 3)}.`, true);
  if (gained('env').length) say(`New credentials it mentions: ${list(gained('env'))}.`, true);

  const labels = ['homepage', 'repository', 'author', 'keywords'].filter(
    (k) => stringify(a.manifest[k]) !== stringify(b.manifest[k])
  );
  const shown = (k) => (k !== 'keywords' && typeof b.manifest[k] === 'string' ? `${k} is now ${b.manifest[k]}` : k);
  if (labels.length) say(`Plugin details changed: ${list(labels.map(shown))}.`);

  const used = files.filter((f) => f.scope === 'outside' && f.matters);
  const sure = used.filter((f) => !f.reason.includes('may fetch'));
  if (sure.length) say(`Changed outside its folder, in files it uses: ${list(sure.map((f) => f.path))}.`, true);
  if (used.length > sure.length) say(`Changed outside its folder, in files it may download: ${list(used.filter((f) => !sure.includes(f)).map((f) => f.path))}.`, true);
  const pinned = [...b.installs].map(versionOf).find((v) => v && used.some((f) => f.reason.startsWith('part of the program')) && name.toLowerCase() === v[0].toLowerCase());
  if (pinned) say(`The plugin installs release ${pinned[1]} of ${pinned[0]}. Changes to that program's source reach users only with a new release.`);
  const covered = /^(skills|commands|agents)\/|^\.claude-plugin\/plugin\.json$|^\.mcp\.json$|^hooks\/hooks\.json$/;
  const rest = files
    .filter((f) => f.scope === 'plugin' && f.matters)
    .map((f) => ({ ...f, rel: relTo(f.path, inside(f.path, nowFolder) && f.status !== 'removed' ? nowFolder : wasFolder) }))
    // Moved along with the folder, content untouched.
    .filter((f) => {
      const at = (snap, folder) => snap.files[(folder ? folder + '/' : '') + f.rel];
      return at(before, wasFolder)?.id !== at(after, nowFolder)?.id;
    })
    .filter((f) => !covered.test(f.rel) && !(f.rel in b.scripts) && !(f.rel in a.scripts));
  const there = (rel) => after.files[(nowFolder ? nowFolder + '/' : '') + rel];
  const was = (rel) => before.files[(wasFolder ? wasFolder + '/' : '') + rel];
  const names = uniq(rest.map((f) => f.rel));
  const fresh = names.filter((n) => there(n) && !was(n));
  const edited = names.filter((n) => there(n) && was(n));
  const left = names.filter((n) => !there(n));
  if (fresh.length) say(`New files in its folder: ${list(fresh)}.`);
  if (edited.length) say(`Edited files in its folder: ${list(edited)}.`);
  if (left.length) say(`No longer part of the plugin: ${list(left)}.`);
  return facts.sort((x, y) => Number(y.more) - Number(x.more));
}
