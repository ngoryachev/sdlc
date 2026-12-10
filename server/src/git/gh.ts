import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { OwnReview } from '@sdlc/shared';
import { git, netEnv } from './git.js';

const execFileP = promisify(execFile);

/** The GitHub account a repository is worked on with; token null = whatever account is active in gh. */
export interface RepoAuth { user: string | null; token: string | null }
export interface GhAccount { login: string; active: boolean }
export interface GhRepo { slug: string; description: string; isFork: boolean; isPrivate: boolean; pushedAt: string | null; defaultBranch: string; canPush: boolean }
/** `reviewDecision` is GitHub's verdict over the whole PR: `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED`, or empty when no review happened. */
/** `author`: the GitHub account that opened the PR; GitHub refuses an approval from that same account (422). */
/** `reviews`: every review on the PR, including the viewer's own `PENDING` one; absent when the source did not ask for them. */
export interface PrInfo { number: number; url: string; title: string; body: string; headRefName: string; baseRefName: string; state: string; isDraft: boolean; headRefOid?: string; reviewDecision?: string; author?: { login: string }; reviews?: PrReview[] }
/** One review as `gh pr view --json reviews` reports it. `commit` is the PR head the review was submitted on (null once that commit is gone). */
export interface PrReview { author: { login: string } | null; state: string; submittedAt?: string | null; commit?: { oid: string } | null }
/** What one account's reviews add up to: the verdict to show, the commit it was given on, and why there is none (`dropped`). */
export interface OwnReviewVerdict { state: OwnReview | null; sha: string | null; dropped: 'stale' | 'dismissed' | 'none' | null }
/** One open pull request as `gh pr list` reports it; `reviews` are the submitted (and the viewer's pending) reviews. */
export interface PrListItem { number: number; url: string; title: string; author: { login: string } | null; isDraft: boolean; baseRefName: string; headRefName: string; reviews: { author: { login: string } | null; state: string }[] }
export interface PrComment { id: string; author: string; body: string; path?: string; line?: number; url: string; reviewState?: string; createdAt: string; association?: string }
export type MergeMethod = 'merge' | 'squash' | 'rebase';
export type ReviewEventName = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';
export interface ReviewLineComment { path: string; line: number; body: string }
export const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/** Everything sdlc asks of GitHub. The default implementation shells out to `gh`; tests use a fake. */
export interface GitHub {
  accounts(): Promise<GhAccount[]>;
  tokenFor(login: string): Promise<string | null>;
  canPush(slug: string, token: string | null): Promise<boolean>;
  repoInfo(cwd: string, auth: RepoAuth): Promise<{ slug: string; parent: string | null } | null>;
  /** `fresh` bypasses the 5-minute cache (the picker asks for it on open so a repository created a moment ago shows up). */
  listRepos(auth: RepoAuth, o?: { fresh?: boolean }): Promise<GhRepo[]>;
  repoBranches(slug: string, auth: RepoAuth): Promise<string[]>;
  clone(slug: string, dest: string, auth: RepoAuth): Promise<void>;
  prView(cwd: string, number: number, auth: RepoAuth): Promise<PrInfo>;
  /** Open pull requests of the repository (the newest 200). */
  prList(cwd: string, auth: RepoAuth): Promise<PrListItem[]>;
  /** Logins that opened the newest 200 pull requests of any state, newest first, spelled the way `prList` spells them (a bot is `app/<name>`). */
  prAuthors(cwd: string, auth: RepoAuth): Promise<string[]>;
  /** People who can be assigned in the repository (those with access to it). Bots are left out: REST spells them `<name>[bot]`, which `prList` never does. */
  assignees(cwd: string, auth: RepoAuth): Promise<string[]>;
  prCreate(o: { cwd: string; head: string; base: string; title: string; body: string; draft: boolean }, auth: RepoAuth): Promise<{ url: string; number: number }>;
  prMerge(cwd: string, number: number, method: MergeMethod, auth: RepoAuth): Promise<void>;
  prEditBase(cwd: string, number: number, base: string, auth: RepoAuth): Promise<void>;
  prClose(cwd: string, number: number, auth: RepoAuth): Promise<void>;
  prComment(cwd: string, number: number, body: string, auth: RepoAuth): Promise<void>;
  /** Line comments must point at lines of the PR diff (the caller checks); if GitHub rejects them anyway, their text is kept in the review body. */
  postReview(o: { cwd: string; number: number; event: ReviewEventName; body: string; comments: ReviewLineComment[] }, auth: RepoAuth): Promise<void>;
  prFeedback(cwd: string, number: number, auth: RepoAuth): Promise<{ state: string; comments: PrComment[] }>;
}

/**
 * GitHub rejects a `COMMENT` or `REQUEST_CHANGES` review with an empty body (422), even when it carries inline
 * comments, so those events get a default text. `APPROVE` is the only verdict that may be submitted with nothing said.
 */
export function reviewBody(o: { event: ReviewEventName; body: string; comments: unknown[] }): string {
  if (o.body.trim()) return o.body;
  if (o.event === 'REQUEST_CHANGES') return 'Changes requested, see the comments.';
  if (o.event === 'COMMENT' && o.comments.length) return 'See the comments.';
  return o.body;
}

/** Union of login lists without duplicates; logins are compared ignoring case and the first spelling wins. */
export function mergeLogins(...lists: string[][]): string[] {
  const seen = new Map<string, string>();
  for (const login of lists.flat()) if (login && !seen.has(login.toLowerCase())) seen.set(login.toLowerCase(), login);
  return [...seen.values()];
}

/**
 * The verdict of one account on a pull request, the way GitHub itself counts it: the account's latest `APPROVED`,
 * `CHANGES_REQUESTED` or `DISMISSED` review decides, and a `COMMENTED` one (a plain comment review, a reply in a
 * review thread) counts only when the account has none of those. `PENDING` reviews were never submitted and are ignored.
 * An approval is valid for the commit it was given on: on any other head it is `stale` and not shown.
 * Returns null when it cannot tell: the deciding review is an approval and the PR head is unknown.
 */
export function ownReviewOf(reviews: PrReview[], login: string, headOid: string | undefined): OwnReviewVerdict | null {
  const me = login.toLowerCase();
  const at = (r: PrReview) => Date.parse(r.submittedAt ?? '') || 0;
  // a stable sort: reviews with the same (or no) time keep the order GitHub listed them in, which is chronological
  const mine = reviews.filter((r) => r.author?.login?.toLowerCase() === me && r.state !== 'PENDING').sort((a, b) => at(a) - at(b));
  const last = (states: string[]) => mine.filter((r) => states.includes(r.state)).at(-1);
  const r = last(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']) ?? last(['COMMENTED']);
  if (!r) return { state: null, sha: null, dropped: 'none' };
  if (r.state === 'DISMISSED') return { state: null, sha: null, dropped: 'dismissed' };
  const sha = r.commit?.oid ?? null;
  if (r.state !== 'APPROVED') return { state: r.state as OwnReview, sha, dropped: null };
  if (!headOid) return null;
  return sha === headOid ? { state: 'APPROVED', sha, dropped: null } : { state: null, sha: null, dropped: 'stale' };
}

function ghEnv(token: string | null | undefined, clearTokens = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GIT_TERMINAL_PROMPT: '0' };
  if (token) { env.GH_TOKEN = token; delete env.GITHUB_TOKEN; }
  else if (clearTokens) { delete env.GH_TOKEN; delete env.GITHUB_TOKEN; }
  return env;
}

export async function gh(args: string[], o: { cwd?: string; token?: string | null; clearTokens?: boolean } = {}): Promise<string> {
  try {
    const { stdout } = await execFileP('gh', args, { cwd: o.cwd, env: ghEnv(o.token, o.clearTokens), maxBuffer: 64 * 1024 * 1024 });
    return stdout.trimEnd();
  } catch (e) {
    const err = e as { stderr?: string; message: string; code?: string };
    if (err.code === 'ENOENT') throw new Error('gh CLI is not installed');
    throw new Error(`gh ${args.slice(0, 3).join(' ')} failed: ${err.stderr?.trim() || err.message}`);
  }
}

export async function ghAvailable(): Promise<boolean> { try { await gh(['--version']); return true; } catch { return false; } }

/**
 * Remembers what `gh` answered. A failure (null, or an empty list) is never remembered: right after boot the keyring is
 * still locked and `gh` has no tokens, and a cached "nothing" would keep every GitHub call failing for the whole TTL.
 */
export class TtlCache<V> {
  private m = new Map<string, { at: number; v: V }>();
  constructor(private ttlMs: number) {}
  async get(key: string, load: () => Promise<V>): Promise<V> {
    const hit = this.m.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.v;
    const v = await load();
    if (v === null || v === undefined || (Array.isArray(v) && v.length === 0)) this.m.delete(key);
    else this.m.set(key, { at: Date.now(), v });
    return v;
  }
  drop(key?: string) { if (key === undefined) this.m.clear(); else this.m.delete(key); }
}

/**
 * Where a PR from `branch` is opened: `repo` is the parent for a fork (null when the repository is unknown), `head` is
 * `owner:branch` for a fork, and `owner` is the owner of the repository the branch lives in.
 */
function prTarget(info: { slug: string; parent: string | null } | null, branch: string): { repo: string | null; head: string; owner: string | null } {
  const owner = info?.slug.split('/')[0] ?? null;
  return { repo: info ? info.parent ?? info.slug : null, head: info?.parent ? `${owner}:${branch}` : branch, owner };
}

function prNumber(url: string): number {
  const m = /\/pull\/(\d+)/.exec(url);
  return m ? Number(m[1]) : 0;
}

/** `gh`-backed GitHub. Every call runs with the token of the account chosen for the repository. */
export class GhCli implements GitHub {
  private tokens = new TtlCache<string | null>(10 * 60_000);
  private accountsCache = new TtlCache<GhAccount[]>(60_000);
  private repos = new TtlCache<GhRepo[]>(5 * 60_000);
  private infos = new TtlCache<{ slug: string; parent: string | null } | null>(10 * 60_000);
  // one cache per source, never one for their union: when a source fails, what the other returned must not pass for the full list
  private prAuthorLists = new TtlCache<string[]>(5 * 60_000);
  private assigneeLists = new TtlCache<string[]>(5 * 60_000);

  async accounts(): Promise<GhAccount[]> {
    return this.accountsCache.get('all', async () => {
      let out = '';
      // exits non-zero when some account has a problem; the JSON on stdout is still complete
      try { ({ stdout: out } = await execFileP('gh', ['auth', 'status', '--json', 'hosts'], { env: ghEnv(null, true) })); }
      catch (e) { out = (e as { stdout?: string }).stdout ?? ''; }
      if (!out.trim()) return [];
      const j = JSON.parse(out) as { hosts?: Record<string, { login: string; active: boolean; state: string }[]> };
      return (j.hosts?.['github.com'] ?? []).filter((a) => a.state === 'success').map((a) => ({ login: a.login, active: a.active }));
    });
  }

  tokenFor(login: string): Promise<string | null> {
    return this.tokens.get(login, async () => { try { return (await gh(['auth', 'token', '--user', login], { clearTokens: true })).trim() || null; } catch { return null; } });
  }

  async canPush(slug: string, token: string | null): Promise<boolean> {
    try { return (await gh(['api', `repos/${slug}`, '-q', '.permissions.push'], { token })).trim() === 'true'; } catch { return false; }
  }

  repoInfo(cwd: string, auth: RepoAuth): Promise<{ slug: string; parent: string | null } | null> {
    return this.infos.get(`${cwd}|${auth.user ?? ''}`, async () => {
      try {
        const j = JSON.parse(await gh(['repo', 'view', '--json', 'nameWithOwner,parent'], { cwd, token: auth.token })) as { nameWithOwner: string; parent?: { owner: { login: string }; name: string } | null };
        return { slug: j.nameWithOwner, parent: j.parent ? `${j.parent.owner.login}/${j.parent.name}` : null };
      } catch { return null; }
    });
  }

  /** Repository PRs live in: the parent for forks. */
  private async prRepo(cwd: string, auth: RepoAuth): Promise<string> {
    const info = await this.repoInfo(cwd, auth);
    if (!info) throw new Error(`cannot determine the GitHub repository of ${cwd} (gh repo view failed${auth.user ? ` as ${auth.user}` : ''})`);
    return info.parent ?? info.slug;
  }

  listRepos(auth: RepoAuth, o: { fresh?: boolean } = {}): Promise<GhRepo[]> {
    const key = auth.user ?? '(active)';
    if (o.fresh) this.repos.drop(key);
    return this.repos.get(key, async () => {
      const q = '.[] | {slug: .full_name, description: (.description // ""), isFork: .fork, isPrivate: .private, pushedAt: .pushed_at, defaultBranch: .default_branch, canPush: (.permissions.push // false)}';
      const out = await gh(['api', '--paginate', 'user/repos?affiliation=owner,collaborator,organization_member&sort=pushed&per_page=100', '-q', q], { token: auth.token });
      return out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as GhRepo);
    });
  }

  async repoBranches(slug: string, auth: RepoAuth): Promise<string[]> {
    const out = await gh(['api', '--paginate', `repos/${slug}/branches?per_page=100`, '-q', '.[].name'], { token: auth.token });
    return out.split('\n').filter(Boolean);
  }

  async clone(slug: string, dest: string, auth: RepoAuth): Promise<void> {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    await gh(['repo', 'clone', slug, dest], { token: auth.token });
    const info = await this.repoInfo(dest, auth);
    if (info?.parent) await git(dest, ['remote', 'add', 'upstream', `https://github.com/${info.parent}.git`], { allowFail: true });
    this.repos.drop();
  }

  async prView(cwd: string, number: number, auth: RepoAuth): Promise<PrInfo> {
    const repo = await this.prRepo(cwd, auth);
    return JSON.parse(await gh(['pr', 'view', String(number), '--repo', repo, '--json', 'number,url,title,body,headRefName,baseRefName,state,isDraft,headRefOid,reviewDecision,author,reviews'], { token: auth.token })) as PrInfo;
  }

  async prList(cwd: string, auth: RepoAuth): Promise<PrListItem[]> {
    const repo = await this.prRepo(cwd, auth);
    return JSON.parse(await gh(['pr', 'list', '--repo', repo, '--state', 'open', '--limit', '200', '--json', 'number,url,title,author,isDraft,baseRefName,headRefName,reviews'], { token: auth.token })) as PrListItem[];
  }

  prAuthors(cwd: string, auth: RepoAuth): Promise<string[]> {
    return this.prAuthorLists.get(`${cwd}|${auth.user ?? ''}`, async () => {
      const repo = await this.prRepo(cwd, auth);
      const prs = JSON.parse(await gh(['pr', 'list', '--repo', repo, '--state', 'all', '--limit', '200', '--json', 'author'], { token: auth.token })) as { author: { login: string } | null }[];
      return mergeLogins(prs.map((p) => p.author?.login ?? ''));
    });
  }

  assignees(cwd: string, auth: RepoAuth): Promise<string[]> {
    return this.assigneeLists.get(`${cwd}|${auth.user ?? ''}`, async () => {
      const repo = await this.prRepo(cwd, auth);
      const out = await gh(['api', '--paginate', `repos/${repo}/assignees?per_page=100`, '-q', '.[] | {login, type}'], { token: auth.token });
      const users = out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { login: string; type: string });
      return mergeLogins(users.filter((u) => u.type !== 'Bot' && !u.login.endsWith('[bot]')).map((u) => u.login));
    });
  }

  /**
   * `gh pr create` first. When it fails with a GraphQL error (GitHub's transient "GraphQL: Something went wrong" while
   * the branch, token and REST are fine), the PR is looked up in case it was created anyway, then created over REST.
   * Any other failure, or a GraphQL one with no known repository, is rethrown unchanged.
   */
  async prCreate(o: { cwd: string; head: string; base: string; title: string; body: string; draft: boolean }, auth: RepoAuth): Promise<{ url: string; number: number }> {
    const bodyFile = path.join(os.tmpdir(), `sdlc-pr-${process.pid}-${Date.now()}.md`);
    fs.writeFileSync(bodyFile, o.body);
    try {
      const t = prTarget(await this.repoInfo(o.cwd, auth), o.head);
      const args = ['pr', 'create', '--head', t.head, '--base', o.base, '--title', o.title, '--body-file', bodyFile];
      if (o.draft) args.push('--draft');
      if (t.repo) args.push('--repo', t.repo);
      let out: string;
      try { out = await gh(args, { cwd: o.cwd, token: auth.token }); }
      catch (e) {
        const msg = (e as Error).message;
        if (!t.repo || !t.owner || !/GraphQL/.test(msg)) throw e;
        try { return await this.prCreateViaRest(o, { repo: t.repo, head: t.head, owner: t.owner }, auth); }
        catch (r) {
          // the REST reason first: the HIL summary keeps only the first 160 characters
          throw new Error(`REST fallback failed: ${(r as Error).message} (after gh pr create failed: ${msg})`);
        }
      }
      const url = out.split('\n').find((l) => l.startsWith('http')) ?? '';
      return { url, number: prNumber(url) };
    } finally { fs.rmSync(bodyFile, { force: true }); }
  }

  /** The REST half of `prCreate`: return the open PR from this branch if the failed `gh pr create` made it after all, otherwise POST one. */
  private async prCreateViaRest(o: { head: string; base: string; title: string; body: string; draft: boolean }, t: { repo: string; head: string; owner: string }, auth: RepoAuth): Promise<{ url: string; number: number }> {
    // `--head` takes a bare branch name, so a PR from another fork with the same branch is filtered out by its owner
    const listed = JSON.parse(await gh(['pr', 'list', '--repo', t.repo, '--head', o.head, '--base', o.base, '--state', 'open', '--json', 'url,number,headRepositoryOwner'], { token: auth.token })) as { url: string; number: number; headRepositoryOwner?: { login?: string } | null }[];
    const mine = listed.find((p) => p.headRepositoryOwner?.login?.toLowerCase() === t.owner.toLowerCase());
    if (mine) return { url: mine.url, number: mine.number };
    const input = path.join(os.tmpdir(), `sdlc-pr-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(input, JSON.stringify({ title: o.title, head: t.head, base: o.base, body: o.body, draft: o.draft }));
    try {
      const pr = JSON.parse(await gh(['api', `repos/${t.repo}/pulls`, '--method', 'POST', '--input', input], { token: auth.token })) as { html_url?: string; number?: number };
      if (!pr.html_url || !pr.number) throw new Error(`unexpected response from POST repos/${t.repo}/pulls`);
      return { url: pr.html_url, number: pr.number };
    } finally { fs.rmSync(input, { force: true }); }
  }

  /** Merge on GitHub. Branches are not deleted here: the engine retargets stacked PRs first, then deletes. */
  async prMerge(cwd: string, number: number, method: MergeMethod, auth: RepoAuth): Promise<void> {
    const repo = await this.prRepo(cwd, auth);
    await gh(['pr', 'ready', String(number), '--repo', repo], { token: auth.token }).catch(() => {});
    await gh(['pr', 'merge', String(number), '--repo', repo, `--${method}`], { token: auth.token });
  }

  async prEditBase(cwd: string, number: number, base: string, auth: RepoAuth): Promise<void> {
    const repo = await this.prRepo(cwd, auth);
    await gh(['pr', 'edit', String(number), '--repo', repo, '--base', base], { token: auth.token });
  }

  async prClose(cwd: string, number: number, auth: RepoAuth): Promise<void> {
    const repo = await this.prRepo(cwd, auth);
    await gh(['pr', 'close', String(number), '--repo', repo], { token: auth.token });
  }

  async prComment(cwd: string, number: number, body: string, auth: RepoAuth): Promise<void> {
    const repo = await this.prRepo(cwd, auth);
    await gh(['pr', 'comment', String(number), '--repo', repo, '--body', body], { token: auth.token });
  }

  async postReview(o: { cwd: string; number: number; event: ReviewEventName; body: string; comments: ReviewLineComment[] }, auth: RepoAuth): Promise<void> {
    const repo = await this.prRepo(o.cwd, auth);
    const send = async (payload: unknown) => {
      const tmp = path.join(os.tmpdir(), `sdlc-review-${process.pid}-${Date.now()}.json`);
      fs.writeFileSync(tmp, JSON.stringify(payload));
      try { await gh(['api', `repos/${repo}/pulls/${o.number}/reviews`, '--method', 'POST', '--input', tmp], { token: auth.token }); }
      finally { fs.rmSync(tmp, { force: true }); }
    };
    const body = reviewBody(o);
    try { await send({ body, event: o.event, comments: o.comments.map((c) => ({ ...c, side: 'RIGHT' })) }); }
    catch (e) {
      // one comment outside the diff makes GitHub reject the whole review (422): keep every text, drop the anchors
      if (!o.comments.length || !/422|unprocessable|must be part of the diff|review_thread|could not be resolved/i.test(e instanceof Error ? e.message : String(e))) throw e;
      await send({ body: [body, ...o.comments.map((c) => `\`${c.path}:${c.line}\`\n\n${c.body}`)].filter(Boolean).join('\n\n---\n\n'), event: o.event, comments: [] });
    }
  }

  async prFeedback(cwd: string, number: number, auth: RepoAuth): Promise<{ state: string; comments: PrComment[] }> {
    const repo = await this.prRepo(cwd, auth);
    const view = JSON.parse(await gh(['pr', 'view', String(number), '--repo', repo, '--json', 'state,reviews,comments,url'], { token: auth.token })) as {
      state: string; url: string;
      reviews: { id: string; author: { login: string }; authorAssociation?: string; body: string; state: string; submittedAt: string }[];
      comments: { id: string; author: { login: string }; authorAssociation?: string; body: string; createdAt: string; url: string }[];
    };
    const inline = (await gh(['api', '--paginate', `repos/${repo}/pulls/${number}/comments?per_page=100`, '-q', '.[] | {id, user: {login: .user.login}, author_association, body, path, line, original_line, html_url, created_at}'], { token: auth.token }))
      .split('\n').filter(Boolean).map((l) => JSON.parse(l) as { id: number; user: { login: string }; author_association?: string; body: string; path: string; line: number | null; original_line: number | null; html_url: string; created_at: string });
    const comments: PrComment[] = [
      ...view.reviews.filter((r) => r.body || r.state === 'CHANGES_REQUESTED').map((r) => ({ id: `review:${r.id}`, author: r.author.login, association: r.authorAssociation, body: r.body, url: view.url, reviewState: r.state, createdAt: r.submittedAt })),
      ...view.comments.map((c) => ({ id: `comment:${c.id}`, author: c.author.login, association: c.authorAssociation, body: c.body, url: c.url, createdAt: c.createdAt })),
      ...inline.map((c) => ({ id: `inline:${c.id}`, author: c.user.login, association: c.author_association, body: c.body, path: c.path, line: c.line ?? c.original_line ?? undefined, url: c.html_url, createdAt: c.created_at })),
    ].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return { state: view.state, comments };
  }
}

/** Env for a git network command run with this repo's account (re-exported for callers that only have RepoAuth). */
export const gitEnvFor = (auth: RepoAuth) => netEnv({ token: auth.token });
