import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { BitbucketCloud, GitRouter } from '../../server/src/git/bitbucket.js';
import { makeRemoteRepo, sh, testApp, tmpDir } from '../helpers.js';

/** One open PR (#1, feature → main) on `ws/repo`; records every request and the comment bodies posted. */
function fakeBitbucket() {
  const requests: string[] = [];
  const comments: string[] = [];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const pr = {
    id: 1, title: 'Feature', description: 'Adds it', state: 'OPEN', draft: false,
    links: { html: { href: 'https://bitbucket.org/ws/repo/pull-requests/1' } },
    source: { branch: { name: 'feature' }, commit: { hash: 'f00d'.padEnd(40, '0') } }, destination: { branch: { name: 'main' } },
    author: { nickname: 'colleague' },
  };
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    requests.push(`${method} ${url.pathname}`);
    if (url.pathname === '/2.0/repositories/ws/repo/pullrequests/1' && method === 'GET') return json(200, pr);
    if (url.pathname === '/2.0/repositories/ws/repo/pullrequests/1/comments' && method === 'POST') {
      comments.push((JSON.parse(String(init!.body)) as { content: { raw: string } }).content.raw);
      return json(201, { id: comments.length });
    }
    return json(404, { error: { message: 'no such path' } });
  }) as typeof globalThis.fetch;
  return { requests, comments, fetch };
}

describe('publishing a review on a Bitbucket PR', () => {
  it('findings marked post go out as one plain comment; the result names the dropped verdict', async () => {
    const dir = tmpDir('sdlc-bb-publish-');
    const { repo, bare } = makeRemoteRepo(dir, { 'a.txt': 'x\n' });
    sh(repo, ['remote', 'set-url', 'origin', 'https://bitbucket.org/ws/repo.git']);
    sh(repo, ['config', `url.${bare}.insteadOf`, 'https://bitbucket.org/ws/repo.git']);
    sh(repo, ['checkout', '-q', '-b', 'feature']);
    fs.writeFileSync(path.join(repo, 'feature.txt'), 'one\ntwo\n');
    sh(repo, ['add', '-A']); sh(repo, ['commit', '-q', '-m', 'feature']); sh(repo, ['push', '-q', 'origin', 'feature']);
    sh(repo, ['checkout', '-q', 'main']); sh(repo, ['branch', '-q', '-D', 'feature']);
    sh(repo, ['fetch', '-q', 'origin']);

    const findings = [
      { severity: 'major', title: 'Wrong line', description: 'two is wrong', file: 'feature.txt', line: 2 },
      { severity: 'nit', title: 'Changelog', description: 'worth a line', file: 'CHANGELOG.md', line: 1 },   // outside the diff
    ];
    const bb = fakeBitbucket();
    const gh = new FakeGitHub(bare);
    const github = new GitRouter(gh, new BitbucketCloud({ fetch: bb.fetch, env: () => ({ BITBUCKET_EMAIL: 'me@example.com', BITBUCKET_API_TOKEN: 'tok-123' }) }));
    const app = testApp(dir, new FakeRunner(() => ({ act: () => ({ structured: { verdict: 'request_changes', summary: 'two issues', findings } }) })), {}, github);

    const t = await app.engine.createTask({ repoPath: repo, pipeline: 'review-pr', prNumber: 1, approveOnClean: false });
    await app.engine.advance(t.id);
    await app.engine.settled(t.id);
    const hil = app.store.openHilForTask(t.id)[0]!;
    expect(hil.kind).toBe('approve_result');
    await app.engine.respondHil(hil.id, { decision: 'approve', comment: 'Two things.', findings: { 'review:0': 'post', 'review:1': 'post' }, reviewEvent: 'request_changes' }, 'web');
    await app.engine.advance(t.id);
    await app.engine.settled(t.id);

    const publish = app.store.phaseRunsForTask(t.id).filter((p) => p.phaseName === 'publish').at(-1)!;
    expect(publish.status).toBe('succeeded');
    expect(publish.resultText).toBe(`posted 2 finding(s) on PR #1 as a plain comment (1 with a \`path:line\` reference) (verdict REQUEST_CHANGES not sent: Bitbucket has no review verdicts) from ${hil.id}`);
    expect(bb.comments.length).toBe(1);
    expect(bb.comments[0]).toContain('Two things.');
    expect(bb.comments[0]).toContain('`feature.txt:2`');
    expect(bb.comments[0]).toContain('`CHANGELOG.md:1`');
    expect(gh.reviews).toEqual([]);                                  // nothing went to the GitHub side
    expect(bb.requests.filter((r) => r.startsWith('POST'))).toEqual(['POST /2.0/repositories/ws/repo/pullrequests/1/comments']);

    // a second advance does not publish the same review twice
    await app.engine.advance(t.id);
    await app.engine.settled(t.id);
    expect(bb.comments.length).toBe(1);
  });
});
