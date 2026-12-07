import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { SdlcEvent } from '@sdlc/shared';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { localHas, makeRemoteRepo, sh, testApp, tmpDir } from '../helpers.js';

/**
 * Automatic worktree cleanup (`cleanup: on_pr|on_approve`) removes a worktree only when the task really ends: Abort,
 * PR merged, PR closed on GitHub. A task idle with its PR open keeps the worktree (and the untracked `.sdlc/plan.md`
 * in it) so that a PR feedback round still sees the plan; a task ready to land keeps it too.
 */

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PLAN = '# Plan\n\nMARKER-plan-7f3a: rename two to 2\n';

/** Plan writes `.sdlc/plan.md`; every implement round writes a file so it has something to commit; records prompts. */
const planRunner = (prompts: string[]) => new FakeRunner((spec) => ({
  act: () => {
    const p = spec.prompt;
    prompts.push(p);
    if (p.includes('Phase: plan')) { fs.mkdirSync(path.join(spec.cwd, '.sdlc'), { recursive: true }); fs.writeFileSync(path.join(spec.cwd, '.sdlc/plan.md'), PLAN); return { text: 'planned' }; }
    if (p.includes('Phase: test')) return { structured: { verdict: 'skipped', summary: 'n/a', commands: [], tests_added: [], failures: [], notes: '' } };
    if (p.includes('Phase: review')) return { structured: { verdict: 'approve', summary: 'ok', findings: [] } };
    if (p.includes('Phase: QA')) return { structured: { verdict: 'skipped', summary: 'n/a', checks: [], issues: [] } };
    if (p.includes('Phase: self_check') || p.includes('Phase: clarify')) return { text: 'ok' };
    fs.writeFileSync(path.join(spec.cwd, 'work.txt'), `work ${prompts.length}\n`);
    return { text: 'done' };
  },
}));

/** A task of the standard pipeline from plan to pr: the plan is approved, the PR (#1) opens, the task idles in `pr_open`. */
async function prOpenTask(prefix: string, cleanup: string) {
  const dir = tmpDir(prefix);
  const { repo, bare } = makeRemoteRepo(dir);
  const gh = new FakeGitHub(bare);
  const prompts: string[] = [];
  const app = testApp(dir, planRunner(prompts), { cleanup, repos: [{ name: 'r', path: repo, gh_user: 'tester' }] }, gh);
  const events: SdlcEvent[] = [];
  app.events.on((e) => { if (e.type === 'task.worktree') events.push(e); });
  const t = await app.engine.createTask({ prompt: 'rename two', title: 'Rename two', repoPath: repo, pipeline: 'standard', startAt: 'plan', stopAfter: 'pr', baseRemote: 'origin', baseBranch: 'main' });
  await app.engine.advance(t.id);
  const hil = app.store.openHilForTask(t.id)[0]!;
  expect(hil.kind).toBe('approve_plan');
  await app.engine.respondHil(hil.id, { decision: 'approve' }, 'web');
  await app.engine.advance(t.id);
  await app.engine.settled(t.id);
  await tick(100);   // finishTask runs its cleanup in the background
  const task = app.store.getTask(t.id)!;
  expect([task.status, task.prNumber]).toEqual(['pr_open', 1]);
  // whatever the policy, the open PR keeps its worktree: what happens next starts from a worktree that is there
  expect(fs.existsSync(path.join(task.worktreePath, '.git'))).toBe(true);
  return { repo, bare, gh, app, prompts, events, task };
}

const worktreeEvents = (events: SdlcEvent[]) => events.map((e) => e.payload as { action: string; branchDeleted?: boolean });

describe('worktree cleanup keeps the worktree while the PR is open', () => {
  it.each(['on_pr', 'on_approve'])('cleanup %s: the worktree and the plan survive the PR, and a PR feedback round gets the plan', async (cleanup) => {
    const { gh, app, prompts, events, task } = await prOpenTask(`sdlc-wtkeep-${cleanup}-`, cleanup);
    expect(fs.existsSync(path.join(task.worktreePath, '.git'))).toBe(true);
    expect(fs.readFileSync(path.join(task.worktreePath, '.sdlc/plan.md'), 'utf8')).toBe(PLAN);
    expect(prompts.find((p) => p.includes('Phase: implement'))).toContain('MARKER-plan-7f3a');

    prompts.length = 0;
    gh.comment(1, { body: 'Please rename two to 2' });
    const r = await app.engine.pollPrFeedback(task.id);
    expect(r.new).toBe(1);
    await app.engine.respondHil(r.hilId!, { decision: 'approve' }, 'web');
    await app.engine.advance(task.id);
    await app.engine.settled(task.id);
    await tick(100);

    // implement is resumed with the comments only; the fresh phases after it render the plan from the worktree
    expect(prompts.find((p) => p.includes('Reviewers left comments'))).toContain('Please rename two to 2');
    const test = prompts.find((p) => p.includes('Phase: test'));
    expect(test).toContain('MARKER-plan-7f3a');
    expect(app.store.getTask(task.id)!.status).toBe('pr_open');
    expect(fs.readFileSync(path.join(task.worktreePath, '.sdlc/plan.md'), 'utf8')).toBe(PLAN);
    expect(worktreeEvents(events)).toEqual([]);   // never removed, never recreated
  });

  it('PR merged on GitHub: the worktree is removed', async () => {
    const { repo, gh, app, task } = await prOpenTask('sdlc-wtkeep-merged-', 'on_pr');
    await gh.prMerge(repo, 1, 'merge');
    const r = await app.engine.syncTasks();
    expect([r.errors, r.changes.map((c) => c.change)]).toEqual([[], ['merged (on GitHub)']]);
    expect(app.store.getTask(task.id)!.status).toBe('merged');
    expect(fs.existsSync(task.worktreePath)).toBe(false);
  });

  // closing on GitHub removes the worktree whatever the policy, as Close and a closed PR of a running task do
  it.each([
    ['sync', 'on_pr'], ['feedback poll', 'on_pr'], ['sync', 'never'], ['feedback poll', 'never'],
  ] as const)('PR of a pr_open task closed on GitHub, seen by %s (cleanup %s): closed, worktree removed, branch kept', async (via, cleanup) => {
    const { repo, gh, app, events, task } = await prOpenTask(`sdlc-wtkeep-closed-${cleanup}-`, cleanup);
    await gh.prClose(repo, 1);
    if (via === 'sync') {
      const r = await app.engine.syncTasks();
      expect([r.errors, r.changes.map((c) => c.change)]).toEqual([[], ['closed (on GitHub)']]);
    } else {
      expect(await app.engine.pollPrFeedback(task.id)).toEqual({ new: 0, state: 'CLOSED' });
    }
    expect(app.store.getTask(task.id)!.status).toBe('closed');
    expect(fs.existsSync(task.worktreePath)).toBe(false);
    expect(localHas(repo, task.branch)).toBe(true);
    expect(worktreeEvents(events)).toEqual([{ taskId: task.id, action: 'removed', branchDeleted: false }]);
    expect((await app.engine.syncTasks()).changes).toEqual([]);
  });
});

describe('worktree cleanup at the end of a pipeline', () => {
  it('cleanup on_pr: abort while running removes the worktree with its uncommitted work, the branch with commits stays', async () => {
    const dir = tmpDir('sdlc-wtabort-');
    const { repo } = makeRemoteRepo(dir);
    let release: (() => void) | null = null;
    const runner = new FakeRunner((spec) => ({
      act: async () => {
        if (spec.prompt.includes('Phase: implement')) { fs.writeFileSync(path.join(spec.cwd, 'done.txt'), 'committed\n'); return { text: 'done' }; }
        if (spec.prompt.includes('Phase: self_check')) return { text: 'ok' };
        // the test phase runs after commit_impl: leave uncommitted work and hang until aborted
        fs.writeFileSync(path.join(spec.cwd, 'uncommitted.txt'), 'wip\n');
        await new Promise<void>((r) => { release = r; });
        return { text: 'x' };
      },
    }));
    const app = testApp(dir, runner, { cleanup: 'on_pr' });
    const events: SdlcEvent[] = [];
    app.events.on((e) => { if (e.type === 'task.worktree') events.push(e); });
    const task = await app.engine.createTask({ prompt: 'x', repoPath: repo, pipeline: 'auto', baseRemote: 'origin', baseBranch: 'main' });
    void app.engine.advance(task.id);
    for (let i = 0; i < 50 && !release; i++) await tick(50);
    expect(release).not.toBeNull();
    expect(fs.existsSync(path.join(task.worktreePath, 'uncommitted.txt'))).toBe(true);
    expect(sh(task.worktreePath, ['status', '--porcelain'])).toContain('uncommitted.txt');

    const aborting = app.engine.abort(task.id);
    await tick(50); release!();
    await aborting; await app.engine.settled(task.id);
    await tick(300);
    const t = app.store.getTask(task.id)!;
    expect(t.status).toBe('aborted');
    expect(fs.existsSync(task.worktreePath)).toBe(false);
    expect(localHas(repo, t.branch)).toBe(true);
    expect(sh(repo, ['log', '--format=%s', `main..${t.branch}`]).split('\n')).toHaveLength(1);   // implement's commit
    expect(worktreeEvents(events)).toEqual([{ taskId: task.id, action: 'removed', branchDeleted: false }]);
  });

  it('cleanup on_pr: abort of an idle pr_open task removes its worktree', async () => {
    const { repo, app, task } = await prOpenTask('sdlc-wtabort-pr-', 'on_pr');
    await app.engine.abort(task.id);
    await tick(300);
    expect(app.store.getTask(task.id)!.status).toBe('aborted');
    expect(fs.existsSync(task.worktreePath)).toBe(false);
    expect(localHas(repo, task.branch)).toBe(true);
  });

  it('cleanup on_pr: a task finished without a PR (ready to land) keeps its worktree', async () => {
    const dir = tmpDir('sdlc-wtsucceeded-');
    const { repo } = makeRemoteRepo(dir);
    const app = testApp(dir, planRunner([]), { cleanup: 'on_pr' });
    const task = await app.engine.createTask({ prompt: 'x', repoPath: repo, pipeline: 'auto', baseRemote: 'origin', baseBranch: 'main' });
    await app.engine.advance(task.id);
    await app.engine.settled(task.id);
    await tick(300);
    expect(app.store.getTask(task.id)!.status).toBe('succeeded');
    expect(fs.existsSync(path.join(task.worktreePath, '.git'))).toBe(true);
  });
});

describe('worktree cleanup: edge cases around the policy', () => {
  it('cleanup on_pr: a failed task keeps its worktree', async () => {
    const dir = tmpDir('sdlc-wtfailed-');
    const { repo } = makeRemoteRepo(dir);
    const app = testApp(dir, new FakeRunner(() => ({ act: () => ({ apiError: 'API Error: 400 boom' }) })), { cleanup: 'on_pr' });
    const events: SdlcEvent[] = [];
    app.events.on((e) => { if (e.type === 'task.worktree') events.push(e); });
    const task = await app.engine.createTask({ prompt: 'x', repoPath: repo, pipeline: 'auto', baseRemote: 'origin', baseBranch: 'main' });
    await app.engine.advance(task.id);
    await app.engine.settled(task.id);
    await tick(300);
    expect(app.store.getTask(task.id)!.status).toBe('failed');
    expect(fs.existsSync(path.join(task.worktreePath, '.git'))).toBe(true);
    expect(worktreeEvents(events)).toEqual([]);
  });

  it('cleanup never: abort of an idle pr_open task keeps its worktree', async () => {
    const { app, events, task } = await prOpenTask('sdlc-wtabort-never-', 'never');
    await app.engine.abort(task.id);
    await tick(300);
    expect(app.store.getTask(task.id)!.status).toBe('aborted');
    expect(fs.existsSync(path.join(task.worktreePath, '.git'))).toBe(true);
    expect(fs.readFileSync(path.join(task.worktreePath, '.sdlc/plan.md'), 'utf8')).toBe(PLAN);
    expect(worktreeEvents(events)).toEqual([]);
  });

  it('cleanup on_pr: abort while a PR feedback checkpoint is open removes the worktree, the branch stays', async () => {
    const { repo, gh, app, events, task } = await prOpenTask('sdlc-wtabort-fb-', 'on_pr');
    gh.comment(1, { body: 'Please rename two to 2' });
    const r = await app.engine.pollPrFeedback(task.id);
    expect(r.new).toBe(1);
    expect(app.store.getTask(task.id)!.status).toBe('waiting_hil');
    await app.engine.abort(task.id);
    await tick(300);
    expect(app.store.getTask(task.id)!.status).toBe('aborted');
    expect(fs.existsSync(task.worktreePath)).toBe(false);
    expect(localHas(repo, task.branch)).toBe(true);
    expect(worktreeEvents(events)).toEqual([{ taskId: task.id, action: 'removed', branchDeleted: false }]);
  });

  it.each(['on_pr', 'never'])('cleanup %s: PR closed on GitHub while a PR feedback checkpoint is open: closed, worktree removed once, branch kept', async (cleanup) => {
    const { repo, gh, app, events, task } = await prOpenTask(`sdlc-wtclosed-fb-${cleanup}-`, cleanup);
    gh.comment(1, { body: 'Please rename two to 2' });
    const r = await app.engine.pollPrFeedback(task.id);
    expect(r.new).toBe(1);
    await gh.prClose(repo, 1);
    const s = await app.engine.syncTasks();
    expect([s.errors, s.changes.map((c) => c.change)]).toEqual([[], ['closed (on GitHub)']]);
    expect(app.store.getTask(task.id)!.status).toBe('closed');
    expect(app.store.openHilForTask(task.id)).toEqual([]);
    expect(fs.existsSync(task.worktreePath)).toBe(false);
    expect(localHas(repo, task.branch)).toBe(true);
    expect(worktreeEvents(events)).toEqual([{ taskId: task.id, action: 'removed', branchDeleted: false }]);
    expect((await app.engine.syncTasks()).changes).toEqual([]);
  });

  it('cleanup on_pr: a PR closed on GitHub whose worktree was already removed by hand emits no worktree event', async () => {
    const { repo, gh, app, events, task } = await prOpenTask('sdlc-wtclosed-gone-', 'on_pr');
    await app.engine.removeTaskWorktree(task.id);
    expect(fs.existsSync(task.worktreePath)).toBe(false);
    events.length = 0;
    await gh.prClose(repo, 1);
    expect(await app.engine.pollPrFeedback(task.id)).toEqual({ new: 0, state: 'CLOSED' });
    expect(app.store.getTask(task.id)!.status).toBe('closed');
    expect(localHas(repo, task.branch)).toBe(true);
    expect(worktreeEvents(events)).toEqual([]);
  });

  it('cleanup on_pr: PR merged on GitHub, seen by the feedback poll, removes the worktree and the local branch', async () => {
    const { repo, gh, app, events, task } = await prOpenTask('sdlc-wtmerged-br-', 'on_pr');
    await gh.prMerge(repo, 1, 'merge');
    expect(await app.engine.pollPrFeedback(task.id)).toEqual({ new: 0, state: 'MERGED' });
    expect(app.store.getTask(task.id)!.status).toBe('merged');
    expect(fs.existsSync(task.worktreePath)).toBe(false);
    expect(localHas(repo, task.branch)).toBe(false);
    expect(worktreeEvents(events)).toEqual([{ taskId: task.id, action: 'removed', branchDeleted: true }]);
  });
});
