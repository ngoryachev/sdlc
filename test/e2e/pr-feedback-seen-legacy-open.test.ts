import { describe, it, expect } from 'vitest';
import type { HilRequest } from '@sdlc/shared';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { makeRemoteRepo, testApp, tmpDir } from '../helpers.js';

/**
 * Upgrade-time edge of the legacy cursor migration: a task from before `prFeedbackSeen` that has a pr_feedback request
 * OPEN when the new code is deployed (the reported symptom keeps one open almost all the time). Old code opened that
 * request with only the comments after the cursor; answering it now must not make the comments up to the cursor
 * (handled before the upgrade) come back.
 */
async function legacyTaskWithOpenRequest(prefix: string) {
  const dir = tmpDir(prefix);
  const { repo, bare } = makeRemoteRepo(dir);
  const gh = new FakeGitHub(bare);
  const runner = new FakeRunner((spec) => ({
    act: () => {
      if (spec.prompt.includes('Phase: test')) return { structured: { verdict: 'skipped', summary: 'n/a', commands: [], tests_added: [], failures: [], notes: '' } };
      if (spec.prompt.includes('Phase: review')) return { structured: { verdict: 'approve', summary: 'ok', findings: [] } };
      if (spec.prompt.includes('Phase: QA')) return { structured: { verdict: 'skipped', summary: 'n/a', checks: [], issues: [] } };
      return { text: 'ok' };
    },
  }));
  const app = testApp(dir, runner, { repos: [{ name: 'r', path: repo, gh_user: 'tester' }] }, gh);
  const t = await app.engine.createTask({ prompt: 'do the work', repoPath: repo, pipeline: 'auto', baseRemote: 'origin', baseBranch: 'main' });
  await app.engine.advance(t.id);
  await app.engine.settled(t.id);
  const created = await app.engine.createPrForTask(t.id, { title: 'The work' });
  expect(created.status).toBe('pr_open');
  const n = created.prNumber!;
  const a = gh.comment(n, { body: 'handled before the upgrade (approved and fixed back then)' });
  const b = gh.comment(n, { body: 'shown in the request that is open at upgrade time' });

  // Reproduce the state old code left behind: cursor = a, request open with only [b], no seen set yet.
  const r = await app.engine.pollPrFeedback(t.id);
  const hil = app.store.getHil(r.hilId!)! as HilRequest;
  if (hil.payload.kind !== 'pr_feedback') throw new Error('unexpected payload');
  hil.payload.comments = hil.payload.comments.filter((c) => c.id === b);
  app.store.updateHil(hil);
  const task = app.store.getTask(t.id)!;
  task.prFeedbackCursor = a; task.prFeedbackSeen = [];
  app.store.updateTask(task);
  return { app, gh, id: t.id, hilId: hil.id, a, b };
}

describe('legacy cursor + pr_feedback request open at upgrade time', () => {
  it('skip: comments up to the legacy cursor do not come back', async () => {
    const { app, id, hilId } = await legacyTaskWithOpenRequest('sdlc-fbseen-legacy-open-skip-');
    await app.engine.respondHil(hilId, { decision: 'skip' }, 'web');
    expect(app.store.getTask(id)!.status).toBe('pr_open');
    const again = await app.engine.pollPrFeedback(id);
    expect(again).toEqual({ new: 0, state: 'OPEN' });
  });

  it('approve with every comment skipped: comments up to the legacy cursor do not come back', async () => {
    const ctx = await legacyTaskWithOpenRequest('sdlc-fbseen-legacy-open-approve-');
    await ctx.app.engine.respondHil(ctx.hilId, { decision: 'approve', comments: { [ctx.b]: 'skip' } }, 'web');
    expect(ctx.app.store.getTask(ctx.id)!.status).toBe('pr_open');
    const again = await ctx.app.engine.pollPrFeedback(ctx.id);
    expect(again).toEqual({ new: 0, state: 'OPEN' });
  });
});
