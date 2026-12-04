import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { ReviewOutput } from '@sdlc/shared';
import { FakeRunner, type FakeTurn } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { commitOnRemote, makeRemoteRepo, makeRepo, someonesPr, testApp, tmpDir } from '../helpers.js';

/** The phase result is accepted only after the subagents have answered: the engine over the real result gate (see result-gate.ts). */

const CLEAN = { verdict: 'approve', summary: 'looks good', findings: [] };
const DESCRIPTION = 'check the migrations';
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => unknown) => { for (let i = 0; i < 200 && !cond(); i++) await tick(10); expect(cond()).toBeTruthy(); };

/** One subagent that never answers: it is stopped at the limit and the session emits a result that accounts for it. */
const timedOut = (structured: unknown, text = 'done'): FakeTurn => ({
  gate: { subagentTimeoutMs: 30 },
  session: (s) => {
    s.onStop = (id) => { s.notified(id, 'stopped').level([]).init().assistant().result(text, { structured, about: `${id}-1` }); };
    s.init().started('m', { description: DESCRIPTION }).assistant().result('nothing yet', { structured: { verdict: 'request_changes', summary: 'too early', findings: [] } });
  },
});
/** The same session with the subagent answering in time. */
const answered = (structured: unknown): FakeTurn => ({
  session: (s) => { s.init().started('m', { description: DESCRIPTION }).assistant().result('nothing yet', { structured: { verdict: 'request_changes', summary: 'too early', findings: [] } }).notified('m').init().assistant().result('done', { structured, about: 'm-1' }); },
});

describe('phase result with subagents', () => {
  it('names the unfinished subagents in the summary and the result text; the verdict stays; the limit comes from the config', async () => {
    const dir = tmpDir('sdlc-sub-timeout-');
    const repo = makeRepo(dir, { 'a.txt': 'x\n' });
    const runner = new FakeRunner((spec) => {
      if (!spec.outputSchema && spec.prompt.includes('Phase: implement')) {
        return { gate: { subagentTimeoutMs: 30, stopGraceMs: 30 }, session: (s, sp) => {
          fs.writeFileSync(path.join(sp.cwd, 'a.txt'), 'y\n');
          s.init().started('m', { description: DESCRIPTION }).assistant().result('implemented');   // ignores the stop
        } };
      }
      if (spec.prompt.includes('Phase: review')) return timedOut(CLEAN);
      return { act: () => ({ structured: { verdict: 'pass', summary: 'ok', commands: [], tests_added: [], failures: [], notes: '', checks: [], issues: [] } }) };
    });
    const app = testApp(dir, runner, { subagent_timeout: '45m' });
    const task = await app.engine.createTask({ prompt: 'change a', repoPath: repo, pipeline: 'auto', baseRemote: null });
    await app.engine.advance(task.id);
    expect(app.store.getTask(task.id)!.status).toBe('succeeded');
    const run = (name: string) => app.store.phaseRunsForTask(task.id).find((p) => p.phaseName === name)!;

    // a phase without structured output carries it in its text
    expect(run('implement').resultText).toContain('implemented\n\nsdlc: this result is incomplete');
    expect(run('implement').resultText).toContain(`- ${DESCRIPTION}: stopped at its time limit`);
    expect(run('implement').structuredOutput).toBeNull();

    const review = run('review').structuredOutput as ReviewOutput;
    expect(review.verdict).toBe('approve');
    expect(review.findings).toEqual([]);
    expect(review.summary).toContain('looks good\n\nsdlc: this result is incomplete');
    expect(review.summary).toContain(`- ${DESCRIPTION}: stopped at its time limit`);
    expect(review.unfinished_subagents).toEqual([{ description: DESCRIPTION, reason: 'timeout' }]);
    expect(run('review').resultText).toContain(DESCRIPTION);

    // a phase whose subagents all answered is left alone
    expect(run('test').structuredOutput).not.toHaveProperty('unfinished_subagents');
    expect(new Set(runner.specs.map((s) => s.subagentTimeoutMs))).toEqual(new Set([45 * 60_000]));
  });

  it('a failed phase names them in its error', async () => {
    const dir = tmpDir('sdlc-sub-failed-');
    const repo = makeRepo(dir, { 'a.txt': 'x\n' });
    const app = testApp(dir, new FakeRunner(() => ({ gate: { subagentTimeoutMs: 20, stopGraceMs: 20 }, session: (s) => { s.init().assistant().started('m', { description: DESCRIPTION, background: false }); } })));
    const task = await app.engine.createTask({ prompt: 'x', repoPath: repo, pipeline: 'auto', baseRemote: null });
    await app.engine.advance(task.id);
    const impl = app.store.phaseRunsForTask(task.id).find((p) => p.phaseName === 'implement')!;
    expect(impl.status).toBe('failed');
    expect(impl.error).toContain('the session gave no result after its subagents were stopped');
    expect(impl.error).toContain(`- ${DESCRIPTION}: stopped at its time limit`);
  });

  it('an intermediate result is not the phase result for the log, the events or the cost', async () => {
    const dir = tmpDir('sdlc-sub-log-');
    const repo = makeRepo(dir, { 'a.txt': 'x\n' });
    const app = testApp(dir, new FakeRunner((spec) => (spec.prompt.includes('Phase: review') ? answered(CLEAN) : { act: (s) => { fs.writeFileSync(path.join(s.cwd, 'a.txt'), 'y\n'); return { structured: spec.outputSchema ? { verdict: 'pass', summary: 'ok', commands: [], tests_added: [], failures: [], notes: '', checks: [], issues: [] } : undefined }; } })));
    const task = await app.engine.createTask({ prompt: 'x', repoPath: repo, pipeline: 'auto', baseRemote: null });
    await app.engine.advance(task.id);
    const review = app.store.phaseRunsForTask(task.id).find((p) => p.phaseName === 'review')!;
    expect(review.structuredOutput).toEqual(CLEAN);
    expect([review.numTurns, review.costUsd]).toEqual([2, 0.01]);
    const types = fs.readFileSync(review.transcriptPath!, 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as { type: string }).type);
    expect(types.filter((t) => t === 'result').length).toBe(1);
    expect(types.at(-1)).toBe('result');
    expect(types).toContain('sdlc.intermediate_result');
  });

  it('pause while waiting for background subagents pauses the task; resume continues the same session', async () => {
    const dir = tmpDir('sdlc-sub-pause-');
    const repo = makeRepo(dir, { 'a.txt': 'x\n' });
    let waiting = false;
    const runner = new FakeRunner((spec) => {
      if (spec.prompt.includes('Phase: implement') && !spec.resume) return { session: async (s) => { s.init().started('m').assistant().result('early'); await tick(20); waiting = true; } };
      if (spec.resume && spec.prompt.includes('carry on')) {
        // as on the live SDK: the notice about the subagent of the previous process gets its own, empty result first
        return { session: (s, sp) => { fs.writeFileSync(path.join(sp.cwd, 'a.txt'), 'y\n'); s.notified('m', 'stopped').init().result('', { turns: 0, extra: { origin: { kind: 'task-notification' } } }).init().assistant().result('carried on'); } };
      }
      return { act: () => ({ structured: spec.prompt.includes('Phase: review') ? CLEAN : { verdict: 'pass', summary: 'ok', commands: [], tests_added: [], failures: [], notes: '', checks: [], issues: [] } }) };
    });
    const app = testApp(dir, runner);
    const task = await app.engine.createTask({ prompt: 'x', repoPath: repo, pipeline: 'auto', baseRemote: null });
    await until(() => waiting);
    await app.engine.pause(task.id);
    await app.engine.advance(task.id);
    expect(app.store.getTask(task.id)!.status).toBe('paused');
    const paused = app.store.phaseRunsForTask(task.id).find((p) => p.phaseName === 'implement')!;
    expect(paused.status).toBe('paused');

    await app.engine.resume(task.id, 'carry on');
    await app.engine.advance(task.id);
    expect(app.store.getTask(task.id)!.status).toBe('succeeded');
    const resumed = app.store.phaseRunsForTask(task.id).filter((p) => p.phaseName === 'implement').at(-1)!;
    expect(resumed.resumedFromSessionId).toBe(paused.sessionId);
    expect(resumed.resultText).toBe('carried on');
  });

  it('abort while waiting for background subagents ends the task', async () => {
    const dir = tmpDir('sdlc-sub-abort-');
    const repo = makeRepo(dir, { 'a.txt': 'x\n' });
    let waiting = false;
    const app = testApp(dir, new FakeRunner(() => ({ session: async (s) => { s.init().started('m').assistant().result('early'); await tick(20); waiting = true; } })));
    const task = await app.engine.createTask({ prompt: 'x', repoPath: repo, pipeline: 'auto', baseRemote: null });
    await until(() => waiting);
    await app.engine.abort(task.id);
    expect(app.store.getTask(task.id)!.status).toBe('aborted');
    expect(app.store.phaseRunsForTask(task.id).find((p) => p.phaseName === 'implement')!.status).toBe('aborted');
  });
});

describe('an incomplete review is never approved without a human', () => {
  async function reviewPr(prefix: string, review: FakeTurn, opts: { autoAnswerReview?: boolean } = {}) {
    const dir = tmpDir(prefix);
    const { repo, bare } = makeRemoteRepo(dir);
    const gh = new FakeGitHub(bare);
    const n = someonesPr(repo, gh);
    const runner = new FakeRunner(() => review);
    const app = testApp(dir, runner, {}, gh);
    const task = await app.engine.createTask({ repoPath: repo, pipeline: 'review-pr', prNumber: n, ...opts });
    await app.engine.advance(task.id);
    const hil = app.store.listHil({ taskId: task.id }).find((h) => h.kind === 'approve_result')!;
    return { app, task, gh, n, hil, bare, runner };
  }

  it('approve without findings, one subagent unfinished: the checkpoint stays open and nothing is published, automation rule or not', async () => {
    for (const autoAnswerReview of [false, true]) {
      const { app, task, gh, hil } = await reviewPr(`sdlc-sub-open-${autoAnswerReview}-`, timedOut(CLEAN), { autoAnswerReview });
      expect([hil.status, hil.answeredVia, hil.response]).toEqual(['open', null, null]);
      expect(gh.reviews).toEqual([]);
      expect(app.store.getTask(task.id)!.status).toBe('waiting_hil');
      // the human sees why it waits, and the verdict is still the model's
      expect(hil.summary).toContain('review: approve (incomplete');
      expect(hil.payload).toMatchObject({ review: { verdict: 'approve', unfinished_subagents: [{ description: DESCRIPTION, reason: 'timeout' }] } });
    }
  });

  it('findings to post are not answered by the automation rule either', async () => {
    const { gh, hil } = await reviewPr('sdlc-sub-find-', timedOut({ verdict: 'request_changes', summary: 'one', findings: [{ severity: 'blocking', title: 'Crash', description: 'boom', file: 'feature.txt', line: 1 }] }), { autoAnswerReview: true });
    expect(hil.status).toBe('open');
    expect(gh.reviews).toEqual([]);
  });

  it('the same review with every subagent answered is approved automatically, as before', async () => {
    const { gh, n, hil } = await reviewPr('sdlc-sub-clean-', answered(CLEAN));
    expect([hil.status, hil.answeredVia]).toEqual(['answered', 'auto']);
    expect(gh.reviews).toEqual([{ number: n, event: 'APPROVE', body: '', comments: [] }]);
  });

  it('the pass after an incomplete one covers the whole branch, not only what changed since', async () => {
    for (const [turn, narrowed] of [[timedOut(CLEAN), false], [answered(CLEAN), true]] as const) {
      const { app, task, bare, runner } = await reviewPr(`sdlc-sub-recheck-${narrowed}-`, turn);
      commitOnRemote(bare, 'feature', 'more.txt');
      await app.engine.syncTasks();
      await app.engine.advance(task.id);
      expect(runner.specs.length).toBe(2);
      expect(runner.specs[1]!.prompt.includes('Repeat pass: check only what changed')).toBe(narrowed);
    }
  });
});
