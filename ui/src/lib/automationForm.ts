import type { Automation } from './api.js';

const same = (a: unknown, b: unknown): boolean =>
  Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x, i) => x === b[i]) : a === b;

/** `latest`'s value unless the form changed the field (`draft` differs from `base`); then the form's value. */
const pick = <T>(base: T, draft: T, latest: T): T => (same(base, draft) ? latest : draft);

/**
 * Field-level three-way merge for the automation form. `base` is the saved rule the form last synced with, `draft` is
 * what the form shows, `latest` is the rule as saved now (it may have changed outside the form, e.g. by the table's
 * on/off toggle). A field the form changed keeps the form's value; every other field takes the latest saved value, so
 * a stale snapshot never overwrites a change made elsewhere. The name comes from `latest`: it cannot change.
 */
export function mergeAutomation(base: Automation, draft: Automation, latest: Automation): Automation {
  const m = <T>(f: (r: Automation) => T): T => pick(f(base), f(draft), f(latest));
  return {
    name: latest.name,
    enabled: m((r) => r.enabled),
    on: m((r) => r.on),
    repos: m((r) => r.repos),
    where: { authors: m((r) => r.where.authors), draft: m((r) => r.where.draft), base: m((r) => r.where.base) },
    do: { pipeline: m((r) => r.do.pipeline), review_mode: m((r) => r.do.review_mode), auto_answer_review: m((r) => !!r.do.auto_answer_review) },
    limit: { per_tick: m((r) => r.limit.per_tick) },
  };
}
