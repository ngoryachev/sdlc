import { describe, it, expect, afterEach } from 'vitest';
import type { HilRequest, SdlcEvent, Task } from '@sdlc/shared';
import { toTaskSummary } from '@sdlc/shared';
import { acceptLive, bufferEvent, decideOnHello, planFlush, resumeId, shouldNotifyHil, slicesFor, type Cuts } from '../../ui/src/lib/eventSync.js';
import { ALL_SLICES, SLICES, reduceEvent, type LiveState, type Slice } from '../../ui/src/lib/eventReducer.js';
import type { HilRow, TaskRow } from '../../ui/src/lib/api.js';
import { useStore } from '../../ui/src/lib/store.js';
import { hiddenCount, mergeTaskRows } from '../../ui/src/pages/Dashboard.js';

const task = (id: string, patch: Partial<Task> = {}) => ({ id, title: id, status: 'running', totalCostUsd: 0, prUrl: null, prNumber: null, prAuthor: null, branch: `b/${id}`, ...patch }) as Task;
const row = (id: string, openHil = 0, patch: Partial<Task> = {}): TaskRow => toTaskSummary(task(id, patch), { openHil, currentPhase: null });
const hilReq = (id: string, taskId: string) => ({ id, taskId, title: `hil ${id}`, summary: '', kind: 'question', status: 'open' }) as unknown as HilRequest;
const hilRow = (id: string, taskId: string): HilRow => ({ ...hilReq(id, taskId), task: { id: taskId, title: taskId, status: 'waiting_hil', jiraUrl: null, branchUrl: null, prUrl: null, prNumber: null, prAuthor: null } });

let ts = 0;
const mk = (id: number, type: string, payload: unknown, taskId: string | null = null): SdlcEvent => ({ id, type, payload, taskId, phaseRunId: null, ts: String(ts++) }) as SdlcEvent;
const status = (id: number, t: string, to: string) => mk(id, 'task.status', { task: task(t, { status: to as Task['status'] }), from: 'x', to }, t);
const requested = (id: number, h: string, t: string) => mk(id, 'hil.requested', { hil: hilReq(h, t) }, t);
const answered = (id: number, h: string, t: string) => mk(id, 'hil.answered', { hil: hilReq(h, t) }, t);

/** The store's two paths over pure functions: install a snapshot with its buffer, then take live events. */
function client(snapshot: LiveState, cuts: Cuts<Slice>, buffered: SdlcEvent[]) {
  const plan = planFlush(buffered, SLICES, cuts, 0);
  let state = snapshot;
  for (const { e, applies } of plan.items) state = reduceEvent(state, e, applies);
  let pos = plan.pos; let lastEventId = plan.lastEventId;
  return {
    get state() { return state; }, get lastEventId() { return lastEventId; }, flushed: plan.items.map((i) => i.e.id),
    live(e: SdlcEvent) {
      if (!acceptLive(e, pos)) return false;
      state = reduceEvent(state, e, slicesFor(e.id, SLICES, cuts));
      pos = e.id; lastEventId = resumeId(cuts, pos);
      return true;
    },
  };
}

describe('cut filtering', () => {
  it('drops events with id <= cut, per slice', () => {
    expect(slicesFor(10, SLICES, { tasks: 10, hil: 10 })).toEqual({ tasks: false, hil: false, quota: false });
    expect(slicesFor(11, SLICES, { tasks: 10, hil: 10 })).toEqual({ tasks: true, hil: true, quota: true });
    // between the two cuts only the older slice still needs it; the uncut quota follows the lowest cut
    expect(slicesFor(11, SLICES, { tasks: 10, hil: 12 })).toEqual({ tasks: true, hil: false, quota: true });
    expect(slicesFor(5, SLICES, {})).toEqual(ALL_SLICES);
  });

  it('an old task.status never lands over a newer snapshot', () => {
    const c = client({ tasks: [row('t1', 0, { status: 'succeeded' })], hil: [], quota: null }, { tasks: 20, hil: 20 }, [status(15, 't1', 'running')]);
    expect(c.state.tasks[0]!.status).toBe('succeeded');
    expect(c.flushed).toEqual([]);
    expect(c.live(status(18, 't1', 'running'))).toBe(true);   // late frame of the same connection, still under the cut
    expect(c.state.tasks[0]!.status).toBe('succeeded');
    c.live(status(21, 't1', 'merged'));
    expect(c.state.tasks[0]!.status).toBe('merged');
  });
});

describe('pre-load buffer', () => {
  it('keeps id order and drops duplicate ids', () => {
    let b: SdlcEvent[] = [];
    for (const id of [3, 1, 2, 3, 2]) b = bufferEvent(b, status(id, 't1', `s${id}`));
    expect(b.map((e) => e.id)).toEqual([1, 2, 3]);
  });

  it('is applied after the snapshot: only past the cuts, in order, once; lastEventId = max(cuts, applied)', () => {
    const buffered = [status(12, 't1', 'a'), status(13, 't1', 'b'), status(13, 't1', 'b'), status(11, 't1', 'old')];
    const plan = planFlush(buffered, SLICES, { tasks: 11, hil: 11 }, 0);
    expect(plan.items.map((i) => i.e.id)).toEqual([12, 13]);
    expect(plan.lastEventId).toBe(13);
    expect(planFlush([], SLICES, { tasks: 11, hil: 9 }, 0).lastEventId).toBe(9);   // nothing yet past the lower cut
    expect(planFlush([status(10, 't', 'x')], SLICES, { tasks: 11, hil: 9 }, 0).lastEventId).toBe(10);
    expect(planFlush([status(12, 't', 'x')], SLICES, { tasks: 11, hil: 9 }, 0).lastEventId).toBe(12);
    const c = client({ tasks: [row('t1')], hil: [], quota: null }, { tasks: 11, hil: 11 }, buffered);
    expect(c.state.tasks[0]!.status).toBe('b');
  });

  it('events between the cuts arriving after the snapshot still reach the older slice, and a reconnect resumes below them', () => {
    // h1 requested at 11 and answered at 12; tasks read at 10 (h1 not counted yet), hil at 12 (h1 already gone)
    const c = client({ tasks: [row('t1', 0)], hil: [], quota: null }, { tasks: 10, hil: 12 }, []);
    expect(c.lastEventId).toBe(10);   // a reconnect now would replay 11 and 12 for the tasks slice
    c.live(requested(11, 'h1', 't1'));
    expect(c.state.tasks[0]!.openHil).toBe(1);
    expect(c.state.hil).toEqual([]);   // the hil slice already holds 11: not re-added
    c.live(answered(12, 'h1', 't1'));
    expect(c.state.tasks[0]!.openHil).toBe(0);
    expect(c.state.hil).toEqual([]);
    expect(c.lastEventId).toBe(12);
    expect(resumeId({ tasks: 10, hil: 12 }, 20)).toBe(20);
  });
});

describe('catch up vs reload', () => {
  it('reloads on first start and on a truncated replay, catches up otherwise', () => {
    expect(decideOnHello({ truncated: false, since: 5, lastId: 9 }, { mustSync: true })).toBe('sync');
    expect(decideOnHello({ truncated: true, since: 5, lastId: 2000 }, { mustSync: false })).toBe('sync');
    expect(decideOnHello({ truncated: false, since: 5, lastId: 9 }, { mustSync: false })).toBe('catchup');
    expect(decideOnHello({ truncated: false, since: 9, lastId: 9 }, { mustSync: false })).toBe('catchup');
  });

  it('reloads when the server\'s ids are below the since asked for (its database was reset)', () => {
    expect(decideOnHello({ truncated: false, since: 500, lastId: 3 }, { mustSync: false })).toBe('sync');
    expect(decideOnHello({ truncated: false, since: 500, lastId: 0 }, { mustSync: false })).toBe('sync');
  });

  it('a catch-up replay of events already taken is ignored', () => {
    const c = client({ tasks: [row('t1')], hil: [], quota: null }, { tasks: 5, hil: 5 }, [status(6, 't1', 'a'), status(7, 't1', 'b')]);
    expect(c.live(status(6, 't1', 'a'))).toBe(false);
    expect(c.live(status(7, 't1', 'b'))).toBe(false);
    expect(c.live(status(8, 't1', 'c'))).toBe(true);
    expect(c.state.tasks[0]!.status).toBe('c');
  });
});

describe('HIL notifications', () => {
  it('only for live hil.requested: not for catch-up or ids the snapshot holds', () => {
    expect(shouldNotifyHil(requested(9, 'h', 't'), { helloLastId: 10, cut: 5 })).toBe(false);    // catch-up replay
    expect(shouldNotifyHil(requested(11, 'h', 't'), { helloLastId: 10, cut: 12 })).toBe(false);  // already in the list
    expect(shouldNotifyHil(requested(13, 'h', 't'), { helloLastId: 10, cut: 12 })).toBe(true);
    expect(shouldNotifyHil(answered(13, 'h', 't'), { helloLastId: 10, cut: 12 })).toBe(false);
    expect(shouldNotifyHil(requested(1, 'h', 't'), { helloLastId: Number.POSITIVE_INFINITY, cut: 0 })).toBe(false);   // before hello
  });
});

describe('reduceEvent: openHil stays exact', () => {
  it('hil.requested applied twice raises openHil once', () => {
    let s: LiveState = { tasks: [row('t1')], hil: [], quota: null };
    s = reduceEvent(s, requested(1, 'h1', 't1'));
    s = reduceEvent(s, requested(1, 'h1', 't1'));
    expect(s.tasks[0]!.openHil).toBe(1);
    expect(s.hil.map((h) => h.id)).toEqual(['h1']);
  });

  it('a request the snapshot already counted is not counted again', () => {
    const s = reduceEvent({ tasks: [row('t1', 1)], hil: [hilRow('h1', 't1')], quota: null }, requested(5, 'h1', 't1'));
    expect(s.tasks[0]!.openHil).toBe(1);
  });

  it('hil.answered for a request not in the list does not decrement', () => {
    const s = reduceEvent({ tasks: [row('t1', 1)], hil: [hilRow('h1', 't1')], quota: null }, answered(5, 'hX', 't1'));
    expect(s.tasks[0]!.openHil).toBe(1);
    expect(s.hil).toHaveLength(1);
  });

  it('when the cuts differ: an answer the hil list already reflects still lowers the task rows', () => {
    // tasks at 10 (h1 open, counted), hil at 12 (h1 answered at 11, gone from the list)
    const c = client({ tasks: [row('t1', 1)], hil: [], quota: null }, { tasks: 10, hil: 12 }, [answered(11, 'h1', 't1')]);
    expect(c.state.tasks[0]!.openHil).toBe(0);
  });

  it('when the cuts differ the other way: the hil list drops the request, the task rows are left alone', () => {
    // tasks at 12 (h1 already answered, 0), hil at 10 (h1 still listed)
    const c = client({ tasks: [row('t1', 0)], hil: [hilRow('h1', 't1')], quota: null }, { tasks: 12, hil: 10 }, [answered(11, 'h1', 't1')]);
    expect(c.state.tasks[0]!.openHil).toBe(0);
    expect(c.state.hil).toEqual([]);
  });

  it('slices not applied are left untouched', () => {
    const s0: LiveState = { tasks: [row('t1')], hil: [], quota: null };
    const q = mk(3, 'claude.quota', { quota: { x: 1 } });
    expect(reduceEvent(s0, q, { tasks: true, hil: true, quota: false }).quota).toBeNull();
    expect(reduceEvent(s0, q).quota).toEqual({ x: 1 });
    expect(reduceEvent(s0, status(4, 't1', 'merged'), { tasks: false, hil: true, quota: true }).tasks[0]!.status).toBe('running');
  });
});

/** The real store wiring: loadAll installs the snapshot with its cuts and flushes the buffer; applyEvent filters live frames. */
describe('task rows stay summaries', () => {
  const full = (id: string, patch: Partial<Task> = {}): Task => ({ ...task(id, patch), initialPrompt: 'heavy prompt', refinedPrompt: 'refined', worktreePath: '/wt', prFeedbackSeen: ['c1', 'c2'], modelOverrides: { '*': { model: 'm' } }, prFeedbackCursor: null, prHeadSha: 'abc', reviewDecisionSha: null, ownReviewSha: null }) as Task;
  it('a task.updated event with a full Task leaves a row without prompts, keeping openHil and currentPhase', () => {
    const before: LiveState = { tasks: [{ ...row('t1', 2), currentPhase: 'implement' }], hil: [], quota: null };
    const s = reduceEvent(before, mk(5, 'task.updated', { task: full('t1', { title: 'renamed' }) }, 't1'));
    const r = s.tasks[0]! as unknown as Record<string, unknown>;
    expect(r).toMatchObject({ id: 't1', title: 'renamed', openHil: 2, currentPhase: 'implement' });
    for (const k of ['initialPrompt', 'refinedPrompt', 'worktreePath', 'prFeedbackSeen', 'modelOverrides', 'prHeadSha']) expect(r).not.toHaveProperty(k);
  });
  it('a task.created event adds a summary row with no open HIL and no phase', () => {
    const s = reduceEvent({ tasks: [], hil: [], quota: null }, mk(6, 'task.created', { task: full('t2') }, 't2'));
    expect(s.tasks).toHaveLength(1);
    expect(s.tasks[0]).toMatchObject({ id: 't2', openHil: 0, currentPhase: null });
    expect(s.tasks[0]).not.toHaveProperty('initialPrompt');
  });
});

describe('Dashboard: live list merged with archive pages', () => {
  const at = (id: string, createdAt: string, patch: Partial<Task> = {}) => row(id, 0, { createdAt, ...patch });
  it('one row per id, the live row wins, newest createdAt first with ties by id', () => {
    const live = [at('b', '2026-01-03', { status: 'running' }), at('x', '2026-01-01', { status: 'merged', title: 'live x' })];
    const archived = [at('x', '2026-01-01', { status: 'merged', title: 'stale x' }), at('a', '2026-01-02', { status: 'closed' }), at('c', '2026-01-02', { status: 'aborted' })];
    const out = mergeTaskRows(live, archived);
    expect(out.map((t) => t.id)).toEqual(['b', 'c', 'a', 'x']);
    expect(out.find((t) => t.id === 'x')!.title).toBe('live x');
    // a second page overlapping the first (the boundary moved) adds nothing twice
    expect(mergeTaskRows(out, archived).map((t) => t.id)).toEqual(['b', 'c', 'a', 'x']);
  });
  it('the hidden count is the finished tasks of the live list plus the whole archive', () => {
    const live = [row('r', 0, { status: 'running' }), row('m', 0, { status: 'merged' }), row('c', 0, { status: 'closed' }), row('f', 0, { status: 'failed' }), row('s', 0, { status: 'succeeded' })];
    expect(hiddenCount(live, 7)).toBe(9);
    expect(hiddenCount([], 0)).toBe(0);
  });
});

describe('store: loadAll and applyEvent over the snapshot contract', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; useStore.setState({ tasks: [], hil: [], quota: null, cuts: {}, streamPos: 0, lastEventId: 0, rawEvents: [] }); });
  const serve = (routes: Record<string, unknown>) => {
    globalThis.fetch = (async (url: string) => {
      const body = Object.entries(routes).find(([k]) => url.startsWith(`/api${k}`))?.[1];
      return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404 });
    }) as typeof fetch;
  };

  it('applies only buffered events past each cut, sets lastEventId, then drops stale and duplicate live frames', async () => {
    serve({ '/tasks': { tasks: [row('t1', 1, { status: 'waiting_hil' })], archivedCount: 4, eventId: 10 }, '/hil': { requests: [hilRow('h1', 't1')], eventId: 10 }, '/quota': { quota: null } });
    const buffered = [status(9, 't1', 'running'), requested(10, 'h1', 't1'), status(11, 't1', 'implementing'), status(11, 't1', 'implementing')];
    const res = await useStore.getState().loadAll(() => buffered);
    expect(res!.cuts).toEqual({ tasks: 10, hil: 10 });
    expect(res!.applied.map((e) => e.id)).toEqual([11]);
    let s = useStore.getState();
    expect(s.tasks[0]).toMatchObject({ status: 'implementing', openHil: 1 });
    expect(s.hil.map((h) => h.id)).toEqual(['h1']);
    expect(s.lastEventId).toBe(11);
    expect(s.rawEvents.map((e) => e.id)).toEqual([11]);
    expect(s.archivedCount).toBe(4);

    expect(useStore.getState().applyEvent(status(11, 't1', 'implementing'))).toBe(false);   // duplicate
    expect(useStore.getState().applyEvent(requested(12, 'h2', 't1'))).toBe(true);
    expect(useStore.getState().applyEvent(requested(12, 'h2', 't1'))).toBe(false);
    s = useStore.getState();
    expect(s.tasks[0]!.openHil).toBe(2);
    expect(s.lastEventId).toBe(12);
  });

  it('a stale load (takeBuffered returns null) leaves the state alone', async () => {
    serve({ '/tasks': { tasks: [row('t1')], eventId: 5 }, '/hil': { requests: [], eventId: 5 }, '/quota': { quota: null } });
    expect(await useStore.getState().loadAll(() => null)).toBeNull();
    expect(useStore.getState().tasks).toEqual([]);
    expect(useStore.getState().cuts).toEqual({});
  });
});
