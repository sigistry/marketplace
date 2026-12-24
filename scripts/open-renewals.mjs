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

async function openPull(call, owner, base, p, reviewer, log) {
  const pulls = await call('GET', `/pulls?state=all&per_page=100&head=${encodeURIComponent(`${owner}:${p.branch}`)}`);
  const same = pulls.filter((x) => readMarker(x.body)?.[1] === p.head);
  const open = pulls.find((x) => x.state === 'open');
  if (!open && same.some((x) => !x.merged_at)) return log(`CLOSED  ${p.repo}: the owner closed this renewal; waiting for a newer commit`);

  const ref = await orNull(call('GET', `/git/ref/heads/${p.branch}`));
  if (ref) {
    const tip = await call('GET', `/git/commits/${ref.object.sha}`);
    if (open && tip.author.name !== BOT.name) return log(`KEPT    ${p.repo}: a person has worked on #${open.number}`);
  }
  const main = await call('GET', `/git/ref/heads/${base}`);
  const mainCommit = await call('GET', `/git/commits/${main.object.sha}`);
  const file = await call('GET', `/contents/${MANIFEST}?ref=${main.object.sha}`);
  const source = Buffer.from(file.content, 'base64').toString('utf8');
  const content = applyEdits(source, p.pull.edits);
  if (content === source) return log(`DONE    ${p.repo}: already pinned to ${p.head.slice(0, 7)}`);

  // An open pull request that already offers exactly this is left alone, so that
  // an approval in progress is not reset for nothing.
  if (open && same.includes(open) && open.body === p.pull.body) {
    const detail = await call('GET', `/pulls/${open.number}`);
    if (detail.mergeable !== false) return log(`OPEN    ${p.repo}: #${open.number} is waiting for approval`);
  }

  const blob = await call('POST', '/git/blobs', { content, encoding: 'utf-8' });
  const tree = await call('POST', '/git/trees', {
    base_tree: mainCommit.tree.sha,
    tree: [{ path: MANIFEST, mode: '100644', type: 'blob', sha: blob.sha }],
  });
  const commit = await call('POST', '/git/commits', { message: p.pull.title, tree: tree.sha, parents: [main.object.sha], author: BOT });
  if (ref) await call('PATCH', `/git/refs/heads/${p.branch}`, { sha: commit.sha, force: true });
  else await call('POST', '/git/refs', { ref: `refs/heads/${p.branch}`, sha: commit.sha });

  let number = open?.number;
  if (open) await call('PATCH', `/pulls/${number}`, { title: p.pull.title, body: p.pull.body });
  else {
    number = (await call('POST', '/pulls', { title: p.pull.title, body: p.pull.body, head: p.branch, base, maintainer_can_modify: true })).number;
    if (reviewer)
      await call('POST', `/pulls/${number}/requested_reviewers`, { reviewers: [reviewer] }).catch((e) => log(`NOTE    could not ask ${reviewer} for a review: ${e.message}`));
  }
  // Pull requests opened with the workflow token do not start other workflows, so
  // the full verification is started by hand on the branch and shows up on it.
  await call('POST', '/actions/workflows/verify.yml/dispatches', { ref: p.branch }).catch((e) => log(`NOTE    could not start verification: ${e.message}`));
  log(`${open ? 'UPDATED' : 'OPENED '} ${p.repo}: #${number} ${p.pull.title}`);
}

async function report(call, issues, p, log) {
  const open = issues.find((i) => readMarker(i.body)?.[0] === p.repo);
  if (!open) {
    const made = await call('POST', '/issues', { title: p.issue.title, body: p.issue.body });
    log(`ISSUE   ${p.repo}: #${made.number} ${p.issue.title}`);
  } else if (open.body !== p.issue.body) {
    await call('PATCH', `/issues/${open.number}`, { title: p.issue.title, body: p.issue.body });
    log(`ISSUE   ${p.repo}: #${open.number} refreshed`);
  }
}

export async function publish({ dir, call, owner, base = 'main', reviewer, log = console.log }) {
  const plans = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'pending.json').sort().map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
  const pending = new Set(JSON.parse(fs.readFileSync(path.join(dir, 'pending.json'), 'utf8')));
  let failures = 0;
  const attempt = async (what, work) => {
    try {
      await work();
    } catch (e) {
      failures++;
      log(`::error::${what}: ${e.message}`);
    }
  };
  const isBot = (x) => x.user?.type === 'Bot';
  let issues = [];
  await attempt('list issues', async () => {
    issues = (await call('GET', '/issues?state=open&per_page=100')).filter((i) => !i.pull_request && isBot(i) && readMarker(i.body));
  });
  for (const p of plans) {
    if (p.pull) await attempt(`renewal of ${p.repo}`, () => openPull(call, owner, base, p, reviewer, log));
    if (p.issue) await attempt(`report on ${p.repo}`, () => report(call, issues, p, log));
  }
  // Tidy up what no longer applies: the author bumped the pin, or fixed the problem.
  for (const i of issues) {
    const [repo] = readMarker(i.body);
    if (pending.has(repo) && !plans.some((p) => p.repo === repo && !p.issue)) continue;
    await attempt(`close issue #${i.number}`, () => call('PATCH', `/issues/${i.number}`, { state: 'closed' }));
  }
  await attempt('close finished renewals', async () => {
    const open = await call('GET', '/pulls?state=open&per_page=100');
    for (const x of open) {
      const repo = isBot(x) && readMarker(x.body)?.[0];
      if (!repo || x.head.ref !== branchFor(repo) || (pending.has(repo) && !plans.some((p) => p.repo === repo && !p.pull))) continue;
      await call('PATCH', `/pulls/${x.number}`, { state: 'closed' });
      log(`CLOSED  #${x.number}: no longer needed`);
    }
  });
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
  const failures = await publish({ dir, call: github({ token, repository, api }), owner: repository.split('/')[0], reviewer });
  process.exit(failures ? 1 : 0);
}
