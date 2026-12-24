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
const uniq = (list) => [...new Set(list)];

/** Mentions of a name that is not part of a longer name or path segment. */
const mentions = (text, name) =>
  new RegExp(`(?<![\\w-])${escapeRe(name)}(?![\\w-]|\\.\\w)`, 'i').test(text);

/** The words of a text, for looking up file names. Everything a path can hold stays together. */
function wordsOf(text) {
  const words = new Set();
  for (const [w] of text.toLowerCase().matchAll(/[\w.@+~-]+/g)) {
    words.add(w);
    if (w.endsWith('.')) words.add(w.slice(0, -1));
  }
  return words;
}
const PLAIN_NAME = /^[\w.@+~-]+$/;

/** Text as a program would see it: JSON escapes and %20 resolved, and very long
 * lines (minified code) cut so that no pattern can run away. */
function readable(file, text) {
  let out = text;
  if (/\.json$/i.test(file) && text.includes('\\u')) out += '\n' + JSON.stringify(parse(text) ?? '');
  if (/%[0-9a-f]{2}/i.test(text)) out += '\n' + text.replace(/(?:%[0-9a-f]{2})+/gi, (m) => { try { return decodeURIComponent(m); } catch { return m; } });
  return out.replace(/[^\n]{1000}/g, '$&\n');
}

// Files nobody loads or runs: they describe or test the project.
const isReadme = (p) => /^readme[^/]*$/i.test(basename(p));
const isDocOrCi = (p) =>
  isReadme(p) || /^(changelog|changes|history)[^/]*$/i.test(basename(p)) || /(^|\/)\.github\//.test(p);
const isCi = (p) => /(^|\/)\.github\/(workflows|ISSUE_TEMPLATE)\//.test(p);
const isTest = (p) => /(^|\/)(tests?|__tests__)\//i.test(p);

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
  /\b(urllib|urlopen|httpx|aiohttp|http\.client|ftplib|pycurl|XMLHttpRequest|axios|undici|node-fetch|WebSocket|Net::HTTP|open-uri|HTTParty|Faraday|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|WebClient)\b|\b(import|from)\s+(requests|socket)\b|\brequests\.\w+\s*\(|["'](got|https?-proxy|ky|superagent|request|needle)["']|\/dev\/tcp\/|\bfetch\s*\(|\bhttps?\.(get|request)\b|(?:require\(|from |import )\s*["'](?:node:)?https?["']|\b(curl|wget|aria2c)\b[ "',[\]]+\S|\bgh\b[ "',[\]]+(api|repo|release|gist|extension)|(?<![.\w/-])git["', ]+(?:-\S+["', ]+(?:[^\s"',-]\S*["', ]+)?){0,4}(clone|fetch|pull|archive|submodule|remote|ls-remote)\b|raw\.githubusercontent|api\.github|jsdelivr|unpkg|codeload/i;
const HARMLESS_BINARY = /\.(png|jpe?g|gif|webp|avif|ico|icns|bmp|pdf|woff2?|ttf|otf|eot|mp[34]|m4a|wav|ogg|webm|mov)$/i;
const isCode = (p) => /\.(sh|bash|zsh|fish|mjs|cjs|jsx?|tsx?|py|pyw|rb|pl|php|lua|go|rs|ps1|bat|cmd|json|toml|ya?ml)$/i.test(p) || /(^|\/)bin\//.test(p) || !basename(p).includes('.');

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
function packagesIn(snap, folder) {
  const out = [];
  for (const p of Object.keys(snap.files)) {
    if (folder && inside(p, folder)) continue;
    const base = basename(p);
    const names = [];
    const text = /^(package\.json|pyproject\.toml|setup\.(py|cfg)|Cargo\.toml|go\.mod|composer\.json|deno\.json|jsr\.json|action\.ya?ml)$|\.(gemspec|csproj)$/.test(base)
      ? snap.read(p)
      : null;
    if (text === null) continue;
    if (/\.json$/.test(base)) {
      const j = parse(text) ?? {};
      if (j.name) names.push(j.name);
      if (j.bin && typeof j.bin === 'object') names.push(...Object.keys(j.bin));
    } else if (base === 'go.mod') {
      const m = text.match(/^module\s+(\S+)/m);
      if (m) names.push(m[1], basename(m[1]));
    } else {
      for (const m of text.matchAll(/^\s*(?:\w+\.)?name\s*=\s*["']([^"']+)["']/gm)) names.push(m[1]);
      for (const m of text.matchAll(/\bname\s*=\s*["']([^"']+)["']/g)) names.push(m[1]);
      const scripts = text.match(/\[(?:project\.scripts|project\.gui-scripts|tool\.poetry\.scripts)\]([\s\S]*?)(?:\n\[|$)/);
      for (const m of scripts?.[1].matchAll(/^\s*["']?([\w.-]+)["']?\s*=/gm) ?? []) names.push(m[1]);
      for (const m of text.matchAll(/["']([\w.-]+)\s*=\s*[\w.]+:[\w.]+["']/g)) names.push(m[1]);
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
        text.includes(relTo(f, dir))
      );
    };
    const all = uniq(names.flatMap((n) => [n, n.replace(/-/g, '_')])).filter((n) => n.length > 1);
    if (all.length) out.push({ manifest: p, names: all, holds });
  }
  return out;
}

/** Text with the "where this project lives" fields blanked: they are labels, not use. */
function activeText(rel, text) {
  if (/(^|\/)\.[\w-]+-plugin\/plugin\.json$|^plugin\.json$/.test(rel))
    return text.replace(/"(homepage|repository|url|bugs|author|name|\$schema|supportUrl|documentationUrl|privacyPolicyUrl|termsOfServiceUrl)"\s*:\s*"[^"]*"/g, '""');
  return text
    .split('\n')
    .filter((l) => !/plugin(s)? (marketplace add|install)\b/.test(l))
    .join('\n');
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
  const packages = packagesIn(snap, folder);
  const siblings = outside
    .filter((p) => /(^|\/)\.claude-plugin\/plugin\.json$/.test(p))
    .map((p) => ({ dir: dirname(dirname(p)), name: parse(snap.read(p) ?? '')?.name }))
    .filter((s) => s.name && s.name !== name && s.dir);

  const index = outside.map((p) => {
    const low = p.toLowerCase();
    const stem = low.replace(/\.\w+$/, '');
    return { p, low, base: basename(low), stem, dotted: stem.replace(/\//g, '.') };
  });
  const inDir = new Map();
  for (const p of outside)
    for (let d = dirname(p); d; d = dirname(d)) inDir.has(d) ? inDir.get(d).push(p) : inDir.set(d, [p]);
  const spread = new Set();
  const queue = [];
  const use = (p, reason) => {
    if (used.has(p) || !snap.files[p]) return;
    used.set(p, reason);
    queue.push(p);
    // Code usually loads its neighbours in ways no pattern catches (imports, globs).
    const dir = dirname(p);
    if (dir && !spread.has(dir) && !/\.(md|txt|png|jpe?g|svg|gif|webp)$/i.test(p) && spread.add(dir))
      for (const q of inDir.get(dir)) if (!isTest(q)) use(q, reason.startsWith('part of') ? reason : `sits next to ${p}, which the plugin uses`);
  };
  const useTree = (target, reason, hops = 0) => {
    // A folder on the way may itself be a link.
    const parts = target.split('/');
    for (let i = 1; i <= parts.length && hops < 10; i++) {
      const at = parts.slice(0, i).join('/');
      if (snap.files[at]?.mode !== SYMLINK) continue;
      use(at, reason);
      const next = join(dirname(at), [(snap.read(at) ?? '').trim(), ...parts.slice(i)].join('/'));
      if (next !== null && !inside(next, folder)) useTree(next, reason, hops + 1);
      return;
    }
    if (snap.files[target]) return use(target, reason);
    if (target === '') broad.push([(p) => !isDocOrCi(p) && !isTest(p), reason]);
    else for (const p of inDir.get(target) ?? []) use(p, reason);
  };

  const scan = (file, raw, readme) => {
    const text = readable(file, activeText(folder && inside(file, folder) ? relTo(file, folder) : file, raw));
    const lines = text.split('\n');
    const from = `mentioned in ${file}`;

    // Packages first: a README saying "pip install x" is a real dependency.
    for (const pkg of packages) {
      const hit = pkg.names.some((n) => {
        const e = escapeRe(n);
        const runs = new RegExp(
          `\\b(npx|bunx|uvx|uv|pipx?|pip3|npm|pnpm|yarn|cargo|go|brew|gem|docker|composer|deno|jsr|python3? -m|import|from|require|uses:)\\b[^\\n]*(?<![\\w-])${e}(?![\\w-])` +
            `|(^|[\`$>("']\\s*)${e}\\s+(-|[a-z])|"command"\\s*:\\s*"${e}"|\`${e}\``,
          'im'
        );
        return n === name || readme ? runs.test(text) : mentions(text, n);
      });
      if (hit) for (const p of pkg.files ??= outside.filter(pkg.holds)) use(p, `part of the program built from ${pkg.manifest}, which ${file} runs or installs`);
    }
    if (readme) return;

    if (isCode(file) && !isTest(file) && ONLINE.test(text))
      broad.push([(p) => !isCi(p), `${file} can download files, and may fetch this one`]);

    // Relative paths that climb out of the folder.
    const bases = uniq([dirname(file), inside(file, folder) ? folder : dirname(file)]);
    const climbs = [
      ...[...text.matchAll(/[\w@.+~/-]+/g)].map((m) => m[0].replace(/^\/+/, '')).filter((t) => /(^|\/)\.\.(\/|$)/.test(t)),
      ...[...text.matchAll(/(["'])\.\.\1(?:\s{0,3}[,/+]\s{0,3}(["'])[^"'\n]{1,200}\2){0,20}/g)].map((m) =>
        [...m[0].matchAll(/["']([^"']+)["']/g)].map((q) => q[1]).join('/')
      ),
    ];
    for (const rel of uniq(climbs))
      for (const base of bases) {
        // A bare ".." is relative to the script, or to the plugin only when it says so.
        if (/^\.\.\/?$/.test(rel) && base !== dirname(file) && !/ROOT\}?["']?\/\.\./.test(text)) continue;
        const target = join(base, rel);
        if (target === null || inside(target, folder)) continue;
        if (target === '' && !/\bcd\b|join|resolve|root/i.test(text)) continue;
        if (target !== '' && folder.startsWith(target + '/') && !/\bcd\b|join|resolve|root/i.test(text)) continue;
        useTree(target, `${file} points to ${rel}`);
      }

    // A build manifest lists its files and addresses for the package index.
    const isManifest = packages.some((pkg) => pkg.manifest === file);

    // The file's path, or its distinctive name, written anywhere in the text.
    const lower = text.toLowerCase();
    const words = wordsOf(text);
    const local = inside(file, folder);
    const has = (name) => (PLAIN_NAME.test(name) ? words.has(name) : lower.includes(name));
    for (const { p, low, base, stem, dotted } of index) {
      if (used.has(p) || ((isManifest || !local) && (isTest(p) || (isManifest && isDocOrCi(p))))) continue;
      const named = has(base);
      // "scripts/x.sh" is the plugin's own file when it has one by that path.
      if (!named && !(stem && (has(basename(stem)) || words.has(dotted)))) continue;
      if (local && snap.files[`${folder}/${p}`]) continue;
      if (named && low.includes('/') && lower.includes(low)) use(p, from);
      else if (stem.includes('/') && stem.length > 6 && (words.has(dotted) || lower.includes(stem))) use(p, from);
      else if (named && !GENERIC.has(base) && !ownNames.has(base)) use(p, from);
      else if (!local && dirname(file) !== '' && dirname(p) === dirname(file)) use(p, from);
    }

    // Links back to the repository itself.
    for (const slug of isManifest ? [] : slugs) {
      const [owner, project] = slug.split('/');
      const pages = new RegExp(`${escapeRe(owner)}\\.github\\.io/${escapeRe(project)}`, 'i');
      const link = new RegExp(`(?<![\\w-])${escapeRe(slug)}(?![\\w-])`, 'i');
      lines.forEach((line, i) => {
        if (pages.test(line)) broad.push([() => true, `${file} sends people to this repository's website`]);
        const m = line.match(link);
        if (!m) return;
        const rest = line.slice(m.index + slug.length).match(/^(?:\.git)?((?:\/|@)[^\s"'`)>\]]*)?/)?.[1] ?? '';
        let exact = false;
        for (const p of outside)
          if (rest.replace(/[?#].*$/, '').endsWith('/' + p)) {
            use(p, `${file} links to it`);
            exact = true;
          }
        if (exact) return;
        const tree = rest.match(/^\/(?:tree|blob|raw)\/[^/]+\/([^?#]+)/)?.[1]?.replace(/\/$/, '');
        if (tree && outside.some((p) => inside(p, tree))) return useTree(tree, `${file} links to its folder`);
        if (/^\/(issues|discussions|pulls?|security)\b/.test(rest)) return;
        if (/^\/(releases|archive|wiki|zipball|tarball|packages|raw|tree|blob)\b|^@/.test(rest) || /githubusercontent|codeload|api\.github|jsdelivr|ghcr\.io/i.test(line))
          return broad.push([() => true, `${file} points into this repository`]);
        const near = lines.slice(Math.max(0, i - 1), i + 2).join('\n');
        if (FETCHES.test(near)) broad.push([() => true, `${file} tells people or Claude to get this repository`]);
      });
    }

    // Other plugins of the same repository that this one calls or needs.
    for (const s of siblings) {
      const needs = JSON.stringify(manifest.dependencies ?? '').includes(s.name);
      const word = `(?<![\\w-])[\`"'*]{0,2}${escapeRe(s.name)}[\`"'*]{0,2}`;
      if (needs || new RegExp(`${word}\\s+(plugin|skill|agent|command)\\b|\\b(plugin|skill|agent|command)\\s+${word}(?![\\w-])`, 'i').test(text) || new RegExp(`(?<![\\w-])${escapeRe(s.name)}:[\\w-]`).test(text)) useTree(s.dir, `belongs to ${s.name}, which the plugin calls`);
    }
  };

  // Always relevant: they decide how every file is checked out, or the licence.
  const hasLicence = own.some((p) => /^(licen[cs]e|copying)/i.test(relTo(p, folder)));
  for (const p of outside) {
    if (/(^|\/)(\.gitattributes|\.gitmodules|\.lfsconfig)$/.test(p)) used.set(p, 'changes how the plugin files are checked out');
    if (!hasLicence && /^(licen[cs]e|copying|notice)[^/]*$/i.test(p)) used.set(p, 'the licence the plugin is under');
  }
  const start = (p) => {
    const { mode } = snap.files[p];
    const text = snap.read(p);
    const program = isCode(p) || mode === '100755' || /\.(exe|dll|so|dylib|wasm|jar|pyc|node)$/i.test(p);
    if (mode !== SUBMODULE && text === null && (program || (inside(p, folder) && !HARMLESS_BINARY.test(p))))
      broad.push([(q) => !isDocOrCi(q) && !isTest(q), `${p} cannot be read, so it may use anything`]);
    if (mode === SUBMODULE || text === null || (isTest(p) && !inside(p, folder))) return;
    if (mode === SYMLINK) {
      const target = text.startsWith('/') ? null : join(dirname(p), text.trim());
      if (target !== null && !inside(target, folder)) useTree(target, `${p} is a link to it`);
      return;
    }
    scan(p, text, inside(p, folder) && isReadme(p));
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
    const e = parse(s.read(p) ?? '')?.plugins?.find?.((x) => x?.name === name);
    if (!e) return null;
    const { version, description, source, keywords, tags, homepage, repository, author, category, name: _n, ...rest } = e;
    return JSON.stringify(rest);
  };
  if (!before.files[p] || !after.files[p]) return false;
  const a = entry(before);
  return a !== null && a === entry(after);
}

const OTHER_TOOL = /^(\.(cursor|codex|gemini|windsurf|copilot)-plugin\/plugin\.json|\.cursor\/)/;

/** Files in the plugin's folder that nothing loads, unless the plugin itself
 * refers to them. texts: [{ rel, text, words }] of everything it does load. */
function inertInside(rel, texts) {
  const picture = OTHER_TOOL.test(rel) || /\.(svg|png|jpe?g|gif|webp|ico)$/i.test(rel);
  const ci = /^\.github\//.test(rel);
  if (!picture && !ci && (rel.includes('/') || !isDocOrCi(rel))) return false;
  const base = basename(rel).toLowerCase();
  const ext = base.slice(base.lastIndexOf('.'));
  const dir = dirname(rel).toLowerCase();
  // In prose, "README.md" alone means the user's README; a path to ours means ours.
  const pointed = new RegExp(`(PLUGIN_ROOT\\}?["']?/|\\.\\.?/|\\]\\()${escapeRe(rel)}`, 'i');
  return !texts.some((t) => {
    const prose = /\.(md|txt)$/i.test(t.rel);
    if (t.text.toLowerCase().includes(rel.toLowerCase()) && (rel.includes('/') || !prose || pointed.test(t.text))) return true;
    if (!prose && t.text.includes('*' + ext)) return true;
    if (picture) return t.words.has(base) || (dir && t.words.has(basename(dir)));
    return ci && ((!GENERIC.has(base) && t.words.has(base)) || t.text.includes(dir + '/') || t.text.includes(dir));
  });
}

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
      .filter((p) => inside(p, folder) && !isDocOrCi(relTo(p, folder)) && !OTHER_TOOL.test(relTo(p, folder)))
      .map((p) => ({ rel: relTo(p, folder), text: s.read(p) }))
      .filter((t) => t.text !== null)
      .map((t) => ({ rel: t.rel, text: readable(t.rel, t.text) }))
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
      if (rel === '.claude-plugin/marketplace.json' && catalogueIsInert(before, after, p, name))
        return { ...row, matters: false, reason: "the repository's own catalogue, not used by a Sigistry install" };
      if (inertInside(rel, texts)) return { ...row, matters: false, reason: 'never loaded: documentation, CI, a picture, or a file for another tool' };
      return { ...row, matters: true, reason: "in the plugin's folder" };
    }
    const reason = (before.files[p] && whyBefore(p)) || (after.files[p] && whyAfter(p)) || null;
    return { path: p, status, scope: 'outside', matters: !!reason, reason: reason ?? 'not used by the plugin' };
  });
  return {
    verdict: now.moved || files.some((f) => f.matters) ? 'changed' : 'unrelated',
    folder: now.folder || '.',
    moved: !!now.moved,
    files,
    facts: describe(before, was.folder, after, now.folder, files),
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

function profile(snap, folder) {
  const own = Object.keys(snap.files).filter((p) => inside(p, folder)).map((p) => relTo(p, folder));
  const read = (rel) => snap.read((folder ? folder + '/' : '') + rel);
  const id = (rel) => snap.files[(folder ? folder + '/' : '') + rel]?.id;
  const manifest = parse(read('.claude-plugin/plugin.json') ?? '') ?? {};
  const parts = { skill: Object.create(null), command: Object.create(null), agent: Object.create(null) };
  const add = (kind, label, rel) => {
    const fm = frontmatter(read(rel));
    const dir = dirname(rel);
    parts[kind][label] = {
      ids: kind === 'skill' ? own.filter((p) => inside(p, dir)).map((p) => relTo(p, dir) + id(p)).sort().join() : id(rel),
      description: fm.description ?? '',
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
  for (const [event, rules] of Object.entries({ ...inline(hookFile.hooks), ...inline(manifest.hooks) }))
    hooks[event] = JSON.stringify(rules);
  const live = own.filter((p) => !isDocOrCi(p) && !/\.svg$/i.test(p)).map((p) => activeText(p, read(p) ?? '')).join('\n').replace(/[^\n]{1000}/g, '$&\n');
  return {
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
function describe(before, wasFolder, after, nowFolder, files) {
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
      if (x[k].tools !== y[k].tools) notes.push(`tool access went from ${x[k].tools || 'unrestricted'} to ${y[k].tools || 'unrestricted'}`);
      if (x[k].description !== y[k].description) notes.push(kind === 'skill' ? 'when it starts was reworded' : 'its description was reworded');
      if (notes.length) say(`The ${kind} ${k}: ${notes.join('; ')}.`, x[k].tools !== y[k].tools);
      else if (x[k].ids !== y[k].ids) say(`The ${kind} ${k} has edited instructions or files.`);
    }
  }

  const compareMaps = (x, y, label) => {
    for (const k of uniq([...Object.keys(x), ...Object.keys(y)])) {
      const s = JSON.stringify(x[k]);
      const t = JSON.stringify(y[k]);
      if (s === t) continue;
      const parts = s && t && typeof y[k] === 'object' ? uniq([...Object.keys(x[k]), ...Object.keys(y[k])]).filter((q) => JSON.stringify(x[k][q]) !== JSON.stringify(y[k][q])) : [];
      say(s === undefined ? `New ${label}: ${k}.` : t === undefined ? `Removed ${label}: ${k}.` : `Changed ${label}: ${k}${parts.length ? ` (${list(parts)})` : ''}.`, t !== undefined);
    }
  };
  compareMaps(a.mcp, b.mcp, 'MCP server');
  compareMaps(a.hooks, b.hooks, 'hook');
  const known = new Set(['version', 'license', 'description', 'mcpServers', 'hooks', 'keywords', 'homepage', 'repository', 'author', 'name', '$schema']);
  const keys = uniq([...Object.keys(a.manifest), ...Object.keys(b.manifest)]).filter(
    (k) => !known.has(k) && JSON.stringify(a.manifest[k]) !== JSON.stringify(b.manifest[k])
  );
  if (keys.length) say(`Plugin settings changed: ${list(keys)}.`, true);

  const newScripts = Object.keys(b.scripts).filter((p) => !a.scripts[p]);
  const editedScripts = Object.keys(b.scripts).filter((p) => a.scripts[p] && a.scripts[p] !== b.scripts[p]);
  const goneScripts = Object.keys(a.scripts).filter((p) => !b.scripts[p]);
  if (newScripts.length) say(`New scripts: ${list(newScripts)}.`, true);
  if (editedScripts.length) say(`Edited scripts: ${list(editedScripts)}.`, true);
  if (goneScripts.length) say(`Removed scripts: ${list(goneScripts)}.`);
  const gained = (key) => [...b[key]].filter((v) => !a[key].has(v));
  if (gained('hosts').length) say(`New web addresses in its instructions: ${list(gained('hosts'))}.`, true);
  if (gained('installs').length) say(`New install or run commands: ${list(gained('installs'), 3)}.`, true);
  if (gained('env').length) say(`New credentials it mentions: ${list(gained('env'))}.`, true);

  const labels = ['homepage', 'repository', 'author', 'keywords'].filter(
    (k) => JSON.stringify(a.manifest[k]) !== JSON.stringify(b.manifest[k])
  );
  const shown = (k) => (k !== 'keywords' && typeof b.manifest[k] === 'string' ? `${k} is now ${b.manifest[k]}` : k);
  if (labels.length) say(`Plugin details changed: ${list(labels.map(shown))}.`);

  const used = files.filter((f) => f.scope === 'outside' && f.matters);
  const sure = used.filter((f) => !f.reason.includes('may fetch'));
  if (sure.length) say(`Changed outside its folder, in files it uses: ${list(sure.map((f) => f.path))}.`, true);
  if (used.length > sure.length) say(`Changed outside its folder, in files it may download: ${list(used.filter((f) => !sure.includes(f)).map((f) => f.path))}.`, true);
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
  if (rest.length) say(`Other files in its folder changed: ${list(uniq(rest.map((f) => f.rel)))}.`);
  return facts.sort((x, y) => Number(y.more) - Number(x.more));
}
