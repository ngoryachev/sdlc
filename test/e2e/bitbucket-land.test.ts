import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { BitbucketCloud, GitRouter } from '../../server/src/git/bitbucket.js';
import { HttpError } from '../../server/src/engine/engine.js';
import { tasksRoutes } from '../../server/src/http/routes/tasks.js';
import { makeRemoteRepo, remoteHas, sh, testApp, tmpDir } from '../helpers.js';

const EMAIL = 'me@example.com';
const TOKEN = 'tok-123';
const BASIC = Buffer.from(`${EMAIL}:${TOKEN}`).toString('base64');

const runner = () => new FakeRunner((spec) => ({
  act: () => {
    const p = spec.prompt;
    if (p.includes('Phase: test')) return { structured: { verdict: 'skipped', summary: 'n/a', commands: [], tests_added: [], failures: [], notes: '' } };
    if (p.includes('Phase: review')) return { structured: { verdict: 'approve', summary: 'ok', findings: [] } };
    if (p.includes('Phase: QA')) return { structured: { verdict: 'skipped', summary: 'n/a', checks: [], issues: [] } };
    if (p.includes('Phase: implement')) { fs.writeFileSync(path.join(spec.cwd, 'a.txt'), 'y\n'); return { text: 'implemented' }; }
    return { text: 'ok' };
  },
}));

/**
 * One Bitbucket pull request (#1), created by sdlc, with a merge endpoint that answers `merge.status` (200: the PR is
 * merged; anything else: Bitbucket's error with `merge.message`). Records every request and the merge bodies.
 */
function fakeBitbucket() {
  const pr = { state: 'OPEN', source: '', destination: '', draft: false, created: false };
  const merge = { status: 200, message: '' };
  const requests: string[] = [];
  const mergeBodies: unknown[] = [];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const view = () => ({
    id: 1, title: 'Add a flag', description: 'B', state: pr.state, draft: pr.draft,
    links: { html: { href: 'https://bitbucket.org/ws/repo/pull-requests/1' } },
    source: { branch: { name: pr.source }, commit: { hash: 'f00dbeef0123' } }, destination: { branch: { name: pr.destination } },
    author: { nickname: 'sdlc-bot', display_name: 'sdlc bot' },
  });
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    requests.push(`${method} ${url.pathname}`);
    if ((init?.headers as Record<string, string>).Authorization !== `Basic ${BASIC}`) return json(401, { error: { message: 'bad credentials' } });
    const base = '/2.0/repositories/ws/repo/pullrequests';
    if (url.pathname === base && method === 'GET') return json(200, { values: [] });
    if (url.pathname === base && method === 'POST') {
      const b = JSON.parse(String(init!.body)) as { source: { branch: { name: string } }; destination: { branch: { name: string } }; draft: boolean };
      Object.assign(pr, { source: b.source.branch.name, destination: b.destination.branch.name, draft: b.draft, created: true });
      return json(201, view());
    }
    if (!pr.created) return json(404, { error: { message: 'no such pull request' } });
    if (url.pathname === `${base}/1` && method === 'GET') return json(200, view());
    if (url.pathname === `${base}/1` && method === 'PUT') { pr.draft = (JSON.parse(String(init!.body)) as { draft?: boolean }).draft ?? pr.draft; return json(200, view()); }
    if (url.pathname === `${base}/1/merge` && method === 'POST') {
      mergeBodies.push(JSON.parse(String(init!.body)));
      if (merge.status === 202) return json(202, { task_status: 'PENDING', links: { self: { href: `https://api.bitbucket.org${base}/1/merge/task-status/t1` } } });
      if (merge.status !== 200) return json(merge.status, { type: 'error', error: { message: merge.message } });
      pr.state = 'MERGED';
      return json(200, view());
    }
    if (url.pathname === `${base}/1/merge/task-status/t1` && method === 'GET') return json(200, { task_status: 'PENDING' });
    return json(404, { error: { message: `${method} ${url.pathname} not handled` } });
  }) as typeof globalThis.fetch;
  return { pr, merge, requests, mergeBodies, fetch };
}

/** A finished task on a bitbucket.org repository (reached through a local bare repository) with PR #1 open into `base`. */
async function taskWithOpenPr(prefix: string, base = 'main', draft = false) {
  const dir = tmpDir(prefix);
  const { repo, bare } = makeRemoteRepo(dir, { 'a.txt': 'x\n' });
  if (base !== 'main') sh(repo, ['push', '-q', 'origin', `main:refs/heads/${base}`]);
  sh(repo, ['remote', 'set-url', 'origin', 'https://bitbucket.org/ws/repo.git']);
  sh(repo, ['config', `url.${bare}.insteadOf`, 'https://bitbucket.org/ws/repo.git']);
  sh(repo, ['fetch', '-q', 'origin']);
  const bb = fakeBitbucket();
  const bitbucket = new BitbucketCloud({ fetch: bb.fetch, env: () => ({ BITBUCKET_EMAIL: EMAIL, BITBUCKET_API_TOKEN: TOKEN }), sleep: async () => {}, mergePollMs: 1, mergeTimeoutMs: 5 });
  const app = testApp(dir, runner(), {}, new GitRouter(new FakeGitHub(bare), bitbucket));
  const t = await app.engine.createTask({ prompt: 'add a flag', repoPath: repo, pipeline: 'auto', baseRemote: 'origin', baseBranch: base });
  await app.engine.advance(t.id);
  await app.engine.settled(t.id);
  const task = await app.engine.createPrForTask(t.id, { title: 'Add a flag', draft });
  expect([task.status, task.prNumber, bb.pr.destination, bb.pr.draft]).toEqual(['pr_open', 1, base, draft]);
  expect(remoteHas(bare, task.branch)).toBe(true);
  const hono = new Hono().route('/api', tasksRoutes(app));
  hono.onError((e, c) => (e instanceof HttpError ? c.json({ error: e.message }, e.status as 409) : c.json({ error: e.message }, 500)));
  const land = (body: Record<string, unknown> = {}) => hono.request(`/api/tasks/${t.id}/land`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { app, bb, bare, repo, task, land };
}

describe('land on a bitbucket.org repository merges the PR through the Bitbucket API', () => {
  it('merge into an integration branch: the task is merged, the worktree and the branch are gone', async () => {
    const { app, bb, bare, repo, task, land } = await taskWithOpenPr('sdlc-bb-land-ok-', 'feature/PTTG-V3');
    const res = await land({ method: 'merge' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ method: 'merge', via: 'pr' });
    // Bitbucket keeps the source branch: sdlc deletes it itself in cleanup
    expect(bb.mergeBodies).toEqual([{ merge_strategy: 'merge_commit', close_source_branch: false }]);
    expect(bb.requests.filter((r) => r.startsWith('PUT'))).toEqual([]);    // not a draft: nothing to undraft
    expect(bb.pr.state).toBe('MERGED');
    expect(app.store.getTask(task.id)!.status).toBe('merged');
    expect(fs.existsSync(task.worktreePath)).toBe(false);
    expect(sh(repo, ['branch', '--list', task.branch])).toBe('');
    expect(remoteHas(bare, task.branch)).toBe(false);
    expect(remoteHas(bare, 'feature/PTTG-V3')).toBe(true);
    // a later sync has nothing left to do
    expect((await app.engine.syncTasks()).errors).toEqual([]);
    expect(app.store.getTask(task.id)!.status).toBe('merged');
  });

  it('squash of a draft PR: undrafted first, then squashed', async () => {
    const { app, bb, task, land } = await taskWithOpenPr('sdlc-bb-land-draft-', 'main', true);
    const res = await land({ method: 'squash' });
    expect(res.status).toBe(200);
    const writes = bb.requests.filter((r) => !r.startsWith('GET'));
    expect(writes.slice(-2)).toEqual(['PUT /2.0/repositories/ws/repo/pullrequests/1', 'POST /2.0/repositories/ws/repo/pullrequests/1/merge']);
    expect(bb.mergeBodies).toEqual([{ merge_strategy: 'squash', close_source_branch: false }]);
    expect(bb.pr.draft).toBe(false);
    expect(app.store.getTask(task.id)!.status).toBe('merged');
  });

  it('rebase: a 409 naming the methods that work; nothing is sent to the merge endpoint', async () => {
    const { app, bb, task, land } = await taskWithOpenPr('sdlc-bb-land-rebase-');
    const res = await land({ method: 'rebase' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe('Bitbucket Cloud has no rebase merge; land PR #1 with merge or squash');
    expect(bb.mergeBodies).toEqual([]);
    expect(app.store.getTask(task.id)!.status).toBe('pr_open');
  });

  it('202 still running at the bound: 409 "still in progress", nothing cleaned up; the next sync marks the task merged', async () => {
    const { app, bb, bare, task, land } = await taskWithOpenPr('sdlc-bb-land-202-');
    bb.merge.status = 202;
    const res = await land();
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe('merge of PR #1 is still in progress on Bitbucket; the next sync marks the task merged');
    expect(bb.requests.filter((r) => r.endsWith('/task-status/t1')).length).toBeGreaterThan(0);
    expect(app.store.getTask(task.id)!.status).toBe('pr_open');
    expect(fs.existsSync(task.worktreePath)).toBe(true);
    expect(remoteHas(bare, task.branch)).toBe(true);
    bb.pr.state = 'MERGED';                                     // Bitbucket finished the merge later
    expect((await app.engine.syncTasks()).errors).toEqual([]);
    expect(app.store.getTask(task.id)!.status).toBe('merged');
    expect(fs.existsSync(task.worktreePath)).toBe(false);
    expect(remoteHas(bare, task.branch)).toBe(false);
  });

  const refusals: Array<[number, string]> = [
    [409, 'Unable to merge: there are merge conflicts'],
    [400, 'You can\'t merge until you have 2 approvals'],
  ];
  for (const [status, text] of refusals) {
    it(`Bitbucket refuses with ${status}: HTTP 409 with Bitbucket's text, no secret, the task still pr_open`, async () => {
      const { app, bb, bare, task, land } = await taskWithOpenPr(`sdlc-bb-land-${status}-`);
      // a server echoing the credentials back must not get them into the answer either
      Object.assign(bb.merge, { status, message: `${text} (${EMAIL}:${TOKEN} ${BASIC} ${EMAIL})` });
      const res = await land();
      expect(res.status).toBe(409);
      const error = ((await res.json()) as { error: string }).error;
      expect(error).toBe(`Bitbucket POST /repositories/ws/repo/pullrequests/1/merge failed: ${status} ${text} (*** *** ***)`);
      for (const secret of [TOKEN, BASIC, EMAIL]) expect(error).not.toContain(secret);
      expect(app.store.getTask(task.id)!.status).toBe('pr_open');
      expect(fs.existsSync(task.worktreePath)).toBe(true);
      expect(remoteHas(bare, task.branch)).toBe(true);
      expect(bb.pr.state).toBe('OPEN');
    });
  }
});
