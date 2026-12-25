import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import type { Task, TaskSummary } from '@sdlc/shared';
import { statusView } from '../../ui/src/pages/Dashboard.js';
import { tasksRoutes } from '../../server/src/http/routes/tasks.js';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { commitOnRemote, makeRemoteRepo, sh, testApp, tmpDir } from '../helpers.js';

const CLEAN = { verdict: 'approve', summary: 'looks good', findings: [] };
const FINDING = { verdict: 'request_changes', summary: 'one thing', findings: [{ severity: 'should_fix', title: 'Wrong first line', description: 'one should be 1', file: 'feature.txt', line: 1 }] };
type Publish = 'approve' | 'comment' | 'request_changes';
type App = ReturnType<typeof testApp>;

/** Somebody's branch on the remote with an open pull request for it. */
function someonesPr(repo: string, gh: FakeGitHub, branch: string, author = 'alice'): number {
  sh(repo, ['checkout', '-q', '-b', branch]);
  fs.writeFileSync(path.join(repo, `${branch}.txt`), 'one\n');
  sh(repo, ['add', '-A']); sh(repo, ['commit', '-q', '-m', `${branch}: work`]); sh(repo, ['push', '-q', 'origin', branch]);
  sh(repo, ['checkout', '-q', 'main']); sh(repo, ['branch', '-q', '-D', branch]);
  return gh.openPr(branch, 'main', `Add ${branch}`, '', author);
}

/** A `review-pr` task on pull request `n`, answered at its checkpoint with `publish` (nothing is posted without it) and brought to `pr_open`. */
async function review(app: App, repo: string, n: number, publish?: Publish): Promise<string> {
  const t = await app.engine.createTask({ repoPath: repo, pipeline: 'review-pr', prNumber: n, approveOnClean: false });
  await app.engine.advance(t.id);
  await answer(app, t.id, publish);
  return t.id;
}
async function answer(app: App, id: string, publish?: Publish): Promise<void> {
  const hil = app.store.openHilForTask(id)[0]!;
  const post = publish === 'comment' || publish === 'request_changes';
  await app.engine.respondHil(hil.id, { decision: 'approve', findings: post ? { 'review:0': 'post' } : {}, reviewEvent: publish ?? 'comment' }, 'web');
  await app.engine.advance(id);
  expect(app.store.getTask(id)!.status).toBe('pr_open');
}

/** One repository registered with the account `tester`, a pull request by `author`, and a reviewer task on it. */
async function reviewer(prefix: string, o: { publish?: Publish; author?: string } = {}) {
  const dir = tmpDir(prefix);
  const { repo, bare } = makeRemoteRepo(dir);
  const gh = new FakeGitHub(bare);
  const n = someonesPr(repo, gh, 'feature', o.author);
  const withFinding = o.publish === 'comment' || o.publish === 'request_changes';
  const app = testApp(dir, new FakeRunner(() => ({ act: () => ({ structured: withFinding ? FINDING : CLEAN }) })), { repos: [{ name: 'r', path: repo, gh_user: 'tester' }] }, gh);
  const id = await review(app, repo, n, o.publish);
  const task = () => app.store.getTask(id)!;
  const sync = async () => (await app.engine.syncTasks()).changes.map((c) => c.change);
  const head = async () => (await gh.prView('', n)).headRefOid!;
  const updates = () => app.events.replay(0, id).filter((e) => e.type === 'task.updated').map((e) => e.payload as { change: string; task: Task });
  return { dir, repo, bare, gh, app, n, id, task, sync, head, updates };
}

describe("a reviewer task's own verdict over HTTP", () => {
  it('the sync route reports the note, and the task list and the task page carry the verdict the chip is drawn from', async () => {
    const { app, id, head } = await reviewer('sdlc-own-http-', { publish: 'request_changes' });
    const hono = new Hono().route('/api', tasksRoutes(app));

    const synced = await (await hono.request('/api/tasks/sync', { method: 'POST' })).json() as { changes: { taskId: string; change: string }[]; errors: string[] };
    expect(synced.errors).toEqual([]);
    expect(synced.changes).toMatchObject([{ taskId: id, change: 'your review: changes requested' }]);

    // list rows are TaskSummary: the verdict is there, the commit it sits on only on the task page
    const list = await (await hono.request('/api/tasks')).json() as { tasks: TaskSummary[] };
    const row = list.tasks.find((t) => t.id === id)!;
    expect(row).toMatchObject({ status: 'pr_open', ownReview: 'CHANGES_REQUESTED', reviewDecision: null });
    expect(row).not.toHaveProperty('ownReviewSha');
    expect(statusView(row)).toMatchObject({ cls: 'reject', label: 'reject' });

    const page = await (await hono.request(`/api/tasks/${id}`)).json() as { task: Task; role: string };
    expect(page.role).toBe('reviewer');
    expect(page.task).toMatchObject({ ownReview: 'CHANGES_REQUESTED', ownReviewSha: await head() });
    expect(statusView(page.task)).toMatchObject({ cls: 'reject', label: 'reject' });
  });
});

describe("a reviewer task's own verdict: who it is taken from", () => {
  it("an approval GitHub refused on the account's own pull request shows as the comment it was posted as", async () => {
    // the PR was opened by the same account sdlc reviews with: APPROVE is a 422 and the review goes out as COMMENT
    const { gh, n, task, sync } = await reviewer('sdlc-own-self-pr-', { publish: 'approve', author: 'tester' });
    expect(gh.reviews.map((r) => r.event)).toEqual(['COMMENT']);
    expect(await sync()).toEqual(['your review: comment']);
    expect(task()).toMatchObject({ ownReview: 'COMMENTED', reviewDecision: null });
    expect(statusView(task())).toMatchObject({ cls: 'comment', label: 'comment' });

    // somebody else approving the PR as a whole does not turn the reviewer's chip into `approved`
    gh.addReview(n, 'bob', 'APPROVED');
    gh.setReviewDecision(n, 'APPROVED');
    expect(await sync()).toEqual([]);
    expect(statusView(task()).label).toBe('comment');
  });

  it('decides by role inside one repository: the author task follows the overall decision, the reviewer task its own review', async () => {
    const dir = tmpDir('sdlc-own-both-roles-');
    const { repo, bare } = makeRemoteRepo(dir);
    const gh = new FakeGitHub(bare);
    const runner = new FakeRunner((spec) => ({
      act: () => {
        if (spec.prompt.includes('Phase: test')) return { structured: { verdict: 'skipped', summary: 'n/a', commands: [], tests_added: [], failures: [], notes: '' } };
        if (spec.prompt.includes('Phase: review')) return { structured: CLEAN };
        if (spec.prompt.includes('Phase: QA')) return { structured: { verdict: 'skipped', summary: 'n/a', checks: [], issues: [] } };
        if (spec.prompt.includes('Phase: self_check') || spec.prompt.includes('Phase: clarify')) return { text: 'ok' };
        fs.writeFileSync(path.join(spec.cwd, `${path.basename(spec.cwd)}.txt`), 'work\n');
        return { text: 'done' };
      },
    }));
    const app = testApp(dir, runner, { repos: [{ name: 'r', path: repo, gh_user: 'tester' }] }, gh);

    const created = await app.engine.createTask({ prompt: 'task a', repoPath: repo, pipeline: 'auto', baseRemote: 'origin', baseBranch: 'main' });
    await app.engine.advance(created.id);
    const author = await app.engine.createPrForTask(created.id);
    expect(author).toMatchObject({ status: 'pr_open' });
    const theirs = someonesPr(repo, gh, 'feature');
    const reviewerId = await review(app, repo, theirs);
    expect(app.engine.roleOfTask(created.id)).toBe('author');
    expect(app.engine.roleOfTask(reviewerId)).toBe('reviewer');
    const sync = async () => (await app.engine.syncTasks()).changes.map((c) => [c.taskId, c.change]);

    // the same facts on both pull requests: the account requested changes, GitHub calls the PR approved
    for (const n of [author.prNumber!, theirs]) { gh.addReview(n, 'tester', 'CHANGES_REQUESTED'); gh.setReviewDecision(n, 'APPROVED'); }
    expect((await sync()).sort()).toEqual([[created.id, 'approved on GitHub'], [reviewerId, 'your review: changes requested']].sort());
    expect(app.store.getTask(created.id)).toMatchObject({ reviewDecision: 'APPROVED', ownReview: null, ownReviewSha: null });
    expect(app.store.getTask(reviewerId)).toMatchObject({ reviewDecision: null, reviewDecisionSha: null, ownReview: 'CHANGES_REQUESTED' });
    expect(statusView(app.store.getTask(created.id)!).label).toBe('approved');
    expect(statusView(app.store.getTask(reviewerId)!).label).toBe('reject');
    expect(await sync()).toEqual([]);
  });

  it('a GitHub failure on one pull request leaves the other reviewer task with its mark, and the failed one catches up later', async () => {
    const dir = tmpDir('sdlc-own-two-prs-');
    const { repo, bare } = makeRemoteRepo(dir);
    const gh = new FakeGitHub(bare);
    const a = someonesPr(repo, gh, 'feature');
    const b = someonesPr(repo, gh, 'feature2');
    const app = testApp(dir, new FakeRunner(() => ({ act: () => ({ structured: CLEAN }) })), { repos: [{ name: 'r', path: repo, gh_user: 'tester' }] }, gh);
    const ta = await review(app, repo, a);
    const tb = await review(app, repo, b);
    gh.addReview(a, 'tester', 'APPROVED');
    gh.addReview(b, 'tester', 'COMMENTED');

    gh.failPrView.add(a);
    const first = await app.engine.syncTasks();
    expect(first.changes.map((c) => [c.taskId, c.change])).toEqual([[tb, 'your review: comment']]);
    expect(first.errors).toHaveLength(1);
    expect(first.errors[0]).toContain(ta);
    expect(app.store.getTask(ta)).toMatchObject({ status: 'pr_open', ownReview: null });

    gh.failPrView.delete(a);
    const second = await app.engine.syncTasks();
    expect(second.errors).toEqual([]);
    expect(second.changes.map((c) => [c.taskId, c.change])).toEqual([[ta, 'you approved on GitHub']]);
  });
});

describe("a reviewer task's own verdict: what a sync may and may not touch", () => {
  it('a quiet sync writes nothing: the task keeps its updatedAt and no event goes out', async () => {
    const { task, sync, updates } = await reviewer('sdlc-own-quiet-', { publish: 'request_changes' });
    expect(await sync()).toEqual(['your review: changes requested']);
    const { updatedAt } = task();
    const events = updates().length;
    await new Promise((r) => setTimeout(r, 5));
    expect(await sync()).toEqual([]);
    expect(await sync()).toEqual([]);
    expect(task().updatedAt).toBe(updatedAt);
    expect(updates().length).toBe(events);
  });

  it('keeps a stored approval while GitHub reports no head for the pull request, instead of flapping', async () => {
    const { bare, task, sync, head, updates } = await reviewer('sdlc-own-headless-', { publish: 'approve' });
    expect(await sync()).toEqual(['you approved on GitHub']);
    const at = await head();
    const events = updates().length;

    // the head branch is gone for a moment (deleted and about to be restored): nothing to compare the approval with
    sh(bare, ['update-ref', '-d', 'refs/heads/feature']);
    expect(await sync()).toEqual([]);
    expect(task()).toMatchObject({ status: 'pr_open', ownReview: 'APPROVED', ownReviewSha: at });
    expect(statusView(task()).label).toBe('approved');

    sh(bare, ['update-ref', 'refs/heads/feature', at]);
    expect(await sync()).toEqual([]);
    expect(task()).toMatchObject({ ownReview: 'APPROVED', ownReviewSha: at });
    expect(updates().length).toBe(events);
  });

  it('a later comment by the account on a newer commit moves the stored commit silently, the chip stays `comment`', async () => {
    const { app, bare, gh, n, id, task, sync, head, updates } = await reviewer('sdlc-own-comment-moves-', { publish: 'comment' });
    expect(await sync()).toEqual(['your review: comment']);
    const first = await head();

    commitOnRemote(bare, 'feature', 'two.txt');
    expect((await sync())[0]).toMatch(/^new commits \([0-9a-f]{7}\) → review$/);
    await app.engine.advance(id);
    await answer(app, id);                                // the re-review posts nothing
    expect(task()).toMatchObject({ ownReview: 'COMMENTED', ownReviewSha: first });

    const events = updates().length;
    gh.addReview(n, 'tester', 'COMMENTED');               // a reply in a review thread, on the new head
    expect(await sync()).toEqual([]);
    expect(task()).toMatchObject({ ownReview: 'COMMENTED', ownReviewSha: await head() });
    expect(await head()).not.toBe(first);
    expect(updates().length).toBe(events);
  });

  it('an overall approval stored by an older build is dropped as stale when the head moved, together with the re-review', async () => {
    const { app, bare, gh, n, task, sync, head } = await reviewer('sdlc-own-legacy-stale-', { publish: 'approve' });
    // what an older build left: the overall decision, anchored to the head the approval was seen at
    const old = await head();
    const t = task();
    t.reviewDecision = 'APPROVED'; t.reviewDecisionSha = old; app.store.updateTask(t);
    gh.setReviewDecision(n, 'APPROVED');
    expect(statusView(task()).label).toBe('approved');

    commitOnRemote(bare, 'feature', 'two.txt');
    const notes = await sync();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^approval dropped \(new commits\); new commits \([0-9a-f]{7}\) → review$/);
    expect(task()).toMatchObject({ ownReview: null, ownReviewSha: null, reviewDecision: null, reviewDecisionSha: null });
  });
});

describe("a reviewer task's own verdict: the chip outside pr_open", () => {
  it('aborting the re-review at its checkpoint leaves the task `aborted`, whatever verdict is stored', async () => {
    const { app, bare, id, task, sync } = await reviewer('sdlc-own-abort-', { publish: 'request_changes' });
    expect(await sync()).toEqual(['your review: changes requested']);
    expect(statusView(task()).label).toBe('reject');

    commitOnRemote(bare, 'feature', 'two.txt');
    await sync();
    expect(statusView(task())).toEqual({ cls: task().status, label: task().status });   // running: the plain status
    await app.engine.advance(id);
    expect(statusView(task())).toEqual({ cls: 'waiting_hil', label: 'waiting_hil' });

    await app.engine.respondHil(app.store.openHilForTask(id)[0]!.id, { decision: 'abort' }, 'web');
    await app.engine.advance(id);
    expect(task()).toMatchObject({ status: 'aborted', ownReview: 'CHANGES_REQUESTED' });
    expect(statusView(task())).toEqual({ cls: 'aborted', label: 'aborted' });

    // an aborted task is no longer synced: the stored verdict neither changes nor comes back as a chip
    expect(await sync()).toEqual([]);
    expect(statusView(task())).toEqual({ cls: 'aborted', label: 'aborted' });
  });

  it('while the task waits at a checkpoint a sync does not report a verdict; it appears once the task is pr_open again', async () => {
    const { app, bare, gh, n, id, task, sync } = await reviewer('sdlc-own-waiting-');
    expect(await sync()).toEqual([]);
    commitOnRemote(bare, 'feature', 'two.txt');
    await sync();
    await app.engine.advance(id);
    expect(task().status).toBe('waiting_hil');

    gh.addReview(n, 'tester', 'CHANGES_REQUESTED');       // submitted by hand while the checkpoint is open
    expect(await sync()).toEqual([]);
    expect(statusView(task())).toEqual({ cls: 'waiting_hil', label: 'waiting_hil' });

    await answer(app, id);
    expect(await sync()).toEqual(['your review: changes requested']);
    expect(statusView(task()).label).toBe('reject');
  });
});
