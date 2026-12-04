import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { GateSession } from '../../server/src/claude/result-gate.js';

type Msg = Record<string, unknown>;
export interface TaskOpts { run?: string; type?: string; background?: boolean; parent?: string; ambient?: boolean; subagentType?: string; description?: string }

/**
 * A live Claude session played by hand: the test emits what the CLI would write, the gate reads it. Frames have the
 * shapes and the order seen on the live SDK 0.3.330. `messages` is an async generator, like the SDK's `Query`: its
 * `return()` waits behind a pending `next()`, so a gate that awaits it hangs here as it would there.
 */
export class FakeSession implements GateSession {
  stopped: string[] = [];
  interrupts = 0;
  inputEnded = false;
  killed = false;
  onStop: (taskId: string) => unknown = () => {};
  onInterrupt: () => unknown = () => {};

  private queue: ({ m: SDKMessage } | { end: true } | { error: Error })[] = [];
  private wake: (() => void) | null = null;
  private n = 0;
  readonly messages: AsyncGenerator<SDKMessage>;

  constructor(readonly sessionId = 'fake-session') { this.messages = this.stream(); }

  private async *stream(): AsyncGenerator<SDKMessage> {
    while (true) {
      const next = this.queue.shift();
      if (!next) { await new Promise<void>((res) => { this.wake = res; }); this.wake = null; continue; }
      if ('error' in next) throw next.error;
      if ('end' in next) return;
      yield next.m;
    }
  }
  private put(x: (typeof this.queue)[number]) { this.queue.push(x); this.wake?.(); }

  // ---- what the gate calls
  async stopTask(taskId: string) { this.stopped.push(taskId); await this.onStop(taskId); }
  async interrupt() { this.interrupts++; await this.onInterrupt(); }
  endInput() { this.inputEnded = true; }
  kill() { if (!this.killed) { this.killed = true; this.put({ error: new Error('Claude Code process aborted by user') }); } }

  // ---- what the CLI writes
  emit(m: Msg): this { this.put({ m: { session_id: this.sessionId, uuid: `u${this.n++}`, ...m } as unknown as SDKMessage }); return this; }
  end() { this.put({ end: true }); }
  crash(message: string) { this.put({ error: new Error(message) }); }

  init() { return this.emit({ type: 'system', subtype: 'init', model: 'fake', permissionMode: 'default', tools: [] }); }
  /** One model response; `agent` is the task id of the subagent it belongs to. */
  assistant(text = 'text', o: { id?: string; agent?: string } = {}) {
    return this.emit({ type: 'assistant', ...thread(o.agent), message: { id: o.id ?? `msg${this.n}`, role: 'assistant', content: [{ type: 'text', text }] } });
  }
  toolResult(o: { agent?: string } = {}) {
    return this.emit({ type: 'user', ...thread(o.agent), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu', content: 'ok' }] } });
  }
  started(id: string, o: TaskOpts = {}) {
    return this.emit({ type: 'system', subtype: 'task_started', task_id: id, run_id: o.run ?? `${id}-1`, description: o.description ?? `check ${id}`,
      task_type: o.type ?? 'local_agent', subagent_type: o.subagentType ?? 'general-purpose', is_backgrounded: o.background ?? true, parent_task_id: o.parent, ambient: o.ambient });
  }
  updated(id: string, patch: Msg, run = `${id}-1`) { return this.emit({ type: 'system', subtype: 'task_updated', task_id: id, run_id: run, patch }); }
  notified(id: string, status: 'completed' | 'failed' | 'stopped' = 'completed', run = `${id}-1`) {
    return this.emit({ type: 'system', subtype: 'task_notification', task_id: id, run_id: run, status, summary: 'answer', output_file: '' });
  }
  /** `background_tasks_changed`: everything that runs in the background now. */
  level(tasks: ({ id: string } & TaskOpts)[]) {
    return this.emit({ type: 'system', subtype: 'background_tasks_changed', tasks: tasks.map((t) => ({ task_id: t.id, run_id: t.run ?? `${t.id}-1`,
      task_type: t.type ?? 'local_agent', subagent_type: t.subagentType ?? 'general-purpose', description: t.description ?? `check ${t.id}`, parent_task_id: t.parent, ambient: t.ambient })) });
  }
  /** `about`: the run whose notification the turn answered. */
  result(text: string, o: { structured?: unknown; turns?: number; cost?: number; about?: string; extra?: Msg } = {}) {
    return this.emit({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: o.turns ?? 1, stop_reason: null, total_cost_usd: o.cost ?? 0.01,
      usage: {}, modelUsage: {}, permission_denials: [], result: text, structured_output: o.structured, terminal_reason: 'completed',
      ...(o.about ? { origin: { kind: 'task-notification', runId: o.about } } : {}), ...o.extra });
  }
}

const thread = (agent?: string) => (agent ? { parent_tool_use_id: `tu-${agent}`, agent_id: agent } : { parent_tool_use_id: null });
