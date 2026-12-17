import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { SdlcEvent, TaskStatus } from '@sdlc/shared';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { FakeDocker } from '../fakes/fake-docker.js';
import { makeRemoteRepo, makeRepo, testApp, tmpDir } from '../helpers.js';

/**
 * Docker compose stacks a phase agent started in a task worktree are stopped and removed (by container ID, volumes
 * kept) when the task ends: merged, closed, aborted, failed. `pr_open` and `succeeded` keep them. Containers are
 * matched by their compose working dir on a path boundary, so a sibling worktree (`t_abc` / `t_abcd`) and the same
 * project name elsewhere are never touched.
 */

/** What a phase agent's `docker compose up` leaves behind, plus the neighbours that must survive. */
function seed(docker: FakeDocker, wt: string, tag: string) {
  if (docker.containers.some((c) => c.id === `${tag}-db`) || docker.calls.length) return;
  docker.add(
    { id: `${tag}-db`, project: 'app', workingDir: wt },                         // compose file at the worktree root
    { id: `${tag}-redis`, project: 'app', workingDir: wt },
    { id: `${tag}-web`, project: 'app-docker', workingDir: path.join(wt, 'docker') },   // compose file in a subfolder
    { id: `${tag}-sibling`, project: 'app', workingDir: `${wt}d` },              // t_abc vs t_abcd
    { id: `${tag}-other-wt`, project: 'app-docker', workingDir: path.join(path.dirname(wt), 't_zzz', 'docker') },
    { id: `${tag}-outside`, project: 'app', workingDir: '/home/x/other' },        // outside .sdlc-worktrees
  );
  docker.networks.push({ id: 'net-app', project: 'app' }, { id: 'net-app-docker', project: 'app-docker' });
}

const OWN = (tag: string) => [`${tag}-db`, `${tag}-redis`, `${tag}-web`];
const KEPT = (tag: string) => [`${tag}-other-wt`, `${tag}-outside`, `${tag}-sibling`];

/** Every phase seeds the stacks in its cwd (the worktree); `fail` makes implement fail with an API error. */
const dockerRunner = (docker: FakeDocker, o: { failImplement?: boolean } = {}) => new FakeRunner((spec) => ({
  act: () => {
    const p = spec.prompt;
    if (fs.existsSync(path.join(spec.cwd, '.git'))) seed(docker, spec.cwd, 'c');
    if (p.includes('Phase: plan')) { fs.mkdirSync(path.join(spec.cwd, '.sdlc'), { recursive: true }); fs.writeFileSync(path.join(spec.cwd, '.sdlc/plan.md'), '# Plan\n'); return { text: 'planned' }; }
    if (p.includes('Phase: test')) return { structured: { verdict: 'skipped', summary: 'n/a', commands: [], tests_added: [], failures: [], notes: '' } };
    if (p.includes('Phase: review')) return { structured: { verdict: 'approve', summary: 'ok', findings: [] } };
    if (p.includes('Phase: QA')) return { structured: { verdict: 'skipped', summary: 'n/a', checks: [], issues: [] } };
    if (p.includes('Phase: self_check') || p.includes('Phase: clarify')) return { text: 'ok' };
    if (p.includes('Phase: implement')) {
      if (o.failImplement) return { apiError: 'API Error: 500 overloaded' };
      fs.writeFileSync(path.join(spec.cwd, 'work.txt'), 'work\n');
      return { text: 'done' };
    }
    return { text: 'ok' };
  },
}));

function setup(prefix: string, o: { failImplement?: boolean } = {}) {
  const dir = tmpDir(prefix);
  const { repo, bare } = makeRemoteRepo(dir);
  const gh = new FakeGitHub(bare);
  const docker = new FakeDocker();
  const app = testApp(dir, dockerRunner(docker, o), { repos: [{ name: 'r', path: repo, gh_user: 'tester' }] }, gh, docker);
  const events: SdlcEvent[] = [];
  app.events.on((e) => { if (e.type === 'task.docker' || e.type === 'engine.warning') events.push(e); });
  const status = (id: string) => app.store.getTask(id)!.status;
  /** auto pipeline to the end: the task idles `succeeded`. */
  const finished = async () => {
    const t = await app.engine.createTask({ prompt: 'x', title: 'X', repoPath: repo, pipeline: 'auto', baseRemote: 'origin', baseBranch: 'main' });
    await app.engine.advance(t.id);
    await app.engine.settled(t.id);
    expect(status(t.id)).toBe('succeeded');
    return app.store.getTask(t.id)!;
  };
  return { dir, repo, bare, gh, docker, app, events, status, finished };
}

const dockerEvents = (events: SdlcEvent[]) => events.filter((e) => e.type === 'task.docker').map((e) => e.payload);
const warnings = (events: SdlcEvent[]) => events.filter((e) => e.type === 'engine.warning').map((e) => e.payload as { taskId?: string; message: string });

function expectOnlyOwnStopped(docker: FakeDocker) {
  expect(docker.ids()).toEqual(KEPT('c').sort());
  expect(docker.callsOf('stop')).toEqual([['stop', ...OWN('c')]]);
  expect(docker.callsOf('rm')).toEqual([['rm', ...OWN('c')]]);
  // `app` still has containers (sibling worktree, a folder outside .sdlc-worktrees): its network stays;
  // `app-docker` still has the other worktree's container: its network stays too
  expect(docker.networks.map((n) => n.id).sort()).toEqual(['net-app', 'net-app-docker']);
  expect(docker.calls.filter((c) => c[0] === 'network' && c[1] === 'rm')).toEqual([]);
}
function expectNoVolumes(docker: FakeDocker) {
  for (const c of docker.calls) for (const a of c) expect(a === '-v' || a === '--volumes' || /volume/.test(a)).toBe(false);
}

describe('docker stacks stop when a task ends', () => {
  it('succeeded and pr_open keep the stacks; merged (land via PR) stops only the task\'s own containers', async () => {
    const { app, docker, events, status, finished } = setup('sdlc-dk-merged-');
    const t = await finished();
    expect(docker.ids()).toContain('c-db');
    await app.engine.createPrForTask(t.id);
    expect(status(t.id)).toBe('pr_open');
    await app.engine.dockerSettled();
    expect(docker.calls).toEqual([]);   // succeeded, pr_open: docker not even listed

    await app.engine.landTask(t.id, 'merge');
    expect(status(t.id)).toBe('merged');
    await app.engine.dockerSettled();
    expectOnlyOwnStopped(docker);
    expectNoVolumes(docker);
    expect(dockerEvents(events)).toEqual([{ taskId: t.id, stopped: 3, projects: ['app', 'app-docker'] }]);
    expect(warnings(events)).toEqual([]);
  });

  it('closed: Close of a succeeded task stops its containers', async () => {
    const { app, docker, events, status, finished } = setup('sdlc-dk-closed-');
    const t = await finished();
    await app.engine.closeTask(t.id, { deleteBranch: false });
    expect(status(t.id)).toBe('closed');
    await app.engine.dockerSettled();
    expectOnlyOwnStopped(docker);
    expectNoVolumes(docker);
    expect(dockerEvents(events)).toEqual([{ taskId: t.id, stopped: 3, projects: ['app', 'app-docker'] }]);
  });

  it('aborted: Abort at the plan checkpoint stops its containers', async () => {
    const { app, repo, docker, events, status } = setup('sdlc-dk-aborted-');
    const t = await app.engine.createTask({ prompt: 'x', title: 'X', repoPath: repo, pipeline: 'standard', startAt: 'plan', stopAfter: 'pr', baseRemote: 'origin', baseBranch: 'main' });
    await app.engine.advance(t.id);
    expect(app.store.openHilForTask(t.id)[0]?.kind).toBe('approve_plan');
    expect(docker.ids()).toContain('c-db');
    await app.engine.abort(t.id);
    expect(status(t.id)).toBe('aborted');
    await app.engine.dockerSettled();
    expectOnlyOwnStopped(docker);
    expectNoVolumes(docker);
    expect(dockerEvents(events)).toEqual([{ taskId: t.id, stopped: 3, projects: ['app', 'app-docker'] }]);
  });

  it('failed: a phase failure stops its containers', async () => {
    const { app, repo, docker, events, status } = setup('sdlc-dk-failed-', { failImplement: true });
    const t = await app.engine.createTask({ prompt: 'x', title: 'X', repoPath: repo, pipeline: 'auto', baseRemote: 'origin', baseBranch: 'main' });
    await app.engine.advance(t.id);
    expect(status(t.id)).toBe('failed');
    await app.engine.dockerSettled();
    expectOnlyOwnStopped(docker);
    expectNoVolumes(docker);
    expect(dockerEvents(events)).toEqual([{ taskId: t.id, stopped: 3, projects: ['app', 'app-docker'] }]);
  });

  it('the network of a project goes once no container of that project is left anywhere', async () => {
    const { app, docker, events, finished } = setup('sdlc-dk-network-');
    const t = await finished();
    // only the task's own stacks exist: both projects end up empty
    docker.containers = docker.containers.filter((c) => OWN('c').includes(c.id));
    await app.engine.closeTask(t.id, { deleteBranch: false });
    await app.engine.dockerSettled();
    expect(docker.containers).toEqual([]);
    expect(docker.networks).toEqual([]);
    expectNoVolumes(docker);
    expect(dockerEvents(events)).toEqual([{ taskId: t.id, stopped: 3, projects: ['app', 'app-docker'] }]);
  });

  it('no compose containers of the task: nothing stopped, no event', async () => {
    const { app, docker, events, finished } = setup('sdlc-dk-none-');
    const t = await finished();
    docker.containers = docker.containers.filter((c) => !OWN('c').includes(c.id));
    await app.engine.closeTask(t.id, { deleteBranch: false });
    await app.engine.dockerSettled();
    expect(docker.callsOf('stop')).toEqual([]);
    expect(dockerEvents(events)).toEqual([]);
    expect(warnings(events)).toEqual([]);
  });

  it.each([
    ['docker missing (ENOENT)', 'enoent' as const],
    ['daemon down (ps exits non-zero)', { code: 1, on: 'ps' }],
    ['stop exits non-zero', { code: 1, on: 'stop' }],
  ])('%s: the task status is unchanged, one engine.warning with the task id, no task.docker', async (_label, fail) => {
    const { app, docker, events, status, finished } = setup('sdlc-dk-fail-');
    const t = await finished();
    docker.fail = fail;
    await app.engine.closeTask(t.id, { deleteBranch: false });
    await app.engine.dockerSettled();
    expect(status(t.id)).toBe('closed');
    const w = warnings(events);
    expect(w).toHaveLength(1);
    expect(w[0]!.taskId).toBe(t.id);
    expect(w[0]!.message).toMatch(/^docker: /);
    expect(dockerEvents(events)).toEqual([]);
  });

  it('a network rm failure is ignored: the stop still counts', async () => {
    const { app, docker, events, finished } = setup('sdlc-dk-netfail-');
    const t = await finished();
    docker.containers = docker.containers.filter((c) => OWN('c').includes(c.id));
    docker.failNetworkRm = true;
    await app.engine.closeTask(t.id, { deleteBranch: false });
    await app.engine.dockerSettled();
    expect(docker.containers).toEqual([]);
    expect(docker.calls.filter((c) => c[0] === 'network' && c[1] === 'rm').length).toBe(2);
    expect(dockerEvents(events)).toEqual([{ taskId: t.id, stopped: 3, projects: ['app', 'app-docker'] }]);
    expect(warnings(events)).toEqual([]);
  });
});

describe('docker sweep at server start', () => {
  /** Tasks idle in a worktree each (no phase runs); their status is set directly, as if they ended before a restart. */
  async function sweepSetup(prefix: string) {
    const dir = tmpDir(prefix);
    const repo = makeRepo(dir, { 'a.txt': 'x\n' });
    const docker = new FakeDocker();
    const app = testApp(dir, new FakeRunner(() => ({ act: () => ({ text: 'ok' }) })), {}, undefined, docker);
    const events: SdlcEvent[] = [];
    app.events.on((e) => { if (e.type === 'task.docker' || e.type === 'engine.warning') events.push(e); });
    const statuses: TaskStatus[] = ['merged', 'closed', 'aborted', 'failed', 'running', 'pr_open', 'succeeded', 'waiting_hil'];
    const tasks: Record<string, { id: string; wt: string }> = {};
    for (const s of statuses) {
      const t = await app.engine.createTask({ prompt: s, title: s, repoPath: repo, pipeline: 'auto', baseRemote: null, startAt: 'end' });
      await app.engine.settled(t.id);
      const fresh = app.store.getTask(t.id)!;
      fresh.status = s; app.store.updateTask(fresh);
      tasks[s] = { id: t.id, wt: t.worktreePath };
      docker.add({ id: `${s}-db`, project: 'app', workingDir: t.worktreePath }, { id: `${s}-web`, project: 'app', workingDir: path.join(t.worktreePath, 'docker') });
    }
    docker.add(
      { id: 'orphan-sibling', project: 'app', workingDir: `${tasks.merged!.wt}d` },   // no task has this path
      { id: 'orphan-outside', project: 'app', workingDir: '/home/x/other' },
    );
    docker.networks.push({ id: 'net-app', project: 'app' });
    expect(docker.calls).toEqual([]);   // statuses set in the store: no hook fired
    return { app, docker, events, tasks };
  }

  it('stops the stacks of terminal tasks only; orphans and active / pr_open / succeeded tasks are untouched', async () => {
    const { app, docker, events, tasks } = await sweepSetup('sdlc-dk-sweep-');
    await app.engine.sweepDockerStacks();
    const terminal = ['merged', 'closed', 'aborted', 'failed'];
    expect(docker.ids()).toEqual(['orphan-outside', 'orphan-sibling', 'pr_open-db', 'pr_open-web', 'running-db', 'running-web', 'succeeded-db', 'succeeded-web', 'waiting_hil-db', 'waiting_hil-web']);
    expect(docker.callsOf('stop')).toEqual(terminal.map((s) => ['stop', `${s}-db`, `${s}-web`]));
    expect(docker.networks.map((n) => n.id)).toEqual(['net-app']);   // `app` still has containers
    expectNoVolumes(docker);
    expect(dockerEvents(events)).toEqual(terminal.map((s) => ({ taskId: tasks[s]!.id, stopped: 2, projects: ['app'] })));
    expect(warnings(events)).toEqual([]);
  });

  it.each([
    ['docker missing (ENOENT)', 'enoent' as const],
    ['daemon down (non-zero exit)', { code: 1 }],
  ])('%s: exactly one warning, no task touched, the sweep resolves', async (_label, fail) => {
    const { app, docker, events, tasks } = await sweepSetup('sdlc-dk-sweepfail-');
    docker.fail = fail;
    await expect(app.engine.sweepDockerStacks()).resolves.toBeUndefined();
    const w = warnings(events);
    expect(w).toHaveLength(1);
    expect(w[0]!.taskId).toBeUndefined();
    expect(dockerEvents(events)).toEqual([]);
    expect(docker.containers).toHaveLength(18);
    expect(app.store.getTask(tasks.merged!.id)!.status).toBe('merged');
  });

  it('a failing stop for one task: the others are still stopped, one warning at the end', async () => {
    const { app, docker, events, tasks } = await sweepSetup('sdlc-dk-sweepstop-');
    const orig = docker.run.bind(docker);
    docker.run = async (args) => (args[0] === 'stop' && args.includes('closed-db') ? { stdout: '', stderr: 'boom', code: 1 } : orig(args));
    await app.engine.sweepDockerStacks();
    expect(dockerEvents(events).map((p) => (p as { taskId: string }).taskId)).toEqual([tasks.merged!.id, tasks.aborted!.id, tasks.failed!.id]);
    const w = warnings(events);
    expect(w).toHaveLength(1);
    expect(w[0]!.message).toContain(tasks.closed!.id);
  });
});
