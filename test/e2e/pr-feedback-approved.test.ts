import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { HilRequest, SdlcEvent } from '@sdlc/shared';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { makeRemoteRepo, testApp, tmpDir } from '../helpers.js';

/**
 * The body of an APPROVED review is a sign-off, not PR feedback: it never opens a `pr_feedback` request and is
 * remembered as handled. Inline comments (even inside an APPROVED review), plain PR comments, and the bodies of
 * CHANGES_REQUESTED and COMMENTED reviews still open one.
 */

/** Writes a file per run so every implement round has something to commit; records every prompt. */
const fileRunner = (prompts: string[]) => new FakeRunner((spec) => ({
  act: () => {
    prompts.push(spec.prompt);
    if (spec.prompt.includes('Phase: test')) return { structured: { verdict: 'skipped', summary: 'n/a', commands: [], tests_added: [], failures: [], notes: '' } };
    if (spec.prompt.includes('Phase: review')) return { structured: { verdict: 'approve', summary: 'ok', findings: [] } };
    if (spec.prompt.includes('Phase: QA')) return { structured: { verdict: 'skipped', summary: 'n/a', checks: [], issues: [] } };
    if (spec.prompt.includes('Phase: self_check') || spec.prompt.includes('Phase: clarify')) return { text: 'ok' };
    fs.writeFileSync(path.join(spec.cwd, `${path.basename(spec.cwd)}.txt`), `work ${prompts.length}\n`);
    return { text: 'done' };
  },
}));

/** An author task with its pull request open (#1), idle in `pr_open`. */
async function authorTask(prefix: string) {
  const dir = tmpDir(prefix);
  const { repo, bare } = makeRemoteRepo(dir);
  const gh = new FakeGitHub(bare);
  const prompts: string[] = [];
  const app = testApp(dir, fileRunner(prompts), { repos: [{ name: 'r', path: repo, gh_user: 'tester' }] }, gh);
  const t = await app.engine.createTask({ prompt: 'do the work', repoPath: repo, pipeline: 'auto', baseRemote: 'origin', baseBranch: 'main' });
  await app.engine.advance(t.id);
  await app.engine.settled(t.id);
  const task = await app.engine.createPrForTask(t.id, { title: 'The work' });
  expect([task.status, task.prNumber]).toEqual(['pr_open', 1]);
  const warnings: string[] = [];
  app.events.on((e: SdlcEvent) => { if (e.type === 'engine.warning') warnings.push((e.payload as { message: string }).message); });
  prompts.length = 0;
  return { gh, app, prompts, warnings, id: t.id, n: task.prNumber! };
}

type Ctx = Awaited<ReturnType<typeof authorTask>>;
const openFeedback = (ctx: Ctx): HilRequest | undefined => ctx.app.store.openHilForTask(ctx.id).find((h) => h.kind === 'pr_feedback');
const idsOf = (h: HilRequest | undefined) => (h?.payload.kind === 'pr_feedback' ? h.payload.comments.map((c) => c.id) : []);
const task = (ctx: Ctx) => ctx.app.store.getTask(ctx.id)!;

/** Poll and sync again, as the periodic PR sync would: neither opens a request. */
async function expectQuiet(ctx: Ctx) {
  expect(await ctx.app.engine.pollPrFeedback(ctx.id)).toEqual({ new: 0, state: 'OPEN' });
  expect((await ctx.app.engine.syncTasks()).changes).toEqual([]);
  expect(openFeedback(ctx)).toBeUndefined();
  expect(task(ctx).status).toBe('pr_open');
}

describe('pr_feedback ignores the body of an APPROVED review', () => {
  it('an APPROVED review with a body alone opens nothing and is remembered as handled', async () => {
    const ctx = await authorTask('sdlc-fbapproved-alone-');
    const review = ctx.gh.comment(ctx.n, { id: 'review:PRR_approved', body: 'LGTM, nice work', reviewState: 'APPROVED' });
    await expectQuiet(ctx);
    expect(task(ctx).prFeedbackSeen).toEqual([review]);
    await expectQuiet(ctx);
    expect(ctx.prompts).toEqual([]);
  });

  it('an inline comment inside an APPROVED review still opens a request, with only the inline comment', async () => {
    const ctx = await authorTask('sdlc-fbapproved-inline-');
    const review = ctx.gh.comment(ctx.n, { id: 'review:PRR_approved', body: 'Approved, one nit', reviewState: 'APPROVED' });
    const inline = ctx.gh.comment(ctx.n, { id: 'inline:1', body: 'nit: rename this', path: 'src/a.ts', line: 3 });
    const r = await ctx.app.engine.pollPrFeedback(ctx.id);
    expect(r.new).toBe(1);
    const hil = ctx.app.store.getHil(r.hilId!)!;
    expect(idsOf(hil)).toEqual([inline]);
    expect(hil.payload.kind === 'pr_feedback' && hil.payload.comments[0]).toMatchObject({ path: 'src/a.ts', line: 3, body: 'nit: rename this' });
    expect(task(ctx)).toMatchObject({ status: 'waiting_hil', prFeedbackSeen: [review] });
  });

  it('a plain PR comment next to an APPROVED review still opens a request, with only that comment', async () => {
    const ctx = await authorTask('sdlc-fbapproved-plain-');
    const review = ctx.gh.comment(ctx.n, { id: 'review:PRR_approved', body: 'LGTM', reviewState: 'APPROVED' });
    const c = ctx.gh.comment(ctx.n, { body: 'please also update the README' });
    expect(c.startsWith('comment:')).toBe(true);
    const r = await ctx.app.engine.pollPrFeedback(ctx.id);
    expect(r.new).toBe(1);
    expect(idsOf(ctx.app.store.getHil(r.hilId!)!)).toEqual([c]);
    expect(task(ctx).prFeedbackSeen).toEqual([review]);
  });

  it('CHANGES_REQUESTED and COMMENTED reviews with a body still open a request', async () => {
    for (const reviewState of ['CHANGES_REQUESTED', 'COMMENTED']) {
      const ctx = await authorTask(`sdlc-fbapproved-${reviewState.toLowerCase()}-`);
      const review = ctx.gh.comment(ctx.n, { id: `review:PRR_${reviewState}`, body: 'please handle the error case', reviewState });
      const r = await ctx.app.engine.pollPrFeedback(ctx.id);
      expect(r.new).toBe(1);
      const hil = ctx.app.store.getHil(r.hilId!)!;
      expect(idsOf(hil)).toEqual([review]);
      expect(hil.payload.kind === 'pr_feedback' && hil.payload.comments[0]?.reviewState).toBe(reviewState);
      expect(task(ctx).status).toBe('waiting_hil');
    }
  });
});

describe('pr_feedback APPROVED filter: edge cases', () => {
  it('an APPROVED review from a non-collaborator is dropped silently, without a non-collaborator warning', async () => {
    const ctx = await authorTask('sdlc-fbapproved-outsider-');
    const review = ctx.gh.comment(ctx.n, { id: 'review:PRR_outsider', body: 'LGTM', reviewState: 'APPROVED', author: 'mallory', association: 'NONE' });
    await expectQuiet(ctx);
    expect(task(ctx).prFeedbackSeen).toEqual([review]);
    expect(ctx.warnings).toEqual([]);
  });

  it('APPROVED next to CHANGES_REQUESTED: only the CHANGES_REQUESTED review opens the request', async () => {
    const ctx = await authorTask('sdlc-fbapproved-mixed-');
    const approved = ctx.gh.comment(ctx.n, { id: 'review:PRR_a', body: 'looks good to me', reviewState: 'APPROVED', author: 'bob' });
    const changes = ctx.gh.comment(ctx.n, { id: 'review:PRR_c', body: 'please handle the null case', reviewState: 'CHANGES_REQUESTED' });
    const r = await ctx.app.engine.pollPrFeedback(ctx.id);
    expect(r.new).toBe(1);
    expect(idsOf(ctx.app.store.getHil(r.hilId!)!)).toEqual([changes]);
    expect(task(ctx).prFeedbackSeen).toEqual([approved]);
  });

  it('an APPROVED review posted after a skipped request does not reopen anything', async () => {
    const ctx = await authorTask('sdlc-fbapproved-after-');
    const c = ctx.gh.comment(ctx.n, { body: 'nit: typo in the title' });
    const r = await ctx.app.engine.pollPrFeedback(ctx.id);
    expect(r.new).toBe(1);
    await ctx.app.engine.respondHil(r.hilId!, { decision: 'skip' }, 'web');
    await ctx.app.engine.settled(ctx.id);
    expect(task(ctx).status).toBe('pr_open');
    const review = ctx.gh.comment(ctx.n, { id: 'review:PRR_late', body: 'Approving, thanks', reviewState: 'APPROVED' });
    await expectQuiet(ctx);
    expect(task(ctx).prFeedbackSeen).toEqual([c, review]);
  });

  it('a non-review item that happens to carry reviewState APPROVED is not filtered (the rule keys on review: ids)', async () => {
    const ctx = await authorTask('sdlc-fbapproved-prefix-');
    const inline = ctx.gh.comment(ctx.n, { id: 'inline:7', body: 'rename this', path: 'a.ts', line: 1, reviewState: 'APPROVED' });
    const r = await ctx.app.engine.pollPrFeedback(ctx.id);
    expect(r.new).toBe(1);
    expect(idsOf(ctx.app.store.getHil(r.hilId!)!)).toEqual([inline]);
  });

  it('an APPROVED review with a whitespace-only body is dropped like an empty one', async () => {
    const ctx = await authorTask('sdlc-fbapproved-blank-');
    const review = ctx.gh.comment(ctx.n, { id: 'review:PRR_blank', body: '  \n ', reviewState: 'APPROVED' });
    await expectQuiet(ctx);
    expect(task(ctx).prFeedbackSeen).toEqual([review]);
  });
});
