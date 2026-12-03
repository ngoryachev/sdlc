import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { makeRemoteRepo, sh, testApp, tmpDir } from '../helpers.js';

const MIXED = { verdict: 'request_changes', summary: 'some problems', findings: [
  { severity: 'blocking', title: 'Crashes on empty input', description: 'boom', file: 'feature.txt', line: 1 },
  { severity: 'should_fix', title: 'Wrong second line', description: 'two should be 2', file: 'feature.txt', line: 2 },
  { severity: 'nit', title: 'Naming', description: 'meh', file: 'feature.txt', line: 3 },
] };
const NITS = { verdict: 'approve', summary: 'good with nits', findings: [{ severity: 'nit', title: 'Naming', description: 'meh', file: 'feature.txt', line: 2 }] };

/** A branch with one commit pushed to the remote and a pull request for it, as if `author` opened it. */
function someonesPr(repo: string, gh: FakeGitHub, author = 'alice'): number {
  sh(repo, ['checkout', '-q', '-b', 'feature']);
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'one\ntwo\nthree\n');
  sh(repo, ['add', '-A']); sh(repo, ['commit', '-q', '-m', 'feature: work']);
  sh(repo, ['push', '-q', 'origin', 'feature']);
  sh(repo, ['checkout', '-q', 'main']); sh(repo, ['branch', '-q', '-D', 'feature']);
  return gh.openPr('feature', 'main', 'Add the feature', 'Adds feature.txt.', author);
}

/** A reviewer task on a pull request through `review-pr`, run to wherever it stops. */
async function reviewPr(prefix: string, review: unknown, opts: { autoAnswerReview?: boolean; approveOnClean?: boolean; author?: string } = {}) {
  const dir = tmpDir(prefix);
  const { repo, bare } = makeRemoteRepo(dir);
  const gh = new FakeGitHub(bare);
  const n = someonesPr(repo, gh, opts.author);
  const app = testApp(dir, new FakeRunner(() => ({ act: () => ({ structured: review }) })), { repos: [{ name: 'r', path: repo, gh_user: 'tester' }] }, gh);
  const task = await app.engine.createTask({ repoPath: repo, pipeline: 'review-pr', prNumber: n, reviewMode: 'line', autoAnswerReview: opts.autoAnswerReview, approveOnClean: opts.approveOnClean });
  await app.engine.advance(task.id);
  const hil = app.store.listHil({ taskId: task.id }).find((h) => h.kind === 'approve_result')!;
  const requested = app.events.replay(0, task.id).filter((e) => e.type === 'hil.requested');
  return { app, task, gh, n, hil, requested };
}

describe('automation rule toggle: the review checkpoint answers itself with the form defaults', () => {
  it('toggle off: findings to publish leave the checkpoint open for the human', async () => {
    const { app, task, gh, hil, requested } = await reviewPr('sdlc-aar-off-', MIXED);
    expect(app.store.getTask(task.id)!.autoAnswerReview).toBe(false);
    expect([hil.status, hil.answeredVia, hil.response]).toEqual(['open', null, null]);
    expect(requested.length).toBe(1);
    expect(gh.reviews).toEqual([]);
    expect(app.store.getTask(task.id)!.status).toBe('waiting_hil');
  });

  it('toggle on: blocking and should_fix are posted, nits skipped, COMMENT, nobody asked', async () => {
    const { app, task, gh, n, hil, requested } = await reviewPr('sdlc-aar-on-', MIXED, { autoAnswerReview: true });
    expect(app.store.getTask(task.id)!.autoAnswerReview).toBe(true);
    expect([hil.status, hil.answeredVia, hil.response?.decision, hil.response?.reviewEvent]).toEqual(['answered', 'auto', 'approve', 'comment']);
    expect(hil.response?.findings).toEqual({ 'review:0': 'post', 'review:1': 'post', 'review:2': 'skip' });
    const reason = 'auto-answered by automation rule: posting 2 findings, skipping 1 nits; COMMENT';
    expect(hil.summary).toContain(reason);
    expect(requested).toEqual([]);

    const runs = Object.fromEntries(app.store.phaseRunsForTask(task.id).map((p) => [p.phaseName, p]));
    expect([runs.approve_result!.status, runs.approve_result!.resultText]).toEqual(['succeeded', reason]);
    expect(runs.publish!.status).toBe('succeeded');
    expect(gh.reviews.length).toBe(1);
    expect(gh.reviews[0]).toMatchObject({ number: n, event: 'COMMENT' });
    // line mode: the two posted findings become inline comments, the skipped nit does not
    expect(gh.reviews[0]!.comments.map((c) => c.line)).toEqual([1, 2]);
    const posted = [gh.reviews[0]!.body, ...gh.reviews[0]!.comments.map((c) => c.body)].join('\n');
    expect(posted).toContain('Crashes on empty input');
    expect(posted).toContain('Wrong second line');
    expect(posted).not.toContain('Naming');
    expect(app.store.getTask(task.id)!.status).toBe('pr_open');
  });

  it('toggle on, verdict approve with only nits: the event is APPROVE', async () => {
    const { gh, n, hil, requested } = await reviewPr('sdlc-aar-nits-', NITS, { autoAnswerReview: true });
    expect([hil.status, hil.answeredVia, hil.response?.reviewEvent]).toEqual(['answered', 'auto', 'approve']);
    expect(hil.response?.findings).toEqual({ 'review:0': 'skip' });
    expect(requested).toEqual([]);
    expect(gh.reviews).toEqual([{ number: n, event: 'APPROVE', body: '', comments: [] }]);
  });

  it('toggle on, approve-worthy but approveOnClean off: the human still decides', async () => {
    const { gh, hil, requested } = await reviewPr('sdlc-aar-noapprove-', NITS, { autoAnswerReview: true, approveOnClean: false });
    expect([hil.status, hil.answeredVia]).toEqual(['open', null]);
    expect(requested.length).toBe(1);
    expect(gh.reviews).toEqual([]);
  });

  it('toggle on, own pull request: a COMMENT review is still answered, an APPROVE is not', async () => {
    const own = await reviewPr('sdlc-aar-own-', MIXED, { autoAnswerReview: true, author: 'tester' });
    expect([own.hil.status, own.hil.answeredVia, own.hil.response?.reviewEvent]).toEqual(['answered', 'auto', 'comment']);
    expect(own.gh.reviews.map((r) => r.event)).toEqual(['COMMENT']);

    const ownClean = await reviewPr('sdlc-aar-own-nits-', NITS, { autoAnswerReview: true, author: 'tester' });
    expect([ownClean.hil.status, ownClean.hil.answeredVia]).toEqual(['open', null]);
    expect(ownClean.gh.reviews).toEqual([]);
  });
});
