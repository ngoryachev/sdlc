import type { DatabaseSync } from 'node:sqlite';
import type { EventPayloads, EventType, MessageFrame, SdlcEvent, WithEventCut } from '@sdlc/shared';
import { nowIso } from './ids.js';

export type EventListener = (e: SdlcEvent) => void;
export type MessageListener = (m: MessageFrame) => void;

/** Persists small events to SQLite and fans them out in-process. SDK message frames are fan-out only. */
export class EventBus {
  private listeners = new Set<EventListener>();
  private msgListeners = new Set<MessageListener>();
  constructor(private db: DatabaseSync) {}

  emit<T extends EventType>(type: T, payload: EventPayloads[T], ids: { taskId?: string | null; phaseRunId?: string | null } = {}): SdlcEvent<T> {
    const ts = nowIso();
    const res = this.db.prepare('INSERT INTO events (task_id, phase_run_id, ts, type, payload) VALUES (?,?,?,?,?)')
      .run(ids.taskId ?? null, ids.phaseRunId ?? null, ts, type, JSON.stringify(payload));
    const e: SdlcEvent<T> = { id: Number(res.lastInsertRowid), ts, type, taskId: ids.taskId ?? null, phaseRunId: ids.phaseRunId ?? null, payload };
    for (const l of this.listeners) { try { l(e); } catch (err) { console.error('[events] listener failed', err); } }
    return e;
  }

  message(m: MessageFrame) {
    for (const l of this.msgListeners) { try { l(m); } catch (err) { console.error('[events] message listener failed', err); } }
  }

  on(l: EventListener): () => void { this.listeners.add(l); return () => this.listeners.delete(l); }
  onMessage(l: MessageListener): () => void { this.msgListeners.add(l); return () => this.msgListeners.delete(l); }

  lastId(): number { return Number((this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM events').get() as { id: number }).id); }

  /** Up to `limit` events after `since`, oldest first; `/api/events/history` and the CLI rely on this shape. */
  replay(since: number, taskId?: string, limit = 1000): SdlcEvent[] {
    return this.replayPage(since, taskId, limit).events;
  }

  /**
   * Like `replay`, plus whether more than `limit` events (of `taskId`, when given) follow `since`. Reads `limit + 1`
   * rows with the same filter, so `truncated` never confuses "exactly `limit`" with "more than `limit`".
   */
  replayPage(since: number, taskId?: string, limit = 1000): { events: SdlcEvent[]; truncated: boolean } {
    const rows = (taskId
      ? this.db.prepare('SELECT * FROM events WHERE id > ? AND task_id = ? ORDER BY id LIMIT ?').all(since, taskId, limit + 1)
      : this.db.prepare('SELECT * FROM events WHERE id > ? ORDER BY id LIMIT ?').all(since, limit + 1)) as Record<string, unknown>[];
    const truncated = rows.length > limit;
    return { events: (truncated ? rows.slice(0, limit) : rows).map(toEvent), truncated };
  }

  /**
   * The snapshot contract for read endpoints: runs `read` and stamps its result with `eventId`, the last event id,
   * read right after it with nothing in between. `read` must be synchronous (node:sqlite is): no event can be
   * emitted between the two reads, so every event with `id <= eventId` is reflected in the state and none with a
   * larger id is. A client applies only events with `id > eventId` over it. `eventId` is 0 with no events.
   */
  withEventCut<T extends object & { then?: never }>(read: () => T): WithEventCut<T> {
    const state = read();
    return { ...state, eventId: this.lastId() };
  }

  /** A task's events of the given types, oldest first: for callers that must tell what the task itself did (notifiers). */
  ofType(taskId: string, types: EventType[], limit = 500): SdlcEvent[] {
    if (!types.length) return [];
    const holes = types.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT * FROM events WHERE task_id = ? AND type IN (${holes}) ORDER BY id LIMIT ?`).all(taskId, ...types, limit);
    return (rows as Record<string, unknown>[]).map(toEvent);
  }
}

function toEvent(r: Record<string, unknown>): SdlcEvent {
  return {
    id: r.id as number, ts: r.ts as string, type: r.type as EventType, taskId: (r.task_id as string) ?? null,
    phaseRunId: (r.phase_run_id as string) ?? null, payload: JSON.parse(r.payload as string),
  };
}
