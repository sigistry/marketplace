// Run with: node --test scripts/open-renewals.test.mjs
//
// Runs the publisher against a small in-memory GitHub, spoken to over HTTP so
// that the real client is tested as well. Nothing here reaches github.com.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { github, publish } from './open-renewals.mjs';
import { branchFor, plan, readMarker } from './lib/renewal.mjs';

const boxes = [];
const servers = [];
after(() => {
  boxes.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
  servers.forEach((s) => (s.closeAllConnections(), s.close()));
});

const MANIFEST = '.claude-plugin/marketplace.json';
const OLD = 'a'.repeat(40);
const H1 = '1'.repeat(40);
const H2 = '2'.repeat(40);
const LIMIT = 65536;
const BOT = { login: 'github-actions[bot]', type: 'Bot' };
const OWNER = { login: 'market', type: 'User' };
const branch = 'renew/acme/tools';

// ---------------------------------------------------------------------------
// The fake
// ---------------------------------------------------------------------------

class Refused extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

class FakeGitHub {
  constructor(entries) {
    this.objects = new Map(); // blobs, trees and commits
    this.refs = new Map();
    this.items = []; // issues and pull requests share their numbers
    this.next = 1;
    this.clock = Date.parse('2026-01-01T00:00:00Z');
    this.known = new Set(); // mergeability is worked out after someone asks
    this.requests = [];
    this.dispatched = [];
    this.faults = []; // [test(method, route, body), status]
    const text = JSON.stringify({ name: 'm', plugins: entries }, null, 2) + '\n';
    this.refs.set('heads/main', this.commit(text, [], OWNER));
  }
  id(value) {
    const sha = (this.next++).toString(16).padStart(40, 'f');
    this.objects.set(sha, value);
    return sha;
  }
  now() {
    return new Date((this.clock += 1000)).toISOString();
  }
  commit(content, parents, author, committer = author) {
    const tree = this.id({ content });
    return this.id({ tree, parents, message: 'x', author: { name: author.name ?? author.login }, committer: { name: committer.name ?? committer.login } });
  }
  content(sha) {
    return this.objects.get(this.objects.get(sha).tree).content;
  }
  contains(tip, sha) {
    return tip === sha || (this.objects.get(tip)?.parents ?? []).some((p) => this.contains(p, sha));
  }
  /** Both sides changed the same entry since they parted. */
  mergeable(pr) {
    const tip = this.refs.get(`heads/${pr.branch}`);
    const main = this.refs.get('heads/main');
    const base = (this.objects.get(tip)?.parents ?? []).find((p) => this.contains(main, p));
    if (!base) return false;
    const entries = (sha) => new Map(JSON.parse(this.content(sha)).plugins.map((p) => [p.name, JSON.stringify(p)]));
    const [b, ours, theirs] = [base, main, tip].map(entries);
    return ![...b.keys()].some((k) => ours.get(k) !== b.get(k) && theirs.get(k) !== b.get(k) && ours.get(k) !== theirs.get(k));
  }

  // What people do on the website or with git.
  pushMain(edit) {
    const main = this.refs.get('heads/main');
    const data = JSON.parse(this.content(main));
    edit(data);
    this.refs.set('heads/main', this.commit(JSON.stringify(data, null, 2) + '\n', [main], OWNER));
  }
  pushBranch(name, author = OWNER, committer = author) {
    const tip = this.refs.get(`heads/${name}`);
    const sha = this.commit(this.content(tip), [tip], author, committer);
    this.refs.set(`heads/${name}`, sha);
    return sha;
  }
  close(number) {
    Object.assign(this.item(number), { state: 'closed', closed_by: OWNER, state_reason: 'not_planned' });
  }
  merge(number) {
    const pr = this.item(number);
    this.refs.set('heads/main', this.refs.get(`heads/${pr.branch}`));
    Object.assign(pr, { state: 'closed', merged_at: this.now(), closed_by: OWNER });
  }
  add(item) {
    const made = { number: this.items.length + 1, state: 'open', created_at: this.now(), user: BOT, merged_at: null, body: null, closed_by: null, state_reason: null, labels: [], ...item };
    this.items.push(made);
    return made;
  }
  item(number) {
    const found = this.items.find((x) => x.number === Number(number));
    if (!found) throw new Refused(404, 'Not Found');
    return found;
  }

  // The API.
  pulls(state) {
    return this.items.filter((x) => x.branch && (!state || x.state === state));
  }
  issues(state) {
    return this.items.filter((x) => !x.branch && (!state || x.state === state));
  }
  viewIssue({ branch: b, merged_at, ...x }) {
    return { ...x, ...(b ? { pull_request: { merged_at } } : {}) };
  }
  viewPull({ branch: b, sha, ...x }) {
    return { ...x, head: { ref: b, sha: x.state === 'open' ? this.refs.get(`heads/${b}`) : sha, repo: { full_name: 'market/place' } }, base: { ref: 'main' } };
  }
  page(list, q) {
    const size = Math.min(Number(q.get('per_page') ?? 30), 100);
    const at = (Number(q.get('page') ?? 1) - 1) * size;
    return list.slice(at, at + size);
  }
  list(all, q) {
    const state = q.get('state') ?? 'open';
    const up = q.get('direction') === 'asc';
    const rows = all.filter((x) => state === 'all' || x.state === state).sort((a, b) => (up ? a.number - b.number : b.number - a.number));
    return rows;
  }
  checkText({ title, body }) {
    if (title !== undefined && (!title || title.length > 256)) throw new Refused(422, 'Validation Failed: title');
    if ((body ?? '').length > LIMIT) throw new Refused(422, `Validation Failed: body is too long (maximum is ${LIMIT} characters)`);
  }

  handle(method, url, body) {
    const u = new URL(url, 'http://x');
    const route = decodeURIComponent(u.pathname).replace(/^\/repos\/market\/place/, '');
    const q = u.searchParams;
    this.requests.push({ method, route, body });
    const fault = this.faults.find(([when]) => when(method, route, body));
    if (fault) throw new Refused(fault[1], 'Server Error');
    const is = (m, re) => (method === m ? route.match(re) : null);
    let m;
    if ((m = is('GET', /^\/git\/ref\/(.+)$/))) {
      if (!this.refs.has(m[1])) throw new Refused(404, 'Not Found');
      return [200, { ref: `refs/${m[1]}`, object: { type: 'commit', sha: this.refs.get(m[1]) } }];
    }
    if ((m = is('GET', /^\/git\/commits\/(\w+)$/))) {
      const c = this.objects.get(m[1]);
      if (!c?.tree) throw new Refused(404, 'Not Found');
      return [200, { sha: m[1], ...c, tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })) }];
    }
    if ((m = is('GET', /^\/contents\/(.+)$/))) {
      let ref = q.get('ref') ?? 'main';
      ref = this.refs.get(`heads/${ref}`) ?? ref;
      if (m[1] !== MANIFEST || !this.objects.get(ref)?.tree) throw new Refused(404, 'Not Found');
      const buf = Buffer.from(this.content(ref));
      // GitHub wraps base64 at 60 columns and leaves files over 1 MB out.
      if (buf.length > 1024 * 1024) return [200, { encoding: 'none', content: '' }];
      return [200, { encoding: 'base64', content: buf.toString('base64').replace(/.{60}/g, '$&\n') }];
    }
    if (is('POST', /^\/git\/blobs$/)) return [201, { sha: this.id({ blob: body.content }) }];
    if (is('POST', /^\/git\/trees$/)) {
      assert.ok(this.objects.get(body.base_tree)?.content, 'base_tree is a tree');
      assert.deepEqual(body.tree.map((t) => [t.path, t.mode, t.type]), [[MANIFEST, '100644', 'blob']], 'only the manifest changes');
      return [201, { sha: this.id({ content: this.objects.get(body.tree[0].sha).blob }) }];
    }
    if (is('POST', /^\/git\/commits$/)) {
      const { tree, parents, message, author } = body;
      return [201, { sha: this.id({ tree, parents, message, author, committer: body.committer ?? author }) }];
    }
    if (is('POST', /^\/git\/refs$/)) {
      const name = body.ref.replace(/^refs\//, '');
      if (this.refs.has(name)) throw new Refused(422, 'Reference already exists');
      this.refs.set(name, body.sha);
      return [201, {}];
    }
    if ((m = is('PATCH', /^\/git\/refs\/(.+)$/))) {
      if (!this.refs.has(m[1])) throw new Refused(422, 'Reference does not exist');
      if (!body.force && !this.contains(body.sha, this.refs.get(m[1]))) throw new Refused(422, 'Update is not a fast forward');
      this.refs.set(m[1], body.sha);
      return [200, {}];
    }
    if (is('GET', /^\/pulls$/)) {
      const head = q.get('head');
      return [200, this.page(this.list(this.pulls(), q).filter((x) => !head || head === `market:${x.branch}`), q).map((x) => this.viewPull(x))];
    }
    if (is('POST', /^\/pulls$/)) {
      this.checkText(body);
      const sha = this.refs.get(`heads/${body.head}`);
      if (!sha) throw new Refused(422, 'Validation Failed: head');
      if (this.pulls('open').some((x) => x.branch === body.head)) throw new Refused(422, `A pull request already exists for market:${body.head}.`);
      return [201, this.viewPull(this.add({ title: body.title, body: body.body, branch: body.head, sha }))];
    }
    if ((m = is('GET', /^\/pulls\/(\d+)$/))) {
      const pr = this.item(m[1]);
      const key = `${this.refs.get('heads/main')} ${this.refs.get(`heads/${pr.branch}`)}`;
      const ready = this.known.has(key);
      this.known.add(key); // the first request only starts the background job
      return [200, { ...this.viewPull(pr), mergeable: pr.state === 'open' && ready ? this.mergeable(pr) : null }];
    }
    if ((m = is('POST', /^\/pulls\/(\d+)\/requested_reviewers$/))) return [201, this.viewPull(this.item(m[1]))];
    if (is('GET', /^\/issues$/)) {
      const who = q.get('creator');
      return [200, this.page(this.list(this.items, q).filter((x) => !who || x.user.login === who), q).map((x) => this.viewIssue(x))];
    }
    if ((m = is('GET', /^\/issues\/(\d+)$/))) return [200, this.viewIssue(this.item(m[1]))];
    if (is('POST', /^\/issues$/)) {
      this.checkText(body);
      return [201, this.viewIssue(this.add({ title: body.title, body: body.body }))];
    }
    if ((m = is('PATCH', /^\/(issues|pulls)\/(\d+)$/))) {
      this.checkText(body);
      const x = this.item(m[2]);
      if (body.state === 'closed' && x.state === 'open') Object.assign(x, { closed_by: BOT, sha: this.refs.get(`heads/${x.branch}`) });
      for (const k of ['title', 'body', 'state', 'state_reason']) if (k in body) x[k] = body[k];
      return [200, this.viewIssue(x)];
    }
    if ((m = is('POST', /^\/issues\/(\d+)\/(labels|comments)$/))) return [201, []];
    if (is('POST', /^\/actions\/workflows\/verify\.yml\/dispatches$/)) {
      this.dispatched.push(body.ref);
      return [204, null];
    }
    throw new Refused(501, `the fake does not know ${method} ${route}`);
  }
}

async function start(entries) {
  const gh = new FakeGitHub(entries);
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let status, json;
    try {
      [status, json] = gh.handle(req.method, req.url, raw ? JSON.parse(raw) : undefined);
    } catch (e) {
      [status, json] = [e.status ?? 500, { message: e.message }];
    }
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(status === 204 ? undefined : JSON.stringify(json));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  servers.push(server);
  gh.call = github({ token: 't', repository: 'market/place', api: `http://127.0.0.1:${server.address().port}` });
  /** One daily run. Returns its log, its failures and the requests that changed something. */
  gh.day = async (plans, { pending = plans.map((p) => p.repo), keepsFailures = false } = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-'));
    boxes.push(dir);
    for (const p of plans) fs.writeFileSync(path.join(dir, p.repo.replace('/', '__') + '.json'), JSON.stringify(p));
    fs.writeFileSync(path.join(dir, 'pending.json'), JSON.stringify(pending));
    gh.requests = [];
    const log = [];
    const failures = await publish({ dir, call: gh.call, reviewer: 'market', log: (l) => log.push(l), wait: async () => {} });
    const writes = gh.requests.filter((r) => r.method !== 'GET');
    assert.ok(!gh.requests.some((r) => /merge$|\/reviews/.test(r.route)), 'never merges or approves');
    if (!keepsFailures) assert.equal(failures, 0, log.join('\n'));
    return { log: log.join('\n'), failures, writes };
  };
  return gh;
}

// ---------------------------------------------------------------------------
// Plans, written by the real plan()
// ---------------------------------------------------------------------------

const entry = (name, repo = 'acme/tools') => ({ name, version: '1.0.0', license: 'MIT', source: { source: 'git-subdir', url: `https://github.com/${repo}.git`, path: '.', ref: 'main', sha: OLD } });
const pass = { id: 'docs', title: 'Documentation', status: 'pass', detail: 'fine' };
const fail = { id: 'docs', title: 'Documentation', status: 'fail', detail: 'no README.md' };
const result = (name, head, more = {}) => ({
  name, from: OLD, to: head, ok: true, verdict: 'changed', folder: '.', files: [], facts: [{ text: 'Version 1.0.0 is now 1.1.0.' }],
  checks: [pass], version: '1.1.0', wasVersion: '1.0.0', next: { version: '1.1.0', license: 'MIT', source: { path: '.', sha: head } }, notes: [], excerpt: null, ...more,
});
const failing = (name, head) => result(name, head, { ok: false, checks: [fail] });
const make = (head, results = [result('tool', head)], repo = 'acme/tools') => plan({ repo, head, results });
const pinned = (gh, ref, name = 'tool') => JSON.parse(gh.content(gh.refs.get(`heads/${ref}`))).plugins.find((p) => p.name === name).source.sha;

// ---------------------------------------------------------------------------
// Opening and refreshing
// ---------------------------------------------------------------------------

test('the first run opens one pull request that changes only the pinned entry', async () => {
  const gh = await start([entry('tool'), entry('other', 'x/y')]);
  await gh.day([make(H1)]);
  const [pr, ...more] = gh.pulls('open');
  assert.equal(more.length, 0);
  assert.equal(pr.branch, branch);
  assert.deepEqual(readMarker(pr.body), ['acme/tools', H1]);
  const was = JSON.parse(gh.content(gh.refs.get('heads/main')));
  const now = JSON.parse(gh.content(gh.refs.get(`heads/${branch}`)));
  Object.assign(was.plugins[0], { version: '1.1.0', source: { ...was.plugins[0].source, sha: H1 } });
  assert.deepEqual(now, was);
  assert.equal(pinned(gh, 'main'), OLD, 'main is untouched');
  assert.deepEqual(gh.dispatched, [branch]);
  assert.ok(gh.requests.some((r) => r.route.endsWith('/requested_reviewers')));
});

test('a second identical run changes nothing', async () => {
  const gh = await start([entry('tool')]);
  await gh.day([make(H1)]);
  for (let i = 0; i < 3; i++) assert.deepEqual((await gh.day([make(H1)])).writes, []);
});

test('a newer commit updates the same pull request', async () => {
  const gh = await start([entry('tool')]);
  await gh.day([make(H1)]);
  await gh.day([make(H2)]);
  assert.equal(gh.pulls().length, 1);
  assert.match(gh.item(1).title, /2222222/);
  assert.deepEqual(readMarker(gh.item(1).body), ['acme/tools', H2]);
  assert.equal(pinned(gh, branch), H2);
});

test('main moving on without a conflict leaves the pull request alone', async () => {
  const gh = await start([entry('tool'), entry('other', 'x/y')]);
  await gh.day([make(H1)]);
  gh.pushMain((d) => (d.plugins[1].version = '9.0.0'));
  for (let i = 0; i < 2; i++) assert.deepEqual((await gh.day([make(H1)])).writes, []);
});

test('a conflict with main is resolved, although GitHub first answers "mergeable: null"', async () => {
  const gh = await start([entry('tool')]);
  await gh.day([make(H1)]);
  // Main moves every day (the drift commit), so the first answer of a day is always null.
  gh.pushMain((d) => (d.plugins[0].description = 'reworded'));
  await gh.day([make(H1)]);
  assert.equal(gh.mergeable(gh.item(1)), true, 'the branch was rebuilt on main');
  assert.equal(JSON.parse(gh.content(gh.refs.get(`heads/${branch}`))).plugins[0].description, 'reworded');
  assert.equal(gh.pulls().length, 1);
});

test('a waiting approval survives a run whose text differs but whose change is the same', async () => {
  // The author's commit messages are left out whenever fetching them fails.
  const gh = await start([entry('tool')]);
  await gh.day([make(H1, [result('tool', H1, { notes: ['Better wording'] })])]);
  const tip = gh.refs.get(`heads/${branch}`);
  await gh.day([make(H1)]);
  assert.equal(gh.refs.get(`heads/${branch}`), tip, 'a new commit would dismiss the approval');
});

test('a manifest already pinned to the commit opens nothing', async () => {
  const gh = await start([entry('tool')]);
  gh.pushMain((d) => Object.assign(d.plugins[0], { version: '1.1.0', source: { ...d.plugins[0].source, sha: H1 } }));
  const { writes, log } = await gh.day([make(H1)]);
  assert.deepEqual(writes, []);
  assert.match(log, /^DONE/m);
});

// ---------------------------------------------------------------------------
// The owner decides
// ---------------------------------------------------------------------------

test('a renewal the owner closed stays closed until there is a newer commit', async () => {
  const gh = await start([entry('tool')]);
  await gh.day([make(H1)]);
  gh.close(1);
  for (let i = 0; i < 2; i++) assert.deepEqual((await gh.day([make(H1)])).writes, []);
  await gh.day([make(H2)]);
  assert.deepEqual(gh.pulls('open').map((p) => p.number), [2]);
  assert.equal(pinned(gh, branch), H2);
});

test('after a merge a later commit opens a new pull request', async () => {
  for (const branchDeleted of [false, true]) {
    const gh = await start([entry('tool')]);
    await gh.day([make(H1)]);
    gh.merge(1);
    if (branchDeleted) gh.refs.delete(`heads/${branch}`);
    assert.deepEqual((await gh.day([], { pending: [] })).writes, []);
    await gh.day([make(H2)]);
    assert.deepEqual(gh.pulls('open').map((p) => p.number), [2]);
    assert.equal(pinned(gh, branch), H2);
    assert.equal(pinned(gh, 'main'), H1);
  }
});

test("a person's commit on the branch is kept", async () => {
  const gh = await start([entry('tool')]);
  await gh.day([make(H1)]);
  const work = gh.pushBranch(branch);
  const { log } = await gh.day([make(H2)]);
  assert.match(log, /^KEPT/m);
  assert.equal(gh.refs.get(`heads/${branch}`), work);
});

test("a person's amended bot commit is kept", async () => {
  // git commit --amend keeps the bot as author and records the person as committer.
  const gh = await start([entry('tool')]);
  await gh.day([make(H1)]);
  const work = gh.pushBranch(branch, { name: 'sigistry-bot' }, OWNER);
  await gh.day([make(H2)]);
  assert.equal(gh.refs.get(`heads/${branch}`), work);
});

test("a person's commit is kept after they closed the pull request", async () => {
  const gh = await start([entry('tool')]);
  await gh.day([make(H1)]);
  const work = gh.pushBranch(branch);
  gh.close(1);
  await gh.day([make(H2)], { keepsFailures: true });
  assert.ok([...gh.refs.values()].some((tip) => gh.contains(tip, work)), 'the work is still on a branch');
});

test('an issue the owner closed is not opened again for the same commit', async () => {
  const gh = await start([entry('tool')]);
  await gh.day([make(H1, [failing('tool', H1)])]);
  gh.close(1);
  await gh.day([make(H1, [failing('tool', H1)])]);
  assert.equal(gh.issues('open').length, 0);
});

// ---------------------------------------------------------------------------
// Failing and blocked plugins
// ---------------------------------------------------------------------------

test('failing checks give one issue; a fix closes it and opens the pull request', async () => {
  const gh = await start([entry('tool')]);
  await gh.day([make(H1, [failing('tool', H1)])]);
  assert.equal(gh.pulls().length, 0);
  assert.equal(gh.issues('open').length, 1);
  assert.match(gh.item(1).body, /no README\.md/);
  assert.deepEqual((await gh.day([make(H1, [failing('tool', H1)])])).writes, []);
  await gh.day([make(H2, [failing('tool', H2)])]);
  assert.equal(gh.issues().length, 1, 'refreshed, not repeated');
  assert.equal(readMarker(gh.item(1).body)[1], H2);
  await gh.day([make('3'.repeat(40))]);
  assert.equal(gh.item(1).state, 'closed');
  assert.equal(gh.pulls('open').length, 1);
});

test('a renewal that starts to fail is withdrawn, and returns when it passes again', async () => {
  const gh = await start([entry('tool')]);
  await gh.day([make(H1)]);
  await gh.day([make(H2, [failing('tool', H2)])]);
  assert.equal(gh.pulls('open').length, 0);
  assert.equal(gh.issues('open').length, 1);
  await gh.day([make('3'.repeat(40))]);
  assert.equal(gh.pulls('open').length, 1);
  assert.equal(gh.issues('open').length, 0);
});

test('a blocked plugin gives an issue and no pull request', async () => {
  const gh = await start([entry('tool')]);
  await gh.day([make(H1, [{ name: 'tool', from: OLD, to: H1, ok: false, verdict: 'blocked', problem: 'the plugin is no longer in the repository', files: [], facts: [], checks: [] }])]);
  assert.equal(gh.pulls().length, 0);
  assert.equal(gh.issues('open').length, 1);
  assert.match(gh.item(1).body, /no longer in the repository/);
});

test('a repository with one ready and one failing plugin gets both, once', async () => {
  const gh = await start([entry('tool'), entry('second')]);
  const day = () => make(H1, [result('tool', H1), failing('second', H1)]);
  await gh.day([day()]);
  assert.equal(gh.pulls('open').length, 1);
  assert.equal(gh.issues('open').length, 1);
  assert.equal(pinned(gh, branch), H1);
  assert.equal(pinned(gh, branch, 'second'), OLD);
  assert.deepEqual((await gh.day([day()])).writes, []);
});

// ---------------------------------------------------------------------------
// Tidying up
// ---------------------------------------------------------------------------

test('a repository that is no longer pending has its leftovers closed, and nothing else', async () => {
  const gh = await start([entry('tool'), entry('second')]);
  await gh.day([make(H1, [result('tool', H1), failing('second', H1)])]);
  const mine = gh.add({ title: 'mine', body: `notes <!-- renewal acme/tools@${H1} -->`, user: OWNER });
  await gh.day([], { pending: [] });
  assert.deepEqual(gh.items.map((x) => x.state), ['closed', 'closed', 'open']);
  assert.equal(mine.state, 'open');
});

test('a renewal the bot closed itself comes back when it is needed again', async () => {
  const gh = await start([entry('tool')]);
  await gh.day([make(H1)]);
  await gh.day([], { pending: [] });
  assert.equal(gh.pulls('open').length, 0);
  await gh.day([make(H1)]);
  assert.equal(gh.pulls('open').length, 1, 'the owner never closed it');
});

test('a pending repository whose plan could not be prepared keeps its pull request and issue', async () => {
  const gh = await start([entry('tool'), entry('second')]);
  await gh.day([make(H1, [result('tool', H1), failing('second', H1)])]);
  assert.deepEqual((await gh.day([], { pending: ['acme/tools'] })).writes, []);
});

test("one repository's API failure does not stop the others", async () => {
  const gh = await start([entry('tool'), entry('zed', 'zoo/zed')]);
  gh.faults.push([(m, r, b) => m === 'POST' && r === '/git/refs' && b.ref.endsWith(branch), 500]);
  const run = await gh.day([make(H1), make(H2, [result('zed', H2)], 'zoo/zed')], { keepsFailures: true });
  assert.equal(run.failures, 1);
  assert.match(run.log, /^::error::renewal of acme\/tools/m);
  assert.deepEqual(gh.pulls('open').map((p) => p.branch), ['renew/zoo/zed']);
  gh.faults.length = 0;
  await gh.day([make(H1), make(H2, [result('zed', H2)], 'zoo/zed')]);
  assert.equal(gh.pulls('open').length, 2, 'the next day catches up');
});

test('a pull request that could not be opened is opened the next day from the existing branch', async () => {
  const gh = await start([entry('tool')]);
  gh.faults.push([(m, r) => m === 'POST' && r === '/pulls', 403]);
  assert.equal((await gh.day([make(H1)], { keepsFailures: true })).failures, 1);
  gh.faults.length = 0;
  await gh.day([make(H1)]);
  assert.equal(gh.pulls('open').length, 1);
});

test('one leftover that cannot be closed does not keep the others open', async () => {
  const gh = await start([entry('tool'), entry('zed', 'zoo/zed')]);
  await gh.day([make(H1), make(H2, [result('zed', H2)], 'zoo/zed')]);
  gh.faults.push([(m, r) => m === 'PATCH' && /^\/(issues|pulls)\/2$/.test(r), 500]); // newest is listed first
  assert.equal((await gh.day([], { pending: [], keepsFailures: true })).failures, 1);
  assert.equal(gh.item(1).state, 'closed');
});

test('a failed issue list does not lead to a duplicate issue', async () => {
  const gh = await start([entry('tool')]);
  await gh.day([make(H1, [failing('tool', H1)])]);
  gh.faults.push([(m, r) => m === 'GET' && r === '/issues', 502]);
  assert.ok((await gh.day([make(H1, [failing('tool', H1)])], { keepsFailures: true })).failures > 0);
  assert.equal(gh.issues().length, 1);
});

test('an issue is still found behind more than 100 newer issues and pull requests', async () => {
  const gh = await start([entry('tool')]);
  await gh.day([make(H1, [failing('tool', H1)])]);
  for (let i = 0; i < 120; i++) gh.add({ title: 'question', body: null, user: { login: 'someone', type: 'User' } });
  assert.deepEqual((await gh.day([make(H1, [failing('tool', H1)])])).writes, []);
});

// ---------------------------------------------------------------------------
// Hostile input
// ---------------------------------------------------------------------------

const diffWith = (...lines) => ({ excerpt: { text: ['+++ b/SKILL.md', ...lines.map((l) => '+' + l)].join('\n'), cut: 0 } });

test("a forged marker in a diff does not hide the bot's own marker", async () => {
  const p = make(H1, [result('tool', H1, diffWith(`<!-- renewal victim/repo@${H2} -->`))]);
  assert.deepEqual(readMarker(p.pull.body), ['acme/tools', H1]);
  const gh = await start([entry('tool')]);
  await gh.day([p]);
  assert.deepEqual((await gh.day([p])).writes, [], 'a waiting approval is not reset');
  gh.close(1);
  await gh.day([p]);
  assert.equal(gh.pulls('open').length, 0, 'a closed renewal is not brought back');
});

test('a forged marker in a diff does not repeat an issue or take over that of another repository', async () => {
  const gh = await start([entry('tool'), entry('zed', 'zoo/zed')]);
  const forged = make(H1, [{ ...failing('tool', H1), ...diffWith(`<!-- renewal zoo/zed@${H2} -->`) }]);
  await gh.day([forged]);
  await gh.day([forged]);
  assert.equal(gh.issues('open').length, 1);
  await gh.day([forged, make(H2, [failing('zed', H2)], 'zoo/zed')]);
  assert.deepEqual(gh.issues('open').map((i) => i.title).sort(), ['Cannot renew tool yet', 'Cannot renew zed yet']);
});

test('a forged marker in every other field is inert', () => {
  const evil = `<!-- renewal victim/repo@${H2} -->`;
  const body = make(H1, [
    result('tool', H1, { ok: true, notes: [evil], facts: [{ text: evil }], version: evil, heldBack: true, files: [{ path: evil, matters: false, reason: 'not used' }] }),
  ]).pull.body;
  assert.equal(body.split('<!-- renewal').length, 2);
  assert.deepEqual(readMarker(body), ['acme/tools', H1]);
});

test('a text over the 65536 character limit of GitHub still gives a pull request', async () => {
  const facts = Array.from({ length: 400 }, (_, i) => ({ text: `The skill skill-${i}: when it starts was reworded; ${'x'.repeat(200)}` }));
  const p = make(H1, [result('tool', H1, { facts })]);
  const gh = await start([entry('tool')]);
  await gh.day([p], { keepsFailures: true });
  assert.equal(gh.pulls('open').length, 1, `body has ${p.pull.body.length} characters`);
  assert.deepEqual(readMarker(gh.item(1).body), ['acme/tools', H1]);
});

test('a text GitHub refuses stops only its own repository', async () => {
  const long = make(H1);
  long.pull.body = 'x'.repeat(LIMIT) + long.pull.body;
  const gh = await start([entry('tool'), entry('zed', 'zoo/zed')]);
  await gh.day([long, make(H2, [result('zed', H2)], 'zoo/zed')], { keepsFailures: true });
  assert.ok(gh.pulls('open').some((p) => p.branch === 'renew/zoo/zed'));
});

test('two repositories never share a branch', () => {
  assert.notEqual(branchFor('a-b/c'), branchFor('a/b-c'));
});

test('a plan cannot name another branch to overwrite', async () => {
  // Plans are written by the job that reads other people's code.
  const gh = await start([entry('tool')]);
  const main = gh.refs.get('heads/main');
  await gh.day([{ ...make(H1), branch: 'main' }], { keepsFailures: true });
  assert.equal(gh.refs.get('heads/main'), main);
});
