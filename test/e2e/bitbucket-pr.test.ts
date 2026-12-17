import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { BitbucketCloud, GitRouter } from '../../server/src/git/bitbucket.js';
import { HttpError } from '../../server/src/engine/engine.js';
import { Hono } from 'hono';
import { tasksRoutes } from '../../server/src/http/routes/tasks.js';
import { makeRemoteRepo, remoteHas, sh, testApp, tmpDir } from '../helpers.js';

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

interface Pr { id: number; title: string; description: string; state: string; draft: boolean; source: string; destination: string }

/** Bitbucket Cloud's pull request endpoints for one repository (`ws/repo`), in memory. */
function fakeBitbucket() {
  const prs = new Map<number, Pr>();
  const requests: string[] = [];
  /** How the merge endpoint answers; it refuses until a test says otherwise. */
  const merge = { status: 409, message: 'Unable to merge: there are merge conflicts' };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const view = (p: Pr) => ({
    id: p.id, title: p.title, description: p.description, state: p.state, draft: p.draft,
    links: { html: { href: `https://bitbucket.org/ws/repo/pull-requests/${p.id}` } },
    source: { branch: { name: p.source }, commit: { hash: 'f00d'.padEnd(40, '0') } }, destination: { branch: { name: p.destination } },
    author: { nickname: 'sdlc-bot', display_name: 'sdlc bot' },
  });
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    requests.push(`${method} ${url.pathname}${url.search}`);
    if ((init?.headers as Record<string, string>).Authorization !== `Basic ${Buffer.from('me@example.com:tok-123').toString('base64')}`) return json(401, { error: { message: 'bad credentials' } });
    const m = /^\/2\.0\/repositories\/ws\/repo\/pullrequests(?:\/(\d+))?(\/\w+)?$/.exec(url.pathname);
    if (!m) return json(404, { error: { message: 'no such path' } });
    if (!m[1] && method === 'GET') {
      const q = url.searchParams.get('q') ?? '';
      const head = /source\.branch\.name="([^"]+)"/.exec(q)?.[1];
      return json(200, { values: [...prs.values()].filter((p) => p.source === head && p.state === 'OPEN').map(view) });
    }
    if (!m[1] && method === 'POST') {
      const b = JSON.parse(String(init!.body)) as { title: string; description: string; draft: boolean; source: { branch: { name: string } }; destination: { branch: { name: string } } };
      const p: Pr = { id: prs.size + 1, title: b.title, description: b.description, state: 'OPEN', draft: b.draft, source: b.source.branch.name, destination: b.destination.branch.name };
      prs.set(p.id, p);
      return json(201, view(p));
    }
    const p = prs.get(Number(m[1]));
    if (!p) return json(404, { error: { message: 'no such pull request' } });
    if (!m[2] && method === 'GET') return json(200, view(p));
    if (m[2] === '/comments' && method === 'POST') return json(201, { id: 1 });
    if (m[2] === '/decline' && method === 'POST') { p.state = 'DECLINED'; return json(200, view(p)); }
    if (m[2] === '/merge' && method === 'POST') {
      if (merge.status >= 400) return json(merge.status, { type: 'error', error: { message: merge.message } });
      p.state = 'MERGED'; return json(200, view(p));
    }
    return json(405, { error: { message: `${method} not handled` } });
  }) as typeof globalThis.fetch;
  return { prs, requests, merge, fetch };
}

/** A repository whose origin is `https://bitbucket.org/ws/repo.git`, which git reaches as a local bare repository. */
function bitbucketRepo(prefix: string) {
  const dir = tmpDir(prefix);
  const { repo, bare } = makeRemoteRepo(dir, { 'a.txt': 'x\n' });
  sh(repo, ['remote', 'set-url', 'origin', 'https://bitbucket.org/ws/repo.git']);
  sh(repo, ['config', `url.${bare}.insteadOf`, 'https://bitbucket.org/ws/repo.git']);
  sh(repo, ['fetch', '-q', 'origin']);
  const bb = fakeBitbucket();
  const github = new GitRouter(new FakeGitHub(bare), new BitbucketCloud({ fetch: bb.fetch, env: () => ({ BITBUCKET_EMAIL: 'me@example.com', BITBUCKET_API_TOKEN: 'tok-123' }) }));
  const app = testApp(dir, runner(), {}, github);
  return { dir, repo, bare, bb, app };
}

describe('pull requests on a bitbucket.org repository', () => {
  it('the pr step opens the PR on Bitbucket; a merge there marks the task merged on sync', async () => {
    const { repo, bare, bb, app } = bitbucketRepo('sdlc-bb-pr-step-');
    expect(sh(repo, ['remote', 'get-url', 'origin'])).toBe(bare);   // insteadOf: nothing goes to the network

    const t = await app.engine.createTask({ prompt: 'add a flag', repoPath: repo, pipeline: 'quick', baseRemote: 'origin', startAt: 'implement', stopAfter: 'pr' });
    await app.engine.settled(t.id);
    await app.engine.advance(t.id);

    const task = app.store.getTask(t.id)!;
    expect([task.prUrl, task.prNumber, task.prAuthor]).toEqual(['https://bitbucket.org/ws/repo/pull-requests/1', 1, 'sdlc-bot']);
    expect(task.repoSlug).toBeNull();                              // not a GitHub repository: no github.com links
    expect(remoteHas(bare, task.branch)).toBe(true);
    const pr = bb.prs.get(1)!;
    expect([pr.source, pr.destination, pr.state]).toEqual([task.branch, 'main', 'OPEN']);
    expect(pr.description).toContain(task.id);                     // the body comes from prompts/pr_body.md
    expect(bb.requests.slice(0, 2)).toEqual([
      `GET /2.0/repositories/ws/repo/pullrequests?q=${encodeURIComponent(`source.branch.name="${task.branch}" AND state="OPEN"`)}`,
      'POST /2.0/repositories/ws/repo/pullrequests',
    ]);

    expect(task.status).toBe('pr_open');
    pr.state = 'MERGED';
    const r = await app.engine.syncTasks();
    expect(r.errors).toEqual([]);
    expect(app.store.getTask(t.id)!.status).toBe('merged');
  });

  it('a PR opened by hand on a finished task; a Bitbucket merge refusal is a readable 409; a declined PR closes the task', async () => {
    const { repo, bb, app } = bitbucketRepo('sdlc-bb-manual-');
    const t = await app.engine.createTask({ prompt: 'add a flag', repoPath: repo, pipeline: 'auto', baseRemote: 'origin', baseBranch: 'main' });
    await app.engine.advance(t.id);
    await app.engine.settled(t.id);
    expect(app.store.getTask(t.id)!.status).toBe('succeeded');

    const task = await app.engine.createPrForTask(t.id, { title: 'Add a flag' });
    expect([task.status, task.prUrl, task.prNumber]).toEqual(['pr_open', 'https://bitbucket.org/ws/repo/pull-requests/1', 1]);
    expect(bb.prs.get(1)!.title).toBe('Add a flag');

    const err = await app.engine.landTask(t.id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(409);
    expect((err as HttpError).message).toBe('Bitbucket POST /repositories/ws/repo/pullrequests/1/merge failed: 409 Unable to merge: there are merge conflicts');
    expect(app.store.getTask(t.id)!.status).toBe('pr_open');
    // through HTTP too: a readable refusal, not a 500
    const hono = new Hono().route('/api', tasksRoutes(app));
    hono.onError((e, c) => (e instanceof HttpError ? c.json({ error: e.message }, e.status as 409) : c.json({ error: e.message }, 500)));
    const res = await hono.request(`/api/tasks/${t.id}/land`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/409 Unable to merge: there are merge conflicts$/);
    expect(bb.prs.get(1)!.state).toBe('OPEN');

    // nothing on Bitbucket changed: sync is quiet, and finds no feedback to pull
    expect((await app.engine.syncTasks()).errors).toEqual([]);
    expect(app.store.getTask(t.id)!.status).toBe('pr_open');

    bb.prs.get(1)!.state = 'DECLINED';
    expect((await app.engine.syncTasks()).errors).toEqual([]);
    expect(app.store.getTask(t.id)!.status).toBe('closed');
  });

  it('a reviewer task on a Bitbucket PR: the review never sends a verdict, and the publish result says so', async () => {
    const { repo, bb, app } = bitbucketRepo('sdlc-bb-review-');
    sh(repo, ['checkout', '-q', '-b', 'feature']);
    fs.writeFileSync(path.join(repo, 'feature.txt'), 'one\n');
    sh(repo, ['add', '-A']); sh(repo, ['commit', '-q', '-m', 'feature']); sh(repo, ['push', '-q', 'origin', 'feature']);
    sh(repo, ['checkout', '-q', 'main']); sh(repo, ['branch', '-q', '-D', 'feature']);
    bb.prs.set(1, { id: 1, title: 'Feature', description: 'Adds it', state: 'OPEN', draft: false, source: 'feature', destination: 'main' });

    const t = await app.engine.createTask({ repoPath: repo, pipeline: 'review-pr', prNumber: 1 });
    await app.engine.advance(t.id);
    await app.engine.settled(t.id);

    const run = app.store.latestRunForTask(t.id)!;
    const publish = app.store.phaseRunsForRun(run.id).filter((p) => p.phaseName === 'publish').at(-1);
    expect(publish?.status).toBe('succeeded');
    expect(publish?.resultText).toMatch(/^nothing posted on PR #1 \(verdict APPROVE not sent: Bitbucket has no review verdicts\) from /);
    // a clean review is an approval with nothing said: no comment goes out, and nothing ever asks Bitbucket to merge
    expect(bb.requests.filter((r) => r.startsWith('POST'))).toEqual([]);
    expect(app.store.getTask(t.id)!.status).toBe('pr_open');
  });
});
