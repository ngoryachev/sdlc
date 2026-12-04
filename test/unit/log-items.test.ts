import { describe, it, expect } from 'vitest';
import { LogBuilder } from '../../ui/src/lib/logItems.js';
import { summarize } from '../../server/src/claude/render.js';
import type { RunMessage } from '../../server/src/claude/result-gate.js';

/** A held result and the list of unfinished subagents are status lines: the log has one result, the one of the phase. */
describe('messages of the result gate in the log', () => {
  const result = { type: 'result', subtype: 'success', is_error: false, num_turns: 2, total_cost_usd: 0.1, duration_ms: 5, result: 'x', structured_output: { secret: 'early' } };
  const messages = [
    { type: 'sdlc.intermediate_result', result, waitingFor: ['check a', 'check b'] },
    { type: 'sdlc.unfinished_subagents', subagents: [{ description: 'check b', reason: 'timeout' }] },
    result,
  ] as unknown as RunMessage[];

  it('UI log', () => {
    const log = new LogBuilder();
    for (const m of messages) log.push(m);
    expect(log.items.map((i) => i.kind)).toEqual(['system', 'system', 'result']);
    expect(log.items.slice(0, 2).map((i) => (i as { text: string }).text)).toEqual([
      'turn ended, not the final result yet · waiting for subagents: check a, check b', '⚠ unfinished subagents: check b (timeout)',
    ]);
  });

  it('console', () => {
    const lines = messages.map(summarize);
    expect(lines[0]).toBe('… turn ended, not the final result yet; waiting for subagents: check a, check b');
    expect(lines[1]).toBe('⚠ unfinished subagents: check b (stopped at its time limit)');
    expect(lines[2]).toMatch(/^■ success/);
    expect(lines.join('\n')).not.toContain('early');
  });
});
