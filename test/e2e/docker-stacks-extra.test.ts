import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import type { SdlcEvent } from '@sdlc/shared';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { FakeDocker } from '../fakes/fake-docker.js';
import { makeRemoteRepo, testApp, tmpDir } from '../helpers.js';
import { tasksRoutes } from '../../server/src/http/routes/tasks.js';
import { CliDocker } from '../../server/src/engine/docker.js';

/**
 * Terminal transitions not covered by docker-stacks.test.ts: a PR merged / closed on GitHub (sync), Close through the
 * HTTP route, and the real CliDocker against a stub `docker` script
 * (never the real binary).
 */

const fileRunner = () => new FakeRunner((spec) => ({
  act: () => {
    if (spec.prompt.includes('Phase: test')) return { structured: { verdict: 'skipped', summary: 'n/a', commands: [], tests_added: [], failures: [], notes: '' } };
    if (spec.prompt.includes('Phase: review')) return { structured: { verdict: 'approve', summary: 'ok', findings: [] } };
    if (spec.prompt.includes('Phase: QA')) return { structured: { verdict: 'skipped', summary: 'n/a', checks: [], issues: [] } };
    if (spec.prompt.includes('Phase: self_check') || spec.prompt.includes('Phase: clarify')) return { text: 'ok' };
    fs.writeFileSync(path.join(spec.cwd, `${path.basename(spec.cwd)}.txt`), 'work\n');
    return { text: 'done' };
  },
}));

async function prOpenTask(prefix: string) {
  const dir = tmpDir(prefix);
  const { repo, bare } = makeRemoteRepo(dir);
  const gh = new FakeGitHub(bare);
  const docker = new FakeDocker();
  const app = testApp(dir, fileRunner(), {}, gh, docker);
  const events: SdlcEvent[] = [];
  app.events.on((e) => { if (e.type === 'task.docker' || e.type === 'engine.warning') events.push(e); });
  const t = await app.engine.createTask({ prompt: 'do the work', repoPath: repo, pipeline: 'auto', baseRemote: 'origin', baseBranch: 'main' });
  await app.engine.advance(t.id);
  await app.engine.settled(t.id);
  const task = await app.engine.createPrForTask(t.id, { title: 'The work' });
  expect(task.status).toBe('pr_open');
  const wt = task.worktreePath;
  docker.add(
    { id: 'own', project: 'app', workingDir: path.join(wt, 'compose') },
    { id: 'sib', project: 'app', workingDir: `${wt}d` },
  );
  docker.networks.push({ id: 'net-app', project: 'app' });
  return { dir, repo, gh, docker, app, events, task };
}

const dockerEvents = (events: SdlcEvent[]) => events.filter((e) => e.type === 'task.docker').map((e) => e.payload);

describe('docker stacks: more terminal transitions', () => {
  it('PR merged on GitHub (sync): the task\'s containers are stopped, the sibling worktree\'s kept', async () => {
    const { repo, gh, docker, app, events, task } = await prOpenTask('sdlc-dkx-syncmerged-');
    await gh.prMerge(repo, task.prNumber!, 'merge');
    await app.engine.syncTasks();
    expect(app.store.getTask(task.id)!.status).toBe('merged');
    await app.engine.dockerSettled();
    expect(docker.ids()).toEqual(['sib']);
    expect(docker.networks.map((n) => n.id)).toEqual(['net-app']);
    expect(dockerEvents(events)).toEqual([{ taskId: task.id, stopped: 1, projects: ['app'] }]);
  });

  it('PR closed on GitHub (sync): the task\'s containers are stopped', async () => {
    const { repo, gh, docker, app, events, task } = await prOpenTask('sdlc-dkx-syncclosed-');
    await gh.prClose(repo, task.prNumber!);
    await app.engine.syncTasks();
    expect(app.store.getTask(task.id)!.status).toBe('closed');
    await app.engine.dockerSettled();
    expect(docker.ids()).toEqual(['sib']);
    expect(dockerEvents(events)).toEqual([{ taskId: task.id, stopped: 1, projects: ['app'] }]);
  });

  it('POST /tasks/:id/close through the Hono route stops the containers; the response is not held up by docker', async () => {
    const { docker, app, events, task } = await prOpenTask('sdlc-dkx-route-');
    const hono = new Hono().route('/api', tasksRoutes(app));
    const res = await hono.request(`/api/tasks/${task.id}/close`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe('closed');
    await app.engine.dockerSettled();
    expect(docker.ids()).toEqual(['sib']);
    expect(dockerEvents(events)).toEqual([{ taskId: task.id, stopped: 1, projects: ['app'] }]);
  });

  it('pr_open via sync with nothing changed: docker is never called', async () => {
    const { docker, app, task } = await prOpenTask('sdlc-dkx-noop-');
    await app.engine.syncTasks();
    await app.engine.dockerSettled();
    expect(app.store.getTask(task.id)!.status).toBe('pr_open');
    expect(docker.calls).toEqual([]);
  });
});

describe('CliDocker (stub binary on PATH, never the real docker)', () => {
  const savedPath = process.env.PATH;
  afterEach(() => { process.env.PATH = savedPath; });

  it('no docker on PATH: run rejects (ENOENT), so the caller turns it into a warning', async () => {
    process.env.PATH = tmpDir('sdlc-dkx-empty-path-');
    await expect(new CliDocker().run(['ps'])).rejects.toThrow(/docker not available: .*ENOENT/);
  });

  it('a non-zero exit resolves with its code, stdout and stderr; args are passed as-is', async () => {
    const bin = tmpDir('sdlc-dkx-stub-');
    const log = path.join(bin, 'args.log');
    fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\necho out\necho err >&2\nexit 3\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${savedPath}`;
    const r = await new CliDocker().run(['ps', '-a', '--format', '{{.ID}}\t{{.Label "x"}}']);
    expect(r).toEqual({ stdout: 'out\n', stderr: 'err\n', code: 3 });
    expect(fs.readFileSync(log, 'utf8')).toBe('ps\n-a\n--format\n{{.ID}}\t{{.Label "x"}}\n');
  });

  it('exit 0 resolves with code 0', async () => {
    const bin = tmpDir('sdlc-dkx-stub0-');
    fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\necho "a1\tapp\t/w"\n', { mode: 0o755 });
    process.env.PATH = `${bin}:${savedPath}`;
    expect(await new CliDocker().run(['ps'])).toEqual({ stdout: 'a1\tapp\t/w\n', stderr: '', code: 0 });
  });
});
