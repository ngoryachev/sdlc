import { describe, it, expect } from 'vitest';
import type { Automation } from '../../ui/src/lib/api.js';
import { mergeAutomation } from '../../ui/src/lib/automationForm.js';

type Merge = typeof mergeAutomation;

const rule = (over: Partial<Automation> = {}): Automation => ({
  name: 'team', enabled: false, on: 'pr_open', repos: ['shop'],
  where: { authors: ['alice'], draft: false, base: [] },
  do: { pipeline: 'review-pr', review_mode: 'line', auto_answer_review: false },
  limit: { per_tick: 2 },
  ...over,
});

/**
 * What the Settings card does, with the merge it uses: Edit snapshots `saved` as the form's base, the form edits it,
 * the table's toggle saves the rule with `enabled` flipped, the reloaded rules rebase the form, and Save sends the merge.
 */
function flow(merge: Merge, saved: Automation, edit: (d: Automation) => Automation, outside: (r: Automation) => Automation) {
  let base = saved;
  let form = edit(structuredClone(saved));
  const latest = outside(structuredClone(saved));   // the table's PUT, then the reload of `rules`
  form = merge(base, form, latest);                 // the form's rebase effect
  base = latest;
  return { form, payload: merge(base, form, latest) };
}
const toggle = (r: Automation) => ({ ...r, enabled: !r.enabled });
const untouched = (d: Automation) => d;
/** The old Save: the form's snapshot as-is, whatever was saved meanwhile. */
const oldSave: Merge = (_base, draft) => draft;

describe('mergeAutomation: the automation form against changes made outside it', () => {
  it('a disabled rule open in the form, enabled through the table: the form shows it and Save keeps it enabled', () => {
    const { form, payload } = flow(mergeAutomation, rule({ enabled: false }), untouched, toggle);
    expect(form.enabled).toBe(true);
    expect(payload.enabled).toBe(true);
  });

  it('an enabled rule open in the form, disabled through the table: Save keeps it disabled', () => {
    const { form, payload } = flow(mergeAutomation, rule({ enabled: true }), untouched, toggle);
    expect(form.enabled).toBe(false);
    expect(payload.enabled).toBe(false);
  });

  it('the form changes enabled itself: Save sends the form\'s value', () => {
    expect(mergeAutomation(rule({ enabled: false }), rule({ enabled: true }), rule({ enabled: false })).enabled).toBe(true);
    expect(mergeAutomation(rule({ enabled: true }), rule({ enabled: false }), rule({ enabled: true })).enabled).toBe(false);
  });

  it('the form changes auto_answer_review and draft while the table toggles enabled: all three survive', () => {
    const edit = (d: Automation) => ({ ...d, where: { ...d.where, draft: true }, do: { ...d.do, auto_answer_review: true } });
    const { form, payload } = flow(mergeAutomation, rule({ enabled: false }), edit, toggle);
    expect(form).toMatchObject({ enabled: true, where: { draft: true }, do: { auto_answer_review: true } });
    expect(payload).toMatchObject({ enabled: true, where: { draft: true }, do: { auto_answer_review: true } });
  });

  it('untouched fields take the latest saved values; arrays are compared by value', () => {
    const base = rule({ repos: ['shop'], where: { authors: ['alice'], draft: false, base: ['main'] } });
    const draft = { ...structuredClone(base), where: { ...structuredClone(base.where), authors: ['alice', 'bob'] } };   // new array objects, same repos/base
    const latest = rule({ enabled: true, repos: ['shop', 'blog'], where: { authors: ['carol'], draft: true, base: ['dev'] }, limit: { per_tick: 5 } });
    expect(mergeAutomation(base, draft, latest)).toEqual({
      ...latest,
      where: { authors: ['alice', 'bob'], draft: true, base: ['dev'] },
    });
  });

  it('a missing auto_answer_review counts as false, not as a change', () => {
    const base = rule();
    const draft = { ...base, do: { ...base.do, auto_answer_review: undefined as unknown as boolean } };
    expect(mergeAutomation(base, draft, rule({ do: { ...base.do, auto_answer_review: true } })).do.auto_answer_review).toBe(true);
  });

  it('documents the bug: the old Save sent the snapshot and reverted the table toggle', () => {
    expect(flow(oldSave, rule({ enabled: false }), untouched, toggle).payload.enabled).toBe(false);
    expect(flow(oldSave, rule({ enabled: true }), untouched, toggle).payload.enabled).toBe(true);
  });
});
