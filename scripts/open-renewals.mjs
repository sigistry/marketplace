#!/usr/bin/env node
/*
 * Opens or refreshes the pull requests prepared by check-external-drift.mjs
 * --prepare <dir>. One pull request per repository, on its own renew/ branch,
 * changing nothing but the pinned entry in marketplace.json.
 *
 * It never merges, never approves, never touches a branch a person has
 * committed to, and does not bring back a renewal the owner closed.
 *
 * Usage: node scripts/open-renewals.mjs <dir> [--dry-run]
 * Needs GITHUB_TOKEN and GITHUB_REPOSITORY.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyEdits, branchFor, readMarker } from './lib/renewal.mjs';

const BOT = { name: 'sigistry-bot', email: 'actions@users.noreply.github.com' };
const MANIFEST = '.claude-plugin/marketplace.json';
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

export function github({ token, repository, api = 'https://api.github.com' }) {
  return async (method, route, body) => {
    const res = await fetch(`${api}/repos/${repository}${route}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'sigistry-renewals',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body && JSON.stringify(body),
    });
    if (res.status === 204) return null;
    const json = await res.json().catch(() => null);
    if (!res.ok) throw Object.assign(new Error(`${method} ${route}: ${res.status} ${json?.message ?? ''}`), { status: res.status });
    return json;
  };
}

const orNull = (promise) => promise.catch((e) => (e.status === 404 ? null : Promise.reject(e)));

/** Every issue and pull request the bot has opened, newest first. */
async function botItems(call) {
  const found = [];
  for (let page = 1; page <= 50; page++) {
    const rows = await call('GET', `/issues?state=all&per_page=100&page=${page}`);
    for (const x of rows) {
      const mark = x.user?.type === 'Bot' && readMarker(x.body);
      if (mark) found.push({ ...x, repo: mark[0], head: mark[1], isPull: !!x.pull_request, merged: !!x.pull_request?.merged_at });
    }
    if (rows.length < 100) return found;
  }
  throw new Error('more than 5000 issues and pull requests; not guessing');
}

/** Closed by a person, for exactly this commit: a decision, not a gap to fill. */
async function declined(call, items, head) {
  for (const x of items.filter((i) => i.state === 'closed' && !i.merged && i.head === head)) {
    if ((await call('GET', `/issues/${x.number}`)).closed_by?.type !== 'Bot') return true;
  }
  return false;
}

/** The plan comes from the job that reads other people's code, so nothing in it
 * is taken on trust: it may only move the pin of plugins from its own repository. */
function checkPlan(p, source) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(p.repo) || !/^[0-9a-f]{40}$/.test(p.head)) throw new Error('the plan names no valid repository and commit');
  const { plugins } = JSON.parse(source);
  for (const e of p.pull.edits) {
    const from = plugins.find((x) => x.name === e.name)?.source;
    if (!from?.sha || from.url?.replace(/\.git$/, '').toLowerCase() !== `https://github.com/${p.repo}`.toLowerCase()) throw new Error(`${e.name} is not pinned to ${p.repo}`);
    if (e.sha !== p.head) throw new Error(`${e.name}: the plan pins another commit`);
    if (e.path.startsWith('/') || e.path.split('/').includes('..')) throw new Error(`${e.name}: the folder leaves the repository`);
    if (e.version && !/^\d+\.\d+\.\d+[\w.+-]{0,60}$/.test(e.version)) throw new Error(`${e.name}: odd version`);
    if (e.license && (typeof e.license !== 'string' || !/^[\w .()+-]{1,60}$/.test(e.license))) throw new Error(`${e.name}: odd licence`);
  }
}

async function openPull(ctx, p, mine) {
  const { call, base, reviewer, log, wait } = ctx;
  const open = mine.find((x) => x.state === 'open');
  if (!open && (await declined(call, mine, p.head))) return log(`CLOSED  ${p.repo}: the owner closed this renewal; waiting for a newer commit`);

  let detail = open && (await call('GET', `/pulls/${open.number}`));
  let branch = detail ? detail.head.ref : branchFor(p.repo);
  if (!branch.startsWith('renew/')) return log(`KEPT    ${p.repo}: #${open.number} is on a branch of its own`);
  let ref = await orNull(call('GET', `/git/ref/heads/${branch}`));
  const tip = ref && (await call('GET', `/git/commits/${ref.object.sha}`));
  if (tip && (tip.author.name !== BOT.name || ![BOT.name, 'GitHub'].includes(tip.committer.name))) {
    if (open) return log(`KEPT    ${p.repo}: a person has worked on #${open.number}`);
    branch += `-${p.head.slice(0, 7)}`; // their work stays where it is
    ref = await orNull(call('GET', `/git/ref/heads/${branch}`));
  }
  const manifestAt = async (sha) => {
    const file = await call('GET', `/contents/${MANIFEST}?ref=${sha}`);
    if (file.encoding !== 'base64') throw new Error('marketplace.json is too large for this API');
    return Buffer.from(file.content, 'base64').toString('utf8');
  };
  const main = await call('GET', `/git/ref/heads/${base}`);
  const source = await manifestAt(main.object.sha);
  checkPlan(p, source);
  const content = applyEdits(source, p.pull.edits);
  if (content === source) return log(`DONE    ${p.repo}: already pinned to ${p.head.slice(0, 7)}`);

  // An open pull request that already offers this change is left alone, so that
  // an approval in progress is not reset for nothing. GitHub works out whether
  // it still merges only after being asked.
  if (open && open.head === p.head) {
    const offered = await manifestAt(ref.object.sha);
    if (applyEdits(offered, p.pull.edits) === offered) {
      for (let i = 0; detail.mergeable === null && i < 6; i++) {
        await wait(2000);
        detail = await call('GET', `/pulls/${open.number}`);
      }
      if (detail.mergeable !== false) return log(`OPEN    ${p.repo}: #${open.number} is waiting for approval`);
    }
  }

  const mainCommit = await call('GET', `/git/commits/${main.object.sha}`);
  const blob = await call('POST', '/git/blobs', { content, encoding: 'utf-8' });
  const tree = await call('POST', '/git/trees', {
    base_tree: mainCommit.tree.sha,
    tree: [{ path: MANIFEST, mode: '100644', type: 'blob', sha: blob.sha }],
  });
  const commit = await call('POST', '/git/commits', { message: p.pull.title, tree: tree.sha, parents: [main.object.sha], author: BOT, committer: BOT });
  if (ref) await call('PATCH', `/git/refs/heads/${branch}`, { sha: commit.sha, force: true });
  else await call('POST', '/git/refs', { ref: `refs/heads/${branch}`, sha: commit.sha });

  let number = open?.number;
  if (open) await call('PATCH', `/pulls/${number}`, { title: p.pull.title, body: p.pull.body });
  else {
    number = (await call('POST', '/pulls', { title: p.pull.title, body: p.pull.body, head: branch, base, maintainer_can_modify: true })).number;
    if (reviewer)
      await call('POST', `/pulls/${number}/requested_reviewers`, { reviewers: [reviewer] }).catch((e) => log(`NOTE    could not ask ${reviewer} for a review: ${e.message}`));
  }
  // Pull requests opened with the workflow token do not start other workflows, so
  // the full verification is started by hand on the branch and shows up on it.
  await call('POST', '/actions/workflows/verify.yml/dispatches', { ref: branch }).catch((e) => log(`NOTE    could not start verification: ${e.message}`));
  log(`${open ? 'UPDATED' : 'OPENED '} ${p.repo}: #${number} ${p.pull.title}`);
}

async function report({ call, log }, p, mine) {
  const open = mine.find((i) => i.state === 'open');
  if (!open) {
    if (await declined(call, mine, p.head)) return log(`CLOSED  ${p.repo}: the owner closed this report; waiting for a newer commit`);
    const made = await call('POST', '/issues', { title: p.issue.title, body: p.issue.body });
    log(`ISSUE   ${p.repo}: #${made.number} ${p.issue.title}`);
  } else if (open.head !== p.head || open.title !== p.issue.title) {
    await call('PATCH', `/issues/${open.number}`, { title: p.issue.title, body: p.issue.body });
    log(`ISSUE   ${p.repo}: #${open.number} refreshed`);
  }
}

export async function publish({ dir, call, base = 'main', reviewer, log = console.log, wait = sleep }) {
  const read = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const plans = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'pending.json').sort().map(read);
  const pending = new Set(read('pending.json'));
  const ctx = { call, base, reviewer, log, wait };
  let failures = 0;
  const attempt = async (what, work) => {
    try {
      await work();
    } catch (e) {
      failures++;
      log(`::error::${what}: ${e.message}`);
    }
  };
  // Without the list of what exists, anything opened now could be a duplicate.
  let items;
  await attempt('list what is open', async () => (items = await botItems(call)));
  if (!items) return failures;

  for (const p of plans) {
    const mine = (isPull) => items.filter((x) => x.repo === p.repo && x.isPull === isPull);
    if (p.pull) await attempt(`renewal of ${p.repo}`, () => openPull(ctx, p, mine(true)));
    if (p.issue) await attempt(`report on ${p.repo}`, () => report(ctx, p, mine(false)));
  }
  // Tidy up what no longer applies: the author bumped the pin, or fixed the problem.
  for (const x of items.filter((i) => i.state === 'open')) {
    const p = plans.find((q) => q.repo === x.repo);
    if (p ? p[x.isPull ? 'pull' : 'issue'] : pending.has(x.repo)) continue;
    await attempt(`close #${x.number}`, async () => {
      await call('PATCH', `/issues/${x.number}`, { state: 'closed' });
      log(`CLOSED  #${x.number}: no longer needed`);
    });
  }
  return failures;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (process.argv.includes('--dry-run')) {
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'pending.json')) {
      const p = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      for (const x of [p.pull, p.issue]) if (x) console.log(`\n=== ${x.title}\n\n${x.body}`);
    }
    process.exit(0);
  }
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repository, GITHUB_API_URL: api, REVIEWER: reviewer } = process.env;
  if (!token || !repository) {
    console.error('GITHUB_TOKEN and GITHUB_REPOSITORY are needed.');
    process.exit(2);
  }
  const failures = await publish({ dir, call: github({ token, repository, api }), reviewer });
  process.exit(failures ? 1 : 0);
}
