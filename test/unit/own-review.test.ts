import { describe, it, expect } from 'vitest';
import { ownReviewOf, type PrReview } from '../../server/src/git/gh.js';

const HEAD = 'aaaa111';
const OLD = 'bbbb222';
let seq = 0;
/** A review as `gh pr view --json reviews` lists it; submission times grow with every call unless `at` is given. */
const rv = (login: string | null, state: string, o: { commit?: string | null; at?: string | null } = {}): PrReview => ({
  author: login === null ? null : { login }, state,
  submittedAt: o.at === undefined ? new Date(Date.UTC(2026, 0, 1) + ++seq * 1000).toISOString() : o.at,
  commit: o.commit === null ? null : { oid: o.commit ?? HEAD },
});

/** The verdict of one account on a pull request, as the reviewer task's chip shows it. */
describe('ownReviewOf', () => {
  it('has no verdict when the account left no review', () => {
    expect(ownReviewOf([], 'me', HEAD)).toEqual({ state: null, sha: null, dropped: 'none' });
    expect(ownReviewOf([rv('bob', 'APPROVED'), rv('carol', 'CHANGES_REQUESTED'), rv(null, 'APPROVED')], 'me', HEAD)).toEqual({ state: null, sha: null, dropped: 'none' });
  });

  it('reports each state with the commit the review was given on', () => {
    expect(ownReviewOf([rv('me', 'APPROVED')], 'me', HEAD)).toEqual({ state: 'APPROVED', sha: HEAD, dropped: null });
    expect(ownReviewOf([rv('me', 'COMMENTED', { commit: OLD })], 'me', HEAD)).toEqual({ state: 'COMMENTED', sha: OLD, dropped: null });
    expect(ownReviewOf([rv('me', 'CHANGES_REQUESTED', { commit: OLD })], 'me', HEAD)).toEqual({ state: 'CHANGES_REQUESTED', sha: OLD, dropped: null });
  });

  it('compares the login without case and ignores pending reviews', () => {
    expect(ownReviewOf([rv('Me', 'CHANGES_REQUESTED')], 'mE', HEAD)?.state).toBe('CHANGES_REQUESTED');
    expect(ownReviewOf([rv('me', 'PENDING')], 'me', HEAD)).toEqual({ state: null, sha: null, dropped: 'none' });
    expect(ownReviewOf([rv('me', 'COMMENTED'), rv('me', 'PENDING')], 'me', HEAD)?.state).toBe('COMMENTED');
  });

  it('lets the latest approval or change request decide', () => {
    expect(ownReviewOf([rv('me', 'COMMENTED'), rv('me', 'APPROVED')], 'me', HEAD)?.state).toBe('APPROVED');
    expect(ownReviewOf([rv('me', 'APPROVED'), rv('me', 'CHANGES_REQUESTED')], 'me', HEAD)?.state).toBe('CHANGES_REQUESTED');
    expect(ownReviewOf([rv('me', 'CHANGES_REQUESTED'), rv('me', 'APPROVED')], 'me', HEAD)?.state).toBe('APPROVED');
  });

  it('a later comment does not replace an approval or a change request', () => {
    expect(ownReviewOf([rv('me', 'APPROVED'), rv('me', 'COMMENTED')], 'me', HEAD)?.state).toBe('APPROVED');
    expect(ownReviewOf([rv('me', 'CHANGES_REQUESTED'), rv('me', 'COMMENTED'), rv('me', 'COMMENTED')], 'me', HEAD)?.state).toBe('CHANGES_REQUESTED');
    // with neither, the latest comment is the verdict, on its own commit
    expect(ownReviewOf([rv('me', 'COMMENTED', { commit: OLD }), rv('me', 'COMMENTED')], 'me', HEAD)).toEqual({ state: 'COMMENTED', sha: HEAD, dropped: null });
  });

  it('orders by submission time, not by position in the list', () => {
    const reviews = [
      rv('me', 'CHANGES_REQUESTED', { at: '2026-03-02T10:00:00Z' }),
      rv('me', 'APPROVED', { at: '2026-03-01T10:00:00Z' }),
    ];
    expect(ownReviewOf(reviews, 'me', HEAD)?.state).toBe('CHANGES_REQUESTED');
    expect(ownReviewOf([...reviews].reverse(), 'me', HEAD)?.state).toBe('CHANGES_REQUESTED');
    // the same instant, or no time at all: the order GitHub listed them in decides
    expect(ownReviewOf([rv('me', 'APPROVED', { at: '2026-03-01T10:00:00Z' }), rv('me', 'CHANGES_REQUESTED', { at: '2026-03-01T10:00:00Z' })], 'me', HEAD)?.state).toBe('CHANGES_REQUESTED');
    expect(ownReviewOf([rv('me', 'CHANGES_REQUESTED', { at: null }), rv('me', 'APPROVED', { at: null })], 'me', HEAD)?.state).toBe('APPROVED');
  });

  it('drops an approval that is not on the current head', () => {
    expect(ownReviewOf([rv('me', 'APPROVED', { commit: OLD })], 'me', HEAD)).toEqual({ state: null, sha: null, dropped: 'stale' });
    // an approval whose commit is gone (force-pushed away) cannot be on the head either
    expect(ownReviewOf([rv('me', 'APPROVED', { commit: null })], 'me', HEAD)).toEqual({ state: null, sha: null, dropped: 'stale' });
    // an earlier comment does not come back in its place
    expect(ownReviewOf([rv('me', 'COMMENTED'), rv('me', 'APPROVED', { commit: OLD })], 'me', HEAD)).toEqual({ state: null, sha: null, dropped: 'stale' });
  });

  it('cannot tell when the deciding review is an approval and the head is unknown', () => {
    expect(ownReviewOf([rv('me', 'APPROVED')], 'me', undefined)).toBeNull();
    // every other verdict does not depend on the head
    expect(ownReviewOf([rv('me', 'CHANGES_REQUESTED')], 'me', undefined)?.state).toBe('CHANGES_REQUESTED');
    expect(ownReviewOf([rv('me', 'COMMENTED', { commit: null })], 'me', undefined)).toEqual({ state: 'COMMENTED', sha: null, dropped: null });
    expect(ownReviewOf([], 'me', undefined)).toEqual({ state: null, sha: null, dropped: 'none' });
  });

  it('a dismissed review leaves no verdict, and a newer one sets it again', () => {
    expect(ownReviewOf([rv('me', 'COMMENTED'), rv('me', 'DISMISSED')], 'me', HEAD)).toEqual({ state: null, sha: null, dropped: 'dismissed' });
    expect(ownReviewOf([rv('me', 'APPROVED'), rv('me', 'DISMISSED')], 'me', HEAD)).toEqual({ state: null, sha: null, dropped: 'dismissed' });
    expect(ownReviewOf([rv('me', 'DISMISSED'), rv('me', 'COMMENTED')], 'me', HEAD)).toEqual({ state: null, sha: null, dropped: 'dismissed' });
    expect(ownReviewOf([rv('me', 'DISMISSED'), rv('me', 'CHANGES_REQUESTED')], 'me', HEAD)?.state).toBe('CHANGES_REQUESTED');
  });

  it('does not change the list it was given', () => {
    const reviews = [rv('me', 'CHANGES_REQUESTED', { at: '2026-03-02T10:00:00Z' }), rv('me', 'APPROVED', { at: '2026-03-01T10:00:00Z' })];
    const copy = reviews.map((r) => ({ ...r }));
    ownReviewOf(reviews, 'me', HEAD);
    expect(reviews).toEqual(copy);
  });
});
