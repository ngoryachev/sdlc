import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { HilRequest, SdlcEvent } from '@sdlc/shared';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { makeRemoteRepo, testApp, tmpDir } from '../helpers.js';

/**
 * PR feedback is remembered by comment id: whatever the human answers on a `pr_feedback` request (fix all, fix some,
 * skip), the comments it showed never open another one, and only genuinely new comments do, whatever their position.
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
async function authorTask(prefix: string, overrides: Record<string, unknown> = {}) {
  const dir = tmpDir(prefix);
  const { repo, bare } = makeRemoteRepo(dir);
  const gh = new FakeGitHub(bare);
  const prompts: string[] = [];
  // the repo is worked on as "tester": that account's comments are sdlc's own, never feedback
  const app = testApp(dir, fileRunner(prompts), { repos: [{ name: 'r', path: repo, gh_user: 'tester' }], ...overrides }, gh);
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

describe('pr_feedback remembers handled comments by id', () => {
  it('skip: the same comments, including a single COMMENTED review with a body, never come back', async () => {
    const ctx = await authorTask('sdlc-fbseen-skip-');
    const review = ctx.gh.comment(ctx.n, { id: 'review:PRR_kwDOabc', body: 'LGTM, nice work', reviewState: 'COMMENTED' });
    const c = ctx.gh.comment(ctx.n, { body: 'maybe rename foo' });
    const r = await ctx.app.engine.pollPrFeedback(ctx.id);
    expect(r.new).toBe(2);
    expect(idsOf(ctx.app.store.getHil(r.hilId!)!)).toEqual([review, c]);

    await ctx.app.engine.respondHil(r.hilId!, { decision: 'skip' }, 'web');
    expect(task(ctx)).toMatchObject({ status: 'pr_open', prFeedbackSeen: [review, c] });
    await expectQuiet(ctx);
    await expectQuiet(ctx);
    expect(ctx.prompts).toEqual([]);
  });

  it('approve with some comments skipped: only the picked ones are worked on, and none comes back', async () => {
    const ctx = await authorTask('sdlc-fbseen-partial-');
    const fix = ctx.gh.comment(ctx.n, { body: 'Please rename two to 2' });
    const skip = ctx.gh.comment(ctx.n, { body: 'Also rewrite everything in Rust' });
    const r = await ctx.app.engine.pollPrFeedback(ctx.id);
    expect(r.new).toBe(2);

    await ctx.app.engine.respondHil(r.hilId!, { decision: 'approve', comments: { [skip]: 'skip' } }, 'web');
    expect(task(ctx).prFeedbackSeen).toEqual([fix, skip]);
    await ctx.app.engine.advance(ctx.id);
    await ctx.app.engine.settled(ctx.id);
    const implement = ctx.prompts.find((p) => p.includes('Reviewers left comments'));
    expect(implement).toContain('Please rename two to 2');
    expect(implement).not.toContain('Rust');
    expect(task(ctx).status).toBe('pr_open');
    expect(task(ctx).prFeedbackSeen).toEqual([fix, skip]);   // the implement round does not lose the set
    await expectQuiet(ctx);
  });

  it('approve with every comment skipped, and a new comment afterwards opens a request with only that comment', async () => {
    const ctx = await authorTask('sdlc-fbseen-new-');
    const a = ctx.gh.comment(ctx.n, { body: 'first' });
    const b = ctx.gh.comment(ctx.n, { body: 'second' });
    const r = await ctx.app.engine.pollPrFeedback(ctx.id);
    await ctx.app.engine.respondHil(r.hilId!, { decision: 'approve', comments: { [a]: 'skip', [b]: 'skip' } }, 'web');
    expect(task(ctx).status).toBe('pr_open');
    await expectQuiet(ctx);

    const c = ctx.gh.comment(ctx.n, { body: 'one more thing' });
    expect((await ctx.app.engine.syncTasks()).changes.map((x) => x.change)).toEqual(['1 new PR comment(s) → HIL']);
    expect(idsOf(openFeedback(ctx))).toEqual([c]);
  });

  it('a deleted handled comment and a new inline comment sorted before old ones: nothing old comes back, the new one is not lost', async () => {
    const ctx = await authorTask('sdlc-fbseen-reorder-');
    const a = ctx.gh.comment(ctx.n, { body: 'comment A' });
    const b = ctx.gh.comment(ctx.n, { body: 'comment B' });
    const r = await ctx.app.engine.pollPrFeedback(ctx.id);
    await ctx.app.engine.respondHil(r.hilId!, { decision: 'skip' }, 'web');

    // A is deleted on GitHub; an inline comment of a review submitted just now carries an earlier createdAt than B,
    // so GitHub's createdAt-sorted list has it in the middle
    ctx.gh.removeComment(ctx.n, a);
    const createdBeforeB = new Date(Date.parse(ctx.gh.feedback.get(ctx.n)!.find((x) => x.id === b)!.createdAt) - 1000).toISOString();
    const c = ctx.gh.comment(ctx.n, { id: 'inline:99', body: 'nit: typo here', path: 'README.md', line: 1, createdAt: createdBeforeB });
    const list = ctx.gh.feedback.get(ctx.n)!;
    list.sort((x, y) => x.createdAt.localeCompare(y.createdAt));
    expect(list.map((x) => x.id)).toEqual([c, b]);

    const again = await ctx.app.engine.pollPrFeedback(ctx.id);
    expect(again.new).toBe(1);
    expect(idsOf(ctx.app.store.getHil(again.hilId!)!)).toEqual([c]);
    await ctx.app.engine.respondHil(again.hilId!, { decision: 'skip' }, 'web');
    expect(task(ctx).prFeedbackSeen).toEqual([a, b, c]);
    await expectQuiet(ctx);
  });

  it('what is not feedback (sdlc\'s own, empty, non-collaborators) opens nothing, is remembered, and is not warned about twice', async () => {
    const ctx = await authorTask('sdlc-fbseen-filtered-', { pr_feedback_from: 'collaborators' });
    const own = ctx.gh.comment(ctx.n, { body: 'QA report', author: 'tester' });   // the account sdlc works with
    const empty = ctx.gh.comment(ctx.n, { body: '   ', reviewState: 'APPROVED' });
    const stranger = ctx.gh.comment(ctx.n, { body: 'drive-by', author: 'mallory', association: 'NONE' });
    await expectQuiet(ctx);
    expect(task(ctx).prFeedbackSeen).toEqual([own, empty, stranger]);
    expect(ctx.warnings.filter((w) => w.includes('non-collaborators'))).toHaveLength(1);
    await expectQuiet(ctx);
    expect(ctx.warnings.filter((w) => w.includes('non-collaborators'))).toHaveLength(1);

    const real = ctx.gh.comment(ctx.n, { body: 'please add a test' });
    const r = await ctx.app.engine.pollPrFeedback(ctx.id);
    expect(idsOf(ctx.app.store.getHil(r.hilId!)!)).toEqual([real]);
  });

  it('legacy cursor found: comments up to it count as handled, only later ones open a request, the cursor is cleared', async () => {
    const ctx = await authorTask('sdlc-fbseen-legacy-');
    const [a, b, c] = ['one', 'two', 'three'].map((body) => ctx.gh.comment(ctx.n, { body }));
    const old = task(ctx); old.prFeedbackCursor = b!; old.prFeedbackSeen = []; ctx.app.store.updateTask(old);   // a task from before the seen set

    const r = await ctx.app.engine.pollPrFeedback(ctx.id);
    expect(r.new).toBe(1);
    expect(idsOf(ctx.app.store.getHil(r.hilId!)!)).toEqual([c]);
    expect(task(ctx)).toMatchObject({ prFeedbackCursor: null, prFeedbackSeen: [a, b] });
    expect(ctx.warnings.filter((w) => w.includes('legacy cursor'))).toEqual([]);
    await ctx.app.engine.respondHil(r.hilId!, { decision: 'skip' }, 'web');
    expect(task(ctx)).toMatchObject({ prFeedbackCursor: null, prFeedbackSeen: [a, b, c] });
    await expectQuiet(ctx);
  });

  it('legacy cursor not found: everything there is counts as handled, with a warning, and nothing opens', async () => {
    const ctx = await authorTask('sdlc-fbseen-legacy-gone-');
    const ids = ['one', 'two'].map((body) => ctx.gh.comment(ctx.n, { body }));
    const old = task(ctx); old.prFeedbackCursor = 'comment:deleted'; old.prFeedbackSeen = []; ctx.app.store.updateTask(old);

    await expectQuiet(ctx);
    expect(task(ctx)).toMatchObject({ prFeedbackCursor: null, prFeedbackSeen: ids });
    expect(ctx.warnings.filter((w) => w.includes('legacy cursor'))).toEqual(['pr feedback: legacy cursor comment:deleted not found; marked 2 existing comment(s) as seen']);

    const fresh = ctx.gh.comment(ctx.n, { body: 'after the upgrade' });
    const r = await ctx.app.engine.pollPrFeedback(ctx.id);
    expect(idsOf(ctx.app.store.getHil(r.hilId!)!)).toEqual([fresh]);
    expect(ctx.warnings.filter((w) => w.includes('legacy cursor'))).toHaveLength(1);
  });
});
