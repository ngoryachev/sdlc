import { describe, it, expect, vi } from 'vitest';
import { runSession, type GateOptions, type RunMessage } from '../../server/src/claude/result-gate.js';
import { FakeSession } from '../fakes/fake-session.js';

const A = { answers: ['a'] };
const NONE = { answers: [] };

/** Runs the gate over a hand-played session and collects what the phase sees. */
function play(opts: Partial<GateOptions> = {}) {
  const s = new FakeSession();
  const live = runSession(s, { subagentTimeoutMs: 60_000, expectsStructured: true, stopGraceMs: 60_000, quietMs: 60_000, interruptGraceMs: 60_000, ...opts });
  const seen: RunMessage[] = [];
  let ended = false;
  const done = (async () => { for await (const m of live.messages) seen.push(m); ended = true; })();
  const types = () => seen.map((m) => m.type);
  return {
    s, live, seen, done, types,
    ended: () => ended,
    /** Lets everything already emitted go through; the gate reads without timers. */
    settle: async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); return ended; },
    final: () => { const last = seen.at(-1)!; expect(last.type).toBe('result'); expect(types().filter((t) => t === 'result').length).toBe(1); return last as unknown as { subtype: string; result?: string; structured_output?: unknown; num_turns: number; total_cost_usd: number; errors?: string[] }; },
    unfinished: () => seen.flatMap((m) => (m.type === 'sdlc.unfinished_subagents' ? m.subagents : [])),
    held: () => seen.flatMap((m) => (m.type === 'sdlc.intermediate_result' ? [m] : [])),
  };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('result gate: which result is the phase result', () => {
  it('a session without subagents ends at its first result, at once and with no timer left', async () => {
    const setTimer = vi.spyOn(globalThis, 'setTimeout');
    const p = play();
    p.s.init().assistant('done').toolResult().assistant().result('done', { structured: A, turns: 3, cost: 0.5 });
    await p.done;
    expect(p.types()).toEqual(['system', 'assistant', 'user', 'assistant', 'result']);
    expect(p.final()).toMatchObject({ structured_output: A, num_turns: 3, total_cost_usd: 0.5 });
    expect(p.s.inputEnded).toBe(true);
    expect(p.s.killed).toBe(false);
    expect(setTimer).not.toHaveBeenCalled();
    setTimer.mockRestore();
  });

  it('holds an early result while subagents run and accepts the one that has all the answers', async () => {
    const p = play();
    p.s.init().level([{ id: 'x' }]).started('x').level([{ id: 'x' }, { id: 'y' }]).started('y').toolResult().assistant()
      .result('nothing yet', { structured: NONE, turns: 4, cost: 0.1 });
    expect(await p.settle()).toBe(false);
    expect(p.types()).not.toContain('result');
    expect(p.held().map((h) => h.waitingFor)).toEqual([['check x', 'check y']]);
    expect(p.s.inputEnded).toBe(false);

    p.s.updated('x', { status: 'completed' }).notified('x').level([{ id: 'y' }]).init().assistant().result('x', { structured: { answers: ['x'] }, turns: 2, cost: 0.2, about: 'x-1' });
    expect(await p.settle()).toBe(false);
    p.s.notified('y').level([]).init().assistant().result('x, y', { structured: { answers: ['x', 'y'] }, turns: 2, cost: 0.3, about: 'y-1' });
    await p.done;
    // the cost is cumulative, the turns are per result
    expect(p.final()).toMatchObject({ result: 'x, y', structured_output: { answers: ['x', 'y'] }, num_turns: 8, total_cost_usd: 0.3 });
    expect(p.unfinished()).toEqual([]);
  });

  it('nobody is running, but an answer is undelivered: the result is not accepted', async () => {
    const p = play();
    // the subagent ends while the model writes its last response: the live list is empty, the answer is still queued
    p.s.init().level([{ id: 'x' }]).started('x').toolResult().assistant('writing').notified('x').level([]).toolResult().result('nothing', { structured: NONE });
    expect(await p.settle()).toBe(false);
    expect(p.held().map((h) => h.waitingFor)).toEqual([['check x']]);
    p.s.init().assistant().result('x', { structured: A, about: 'x-1' });
    await p.done;
    expect(p.final().structured_output).toEqual(A);
    expect(p.unfinished()).toEqual([]);
  });

  it('a notification merged into the next turn: its own empty result neither overwrites the proper one nor counts as delivery', async () => {
    const p = play();
    p.s.init().started('x').started('y').started('z').assistant().result('none', { structured: NONE });
    p.s.notified('x').init().notified('y').notified('z').assistant().result('x', { structured: { answers: ['x'] }, about: 'x-1' });
    p.s.init().result('', { turns: 0, about: 'y-1' });
    expect(await p.settle()).toBe(false);
    expect(p.held().at(-1)!.waitingFor).toEqual(['check y', 'check z']);
    p.s.init().assistant().result('all', { structured: { answers: ['x', 'y', 'z'] }, about: 'z-1' });
    await p.done;
    expect(p.final().result).toBe('all');
    expect(p.unfinished()).toEqual([]);
  });

  it('a result without structured output does not overwrite a proper one, and an answer read only there is named', async () => {
    const p = play();
    p.s.init().started('x').assistant().result('early', { structured: NONE }).notified('x').init().assistant().result('prose only', { about: 'x-1' });
    await p.done;
    expect(p.final()).toMatchObject({ result: 'early', structured_output: NONE });
    expect(p.unfinished()).toEqual([{ description: 'check x', reason: 'not_delivered' }]);
  });

  it('while there is no proper result, a later one with something in it is better than the first', async () => {
    const p = play({ quietMs: 20 });
    p.s.init().started('x').assistant().result('early prose').notified('x').init().result('', { turns: 0, about: 'x-1' }).init().assistant().result('prose with x');
    await p.done;
    expect(p.final().result).toBe('prose with x');
  });

  it('a user message echoed after a result does not start a turn', async () => {
    const p = play({ quietMs: 20 });
    p.s.init().started('x').assistant().result('early', { structured: NONE }).emit({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: 'echo' } }).notified('x', 'stopped');
    await p.done;
    expect(p.final().result).toBe('early');
  });

  it('without a schema the later prose result is the proper one', async () => {
    const p = play({ expectsStructured: false });
    p.s.init().started('x').assistant().result('early').notified('x').init().assistant().result('with x', { about: 'x-1' });
    await p.done;
    expect(p.final().result).toBe('with x');
    expect(p.unfinished()).toEqual([]);
  });

  it('an error result ends the phase at once, even with subagents running', async () => {
    for (const extra of [{ subtype: 'error_max_turns', is_error: true, errors: ['limit'] }, { is_error: true, terminal_reason: 'api_error' }, { terminal_reason: 'aborted_tools' }]) {
      const p = play();
      p.s.init().started('x').assistant().result('early', { structured: NONE }).init().result('broken', { extra });
      await p.done;
      expect(p.final()).toMatchObject(extra);
      expect(p.unfinished()).toEqual([{ description: 'check x', reason: 'session_ended' }]);
    }
  });
});

describe('result gate: an answer read inside a running turn', () => {
  it('a tool round and a new response after the notification deliver it: no extra wait, no mark', async () => {
    const p = play();
    p.s.init().started('x').toolResult().assistant('run the tests', { id: 'm1' }).notified('x').toolResult().assistant('x says…', { id: 'm2' }).toolResult().result('x', { structured: A });
    await p.done;
    expect(p.held()).toEqual([]);
    expect(p.unfinished()).toEqual([]);
  });

  it('the rest of a response that was already being written does not', async () => {
    const p = play({ quietMs: 20 });
    // one model response arrives in pieces with the same id, with tool results in between
    p.s.init().started('x').assistant('piece 1', { id: 'm1' }).notified('x').toolResult().assistant('piece 2', { id: 'm1' }).result('nothing', { structured: NONE });
    await p.done;
    expect(p.held().length).toBe(1);
    expect(p.unfinished()).toEqual([{ description: 'check x', reason: 'not_delivered' }]);
  });

  it('the tool round that ended the previous turn does not count for the next one, about another subagent', async () => {
    const p = play();
    p.s.init().started('x').started('y').assistant('writing').notified('x').toolResult().result('nothing', { structured: NONE });
    p.s.notified('y').init().assistant().result('y', { structured: NONE, about: 'y-1' });
    expect(await p.settle()).toBe(false);
    expect(p.held().at(-1)!.waitingFor).toEqual(['check x']);
    p.s.init().assistant().result('x, y', { structured: A, about: 'x-1' });
    await p.done;
    expect(p.unfinished()).toEqual([]);
  });

  it('an answer whose delivery was never confirmed does not hang the phase, and is named', async () => {
    const p = play({ quietMs: 300 });
    p.s.init().started('x').started('y').assistant().notified('x').notified('y').result('maybe', { structured: A });
    await p.settle();
    expect(p.ended()).toBe(false);
    await p.done;
    expect(p.final().structured_output).toEqual(A);
    expect(p.unfinished()).toEqual([{ description: 'check x', reason: 'not_delivered' }, { description: 'check y', reason: 'not_delivered' }]);
    expect(p.s.killed).toBe(true);
  });
});

describe('result gate: what holds the phase', () => {
  it('a background command, a monitor, a housekeeping task and a backgrounded main session do not', async () => {
    const p = play();
    const others = [{ id: 'sh', type: 'local_bash' }, { id: 'mon', type: 'monitor' }, { id: 'dream', ambient: true }, { id: 'main', subagentType: 'main-session' }];
    p.s.init();
    for (const o of others) p.s.started(o.id, o);
    p.s.level(others).assistant().result('done', { structured: A });
    await p.done;
    expect(p.held()).toEqual([]);
    expect(p.final().structured_output).toEqual(A);
    expect(p.unfinished()).toEqual([]);
  });

  it('a synchronous subagent needs no delivery: its answer is the tool result', async () => {
    const p = play();
    p.s.init().assistant().started('x', { background: false }).notified('x').toolResult().assistant().result('x', { structured: A });
    await p.done;
    expect(p.held()).toEqual([]);
  });

  it('a synchronous subagent moved to the background does', async () => {
    const p = play();
    p.s.init().assistant().started('x', { background: false }).updated('x', { is_backgrounded: true }).toolResult().assistant().result('early', { structured: NONE });
    expect(await p.settle()).toBe(false);
    p.s.notified('x').init().assistant().result('x', { structured: A, about: 'x-1' });
    await p.done;
    expect(p.final().structured_output).toEqual(A);
  });

  it('a workflow holds it too', async () => {
    const p = play();
    p.s.init().started('wf', { type: 'local_workflow' }).assistant().result('early', { structured: NONE });
    expect(await p.settle()).toBe(false);
  });

  it('late and reordered frames never reopen a finished run; a resumed subagent is a new run', async () => {
    const p = play();
    p.s.init().started('x', { background: false }).notified('x').toolResult();
    // a late start of the finished run, and the resume (new run id, same task id) whose list entry precedes its start
    p.s.started('x', { background: false }).level([{ id: 'x', run: 'x-2' }]).started('x', { run: 'x-2' }).assistant().result('ready', { structured: NONE });
    expect(await p.settle()).toBe(false);
    expect(p.held()[0]!.waitingFor).toEqual(['check x']);
    p.s.updated('x', { status: 'completed' }, 'x-2').notified('x', 'completed', 'x-2').level([{ id: 'x', run: 'x-2' }]).level([]);
    p.s.init().assistant().result('done', { structured: A, about: 'x-2' });
    await p.done;
    expect(p.final().structured_output).toEqual(A);
    expect(p.unfinished()).toEqual([]);
  });

  it('a missed end of a run is made up for by the next list; the end of an unknown run is ignored', async () => {
    const p = play();
    p.s.init().notified('old', 'stopped').level([{ id: 'x' }, { id: 'y' }]).started('x').started('y').assistant().result('early', { structured: NONE });
    p.s.level([{ id: 'y' }]).init().assistant().result('x', { structured: NONE, about: 'x-1' });
    expect(await p.settle()).toBe(false);
    expect(p.held().at(-1)!.waitingFor).toEqual(['check y']);
    p.s.notified('y').init().assistant().result('x, y', { structured: A, about: 'y-1' });
    await p.done;
    expect(p.unfinished()).toEqual([]);
  });
});

describe('result gate: nested subagents', () => {
  it('the answer of one launched by a running subagent goes to that subagent: no result of the main session is expected for it', async () => {
    const p = play();
    p.s.init().started('outer').assistant().result('early', { structured: NONE });
    p.s.started('inner', { parent: 'outer' }).assistant('working', { agent: 'outer', id: 'o1' }).notified('inner').toolResult({ agent: 'outer' }).assistant('inner says…', { agent: 'outer', id: 'o2' });
    p.s.notified('outer').init().assistant().result('all', { structured: A, about: 'outer-1' });
    await p.done;
    expect(p.final().result).toBe('all');
    expect(p.unfinished()).toEqual([]);
  });

  it('the launcher ended without reading it: the answer goes to the main session, and is waited for there', async () => {
    const p = play();
    p.s.init().started('outer').assistant().result('early', { structured: NONE });
    p.s.started('inner', { parent: 'outer' }).assistant('last words', { agent: 'outer', id: 'o1' }).notified('inner').notified('outer');
    p.s.init().assistant().result('outer only', { structured: NONE, about: 'outer-1' });
    expect(await p.settle()).toBe(false);
    expect(p.held().at(-1)!.waitingFor).toEqual(['check inner']);
    p.s.init().assistant().result('both', { structured: A, about: 'inner-1' });
    await p.done;
    expect(p.unfinished()).toEqual([]);
  });

  it('an unknown or finished launcher counts as none: the main session gets the answer', async () => {
    const p = play();
    p.s.init().started('gone', { background: false }).started('orphan', { parent: 'never-seen' }).started('late', { parent: 'gone' }).notified('gone').toolResult().assistant().result('early', { structured: NONE });
    p.s.notified('orphan').init().assistant().result('1', { structured: NONE, about: 'orphan-1' });
    expect(await p.settle()).toBe(false);
    p.s.notified('late').init().assistant().result('2', { structured: A, about: 'late-1' });
    await p.done;
    expect(p.final().result).toBe('2');
    expect(p.unfinished()).toEqual([]);
  });
});

describe('result gate: the time limit of a subagent', () => {
  const LIMIT = { subagentTimeoutMs: 40, stopGraceMs: 60, quietMs: 60 };

  it('a background subagent is stopped, and the result that accounts for it is accepted and names it', async () => {
    const p = play(LIMIT);
    p.s.onStop = (id) => { p.s.notified(id, 'stopped').level([]).init().assistant().result('x was stopped', { structured: A, about: `${id}-1` }); };
    p.s.init().level([{ id: 'x' }]).started('x').assistant().result('early', { structured: NONE });
    await p.done;
    expect(p.s.stopped).toEqual(['x']);
    expect(p.final().result).toBe('x was stopped');
    expect(p.unfinished()).toEqual([{ description: 'check x', reason: 'timeout' }]);
  });

  it('a synchronous one too; the limit runs from the launch of each', async () => {
    const p = play({ ...LIMIT, subagentTimeoutMs: 400 });
    p.s.onStop = (id) => { p.s.notified(id, 'stopped').toolResult().assistant().result('without y', { structured: A }); };
    p.s.init().started('x', { background: false });
    await wait(30);
    p.s.started('y', { background: false }).notified('x').toolResult();
    await p.done;
    expect(p.s.stopped).toEqual(['y']);
    expect(p.unfinished()).toEqual([{ description: 'check y', reason: 'timeout' }]);
  });

  it('takes the commands of the stopped subagent down with it, and nobody else\'s', async () => {
    const p = play(LIMIT);
    p.s.onStop = (id) => { p.s.notified(id, 'stopped'); if (id === 'x') p.s.toolResult().assistant().result('without x', { structured: A }); };
    p.s.init().assistant().started('mine', { type: 'local_bash' }).started('x', { background: false })
      .started('done', { type: 'local_bash', parent: 'x', background: false }).notified('done').started('hung', { type: 'local_bash', parent: 'x', background: false });
    await p.done;
    expect(p.s.stopped).toEqual(['x', 'hung']);
  });

  it('one that finished just before the stop is not called unfinished', async () => {
    const p = play(LIMIT);
    p.s.onStop = (id) => { p.s.notified(id, 'completed').init().assistant().result('x after all', { structured: A, about: `${id}-1` }); };
    p.s.init().started('x').assistant().result('early', { structured: NONE });
    await p.done;
    expect(p.unfinished()).toEqual([]);
  });

  it('no reaction after the stop: ends with the held result', async () => {
    const p = play(LIMIT);
    p.s.onStop = () => { throw new Error('no such task'); };
    p.s.init().started('x').assistant().result('early', { structured: NONE });
    await p.done;
    expect(p.final().result).toBe('early');
    expect(p.unfinished()).toEqual([{ description: 'check x', reason: 'timeout' }]);
    expect(p.s.killed).toBe(true);
  });

  it('no reaction after the stop and no result at all: ends with an error', async () => {
    const p = play(LIMIT);
    p.s.init().assistant().started('x', { background: false });
    await p.done;
    expect(p.final()).toMatchObject({ subtype: 'error_during_execution' });
    expect(p.final().errors![0]).toContain('no result');
    expect(p.unfinished()).toEqual([{ description: 'check x', reason: 'timeout' }]);
    expect(p.s.killed).toBe(true);
  });

  it('the answer of a parallel subagent is not a reaction to the stop: one that ignores it still does not hang the phase', async () => {
    // on the live SDK the tool results of subagents launched in one message arrive one by one, while the main session
    // stays blocked until the last of them
    for (const status of ['stopped', 'completed'] as const) {
      const p = play(LIMIT);
      p.s.onStop = (id) => { if (id === 'x') p.s.notified('x', status).toolResult(); };   // y ignores the stop
      p.s.init().assistant().started('x', { background: false }).started('y', { background: false });
      await Promise.race([p.done, wait(1000)]);   // far beyond limit + both graces
      expect(p.s.stopped).toEqual(['x', 'y']);
      expect(p.ended(), `x ${status}, y silent`).toBe(true);
      expect(p.final()).toMatchObject({ subtype: 'error_during_execution' });
      expect(p.unfinished()).toContainEqual({ description: 'check y', reason: 'timeout' });
    }
  });

  it('one that ends long after the stop lets the main session go on, and is still named', async () => {
    const p = play({ ...LIMIT, subagentTimeoutMs: 800 });
    p.s.init().assistant().started('y', { background: false });
    await wait(500);
    p.s.started('x', { background: false });   // within its limit, so the session is not ended when the grace of y is over
    await wait(550);   // y: limit and grace are over at 860; x: its limit is at 1300
    expect(p.s.stopped).toEqual(['y']);
    p.s.notified('y').toolResult().notified('x').toolResult();
    await wait(200);   // the main session thinks for longer than the grace period
    expect(p.ended()).toBe(false);
    p.s.assistant().result('both', { structured: A });
    await p.done;
    expect(p.final().result).toBe('both');
    expect(p.unfinished()).toEqual([{ description: 'check y', reason: 'timeout' }]);
  });

  it('a nested one that ignores the stop does not block the main session once its launcher has answered', async () => {
    const p = play(LIMIT);
    p.s.onStop = (id) => { if (id === 'outer') p.s.notified('outer', 'stopped').toolResult(); };
    p.s.init().assistant().started('outer', { background: false }).started('inner', { background: false, parent: 'outer' });
    await wait(250);
    expect(p.s.stopped).toEqual(['outer', 'inner']);
    expect(p.ended()).toBe(false);
    p.s.assistant().result('did it myself', { structured: A });
    await p.done;
    expect(p.final().result).toBe('did it myself');
  });

  it('the main session that goes on working after a stop is left alone', async () => {
    const p = play(LIMIT);
    p.s.onStop = (id) => { p.s.notified(id, 'stopped').toolResult(); };
    p.s.init().assistant().started('x', { background: false });
    await wait(200);   // far beyond limit + grace
    expect(p.ended()).toBe(false);
    p.s.assistant().result('did it myself', { structured: A });
    await p.done;
    expect(p.final().result).toBe('did it myself');
  });

  it('a stopped background subagent does not cut off a turn it was not blocking', async () => {
    const p = play(LIMIT);
    p.s.init().assistant().started('x').toolResult().assistant('a long test run');
    await wait(200);
    expect(p.s.stopped).toEqual(['x']);
    expect(p.ended()).toBe(false);
    p.s.toolResult().assistant().result('done', { structured: A });
    await p.done;
    expect(p.final().result).toBe('done');
    expect(p.unfinished()).toEqual([{ description: 'check x', reason: 'timeout' }]);
  });

  it('another subagent within its limit keeps the session alive', async () => {
    const p = play({ ...LIMIT, subagentTimeoutMs: 400, stopGraceMs: 30 });
    p.s.init().assistant().started('x', { background: false });
    await wait(300);
    p.s.started('y', { background: false });
    await wait(200);   // x: limit and grace are over; y still has time
    expect(p.s.stopped).toEqual(['x']);
    expect(p.ended()).toBe(false);
    p.s.notified('y').toolResult().assistant().result('y only', { structured: A });
    await p.done;
    expect(p.final().result).toBe('y only');
    expect(p.unfinished()).toEqual([{ description: 'check x', reason: 'timeout' }]);
  });

  it('a limit longer than a timer can hold does not fire at once', async () => {
    const p = play({ subagentTimeoutMs: 60 * 86_400_000 });
    p.s.init().started('x').assistant().result('early', { structured: NONE });
    await wait(30);
    expect(p.s.stopped).toEqual([]);
    expect(p.ended()).toBe(false);
  });
});

describe('result gate: interrupt, abort and the end of the stream', () => {
  it('interrupt while waiting for background subagents ends at once: the SDK sends nothing more', async () => {
    const p = play();
    p.s.init().started('x').assistant().result('early', { structured: NONE });
    await p.settle();
    p.s.onInterrupt = () => { p.s.notified('x', 'stopped'); };   // the SDK stops them and stays silent
    await p.live.interrupt();
    await p.done;
    expect(p.s.interrupts).toBe(1);
    expect(p.final().result).toBe('early');
    expect(p.unfinished()).toEqual([{ description: 'check x', reason: 'session_ended' }]);
  });

  it('interrupt during a turn takes the next result, whatever it is', async () => {
    const p = play();
    p.s.onInterrupt = () => { p.s.result('', { extra: { subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools', errors: ['interrupted'] } }); };
    p.s.init().assistant().started('x', { background: false });
    await p.settle();
    await p.live.interrupt();
    await p.done;
    expect(p.final().subtype).toBe('error_during_execution');

    const ok = play();
    ok.s.onInterrupt = () => { ok.s.result('cut short', { structured: A }); };
    ok.s.init().started('x').assistant();
    await ok.settle();
    await ok.live.interrupt();
    await ok.done;
    expect(ok.final().result).toBe('cut short');
  });

  it('interrupt during a turn that never ends is bounded', async () => {
    const p = play({ interruptGraceMs: 30 });
    p.s.init().assistant();
    await p.settle();
    await p.live.interrupt();
    await p.done;
    expect(p.final().subtype).toBe('error_during_execution');
    expect(p.s.killed).toBe(true);
  });

  it('abort ends at once, with the held result or with an error', async () => {
    const p = play();
    p.s.init().started('x').assistant().result('early', { structured: NONE });
    await p.settle();
    p.live.abort();
    await p.done;
    expect(p.final().result).toBe('early');
    const q = play();
    q.s.init().assistant();
    await q.settle();
    q.live.abort();
    await q.done;
    expect(q.final().subtype).toBe('error_during_execution');
    expect(q.s.killed).toBe(true);
  });

  it('a crash while waiting is an error that keeps the cost; a clean end gives the held result and names who was running', async () => {
    const p = play();
    p.s.init().started('x').assistant().result('early', { structured: NONE, turns: 3, cost: 0.4 }).crash('process exited with code 1');
    await p.done;
    expect(p.final()).toMatchObject({ subtype: 'error_during_execution', errors: ['process exited with code 1'], total_cost_usd: 0.4, num_turns: 3 });
    const q = play();
    q.s.init().started('x').assistant().result('early', { structured: NONE }).end();
    await q.done;
    expect(q.final().result).toBe('early');
    expect(q.unfinished()).toEqual([{ description: 'check x', reason: 'session_ended' }]);
  });

  it('a resumed session that first reports on a subagent of its previous process: only the answer to the new prompt counts', async () => {
    const p = play();
    p.s.notified('old', 'stopped', 'old-1').init().assistant().result('the old subagent was stopped', { structured: NONE, about: 'old-1' });
    expect(await p.settle()).toBe(false);
    expect(p.types()).not.toContain('result');
    p.s.init().assistant().result('the new request is done', { structured: A });
    await p.done;
    expect(p.final().result).toBe('the new request is done');
    expect(p.unfinished()).toEqual([]);
  });
});
