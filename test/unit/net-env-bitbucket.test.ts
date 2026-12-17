import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { BITBUCKET_CREDENTIAL_HELPER, netEnv } from '../../server/src/git/git.js';
import { tmpDir } from '../helpers.js';

const TOKEN = 'ATATT-file-token-9f8e7d';
const OTHER = 'other-secret-value-77';

function secrets(): string {
  const f = path.join(tmpDir('sdlc-netenv-'), 'secrets.env');
  fs.writeFileSync(f, `BITBUCKET_EMAIL=me@example.com\nBITBUCKET_API_TOKEN="${TOKEN}"\nOTHER_SECRET=${OTHER}\n`);
  return f;
}

describe('netEnv with Bitbucket credentials', () => {
  it('token from the secrets file: passed as SDLC_BITBUCKET_TOKEN, helper entries reference it, never its value', () => {
    const out = netEnv({ token: null }, { SDLC_SECRETS_FILE: secrets() });
    expect(out).toEqual({
      GIT_TERMINAL_PROMPT: '0',
      SDLC_BITBUCKET_TOKEN: TOKEN,
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'credential.https://bitbucket.org.helper', GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'credential.https://bitbucket.org.helper', GIT_CONFIG_VALUE_1: BITBUCKET_CREDENTIAL_HELPER,
    });
    expect(BITBUCKET_CREDENTIAL_HELPER).toContain('$SDLC_BITBUCKET_TOKEN');
    for (const [k, v] of Object.entries(out)) if (k !== 'SDLC_BITBUCKET_TOKEN') expect(`${k}=${v}`).not.toContain(TOKEN);
    expect(JSON.stringify(out)).not.toContain(OTHER);
    expect(JSON.stringify(out)).not.toContain('me@example.com');
    expect(process.env.OTHER_SECRET).toBeUndefined();
    expect(process.env.SDLC_BITBUCKET_TOKEN).toBeUndefined();
  });

  it('GitHub and Bitbucket together: GitHub entries first and unchanged, then Bitbucket, four in all', () => {
    const out = netEnv({ token: 'gh-tok' }, { BITBUCKET_EMAIL: 'me@example.com', BITBUCKET_API_TOKEN: TOKEN });
    expect(out).toEqual({
      GIT_TERMINAL_PROMPT: '0', GH_TOKEN: 'gh-tok', SDLC_BITBUCKET_TOKEN: TOKEN,
      GIT_CONFIG_COUNT: '4',
      GIT_CONFIG_KEY_0: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_1: '!gh auth git-credential',
      GIT_CONFIG_KEY_2: 'credential.https://bitbucket.org.helper', GIT_CONFIG_VALUE_2: '',
      GIT_CONFIG_KEY_3: 'credential.https://bitbucket.org.helper', GIT_CONFIG_VALUE_3: BITBUCKET_CREDENTIAL_HELPER,
    });
  });

  it('no credentials anywhere: exactly what it returned before', () => {
    const empty = path.join(tmpDir('sdlc-netenv-'), 'empty.env');
    fs.writeFileSync(empty, `OTHER_SECRET=${OTHER}\n`);
    for (const env of [{}, { SDLC_SECRETS_FILE: empty }, { SDLC_SECRETS_FILE: path.join(path.dirname(empty), 'missing') }]) {
      expect(netEnv({ token: 'x' }, env)).toEqual({ GH_TOKEN: 'x', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_0: '', GIT_CONFIG_KEY_1: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_1: '!gh auth git-credential' });
      expect(netEnv({ token: null }, env)).toEqual({ GIT_TERMINAL_PROMPT: '0' });
      expect(netEnv(undefined, env)).toEqual({ GIT_TERMINAL_PROMPT: '0' });
    }
    // the default reads the test process environment, which vitest.config.ts keeps free of Bitbucket keys
    expect(netEnv({ token: null })).toEqual({ GIT_TERMINAL_PROMPT: '0' });
  });

  it('git itself gets the token through the helper (git credential fill, no network)', () => {
    const home = tmpDir('sdlc-netenv-home-');
    const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1', ...netEnv({ token: null }, { SDLC_SECRETS_FILE: secrets() }) };
    const out = execFileSync('git', ['credential', 'fill'], { cwd: home, env, input: 'protocol=https\nhost=bitbucket.org\npath=ws/repo.git\n\n' }).toString();
    expect(out).toContain('username=x-bitbucket-api-token-auth');
    expect(out).toContain(`password=${TOKEN}`);
  });
});
