import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import type { Task } from '@sdlc/shared';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { makeRemoteRepo, sh, testApp, tmpDir } from '../helpers.js';
import { tasksRoutes } from '../../server/src/http/routes/tasks.js';

const PASS = { verdict: 'pass', summary: 'ok', commands: [], tests_added: [], failures: [], notes: '' };
const FINDING = { verdict: 'request_changes', summary: 'one thing', findings: [{ severity: 'should_fix', title: 'Wrong second line', description: 'two should be 2', file: 'feature.txt', line: 2 }] };

/** implement writes a file, test passes: enough for the quick pipeline to reach its `pr` phase. */
const workRunner = () => new FakeRunner((spec) => ({
  act: () => {
    const p = spec.prompt;
    if (p.includes('Phase: test')) return { structured: PASS };
    if (p.includes('Phase: review')) return { structured: { verdict: 'approve', summary: 'ok', findings: [] } };
    if (p.includes('Phase: QA')) return { structured: { verdict: 'skipped', summary: 'n/a', checks: [], issues: [] } };
    if (p.includes('Phase: self_check') || p.includes('Phase: clarify')) return { text: 'ok' };
    fs.writeFileSync(path.join(spec.cwd, `${path.basename(spec.cwd)}.txt`), 'work\n');
    return { text: 'done' };
  },
}));

/** A branch pushed to the remote with a pull request somebody else opened. */
function someonesPr(repo: string, gh: FakeGitHub, author: string, branch = 'feature'): number {
  sh(repo, ['checkout', '-q', '-b', branch]);
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'one\ntwo\nthree\n');
  sh(repo, ['add', '-A']); sh(repo, ['commit', '-q', '-m', `${branch}: work`]);
  sh(repo, ['push', '-q', 'origin', branch]);
  sh(repo, ['checkout', '-q', 'main']); sh(repo, ['branch', '-q', '-D', branch]);
  return gh.openPr(branch, 'main', 'Add the feature', 'Adds feature.txt.', author);
}

function setup(prefix: string, runner: FakeRunner = workRunner()) {
  const dir = tmpDir(prefix);
  const { repo, bare } = makeRemoteRepo(dir);
  const gh = new FakeGitHub(bare);
  const app = testApp(dir, runner, {}, gh);
  const hono = new Hono().route('/api', tasksRoutes(app));
  const detail = async (id: string) => await (await hono.request(`/api/tasks/${id}`)).json() as { task: Task; children: { id: string; prAuthor: string | null }[] };
  return { dir, repo, bare, gh, app, hono, detail };
}

describe('the pull request author is stored on the task', () => {
  it('a reviewer task on somebody else\'s pull request stores the author, and GET task returns it', async () => {
    const { repo, gh, app, hono, detail } = setup('sdlc-pr-author-review-', new FakeRunner(() => ({ act: () => ({ structured: FINDING }) })));
    const n = someonesPr(repo, gh, 'alice');
    const task = await app.engine.createTask({ repoPath: repo, pipeline: 'review-pr', prNumber: n });
    expect(task.prAuthor).toBe('alice');
    expect(app.store.getTask(task.id)!.prAuthor).toBe('alice');

    // the review pass and its checkpoint do not lose it
    await app.engine.advance(task.id);
    expect(app.store.getTask(task.id)!.prAuthor).toBe('alice');
    const res = await hono.request(`/api/tasks/${task.id}`);
    expect(res.status).toBe(200);
    expect((await detail(task.id)).task).toMatchObject({ prNumber: n, prAuthor: 'alice' });
  });

  it('a pull request sdlc opens in the git phase gets the account it was opened with', async () => {
    const { repo, gh, app, detail } = setup('sdlc-pr-author-git-');
    const t = await app.engine.createTask({ prompt: 'add a flag', repoPath: repo, pipeline: 'quick', baseRemote: 'origin', startAt: 'implement', stopAfter: 'pr' });
    await app.engine.advance(t.id);
    const after = app.store.getTask(t.id)!;
    expect(after.status).toBe('pr_open');
    expect(after.prNumber).toBe(1);
    expect(gh.prs.get(1)!.author).toEqual({ login: 'tester' });
    expect(after.prAuthor).toBe('tester');
    expect((await detail(t.id)).task.prAuthor).toBe('tester');
  });

  it('a failed lookup right after the PR is opened does not fail the phase: the author stays unknown', async () => {
    const { repo, gh, app } = setup('sdlc-pr-author-git-flaky-');
    gh.failPrView.add(1);                                 // the PR this task opens
    const t = await app.engine.createTask({ prompt: 'add a flag', repoPath: repo, pipeline: 'quick', baseRemote: 'origin', startAt: 'implement', stopAfter: 'pr' });
    await app.engine.advance(t.id);
    const after = app.store.getTask(t.id)!;
    expect(after).toMatchObject({ status: 'pr_open', prNumber: 1, prAuthor: null });
    expect(app.store.phaseRunsForTask(t.id).find((p) => p.phaseName === 'pr')!.status).toBe('succeeded');

    // the next sync fills it in once GitHub answers again
    gh.failPrView.delete(1);
    await app.engine.syncTasks();
    expect(app.store.getTask(t.id)!.prAuthor).toBe('tester');
  });

  it('Create PR stores the author, and the parent\'s children list carries it', async () => {
    const { repo, gh, app, detail } = setup('sdlc-pr-author-create-');
    const a = await app.engine.createTask({ prompt: 'task a', repoPath: repo, pipeline: 'auto', baseRemote: 'origin', baseBranch: 'main' });
    await app.engine.advance(a.id);
    expect(app.store.getTask(a.id)!.status).toBe('succeeded');
    const opened = await app.engine.createPrForTask(a.id);
    expect(opened).toMatchObject({ status: 'pr_open', prAuthor: 'tester' });

    // a task stacked on a's (now pushed) branch
    const b = await app.engine.createTask({ prompt: 'task b', repoPath: repo, pipeline: 'auto', baseRemote: 'origin', baseBranch: opened.branch });
    await app.engine.advance(b.id);

    // flaky GitHub on Create PR: the PR is still opened, the author is simply not known yet
    gh.failPrView.add(2);
    const openedB = await app.engine.createPrForTask(b.id);
    expect(openedB).toMatchObject({ status: 'pr_open', prNumber: 2, prAuthor: null });

    const children = (await detail(a.id)).children;
    expect(children).toEqual([expect.objectContaining({ id: b.id, prAuthor: null })]);
    gh.failPrView.delete(2);
    await app.engine.syncTasks();
    expect((await detail(a.id)).children).toEqual([expect.objectContaining({ id: b.id, prAuthor: 'tester' })]);
  });

  it('sync backfills a task stored before the author was known, without reporting it as a change', async () => {
    const { repo, gh, app, detail } = setup('sdlc-pr-author-sync-', new FakeRunner(() => ({ act: () => ({ structured: FINDING }) })));
    const n = someonesPr(repo, gh, 'bob');
    const task = await app.engine.createTask({ repoPath: repo, pipeline: 'review-pr', prNumber: n, startAt: 'end' });
    const old = app.store.getTask(task.id)!;
    old.prAuthor = null; app.store.updateTask(old);      // a task created before pr_author existed
    expect((await detail(task.id)).task.prAuthor).toBeNull();

    const r = await app.engine.syncTasks();
    expect(r.errors).toEqual([]);
    expect(r.changes).toEqual([]);
    expect(app.store.getTask(task.id)).toMatchObject({ status: 'pr_open', prAuthor: 'bob' });
    // an open dashboard hears about it
    const updated = app.events.replay(0, task.id).filter((e) => e.type === 'task.updated').map((e) => e.payload as { task: Task; change: string });
    expect(updated.at(-1)).toMatchObject({ change: 'PR author @bob', task: { prAuthor: 'bob' } });

    // nothing to write (or announce) on the next pass
    await app.engine.syncTasks();
    expect(app.events.replay(0, task.id).filter((e) => e.type === 'task.updated')).toHaveLength(updated.length);
  });

  it('sync records the author on a pull request that is merged in the same pass', async () => {
    const { repo, gh, app } = setup('sdlc-pr-author-sync-merged-', new FakeRunner(() => ({ act: () => ({ structured: FINDING }) })));
    const n = someonesPr(repo, gh, 'carol');
    const task = await app.engine.createTask({ repoPath: repo, pipeline: 'review-pr', prNumber: n, startAt: 'end' });
    const old = app.store.getTask(task.id)!;
    old.prAuthor = null; app.store.updateTask(old);
    gh.prs.get(n)!.state = 'MERGED';
    await app.engine.syncTasks();
    expect(app.store.getTask(task.id)).toMatchObject({ status: 'merged', prAuthor: 'carol' });
  });
});
