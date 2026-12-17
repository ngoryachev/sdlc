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

  it('lists are empty; repoInfo is the slug', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    const { fetch, calls } = mockFetch(() => ({ json: {} }));
    const bb = new BitbucketCloud({ fetch, env });
    expect([await bb.prList(repo, AUTH), await bb.prAuthors(repo, AUTH), await bb.assignees(repo, AUTH)]).toEqual([[], [], []]);
    expect(await bb.repoInfo(repo, AUTH)).toEqual({ slug: 'ws/repo', parent: null });
    expect(calls).toEqual([]);
  });
});

describe('BitbucketCloud.prMerge', () => {
  const PR = 'https://api.bitbucket.org/2.0/repositories/ws/repo/pullrequests/12';
  const fast = { env, sleep: async () => {}, mergePollMs: 1, mergeTimeoutMs: 5 };
  const noSecrets = (m: string) => { for (const s of [TOKEN, EMAIL, PAIR, BASIC]) expect(m).not.toContain(s); };

  for (const [method, strategy] of [['merge', 'merge_commit'], ['squash', 'squash']] as const) {
    it(`${method}: POSTs merge_strategy ${strategy}, keeps the source branch, sends no message`, async () => {
      const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
      const { fetch, calls } = mockFetch((c) => (c.method === 'GET' ? { json: pr(12) } : { json: pr(12, 'MERGED') }));
      await new BitbucketCloud({ fetch, ...fast }).prMerge(repo, 12, method, AUTH);
      expect(calls.map((c) => [c.method, c.url])).toEqual([['GET', PR], ['POST', `${PR}/merge`]]);   // not a draft: no PUT
      expect(calls[1]!.body).toEqual({ merge_strategy: strategy, close_source_branch: false });
      for (const c of calls) expect(c.headers.Authorization).toBe(`Basic ${BASIC}`);
    });
  }

  it('rebase is refused before any request', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    const { fetch, calls } = mockFetch(() => ({ json: {} }));
    await expect(new BitbucketCloud({ fetch, ...fast }).prMerge(repo, 12, 'rebase', AUTH)).rejects.toThrow('Bitbucket Cloud has no rebase merge; land PR #12 with merge or squash');
    expect(calls).toEqual([]);
  });

  it('a draft PR is undrafted (PUT with its title) before the merge', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    const { fetch, calls } = mockFetch((c) => (c.method === 'GET' ? { json: pr(12, 'OPEN', { draft: true }) } : { json: pr(12) }));
    await new BitbucketCloud({ fetch, ...fast }).prMerge(repo, 12, 'squash', AUTH);
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['GET', PR, undefined],
      ['PUT', PR, { title: 'T', draft: false }],
      ['POST', `${PR}/merge`, { merge_strategy: 'squash', close_source_branch: false }],
    ]);
  });

  it('a failing undraft does not stop the merge; the merge\'s own error is the one that surfaces', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    const { fetch, calls } = mockFetch((c) => (c.method === 'GET' ? { json: pr(12, 'OPEN', { draft: true }) }
      : c.method === 'PUT' ? { status: 500, json: { error: { message: 'undraft broke' } } }
        : { status: 400, json: { error: { message: 'Draft pull requests cannot be merged' } } }));
    const err = (await new BitbucketCloud({ fetch, ...fast }).prMerge(repo, 12, 'merge', AUTH).catch((e: Error) => e)) as Error;
    expect(calls.map((c) => c.method)).toEqual(['GET', 'PUT', 'POST']);
    expect(err.message).toBe('Bitbucket POST /repositories/ws/repo/pullrequests/12/merge failed: 400 Draft pull requests cannot be merged');
  });

  const refusals: Array<[number, string]> = [
    [409, 'Unable to merge: there are merge conflicts'],
    [400, 'You can\'t merge until you have 2 approvals'],
  ];
  for (const [status, text] of refusals) {
    it(`a ${status} refusal carries Bitbucket's message and no credentials`, async () => {
      const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
      const { fetch } = mockFetch((c) => (c.method === 'GET' ? { json: pr(12) } : { status, json: { type: 'error', error: { message: `${text} (${PAIR} ${BASIC} ${TOKEN} ${EMAIL})` } } }));
      const err = (await new BitbucketCloud({ fetch, ...fast }).prMerge(repo, 12, 'merge', AUTH).catch((e: Error) => e)) as Error;
      expect(err.message).toContain(`Bitbucket POST /repositories/ws/repo/pullrequests/12/merge failed: ${status} ${text}`);
      noSecrets(err.message);
    });
  }

  /** 202 on the merge, then `states` (one per poll, the last repeated) from the task status URL. */
  function queued(states: Array<Reply>, link: 'body' | 'location' = 'body', href = `${PR}/merge/task-status/abc`) {
    const calls: Call[] = [];
    let poll = 0;
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const c: Call = { method: init?.method ?? 'GET', url: String(url), headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(c);
      if (c.url === PR) return new Response(JSON.stringify(pr(12)), { status: 200 });
      if (c.url === `${PR}/merge`) {
        return link === 'body'
          ? new Response(JSON.stringify({ task_status: 'PENDING', links: { self: { href } } }), { status: 202 })
          : new Response(null, { status: 202, headers: { Location: href } });
      }
      const r = states[Math.min(poll++, states.length - 1)]!;
      return new Response(r.json === undefined ? null : JSON.stringify(r.json), { status: r.status ?? 200 });
    }) as typeof globalThis.fetch;
    return { fetch, calls, polls: () => calls.filter((c) => c.url.includes('/task-status/')) };
  }

  it('202: polls the task status link (with auth) until SUCCESS', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    const q = queued([{ json: { task_status: 'PENDING' } }, { json: { task_status: 'SUCCESS', merge_result: pr(12, 'MERGED') } }]);
    const slept: number[] = [];
    await new BitbucketCloud({ fetch: q.fetch, env, mergePollMs: 7, mergeTimeoutMs: 1000, sleep: async (ms) => { slept.push(ms); } }).prMerge(repo, 12, 'merge', AUTH);
    expect(q.polls().map((c) => [c.method, c.url, c.headers.Authorization])).toEqual([
      ['GET', `${PR}/merge/task-status/abc`, `Basic ${BASIC}`], ['GET', `${PR}/merge/task-status/abc`, `Basic ${BASIC}`],
    ]);
    expect(slept).toEqual([7, 7]);
  });

  it('202 with only a Location header is followed the same way', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    const q = queued([{ json: { task_status: 'SUCCESS' } }], 'location');
    await new BitbucketCloud({ fetch: q.fetch, ...fast }).prMerge(repo, 12, 'squash', AUTH);
    expect(q.polls().length).toBe(1);
  });

  it('202 then FAILED: the error carries Bitbucket\'s text', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    const q = queued([{ json: { task_status: 'PENDING' } }, { json: { task_status: 'FAILED', merge_result: { error: { message: `merge checks failed for ${TOKEN}` } } } }]);
    const err = (await new BitbucketCloud({ fetch: q.fetch, ...fast }).prMerge(repo, 12, 'merge', AUTH).catch((e: Error) => e)) as Error;
    expect(err.message).toBe('Bitbucket: merge of PR #12 failed: merge checks failed for ***');
  });

  it('202 then an HTTP error on the poll: Bitbucket\'s text, scrubbed', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    const q = queued([{ status: 409, json: { error: { message: `conflict ${BASIC}` } } }]);
    const err = (await new BitbucketCloud({ fetch: q.fetch, ...fast }).prMerge(repo, 12, 'merge', AUTH).catch((e: Error) => e)) as Error;
    expect(err.message).toBe('Bitbucket GET /repositories/ws/repo/pullrequests/12/merge/task-status/abc failed: 409 conflict ***');
  });

  it('202 still PENDING at the bound: "still in progress", after a bounded number of polls', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    const q = queued([{ json: { task_status: 'PENDING' } }]);
    const err = (await new BitbucketCloud({ fetch: q.fetch, env, sleep: async () => {}, mergePollMs: 10, mergeTimeoutMs: 40 }).prMerge(repo, 12, 'merge', AUTH).catch((e: Error) => e)) as Error;
    expect(err.message).toBe('merge of PR #12 is still in progress on Bitbucket; the next sync marks the task merged');
    expect(q.polls().length).toBeGreaterThanOrEqual(1);
    expect(q.polls().length).toBeLessThanOrEqual(4);
  });

  it('202 without a link is not taken for success', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    const { fetch } = mockFetch((c) => (c.method === 'GET' ? { json: pr(12) } : { status: 202, json: { task_status: 'PENDING' } }));
    await expect(new BitbucketCloud({ fetch, ...fast }).prMerge(repo, 12, 'merge', AUTH)).rejects.toThrow('merge of PR #12 is still in progress on Bitbucket');
  });

  it('a task status link on another host gets no request (and no credentials)', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    const q = queued([{ json: { task_status: 'SUCCESS' } }], 'body', 'https://evil.example/2.0/task-status/abc');
    const err = (await new BitbucketCloud({ fetch: q.fetch, ...fast }).prMerge(repo, 12, 'merge', AUTH).catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/refusing to send credentials to https:\/\/evil\.example/);
    expect(q.calls.map((c) => c.url)).toEqual([PR, `${PR}/merge`]);
  });

  it('202 with a host-relative Location is resolved against the API host and polled with auth', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    const q = queued([{ json: { task_status: 'success' } }], 'location', '/2.0/repositories/ws/repo/pullrequests/12/merge/task-status/rel');
    await new BitbucketCloud({ fetch: q.fetch, ...fast }).prMerge(repo, 12, 'merge', AUTH);
    expect(q.polls().map((c) => [c.url, c.headers.Authorization])).toEqual([[`${PR}/merge/task-status/rel`, `Basic ${BASIC}`]]);
  });

  it('a task status link that only looks like the API host (userinfo trick) gets no request', async () => {
    const repo = repoWithOrigin('https://bitbucket.org/ws/repo.git');
    const q = queued([{ json: { task_status: 'SUCCESS' } }], 'body', 'https://api.bitbucket.org@evil.example/2.0/task-status/abc');
    await expect(new BitbucketCloud({ fetch: q.fetch, ...fast }).prMerge(repo, 12, 'merge', AUTH)).rejects.toThrow(/refusing to send credentials/);
    expect(q.calls.map((c) => c.url)).toEqual([PR, `${PR}/merge`]);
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
