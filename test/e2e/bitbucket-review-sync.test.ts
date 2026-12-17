import { describe, it, expect } from 'vitest';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { BitbucketCloud, GitRouter } from '../../server/src/git/bitbucket.js';
import { commitOnRemote, makeRemoteRepo, sh, testApp, tmpDir } from '../helpers.js';
import fs from 'node:fs';
import path from 'node:path';

const reviewRunner = (prompts: string[]) => new FakeRunner((spec) => ({
  act: () => {
    prompts.push(spec.prompt);
    return { structured: { verdict: 'request_changes', summary: `pass ${prompts.length}`, findings: [{ severity: 'blocking', title: `Problem ${prompts.length}`, description: 'x', file: 'feature.txt', line: 2 }] } };
  },
}));

/**
 * Bitbucket Cloud answers `GET pullrequests/1` for someone's PR from `feature` into `main`. Like the real API, the
 * source commit hash it reports is abbreviated (12 hex characters) unless `full` is set.
 */
function bitbucketForPr(bare: string, o: { full: boolean }) {
  const requests: string[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    requests.push(`${method} ${url.pathname}`);
    if (method === 'GET' && url.pathname === '/2.0/repositories/ws/repo/pullrequests/1') {
      const head = sh(bare, ['rev-parse', 'refs/heads/feature']);
      return new Response(JSON.stringify({
        id: 1, title: 'Add the feature', description: 'Adds feature.txt.', state: 'OPEN', draft: false,
        links: { html: { href: 'https://bitbucket.org/ws/repo/pull-requests/1' } },
        source: { branch: { name: 'feature' }, commit: { hash: o.full ? head : head.slice(0, 12) } },
        destination: { branch: { name: 'main' } },
        author: { nickname: 'colleague', display_name: 'A Colleague' },
      }), { status: 200 });
    }
    if (method === 'POST') return new Response(JSON.stringify({ id: 1 }), { status: 201 });
    return new Response(JSON.stringify({ error: { message: 'not handled' } }), { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, requests };
}

function setup(prefix: string, full: boolean) {
  const dir = tmpDir(prefix);
  const { repo, bare } = makeRemoteRepo(dir);
  sh(repo, ['checkout', '-q', '-b', 'feature']);
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'one\ntwo\nthree\n');
  sh(repo, ['add', '-A']); sh(repo, ['commit', '-q', '-m', 'feature: work']);
  sh(repo, ['push', '-q', 'origin', 'feature']);
  sh(repo, ['checkout', '-q', 'main']); sh(repo, ['branch', '-q', '-D', 'feature']);
  sh(repo, ['remote', 'set-url', 'origin', 'https://bitbucket.org/ws/repo.git']);
  sh(repo, ['config', `url.${bare}.insteadOf`, 'https://bitbucket.org/ws/repo.git']);
  sh(repo, ['fetch', '-q', 'origin']);
  const bb = bitbucketForPr(bare, { full });
  const github = new GitRouter(new FakeGitHub(bare), new BitbucketCloud({ fetch: bb.fetch, env: () => ({ BITBUCKET_EMAIL: 'me@example.com', BITBUCKET_API_TOKEN: 'tok-123' }) }));
  const prompts: string[] = [];
  const app = testApp(dir, reviewRunner(prompts), {}, github);
  return { repo, bare, app, prompts, bb };
}

describe('a reviewer task on a Bitbucket PR, synced while its checkpoint is open', () => {
  it('control: with a full source commit hash, a sync with no new commits changes nothing', async () => {
    const { repo, app, prompts } = setup('sdlc-bb-rsync-full-', true);
    const task = await app.engine.createTask({ repoPath: repo, pipeline: 'review-pr', prNumber: 1 });
    await app.engine.advance(task.id);
    const hil = app.store.openHilForTask(task.id)[0]!;
    expect(hil.kind).toBe('approve_result');

    expect((await app.engine.syncTasks()).changes).toEqual([]);
    expect(app.store.getHil(hil.id)!.status).toBe('open');
    expect(prompts.length).toBe(1);
  });

  it('with the abbreviated hash Bitbucket really returns, a sync with no new commits leaves the checkpoint alone', async () => {
    const { repo, app, prompts } = setup('sdlc-bb-rsync-short-', false);
    const task = await app.engine.createTask({ repoPath: repo, pipeline: 'review-pr', prNumber: 1 });
    await app.engine.advance(task.id);
    const hil = app.store.openHilForTask(task.id)[0]!;
    expect(hil.kind).toBe('approve_result');

    const sync = await app.engine.syncTasks();
    expect(sync.errors).toEqual([]);
    // the PR head did not move: the open checkpoint must not be dropped and the review must not run again
    expect(sync.changes).toEqual([]);
    expect(app.store.getHil(hil.id)!.status).toBe('open');
    expect(prompts.length).toBe(1);
  });

  it('with the abbreviated hash, a real push to the PR still starts a re-review', async () => {
    const { repo, bare, app, prompts } = setup('sdlc-bb-rsync-push-', false);
    const task = await app.engine.createTask({ repoPath: repo, pipeline: 'review-pr', prNumber: 1 });
    await app.engine.advance(task.id);
    commitOnRemote(bare, 'feature', 'feature.txt', 'one\n2\nthree\n');
    const sync = await app.engine.syncTasks();
    expect(sync.errors).toEqual([]);
    expect(sync.changes.length).toBe(1);
    await app.engine.advance(task.id);
    expect(prompts.length).toBe(2);
  });
});
