import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Task } from '@sdlc/shared';
import { statusView } from '../../ui/src/pages/Dashboard.js';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { commitOnRemote, makeRemoteRepo, sh, testApp, tmpDir } from '../helpers.js';

const fileRunner = () => new FakeRunner((spec) => ({
  act: () => {
    if (spec.prompt.includes('Phase: test')) return { structured: { verdict: 'skipped', summary: 'n/a', commands: [], tests_added: [], failures: [], notes: '' } };
    if (spec.prompt.includes('Phase: review')) return { structured: { verdict: 'approve', summary: 'ok', findings: [] } };
    if (spec.prompt.includes('Phase: QA')) return { structured: { verdict: 'skipped', summary: 'n/a', checks: [], issues: [] } };
    if (spec.prompt.includes('Phase: self_check') || spec.prompt.includes('Phase: clarify')) return { text: 'ok' };
    fs.writeFileSync(path.join(spec.cwd, `${path.basename(spec.cwd)}.txt`), 'work\n');
    return { text: 'done' };
  },
}));

/** An author-role task with an open pull request, the state the dashboard shows an approval for. */
async function setup(prefix: string, o: { ghUser?: string } = {}) {
  const dir = tmpDir(prefix);
  const { repo, bare } = makeRemoteRepo(dir);
  const gh = new FakeGitHub(bare);
  const app = testApp(dir, fileRunner(), o.ghUser ? { repos: [{ name: 'r', path: repo, gh_user: o.ghUser }] } : {}, gh);
  const created = await app.engine.createTask({ prompt: 'task a', repoPath: repo, pipeline: 'auto', baseRemote: 'origin', baseBranch: 'main' });
  await app.engine.advance(created.id);
  const t = await app.engine.createPrForTask(created.id);
  expect(t).toMatchObject({ status: 'pr_open', prNumber: 1 });
  const task = () => app.store.getTask(created.id)!;
  const sync = async () => (await app.engine.syncTasks()).changes.map((c) => c.change);
  return { bare, gh, app, id: created.id, branch: t.branch, task, sync };
}

describe('GitHub approval on a task with an open PR', () => {
  it('records an approval, keeps quiet afterwards, and drops it once the PR head moves', async () => {
    const { bare, gh, branch, task, sync } = await setup('sdlc-approve-');
    expect(task()).toMatchObject({ reviewDecision: null, reviewDecisionSha: null });

    // nothing reviewed yet: no mark, nothing to report
    expect(await sync()).toEqual([]);

    gh.setReviewDecision(1, 'APPROVED');
    expect(await sync()).toEqual(['approved on GitHub']);
    const head = (await gh.prView('', 1)).headRefOid;
    expect(task()).toMatchObject({ reviewDecision: 'APPROVED', reviewDecisionSha: head, status: 'pr_open' });

    // same state on GitHub: the sync stays silent
    expect(await sync()).toEqual([]);

    // the author pushes: GitHub still says APPROVED, sdlc stops showing the mark
    commitOnRemote(bare, branch, 'more.txt');
    expect(await sync()).toEqual(['approval dropped (new commits)']);
    expect(task()).toMatchObject({ reviewDecision: null, reviewDecisionSha: head });
    expect((await gh.prView('', 1)).reviewDecision).toBe('APPROVED');

    // and it stays dropped, quietly
    expect(await sync()).toEqual([]);
    expect(task().reviewDecision).toBeNull();
  });

  it('changes requested clears the mark; a later approval sets it again', async () => {
    const { gh, task, sync } = await setup('sdlc-approve-again-');
    gh.setReviewDecision(1, 'APPROVED');
    expect(await sync()).toEqual(['approved on GitHub']);

    gh.setReviewDecision(1, 'CHANGES_REQUESTED');
    expect(await sync()).toEqual(['approval dropped (CHANGES_REQUESTED on GitHub)']);
    expect(task()).toMatchObject({ reviewDecision: 'CHANGES_REQUESTED', reviewDecisionSha: null });

    gh.setReviewDecision(1, 'APPROVED');
    expect(await sync()).toEqual(['approved on GitHub']);
    expect(task().reviewDecision).toBe('APPROVED');
  });

  it('a review decision that is not an approval is persisted without a sync note', async () => {
    const { gh, task, sync } = await setup('sdlc-approve-required-');
    gh.setReviewDecision(1, 'REVIEW_REQUIRED');
    expect(await sync()).toEqual([]);
    expect(task()).toMatchObject({ reviewDecision: 'REVIEW_REQUIRED', reviewDecisionSha: null });
  });
});

describe('GitHub approval, further cases', () => {
  it('announces the approval and its drop as task.updated, with the task in the payload', async () => {
    const { bare, app, gh, id, branch, sync } = await setup('sdlc-approve-events-');
    gh.setReviewDecision(1, 'APPROVED');
    await sync();
    commitOnRemote(bare, branch, 'more.txt');
    await sync();

    const updates = app.events.replay(0, id).filter((e) => e.type === 'task.updated');
    expect(updates.map((e) => (e.payload as { change: string }).change).slice(-2)).toEqual(['approved on GitHub', 'approval dropped (new commits)']);
    // the dashboard re-renders from the event alone, so it has to carry the new field
    expect((updates.at(-2)!.payload as { task: Task }).task.reviewDecision).toBe('APPROVED');
    expect((updates.at(-1)!.payload as { task: Task }).task.reviewDecision).toBeNull();
    // a silent sync emits nothing
    const before = app.events.replay(0, id).length;
    expect(await sync()).toEqual([]);
    expect(app.events.replay(0, id).length).toBe(before);
  });

  it('treats the empty reviewDecision GitHub returns for an unreviewed PR as no review', async () => {
    const { gh, task, sync } = await setup('sdlc-approve-empty-');
    gh.reviewDecisions.set(1, '');                        // what `gh pr view --json reviewDecision` prints when nobody reviewed
    expect(await sync()).toEqual([]);
    expect(task()).toMatchObject({ reviewDecision: null, reviewDecisionSha: null });

    gh.setReviewDecision(1, 'APPROVED');
    expect(await sync()).toEqual(['approved on GitHub']);
    gh.reviewDecisions.set(1, '');                        // the review was dismissed on GitHub
    expect(await sync()).toEqual(['approval dropped (no review on GitHub)']);
    expect(task()).toMatchObject({ reviewDecision: null, reviewDecisionSha: null });
  });

  it('still follows an approved PR to merged, and the approval does not survive as a chip', async () => {
    const { gh, app, id, task, sync } = await setup('sdlc-approve-merged-');
    gh.setReviewDecision(1, 'APPROVED');
    expect(await sync()).toEqual(['approved on GitHub']);
    expect(statusView(task()).label).toBe('approved');

    await app.engine.landTask(id, 'merge');
    expect(task().status).toBe('merged');
    expect(await sync()).toEqual([]);
    expect(statusView(task()).label).toBe('merged');
  });

  it('reports the approval together with the new PR comments the same sync picked up', async () => {
    const { gh, task, sync } = await setup('sdlc-approve-plus-feedback-');
    gh.setReviewDecision(1, 'APPROVED');
    gh.comment(1, { body: 'one nit left' });
    expect(await sync()).toEqual(['approved on GitHub; 1 new PR comment(s) → HIL']);
    expect(task().reviewDecision).toBe('APPROVED');
  });

  it('never takes the own-verdict path: reviews by its own account leave the author task as it was', async () => {
    const { gh, task, sync } = await setup('sdlc-approve-author-own-', { ghUser: 'tester' });
    // the account sdlc works with commented on its own PR, and somebody else requested changes
    gh.addReview(1, 'tester', 'COMMENTED');
    gh.addReview(1, 'alice', 'CHANGES_REQUESTED');
    expect(await sync()).toEqual([]);
    expect(task()).toMatchObject({ ownReview: null, ownReviewSha: null, reviewDecision: null });
    expect(statusView(task())).toEqual({ cls: 'pr_open', label: 'pr_open' });

    // the overall decision still drives the author's chip, exactly as before
    gh.setReviewDecision(1, 'APPROVED');
    expect(await sync()).toEqual(['approved on GitHub']);
    expect(task()).toMatchObject({ ownReview: null, reviewDecision: 'APPROVED' });
    expect(statusView(task())).toMatchObject({ cls: 'approved', label: 'approved', title: expect.stringContaining('Land to merge it') });
  });
});

const CLEAN = { verdict: 'approve', summary: 'looks good', findings: [] };
const FINDING = { verdict: 'request_changes', summary: 'one thing', findings: [{ severity: 'should_fix', title: 'Wrong first line', description: 'one should be 1', file: 'feature.txt', line: 1 }] };
type Publish = 'approve' | 'comment' | 'request_changes';

/**
 * A reviewer-role task on somebody else's pull request, taken through its checkpoint to `pr_open`. `publish` is the
 * review sdlc posts on the way (none by default: the clean review is answered with a comment that has nothing to say).
 * The repository is registered with the account `ghUser` (`tester` by default); null leaves the account unknown.
 */
async function reviewer(prefix: string, o: { publish?: Publish; ghUser?: string | null } = {}) {
  const dir = tmpDir(prefix);
  const { repo, bare } = makeRemoteRepo(dir);
  const gh = new FakeGitHub(bare);
  sh(repo, ['checkout', '-q', '-b', 'feature']);
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'one\n');
  sh(repo, ['add', '-A']); sh(repo, ['commit', '-q', '-m', 'feature: work']); sh(repo, ['push', '-q', 'origin', 'feature']);
  sh(repo, ['checkout', '-q', 'main']); sh(repo, ['branch', '-q', '-D', 'feature']);
  const n = gh.openPr('feature', 'main', 'Add the feature');
  const withFinding = o.publish === 'comment' || o.publish === 'request_changes';
  const app = testApp(dir, new FakeRunner(() => ({ act: () => ({ structured: withFinding ? FINDING : CLEAN }) })),
    o.ghUser === null ? {} : { repos: [{ name: 'r', path: repo, gh_user: o.ghUser ?? 'tester' }] }, gh);

  const t = await app.engine.createTask({ repoPath: repo, pipeline: 'review-pr', prNumber: n, approveOnClean: false });
  await app.engine.advance(t.id);
  const hil = app.store.openHilForTask(t.id)[0]!;
  await app.engine.respondHil(hil.id, { decision: 'approve', findings: withFinding ? { 'review:0': 'post' } : {}, reviewEvent: o.publish ?? 'comment' }, 'web');
  await app.engine.advance(t.id);
  expect(app.store.getTask(t.id)!.status).toBe('pr_open');
  expect(gh.reviews.map((r) => r.event)).toEqual(o.publish ? [{ approve: 'APPROVE', comment: 'COMMENT', request_changes: 'REQUEST_CHANGES' }[o.publish]] : []);

  const task = () => app.store.getTask(t.id)!;
  const sync = async () => (await app.engine.syncTasks()).changes.map((c) => c.change);
  const head = async () => (await gh.prView('', n)).headRefOid!;
  const updates = () => app.events.replay(0, t.id).filter((e) => e.type === 'task.updated').map((e) => e.payload as { change: string; task: Task });
  return { bare, gh, app, n, id: t.id, task, sync, head, updates };
}

describe("a reviewer task shows its own account's verdict", () => {
  it('approved: the approval sdlc published marks the task on the next sync, and the sync is quiet afterwards', async () => {
    const { task, sync, head } = await reviewer('sdlc-own-approve-', { publish: 'approve' });
    expect(task()).toMatchObject({ ownReview: null, ownReviewSha: null });   // refreshed by the sync only

    expect(await sync()).toEqual(['you approved on GitHub']);
    expect(task()).toMatchObject({ status: 'pr_open', ownReview: 'APPROVED', ownReviewSha: await head(), reviewDecision: null, reviewDecisionSha: null });
    expect(statusView(task())).toMatchObject({ cls: 'approved', label: 'approved', title: expect.stringContaining('you approved') });

    expect(await sync()).toEqual([]);
    expect(task().ownReview).toBe('APPROVED');
  });

  it('reject: a published change request marks the task', async () => {
    const { task, sync, head } = await reviewer('sdlc-own-reject-', { publish: 'request_changes' });
    expect(await sync()).toEqual(['your review: changes requested']);
    expect(task()).toMatchObject({ status: 'pr_open', ownReview: 'CHANGES_REQUESTED', ownReviewSha: await head() });
    expect(statusView(task())).toMatchObject({ cls: 'reject', label: 'reject', title: expect.stringContaining('you requested changes') });
    expect(await sync()).toEqual([]);
  });

  it('comment: a published comment review marks the task', async () => {
    const { task, sync, head } = await reviewer('sdlc-own-comment-', { publish: 'comment' });
    expect(await sync()).toEqual(['your review: comment']);
    expect(task()).toMatchObject({ status: 'pr_open', ownReview: 'COMMENTED', ownReviewSha: await head() });
    expect(statusView(task())).toMatchObject({ cls: 'comment', label: 'comment', title: expect.stringContaining('reviewed with comments') });
    expect(await sync()).toEqual([]);
  });

  it('follows reviews submitted by hand: the latest approval or change request decides, a comment only when there is neither', async () => {
    const { gh, n, task, sync } = await reviewer('sdlc-own-by-hand-');
    expect(await sync()).toEqual([]);
    expect(statusView(task())).toEqual({ cls: 'pr_open', label: 'pr_open' });

    gh.addReview(n, 'tester', 'COMMENTED');
    expect(await sync()).toEqual(['your review: comment']);

    // COMMENTED then APPROVED: the approval wins
    gh.addReview(n, 'tester', 'APPROVED');
    expect(await sync()).toEqual(['you approved on GitHub']);
    expect(statusView(task()).label).toBe('approved');

    // a later comment (a reply in a review thread is one) does not revoke the approval, as on GitHub
    gh.addReview(n, 'tester', 'COMMENTED');
    expect(await sync()).toEqual([]);
    expect(task().ownReview).toBe('APPROVED');

    // APPROVED then CHANGES_REQUESTED: the change request wins
    gh.addReview(n, 'tester', 'CHANGES_REQUESTED');
    expect(await sync()).toEqual(['your review: changes requested']);
    expect(statusView(task()).label).toBe('reject');

    // and a later comment does not revoke that either
    gh.addReview(n, 'tester', 'COMMENTED');
    expect(await sync()).toEqual([]);
    expect(task().ownReview).toBe('CHANGES_REQUESTED');

    gh.addReview(n, 'tester', 'APPROVED');
    expect(await sync()).toEqual(['you approved on GitHub']);
  });

  it("ignores other people's reviews, a pending review and GitHub's overall decision; the login is compared without case", async () => {
    const { gh, n, task, sync } = await reviewer('sdlc-own-others-', { ghUser: 'Tester' });
    gh.addReview(n, 'bob', 'APPROVED');
    gh.addReview(n, 'carol', 'CHANGES_REQUESTED');
    gh.addReview(n, 'tester', 'PENDING');                 // started in the browser, never submitted
    gh.setReviewDecision(n, 'APPROVED');                  // the PR as a whole is approved (by bob)
    expect(await sync()).toEqual([]);
    expect(task()).toMatchObject({ ownReview: null, ownReviewSha: null, reviewDecision: null, reviewDecisionSha: null });
    expect(statusView(task())).toEqual({ cls: 'pr_open', label: 'pr_open' });

    // GitHub reports the login in its own spelling; the repository is registered as `Tester`
    gh.addReview(n, 'tester', 'CHANGES_REQUESTED');
    expect(await sync()).toEqual(['your review: changes requested']);

    // a pending review after it decides nothing either
    gh.addReview(n, 'tester', 'PENDING');
    gh.addReview(n, 'bob', 'APPROVED');
    expect(await sync()).toEqual([]);
    expect(task().ownReview).toBe('CHANGES_REQUESTED');
  });

  it('drops an approval when the head moves, in the same sync that starts the re-review', async () => {
    const { bare, gh, n, task, sync } = await reviewer('sdlc-own-approve-push-', { publish: 'approve' });
    expect(await sync()).toEqual(['you approved on GitHub']);

    commitOnRemote(bare, 'feature', 'two.txt');
    const notes = await sync();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^approval dropped \(new commits\); new commits \([0-9a-f]{7}\) → review$/);
    expect(task()).toMatchObject({ ownReview: null, ownReviewSha: null });
    // the old approval is still on GitHub, on the old commit
    expect((await gh.prView('', n)).reviews!.map((r) => r.state)).toEqual(['APPROVED']);
  });

  it('an approval given on an older commit never shows', async () => {
    const { bare, gh, n, task, sync, head } = await reviewer('sdlc-own-approve-stale-');
    const old = await head();
    commitOnRemote(bare, 'feature', 'two.txt');
    gh.addReview(n, 'tester', 'APPROVED', old);
    const notes = await sync();                           // only the re-review of the new commits is reported
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^new commits \([0-9a-f]{7}\) → review$/);
    expect(task()).toMatchObject({ ownReview: null, ownReviewSha: null });
  });

  it('an approval on an older commit that replaces a shown change request clears the mark, and says why', async () => {
    const { bare, gh, n, task, sync, head } = await reviewer('sdlc-own-reject-then-stale-approve-', { publish: 'request_changes' });
    expect(await sync()).toEqual(['your review: changes requested']);

    // the account approved by hand, and the author pushed again before the next sync saw that approval
    gh.addReview(n, 'tester', 'APPROVED', await head());
    commitOnRemote(bare, 'feature', 'two.txt');
    const notes = await sync();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^your review dropped \(approved on an older commit\); new commits \([0-9a-f]{7}\) → review$/);
    expect(task()).toMatchObject({ ownReview: null, ownReviewSha: null });
  });

  it('keeps reject and comment after new commits, until the account submits a newer review', async () => {
    for (const [publish, state, label] of [['request_changes', 'CHANGES_REQUESTED', 'reject'], ['comment', 'COMMENTED', 'comment']] as const) {
      const { bare, app, gh, n, id, task, sync, head } = await reviewer(`sdlc-own-${label}-push-`, { publish });
      await sync();
      const reviewedAt = await head();
      expect(task()).toMatchObject({ ownReview: state, ownReviewSha: reviewedAt });

      commitOnRemote(bare, 'feature', 'two.txt');
      const notes = await sync();
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatch(/^new commits \([0-9a-f]{7}\) → review$/);
      expect(task()).toMatchObject({ ownReview: state, ownReviewSha: reviewedAt });

      // while the re-review runs or waits, the chip is the status; the verdict is back once the task is pr_open again
      expect(task().status).not.toBe('pr_open');
      expect(statusView(task())).toEqual({ cls: task().status, label: task().status });
      await app.engine.advance(id);                       // the re-review runs up to its checkpoint
      expect(statusView(task())).toEqual({ cls: 'waiting_hil', label: 'waiting_hil' });
      await app.engine.respondHil(app.store.openHilForTask(id)[0]!.id, { decision: 'approve', findings: {}, reviewEvent: 'comment' }, 'web');
      await app.engine.advance(id);
      expect(task().status).toBe('pr_open');
      expect(statusView(task()).label).toBe(label);
      expect(await sync()).toEqual([]);

      // a newer review by the account, on the new head, replaces it
      gh.addReview(n, 'tester', 'APPROVED');
      expect(await sync()).toEqual(['you approved on GitHub']);
      expect(task()).toMatchObject({ ownReview: 'APPROVED', ownReviewSha: await head() });
    }
  });

  it('a dismissed review clears the mark, and hides an earlier comment', async () => {
    const { gh, n, task, sync } = await reviewer('sdlc-own-dismissed-');
    gh.addReview(n, 'tester', 'COMMENTED');
    gh.addReview(n, 'tester', 'CHANGES_REQUESTED');
    expect(await sync()).toEqual(['your review: changes requested']);

    gh.dismissReview(n, 'tester');
    expect(await sync()).toEqual(['your review dropped (dismissed on GitHub)']);
    expect(task()).toMatchObject({ ownReview: null, ownReviewSha: null });
    expect(statusView(task())).toEqual({ cls: 'pr_open', label: 'pr_open' });
    expect(await sync()).toEqual([]);

    gh.addReview(n, 'tester', 'APPROVED');
    expect(await sync()).toEqual(['you approved on GitHub']);
    gh.dismissReview(n, 'tester');
    expect(await sync()).toEqual(['your review dropped (dismissed on GitHub)']);
  });

  it('a review that is gone from GitHub clears the mark', async () => {
    const { gh, n, task, sync } = await reviewer('sdlc-own-gone-', { publish: 'comment' });
    expect(await sync()).toEqual(['your review: comment']);
    gh.submittedReviews.set(n, []);
    expect(await sync()).toEqual(['your review dropped (no review on GitHub)']);
    expect(task()).toMatchObject({ ownReview: null, ownReviewSha: null });
  });
});

describe("a reviewer task's own verdict, further cases", () => {
  it('announces the mark appearing, changing and disappearing as task.updated, with the task in the payload', async () => {
    const { gh, n, sync, updates } = await reviewer('sdlc-own-events-');
    const before = updates().length;
    gh.addReview(n, 'tester', 'COMMENTED');
    await sync();
    gh.addReview(n, 'tester', 'CHANGES_REQUESTED');
    await sync();
    gh.dismissReview(n, 'tester');
    await sync();

    const mine = updates().slice(before);
    expect(mine.map((u) => u.change)).toEqual(['your review: comment', 'your review: changes requested', 'your review dropped (dismissed on GitHub)']);
    // the dashboard re-renders from the event alone, so it has to carry the new field
    expect(mine.map((u) => u.task.ownReview)).toEqual(['COMMENTED', 'CHANGES_REQUESTED', null]);

    // a silent sync emits nothing, and neither does a review that changes nothing visible
    gh.addReview(n, 'bob', 'APPROVED');
    expect(await sync()).toEqual([]);
    expect(updates().length).toBe(before + 3);
  });

  it('clears the overall approval an older build stored on a reviewer task', async () => {
    const { app, gh, n, task, sync, head } = await reviewer('sdlc-own-legacy-');
    const t = task();
    t.reviewDecision = 'APPROVED'; t.reviewDecisionSha = await head(); app.store.updateTask(t);
    expect(statusView(task()).label).toBe('approved');     // what the old build showed: somebody approved the PR

    gh.setReviewDecision(n, 'APPROVED');
    gh.addReview(n, 'bob', 'APPROVED');
    expect(await sync()).toEqual(['approval dropped (not your own review)']);
    expect(task()).toMatchObject({ ownReview: null, reviewDecision: null, reviewDecisionSha: null });
    expect(statusView(task())).toEqual({ cls: 'pr_open', label: 'pr_open' });
    expect(await sync()).toEqual([]);
  });

  it('turns a stored overall approval into the own one without a note when the account did approve', async () => {
    const { app, task, sync, head, updates } = await reviewer('sdlc-own-legacy-same-', { publish: 'approve' });
    const t = task();
    t.reviewDecision = 'APPROVED'; t.reviewDecisionSha = await head(); app.store.updateTask(t);
    const before = updates().length;

    expect(await sync()).toEqual([]);                      // the chip said `approved` before and still does
    expect(updates().length).toBe(before);
    expect(task()).toMatchObject({ ownReview: 'APPROVED', ownReviewSha: await head(), reviewDecision: null, reviewDecisionSha: null });
  });

  it('shows no mark when the account of the repository is unknown', async () => {
    const { gh, n, task, sync } = await reviewer('sdlc-own-no-account-', { ghUser: null });
    gh.addReview(n, 'tester', 'APPROVED');
    gh.setReviewDecision(n, 'APPROVED');
    expect(await sync()).toEqual([]);
    expect(task()).toMatchObject({ ownReview: null, ownReviewSha: null, reviewDecision: null });
    expect(statusView(task())).toEqual({ cls: 'pr_open', label: 'pr_open' });
  });

  it('keeps the stored verdict when GitHub cannot be asked, and reports the failure for that task only', async () => {
    const { app, gh, n, task, sync } = await reviewer('sdlc-own-gh-fails-', { publish: 'request_changes' });
    expect(await sync()).toEqual(['your review: changes requested']);

    gh.failPrView.add(n);
    const r = await app.engine.syncTasks();
    expect(r.changes).toEqual([]);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain('Bad Gateway');
    expect(task()).toMatchObject({ status: 'pr_open', ownReview: 'CHANGES_REQUESTED' });

    gh.failPrView.delete(n);
    expect(await sync()).toEqual([]);
  });

  it('the verdict does not survive as a chip once the PR is merged or the task stops tracking', async () => {
    const { gh, n, task, sync } = await reviewer('sdlc-own-merged-', { publish: 'request_changes' });
    expect(await sync()).toEqual(['your review: changes requested']);
    expect(statusView(task()).label).toBe('reject');

    await gh.prMerge('', n, 'merge');
    expect(await sync()).toEqual(['merged (on GitHub)']);
    expect(statusView(task())).toEqual({ cls: 'merged', label: 'merged' });
  });
});
