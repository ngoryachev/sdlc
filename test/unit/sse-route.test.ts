import { describe, it, expect, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { SdlcEvent, SseHello } from '@sdlc/shared';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { makeRepo, testApp, tmpDir } from '../helpers.js';
import { sseHandler } from '../../server/src/http/sse.js';
import { tasksRoutes } from '../../server/src/http/routes/tasks.js';
import { hilRoutes } from '../../server/src/http/routes/hil.js';
import { ServerClient } from '../../server/src/cli/client.js';

interface Frame { event: string; data: string; id?: string; retry?: string }

/** The routes as createHttpApp mounts them, without auth. */
function mount(app: ReturnType<typeof testApp>) {
  const hono = new Hono().route('/api', tasksRoutes(app)).route('/api', hilRoutes(app));
  hono.get('/api/events', sseHandler(app.events));
  hono.get('/api/events/last', (c) => c.json({ id: app.events.lastId() }));
  return hono;
}

function plainApp(name: string) {
  const dir = tmpDir(`sdlc-sse-${name}-`);
  return testApp(dir, new FakeRunner(() => ({})), {}, new FakeGitHub(dir));
}

/** Reads SSE frames one at a time from a response body; `close()` cancels the stream (the client goes away). */
async function open(hono: Hono, url: string) {
  const res = await hono.request(url);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const next = async (): Promise<Frame> => {
    for (;;) {
      const idx = buf.indexOf('\n\n');
      if (idx >= 0) {
        const raw = buf.slice(0, idx); buf = buf.slice(idx + 2);
        const f: Frame = { event: 'message', data: '' }; const data: string[] = [];
        for (const line of raw.split('\n')) {
          const [k, ...rest] = line.split(': '); const v = rest.join(': ');
          if (k === 'event') f.event = v; else if (k === 'data') data.push(v); else if (k === 'id') f.id = v; else if (k === 'retry') f.retry = v;
        }
        f.data = data.join('\n');
        return f;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('stream ended');
      buf += dec.decode(value, { stream: true });
    }
  };
  const hello = async (): Promise<SseHello & { retry?: string }> => { const f = await next(); expect(f.event).toBe('hello'); return { ...JSON.parse(f.data), retry: f.retry }; };
  /** Every frame up to and including the first that `stop` accepts. */
  const until = async (stop: (f: Frame) => boolean): Promise<Frame[]> => { const out: Frame[] = []; for (;;) { const f = await next(); out.push(f); if (stop(f)) return out; } };
  return { next, hello, until, close: () => reader.cancel() };
}

const isEvent = (f: Frame) => f.id !== undefined;
const ev = (f: Frame) => JSON.parse(f.data) as SdlcEvent;
const marker = (msg: string) => (f: Frame) => isEvent(f) && (ev(f).payload as { message?: string }).message === msg;
const warn = (app: ReturnType<typeof testApp>, message: string, taskId?: string) => app.events.emit('engine.warning', { message }, { taskId });

describe('GET /api/events: hello and replay', () => {
  it('without since replays from 0; hello carries since, lastId and truncated', async () => {
    const app = plainApp('nosince');
    const hono = mount(app);
    const a = warn(app, 'a'); const b = warn(app, 'b');
    const s = await open(hono, '/api/events');
    const h = await s.hello();
    expect(h).toMatchObject({ since: 0, lastId: b.id, truncated: false });
    expect(h.retry).toBe('2000');
    const frames = await s.until(marker('b'));
    expect(frames.map((f) => Number(f.id))).toEqual([a.id, b.id]);
    expect(frames[0]!.event).toBe('engine.warning');
    await s.close();
  });

  it('with since replays only later events', async () => {
    const app = plainApp('since');
    const hono = mount(app);
    const a = warn(app, 'a'); const b = warn(app, 'b'); const c = warn(app, 'c');
    const s = await open(hono, `/api/events?since=${a.id}`);
    expect(await s.hello()).toMatchObject({ since: a.id, lastId: c.id, truncated: false });
    expect((await s.until(marker('c'))).map((f) => Number(f.id))).toEqual([b.id, c.id]);
    await s.close();
  });

  it('lastId is 0, never null, when there are no events', async () => {
    const app = plainApp('empty');
    const hono = mount(app);
    const s = await open(hono, '/api/events');
    expect(await s.hello()).toEqual({ since: 0, lastId: 0, truncated: false, retry: '2000' });
    const live = warn(app, 'live');
    expect(Number((await s.next()).id)).toBe(live.id);
    await s.close();
  });

  it('a since above the server\'s last id (a reset database) still gets live events', async () => {
    const app = plainApp('future');
    const hono = mount(app);
    warn(app, 'a');
    const s = await open(hono, '/api/events?since=500');
    expect(await s.hello()).toMatchObject({ since: 500, lastId: 1, truncated: false });
    const live = warn(app, 'live');
    expect(live.id).toBeLessThan(500);
    expect(Number((await s.next()).id)).toBe(live.id);
    await s.close();
  });

  it('exactly 1000 events after since: all replayed, not truncated', async () => {
    const app = plainApp('exact');
    const hono = mount(app);
    const first = warn(app, 'first');
    for (let i = 0; i < 1000; i++) warn(app, `e${i}`);
    const s = await open(hono, `/api/events?since=${first.id}`);
    const h = await s.hello();
    expect(h).toMatchObject({ truncated: false, lastId: app.events.lastId() });
    const frames = await s.until(marker('e999'));
    expect(frames).toHaveLength(1000);
    await s.close();
  });

  it('1001 events after since: 1000 replay frames, truncated, lastId past the replay', async () => {
    const app = plainApp('trunc');
    const hono = mount(app);
    for (let i = 0; i < 1001; i++) warn(app, `e${i}`);
    const s = await open(hono, '/api/events?since=0');
    const h = await s.hello();
    expect(h).toMatchObject({ since: 0, truncated: true, lastId: app.events.lastId() });
    const frames = await s.until(marker('e999'));
    expect(frames).toHaveLength(1000);
    // the replay stops there; the next frame is a live one, not e1000
    const live = warn(app, 'live');
    const after = await s.next();
    expect(Number(after.id)).toBe(live.id);
    expect(Number(after.id)).toBeGreaterThan(h.lastId);
    await s.close();
  });

  it('with taskId, truncated counts only that task: other tasks with many events do not truncate it', async () => {
    const app = plainApp('trunc-task');
    const hono = mount(app);
    for (let i = 0; i < 1200; i++) warn(app, `other${i}`, 't_other');
    const mine = [warn(app, 'm0', 't_mine'), warn(app, 'm1', 't_mine')];
    const s = await open(hono, '/api/events?since=0&taskId=t_mine');
    const h = await s.hello();
    expect(h).toMatchObject({ truncated: false, lastId: app.events.lastId() });
    expect((await s.until(marker('m1'))).map((f) => Number(f.id))).toEqual(mine.map((e) => e.id));
    await s.close();

    for (let i = 0; i < 1001; i++) warn(app, `mm${i}`, 't_mine');
    const s2 = await open(hono, `/api/events?since=${mine[1]!.id}&taskId=t_mine`);
    expect((await s2.hello()).truncated).toBe(true);
    await s2.close();
  });
});

describe('GET /api/events: no loss window between replay and live', () => {
  it('an event emitted while replay frames are still being written is delivered once, after the replay', async () => {
    const app = plainApp('during');
    const hono = mount(app);
    for (let i = 0; i < 50; i++) warn(app, `r${i}`);
    const s = await open(hono, '/api/events?since=0');
    await s.hello();
    // the handler is now blocked on backpressure with most of the replay unwritten
    const during = warn(app, 'during');
    const frames = await s.until(marker('during'));
    const ids = frames.filter(isEvent).map((f) => Number(f.id));
    expect(ids).toHaveLength(51);
    expect(ids).toEqual([...ids].sort((x, y) => x - y));
    expect(ids.filter((id) => id === during.id)).toHaveLength(1);
    // nothing else follows it: the next frame is the next live event
    const later = warn(app, 'later');
    expect(Number((await s.next()).id)).toBe(later.id);
    await s.close();
  });

  it('an event emitted between subscribing and reading the replay is sent once (by the replay), not again from the queue', async () => {
    const app = plainApp('inside');
    const hono = mount(app);
    const a = warn(app, 'a');
    const orig = app.events.replayPage.bind(app.events);
    let inside: SdlcEvent | null = null;
    vi.spyOn(app.events, 'replayPage').mockImplementation((...args) => { inside ??= warn(app, 'inside'); return orig(...args); });
    const s = await open(hono, '/api/events?since=0');
    await s.hello();
    const frames = await s.until(marker('inside'));
    expect(frames.map((f) => Number(f.id))).toEqual([a.id, inside!.id]);
    const later = warn(app, 'later');
    expect(Number((await s.next()).id)).toBe(later.id);   // the queued copy of `inside` was dropped
    await s.close();
  });

  it('a listener is removed when the client goes away', async () => {
    const app = plainApp('abort');
    const hono = mount(app);
    const s = await open(hono, '/api/events');
    await s.hello();
    await s.close();
    await new Promise((r) => setTimeout(r, 20));
    warn(app, 'after close');
    expect((app.events as unknown as { listeners: Set<unknown> }).listeners.size).toBe(0);
  });
});

describe('GET /api/events: filters', () => {
  it('taskId keeps only that task\'s events and message frames', async () => {
    const app = plainApp('filter');
    const hono = mount(app);
    warn(app, 'x0', 't_x'); const y0 = warn(app, 'y0', 't_y');
    const s = await open(hono, '/api/events?taskId=t_y');
    await s.hello();
    expect(Number((await s.next()).id)).toBe(y0.id);
    warn(app, 'x1', 't_x');
    app.events.message({ taskId: 't_x', phaseRunId: 'p', line: 1, sdk: { n: 'x' } });
    app.events.message({ taskId: 't_y', phaseRunId: 'p', line: 2, sdk: { n: 'y' } });
    const y1 = warn(app, 'y1', 't_y');
    const msg = await s.next();
    expect(msg.event).toBe('message');
    expect(msg.id).toBeUndefined();
    expect(JSON.parse(msg.data)).toMatchObject({ taskId: 't_y', sdk: { n: 'y' } });
    expect(Number((await s.next()).id)).toBe(y1.id);
    await s.close();
  });

  it('messages=0 drops message frames, the default keeps them', async () => {
    const app = plainApp('msgs');
    const hono = mount(app);
    const off = await open(hono, '/api/events?messages=0');
    const on = await open(hono, '/api/events');
    await off.hello(); await on.hello();
    app.events.message({ taskId: 't', phaseRunId: 'p', line: 1, sdk: {} });
    const e = warn(app, 'after');
    const offFrames = await off.until(marker('after'));
    expect(offFrames.map((f) => f.event)).toEqual(['engine.warning']);
    expect(Number(offFrames[0]!.id)).toBe(e.id);
    expect((await on.until(marker('after'))).map((f) => f.event)).toEqual(['message', 'engine.warning']);
    await off.close(); await on.close();
  });
});

describe('snapshot cut: eventId on GET /api/tasks and GET /api/hil', () => {
  /** A task waiting on its refine checkpoint: one open HIL request, status and current phase set. */
  async function withOpenHil() {
    const dir = tmpDir('sdlc-sse-cut-');
    const repo = makeRepo(dir, { 'a.txt': 'x\n' });
    const app = testApp(dir, new FakeRunner(() => ({ act: () => ({ structured: { questions: [{ question: 'Which file?', header: 'File' }], suggestedPrompt: 'p', assumptions: [] } }) })), {}, new FakeGitHub(repo));
    const task = await app.engine.createTask({ prompt: 'x', repoPath: repo, pipeline: 'standard', baseRemote: null });
    await app.engine.advance(task.id);
    return { app, task, hono: mount(app) };
  }

  it('is 0, a number, before any event', async () => {
    const app = plainApp('cut-empty');
    const hono = mount(app);
    expect(await (await hono.request('/api/tasks')).json()).toEqual({ tasks: [], archivedCount: 0, eventId: 0 });
    expect(await (await hono.request('/api/hil')).json()).toEqual({ requests: [], eventId: 0 });
  });

  it('equals the last event id, next to the unchanged payload', async () => {
    const { app, task, hono } = await withOpenHil();
    const t = await (await hono.request('/api/tasks')).json() as { tasks: Record<string, unknown>[]; eventId: number };
    expect(Object.keys(t).sort()).toEqual(['archivedCount', 'eventId', 'tasks']);
    expect(t.eventId).toBe(app.events.lastId());
    expect(t.eventId).toBeGreaterThan(0);
    expect(t.tasks).toHaveLength(1);
    expect(t.tasks[0]).toMatchObject({ id: task.id, status: app.store.getTask(task.id)!.status, openHil: 1, currentPhase: expect.any(String) });

    const h = await (await hono.request('/api/hil')).json() as { requests: { id: string; task: { id: string } }[]; eventId: number };
    expect(Object.keys(h).sort()).toEqual(['eventId', 'requests']);
    expect(h.eventId).toBe(app.events.lastId());
    expect(h.requests.map((r) => r.id)).toEqual(app.store.openHilForTask(task.id).map((r) => r.id));
    expect(h.requests[0]!.task.id).toBe(task.id);

    // a later event moves the cut
    const e = warn(app, 'later');
    expect((await (await hono.request('/api/tasks')).json() as { eventId: number }).eventId).toBe(e.id);
  });

  it('?status= still filters the task list', async () => {
    const { app, task, hono } = await withOpenHil();
    const status = app.store.getTask(task.id)!.status;
    const hit = await (await hono.request(`/api/tasks?status=${status}`)).json() as { tasks: { id: string }[]; eventId: number };
    expect(hit.tasks.map((x) => x.id)).toEqual([task.id]);
    const miss = await (await hono.request('/api/tasks?status=merged')).json() as { tasks: unknown[]; eventId: number };
    expect(miss).toEqual({ tasks: [], archivedCount: 0, eventId: app.events.lastId() });
  });
});

describe('CLI tail() against the new hello', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  it('skips hello, passes events and messages on, and stops on until', async () => {
    const app = plainApp('cli');
    const hono = mount(app);
    globalThis.fetch = ((input: string, init?: RequestInit) => hono.request(input, init)) as typeof fetch;
    const before = warn(app, 'before', 't_cli');
    warn(app, 'other', 't_other');
    const client = new ServerClient('http://sdlc.test', 'tok');
    const got: SdlcEvent[] = []; const msgs: unknown[] = [];
    const done = client.tail('t_cli', (e) => got.push(e), (m) => msgs.push(m), (e) => (e.payload as { message: string }).message === 'stop');
    await new Promise((r) => setTimeout(r, 20));
    app.events.message({ taskId: 't_cli', phaseRunId: 'p', line: 1, sdk: { hi: 1 } });
    warn(app, 'live', 't_cli');
    warn(app, 'stop', 't_cli');
    await done;
    expect(got.map((e) => (e.payload as { message: string }).message)).toEqual(['before', 'live', 'stop']);
    expect(got[0]!.id).toBe(before.id);
    expect(msgs).toHaveLength(1);
  });
});
