import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GhAccount, GhRepo, GitHub, MergeMethod, PrComment, PrInfo, PrListItem, PrReview, RepoAuth, ReviewEventName, ReviewLineComment } from '../../server/src/git/gh.js';
import { reviewBody } from '../../server/src/git/gh.js';

const ENV = { ...process.env, GIT_AUTHOR_NAME: 'gh', GIT_AUTHOR_EMAIL: 'gh@test', GIT_COMMITTER_NAME: 'gh', GIT_COMMITTER_EMAIL: 'gh@test' };
const g = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, env: ENV, stdio: 'pipe' }).toString().trim();

/** GitHub stand-in over a bare repository: PRs live in memory, merges really happen in the bare repo. */
export class FakeGitHub implements GitHub {
  prs = new Map<number, PrInfo>();
  calls: string[] = [];
  /** Comments a test puts on a PR; `prFeedback` returns them in insertion order. */
  feedback = new Map<number, PrComment[]>();
  /** GitHub's `reviewDecision` per PR; absent = no review happened. */
  reviewDecisions = new Map<number, string>();
  /** Every review posted through `postReview`. */
  reviews: { number: number; event: ReviewEventName; body: string; comments: ReviewLineComment[] }[] = [];
  /** Reviews as `gh pr list` / `gh pr view` report them per PR: everything posted through `postReview`, plus what a test adds with `addReview`. */
  submittedReviews = new Map<number, PrReview[]>();
  private reviewSeq = 0;
  /** Repositories (the `cwd` of the call) whose `prList` fails, as when gh cannot reach GitHub for one of them. */
  failPrList = new Set<string>();
  /** PR numbers whose `prView` fails (GitHub flaking right after the PR was opened). */
  failPrView = new Set<number>();
  /** The `cwd` of every `prList` call. */
  prListCalls: string[] = [];
  /** Per repository (`cwd`): who `prAuthors` and `assignees` return; without an entry, the authors of `prs` and nobody. */
  prAuthorLists = new Map<string, string[]>();
  assigneeLists = new Map<string, string[]>();
  /** Repositories (`cwd`) whose `prAuthors` / `assignees` fails; each source fails on its own. */
  failPrAuthors = new Set<string>();
  failAssignees = new Set<string>();
  /** Every `prAuthors` / `assignees` call, with the account it was made as. */
  peopleCalls: { source: 'prAuthors' | 'assignees'; cwd: string; user: string | null }[] = [];
  private next = 1;
  constructor(public bare: string, private opts: { accounts?: GhAccount[]; pushers?: string[] } = {}) {}

  async accounts() { return this.opts.accounts ?? [{ login: 'tester', active: true }]; }
  async tokenFor(login: string) { return `tok-${login}`; }
  async canPush(_slug: string, token: string | null) { return (this.opts.pushers ?? ['tester']).some((p) => token === `tok-${p}`); }
  async repoInfo() { return { slug: 'test/repo', parent: null }; }
  async listRepos(): Promise<GhRepo[]> { return []; }
  async repoBranches(): Promise<string[]> { return []; }
  async clone(): Promise<void> { throw new Error('clone is not supported by the fake'); }

  private has(branch: string) { try { g(this.bare, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]); return true; } catch { return false; } }
  private pr(n: number) { const p = this.prs.get(n); if (!p) throw new Error(`no PR #${n}`); return p; }
  private headOf(n: number): string | undefined { const p = this.prs.get(n); return p && this.has(p.headRefName) ? g(this.bare, ['rev-parse', `refs/heads/${p.headRefName}`]) : undefined; }

  /** Head commit is read from the bare repository, so a push by a test is what "new commits in the PR" means. */
  async prView(_cwd: string, n: number): Promise<PrInfo> { if (this.failPrView.has(n)) throw new Error(`gh pr view ${n} failed: HTTP 502: Bad Gateway`); const p = this.pr(n); return { ...p, headRefOid: this.headOf(n), reviewDecision: this.reviewDecisions.get(n), reviews: (this.submittedReviews.get(n) ?? []).map((r) => ({ ...r })) }; }
  /** Approve, request changes or drop the review decision of a PR, as a human would on GitHub. */
  setReviewDecision(n: number, decision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null): void { if (decision === null) this.reviewDecisions.delete(n); else this.reviewDecisions.set(n, decision); }
  /** Open a PR for a branch that is already on the remote (someone else's pull request, unless `author` says otherwise). */
  openPr(head: string, base: string, title = head, body = '', author = 'alice', isDraft = false): number { const number = this.next++; this.prs.set(number, { number, url: `https://github.test/test/repo/pull/${number}`, title, body, headRefName: head, baseRefName: base, state: 'OPEN', isDraft, author: { login: author } }); return number; }
  /**
   * A review somebody left on the PR; `PENDING` is one that was started and not submitted. It is stamped like GitHub
   * does: a submission time later than every earlier review's, and the commit the PR head was at (`commit` overrides it).
   */
  addReview(n: number, login: string, state = 'COMMENTED', commit?: string): void {
    const list = this.submittedReviews.get(n) ?? [];
    const oid = commit ?? this.headOf(n);
    list.push({ author: { login }, state, submittedAt: new Date(Date.UTC(2026, 0, 1) + ++this.reviewSeq * 1000).toISOString(), commit: oid ? { oid } : null });
    this.submittedReviews.set(n, list);
  }
  /** Dismiss the account's latest approval or change request, as a maintainer does on GitHub: that review turns `DISMISSED`. */
  dismissReview(n: number, login: string): void {
    const r = (this.submittedReviews.get(n) ?? []).filter((x) => x.author?.login.toLowerCase() === login.toLowerCase() && ['APPROVED', 'CHANGES_REQUESTED'].includes(x.state)).at(-1);
    if (!r) throw new Error(`no review by ${login} to dismiss on PR #${n}`);
    r.state = 'DISMISSED';
  }
  /** Open pull requests, as `gh pr list --state open` answers. */
  async prList(cwd: string): Promise<PrListItem[]> {
    this.prListCalls.push(cwd);
    if (this.failPrList.has(cwd)) throw new Error('gh pr list --repo failed: HTTP 502: Bad Gateway');
    return [...this.prs.values()].filter((p) => p.state === 'OPEN').map((p) => ({ number: p.number, url: p.url, title: p.title, author: p.author ?? null, isDraft: p.isDraft, baseRefName: p.baseRefName, headRefName: p.headRefName, reviews: [...(this.submittedReviews.get(p.number) ?? [])] }));
  }
  /** Authors of pull requests in every state, newest first, as `gh pr list --state all` answers. */
  async prAuthors(cwd: string, auth: RepoAuth): Promise<string[]> {
    this.peopleCalls.push({ source: 'prAuthors', cwd, user: auth.user });
    if (this.failPrAuthors.has(cwd)) throw new Error('gh pr list --repo failed: HTTP 502: Bad Gateway');
    return this.prAuthorLists.get(cwd) ?? [...this.prs.values()].reverse().flatMap((p) => (p.author ? [p.author.login] : []));
  }
  async assignees(cwd: string, auth: RepoAuth): Promise<string[]> {
    this.peopleCalls.push({ source: 'assignees', cwd, user: auth.user });
    if (this.failAssignees.has(cwd)) throw new Error('gh api --paginate failed: HTTP 403: Forbidden');
    return this.assigneeLists.get(cwd) ?? [];
  }
  private commentSeq = 0;
  /** Adds a comment (ids stay unique across removals); returns its id. */
  comment(n: number, c: Partial<PrComment> & { body: string }): string {
    const list = this.feedback.get(n) ?? []; const k = ++this.commentSeq;
    const full: PrComment = { id: `comment:${k}`, author: 'alice', association: 'COLLABORATOR', url: `https://github.test/c/${k}`, createdAt: new Date(Date.now() + k).toISOString(), ...c };
    list.push(full); this.feedback.set(n, list); return full.id;
  }
  /** Deletes a comment from a PR, as when its author removes it on GitHub. */
  removeComment(n: number, id: string): void { this.feedback.set(n, (this.feedback.get(n) ?? []).filter((c) => c.id !== id)); }
  async prCreate(o: { head: string; base: string; title: string; body: string; draft: boolean }, auth?: RepoAuth): Promise<{ url: string; number: number }> {
    if (!this.has(o.head)) throw new Error(`head ${o.head} is not on the remote`);
    if (!this.has(o.base)) throw new Error(`base ${o.base} is not on the remote`);
    const number = this.next++; const url = `https://github.test/test/repo/pull/${number}`;
    // GitHub records the token's account as the author, which is what makes this PR sdlc's own
    this.prs.set(number, { number, url, title: o.title, body: o.body, headRefName: o.head, baseRefName: o.base, state: 'OPEN', isDraft: o.draft, author: { login: auth?.user ?? 'tester' } });
    this.calls.push(`create #${number} ${o.head} -> ${o.base}`);
    return { url, number };
  }
  async prMerge(_cwd: string, n: number, method: MergeMethod): Promise<void> {
    const p = this.pr(n);
    if (p.state !== 'OPEN') throw new Error(`PR #${n} is ${p.state}`);
    if (!this.has(p.baseRefName)) throw new Error(`base ${p.baseRefName} of PR #${n} does not exist`);
    this.mergeInRemote(p.headRefName, p.baseRefName, method, `Merge pull request #${n}`);
    p.state = 'MERGED';
    this.calls.push(`merge #${n} ${method}`);
  }
  /** Merge head into base inside the bare repository (what GitHub does on merge). */
  mergeInRemote(head: string, base: string, method: MergeMethod = 'merge', message = 'merge'): void {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fakegh-'));
    try {
      g(tmp, ['clone', '-q', this.bare, '.']);
      g(tmp, ['checkout', '-q', base]);
      if (method === 'squash') { g(tmp, ['merge', '--squash', `origin/${head}`]); g(tmp, ['commit', '-q', '-m', message]); }
      else g(tmp, ['merge', '--no-ff', '-m', message, `origin/${head}`]);
      g(tmp, ['push', '-q', 'origin', base]);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
  async prEditBase(_cwd: string, n: number, base: string): Promise<void> { this.pr(n).baseRefName = base; this.calls.push(`retarget #${n} -> ${base}`); }
  async prClose(_cwd: string, n: number): Promise<void> { this.pr(n).state = 'CLOSED'; this.calls.push(`close #${n}`); }
  async prComment(_cwd: string, n: number): Promise<void> { this.calls.push(`comment #${n}`); }
  async postReview(o: { number: number; event: ReviewEventName; body: string; comments: ReviewLineComment[] }, auth?: RepoAuth): Promise<void> {
    // what GitHub answers when you approve or request changes on a PR you opened yourself
    const own = !!auth?.user && this.pr(o.number).author?.login === auth.user;
    if (own && o.event !== 'COMMENT') throw new Error(`HTTP 422: Can not ${o.event === 'APPROVE' ? 'approve' : 'request changes on'} your own pull request (https://api.github.com/repos/test/repo/pulls/${o.number}/reviews)`);
    // and what it answers when a verdict that needs words carries none, inline comments or not
    const body = reviewBody(o);
    if (!body.trim() && o.event !== 'APPROVE') throw new Error(`HTTP 422: Body is required for a ${o.event} review (https://api.github.com/repos/test/repo/pulls/${o.number}/reviews)`);
    this.reviews.push({ number: o.number, event: o.event, body, comments: o.comments });
    this.addReview(o.number, auth?.user ?? 'tester', { APPROVE: 'APPROVED', COMMENT: 'COMMENTED', REQUEST_CHANGES: 'CHANGES_REQUESTED' }[o.event]);
    this.calls.push(`review #${o.number} ${o.event} ${o.comments.length} inline`);
  }
  async prFeedback(_cwd: string, n: number): Promise<{ state: string; comments: PrComment[] }> { return { state: this.pr(n).state, comments: [...(this.feedback.get(n) ?? [])] }; }
  /** GitHub closes open PRs whose base branch disappears; call after a delete to catch a wrong order. */
  closeOrphans(): void { for (const p of this.prs.values()) if (p.state === 'OPEN' && !this.has(p.baseRefName)) p.state = 'CLOSED'; }
}
