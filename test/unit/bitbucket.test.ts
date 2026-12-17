import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { BITBUCKET_CREDENTIALS_MISSING, BitbucketCloud, GitRouter, bitbucketSlugFromRemote, parseBitbucketRemote } from '../../server/src/git/bitbucket.js';
import type { GitHub } from '../../server/src/git/gh.js';
import { makeRemoteRepo, sh, tmpDir } from '../helpers.js';
import fs from 'node:fs';
import path from 'node:path';

const EMAIL = 'dev@example.com';
const TOKEN = 'ATATT3xFfGF0-secret-token';
const PAIR = `${EMAIL}:${TOKEN}`;
const BASIC = Buffer.from(PAIR).toString('base64');
const AUTH = { user: null, token: null };
const HEAD = 'abc123'.padEnd(40, '0');
const env = () => ({ BITBUCKET_EMAIL: EMAIL, BITBUCKET_API_TOKEN: TOKEN });

interface Call { method: string; url: string; headers: Record<string, string>; body: unknown }
type Reply = { status?: number; json?: unknown; statusText?: string };

/** A `fetch` that records every request and answers from `route`. */
function mockFetch(route: (c: Call) => Reply) {
  const calls: Call[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const c: Call = { method: init?.method ?? 'GET', url: String(url), headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(c);
    const r = route(c);
    return new Response(r.json === undefined ? null : JSON.stringify(r.json), { status: r.status ?? 200, statusText: r.statusText });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

function repoWithOrigin(url: string): string {
  const repo = tmpDir('sdlc-bb-unit-');
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['remote', 'add', 'origin', url], { cwd: repo });
  return repo;
}

const pr = (id: number, state = 'OPEN', extra: Record<string, unknown> = {}) => ({
  id, state, title: 'T', description: 'B', draft: false,
  links: { html: { href: `https://bitbucket.org/ws/repo/pull-requests/${id}` } },
  source: { branch: { name: 'feat' }, commit: { hash: HEAD } }, destination: { branch: { name: 'develop' } },
  author: { nickname: 'nick', display_name: 'Nick G' }, ...extra,
});

describe('parseBitbucketRemote', () => {
  it('parses https and ssh forms, and nothing else', () => {
    const r = { workspace: 'timteo', repo: 'pttg' };
    expect(parseBitbucketRemote('https://bitbucket.org/timteo/pttg.git')).toEqual(r);
    expect(parseBitbucketRemote('https://bitbucket.org/timteo/pttg')).toEqual(r);
    expect(parseBitbucketRemote('https://nick@bitbucket.org/timteo/pttg.git')).toEqual(r);
    expect(parseBitbucketRemote('https://bitbucket.org/timteo/pttg/')).toEqual(r);
    expect(parseBitbucketRemote('git@bitbucket.org:timteo/pttg.git')).toEqual(r);
    expect(parseBitbucketRemote('git@bitbucket.org:timteo/pttg')).toEqual(r);
    expect(parseBitbucketRemote('ssh://git@bitbucket.org/timteo/pttg.git')).toEqual(r);
    expect(parseBitbucketRemote('ssh://git@bitbucket.org:22/timteo/pttg')).toEqual(r);
    expect(parseBitbucketRemote('https://github.com/timteo/pttg.git')).toBeNull();
    expect(parseBitbucketRemote('git@github.com:timteo/pttg.git')).toBeNull();
    expect(parseBitbucketRemote('https://bitbucket.org.evil.com/timteo/pttg.git')).toBeNull();
    expect(parseBitbucketRemote('/srv/git/pttg.git')).toBeNull();
  });

  it('bitbucketSlugFromRemote reads the origin of a repository', async () => {
    expect(await bitbucketSlugFromRemote(repoWithOrigin('git@bitbucket.org:timteo/pttg-admin.git'))).toBe('timteo/pttg-admin');
    expect(await bitbucketSlugFromRemote(repoWithOrigin('https://github.com/o/r.git'))).toBeNull();
  });
});

describe('BitbucketCloud', () => {
  it('prCreate looks for an open PR, then POSTs the PR with basic auth and returns its link and id', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    const { fetch, calls } = mockFetch((c) => (c.method === 'GET' ? { json: { values: [] } } : { status: 201, json: pr(7) }));
    const bb = new BitbucketCloud({ fetch, env, baseUrl: 'https://api.test/2.0' });
    const out = await bb.prCreate({ cwd: repo, head: 'feat', base: 'develop', title: 'Title', body: 'Body', draft: true }, AUTH);
    expect(out).toEqual({ url: 'https://bitbucket.org/ws/repo/pull-requests/7', number: 7 });
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST']);
    expect(calls[0]!.url).toBe(`https://api.test/2.0/repositories/ws/repo/pullrequests?q=${encodeURIComponent('source.branch.name="feat" AND state="OPEN"')}`);
    expect(calls[1]!.url).toBe('https://api.test/2.0/repositories/ws/repo/pullrequests');
    expect(calls[1]!.body).toEqual({ title: 'Title', description: 'Body', source: { branch: { name: 'feat' } }, destination: { branch: { name: 'develop' } }, draft: true });
    for (const c of calls) expect(c.headers.Authorization).toBe(`Basic ${BASIC}`);
  });

  it('prCreate returns the open PR the GET finds and does not POST', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    const { fetch, calls } = mockFetch(() => ({ json: { values: [pr(3)] } }));
    const out = await new BitbucketCloud({ fetch, env }).prCreate({ cwd: repo, head: 'feat', base: 'develop', title: 'T', body: 'B', draft: false }, AUTH);
    expect(out).toEqual({ url: 'https://bitbucket.org/ws/repo/pull-requests/3', number: 3 });
    expect(calls.map((c) => c.method)).toEqual(['GET']);
    expect(calls[0]!.url.startsWith('https://api.bitbucket.org/2.0/repositories/ws/repo/pullrequests?q=')).toBe(true);
  });

  it('prCreate does not reuse a listed PR from another branch', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    const { fetch, calls } = mockFetch((c) => (c.method === 'GET' ? { json: { values: [pr(3, 'OPEN', { source: { branch: { name: 'other' } } })] } } : { status: 201, json: pr(4) }));
    const out = await new BitbucketCloud({ fetch, env }).prCreate({ cwd: repo, head: 'feat', base: 'develop', title: 'T', body: 'B', draft: false }, AUTH);
    expect([out.number, calls.map((c) => c.method)]).toEqual([4, ['GET', 'POST']]);
  });

  it('a 4xx answer: method, path, status and Bitbucket\'s message, and no credentials in any form', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    // a hostile server echoing the credentials back must not get them into the error text either
    const { fetch } = mockFetch(() => ({ status: 403, json: { type: 'error', error: { message: `Forbidden for ${PAIR} ${BASIC} ${TOKEN}` } } }));
    const err = (await new BitbucketCloud({ fetch, env }).prComment(repo, 5, 'hi', AUTH).catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/^Bitbucket POST \/repositories\/ws\/repo\/pullrequests\/5\/comments failed: 403 Forbidden for/);
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).not.toContain(PAIR);
    expect(err.message).not.toContain(BASIC);
    expect(err.message).not.toContain('api.bitbucket.org');
  });

  it('missing credentials: the shared message, nothing requested', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    const { fetch, calls } = mockFetch(() => ({ json: {} }));
    for (const e of [{}, { BITBUCKET_EMAIL: EMAIL }, { BITBUCKET_API_TOKEN: TOKEN }]) {
      const bb = new BitbucketCloud({ fetch, env: () => e });
      await expect(bb.prCreate({ cwd: repo, head: 'a', base: 'b', title: 't', body: '', draft: false }, AUTH)).rejects.toThrow(BITBUCKET_CREDENTIALS_MISSING);
    }
    expect(calls).toEqual([]);
  });

  it('prView maps the PR and its state to the words the engine uses', async () => {
    const repo = repoWithOrigin('git@bitbucket.org:ws/repo.git');
    let state = 'OPEN';
    const { fetch, calls } = mockFetch(() => ({ json: pr(9, state) }));
    const bb = new BitbucketCloud({ fetch, env });
    expect(await bb.prView(repo, 9, AUTH)).toEqual({
      number: 9, url: 'https://bitbucket.org/ws/repo/pull-requests/9', title: 'T', body: 'B', headRefName: 'feat', baseRefName: 'develop',
      state: 'OPEN', isDraft: false, headRefOid: HEAD, author: { login: 'nick' },
    });
    expect(calls[0]!.url).toBe('https://api.bitbucket.org/2.0/repositories/ws/repo/pullrequests/9');
    const states: Record<string, string> = { OPEN: 'OPEN', MERGED: 'MERGED', DECLINED: 'CLOSED', SUPERSEDED: 'CLOSED' };
    for (const [bbState, ours] of Object.entries(states)) { state = bbState; expect((await bb.prView(repo, 9, AUTH)).state).toBe(ours); }
    expect((await bb.prFeedback(repo, 9, AUTH))).toEqual({ state: 'CLOSED', comments: [] });
  });

  it('prView falls back to the display name when the author has no nickname', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    const { fetch } = mockFetch(() => ({ json: pr(1, 'OPEN', { author: { display_name: 'Nick G' } }) }));
    expect((await new BitbucketCloud({ fetch, env }).prView(repo, 1, AUTH)).author).toEqual({ login: 'Nick G' });
  });

  it('prView expands the abbreviated source commit Bitbucket reports, fetching the branch when the commit is new', async () => {
    const dir = tmpDir('sdlc-bb-short-');
    const { repo, bare } = makeRemoteRepo(dir);
    sh(repo, ['remote', 'set-url', 'origin', 'https://bitbucket.org/ws/repo.git']);
    sh(repo, ['config', `url.${bare}.insteadOf`, 'https://bitbucket.org/ws/repo.git']);
    // a commit pushed to the PR branch from elsewhere: not in the local repository yet
    const other = tmpDir('sdlc-bb-short-other-');
    sh(other, ['clone', '-q', bare, '.']);
    sh(other, ['checkout', '-q', '-b', 'feat']);
    fs.writeFileSync(path.join(other, 'f.txt'), 'x\n');
    sh(other, ['add', '-A']); sh(other, ['commit', '-q', '-m', 'f']); sh(other, ['push', '-q', 'origin', 'feat']);
    const full = sh(other, ['rev-parse', 'HEAD']);
    let hash = full.slice(0, 12);
    const { fetch } = mockFetch(() => ({ json: pr(2, 'OPEN', { source: { branch: { name: 'feat' }, commit: { hash } } }) }));
    const bb = new BitbucketCloud({ fetch, env });
    expect((await bb.prView(repo, 2, AUTH)).headRefOid).toBe(full);          // fetched, then expanded
    expect((await bb.prView(repo, 2, AUTH)).headRefOid).toBe(full);          // already known: expanded locally
    hash = 'deadbeef0123';                                                     // nowhere to be found: passed on as it came
    expect((await bb.prView(repo, 2, AUTH)).headRefOid).toBe('deadbeef0123');
  });

  it('prComment, postReview, prEditBase and prClose send the expected requests', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    const { fetch, calls } = mockFetch((c) => (c.method === 'GET' ? { json: pr(4) } : { json: {} }));
    const bb = new BitbucketCloud({ fetch, env });
    await bb.prComment(repo, 4, 'hello', AUTH);
    expect(calls.at(-1)).toMatchObject({ method: 'POST', url: 'https://api.bitbucket.org/2.0/repositories/ws/repo/pullrequests/4/comments', body: { content: { raw: 'hello' } } });
    await bb.postReview({ cwd: repo, number: 4, event: 'REQUEST_CHANGES', body: 'summary', comments: [{ path: 'a.ts', line: 3, body: 'fix' }] }, AUTH);
    expect(calls.at(-1)!.body).toEqual({ content: { raw: 'summary\n\n---\n\n`a.ts:3`\n\nfix' } });
    const before = calls.length;
    await bb.postReview({ cwd: repo, number: 4, event: 'APPROVE', body: '', comments: [] }, AUTH);
    expect(calls.length).toBe(before);
    await bb.prEditBase(repo, 4, 'main', AUTH);
    expect(calls.slice(-2).map((c) => [c.method, c.url, c.body])).toEqual([
      ['GET', 'https://api.bitbucket.org/2.0/repositories/ws/repo/pullrequests/4', undefined],
      ['PUT', 'https://api.bitbucket.org/2.0/repositories/ws/repo/pullrequests/4', { title: 'T', destination: { branch: { name: 'main' } } }],
    ]);
    await bb.prClose(repo, 4, AUTH);
    expect(calls.at(-1)).toMatchObject({ method: 'POST', url: 'https://api.bitbucket.org/2.0/repositories/ws/repo/pullrequests/4/decline' });
  });

  it('prMerge refuses with the human-merge text; lists are empty; repoInfo is the slug', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    const { fetch, calls } = mockFetch(() => ({ json: {} }));
    const bb = new BitbucketCloud({ fetch, env });
    await expect(bb.prMerge(repo, 12, 'merge', AUTH)).rejects.toThrow('sdlc does not merge pull requests here; merge PR #12 on Bitbucket');
    expect([await bb.prList(repo, AUTH), await bb.prAuthors(repo, AUTH), await bb.assignees(repo, AUTH)]).toEqual([[], [], []]);
    expect(await bb.repoInfo(repo, AUTH)).toEqual({ slug: 'ws/repo', parent: null });
    expect(calls).toEqual([]);
  });
});

describe('GitRouter', () => {
  /** A `GitHub` whose every method records its name and the side it was called on. */
  const recorder = (side: string, log: string[]) => new Proxy({}, { get: (_t, name) => name === 'then' ? undefined : async () => { log.push(`${side}.${String(name)}`); return null; } }) as unknown as GitHub;

  it('sends repository calls on a bitbucket.org origin to Bitbucket, the rest to gh', async () => {
    const log: string[] = [];
    const router = new GitRouter(recorder('gh', log), recorder('bb', log));
    const bbRepo = repoWithOrigin('git@bitbucket.org:ws/repo.git');
    const ghRepo = repoWithOrigin('https://github.com/o/r.git');
    const noRemote = tmpDir('sdlc-bb-none-');
    execFileSync('git', ['init', '-q', noRemote]);
    await router.prView(bbRepo, 1, AUTH);
    await router.prCreate({ cwd: bbRepo, head: 'h', base: 'b', title: 't', body: '', draft: false }, AUTH);
    await router.postReview({ cwd: bbRepo, number: 1, event: 'COMMENT', body: 'x', comments: [] }, AUTH);
    await router.prList(bbRepo, AUTH);
    await router.prView(ghRepo, 1, AUTH);
    await router.prMerge(ghRepo, 1, 'merge', AUTH);
    await router.prList(noRemote, AUTH);
    await router.accounts();
    await router.tokenFor('x');
    await router.listRepos(AUTH);
    expect(log).toEqual(['bb.prView', 'bb.prCreate', 'bb.postReview', 'bb.prList', 'gh.prView', 'gh.prMerge', 'gh.prList', 'gh.accounts', 'gh.tokenFor', 'gh.listRepos']);
  });
});
