import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { BitbucketCloud, GitRouter } from '../../server/src/git/bitbucket.js';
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

/** One Bitbucket pull request (#1) whose state the test sets; records every request. Bitbucket's short source hash. */
function fakeBitbucket() {
  const pr = { state: 'OPEN', source: '', destination: '', created: false };
  const requests: string[] = [];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const view = () => ({
    id: 1, title: 'T', description: 'B', state: pr.state, draft: false,
    links: { html: { href: 'https://bitbucket.org/ws/repo/pull-requests/1' } },
    source: { branch: { name: pr.source }, commit: { hash: 'f00dbeef0123' } }, destination: { branch: { name: pr.destination } },
    author: { nickname: 'sdlc-bot', display_name: 'sdlc bot' },
  });
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    requests.push(`${method} ${url.pathname}`);
    if (url.pathname === '/2.0/repositories/ws/repo/pullrequests' && method === 'GET') return json(200, { values: [] });
    if (url.pathname === '/2.0/repositories/ws/repo/pullrequests' && method === 'POST') {
      const b = JSON.parse(String(init!.body)) as { source: { branch: { name: string } }; destination: { branch: { name: string } } };
      Object.assign(pr, { source: b.source.branch.name, destination: b.destination.branch.name, created: true });
      return json(201, view());
    }
    if (url.pathname === '/2.0/repositories/ws/repo/pullrequests/1' && method === 'GET' && pr.created) return json(200, view());
    return json(404, { error: { message: `${method} ${url.pathname} not handled` } });
  }) as typeof globalThis.fetch;
  return { pr, requests, fetch };
}

/** A finished task on a bitbucket.org repository (reached through a local bare repository) with PR #1 open into `base`. */
async function taskWithOpenPr(prefix: string, base: string) {
  const dir = tmpDir(prefix);
  const { repo, bare } = makeRemoteRepo(dir, { 'a.txt': 'x\n' });
  if (base !== 'main') sh(repo, ['push', '-q', 'origin', `main:refs/heads/${base}`]);
  sh(repo, ['remote', 'set-url', 'origin', 'https://bitbucket.org/ws/repo.git']);
  sh(repo, ['config', `url.${bare}.insteadOf`, 'https://bitbucket.org/ws/repo.git']);
  sh(repo, ['fetch', '-q', 'origin']);
  const bb = fakeBitbucket();
  const gh = new FakeGitHub(bare);
  const ghViews: number[] = [];
  const ghPrView = gh.prView.bind(gh);
  gh.prView = async (...a: Parameters<FakeGitHub['prView']>) => { ghViews.push(a[1]); return ghPrView(...a); };
  const app = testApp(dir, runner(), {}, new GitRouter(gh, new BitbucketCloud({ fetch: bb.fetch, env: () => ({ BITBUCKET_EMAIL: 'me@example.com', BITBUCKET_API_TOKEN: 'tok-123' }) })));
  const t = await app.engine.createTask({ prompt: 'add a flag', repoPath: repo, pipeline: 'auto', baseRemote: 'origin', baseBranch: base });
  await app.engine.advance(t.id);
  await app.engine.settled(t.id);
  const task = await app.engine.createPrForTask(t.id, { title: 'Add a flag' });
  expect([task.status, task.prNumber, bb.pr.destination]).toEqual(['pr_open', 1, base]);
  return { app, bb, ghViews, id: t.id, repo, bare };
}

describe('sync of a Bitbucket pull request state goes through BitbucketCloud.prView', () => {
  const cases: Array<[string, string, string]> = [
    ['OPEN', 'pr_open', 'main'],
    ['MERGED', 'merged', 'develop'],          // merged into an integration branch on Bitbucket
    ['DECLINED', 'closed', 'main'],
    ['SUPERSEDED', 'closed', 'main'],
  ];
  for (const [state, status, base] of cases) {
    it(`${state} → ${status}`, async () => {
      const { app, bb, ghViews, id, repo, bare } = await taskWithOpenPr(`sdlc-bb-sync-${state.toLowerCase()}-`, base);
      bb.pr.state = state;
      bb.requests.length = 0;
      const r = await app.engine.syncTasks();
      expect(r.errors).toEqual([]);
      expect(app.store.getTask(id)!.status).toBe(status);
      expect(bb.requests).toContain('GET /2.0/repositories/ws/repo/pullrequests/1');
      expect(ghViews).toEqual([]);                            // never asked gh about this repository
      if (state === 'OPEN') expect(r.changes).toEqual([]);   // nothing changed: a quiet sync, short hash included
      const task = app.store.getTask(id)!;
      if (state === 'MERGED') {
        // merged by a human in the Bitbucket web UI: the same cleanup as a merge on GitHub
        expect(fs.existsSync(task.worktreePath)).toBe(false);
        expect(sh(repo, ['branch', '--list', task.branch])).toBe('');
        expect(remoteHas(bare, task.branch)).toBe(false);
        expect(bb.requests.filter((q) => !q.startsWith('GET'))).toEqual([]);   // sdlc asked Bitbucket for nothing but the state
      }
      if (state === 'OPEN') expect([fs.existsSync(task.worktreePath), remoteHas(bare, task.branch)]).toEqual([true, true]);
    });
  }
});
