/*
 * Prepares the renewal of external plugins: compares the verified commit with
 * the repository's newest one, reruns the checks there and writes the text the
 * owner reads. Prepares only. Nothing here can approve or merge anything.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compare } from './compare.mjs';
import { git, snapshot } from './git-snapshot.mjs';

const VERIFIER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'verify-plugins.mjs');
const SHA = /^[0-9a-f]{40}$/;
const short = (sha) => sha.slice(0, 7);
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

/** Text from other people's repositories, made safe to show in a pull request:
 * no mentions, links, references to issues, HTML, or line breaks. */
export function plain(text, max = 300) {
  let s = String(text).replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g, ' ').trim();
  if (s.length > max) s = s.slice(0, max - 3) + '...';
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/[\\`*_[\]>|~#!]/g, '\\$&')
    .replace(/[@#]/g, '$&\u2060')
    .replace(/:\/\//g, ':\u2060//')
    .replace(/(mailto|xmpp):/gi, '$1\u2060:')
    .replace(/(www)\./gi, '$1\u2060.')
    .replace(/\b(GH)-(?=\d)/gi, '$1\u2060-');
}

/** A code block no content can break out of. */
function fence(text, lang) {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = '`'.repeat(longest + 1);
  return `${ticks}${lang}\n${text}\n${ticks}`;
}

/** Fetches the given commits (and nothing else) into a temporary bare repository. */
function fetchCommits(remote, commits) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'renew-'));
  git(dir, ['init', '-q', '--bare']);
  git(dir, ['fetch', '-q', '--depth', '1', '--no-tags', remote, ...new Set(commits)]);
  return dir;
}

/** What the author's commit messages say about the files that matter. A bonus:
 * without the history the renewal is still complete. */
function authorNotes(remote, from, head, files, max = 5) {
  if (!files.length) return [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'renew-log-'));
  try {
    git(dir, ['init', '-q', '--bare']);
    git(dir, ['fetch', '-q', '--no-tags', '--depth', '500', '--filter=blob:none', remote, head], { timeout: 60000 });
    const log = git(dir, ['log', '--no-merges', '--format=%s', `${from}..${head}`, '--', ...files.slice(0, 200).map((f) => `:(literal)${f}`)], {
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
      timeout: 60000,
    });
    // Fixes and features say more than chores.
    const weight = (t) => (/^(feat|fix|security|perf)|!:|security|breaking/i.test(t) ? 0 : /^(docs|chore|ci|test|build|style|release|bump)|^merge/i.test(t) ? 2 : 1);
    const all = [...new Set(log.split('\n').filter(Boolean))].sort((x, y) => weight(x) - weight(y));
    return all.length > max ? [...all.slice(0, max), `and ${all.length - max} more commits`] : all;
  } catch {
    return [];
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The eight checks at one commit, in the same verifier that CI runs. */
function runChecks(gitDir, commit, folder, entry) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'renew-check-'));
  try {
    const tree = path.join(tmp, 'tree');
    git(tmp, ['clone', '-q', '--no-checkout', gitDir, tree]);
    git(tree, ['fetch', '-q', gitDir, commit]);
    git(tree, ['checkout', '-q', commit]);
    const entryFile = path.join(tmp, 'entry.json');
    fs.writeFileSync(entryFile, JSON.stringify(entry));
    const args = [VERIFIER, path.join(tree, folder), '--entry', entryFile, '--json'];
    let out;
    try {
      out = execFileSync(process.execPath, args, { encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      out = e.stdout; // exit 1 with a report means a check failed
      if (!out) throw e;
    }
    return JSON.parse(out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// What a reviewer should read first.
const NOISE = /\.(svg|png|jpe?g|gif|lock)$|(^|\/)(sbom[^/]*|CITATION\.cff|codemeta\.json|package-lock\.json)$/i;
const RANK = [/(^|\/)(plugin\.json|\.mcp\.json|hooks\.json)$/, /(^|\/)(skills|commands|agents|hooks)\//, /\.(sh|bash|zsh|mjs|cjs|js|ts|py|rb|ps1)$/, /\.(md|json|toml|ya?ml|txt)$/i];
const rank = (p) => (RANK.findIndex((re) => re.test(p)) + RANK.length + 1) % (RANK.length + 1);

/** Text diff of what matters, most important files first, short enough to read in place. */
function excerpt(gitDir, from, to, result, maxLines = 120, maxChars = 12000) {
  const files = result.files.filter((f) => (f.matters || (f.scope === 'plugin' && !/^(.*\/)?\.github\//.test(f.path))) && !NOISE.test(f.path)).map((f) => f.path);
  const blocks = []; // one per file
  for (let r = 0; r <= RANK.length; r++) {
    const group = files.filter((p) => rank(p) === r).slice(0, 200);
    if (!group.length) continue;
    const text = git(gitDir, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '-M40', '-U1', from, to, '--', ...group.map((f) => `:(literal)${f}`)]);
    for (const block of text.trimEnd().split(/^diff --git .*$/m)) {
      const lines = block.split('\n').filter((l) => l && !/^(index |similarity |dissimilarity |new file |deleted file |old mode |new mode |rename )/.test(l));
      if (lines.length) blocks.push(lines);
    }
  }
  const total = blocks.reduce((n, l) => n + l.length, 0);
  if (!total) return null;
  // Every file gets a share, so that a long one cannot hide the rest.
  const share = Math.max(12, Math.floor(maxLines / blocks.length));
  let spare = maxLines - blocks.reduce((n, l) => n + Math.min(l.length, share), 0);
  const shown = [];
  let size = 0;
  for (const lines of blocks) {
    const extra = Math.max(0, Math.min(lines.length - share, spare));
    spare -= extra;
    for (const line of lines.slice(0, share + extra)) {
      // eslint-disable-next-line no-control-regex
      const safe = line.replace(/[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069]/g, '\ufffd');
      const clean = safe.length > 300 ? safe.slice(0, 285) + ' [line cut]' : safe;
      if ((size += clean.length + 1) > maxChars || shown.length >= maxLines) break;
      shown.push(clean);
    }
  }
  const lines = { length: total };
  return { text: shown.join('\n'), cut: lines.length - shown.length };
}

/**
 * members: [{ name, entry }] with entries whose source is a pinned git-subdir.
 * Returns one result per plugin.
 */
export function analyse({ repo, remote, head, members }) {
  if (!SHA.test(head)) throw new Error('head is not a full commit id');
  const pins = members.map((m) => m.entry.source.sha);
  const dir = fetchCommits(remote, [...pins, head]);
  try {
    const after = snapshot(dir, head);
    return members.map(({ name, entry }) => {
      const from = entry.source.sha;
      const wasPath = entry.source.path ?? '.';
      const result = compare({ before: snapshot(dir, from), after, path: wasPath, name, repo });
      const base = { name, from, to: head, wasPath, ...result };
      if (result.verdict === 'blocked') return { ...base, ok: false, checks: [] };
      const manifestPath = path.posix.join(result.folder, '.claude-plugin/plugin.json');
      let manifest = {};
      try {
        manifest = JSON.parse(after.read(manifestPath) ?? '{}');
      } catch {
        /* the manifest check reports it */
      }
      const version = typeof manifest.version === 'string' ? manifest.version : entry.version;
      const next = {
        ...entry,
        ...(version ? { version } : {}),
        ...(typeof manifest.license === 'string' && entry.license ? { license: manifest.license } : {}),
        source: { ...entry.source, path: result.folder, sha: head },
      };
      const { ok, checks } = runChecks(dir, head, result.folder, next);
      const touched = result.files.some((f) => f.matters && f.scope === 'plugin');
      return {
        ...base,
        ok,
        checks,
        version,
        wasVersion: entry.version,
        next,
        // Claude Code offers no update while the version stays the same.
        // The author moved the repository: the listing should follow.
        newHome: typeof manifest.repository === 'string' && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/?$/.test(manifest.repository) && !entry.source.url.toLowerCase().startsWith(manifest.repository.toLowerCase().replace(/\/$|\.git$/g, '')) ? manifest.repository : null,
        heldBack: touched && version === entry.version,
        notes: authorNotes(remote, from, head, result.files.filter((f) => f.matters).map((f) => f.path)),
        excerpt: excerpt(dir, from, head, result, Math.ceil(120 / members.length), Math.ceil(30000 / members.length)),
      };
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const marker = (repo, head) => `<!-- renewal ${repo}@${head} -->`;
/** Only the last line counts: the text above it quotes other people. */
export const readMarker = (body) => body?.match(/(?:^|\n)<!-- renewal ([\w.-]+\/[\w.-]+)@([0-9a-f]{40}) -->\s*$/)?.slice(1) ?? null;
export const branchFor = (repo) => `renew/${repo.toLowerCase()}`;

function section(r, repo, alone) {
  const out = [];
  const ignored = r.files.filter((f) => !f.matters);
  const heading = r.verdict === 'unrelated' ? `**Nothing found that affects ${r.name}.**` : `**${r.name} changed.**`;
  if (!alone) out.push(`### ${r.name}`, '');
  if (r.verdict === 'unrelated') {
    out.push(`${heading} ${plural(r.files.length, 'file')} changed in its repository, and no link from the plugin to ${r.files.length === 1 ? 'it' : 'any of them'} was found.`);
  } else if (r.verdict === 'blocked') {
    out.push(`**${r.name} cannot be renewed:** ${plain(r.problem)}.`);
  } else {
    out.push(`${heading} What is different:`, '');
    const facts = r.facts.length ? r.facts : [{ text: 'Files in its folder changed, with no difference in skills, commands, agents, hooks or servers.' }];
    out.push(...facts.slice(0, 25).map((f) => `- ${f.more ? '**Look here:** ' : ''}${plain(f.text, 400)}`));
    if (facts.length > 25) out.push(`- and ${facts.length - 25} more, see the full comparison`);
  }
  if (r.notes?.length) out.push('', "The author's commit messages say (not checked):", ...r.notes.map((n) => `- ${plain(n, 160)}`));
  if (r.checks.length) {
    const failed = r.checks.filter((c) => c.status === 'fail');
    const passed = r.checks.filter((c) => c.status === 'pass').length;
    const na = r.checks.length - passed - failed.length;
    out.push('');
    out.push(
      failed.length
        ? `Checks at the new commit: ${failed.length} of ${r.checks.length} **failed**.`
        : `Checks at the new commit: all pass (${passed} passed${na ? `, ${na} not applicable` : ''}).`
    );
    out.push(...failed.map((c) => `- ${c.title}: ${plain(c.detail, 500)}`));
  }
  if (r.heldBack)
    out.push('', `The version is still ${plain(r.version ?? 'not set')}, so people who already installed it keep their old copy until the author raises it.`);
  if (r.newHome) out.push('', `The author now gives another address for the repository: ${plain(r.newHome)}. This pull request does not change the address in the listing.`);
  if (r.excerpt?.text) {
    const more = r.excerpt.cut ? `\n\n${plural(r.excerpt.cut, 'more line')} in the full comparison.` : '';
    if (r.verdict === 'unrelated') out.push('', 'Its own documentation was edited. That is not loaded by Claude Code, but read the changed lines before you approve.');
    out.push('', '<details><summary>Changed lines</summary>', '', fence(r.excerpt.text, 'diff') + more, '', '</details>');
  }
  if (ignored.length) {
    const rows = ignored.slice(0, 30).map((f) => `- ${plain(f.path, 200)}: ${plain(f.reason)}`);
    if (ignored.length > 30) rows.push(`- and ${ignored.length - 30} more`);
    out.push('', `<details><summary>${plural(ignored.length, 'change')} left out, and why</summary>`, '', ...rows, '', '</details>');
  }
  return out;
}

/** Turns results into at most one pull request and one issue for a repository. */
export function plan({ repo, head, results }) {
  const ready = results.filter((r) => r.ok);
  const stuck = results.filter((r) => !r.ok);
  const names = (list) => {
    const n = list.map((r) => r.name);
    return n.length > 3 ? `${n.slice(0, 3).join(', ')} and ${n.length - 3} more` : n.length > 1 ? `${n.slice(0, -1).join(', ')} and ${n.at(-1)}` : n[0];
  };
  const compareLink = (r) => `[Full comparison](https://github.com/${repo}/compare/${r.from}...${r.to})`;
  // GitHub refuses a text over 65536 characters: the diff goes first, then the details.
  const text = (list, closing) => {
    const write = (rows) => [...rows.flatMap((r) => [...section(r, repo, rows.length === 1), '', compareLink(r), '']), closing, '', marker(repo, head)].join('\n');
    const full = write(list);
    if (full.length < 60000) return full;
    const small = write(list.map((r) => ({ ...r, excerpt: null, notes: [] })));
    if (small.length < 60000) return small;
    return [`${plural(list.length, 'plugin')} changed, too much to list here.`, '', ...list.slice(0, 100).map((r) => `- ${r.name}: ${compareLink(r)}`), '', closing, '', marker(repo, head)].join('\n');
  };

  const out = { repo, head, branch: branchFor(repo), pull: null, issue: null };
  if (ready.length) {
    const changed = ready.filter((r) => r.verdict !== 'unrelated');
    const what = !changed.length
      ? `nothing found that affects ${ready.length > 1 ? 'them' : 'it'}`
      : changed.length === ready.length
        ? 'changes to review'
        : `changes to review in ${names(changed)}`;
    out.pull = {
      title: `Renew ${names(ready)} at ${short(head)}: ${what}`,
      body: text(ready, `Merging this approves commit \`${short(head)}\` and renews the badge. Nothing is merged without you.`),
      edits: ready.map((r) => ({ name: r.name, sha: head, path: r.next.source.path, version: r.next.version, license: r.next.license })),
    };
  }
  if (stuck.length)
    out.issue = {
      title: `Cannot renew ${names(stuck)} yet`,
      body: text(stuck, 'There is nothing to approve yet, and the badge stays outdated. If the finding is right, the author has to push a fix; the next daily check then opens a pull request by itself. If a check is wrong, change its rule here.'),
    };
  return out;
}

/** Applies the edits of a plan to the text of marketplace.json, touching only the pinned entries. */
export function applyEdits(source, edits) {
  const data = JSON.parse(source);
  for (const e of edits) {
    const entry = data.plugins.find((p) => p.name === e.name);
    if (!entry?.source?.sha) throw new Error(`${e.name} has no pinned entry`);
    entry.source.sha = e.sha;
    if ((entry.source.path ?? '.') !== e.path) entry.source.path = e.path;
    if (e.version) entry.version = e.version;
    if (e.license && entry.license) entry.license = e.license;
  }
  return JSON.stringify(data, null, 2) + (source.endsWith('\n') ? '\n' : '');
}
