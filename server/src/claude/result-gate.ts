import type { SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import type { UnfinishedSubagent } from '@sdlc/shared';

/**
 * Decides which `result` of a Claude session is the result of the phase.
 *
 * The SDK emits one `result` per turn, and a session whose subagents run in the background goes on after its first
 * one: every answer that comes back starts another turn with another result. The gate sits between the SDK stream and
 * `ClaudeRunHandle.messages` and holds a result back until every subagent has finished and the main session has seen
 * its answer. Consumers get exactly one `type: 'result'`, always last.
 *
 * Nothing here knows about `query()`: the tests drive it with a scripted session.
 */

/** A result that is not the phase result: subagents are still running, or their answers have not been read yet. */
export interface IntermediateResultMessage { type: 'sdlc.intermediate_result'; result: SDKResultMessage; /** Descriptions of the subagents the phase waits for. */ waitingFor: string[] }
/** Comes right before the final result when some subagents did not finish or their answers may have been missed. */
export interface UnfinishedSubagentsMessage { type: 'sdlc.unfinished_subagents'; subagents: UnfinishedSubagent[] }
export type RunMessage = SDKMessage | IntermediateResultMessage | UnfinishedSubagentsMessage;

export const UNFINISHED_REASON: Record<UnfinishedSubagent['reason'], string> = {
  timeout: 'stopped at its time limit',
  session_ended: 'did not finish before the session ended',
  not_delivered: 'finished, but its answer may not have been taken into account',
};

/** What the gate needs from a live session. */
export interface GateSession {
  messages: AsyncIterable<SDKMessage>;
  /** Ask the session to stop one task: a subagent or a command it runs. */
  stopTask(taskId: string): Promise<unknown>;
  interrupt(): Promise<unknown>;
  /** No more input: the session ends on its own. */
  endInput(): void;
  /** End the session now, whatever it is doing. */
  kill(): void;
}

export interface GateOptions {
  /** How long one subagent may run, from its launch. */
  subagentTimeoutMs: number;
  /** The phase asked for structured output, so a result without it is not a proper one. */
  expectsStructured: boolean;
  /** After `stopTask`: how long the subagent may take to end, and the main session to react. */
  stopGraceMs?: number;
  /** Nobody is running, yet an answer was not seen arriving: how long a follow-up turn may take to start. */
  quietMs?: number;
  /** After `interrupt()`: how long the session may take to emit its last result. */
  interruptGraceMs?: number;
}

export const DEFAULT_SUBAGENT_TIMEOUT_MS = 30 * 60_000;
const STOP_GRACE_MS = 2 * 60_000;
/** On the live SDK the follow-up turn starts within half a second, so this is a wide margin. */
const QUIET_MS = 30_000;
const INTERRUPT_GRACE_MS = 30_000;
/** `setTimeout` fires at once for anything longer. The loop recomputes its deadline whenever it wakes up. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** The thread of the main session; a subagent's thread is its `task_id`. */
const MAIN = '';

/**
 * - `live`: running.
 * - `answered`: finished in the background; its notification is queued for the thread in `to`, which has not read it.
 * - `queued`: the notification went into the main conversation without a model call; the next turn reads it.
 * - `seen`: read by the main session in a turn that has not produced an accepted result yet.
 * - `settled`: nothing to wait for.
 */
type RunState = 'live' | 'answered' | 'queued' | 'seen' | 'settled';

/** One run of a subagent. A resumed subagent keeps its task id and gets a new run. */
interface Run {
  taskId: string;
  description: string;
  background: boolean;
  parentTaskId: string | null;
  state: RunState;
  startedAt: number;
  endedAt: number | null;
  /** `cut`: stopped or failed, so there is no answer to miss; `unknown`: it only disappeared from the list. */
  ended: 'completed' | 'cut' | 'unknown' | null;
  stoppedAt: number | null;
  timedOut: boolean;
  /** It was in a `background_tasks_changed` list, so its absence from a later one means it has ended. */
  listed: boolean;
  to: string;
  /** A tool round of the thread in `to` ended after the answer was queued: the next model call there includes it. */
  toolRound: boolean;
}

type TaskFrame = { task_id: string; run_id?: string };
type Origin = { kind: string; runId?: string } | undefined;

const COUNTED_TASKS = new Set(['local_agent', 'local_workflow']);

/** Subagents hold the phase; shells, monitors, housekeeping tasks and a backgrounded main session do not. */
function isCounted(t: { task_type?: string; subagent_type?: string; ambient?: boolean; skip_transcript?: boolean }): boolean {
  return COUNTED_TASKS.has(t.task_type ?? '') && !t.ambient && !t.skip_transcript && t.subagent_type !== 'main-session';
}

function isErrorResult(r: SDKResultMessage): boolean {
  const reason = r.terminal_reason;
  return r.subtype !== 'success' || r.is_error || reason === 'api_error' || reason === 'aborted_streaming' || reason === 'aborted_tools';
}

function errorResult(message: string): SDKResultMessage {
  return {
    type: 'result', subtype: 'error_during_execution', is_error: true,
    session_id: '', uuid: '', duration_ms: 0, duration_api_ms: 0, num_turns: 0, stop_reason: null,
    total_cost_usd: 0, usage: {} as never, modelUsage: {}, permission_denials: [],
    errors: [message],
  } as unknown as SDKResultMessage;
}

/** The subagents of one session and who has read their answers. */
class SubagentTracker {
  private runs = new Map<string, Run>();
  /** Running shell commands of subagents: task id → task id of the subagent. They never hold the phase. */
  private shells = new Map<string, string>();
  /** Last assistant message id per thread: the SDK splits one model response into several messages with the same id. */
  private lastMessageId = new Map<string, string>();

  constructor(private now: () => number) {}

  /** `run_id` tells the runs of a resumed task apart; CLIs that predate it have only the task id. */
  private static key(f: TaskFrame): string { return f.run_id ?? f.task_id; }

  list(): Run[] { return [...this.runs.values()]; }
  live(): Run[] { return this.list().filter((r) => r.state === 'live'); }
  /** Finished, but the main session has not read the answer. One queued for another subagent is that subagent's business. */
  undelivered(): Run[] { return this.list().filter((r) => r.state === 'queued' || (r.state === 'answered' && r.to === MAIN)); }

  onSystem(m: Extract<SDKMessage, { type: 'system' }>): void {
    switch (m.subtype) {
      case 'task_started': {
        if (m.task_type === 'local_bash' && m.parent_task_id) this.shells.set(m.task_id, m.parent_task_id);
        if (!isCounted(m)) { this.runs.delete(SubagentTracker.key(m)); return; }
        const run = this.register(m, { description: m.description, background: !!m.is_backgrounded });
        if (run.state === 'live' && m.parent_task_id) run.parentTaskId = m.parent_task_id;
        return;
      }
      case 'task_updated': {
        const run = this.runs.get(SubagentTracker.key(m));
        if (!run) return;
        if (m.patch.is_backgrounded && run.state === 'live') run.background = true;
        const s = m.patch.status;
        if (s === 'completed' || s === 'failed' || s === 'killed') this.finish(run, s === 'completed' ? 'completed' : 'cut');
        return;
      }
      case 'task_notification': {
        this.shells.delete(m.task_id);
        const run = this.runs.get(SubagentTracker.key(m));
        if (run) this.finish(run, m.status === 'completed' ? 'completed' : 'cut');
        return;
      }
      case 'background_tasks_changed': {
        const present = new Set<string>();
        for (const t of m.tasks) {
          const key = SubagentTracker.key(t);
          if (!isCounted(t)) { this.runs.delete(key); continue; }
          present.add(key);
          const run = this.register(t, { description: t.description, background: true });
          run.listed = true;
          if (run.state === 'live') { run.background = true; if (t.parent_task_id) run.parentTaskId = t.parent_task_id; }
        }
        for (const [key, run] of this.runs) if (run.listed && run.state === 'live' && !present.has(key)) this.finish(run, 'unknown');
        return;
      }
      default:
    }
  }

  /** A known run is returned as it is, so a late frame never reopens a finished one. */
  private register(f: TaskFrame, o: { description: string; background: boolean }): Run {
    const key = SubagentTracker.key(f);
    let run = this.runs.get(key);
    if (!run) {
      run = {
        taskId: f.task_id, description: o.description, background: o.background, parentTaskId: null, state: 'live',
        startedAt: this.now(), endedAt: null, ended: null, stoppedAt: null, timedOut: false, listed: false, to: MAIN, toolRound: false,
      };
      this.runs.set(key, run);
    }
    return run;
  }

  private finish(run: Run, how: Run['ended']): void {
    if (run.ended) return;
    run.endedAt = this.now();
    run.ended = how;
    if (run.state !== 'live') return;   // it ignored the stop for so long that nobody waits for it any more: still a timeout
    if (how === 'completed') run.timedOut = false;   // it made it just before the stop reached it
    // what this subagent did not read before it ended goes to the main session
    for (const r of this.runs.values()) if (r.state === 'answered' && r.to === run.taskId) { r.to = MAIN; r.toolRound = false; }
    // a synchronous subagent answers with its tool result: there is no notification to wait for
    run.state = run.background ? 'answered' : 'settled';
    // the launcher gets the answer while it is running; an unknown or finished one counts as no parent
    run.to = run.parentTaskId && this.liveTask(run.parentTaskId) ? run.parentTaskId : MAIN;
  }

  shellsOf(taskId: string): string[] { return [...this.shells].filter(([, parent]) => parent === taskId).map(([id]) => id); }

  liveTask(taskId: string): Run | undefined { return this.live().find((r) => r.taskId === taskId); }

  /** A `user` message with tool results: queued notifications of that thread go into its next model call. */
  onToolResults(thread: string): void {
    for (const r of this.runs.values()) if (r.state === 'answered' && r.to === thread) r.toolRound = true;
  }

  /**
   * A new model response in a thread. When a tool round ended between a subagent's notification and this response, the
   * notification went into the running turn and gets no result of its own: that is how Claude Code drains its queue.
   */
  onAssistant(thread: string, messageId: string | undefined): void {
    if (!messageId || this.lastMessageId.get(thread) === messageId) return;
    this.lastMessageId.set(thread, messageId);
    for (const r of this.runs.values()) {
      if (r.state !== 'answered' || r.to !== thread || !r.toolRound) continue;
      r.state = thread === MAIN ? 'seen' : 'settled';   // read by another subagent: its own answer carries it on
    }
  }

  onTurnStart(): void { for (const r of this.runs.values()) if (r.state === 'queued') r.state = 'seen'; }

  /** The end of a main turn; `origin` names the notification the turn was about. */
  onResult(r: SDKResultMessage): void {
    for (const run of this.runs.values()) if (run.to === MAIN) run.toolRound = false;
    const origin = r.origin as Origin;
    const run = origin?.kind === 'task-notification' && origin.runId ? this.runs.get(origin.runId) : undefined;
    if (run && (run.state === 'answered' || run.state === 'queued')) run.state = r.num_turns > 0 ? 'seen' : 'queued';
  }

  /** A proper result was taken: it accounts for everything the main session has read so far. */
  settleSeen(): void { for (const r of this.runs.values()) if (r.state === 'seen') r.state = 'settled'; }

  /** Does the main session sit in a tool call until this run ends? */
  blocksMain(run: Run): boolean {
    if (run.background) return false;
    const parent = run.parentTaskId ? this.list().filter((r) => r.taskId === run.parentTaskId).at(-1) : undefined;
    // once its launcher has ended, the main session waits for that one's tool result, not for this run
    return !parent || parent === run || (!parent.ended && this.blocksMain(parent));
  }

  unfinished(): UnfinishedSubagent[] {
    return this.list().flatMap((r): UnfinishedSubagent[] =>
      r.timedOut ? [{ description: r.description, reason: 'timeout' }]
      : r.state === 'live' || (r.state !== 'settled' && r.ended === 'cut') ? [{ description: r.description, reason: 'session_ended' }]
      : r.state !== 'settled' ? [{ description: r.description, reason: 'not_delivered' }]
      : []);
  }
}

export interface GatedSession {
  messages: AsyncIterable<RunMessage>;
  interrupt(): Promise<void>;
  abort(): void;
}

export function runSession(session: GateSession, opts: GateOptions): GatedSession {
  const { subagentTimeoutMs, expectsStructured, stopGraceMs = STOP_GRACE_MS, quietMs = QUIET_MS, interruptGraceMs = INTERRUPT_GRACE_MS } = opts;
  const now = () => performance.now();   // monotonic: a clock change or a suspended laptop does not use up the limits
  const agents = new SubagentTracker(now);

  let aborted = false;
  let interruptedAt: number | null = null;
  let interruptReturned = false;

  /** The main session is working on a turn. It starts in one: the prompt is already queued. */
  let inTurn = true;
  /** A result that is not about a notification was received. A resumed session may first report on subagents of its previous process. */
  let promptAnswered = false;
  let held: SDKResultMessage | null = null;
  let heldAnswersPrompt = false;
  let heldIsProper = false;
  /** Any message of the main session, tool results included. */
  let lastMainAt = now();
  /** A message that shows the model at work: it is not blocked on a tool call. */
  let lastResponseAt = now();
  let lastResultAt = now();
  let costUsd = 0;
  let turns = 0;

  // ---- waiting for the stream, a deadline or a control call, whichever comes first
  let arrived: { r: IteratorResult<SDKMessage> } | { error: unknown } | null = null;
  let reading = false;
  let poked = false;
  let wake: (() => void) | null = null;
  const poke = () => { poked = true; wake?.(); };

  function observe(m: SDKMessage): void {
    if (m.type === 'system') {
      if (m.subtype === 'init') { inTurn = true; lastMainAt = lastResponseAt = now(); agents.onTurnStart(); }
      else agents.onSystem(m);
      return;
    }
    if (m.type === 'assistant' || m.type === 'user') {
      const thread = m.parent_tool_use_id ? (m as { agent_id?: string }).agent_id : MAIN;
      if (thread === undefined) return;
      if (thread === MAIN) {
        lastMainAt = now();
        if (m.type === 'assistant') { inTurn = true; lastResponseAt = now(); }   // not `user`: one echoed after a result has no turn behind it, and would hold the phase forever
      }
      if (m.type === 'assistant') agents.onAssistant(thread, m.message.id);
      else if (Array.isArray(m.message.content) && m.message.content.some((b) => b.type === 'tool_result')) agents.onToolResults(thread);
      return;
    }
    if (m.type === 'result') {
      inTurn = false;
      lastMainAt = lastResponseAt = lastResultAt = now();
      costUsd = Math.max(costUsd, m.total_cost_usd ?? 0);   // cumulative; a crash result may carry zero
      turns += m.num_turns ?? 0;
      agents.onResult(m);
      if ((m.origin as Origin)?.kind !== 'task-notification') promptAnswered = true;
      // an empty turn or one without the structured output never replaces a proper result, and an empty one replaces nothing
      const proper = m.num_turns > 0 && (!expectsStructured || (m as { structured_output?: unknown }).structured_output !== undefined);
      if (!held || !heldAnswersPrompt || proper || (!heldIsProper && m.num_turns > 0)) {
        held = m; heldAnswersPrompt = promptAnswered; heldIsProper = proper;
        if (proper) agents.settleSeen();
      }
    }
  }

  function stop(run: Run): void {
    run.stoppedAt = now(); run.timedOut = true;
    // Stopping a synchronous subagent leaves the command it is running behind, even after the session has ended: a hung
    // command is the likely reason for the timeout, so it is stopped as well.
    // A rejected call is the same as an unanswered one: the grace period decides
    for (const id of [run.taskId, ...agents.shellsOf(run.taskId)]) void (async () => session.stopTask(id))().catch(() => {});
  }

  /** The result to end with, or the next moment at which the answer may change without a message. */
  function step(): { end: SDKResultMessage } | { at: number } {
    const t = now();
    let at = Infinity;
    const due = (when: number) => { if (t >= when) return true; at = Math.min(at, when); return false; };

    if (aborted) return { end: held ?? errorResult('aborted') };
    if (interruptedAt !== null) {
      // with no turn to interrupt the session has nothing more to say: it stays silent after an interrupt
      if (interruptReturned && !inTurn && held) return { end: held };
      if (due(interruptedAt + interruptGraceMs)) return { end: held ?? errorResult('interrupted; the session did not answer') };
      return { at };
    }

    for (const run of agents.live()) {
      if (run.stoppedAt === null) { if (due(run.startedAt + subagentTimeoutMs)) { stop(run); due(run.stoppedAt! + stopGraceMs); } }
      else if (due(run.stoppedAt + stopGraceMs)) run.state = 'settled';   // it ignores the stop: it no longer holds the phase
    }

    const live = agents.live();
    if (inTurn) {
      // the main session was blocked on a subagent that was stopped, and has not reacted: nothing else can wake it up.
      // Once it does react it may go on for as long as it needs, like any session without subagents. Parallel subagents
      // return their tool results one by one, so a tool result counts as a reaction only after the stopped one has ended
      const reacted = (r: Run) => lastResponseAt >= r.stoppedAt! || (r.endedAt !== null && lastMainAt >= r.endedAt);
      const stopped = agents.list().filter((r) => r.stoppedAt !== null && !reacted(r) && agents.blocksMain(r));
      if (stopped.length && live.every((r) => r.stoppedAt !== null)) {
        const since = Math.max(...agents.list().map((r) => Math.max(r.stoppedAt ?? 0, r.endedAt ?? 0)));
        if (due(since + stopGraceMs)) return { end: held ?? errorResult('the session gave no result after its subagents were stopped at their time limit') };
      }
      return { at };
    }
    if (!held || live.length) return { at };
    if (!agents.undelivered().length && promptAnswered) return { end: held };
    // everybody has finished, but an answer was not seen arriving: give the follow-up turn a chance to start, no longer
    if (due(Math.max(lastResultAt, ...agents.list().map((r) => r.endedAt ?? 0)) + quietMs)) return { end: held };
    return { at };
  }

  const waitingFor = () => [...agents.live(), ...agents.undelivered()].map((r) => r.description);

  async function* messages(): AsyncGenerator<RunMessage> {
    const it = session.messages[Symbol.asyncIterator]();
    const read = () => {
      reading = true;
      const got = (a: NonNullable<typeof arrived>) => { arrived = a; reading = false; wake?.(); };
      it.next().then((r) => got({ r }), (error: unknown) => got({ error }));
    };
    function* finish(r: SDKResultMessage): Generator<RunMessage> {
      // a pending read cannot be cancelled, and `return()` would queue behind it: such a session is killed instead
      if (reading) session.kill(); else session.endInput();
      const subagents = agents.unfinished();
      if (subagents.length) yield { type: 'sdlc.unfinished_subagents', subagents };
      yield { ...r, total_cost_usd: Math.max(costUsd, r.total_cost_usd ?? 0), num_turns: turns };
    }
    try {
      while (true) {
        const s = step();
        if ('end' in s) { yield* finish(s.end); return; }
        if (!reading && !arrived) read();
        if (!arrived && !poked) {
          let timer: NodeJS.Timeout | undefined;
          await new Promise<void>((res) => {
            wake = res;
            if (s.at !== Infinity) timer = setTimeout(res, Math.min(Math.max(s.at - now(), 0), MAX_TIMER_MS));
          });
          wake = null; clearTimeout(timer);
        }
        poked = false;
        if (!arrived || aborted) continue;
        const got: NonNullable<typeof arrived> = arrived;
        arrived = null;
        if ('error' in got) { yield* finish(errorResult(got.error instanceof Error ? got.error.message : String(got.error))); return; }
        if (got.r.done) { if (held) yield* finish(held); return; }
        const m = got.r.value;
        observe(m);
        if (m.type !== 'result') { yield m; continue; }
        if (isErrorResult(m)) { yield* finish(m); return; }
        if (interruptedAt !== null) { yield* finish(held!); return; }
        const after = step();
        if ('end' in after) { yield* finish(after.end); return; }
        yield { type: 'sdlc.intermediate_result', result: m, waitingFor: waitingFor() };
      }
    } finally {
      if (reading) session.kill(); else { session.endInput(); await it.return?.(); }
    }
  }

  return {
    messages: messages(),
    interrupt: async () => {
      interruptedAt ??= now(); poke();
      try { await session.interrupt(); } finally { interruptReturned = true; poke(); }
    },
    abort: () => { aborted = true; session.kill(); poke(); },
  };
}
