import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { FakeRunner } from '../fakes/fake-runner.js';
import { makeRepo, testApp, tmpDir } from '../helpers.js';
import { tasksRoutes } from '../../server/src/http/routes/tasks.js';
import { HttpError } from '../../server/src/engine/engine.js';

/** The status mapping createHttpApp installs: without it every refusal reads as a 500. */
const withErrors = (hono: Hono) => hono.onError((err, c) => (err instanceof HttpError ? c.json({ error: err.message, ...err.extra }, err.status as 400) : c.json({ error: err.message }, 500)));

/** No phase runs here: the review mode is decided when the task is created. */
const idleRunner = () => new FakeRunner(() => ({ act: () => { throw new Error('no phase should run'); } }));

function setup(prefix: string, sdlcYaml?: string) {
  const dir = tmpDir(prefix);
  const repo = makeRepo(dir, { 'a.txt': 'x\n' }, sdlcYaml);
  return { repo, app: testApp(dir, idleRunner()) };
}

/** Line-level review is the default; an explicit choice (request first, then `.sdlc.yaml`) still wins. */
describe('task review mode', () => {
  it('defaults to line without input and without review_mode in .sdlc.yaml', async () => {
    const { repo, app } = setup('sdlc-rm-default-');
    const task = await app.engine.createTask({ prompt: 'x', repoPath: repo, pipeline: 'auto', baseRemote: null });
    expect(task.reviewMode).toBe('line');
    expect(app.store.getTask(task.id)!.reviewMode).toBe('line');
  });

  it('keeps an explicit conceptual from the request', async () => {
    const { repo, app } = setup('sdlc-rm-input-');
    const task = await app.engine.createTask({ prompt: 'x', repoPath: repo, pipeline: 'auto', baseRemote: null, reviewMode: 'conceptual' });
    expect(task.reviewMode).toBe('conceptual');
    expect(app.store.getTask(task.id)!.reviewMode).toBe('conceptual');
  });

  it('takes review_mode: conceptual from .sdlc.yaml when the request has none', async () => {
    const { repo, app } = setup('sdlc-rm-yaml-', 'review_mode: conceptual\n');
    const task = await app.engine.createTask({ prompt: 'x', repoPath: repo, pipeline: 'auto', baseRemote: null });
    expect(task.reviewMode).toBe('conceptual');
    expect(app.store.getTask(task.id)!.reviewMode).toBe('conceptual');
  });

  it('lets the request override .sdlc.yaml', async () => {
    const { repo, app } = setup('sdlc-rm-override-', 'review_mode: conceptual\n');
    const task = await app.engine.createTask({ prompt: 'x', repoPath: repo, pipeline: 'auto', baseRemote: null, reviewMode: 'line' });
    expect(task.reviewMode).toBe('line');
    expect(app.store.getTask(task.id)!.reviewMode).toBe('line');
  });

  it('POST /tasks without reviewMode creates a line-level task', async () => {
    const { repo, app } = setup('sdlc-rm-http-');
    const hono = withErrors(new Hono().route('/api', tasksRoutes(app)));
    const res = await hono.request('/api/tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'x', repoPath: repo, pipeline: 'auto', baseRemote: null }) });
    expect(res.status).toBe(201);
    const body = await res.json() as { id: string; reviewMode: string };
    expect(body.reviewMode).toBe('line');
    expect(app.store.getTask(body.id)!.reviewMode).toBe('line');
  });
});
