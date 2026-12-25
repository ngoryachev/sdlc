import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { HilRequest, SdlcEvent, SseHello, Task } from '@sdlc/shared';
import type { HilRow, TaskRow } from '../../ui/src/lib/api.js';

/**
 * The stream controller (`ui/src/lib/eventStream.ts`) end to end over a fake EventSource and a stubbed fetch: the
 * sync connect (open at /events/last, buffer, load, flush by cut), the catch-up reconnect, the reload on a truncated
 * replay, a load cut short by an error, and which hil.requested events notify.
 */

const notifyHil = vi.fn();
vi.mock('../../ui/src/lib/notify.js', () => ({ notifyHil: (e: SdlcEvent) => notifyHil(e) }));

class FakeEventSource {
  static all: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  private ls = new Map<string, ((ev: { data: string }) => void)[]>();
  constructor(public url: string) { FakeEventSource.all.push(this); }
  addEventListener(type: string, l: (ev: { data: string }) => void) { this.ls.set(type, [...(this.ls.get(type) ?? []), l]); }
  close() { this.closed = true; }
  frame(type: string, data: unknown) { for (const l of this.ls.get(type) ?? []) l({ data: JSON.stringify(data) }); }
  hello(h: SseHello) { this.onopen?.(); this.frame('hello', h); }
  event(e: SdlcEvent) { this.frame(e.type, e); }
  get since() { return Number(new URL(this.url, 'http://x').searchParams.get('since')); }
}

interface Deferred<T> { promise: Promise<T>; resolve(v: T): void; reject(e: unknown): void }
function deferred<T>(): Deferred<T> { let resolve!: (v: T) => void; let reject!: (e: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }

const task = (id: string, patch: Partial<Task> = {}) => ({ id, title: id, status: 'running', totalCostUsd: 0, prUrl: null, prNumber: null, prAuthor: null, branch: `b/${id}`, ...patch }) as Task;
const row = (id: string, openHil = 0, patch: Partial<Task> = {}): TaskRow => ({ ...task(id, patch), openHil, currentPhase: null });
const hilReq = (id: string, taskId: string) => ({ id, taskId, title: `hil ${id}`, summary: '', kind: 'question', status: 'open' }) as unknown as HilRequest;
const hilRow = (id: string, taskId: string): HilRow => ({ ...hilReq(id, taskId), task: { id: taskId, title: taskId, status: 'waiting_hil', jiraUrl: null, branchUrl: null, prUrl: null, prNumber: null, prAuthor: null } });
const mk = (id: number, type: string, payload: unknown, taskId: string | null = null): SdlcEvent => ({ id, type, payload, taskId, phaseRunId: null, ts: String(id) }) as SdlcEvent;
const status = (id: number, t: string, to: string) => mk(id, 'task.status', { task: task(t, { status: to as Task['status'] }), from: 'x', to }, t);
const requested = (id: number, h: string, t: string) => mk(id, 'hil.requested', { hil: hilReq(h, t) }, t);

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

/** A stubbed fetch whose answers are handed out per request, so a test decides when (and whether) a load finishes. */
let pending: { url: string; d: Deferred<Response> }[] = [];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
function answer(prefix: string, body: unknown, status = 200) {
  const i = pending.findIndex((p) => p.url.startsWith(prefix));
  if (i < 0) throw new Error(`no pending request for ${prefix}; pending: ${pending.map((p) => p.url).join(', ')}`);
  const [p] = pending.splice(i, 1);
  p!.d.resolve(json(body, status));
}
const requested_ = (prefix: string) => pending.some((p) => p.url.startsWith(prefix));

let mod: { startEventStream(): void };
let store: typeof import('../../ui/src/lib/store.js').useStore;
const realFetch = globalThis.fetch;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.resetModules();
  notifyHil.mockClear();
  FakeEventSource.all = [];
  pending = [];
  (globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
  globalThis.fetch = ((url: string) => { const d = deferred<Response>(); pending.push({ url, d }); return d.promise; }) as typeof fetch;
  mod = await import('../../ui/src/lib/eventStream.js');
  store = (await import('../../ui/src/lib/store.js')).useStore;
});
afterEach(() => { vi.useRealTimers(); globalThis.fetch = realFetch; delete (globalThis as unknown as { EventSource?: unknown }).EventSource; });

const notifiedIds = () => notifyHil.mock.calls.map(([e]) => (e as SdlcEvent).id);
const last = () => FakeEventSource.all[FakeEventSource.all.length - 1]!;

/** First start up to a live, loaded state: tasks cut 8, hil cut 9, events 6..10 around the load. */
async function firstSync() {
  mod.startEventStream();
  await flush();
  expect(store.getState().conn).toBe('connecting');
  answer('/api/events/last', { id: 5 });
  await flush();
  const es = last();
  expect(es.since).toBe(5);                                    // not 0: no replay of the oldest events
  es.event(status(6, 't1', 'implementing'));                   // (never happens before hello, but must be harmless)
  es.hello({ since: 5, lastId: 7, truncated: false });
  expect(store.getState().conn).toBe('live');
  await flush();
  expect(requested_('/api/tasks')).toBe(true);
  expect(requested_('/api/hil')).toBe(true);
  es.event(requested(7, 'h1', 't1'));                          // replay
  es.event(requested(8, 'h2', 't1'));                          // live, but within both snapshots... tasks cut 8
  es.event(requested(9, 'h3', 't1'));                          // past the tasks cut, within the hil cut
  es.event(requested(10, 'h4', 't1'));                         // past both cuts: news
  answer('/api/tasks', { tasks: [row('t1', 2, { status: 'waiting_hil' })], eventId: 8 });
  answer('/api/hil', { requests: [hilRow('h3', 't1'), hilRow('h2', 't1'), hilRow('h1', 't1')], eventId: 9 });
  answer('/api/quota', { quota: null });
  await flush();
  return es;
}

describe('eventStream: sync connect', () => {
  it('opens at /events/last, buffers during the load, applies only events past each cut, notifies only for news', async () => {
    const es = await firstSync();
    const s = store.getState();
    expect(s.tasks[0]).toMatchObject({ status: 'waiting_hil', openHil: 4 });   // 2 in the snapshot + h3 (9) + h4 (10)
    expect(s.hil.map((h) => h.id).sort()).toEqual(['h1', 'h2', 'h3', 'h4']);
    expect(s.cuts).toEqual({ tasks: 8, hil: 9 });
    expect(s.lastEventId).toBe(10);
    expect(notifiedIds()).toEqual([10]);

    es.event(requested(11, 'h5', 't1'));
    es.event(requested(11, 'h5', 't1'));                          // duplicate frame
    expect(notifiedIds()).toEqual([10, 11]);
    expect(store.getState().tasks[0]!.openHil).toBe(5);
    expect(store.getState().lastEventId).toBe(11);
  });

  it('an old task.status from the replay never lands over the snapshot', async () => {
    mod.startEventStream();
    await flush();
    answer('/api/events/last', { id: 0 });
    await flush();
    const es = last();
    es.hello({ since: 0, lastId: 3, truncated: false });
    await flush();
    es.event(status(2, 't1', 'implementing'));
    es.event(status(3, 't1', 'testing'));
    answer('/api/tasks', { tasks: [row('t1', 0, { status: 'pr_open' })], eventId: 4 });
    answer('/api/hil', { requests: [], eventId: 4 });
    answer('/api/quota', { quota: null });
    await flush();
    es.event(mk(4, 'task.status', { task: task('t1', { status: 'pr_open' }), from: 'testing', to: 'pr_open' }, 't1'));   // ≤ cut, arrives after the load
    expect(store.getState().tasks[0]!.status).toBe('pr_open');
    expect(store.getState().rawEvents).toEqual([]);
  });

  it('a failing /events/last goes offline, checks for 401, and retries after 2 s', async () => {
    mod.startEventStream();
    await flush();
    answer('/api/events/last', { error: 'unauthorized' }, 401);
    await flush();
    expect(store.getState().conn).toBe('offline');
    expect(FakeEventSource.all).toHaveLength(0);
    answer('/api/health', { ok: true });
    await flush();
    answer('/api/config', { error: 'unauthorized' }, 401);
    await flush();
    expect(store.getState().conn).toBe('unauthorized');
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(requested_('/api/events/last')).toBe(true);
  });
});

describe('eventStream: reconnect', () => {
  it('catches up from lastEventId: the replay is applied but never notifies, live events do', async () => {
    const es = await firstSync();
    notifyHil.mockClear();
    es.onerror!();
    expect(es.closed).toBe(true);
    expect(store.getState().conn).toBe('offline');
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(requested_('/api/events/last')).toBe(false);          // a catch-up connect needs no new cut
    const es2 = last();
    expect(es2).not.toBe(es);
    expect(es2.since).toBe(10);
    es2.hello({ since: 10, lastId: 12, truncated: false });
    expect(requested_('/api/tasks')).toBe(false);                 // no reload
    es2.event(requested(11, 'h5', 't1'));
    es2.event(requested(12, 'h6', 't1'));
    es2.event(requested(13, 'h7', 't1'));
    expect(notifiedIds()).toEqual([13]);
    expect(store.getState().tasks[0]!.openHil).toBe(7);
    expect(store.getState().lastEventId).toBe(13);
    es.event(requested(14, 'h8', 't1'));                          // a frame from the dead connection is ignored
    expect(store.getState().lastEventId).toBe(13);
  });

  it('reloads on a truncated replay and ignores that replay', async () => {
    const es = await firstSync();
    notifyHil.mockClear();
    es.onerror!();
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    const es2 = last();
    es2.hello({ since: 10, lastId: 2000, truncated: true });
    await flush();
    expect(requested_('/api/tasks')).toBe(true);
    for (let id = 11; id <= 20; id++) es2.event(requested(id, `old${id}`, 't1'));   // part of the truncated replay
    answer('/api/tasks', { tasks: [row('t1', 1, { status: 'implementing' })], eventId: 2000 });
    answer('/api/hil', { requests: [hilRow('h9', 't1')], eventId: 2000 });
    answer('/api/quota', { quota: null });
    await flush();
    let s = store.getState();
    expect(s.tasks[0]).toMatchObject({ status: 'implementing', openHil: 1 });
    expect(s.hil.map((h) => h.id)).toEqual(['h9']);
    expect(s.lastEventId).toBe(2000);
    expect(notifiedIds()).toEqual([]);
    es2.event(requested(2001, 'h10', 't1'));
    s = store.getState();
    expect(s.tasks[0]!.openHil).toBe(2);
    expect(notifiedIds()).toEqual([2001]);
  });

  it('a load cut short by an error is dropped, and the next connect syncs again from /events/last', async () => {
    mod.startEventStream();
    await flush();
    answer('/api/events/last', { id: 0 });
    await flush();
    const es = last();
    es.hello({ since: 0, lastId: 0, truncated: false });
    await flush();
    es.onerror!();                                                // dies while the snapshot loads
    answer('/api/health', { ok: true }); await flush(); answer('/api/config', {}); await flush();
    answer('/api/tasks', { tasks: [row('stale')], eventId: 1 });
    answer('/api/hil', { requests: [], eventId: 1 });
    answer('/api/quota', { quota: null });
    await flush();
    expect(store.getState().tasks).toEqual([]);                  // the stale load is not installed
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(requested_('/api/events/last')).toBe(true);           // sync again, not a catch-up from 0
    answer('/api/events/last', { id: 5 });
    await flush();
    const es2 = last();
    expect(es2.since).toBe(5);
    es2.hello({ since: 5, lastId: 5, truncated: false });
    await flush();
    answer('/api/tasks', { tasks: [row('fresh')], eventId: 5 });
    answer('/api/hil', { requests: [], eventId: 5 });
    answer('/api/quota', { quota: null });
    await flush();
    expect(store.getState().tasks.map((t) => t.id)).toEqual(['fresh']);
    expect(store.getState().lastEventId).toBe(5);
  });

  it('a server whose ids restarted (since above hello.lastId) is reloaded, and its new low ids apply', async () => {
    const es = await firstSync();                                 // lastEventId 10, cuts 8/9
    notifyHil.mockClear();
    es.onerror!();
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    const es2 = last();
    expect(es2.since).toBe(10);
    es2.hello({ since: 10, lastId: 2, truncated: false });       // reset database: only 2 events so far
    await flush();
    expect(requested_('/api/tasks')).toBe(true);                  // reload, not a catch-up
    es2.event(requested(3, 'n1', 'n'));                           // past the new cuts, arrives during the load
    answer('/api/tasks', { tasks: [row('n', 0)], eventId: 2 });
    answer('/api/hil', { requests: [], eventId: 2 });
    answer('/api/quota', { quota: null });
    await flush();
    let s = store.getState();
    expect(s.cuts).toEqual({ tasks: 2, hil: 2 });
    expect(s.tasks).toEqual([expect.objectContaining({ id: 'n', openHil: 1 })]);
    expect(s.hil.map((h) => h.id)).toEqual(['n1']);
    expect(s.lastEventId).toBe(3);
    expect(notifiedIds()).toEqual([3]);
    es2.event(requested(4, 'n2', 'n'));                           // live, far below the old position 10
    s = store.getState();
    expect(s.tasks[0]!.openHil).toBe(2);
    expect(s.lastEventId).toBe(4);
    expect(notifiedIds()).toEqual([3, 4]);
  });

  it('a failed snapshot load goes offline and the next connect syncs again', async () => {
    mod.startEventStream();
    await flush();
    answer('/api/events/last', { id: 3 });
    await flush();
    last().hello({ since: 3, lastId: 3, truncated: false });
    await flush();
    answer('/api/tasks', { error: 'boom' }, 500);
    answer('/api/hil', { requests: [], eventId: 3 });
    answer('/api/quota', { quota: null });
    await flush();
    expect(store.getState().conn).toBe('offline');
    expect(last().closed).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(requested_('/api/events/last')).toBe(true);
  });
});
