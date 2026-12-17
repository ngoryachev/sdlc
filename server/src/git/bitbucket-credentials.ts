import fs from 'node:fs';

/** Credentials for the Bitbucket Cloud API and for git over HTTPS to bitbucket.org. */
export interface BitbucketCredentials { email: string; token: string }

const KEYS = ['BITBUCKET_EMAIL', 'BITBUCKET_API_TOKEN'] as const;
type Key = (typeof KEYS)[number];

/** The one message every Bitbucket call fails with when no credentials are found. It never carries values or file text. */
export const BITBUCKET_CREDENTIALS_MISSING = 'Bitbucket repository: set BITBUCKET_EMAIL and BITBUCKET_API_TOKEN in the sdlc environment or in the file named by SDLC_SECRETS_FILE';

/**
 * `BITBUCKET_EMAIL` / `BITBUCKET_API_TOKEN` out of a `KEY=value` secrets file. Only those two keys are kept: the value
 * of any other line is never stored. Comments, blank lines and an `export ` prefix are allowed, one pair of matching
 * quotes is stripped, and a repeated key takes its last value.
 */
export function parseBitbucketSecrets(text: string): Partial<Record<Key, string>> {
  const out: Partial<Record<Key, string>> = {};
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice('export '.length).trimStart();
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    if (!(KEYS as readonly string[]).includes(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) value = value.slice(1, -1);
    out[key as Key] = value;
  }
  return out;
}

function readSecretsFile(file: string | undefined): Partial<Record<Key, string>> {
  if (!file) return {};
  try { return parseBitbucketSecrets(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

/**
 * Bitbucket credentials: each key from the environment when it is set there, otherwise from the file named by
 * `SDLC_SECRETS_FILE`, which is read on every call (a rotated token is picked up without a restart). Null unless both
 * are non-empty. Never writes `process.env` and never logs.
 */
export function bitbucketCredentials(env: NodeJS.ProcessEnv = process.env): BitbucketCredentials | null {
  const fromEnv = (k: Key) => env[k] || '';
  let email = fromEnv('BITBUCKET_EMAIL');
  let token = fromEnv('BITBUCKET_API_TOKEN');
  if (!email || !token) {
    const file = readSecretsFile(env.SDLC_SECRETS_FILE);
    email ||= file.BITBUCKET_EMAIL ?? '';
    token ||= file.BITBUCKET_API_TOKEN ?? '';
  }
  return email && token ? { email, token } : null;
}
