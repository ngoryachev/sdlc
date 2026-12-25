import type { ClaudeQuota, HilRequest, PhaseRun, Task } from './types.js';

export type EventType =
  | 'task.created' | 'task.status' | 'task.updated' | 'task.cost' | 'task.worktree' | 'task.branch' | 'task.docker'
  | 'phase.started' | 'phase.progress' | 'phase.finished' | 'phase.paused' | 'phase.resumed'
  | 'hil.requested' | 'hil.answered' | 'hil.expired' | 'hil.reminder'
  | 'git.committed' | 'git.pushed' | 'git.pr_created' | 'git.merged'
  | 'notifier.sent' | 'notifier.error'
  | 'engine.warning' | 'engine.error'
  | 'claude.quota';

export interface EventPayloads {
  'task.created': { task: Task };
  'task.status': { task: Task; from: string; to: string };
  'task.updated': { task: Task; change: string };
  'task.cost': { taskId: string; totalCostUsd: number };
  'task.worktree': { taskId: string; action: 'removed' | 'recreated'; branchDeleted?: boolean };
  'task.branch': { taskId: string; from: string; to: string };
  /** Docker compose containers of the task's worktree stopped and removed (volumes kept) after the task ended. */
  'task.docker': { taskId: string; stopped: number; projects: string[] };
  'phase.started': { phaseRun: PhaseRun };
  'phase.progress': { phaseRunId: string; toolName: string; summary: string };
  'phase.finished': { phaseRun: PhaseRun };
  'phase.paused': { phaseRun: PhaseRun; reason: string };
  'phase.resumed': { phaseRun: PhaseRun };
  'hil.requested': { hil: HilRequest };
  'hil.answered': { hil: HilRequest };
  'hil.expired': { hil: HilRequest };
  'hil.reminder': { hil: HilRequest };
  'git.committed': { taskId: string; sha: string; message: string };
  'git.pushed': { taskId: string; branch: string };
  'git.pr_created': { taskId: string; url: string; number: number };
  'git.merged': { taskId: string; method: string; into: string; via: 'pr' | 'local' | 'external' };
  'notifier.sent': { channel: string; hilId?: string };
  'notifier.error': { channel: string; message: string };
  'engine.warning': { taskId?: string; message: string };
  'engine.error': { taskId?: string; phaseRunId?: string; message: string; stack?: string };
  'claude.quota': { quota: ClaudeQuota };
}

export interface SdlcEvent<T extends EventType = EventType> {
  id: number;
  ts: string;
  type: T;
  taskId: string | null;
  phaseRunId: string | null;
  payload: EventPayloads[T];
}

/** Live SDK message frame (not persisted in the events table). */
export interface MessageFrame {
  taskId: string;
  phaseRunId: string;
  line: number;
  sdk: unknown;
}

/**
 * The snapshot contract: a state read together with the id of the last event it reflects. Every event with
 * `id <= eventId` is already in the state, and no event with a larger id is. `0` when there are no events yet, never null.
 */
export type WithEventCut<T> = T & { eventId: SdlcEvent['id'] };

/** The first frame of `/api/events`. */
export interface SseHello {
  /** The `since` the server replays from. */
  since: number;
  /** The last event id when the stream subscribed: replay frames have ids `<= lastId`, live ones `> lastId`. `0` with no events. */
  lastId: SdlcEvent['id'];
  /** More than the replay limit followed `since` (for this stream's `taskId`): the replay stops short of `lastId`. */
  truncated: boolean;
}
