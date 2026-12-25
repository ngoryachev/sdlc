import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Task, TaskStatus, TaskSummary } from '@sdlc/shared';
import { FINISHED_STATUSES } from '@sdlc/shared';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { makeRepo, testApp, tmpDir } from '../helpers.js';
import { createHttpApp } from '../../server/src/http/app.js';
import { decodeCursor, encodeCursor } from '../../server/src/http/routes/tasks.js';
import { newHilRequest } from '../../server/src/phases/hil.js';
import { ConfigSchema } from '../../server/src/config/config.js';

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const SUMMARY_KEYS = ['id', 'title', 'status', 'repoPath', 'repoSlug', 'baseBranch', 'branch', 'pipelineName', 'totalCostUsd', 'prUrl', 'prNumber', 'prAuthor',
  'reviewDecision', 'ownReview', 'jiraKey', 'createdAt', 'updatedAt', 'openHil', 'currentPhase'].sort();

function task(id: string, status: TaskStatus, o: { updatedDaysAgo?: number; createdAt?: string } = {}): Task {
  const updatedAt = ago(o.updatedDaysAgo ?? 0);
  return {
    id, title: `title ${id}`, initialPrompt: `secret prompt ${id}`, refinedPrompt: 'refined', repoPath: '/r', repoSlug: 'o/r', baseRemote: 'origin', baseBranch: 'main',
    branch: `sdlc/${id}`, worktreePath: `/wt/${id}`, pipelineName: 'standard', reviewMode: 'line', postReview: false, approveOnClean: true, autoAnswerReview: false,
    status, totalCostUsd: 1.5, prUrl: null, prNumber: null, prAuthor: null, prFeedbackCursor: null, prFeedbackSeen: ['c1'], prHeadSha: null, reviewDecision: null,
    reviewDecisionSha: null, ownReview: null, ownReviewSha: null, modelOverrides: { '*': { model: 'm' } }, jiraKey: null,
    createdAt: o.createdAt ?? updatedAt, updatedAt,
  };
}

function setup(name: string, overrides: Record<string, unknown> = {}) {
  vi.stubEnv('SDLC_TOKEN', ''); vi.stubEnv('SDLC_TELEGRAM_TOKEN', '');
  const dir = tmpDir(`sdlc-tasks-list-${name}-`);
  const app = testApp(dir, new FakeRunner(() => ({})), { server: { token: 'secret' }, ...overrides }, new FakeGitHub(dir));
  const hono = createHttpApp(app);
  const get = async (q = '') => {
    const res = await hono.request(`/api/tasks${q}`, { headers: { authorization: 'Bearer secret' } });
    return { status: res.status, body: await res.json() as Record<string, unknown> & { tasks: TaskSummary[]; archivedCount: number; eventId: number; nextCursor?: string | null; error?: string } };
  };
  return { app, get };
}
const ids = (rows: { id: string }[]) => rows.map((r) => r.id).sort();

afterEach(() => { vi.unstubAllEnvs(); });

describe('GET /api/tasks: default list and archive window', () => {
  it('hides old merged/closed/aborted tasks, keeps recent ones and every old failed/succeeded/pr_open/active task', async () => {
    const { app, get } = setup('default');
    const old = 30; const recent = 1;
    for (const s of FINISHED_STATUSES) { app.store.insertTask(task(`old_${s}`, s, { updatedDaysAgo: old })); app.store.insertTask(task(`new_${s}`, s, { updatedDaysAgo: recent })); }
    for (const s of ['failed', 'succeeded', 'pr_open', 'paused', 'waiting_hil'] as TaskStatus[]) app.store.insertTask(task(`old_${s}`, s, { updatedDaysAgo: old }));
    app.events.emit('engine.warning', { message: 'x' });

    const { status, body } = await get();
    expect(status).toBe(200);
    expect(Object.keys(body).sort()).toEqual(['archivedCount', 'eventId', 'tasks']);
    expect(ids(body.tasks)).toEqual(['new_aborted', 'new_closed', 'new_merged', 'old_failed', 'old_paused', 'old_pr_open', 'old_succeeded', 'old_waiting_hil'].sort());
    expect(body.archivedCount).toBe(3);
    expect(body.eventId).toBe(app.events.lastId());

    // archived=0 is the same as no parameter
    expect((await get('?archived=0')).body).toEqual(body);
    expect((await get('?archived=false')).body).toEqual(body);
  });

  it('aya contract: with many archived tasks, no params still lists every running and created task with its status', async () => {
    const { app, get } = setup('aya');
    for (let i = 0; i < 120; i++) app.store.insertTask(task(`arch_${String(i).padStart(3, '0')}`, FINISHED_STATUSES[i % 3]!, { updatedDaysAgo: 10 + i }));
    const want: Record<string, TaskStatus> = {};
    for (let i = 0; i < 5; i++) {
      for (const s of ['running', 'created'] as TaskStatus[]) { const id = `${s}_${i}`; want[id] = s; app.store.insertTask(task(id, s, { updatedDaysAgo: i * 40 })); }
    }
    const { body } = await get();
    expect(body.archivedCount).toBe(120);
    const got = Object.fromEntries(body.tasks.filter((t) => t.status === 'running' || t.status === 'created').map((t) => [t.id, t.status]));
    expect(got).toEqual(want);
    for (const t of body.tasks) expect(typeof t.status).toBe('string');
  });

  it('rows are TaskSummary: exactly its keys, no prompts or bookkeeping', async () => {
    const { app, get } = setup('shape');
    app.store.insertTask(task('t1', 'running'));
    const { body } = await get();
    expect(Object.keys(body.tasks[0]!).sort()).toEqual(SUMMARY_KEYS);
    for (const k of ['initialPrompt', 'refinedPrompt', 'prFeedbackSeen', 'worktreePath', 'modelOverrides']) expect(body.tasks[0]).not.toHaveProperty(k);
    expect(JSON.stringify(body)).not.toContain('secret prompt');
    const archived = await get('?archived=1');
    expect(archived.body.tasks).toEqual([]);
  });

  it('openHil and currentPhase are batched per task and match the per-task values', async () => {
    const { app, get } = setup('extras');
    for (const id of ['a', 'b', 'c']) app.store.insertTask(task(id, 'running'));
    const spec = { spec: { phases: [{ name: 'refine' }, { name: 'plan' }, { name: 'implement' }] } };
    app.store.insertRun({ id: 'r_a1', taskId: 'a', pipelineName: 'standard', pipelineSnapshot: spec, cursor: 0, loopCounts: {}, pendingResume: null, returnTo: null, status: 'succeeded', createdAt: ago(2), updatedAt: ago(2) });
    app.store.insertRun({ id: 'r_a2', taskId: 'a', pipelineName: 'standard', pipelineSnapshot: spec, cursor: 2, loopCounts: {}, pendingResume: null, returnTo: null, status: 'running', createdAt: ago(1), updatedAt: ago(1) });
    app.store.insertRun({ id: 'r_b', taskId: 'b', pipelineName: 'standard', pipelineSnapshot: spec, cursor: 9, loopCounts: {}, pendingResume: null, returnTo: null, status: 'running', createdAt: ago(1), updatedAt: ago(1) });
    for (let i = 0; i < 2; i++) app.store.insertHil(newHilRequest({ taskId: 'a', phaseRunId: null, kind: 'question', title: 'q', summary: '', payload: {} as never }));
    const answered = newHilRequest({ taskId: 'c', phaseRunId: null, kind: 'question', title: 'q', summary: '', payload: {} as never });
    app.store.insertHil({ ...answered, status: 'answered' });
    const rows = Object.fromEntries((await get()).body.tasks.map((t) => [t.id, t]));
    expect([rows.a!.openHil, rows.a!.currentPhase]).toEqual([2, 'implement']);
    expect([rows.b!.openHil, rows.b!.currentPhase]).toEqual([0, null]);   // cursor past the phases
    expect([rows.c!.openHil, rows.c!.currentPhase]).toEqual([0, null]);   // no run, only an answered request
    expect(app.store.latestRunForTask('a')!.id).toBe('r_a2');
  });

  it('matches the old per-row helpers for a task the engine ran to a checkpoint', async () => {
    const dir = tmpDir('sdlc-tasks-list-engine-');
    const repo = makeRepo(dir, { 'a.txt': 'x\n' });
    vi.stubEnv('SDLC_TOKEN', '');
    const app = testApp(dir, new FakeRunner(() => ({ act: () => ({ structured: { questions: [{ question: 'Which file?', header: 'File' }], suggestedPrompt: 'p', assumptions: [] } }) })), { server: { token: 'secret' } }, new FakeGitHub(repo));
    const t = await app.engine.createTask({ prompt: 'x', repoPath: repo, pipeline: 'standard', baseRemote: null });
    await app.engine.advance(t.id);
    const res = await createHttpApp(app).request('/api/tasks', { headers: { authorization: 'Bearer secret' } });
    const row = (await res.json() as { tasks: TaskSummary[] }).tasks[0]!;
    const run = app.store.latestRunForTask(t.id)!;
    const phase = (run.pipelineSnapshot as { spec: { phases: { name: string }[] } }).spec.phases[run.cursor]!.name;
    expect(row).toMatchObject({ id: t.id, status: app.store.getTask(t.id)!.status, openHil: app.store.openHilForTask(t.id).length, currentPhase: phase });
    expect(row.openHil).toBe(1);
  });

  it('an explicit ?status= keeps its old meaning over every task, archive included, and is not paginated', async () => {
    const { app, get } = setup('status');
    for (let i = 0; i < 60; i++) app.store.insertTask(task(`m_${String(i).padStart(2, '0')}`, 'merged', { updatedDaysAgo: 20 + i }));
    app.store.insertTask(task('m_new', 'merged'));
    app.store.insertTask(task('r1', 'running'));
    const { status, body } = await get('?status=merged');
    expect(status).toBe(200);
    expect(Object.keys(body).sort()).toEqual(['archivedCount', 'eventId', 'tasks']);
    expect(body.tasks).toHaveLength(61);
    expect(body.archivedCount).toBe(60);   // the whole archive
    expect(ids((await get('?status=running,merged')).body.tasks)).toHaveLength(62);
  });

  it('archive_after_days moves the cutoff; 0 archives every finished task not updated this very moment', async () => {
    const a = setup('cfg-30', { archive_after_days: 30 });
    a.app.store.insertTask(task('m10', 'merged', { updatedDaysAgo: 10 }));
    a.app.store.insertTask(task('m40', 'merged', { updatedDaysAgo: 40 }));
    expect(ids((await a.get()).body.tasks)).toEqual(['m10']);
    const z = setup('cfg-0', { archive_after_days: 0 });
    z.app.store.insertTask(task('m', 'closed', { updatedDaysAgo: 0.001 }));
    z.app.store.insertTask(task('f', 'failed', { updatedDaysAgo: 100 }));
    const r = await z.get();
    expect(ids(r.body.tasks)).toEqual(['f']);
    expect(r.body.archivedCount).toBe(1);
  });
});

describe('GET /api/tasks?archived=1', () => {
  it('pages the archive newest first; walking nextCursor visits every task once, ties on createdAt included', async () => {
    const { app, get } = setup('pages');
    const created: string[] = [];
    for (let i = 0; i < 23; i++) {
      // groups of three share a createdAt
      const createdAt = new Date(Date.UTC(2026, 0, 1) + Math.floor(i / 3) * 1000).toISOString();
      app.store.insertTask(task(`a_${String(i).padStart(2, '0')}`, FINISHED_STATUSES[i % 3]!, { updatedDaysAgo: 30, createdAt }));
      created.push(`a_${String(i).padStart(2, '0')}`);
    }
    app.store.insertTask(task('live', 'running', { updatedDaysAgo: 30 }));
    app.store.insertTask(task('fresh_merged', 'merged'));
    const seen: TaskSummary[] = []; let cursor: string | null = null; let pages = 0;
    do {
      const { status, body } = await get(`?archived=1&limit=5${cursor ? `&before=${cursor}` : ''}`);
      expect(status).toBe(200);
      expect(Object.keys(body).sort()).toEqual(['archivedCount', 'eventId', 'nextCursor', 'tasks']);
      expect(body.archivedCount).toBe(23);
      expect(body.tasks.length).toBeLessThanOrEqual(5);
      seen.push(...body.tasks); cursor = body.nextCursor ?? null; pages++;
    } while (cursor);
    expect(pages).toBe(5);
    expect(seen.map((t) => t.id)).toEqual([...created].sort((x, y) => {
      const cx = seen.find((t) => t.id === x)!.createdAt; const cy = seen.find((t) => t.id === y)!.createdAt;
      return cx === cy ? (x < y ? 1 : -1) : cx < cy ? 1 : -1;
    }));
    expect(new Set(seen.map((t) => t.id)).size).toBe(23);
    for (let i = 1; i < seen.length; i++) expect(seen[i - 1]!.createdAt >= seen[i]!.createdAt).toBe(true);
  });

  it('the last page has nextCursor null; an exact fit does not leave an empty extra page', async () => {
    const { app, get } = setup('last');
    for (let i = 0; i < 4; i++) app.store.insertTask(task(`a${i}`, 'closed', { updatedDaysAgo: 9 + i }));
    const first = await get('?archived=1&limit=4');
    expect(first.body.tasks).toHaveLength(4);
    expect(first.body.nextCursor).toBeNull();
    const def = await get('?archived=true');
    expect(def.body.tasks).toHaveLength(4);   // default limit 50
    expect(def.body.nextCursor).toBeNull();
  });

  it('status combines with archived, and archivedCount then counts only those statuses', async () => {
    const { app, get } = setup('arch-status');
    for (let i = 0; i < 3; i++) app.store.insertTask(task(`m${i}`, 'merged', { updatedDaysAgo: 10 }));
    for (let i = 0; i < 2; i++) app.store.insertTask(task(`c${i}`, 'closed', { updatedDaysAgo: 10 }));
    app.store.insertTask(task('mnew', 'merged'));
    const { body } = await get('?archived=1&status=merged&limit=2');
    expect(body.tasks.every((t) => t.status === 'merged')).toBe(true);
    expect(body.tasks).toHaveLength(2);
    expect(body.archivedCount).toBe(3);
    expect(body.nextCursor).not.toBeNull();
    const rest = await get(`?archived=1&status=merged&limit=2&before=${body.nextCursor}`);
    expect(ids([...body.tasks, ...rest.body.tasks])).toEqual(['m0', 'm1', 'm2']);
    expect(rest.body.nextCursor).toBeNull();
    expect((await get()).body.archivedCount).toBe(5);   // the default count is the whole archive
  });
});

describe('GET /api/tasks: bad parameters are 400, never 500', () => {
  it.each([
    'limit=0', 'limit=201', 'limit=x', 'limit=1.5', 'limit=', 'archived=maybe',
    'archived=1&limit=0', 'archived=1&before=garbage', 'archived=1&before=!!!', `archived=1&before=${Buffer.from('a\nb\nc').toString('base64url')}`,
    `archived=1&before=${Buffer.from('not-a-date\nt_1').toString('base64url')}`, `archived=1&before=${Buffer.from('2026-01-01T00:00:00.000Z').toString('base64url')}`,
    'limit=5', `before=${encodeCursor({ createdAt: '2026-01-01T00:00:00.000Z', id: 't_1' })}`, 'archived=0&limit=5', 'archived=false&before=x',
    'status=bogus', 'status=running,nope', 'archived=1&status=bogus',
  ])('%s', async (q) => {
    const { get } = setup('bad');
    const r = await get(`?${q}`);
    expect(r.status).toBe(400);
    expect(typeof r.body.error).toBe('string');
  });

  it('a cursor round-trips', () => {
    const c = { createdAt: '2026-01-01T00:00:00.000Z', id: 't_abc' };
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
    expect(decodeCursor('')).toBeNull();
  });
});

describe('archive_after_days in the config schema', () => {
  it('is an integer in 0..36500, 7 by default', () => {
    expect(ConfigSchema.parse({}).archive_after_days).toBe(7);
    expect(ConfigSchema.parse({ archive_after_days: 0 }).archive_after_days).toBe(0);
    expect(ConfigSchema.parse({ archive_after_days: 36500 }).archive_after_days).toBe(36500);
    // a value whose cutoff is no valid date would make every GET /api/tasks throw; it is refused at config load instead
    for (const v of [-1, 1.5, '7', 36501, 999999999]) expect(ConfigSchema.safeParse({ archive_after_days: v }).success).toBe(false);
  });
});

describe('GET /api/tasks: edge cases (test phase)', () => {
  it('an empty ?status= is the default list, not an empty filter', async () => {
    const { app, get } = setup('empty-status');
    app.store.insertTask(task('r', 'running'));
    app.store.insertTask(task('old_m', 'merged', { updatedDaysAgo: 30 }));
    const def = await get();
    const empty = await get('?status=');
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual(def.body);
    expect(ids(empty.body.tasks)).toEqual(['r']);
  });

  it('currentPhase agrees with latestRunForTask when two runs share created_at (the later insert wins)', async () => {
    const { app, get } = setup('run-tie');
    app.store.insertTask(task('a', 'running'));
    const spec = { spec: { phases: [{ name: 'refine' }, { name: 'plan' }, { name: 'implement' }] } };
    const at = ago(1);
    app.store.insertRun({ id: 'r_z', taskId: 'a', pipelineName: 'standard', pipelineSnapshot: spec, cursor: 0, loopCounts: {}, pendingResume: null, returnTo: null, status: 'succeeded', createdAt: at, updatedAt: at });
    app.store.insertRun({ id: 'r_a', taskId: 'a', pipelineName: 'standard', pipelineSnapshot: spec, cursor: 1, loopCounts: {}, pendingResume: null, returnTo: null, status: 'running', createdAt: at, updatedAt: at });
    const row = (await get()).body.tasks[0]!;
    const run = app.store.latestRunForTask('a')!;
    expect(run.id).toBe('r_a');
    expect(row.currentPhase).toBe('plan');
  });

  it('keyset paging survives the archive changing between pages: no duplicates, a revived task leaves the archive', async () => {
    const { app, get } = setup('pages-shift');
    for (let i = 0; i < 6; i++) app.store.insertTask(task(`a${i}`, 'merged', { updatedDaysAgo: 30, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() }));
    const p1 = await get('?archived=1&limit=2');
    expect(p1.body.tasks.map((t) => t.id)).toEqual(['a5', 'a4']);
    // the cursor row is revived (updated now) and an older one is too: neither shows up again, nothing repeats
    for (const id of ['a4', 'a2']) app.store.updateTask({ ...app.store.getTask(id)!, updatedAt: new Date().toISOString() });
    const p2 = await get(`?archived=1&limit=2&before=${p1.body.nextCursor}`);
    expect(p2.body.tasks.map((t) => t.id)).toEqual(['a3', 'a1']);
    expect(p2.body.archivedCount).toBe(4);
    const p3 = await get(`?archived=1&limit=2&before=${p2.body.nextCursor}`);
    expect(p3.body.tasks.map((t) => t.id)).toEqual(['a0']);
    expect(p3.body.nextCursor).toBeNull();
    expect(ids((await get()).body.tasks)).toEqual(['a2', 'a4']);
  });

  it('a large archive_after_days ("practically never") archives nothing and does not fail', async () => {
    const { app, get } = setup('cfg-big', { archive_after_days: 36500 });
    app.store.insertTask(task('m', 'merged', { updatedDaysAgo: 3000 }));
    const r = await get();
    expect(r.status).toBe(200);
    expect(ids(r.body.tasks)).toEqual(['m']);
    expect(r.body.archivedCount).toBe(0);
  });
});
