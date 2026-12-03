import { describe, it, expect } from 'vitest';
import { statusView } from '../../ui/src/pages/Dashboard.js';

/** The dashboard chip: what a task's status reads as, including GitHub's review verdict on an open PR. */
describe('statusView', () => {
  it('shows an approved open PR as its own chip, with a title saying it is not merged yet', () => {
    const v = statusView({ status: 'pr_open', prNumber: 3, reviewDecision: 'APPROVED' });
    expect(v.cls).toBe('approved');
    expect(v.label).toBe('approved');
    expect(v.title).toMatch(/approved on GitHub/);
    expect(v.title).toMatch(/not merged/);
  });

  it('leaves a pr_open task alone for every other review decision', () => {
    for (const d of [null, undefined, '', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED', 'approved']) {
      expect(statusView({ status: 'pr_open', prNumber: 3, reviewDecision: d as string | null })).toEqual({ cls: 'pr_open', label: 'pr_open' });
    }
  });

  it('never calls a task approved outside pr_open, whatever is stored on it', () => {
    for (const status of ['running', 'waiting_hil', 'merged', 'closed', 'failed', 'aborted', 'paused']) {
      expect(statusView({ status, prNumber: 3, reviewDecision: 'APPROVED' })).toEqual({ cls: status, label: status });
    }
    // succeeded without a PR keeps its own label; a stored decision does not shadow it
    expect(statusView({ status: 'succeeded', prNumber: null, reviewDecision: 'APPROVED' })).toMatchObject({ cls: 'ready', label: 'ready to land' });
  });

  it('works for a child task, which carries no review decision at all', () => {
    expect(statusView({ status: 'pr_open', prNumber: 1 })).toEqual({ cls: 'pr_open', label: 'pr_open' });
  });

  /** A reviewer task: what its own account last decided on the PR. The server stores it only for that role. */
  describe('own verdict of a reviewer task', () => {
    it('shows approved, comment and reject, each with its own class and a tooltip that says what it means', () => {
      const approved = statusView({ status: 'pr_open', prNumber: 3, ownReview: 'APPROVED' });
      expect(approved).toMatchObject({ cls: 'approved', label: 'approved' });
      expect(approved.title).toMatch(/you approved/);
      const comment = statusView({ status: 'pr_open', prNumber: 3, ownReview: 'COMMENTED' });
      expect(comment).toMatchObject({ cls: 'comment', label: 'comment' });
      expect(comment.title).toMatch(/reviewed with comments/);
      const reject = statusView({ status: 'pr_open', prNumber: 3, ownReview: 'CHANGES_REQUESTED' });
      expect(reject).toMatchObject({ cls: 'reject', label: 'reject' });
      expect(reject.title).toMatch(/you requested changes on GitHub/);
      for (const v of [approved, comment, reject]) expect(v.title).toMatch(/not merged yet/);
      expect(new Set([approved.cls, comment.cls, reject.cls]).size).toBe(3);
    });

    it('replaces the chip only while the task is pr_open', () => {
      for (const ownReview of ['APPROVED', 'COMMENTED', 'CHANGES_REQUESTED']) {
        for (const status of ['running', 'waiting_hil', 'merged', 'closed', 'failed', 'aborted', 'paused', 'succeeded']) {
          expect(statusView({ status, prNumber: 3, ownReview })).toEqual({ cls: status, label: status });
        }
        expect(statusView({ status: 'succeeded', prNumber: null, ownReview })).toMatchObject({ cls: 'ready', label: 'ready to land' });
      }
    });

    it('falls back to the plain chip for no verdict or a state it does not know', () => {
      for (const ownReview of [null, undefined, '', 'DISMISSED', 'PENDING', 'approved', 'toString', 'constructor']) {
        expect(statusView({ status: 'pr_open', prNumber: 3, ownReview: ownReview as string | null })).toEqual({ cls: 'pr_open', label: 'pr_open' });
      }
      // and to the overall approval of an author task, which has no own verdict
      expect(statusView({ status: 'pr_open', prNumber: 3, ownReview: null, reviewDecision: 'APPROVED' })).toMatchObject({ cls: 'approved', title: expect.stringMatching(/approved on GitHub/) });
    });

    it('wins over a stored overall decision', () => {
      expect(statusView({ status: 'pr_open', prNumber: 3, ownReview: 'CHANGES_REQUESTED', reviewDecision: 'APPROVED' })).toMatchObject({ cls: 'reject', label: 'reject' });
      expect(statusView({ status: 'pr_open', prNumber: 3, ownReview: 'COMMENTED', reviewDecision: 'APPROVED' })).toMatchObject({ cls: 'comment', label: 'comment' });
    });

    it('returns a fresh object each time, so a caller cannot change the labels for everyone', () => {
      const v = statusView({ status: 'pr_open', prNumber: 3, ownReview: 'COMMENTED' });
      v.label = 'x';
      expect(statusView({ status: 'pr_open', prNumber: 3, ownReview: 'COMMENTED' }).label).toBe('comment');
    });
  });
});
