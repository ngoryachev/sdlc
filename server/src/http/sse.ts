import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { SseHello } from '@sdlc/shared';
import type { EventBus } from '../store/events.js';

interface Frame { id?: string; event: string; data: string }

/**
 * `/api/events`: `hello`, then the stored events after `since` (at most 1000), then live events and SDK message frames.
 *
 * The subscription is taken before the replay is read, and both happen before the first `await`: an event emitted
 * while the replay is being written is queued, never lost, and a queued event the replay already carried is
 * dropped by id. `hello.lastId` is the last event id at subscription time (replay ids are `<= lastId`, queued ones
 * `> lastId`); `hello.truncated` says more than the limit followed `since`, so the replay stops short of `lastId`.
 */
export function sseHandler(events: EventBus) {
  return (c: Context) => {
    const since = Number(c.req.header('Last-Event-ID') ?? c.req.query('since') ?? 0) || 0;
    const taskId = c.req.query('taskId') || undefined;
    const withMessages = c.req.query('messages') !== '0';
    return streamSSE(c, async (stream) => {
      let closed = false;
      const queue: Array<{ seq: number | null; frame: Frame }> = [];
      let wake: (() => void) | null = null;
      const push = (seq: number | null, frame: Frame) => { queue.push({ seq, frame }); wake?.(); };
      stream.onAbort(() => { closed = true; wake?.(); });
      // subscribe first: from here on every emitted event is queued
      const off1 = events.on((e) => { if (!taskId || e.taskId === taskId) push(e.id, { id: String(e.id), event: e.type, data: JSON.stringify(e) }); });
      const off2 = withMessages ? events.onMessage((m) => { if (!taskId || m.taskId === taskId) push(null, { event: 'message', data: JSON.stringify(m) }); }) : () => {};
      try {
        // still synchronous with the subscription: no emit can fall between it, lastId() and the replay read
        const lastId = events.lastId();
        const { events: replay, truncated } = events.replayPage(since, taskId);
        // queued ids are all > lastId; with an empty replay, a `since` above lastId (the database was reset) must not hide them
        const replayedUpTo = replay.length ? replay[replay.length - 1]!.id : Math.min(since, lastId);
        const hello: SseHello = { since, lastId, truncated };
        await stream.writeSSE({ event: 'hello', data: JSON.stringify(hello), retry: 2000 });
        for (const e of replay) { if (closed) break; await stream.writeSSE({ id: String(e.id), event: e.type, data: JSON.stringify(e) }); }
        while (!closed) {
          if (!queue.length) {
            await Promise.race([new Promise<void>((r) => { wake = r; }), new Promise<void>((r) => setTimeout(r, 15_000))]);
            wake = null;
            if (!queue.length && !closed) { await stream.writeSSE({ event: 'ping', data: '' }); continue; }
          }
          while (queue.length && !closed) {
            const { seq, frame } = queue.shift()!;
            if (seq !== null && seq <= replayedUpTo) continue;   // already sent by the replay; message frames have no id
            await stream.writeSSE(frame);
          }
        }
      } finally { off1(); off2(); }
    });
  };
}
