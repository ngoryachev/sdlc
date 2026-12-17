import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { BITBUCKET_CREDENTIALS_MISSING, BitbucketCloud, bitbucketCredentials } from '../../server/src/git/bitbucket.js';
import { tmpDir } from '../helpers.js';

const OTHER = 'other-secret-value-42';

function secretsFile(text: string): string {
  const f = path.join(tmpDir('sdlc-bb-secrets-'), 'secrets.env');
  fs.writeFileSync(f, text);
  return f;
}

describe('bitbucketCredentials', () => {
  it('reads only the two Bitbucket keys from the secrets file: quotes, comments, export, last repeat wins', () => {
    const file = secretsFile([
      '# my secrets',
      '',
      `OTHER_SECRET=${OTHER}`,
      'BITBUCKET_API_TOKEN=first-token',
      'export BITBUCKET_EMAIL="me@example.com"',
      "  BITBUCKET_API_TOKEN='second-token'  ",
      'garbage line without equals',
    ].join('\n'));
    const creds = bitbucketCredentials({ SDLC_SECRETS_FILE: file });
    expect(creds).toEqual({ email: 'me@example.com', token: 'second-token' });
    expect(JSON.stringify(creds)).not.toContain(OTHER);
    expect(process.env.OTHER_SECRET).toBeUndefined();
    expect(process.env.BITBUCKET_API_TOKEN).toBe('');
  });

  it('takes unquoted values, and the environment wins over the file', () => {
    const file = secretsFile('BITBUCKET_EMAIL=file@example.com\nBITBUCKET_API_TOKEN=file-token\n');
    expect(bitbucketCredentials({ SDLC_SECRETS_FILE: file })).toEqual({ email: 'file@example.com', token: 'file-token' });
    expect(bitbucketCredentials({ SDLC_SECRETS_FILE: file, BITBUCKET_EMAIL: 'env@example.com', BITBUCKET_API_TOKEN: 'env-token' })).toEqual({ email: 'env@example.com', token: 'env-token' });
    // one key from env, the other from the file
    expect(bitbucketCredentials({ SDLC_SECRETS_FILE: file, BITBUCKET_API_TOKEN: 'env-token' })).toEqual({ email: 'file@example.com', token: 'env-token' });
  });

  it('re-reads the file on every call: a rotated token is picked up', () => {
    const file = secretsFile('BITBUCKET_EMAIL=me@example.com\nBITBUCKET_API_TOKEN=old\n');
    expect(bitbucketCredentials({ SDLC_SECRETS_FILE: file })?.token).toBe('old');
    fs.writeFileSync(file, 'BITBUCKET_EMAIL=me@example.com\nBITBUCKET_API_TOKEN=new\n');
    expect(bitbucketCredentials({ SDLC_SECRETS_FILE: file })?.token).toBe('new');
  });

  it('a missing file, a file without the keys, or no file at all: null, and the client refuses with the shared message', async () => {
    const without = secretsFile(`OTHER_SECRET=${OTHER}\nBITBUCKET_EMAIL=me@example.com\n`);
    const missing = path.join(tmpDir('sdlc-bb-secrets-'), 'nope.env');
    expect(bitbucketCredentials({ SDLC_SECRETS_FILE: missing })).toBeNull();
    expect(bitbucketCredentials({ SDLC_SECRETS_FILE: without })).toBeNull();
    expect(bitbucketCredentials({})).toBeNull();
    expect(bitbucketCredentials({ BITBUCKET_EMAIL: 'me@example.com', BITBUCKET_API_TOKEN: '' })).toBeNull();

    const repo = tmpDir('sdlc-bb-repo-');
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['remote', 'add', 'origin', 'https://bitbucket.org/ws/repo.git'], { cwd: repo });
    const bb = new BitbucketCloud({ env: () => ({ SDLC_SECRETS_FILE: without }), fetch: async () => { throw new Error('no request expected'); } });
    const err = await bb.prView(repo, 1, { user: null, token: null }).catch((e: Error) => e);
    expect((err as Error).message).toBe(BITBUCKET_CREDENTIALS_MISSING);
    expect(BITBUCKET_CREDENTIALS_MISSING).toContain('SDLC_SECRETS_FILE');
    expect((err as Error).message).not.toContain(OTHER);
    expect((err as Error).message).not.toContain('me@example.com');
  });
});
