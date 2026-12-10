import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { GhCli } from '../../server/src/git/gh.js';
import { tmpDir } from '../helpers.js';

const AUTH = { user: 'me', token: 'tok' };
const GRAPHQL = 'GraphQL: Something went wrong while executing your query. Please include `ABCD:1234` when reporting this issue.';
const PR = { head: 'feat', base: 'main', title: 'Add a thing', body: 'Body with "quotes"\nand lines', draft: true };

/**
 * `GhCli.prCreate` against a stub `gh` first on PATH. The stub logs its arguments, copies the file given to `--input`
 * to `input.json`, and answers by command: `repo`, `api`, or `pr-create` / `pr-list` for `pr`. A `<key>.err` file is
 * printed to stderr with exit 1; with neither file present it fails with a distinct message. The real gh is never run.
 */
describe('GhCli.prCreate', () => {
  const realPath = process.env.PATH;
  let dir: string;
  const answer = (key: string, out: string) => fs.writeFileSync(path.join(dir, key), out);
  const failWith = (key: string, err: string) => fs.writeFileSync(path.join(dir, `${key}.err`), err);
  const log = () => fs.readFileSync(path.join(dir, 'log'), 'utf8').split('\n').filter(Boolean);
  const calls = (prefix: string) => log().filter((l) => l.startsWith(prefix));
  const input = () => JSON.parse(fs.readFileSync(path.join(dir, 'input.json'), 'utf8')) as unknown;
  const create = () => new GhCli().prCreate({ cwd: dir, ...PR }, AUTH);
  const nonFork = () => answer('repo', JSON.stringify({ nameWithOwner: 'me/app', parent: null }));
  const fork = () => answer('repo', JSON.stringify({ nameWithOwner: 'me/fork', parent: { owner: { login: 'acme' }, name: 'web' } }));

  beforeEach(() => {
    dir = tmpDir('sdlc-gh-pr-');
    fs.writeFileSync(path.join(dir, 'log'), '');
    fs.writeFileSync(path.join(dir, 'tokens'), '');
    fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/sh
D='${dir}'
echo "$*" >> "$D/log"
echo "$1 $2 \${GH_TOKEN:-none}" >> "$D/tokens"
prev=''
for a in "$@"; do [ "$prev" = '--input' ] && cp "$a" "$D/input.json"; prev="$a"; done
if [ "$1" = pr ]; then key="pr-$2"; else key="$1"; fi
if [ -f "$D/$key.err" ]; then cat "$D/$key.err" >&2; exit 1; fi
[ -f "$D/$key" ] || { echo "stub: no answer for $key" >&2; exit 1; }
cat "$D/$key"
`, { mode: 0o755 });
    process.env.PATH = `${dir}${path.delimiter}${realPath}`;
  });
  afterEach(() => { process.env.PATH = realPath; fs.rmSync(dir, { recursive: true, force: true }); });

  it('returns the url and number gh pr create prints, and calls nothing else', async () => {
    nonFork();
    answer('pr-create', 'Warning: 1 uncommitted change\nhttps://github.com/me/app/pull/12\n');
    expect(await create()).toEqual({ url: 'https://github.com/me/app/pull/12', number: 12 });
    expect(calls('pr create')).toHaveLength(1);
    expect(calls('pr create')[0]).toMatch(/^pr create --head feat --base main --title Add a thing --body-file \S+ --draft --repo me\/app$/);
    expect(calls('pr list')).toEqual([]);
    expect(calls('api')).toEqual([]);
  });

  it('(a) on a GraphQL failure with no PR found, creates the PR over REST', async () => {
    nonFork();
    failWith('pr-create', GRAPHQL);
    answer('pr-list', '[]');
    answer('api', JSON.stringify({ html_url: 'https://github.com/me/app/pull/7', number: 7, state: 'open' }));
    expect(await create()).toEqual({ url: 'https://github.com/me/app/pull/7', number: 7 });
    expect(calls('pr list')).toEqual(['pr list --repo me/app --head feat --base main --state open --json url,number,headRepositoryOwner']);
    expect(calls('api')).toHaveLength(1);
    expect(calls('api')[0]).toMatch(/^api repos\/me\/app\/pulls --method POST --input \S+\.json$/);
    expect(input()).toEqual({ title: PR.title, head: 'feat', base: 'main', body: PR.body, draft: true });
    // the payload file is removed afterwards
    expect(fs.existsSync(calls('api')[0].split(' --input ')[1])).toBe(false);
  });

  it('(b) returns the PR the failed gh pr create made anyway, without creating a second one', async () => {
    nonFork();
    failWith('pr-create', GRAPHQL);
    answer('pr-list', JSON.stringify([
      { url: 'https://github.com/me/app/pull/4', number: 4, headRepositoryOwner: { login: 'someone' } },
      { url: 'https://github.com/me/app/pull/5', number: 5, headRepositoryOwner: { login: 'Me' } },
    ]));
    expect(await create()).toEqual({ url: 'https://github.com/me/app/pull/5', number: 5 });
    expect(calls('api')).toEqual([]);
  });

  it('(b) ignores a listed PR whose head is in another account', async () => {
    nonFork();
    failWith('pr-create', GRAPHQL);
    answer('pr-list', JSON.stringify([{ url: 'https://github.com/me/app/pull/4', number: 4, headRepositoryOwner: { login: 'someone' } }, { url: 'https://github.com/me/app/pull/3', number: 3, headRepositoryOwner: null }]));
    answer('api', JSON.stringify({ html_url: 'https://github.com/me/app/pull/8', number: 8 }));
    expect(await create()).toEqual({ url: 'https://github.com/me/app/pull/8', number: 8 });
    expect(calls('api')).toHaveLength(1);
  });

  it('(c) when REST fails too, throws one error with the REST reason first and the GraphQL error after it', async () => {
    nonFork();
    failWith('pr-create', GRAPHQL);
    answer('pr-list', '[]');
    failWith('api', 'HTTP 422: Validation Failed (https://api.github.com/repos/me/app/pulls)');
    const err = await create().then(() => null, (e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const msg = err!.message;
    expect(msg).toContain('HTTP 422: Validation Failed');
    expect(msg).toContain(GRAPHQL);
    expect(msg.indexOf('422')).toBeLessThan(msg.indexOf('GraphQL'));
    expect(msg.slice(0, 160)).toContain('422');
  });

  it('(c) when the lookup of an existing PR fails, throws the combined error and does not POST', async () => {
    nonFork();
    failWith('pr-create', GRAPHQL);
    failWith('pr-list', 'HTTP 502: Bad Gateway');
    const err = await create().then(() => null, (e: Error) => e);
    expect(err!.message).toContain('HTTP 502: Bad Gateway');
    expect(err!.message).toContain(GRAPHQL);
    expect(err!.message.indexOf('502')).toBeLessThan(err!.message.indexOf('GraphQL'));
    expect(calls('api')).toEqual([]);
  });

  it('(c) treats a REST answer without html_url or number as a failure', async () => {
    nonFork();
    failWith('pr-create', GRAPHQL);
    answer('pr-list', '[]');
    answer('api', JSON.stringify({ message: 'odd' }));
    await expect(create()).rejects.toThrow(/unexpected response.*GraphQL/s);
  });

  it('(d) rethrows any other gh pr create failure unchanged, with no lookup and no REST call', async () => {
    nonFork();
    const already = 'a pull request for branch "feat" into branch "main" already exists:\nhttps://github.com/me/app/pull/3';
    failWith('pr-create', already);
    answer('pr-list', '[]');
    answer('api', '{}');
    const err = await create().then(() => null, (e: Error) => e);
    expect(err!.message).toBe(`gh pr create --head failed: ${already}`);
    expect(calls('pr create')).toHaveLength(1);
    expect(calls('pr list')).toEqual([]);
    expect(calls('api')).toEqual([]);
  });

  it('(e) for a fork, targets the parent with owner:branch and accepts only a PR from the fork owner', async () => {
    fork();
    failWith('pr-create', GRAPHQL);
    answer('pr-list', JSON.stringify([{ url: 'https://github.com/acme/web/pull/9', number: 9, headRepositoryOwner: { login: 'acme' } }]));
    answer('api', JSON.stringify({ html_url: 'https://github.com/acme/web/pull/10', number: 10 }));
    expect(await create()).toEqual({ url: 'https://github.com/acme/web/pull/10', number: 10 });
    expect(calls('pr create')[0]).toMatch(/^pr create --head me:feat --base main .* --repo acme\/web$/);
    expect(calls('pr list')).toEqual(['pr list --repo acme/web --head feat --base main --state open --json url,number,headRepositoryOwner']);
    expect(calls('api')[0]).toMatch(/^api repos\/acme\/web\/pulls --method POST --input /);
    expect(input()).toEqual({ title: PR.title, head: 'me:feat', base: 'main', body: PR.body, draft: true });
  });

  it('(e) for a fork, returns an existing PR from the fork owner', async () => {
    fork();
    failWith('pr-create', GRAPHQL);
    answer('pr-list', JSON.stringify([{ url: 'https://github.com/acme/web/pull/9', number: 9, headRepositoryOwner: { login: 'acme' } }, { url: 'https://github.com/acme/web/pull/11', number: 11, headRepositoryOwner: { login: 'me' } }]));
    expect(await create()).toEqual({ url: 'https://github.com/acme/web/pull/11', number: 11 });
    expect(calls('api')).toEqual([]);
  });

  it('rethrows the GraphQL error unchanged when the repository is unknown', async () => {
    failWith('pr-create', GRAPHQL);   // no `repo` answer: gh repo view fails, repoInfo is null
    answer('pr-list', '[]');
    answer('api', '{}');
    const err = await create().then(() => null, (e: Error) => e);
    expect(err!.message).toBe(`gh pr create --head failed: ${GRAPHQL}`);
    expect(log().map((l) => l.split(' ').slice(0, 2).join(' '))).toEqual(['repo view', 'pr create']);
    expect(calls('pr create')[0]).not.toContain('--repo');
  });
  it('runs every gh call of the fallback with the repository token', async () => {
    nonFork();
    failWith('pr-create', GRAPHQL);
    answer('pr-list', '[]');
    answer('api', JSON.stringify({ html_url: 'https://github.com/me/app/pull/7', number: 7 }));
    await create();
    const tokens = fs.readFileSync(path.join(dir, 'tokens'), 'utf8').split('\n').filter(Boolean);
    expect(tokens.map((l) => l.split(' ').slice(0, 2).join(' '))).toEqual(['repo view', 'pr create', 'pr list', 'api repos/me/app/pulls']);
    for (const l of tokens) expect(l.endsWith(' tok')).toBe(true);
  });

  it('sends draft: false over REST for a ready PR, and drops the body file in every case', async () => {
    nonFork();
    failWith('pr-create', GRAPHQL);
    answer('pr-list', '[]');
    answer('api', JSON.stringify({ html_url: 'https://github.com/me/app/pull/7', number: 7 }));
    await new GhCli().prCreate({ cwd: dir, ...PR, draft: false }, AUTH);
    expect(calls('pr create')[0]).not.toContain('--draft');
    expect(input()).toEqual({ title: PR.title, head: 'feat', base: 'main', body: PR.body, draft: false });
    const bodyFile = /--body-file (\S+)/.exec(calls('pr create')[0])![1];
    expect(fs.existsSync(bodyFile)).toBe(false);
  });

  it('treats an unparsable gh pr list answer as a fallback failure and does not POST', async () => {
    nonFork();
    failWith('pr-create', GRAPHQL);
    answer('pr-list', 'not json');
    answer('api', JSON.stringify({ html_url: 'https://github.com/me/app/pull/7', number: 7 }));
    const err = await create().then(() => null, (e: Error) => e);
    expect(err!.message).toMatch(/^REST fallback failed: .*GraphQL/s);
    expect(calls('api')).toEqual([]);
  });
});
