import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { GhCli, mergeLogins } from '../../server/src/git/gh.js';
import { tmpDir } from '../helpers.js';

const AUTH = { user: 'me', token: 'tok' };

/**
 * `GhCli` against a stub `gh` that is first on PATH: it logs its arguments and prints the file named after the command
 * (`repo`, `pr`, `api`), or fails when there is none. The real gh is never run.
 */
describe('GhCli: the people of a repository', () => {
  const realPath = process.env.PATH;
  let dir: string;
  const answer = (cmd: 'repo' | 'pr' | 'api', out: string) => fs.writeFileSync(path.join(dir, cmd), out);
  const fail = (cmd: 'repo' | 'pr' | 'api') => fs.rmSync(path.join(dir, cmd), { force: true });
  const calls = (cmd: string) => fs.readFileSync(path.join(dir, 'log'), 'utf8').split('\n').filter((l) => l.startsWith(`${cmd} `));

  beforeEach(() => {
    dir = tmpDir('sdlc-gh-stub-');
    fs.writeFileSync(path.join(dir, 'log'), '');
    fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/sh\necho "$*" >> '${dir}/log'\n[ -f "${dir}/$1" ] || { echo 'HTTP 502: Bad Gateway' >&2; exit 1; }\ncat "${dir}/$1"\n`, { mode: 0o755 });
    process.env.PATH = `${dir}${path.delimiter}${realPath}`;
    answer('repo', JSON.stringify({ nameWithOwner: 'me/fork', parent: { owner: { login: 'acme' }, name: 'web' } }));
  });
  afterEach(() => { process.env.PATH = realPath; fs.rmSync(dir, { recursive: true, force: true }); });

  it('reads the pull requests of every state from the parent of a fork, and keeps the spelling rules match against', async () => {
    answer('pr', JSON.stringify([{ author: { login: 'carol' } }, { author: { login: 'app/dependabot' } }, { author: null }, { author: { login: '' } }, { author: { login: 'Carol' } }, { author: { login: 'dave' } }]));
    expect(await new GhCli().prAuthors(dir, AUTH)).toEqual(['carol', 'app/dependabot', 'dave']);
    expect(calls('pr')).toEqual(['pr list --repo acme/web --state all --limit 200 --json author']);
  });

  it('reads the assignees from the parent of a fork, without bots', async () => {
    answer('api', [{ login: 'erin', type: 'User' }, { login: 'dependabot[bot]', type: 'Bot' }, { login: 'ci', type: 'Bot' }, { login: 'odd[bot]', type: 'User' }, { login: 'frank', type: 'User' }].map((u) => JSON.stringify(u)).join('\n'));
    expect(await new GhCli().assignees(dir, AUTH)).toEqual(['erin', 'frank']);
    expect(calls('api')).toHaveLength(1);
    expect(calls('api')[0]).toContain('repos/acme/web/assignees');
  });

  it('remembers an answer, per source and account, and never a failure', async () => {
    const gh = new GhCli();
    answer('api', JSON.stringify({ login: 'erin', type: 'User' }));
    fail('pr');
    await expect(gh.prAuthors(dir, AUTH)).rejects.toThrow('502');
    expect(await gh.assignees(dir, AUTH)).toEqual(['erin']);
    answer('pr', JSON.stringify([{ author: { login: 'carol' } }]));
    expect(await gh.prAuthors(dir, AUTH)).toEqual(['carol']);     // asked again after the failure
    fail('pr'); fail('api');
    expect(await gh.prAuthors(dir, AUTH)).toEqual(['carol']);     // served from memory
    expect(await gh.assignees(dir, AUTH)).toEqual(['erin']);
    expect([calls('pr').length, calls('api').length]).toEqual([2, 1]);
    await expect(gh.prAuthors(dir, { user: 'other', token: 't' })).rejects.toThrow('502');
  });

  it('fails when the repository cannot be determined, instead of returning an empty list', async () => {
    fail('repo');
    await expect(new GhCli().prAuthors(dir, AUTH)).rejects.toThrow('cannot determine the GitHub repository');
    await expect(new GhCli().assignees(dir, AUTH)).rejects.toThrow('cannot determine the GitHub repository');
  });
});

describe('mergeLogins', () => {
  it('keeps the first spelling of a login and the order of the lists', () => {
    expect(mergeLogins(['Bob', 'alice'], ['ALICE', 'bob', 'carol'], [])).toEqual(['Bob', 'alice', 'carol']);
  });
});
