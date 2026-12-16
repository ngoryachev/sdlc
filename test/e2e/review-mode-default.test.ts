import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { FakeRunner } from '../fakes/fake-runner.js';
import { makeRepo, testApp, tmpDir } from '../helpers.js';
import { tasksRoutes } from '../../server/src/http/routes/tasks.js';
import { HttpError } from '../../server/src/engine/engine.js';
import { openDb } from '../../server/src/store/db.js';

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

/** The mode only matters through the prompt it picks: a defaulted task must really run the line-level review. */
describe('review phase of a task without an explicit mode', () => {
  const run = async (prefix: string, input: { reviewMode?: 'conceptual' | 'line' }) => {
    const dir = tmpDir(prefix);
    const repo = makeRepo(dir, { 'a.txt': 'x\n' });
    const reviewPrompts: string[] = [];
    const runner = new FakeRunner((spec) => ({
      act: () => {
        if (spec.prompt.includes('# Phase: implement')) { fs.writeFileSync(path.join(spec.cwd, 'a.txt'), 'y\n'); return { text: 'changed a.txt' }; }
        if (spec.prompt.includes('# Phase: test')) return { structured: { verdict: 'skipped', summary: 'n/a', commands: [], tests_added: [], failures: [], notes: '' } };
        if (spec.prompt.includes('# Phase: review')) { reviewPrompts.push(spec.prompt); return { structured: { verdict: 'approve', summary: 'ok', findings: [] } }; }
        if (spec.prompt.includes('# Phase: QA')) return { structured: { verdict: 'skipped', summary: 'n/a', checks: [], issues: [] } };
        if (spec.prompt.includes('# Phase: self_check')) return { text: 'checked' };
        throw new Error('unexpected prompt: ' + spec.prompt.slice(0, 80));
      },
    }));
    const app = testApp(dir, runner, { max_loops: 1 });
    const task = await app.engine.createTask({ prompt: 'change a.txt', repoPath: repo, pipeline: 'auto', baseRemote: null, ...input });
    await app.engine.advance(task.id);
    expect(app.store.getTask(task.id)!.status).toBe('succeeded');
    expect(reviewPrompts.length).toBeGreaterThan(0);
    return reviewPrompts;
  };

  it('uses review_line.md by default', async () => {
    const prompts = await run('sdlc-rm-run-default-', {});
    for (const p of prompts) expect(p.startsWith('# Phase: review (line-level)')).toBe(true);
  });

  it('still uses review.md when conceptual is asked for', async () => {
    const prompts = await run('sdlc-rm-run-conceptual-', { reviewMode: 'conceptual' });
    for (const p of prompts) { expect(p.startsWith('# Phase: review')).toBe(true); expect(p).not.toContain('(line-level)'); }
  });
});

describe('tasks.review_mode column default', () => {
  it('is line in a freshly created database', () => {
    const file = path.join(tmpDir('sdlc-rm-ddl-'), 'sdlc.db');
    openDb(file).close();
    const db = new DatabaseSync(file);
    try {
      const col = (db.prepare('PRAGMA table_info(tasks)').all() as { name: string; dflt_value: string | null }[]).find((c) => c.name === 'review_mode');
      expect(col?.dflt_value).toBe("'line'");
    } finally { db.close(); }
  });
});
