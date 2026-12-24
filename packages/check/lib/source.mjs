/*
 * Looks a plugin up at its own public source, at the moment of the check.
 *
 * Git asks the plugin's own host (usually github.com) for the names and hashes
 * of the files at the installed commit. File contents are not downloaded, apart
 * from links and .gitattributes, which are needed to compare correctly. Nothing
 * from a repository is run and no working copy is made. What git receives is
 * checked against the commit id, so a wrong answer cannot pass for the commit.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { execCode, fingerprint, parseLsTree } from './fingerprint.mjs';
import { installedForm } from './installed.mjs';

const HISTORY = 500;
const REVIEWS = 'sigistry/marketplace';
const FORMER = { 'clauderegistry/marketplace': REVIEWS };
const FULL = /^[0-9a-f]{40}$/;
const same = (repo) => { const r = String(repo).toLowerCase(); return FORMER[r] ?? r; };

const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.ext.allow=never', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false',
  '-c', 'fetch.negotiationAlgorithm=noop', '-c', 'core.askPass=true', '-c', 'credential.interactive=false'];
const env = () => ({
  ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true', SSH_ASKPASS: 'true', GCM_INTERACTIVE: 'never', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', LC_ALL: 'C',
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes -o ConnectTimeout=15',
  GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, GIT_OBJECT_DIRECTORY: undefined,
});

function git(dir, args, { input, timeout = 60000 } = {}) {
  return new Promise((ok, no) => {
    const c = spawn('git', [...SAFE, ...args], { cwd: dir, env: env(), windowsHide: true });
    const out = [];
    let err = '';
    let late = false;
    const t = setTimeout(() => { late = true; c.kill('SIGKILL'); }, timeout);
    c.stdout.on('data', (d) => out.push(d));
    c.stderr.on('data', (d) => { if (err.length < 4000) err += d; });
    c.stdin.on('error', () => {});
    c.on('error', (e) => { clearTimeout(t); no(new Error(e.code === 'ENOENT' ? 'git is not installed' : e.message)); });
    c.on('close', (code) => {
      clearTimeout(t);
      if (code === 0) ok(Buffer.concat(out).toString('utf8'));
      else no(new Error(late ? 'it took too long to answer' : err.trim() || `git ${args[0]} stopped`));
    });
    c.stdin.end(input ?? '');
  });
}

/** The address to ask, or null when there is no public place to look. */
export function address(repo) {
  if (typeof repo !== 'string' || /[\s"\\\u0000-\u001f]/.test(repo)) return null;
  if (/^[\w-]+\/[\w.-]+$/.test(repo)) return `https://github.com/${repo}`;
  if (/^https:\/\/[\w.-]+(:\d+)?\/./.test(repo) || /^ssh:\/\/[\w@.-]+(:\d+)?\/./.test(repo) || /^[\w.-]+@[\w.-]+:[\w./~-]+$/.test(repo)) return repo;
  return null;
}

/** Why a question failed, in words: the version is gone, the repository is, or nobody answered. */
function reason(e, repo) {
  const m = e.message;
  if (/not our ref|unadvertised object|couldn't find remote ref|no such remote ref|did not send all necessary|remote error: upload-pack/i.test(m)) return { gone: true, detail: `${repo} no longer has this version` };
  if (/repository.*not found|not found|authentication failed|could not read (username|password)|permission denied|access denied|does not appear to be a git repository|error: 40[134]/i.test(m)) return { gone: true, detail: `${repo} is not public, or no longer exists` };
  return { unreached: true, detail: `could not ask ${repo}: ${m.split('\n').filter((l) => /fatal|error|git|took/i.test(l)).pop()?.replace(/^(fatal|error): /, '').slice(0, 160) ?? 'no answer'}` };
}

/** One public repository, read into a temporary folder that is removed afterwards. */
class Remote {
  constructor(repo, tmp) { this.repo = repo; this.tmp = tmp; this.texts = new Map(); }
  async open() {
    this.dir = fs.mkdtempSync(path.join(this.tmp, 'r-'));
    await git(this.dir, ['init', '-q', '--bare']);
    await git(this.dir, ['remote', 'add', 'origin', address(this.repo)]);
  }
  fetch(filter, depth, ...what) { return git(this.dir, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', '--recurse-submodules=no', `--filter=${filter}`, `--depth=${depth}`, 'origin', ...what]); }
  /** Commits on the main branch, newest first, without any files. */
  main() {
    return this.log ??= (async () => {
      await this.fetch('tree:0', HISTORY, '+HEAD:refs/main');
      const ids = (await git(this.dir, ['rev-list', 'refs/main'])).trim().split('\n');
      return { ids, set: new Set(ids), head: ids[0] };
    })();
  }
  /** Whether a commit is on some branch or tag. null when the history is too long to say. */
  async published(sha) {
    const main = await this.main();
    if (main.set.has(sha)) return true;
    await this.fetch('tree:0', HISTORY, '+refs/heads/*:refs/all/heads/*', '+refs/tags/*:refs/all/tags/*');
    const all = new Set((await git(this.dir, ['rev-list', '--all'])).trim().split('\n'));
    if (all.has(sha)) return true;
    // A history cut off at the limit leaves its last commits marked as shallow.
    const cut = path.join(this.dir, 'shallow');
    const ends = fs.existsSync(cut) ? fs.readFileSync(cut, 'utf8').trim().split('\n').filter((c) => c !== sha && all.has(c)) : [];
    return ends.length ? null : false;
  }
  async blobs(ids) {
    ids = [...new Set(ids)].filter((id) => !this.texts.has(id)).slice(0, 5000);
    if (!ids.length) return;
    await git(this.dir, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', '--recurse-submodules=no', '--filter=blob:none', '--stdin', 'origin'], { input: ids.join('\n') + '\n' });
    for (const id of ids) { try { this.texts.set(id, await git(this.dir, ['cat-file', 'blob', id])); } catch { this.texts.set(id, null); } }
  }
  /** The files of one commit. */
  commit(sha) {
    this.commits ??= new Map();
    if (!this.commits.has(sha)) this.commits.set(sha, (async () => {
      await this.fetch('blob:none', 1, sha);
      const { entries, submodules } = parseLsTree(await git(this.dir, ['ls-tree', '-r', '-z', sha]));
      return { entries, submodules, date: (await git(this.dir, ['log', '-1', '--format=%cs', sha])).trim() };
    })());
    return this.commits.get(sha);
  }
  /** Every genuine form of a plugin's folder at a commit. */
  async folder(sha, dir) {
    const { entries, submodules, date } = await this.commit(sha);
    const at = dir ? dir + '/' : '';
    const own = entries.filter((e) => e.path.startsWith(at));
    if (!own.length) return null;
    const plain = own.map((e) => ({ ...e, path: e.path.slice(at.length) }));
    const forms = [plain];
    if (own.some((e) => e.link)) {
      await this.blobs(entries.filter((e) => e.link).map((e) => e.id));
      for (const wide of [true, false]) { const f = installedForm(entries, dir, (id) => this.texts.get(id), { wide }); if (f?.entries.length) forms.push(f.entries); }
    }
    return { forms, date, sub: submodules.filter((s) => s.startsWith(at)).map((s) => s.slice(at.length)), crlf: await this.windowsFiles(sha, entries, at, own) };
  }
  /** Files that the author gives Windows line endings on every system. null when git is too old to say. */
  async windowsFiles(sha, entries, at, own) {
    const attrs = entries.filter((e) => /(^|\/)\.gitattributes$/.test(e.path) && !e.link);
    if (!attrs.length) return new Set();
    await this.blobs(attrs.map((e) => e.id));
    if (!attrs.some((e) => /eol=crlf/.test(this.texts.get(e.id) ?? ''))) return new Set();
    try {
      const rows = (await git(this.dir, ['check-attr', `--source=${sha}`, '-z', '--stdin', 'eol'], { input: own.filter((e) => !e.link).map((e) => e.path + '\0').join('') })).split('\0');
      const out = new Set();
      for (let i = 0; i + 2 < rows.length; i += 3) if (rows[i + 2] === 'crlf') out.add(rows[i].slice(at.length).normalize('NFC'));
      return out;
    } catch { return null; }
  }
}

/** The plugins Sigistry has reviewed, from its public list: [{ id, repo, path, commit, date }]. */
async function reviews(remote) {
  const { head } = await remote.main();
  const { entries } = await remote.commit(head);
  const read = async (p) => { const e = entries.find((x) => x.path === p); await remote.blobs([e.id]); return JSON.parse(remote.texts.get(e.id)).plugins; };
  const verified = await read('.claude-plugin/verified.json');
  const market = await read('.claude-plugin/marketplace.json');
  const tidy = (p) => path.posix.normalize(String(p || '.')).replace(/^\.(\/|$)|\/+$/g, '');
  const out = [];
  for (const [id, v] of Object.entries(verified)) {
    if (!['verified', 'stale', 'attested'].includes(v.status)) continue;
    const local = market.find((m) => m.name === id)?.source;
    if (FULL.test(v.commit ?? '') && v.repo) out.push({ id, repo: v.repo, path: tidy(v.path), commit: v.commit, date: v.date });
    else if (typeof local === 'string') out.push({ id, repo: REVIEWS, path: tidy(local), commit: head, date: v.date });
  }
  return out;
}

async function lookUpOne(item, remote, reviewed) {
  try {
    let sha = item.commit;
    let guessed = false;
    if (!FULL.test(sha ?? '')) {
      const main = await remote.main();
      const hits = /^[0-9a-f]{7,39}$/.test(sha ?? '') ? main.ids.filter((c) => c.startsWith(sha)) : [];
      if (hits.length === 1) [sha] = hits;
      else { guessed = sha ? `commit ${sha.slice(0, 12)} was not found in ${remote.repo}` : 'the list of installs does not say which version this is'; sha = main.head; }
    }
    const f = await remote.folder(sha, item.path);
    if (!f) return { gone: true, detail: `${remote.repo} has no folder ${item.path} at ${sha.slice(0, 7)}` };
    const out = { ...f, commit: sha, guessed };
    // GitHub also answers for commits that exist only in somebody's fork.
    const published = guessed ? true : await remote.published(sha).catch(() => null);
    if (published === false) out.note = 'this commit is on no branch or tag of the repository: it was replaced since, or it comes from a fork';
    const review = reviewed.find((r) => same(r.repo) === same(remote.repo) && r.path === item.path);
    if (review) {
      const theirs = review.commit === sha ? f : await remote.folder(review.commit, item.path).catch(() => null);
      if (theirs && fingerprint(theirs.forms[0]) === fingerprint(f.forms[0]) && execCode(theirs.forms[0]) === execCode(f.forms[0])
        && theirs.forms.length === f.forms.length && theirs.forms.every((x, i) => fingerprint(x) === fingerprint(f.forms[i]))) out.review = { id: review.id, date: review.date };
    }
    return out;
  } catch (e) { return reason(e, remote.repo); }
}

/**
 * Ask the public source of every item that has one. Answers go into item.source.
 * Returns { problem } when Sigistry's own list of reviews could not be read.
 */
export async function lookUp(items, { jobs = 8 } = {}) {
  const wanted = items.filter((i) => i.dir && !i.missing && i.repo && address(i.repo));
  if (!wanted.length) return {};
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sigistry-'));
  const stop = () => { fs.rmSync(tmp, { recursive: true, force: true }); process.exit(130); };
  process.once('SIGINT', stop);
  try {
    const remotes = new Map();
    const remote = (repo) => {
      const k = same(repo);
      if (!remotes.has(k)) { const r = new Remote(repo, tmp); remotes.set(k, r.open().then(() => r)); remotes.get(k).catch(() => {}); }
      return remotes.get(k);
    };
    let problem;
    const list = (async () => { try { return await reviews(await remote(REVIEWS)); } catch (e) { problem = `The list of reviewed plugins could not be read (${reason(e, REVIEWS).detail}).`; return []; } })();
    // Plugins of one repository share its folder, so they are asked for one after the other.
    const groups = new Map();
    for (const i of wanted) { const k = same(i.repo); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(i); }
    const queue = [...groups.values()].sort((a, b) => b.length - a.length);
    await Promise.all(Array.from({ length: jobs }, async () => {
      while (queue.length) {
        const group = queue.shift();
        let r;
        try { r = await remote(group[0].repo); } catch (e) { for (const i of group) i.source = { unreached: true, detail: e.message.split('\n').pop() }; continue; }
        const reviewed = await list;
        for (const i of group) i.source = await lookUpOne(i, r, reviewed);
      }
    }));
    return { problem };
  } finally {
    process.removeListener('SIGINT', stop);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}
