import { fetchBranch, git, remotes } from './git.js';
import { reviewBody, type GhAccount, type GhRepo, type GitHub, type MergeMethod, type PrComment, type PrInfo, type PrListItem, type RepoAuth, type ReviewEventName, type ReviewLineComment } from './gh.js';
import { BITBUCKET_CREDENTIALS_MISSING, bitbucketCredentials } from './bitbucket-credentials.js';

export { BITBUCKET_CREDENTIALS_MISSING, bitbucketCredentials } from './bitbucket-credentials.js';

export interface BitbucketRepo { workspace: string; repo: string }

/**
 * `{workspace, repo}` of a bitbucket.org remote URL: `https://[user@]bitbucket.org/ws/repo(.git)`,
 * `git@bitbucket.org:ws/repo(.git)` and `ssh://git@bitbucket.org[:port]/ws/repo(.git)`. Null for anything else.
 */
export function parseBitbucketRemote(url: string): BitbucketRepo | null {
  const u = url.trim();
  const m = /^(?:https?:\/\/(?:[^@/]+@)?bitbucket\.org(?::\d+)?\/|ssh:\/\/(?:[^@/]+@)?bitbucket\.org(?::\d+)?\/|[^@/:]+@bitbucket\.org:)([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(u);
  return m ? { workspace: m[1]!, repo: m[2]! } : null;
}

const slugCache = new Map<string, string>();

/**
 * `ws/repo` when origin (or the first remote) of `repo` is on bitbucket.org, else null. The raw configured URL is
 * read (`git config`), not the one `url.*.insteadOf` rewrites it to. Hits are remembered per path; misses are not.
 */
export async function bitbucketSlugFromRemote(repo: string): Promise<string | null> {
  const hit = slugCache.get(repo);
  if (hit) return hit;
  const rs = await remotes(repo).catch(() => [] as string[]);
  const r = rs.includes('origin') ? 'origin' : rs[0];
  if (!r) return null;
  const url = await git(repo, ['config', '--get', `remote.${r}.url`], { allowFail: true });
  const p = parseBitbucketRemote(url);
  if (!p) return null;
  const slug = `${p.workspace}/${p.repo}`;
  slugCache.set(repo, slug);
  return slug;
}

/**
 * Bitbucket reports a pull request's source commit abbreviated (12 hex characters), while the engine compares heads
 * with the full shas git gives it: a short hash would look like a moved head on every sync. It is expanded in the
 * local repository, after fetching the source branch once when the commit is not there yet (new commits on the PR).
 * A hash that still cannot be found is returned as it came: the head did move, and the caller that needs the commit
 * fails on it without changing anything.
 */
async function fullCommitSha(cwd: string, hash: string, branch: string): Promise<string> {
  if (/^[0-9a-f]{40}$/i.test(hash) || !/^[0-9a-f]{4,39}$/i.test(hash)) return hash;
  const resolve = () => git(cwd, ['rev-parse', '--verify', '--quiet', `${hash}^{commit}`], { allowFail: true });
  const known = await resolve();
  if (known) return known;
  const rs = await remotes(cwd).catch(() => [] as string[]);
  const remote = rs.includes('origin') ? 'origin' : rs[0];
  if (remote && branch) await fetchBranch(cwd, remote, branch).catch(() => false);
  return (await resolve()) || hash;
}

/** Bitbucket's pull request states in the words the engine compares against (GitHub's). */
export function mapBitbucketState(state: string | undefined): string {
  switch ((state ?? '').toUpperCase()) {
    case 'OPEN': return 'OPEN';
    case 'MERGED': return 'MERGED';
    case 'DECLINED': case 'SUPERSEDED': return 'CLOSED';
    default: return (state ?? '').toUpperCase();
  }
}

interface BbPullRequest {
  id: number; title?: string; description?: string; state?: string; draft?: boolean;
  links?: { html?: { href?: string } };
  source?: { branch?: { name?: string }; commit?: { hash?: string } | null };
  destination?: { branch?: { name?: string } };
  author?: { nickname?: string; display_name?: string } | null;
}

type Fetch = typeof globalThis.fetch;

/**
 * The `GitHub` interface on top of the Bitbucket Cloud REST API (2.0), for repositories whose origin is on bitbucket.org.
 * Authenticates with `BITBUCKET_EMAIL:BITBUCKET_API_TOKEN` (`bitbucketCredentials`); the `RepoAuth` argument is ignored.
 * Listing PRs, PR authors and assignees return nothing.
 *
 * Land (`prMerge`) merges through the API: `merge` is a merge commit, `squash` a squash; `rebase` is refused (Bitbucket
 * Cloud has none, and `fast_forward` is another strategy, so it is not substituted). A draft PR is undrafted first, best
 * effort like `gh pr ready`. The merge asks Bitbucket to keep the source branch (`close_source_branch: false`): sdlc
 * deletes it itself in its cleanup, after stacked PRs were retargeted off it. When Bitbucket answers 202 (merge queued),
 * its task status is polled every `mergePollMs` up to `mergeTimeoutMs`; a merge still running then is an error, never a
 * success, so land changes nothing and the next sync (PR state MERGED) marks the task merged.
 */
export class BitbucketCloud implements GitHub {
  private baseUrl: string;
  private fetch: Fetch;
  private env: () => NodeJS.ProcessEnv;
  private mergePollMs: number;
  private mergeTimeoutMs: number;
  private sleep: (ms: number) => Promise<void>;

  constructor(o: {
    baseUrl?: string; fetch?: Fetch; env?: () => NodeJS.ProcessEnv;
    /** How often a queued (202) merge is polled, and for how long at most. */
    mergePollMs?: number; mergeTimeoutMs?: number; sleep?: (ms: number) => Promise<void>;
  } = {}) {
    this.baseUrl = (o.baseUrl ?? 'https://api.bitbucket.org/2.0').replace(/\/+$/, '');
    this.fetch = o.fetch ?? ((...a) => globalThis.fetch(...a));
    this.env = o.env ?? (() => process.env);
    this.mergePollMs = o.mergePollMs ?? 3000;
    this.mergeTimeoutMs = o.mergeTimeoutMs ?? 90_000;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Replaces the credentials, in every form they could be echoed back, with `***`. */
  private scrubber(creds: { email: string; token: string }): (s: string) => string {
    const pair = `${creds.email}:${creds.token}`;
    const basic = Buffer.from(pair).toString('base64');
    return (s) => [pair, basic, creds.token, creds.email].reduce((acc, secret) => (secret ? acc.split(secret).join('***') : acc), s);
  }

  /**
   * One authenticated request. `target` is a path under `baseUrl`, or an absolute URL that Bitbucket handed out (a merge
   * task status), accepted only under `baseUrl` so the credentials never go to another host. Errors name the method,
   * the path, the status and Bitbucket's message, with the credentials scrubbed.
   */
  private async send(method: string, target: string, body?: unknown): Promise<{ status: number; json: unknown; location: string | null }> {
    const creds = bitbucketCredentials(this.env());
    if (!creds) throw new Error(BITBUCKET_CREDENTIALS_MISSING);
    const scrub = this.scrubber(creds);
    let path = target;
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
      if (!target.startsWith(`${this.baseUrl}/`)) throw new Error(scrub(`Bitbucket: refusing to send credentials to ${target.split('?')[0]} (not under ${this.baseUrl})`));
      path = target.slice(this.baseUrl.length);
    }
    const basic = Buffer.from(`${creds.email}:${creds.token}`).toString('base64');
    const headers: Record<string, string> = { Authorization: `Basic ${basic}`, Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res: Response;
    try { res = await this.fetch(`${this.baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }); }
    catch (e) { throw new Error(scrub(`Bitbucket ${method} ${path} failed: ${e instanceof Error ? e.message : String(e)}`)); }
    const text = await res.text().catch(() => '');
    let json: unknown = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    if (!res.ok) {
      const why = (json as { error?: { message?: string } } | null)?.error?.message || res.statusText || 'request failed';
      throw new Error(scrub(`Bitbucket ${method} ${path} failed: ${res.status} ${why}`));
    }
    return { status: res.status, json, location: res.headers.get('location') };
  }

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await this.send(method, path, body)).json as T;
  }

  private async repoPath(cwd: string): Promise<string> {
    const slug = await bitbucketSlugFromRemote(cwd);
    if (!slug) throw new Error(`${cwd} is not a Bitbucket repository (its origin is not on bitbucket.org)`);
    const [ws, repo] = slug.split('/');
    return `/repositories/${encodeURIComponent(ws!)}/${encodeURIComponent(repo!)}`;
  }

  private static info(p: BbPullRequest | null): PrInfo {
    if (!p?.id) throw new Error('Bitbucket: unexpected response (no pull request in the answer)');
    const login = p.author?.nickname || p.author?.display_name;
    return {
      number: p.id, url: p.links?.html?.href ?? '', title: p.title ?? '', body: p.description ?? '',
      headRefName: p.source?.branch?.name ?? '', baseRefName: p.destination?.branch?.name ?? '',
      state: mapBitbucketState(p.state), isDraft: !!p.draft,
      ...(p.source?.commit?.hash ? { headRefOid: p.source.commit.hash } : {}),
      ...(login ? { author: { login } } : {}),
    };
  }

  async repoInfo(cwd: string, _auth: RepoAuth): Promise<{ slug: string; parent: string | null } | null> {
    const slug = await bitbucketSlugFromRemote(cwd);
    return slug ? { slug, parent: null } : null;
  }

  async prView(cwd: string, number: number, _auth: RepoAuth): Promise<PrInfo> {
    const info = BitbucketCloud.info(await this.req<BbPullRequest>('GET', `${await this.repoPath(cwd)}/pullrequests/${number}`));
    if (info.headRefOid) info.headRefOid = await fullCommitSha(cwd, info.headRefOid, info.headRefName);
    return info;
  }

  async prList(_cwd: string, _auth: RepoAuth): Promise<PrListItem[]> { return []; }
  async prAuthors(_cwd: string, _auth: RepoAuth): Promise<string[]> { return []; }
  async assignees(_cwd: string, _auth: RepoAuth): Promise<string[]> { return []; }

  /** The open PR from `head` when there is one (a retry after a failure half-way), otherwise a new one. */
  async prCreate(o: { cwd: string; head: string; base: string; title: string; body: string; draft: boolean }, _auth: RepoAuth): Promise<{ url: string; number: number }> {
    const base = `${await this.repoPath(o.cwd)}/pullrequests`;
    const q = encodeURIComponent(`source.branch.name="${o.head.replace(/["\\]/g, '\\$&')}" AND state="OPEN"`);
    const found = await this.req<{ values?: BbPullRequest[] }>('GET', `${base}?q=${q}`);
    const open = found?.values?.find((p) => p.source?.branch?.name === o.head);
    const pr = open ?? await this.req<BbPullRequest>('POST', base, {
      title: o.title, description: o.body, source: { branch: { name: o.head } }, destination: { branch: { name: o.base } }, draft: o.draft,
    });
    if (!pr?.id || !pr.links?.html?.href) throw new Error(`Bitbucket ${open ? 'GET' : 'POST'} ${base}: unexpected response (no pull request id or link)`);
    return { url: pr.links.html.href, number: pr.id };
  }

  /**
   * Undraft (best effort), then merge with `close_source_branch: false` and no message. A 202 is followed through its
   * task status until SUCCESS, a failure, or `mergeTimeoutMs`; see the class comment.
   */
  async prMerge(cwd: string, number: number, method: MergeMethod, _auth: RepoAuth): Promise<void> {
    const strategy = method === 'merge' ? 'merge_commit' : method === 'squash' ? 'squash' : null;
    if (!strategy) throw new Error(`Bitbucket Cloud has no ${method} merge; land PR #${number} with merge or squash`);
    const path = `${await this.repoPath(cwd)}/pullrequests/${number}`;
    // like `gh pr ready`: when this fails, the merge's own error is the one the caller sees
    await (async () => {
      const pr = await this.req<BbPullRequest>('GET', path);
      if (pr?.draft === true) await this.req('PUT', path, { title: pr.title ?? '', draft: false });
    })().catch(() => {});
    const res = await this.send('POST', `${path}/merge`, { merge_strategy: strategy, close_source_branch: false });
    if (res.status !== 202) return;
    const stillRunning = () => new Error(`merge of PR #${number} is still in progress on Bitbucket; the next sync marks the task merged`);
    const href = (res.json as { links?: { self?: { href?: string } } } | null)?.links?.self?.href || res.location;
    if (!href) throw stillRunning();
    const url = new URL(href, `${this.baseUrl}/`).href;
    const polls = Math.max(1, Math.ceil(this.mergeTimeoutMs / Math.max(1, this.mergePollMs)));
    const started = Date.now();
    for (let i = 0; i < polls && (i === 0 || Date.now() - started < this.mergeTimeoutMs); i++) {
      await this.sleep(this.mergePollMs);
      const st = (await this.send('GET', url)).json as { task_status?: string; merge_result?: { error?: { message?: string } }; error?: { message?: string } } | null;
      const status = (st?.task_status ?? '').toUpperCase();
      if (status === 'SUCCESS') return;
      if (status === 'PENDING') continue;
      const why = st?.merge_result?.error?.message || st?.error?.message || status || 'no task status in the answer';
      const creds = bitbucketCredentials(this.env());
      throw new Error((creds ? this.scrubber(creds) : (x: string) => x)(`Bitbucket: merge of PR #${number} failed: ${why}`));
    }
    throw stillRunning();
  }

  /** Bitbucket's PUT needs the title alongside the new destination, so it is read first. */
  async prEditBase(cwd: string, number: number, base: string, _auth: RepoAuth): Promise<void> {
    const path = `${await this.repoPath(cwd)}/pullrequests/${number}`;
    const pr = await this.req<BbPullRequest>('GET', path);
    await this.req('PUT', path, { title: pr?.title ?? '', destination: { branch: { name: base } } });
  }

  async prClose(cwd: string, number: number, _auth: RepoAuth): Promise<void> {
    await this.req('POST', `${await this.repoPath(cwd)}/pullrequests/${number}/decline`);
  }

  async prComment(cwd: string, number: number, body: string, _auth: RepoAuth): Promise<void> {
    await this.req('POST', `${await this.repoPath(cwd)}/pullrequests/${number}/comments`, { content: { raw: body } });
  }

  /** One plain PR comment: the review text, then the inline findings as `path:line` text. The verdict is not sent. */
  async postReview(o: { cwd: string; number: number; event: ReviewEventName; body: string; comments: ReviewLineComment[] }, auth: RepoAuth): Promise<void> {
    const text = [reviewBody(o), ...o.comments.map((c) => `\`${c.path}:${c.line}\`\n\n${c.body}`)].filter((s) => s.trim()).join('\n\n---\n\n');
    if (!text) return;   // an approval with nothing said: Bitbucket has no verdict to carry it
    await this.prComment(o.cwd, o.number, text, auth);
  }

  /** The PR state only: without a known account, sdlc's own comments could not be told apart from a reviewer's. */
  async prFeedback(cwd: string, number: number, auth: RepoAuth): Promise<{ state: string; comments: PrComment[] }> {
    return { state: (await this.prView(cwd, number, auth)).state, comments: [] };
  }

  // never routed here (no repository to tell Bitbucket by): the router sends them to gh
  async accounts(): Promise<GhAccount[]> { throw new Error('accounts: not supported for Bitbucket'); }
  async tokenFor(_login: string): Promise<string | null> { throw new Error('tokenFor: not supported for Bitbucket'); }
  async canPush(_slug: string, _token: string | null): Promise<boolean> { throw new Error('canPush: not supported for Bitbucket'); }
  async listRepos(_auth: RepoAuth): Promise<GhRepo[]> { throw new Error('listRepos: not supported for Bitbucket'); }
  async repoBranches(_slug: string, _auth: RepoAuth): Promise<string[]> { throw new Error('repoBranches: not supported for Bitbucket'); }
  async clone(_slug: string, _dest: string, _auth: RepoAuth): Promise<void> { throw new Error('clone: not supported for Bitbucket'); }
}

/**
 * Sends every call about a repository (`cwd`) whose origin is on bitbucket.org to `bb`, everything else to `gh`.
 * Calls without a repository (accounts, tokens, the repository picker, cloning) always go to `gh`.
 */
export class GitRouter implements GitHub {
  constructor(private gh: GitHub, private bb: GitHub) {}
  // a miss costs two short local git calls (`git remote`, `git config`) per GitHub call; misses are not cached so a
  // repository whose origin is switched to bitbucket.org is routed right without a restart
  private async pick(cwd: string): Promise<GitHub> { return (await bitbucketSlugFromRemote(cwd).catch(() => null)) ? this.bb : this.gh; }

  accounts() { return this.gh.accounts(); }
  tokenFor(login: string) { return this.gh.tokenFor(login); }
  canPush(slug: string, token: string | null) { return this.gh.canPush(slug, token); }
  listRepos(auth: RepoAuth, o?: { fresh?: boolean }) { return this.gh.listRepos(auth, o); }
  repoBranches(slug: string, auth: RepoAuth) { return this.gh.repoBranches(slug, auth); }
  clone(slug: string, dest: string, auth: RepoAuth) { return this.gh.clone(slug, dest, auth); }

  async repoInfo(cwd: string, auth: RepoAuth) { return (await this.pick(cwd)).repoInfo(cwd, auth); }
  async prView(cwd: string, number: number, auth: RepoAuth) { return (await this.pick(cwd)).prView(cwd, number, auth); }
  async prList(cwd: string, auth: RepoAuth) { return (await this.pick(cwd)).prList(cwd, auth); }
  async prAuthors(cwd: string, auth: RepoAuth) { return (await this.pick(cwd)).prAuthors(cwd, auth); }
  async assignees(cwd: string, auth: RepoAuth) { return (await this.pick(cwd)).assignees(cwd, auth); }
  async prCreate(o: { cwd: string; head: string; base: string; title: string; body: string; draft: boolean }, auth: RepoAuth) { return (await this.pick(o.cwd)).prCreate(o, auth); }
  async prMerge(cwd: string, number: number, method: MergeMethod, auth: RepoAuth) { return (await this.pick(cwd)).prMerge(cwd, number, method, auth); }
  async prEditBase(cwd: string, number: number, base: string, auth: RepoAuth) { return (await this.pick(cwd)).prEditBase(cwd, number, base, auth); }
  async prClose(cwd: string, number: number, auth: RepoAuth) { return (await this.pick(cwd)).prClose(cwd, number, auth); }
  async prComment(cwd: string, number: number, body: string, auth: RepoAuth) { return (await this.pick(cwd)).prComment(cwd, number, body, auth); }
  async postReview(o: { cwd: string; number: number; event: ReviewEventName; body: string; comments: ReviewLineComment[] }, auth: RepoAuth) { return (await this.pick(o.cwd)).postReview(o, auth); }
  async prFeedback(cwd: string, number: number, auth: RepoAuth) { return (await this.pick(cwd)).prFeedback(cwd, number, auth); }
}
