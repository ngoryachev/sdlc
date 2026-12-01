import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { makeRemoteRepo, sh, testApp, tmpDir } from '../helpers.js';

const FINDING = { verdict: 'request_changes', summary: 'one thing', findings: [{ severity: 'should_fix', title: 'Wrong second line', description: 'two should be 2', file: 'feature.txt', line: 2 }] };

/** A sync that runs while a phase is still working (phases do not take the task lock) must not lose the author it wrote. */
describe('PR author written by sync while a phase runs', () => {
  it('survives the end of the phase that was running with a stale in-memory task', async () => {
    const dir = tmpDir('sdlc-pr-author-race-');
    const { repo, bare } = makeRemoteRepo(dir);
    const gh = new FakeGitHub(bare);
    sh(repo, ['checkout', '-q', '-b', 'feature']);
    fs.writeFileSync(path.join(repo, 'feature.txt'), 'one\ntwo\nthree\n');
    sh(repo, ['add', '-A']); sh(repo, ['commit', '-q', '-m', 'feature: work']);
    sh(repo, ['push', '-q', 'origin', 'feature']);
    sh(repo, ['checkout', '-q', 'main']); sh(repo, ['branch', '-q', '-D', 'feature']);
    const n = gh.openPr('feature', 'main', 'Add the feature', 'Adds feature.txt.', 'alice');

    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let started!: () => void;
    const inPhase = new Promise<void>((r) => { started = r; });
    const app = testApp(dir, new FakeRunner(() => ({ act: async () => { started(); await gate; return { structured: FINDING }; } })), {}, gh);
    const task = await app.engine.createTask({ repoPath: repo, pipeline: 'review-pr', prNumber: n });
    const old = app.store.getTask(task.id)!; old.prAuthor = null; app.store.updateTask(old);   // created before the column existed

    const advancing = app.engine.advance(task.id);
    await inPhase;
    const r = await app.engine.syncTasks();
    expect(r.errors).toEqual([]);
    expect(app.store.getTask(task.id)!.prAuthor).toBe('alice');
    release();
    await advancing;
    await app.engine.settled(task.id);
    expect(app.store.getTask(task.id)!.prAuthor).toBe('alice');
  });
});
