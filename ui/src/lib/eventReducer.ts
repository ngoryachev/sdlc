import type { ClaudeQuota, HilRequest, SdlcEvent, Task } from '@sdlc/shared';
import { toTaskSummary } from '@sdlc/shared';
import type { HilRow, TaskRow } from './api.js';
import type { Applies } from './eventSync.js';

/** The pieces of UI state that events change, each loaded with its own cut (the quota has none). */
export const SLICES = ['tasks', 'hil', 'quota'] as const;
export type Slice = typeof SLICES[number];
export interface LiveState { tasks: TaskRow[]; hil: HilRow[]; quota: ClaudeQuota | null }

export const ALL_SLICES: Applies<Slice> = { tasks: true, hil: true, quota: true };

/**
 * One event over the state, pure. Only the slices in `applies` change: a slice whose cut already covers the event
 * holds its effect, and applying it again would lay an older value over a newer one.
 *
 * `openHil` belongs to the task rows (the tasks slice), the HIL list to the hil slice, so the two can have different
 * cuts. `hil.requested` raises `openHil` only when the tasks slice applies it, and, when the hil slice applies it as
 * well, only if the request is not in the list yet: the same request counted twice would leave a phantom open HIL.
 * `hil.answered`/`hil.expired` mirror that: they lower it only if the request was in the list, or, when the hil
 * slice already holds the answer (its cut covers the event) but the task rows do not, on the tasks slice alone.
 */
export function reduceEvent(s: LiveState, e: SdlcEvent, applies: Applies<Slice> = ALL_SLICES): LiveState {
  let { tasks, hil, quota } = s;
  // the event carries a full Task; only its summary enters the list, so prompts and the like never reach the store
  const upsertTask = (task: Task) => {
    const i = tasks.findIndex((x) => x.id === task.id);
    const prev = i >= 0 ? tasks[i]! : null;
    const row: TaskRow = toTaskSummary(task, { openHil: prev?.openHil ?? 0, currentPhase: prev?.currentPhase ?? null });
    tasks = i >= 0 ? tasks.map((x, j) => (j === i ? row : x)) : [row, ...tasks];
  };
  const bumpOpenHil = (taskId: string, by: number) => { tasks = tasks.map((t) => (t.id === taskId ? { ...t, openHil: Math.max(0, t.openHil + by) } : t)); };
  switch (e.type) {
    case 'task.created': case 'task.status': case 'task.updated':
      if (applies.tasks) upsertTask((e.payload as { task: Task }).task);
      break;
    case 'task.branch': { if (!applies.tasks) break; const p = e.payload as { taskId: string; to: string }; tasks = tasks.map((t) => (t.id === p.taskId ? { ...t, branch: p.to } : t)); break; }
    case 'task.cost': { if (!applies.tasks) break; const p = e.payload as { taskId: string; totalCostUsd: number }; tasks = tasks.map((t) => (t.id === p.taskId ? { ...t, totalCostUsd: p.totalCostUsd } : t)); break; }
    case 'phase.started': { if (!applies.tasks) break; const p = e.payload as { phaseRun: { taskId: string; phaseName: string } }; tasks = tasks.map((t) => (t.id === p.phaseRun.taskId ? { ...t, currentPhase: p.phaseRun.phaseName } : t)); break; }
    case 'hil.requested': {
      const h = (e.payload as { hil: HilRequest }).hil;
      const known = hil.some((x) => x.id === h.id);
      if (applies.tasks && !(applies.hil && known)) bumpOpenHil(h.taskId, +1);
      if (applies.hil) {
        const task = tasks.find((t) => t.id === h.taskId);
        hil = [{ ...h, task: { id: h.taskId, title: task?.title ?? h.title, status: task?.status ?? '', jiraUrl: null, branchUrl: null, prUrl: task?.prUrl ?? null, prNumber: task?.prNumber ?? null, prAuthor: task?.prAuthor ?? null } }, ...hil.filter((x) => x.id !== h.id)];
      }
      break;
    }
    case 'hil.answered': case 'hil.expired': {
      const h = (e.payload as { hil: HilRequest }).hil;
      const had = hil.some((x) => x.id === h.id);
      if (applies.tasks && (applies.hil ? had : true)) bumpOpenHil(h.taskId, -1);
      if (applies.hil) hil = hil.filter((x) => x.id !== h.id);
      break;
    }
    case 'claude.quota': if (applies.quota) quota = (e.payload as { quota: ClaudeQuota }).quota; break;
    default: break;
  }
  return { tasks, hil, quota };
}
