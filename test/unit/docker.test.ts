import { describe, it, expect } from 'vitest';
import { DOCKER_STOP_STATUSES, PS_FORMAT, inWorktree, listComposeContainers, normWorktree, ownerOf, parsePs, stopContainers, stopWorktreeStacks } from '../../server/src/engine/docker.js';
import { FakeDocker } from '../fakes/fake-docker.js';

const WT = '/w/.sdlc-worktrees/repo/t_abc';

const noVolumes = (d: FakeDocker) => d.calls.every((c) => c.every((a) => a !== '-v' && a !== '--volumes' && !/volume/.test(a)));

describe('docker: parsing and matching', () => {
  it('parses ps lines and drops containers without compose labels', () => {
    const out = 'a1\tapp\t/w/x\nb2\t\t\nc3\tapp\t\n\nd4\tweb\t/w/y/docker\r\n';
    expect(parsePs(out)).toEqual([
      { id: 'a1', project: 'app', workingDir: '/w/x' },
      { id: 'd4', project: 'web', workingDir: '/w/y/docker' },
    ]);
  });

  it('lists all containers with the compose labels format', async () => {
    const d = new FakeDocker([{ id: 'a1', project: 'app', workingDir: WT }]);
    expect(await listComposeContainers(d)).toEqual([{ id: 'a1', project: 'app', workingDir: WT }]);
    expect(d.calls).toEqual([['ps', '-a', '--format', PS_FORMAT]]);
    expect(PS_FORMAT).toBe('{{.ID}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.project.working_dir"}}');
  });

  it('a non-zero ps exit throws', async () => {
    const d = new FakeDocker(); d.fail = { code: 1 };
    await expect(listComposeContainers(d)).rejects.toThrow(/docker ps exited with 1/);
  });

  it('inWorktree: the worktree itself and folders inside it, on a path boundary', () => {
    expect(inWorktree(WT, WT)).toBe(true);
    expect(inWorktree(`${WT}/docker`, WT)).toBe(true);
    expect(inWorktree(`${WT}/a/b/c`, WT)).toBe(true);
    expect(inWorktree(`${WT}/docker`, `${WT}/`)).toBe(true);     // trailing slash on the worktree
    expect(inWorktree(WT, `${WT}//`)).toBe(true);
    expect(inWorktree(`${WT}d`, WT)).toBe(false);                // t_abc does not own t_abcd
    expect(inWorktree(`${WT}d/docker`, WT)).toBe(false);
    expect(inWorktree('/w/.sdlc-worktrees/repo', WT)).toBe(false);
    expect(normWorktree('/a/b/')).toBe('/a/b');
  });

  it('ownerOf: the longest matching worktree path, or null', () => {
    const paths = ['/w/a', '/w/a/nested', '/w/ab'];
    expect(ownerOf('/w/a/x', paths)).toBe('/w/a');
    expect(ownerOf('/w/a/nested/docker', paths)).toBe('/w/a/nested');
    expect(ownerOf('/w/ab', paths)).toBe('/w/ab');
    expect(ownerOf('/w/abc', paths)).toBeNull();
    expect(ownerOf('/elsewhere', paths)).toBeNull();
  });

  it('stops on terminal statuses only', () => {
    expect([...DOCKER_STOP_STATUSES].sort()).toEqual(['aborted', 'closed', 'failed', 'merged']);
  });
});

describe('docker: stopping a worktree\'s stacks', () => {
  const world = () => new FakeDocker([
    { id: 'own1', project: 'app', workingDir: WT },
    { id: 'own2', project: 'tools', workingDir: `${WT}/docker` },
    { id: 'sib', project: 'app', workingDir: `${WT}d` },
    { id: 'other', project: 'app', workingDir: '/home/x/other' },
  ], [{ id: 'n-app', project: 'app' }, { id: 'n-tools', project: 'tools' }, { id: 'n-x', project: 'x' }]);

  it('stop then rm by container ID; networks only of projects with no container left anywhere', async () => {
    const d = world();
    const r = await stopWorktreeStacks(d, WT);
    expect(r).toEqual({ stopped: 2, projects: ['app', 'tools'] });
    expect(d.calls).toEqual([
      ['ps', '-a', '--format', PS_FORMAT],
      ['stop', 'own1', 'own2'],
      ['rm', 'own1', 'own2'],
      ['ps', '-a', '--format', PS_FORMAT],
      ['network', 'ls', '-q', '--filter', 'label=com.docker.compose.project=tools'],
      ['network', 'rm', 'n-tools'],
    ]);
    expect(d.ids()).toEqual(['other', 'sib']);
    expect(d.networks.map((n) => n.id)).toEqual(['n-app', 'n-x']);   // `app` lives on elsewhere; `x` was never touched
    expect(noVolumes(d)).toBe(true);
  });

  it('a trailing slash on the worktree path matches the same containers', async () => {
    const d = world();
    expect(await stopWorktreeStacks(d, `${WT}/`)).toEqual({ stopped: 2, projects: ['app', 'tools'] });
  });

  it('the last container of a project gone: its network goes too', async () => {
    const d = new FakeDocker([{ id: 'own1', project: 'app', workingDir: WT }], [{ id: 'n-app', project: 'app' }, { id: 'n-app2', project: 'app' }]);
    await stopWorktreeStacks(d, WT);
    expect(d.networks).toEqual([]);
    expect(noVolumes(d)).toBe(true);
  });

  it('nothing to stop: only the listing runs', async () => {
    const d = world();
    expect(await stopWorktreeStacks(d, '/w/.sdlc-worktrees/repo/t_none')).toEqual({ stopped: 0, projects: [] });
    expect(d.calls).toEqual([['ps', '-a', '--format', PS_FORMAT]]);
    expect(await stopContainers(d, [])).toEqual({ stopped: 0, projects: [] });
  });

  it('a network rm failure is ignored', async () => {
    const d = new FakeDocker([{ id: 'own1', project: 'app', workingDir: WT }], [{ id: 'n-app', project: 'app' }]);
    d.failNetworkRm = true;
    expect(await stopWorktreeStacks(d, WT)).toEqual({ stopped: 1, projects: ['app'] });
    expect(d.networks).toHaveLength(1);
  });

  it('a network ls failure is ignored', async () => {
    const d = new FakeDocker([{ id: 'own1', project: 'app', workingDir: WT }], [{ id: 'n-app', project: 'app' }]);
    d.fail = { code: 1, on: 'network' };
    expect(await stopWorktreeStacks(d, WT)).toEqual({ stopped: 1, projects: ['app'] });
  });

  it('a non-zero stop or rm throws; ENOENT rejects', async () => {
    const a = world(); a.fail = { code: 1, on: 'stop' };
    await expect(stopWorktreeStacks(a, WT)).rejects.toThrow(/docker stop exited with 1/);
    const b = world(); b.fail = { code: 125, on: 'rm' };
    await expect(stopWorktreeStacks(b, WT)).rejects.toThrow(/docker rm exited with 125/);
    const c = world(); c.fail = 'enoent';
    await expect(stopWorktreeStacks(c, WT)).rejects.toThrow(/ENOENT/);
  });
});
