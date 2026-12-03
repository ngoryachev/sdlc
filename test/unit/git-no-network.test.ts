import { describe, expect, it } from 'vitest';
import { git } from '../../server/src/git/git.js';
import { makeRemoteRepo, tmpDir } from '../helpers.js';

/** `GIT_ALLOW_PROTOCOL` in vitest.config.ts has to reach the git that the server code starts. */
describe('git in the test suite', () => {
  it('refuses a network remote before trying to connect', async () => {
    const { repo } = makeRemoteRepo(tmpDir('sdlc-no-net-'));
    // a closed loopback port: without the guard this still stays on the machine, and fails with another message
    await expect(git(repo, ['ls-remote', 'https://127.0.0.1:1/x.git'])).rejects.toThrow("transport 'https' not allowed");
  });

  it('still talks to a local bare remote', async () => {
    const { repo } = makeRemoteRepo(tmpDir('sdlc-no-net-'));
    expect(await git(repo, ['ls-remote', '--heads', 'origin', 'main'])).toContain('refs/heads/main');
  });
});
