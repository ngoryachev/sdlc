import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { commitOnRemote, makeRemoteRepo, sh, testApp, tmpDir } from '../helpers.js';
import { TelegramNotifier } from '../../server/src/notifiers/telegram.js';
import { startNotifierHub } from '../../server/src/notifiers/hub.js';

const PASS = { verdict: 'pass', summary: 'ok', commands: [], tests_added: [], failures: [], notes: '' };
const QA_OK = { verdict: 'pass', summary: 'works', checks: [], issues: [] };
const CLEAN = { verdict: 'approve', summary: 'looks good', findings: [] };
const FINDING = { verdict: 'request_changes', summary: 'one thing', findings: [{ severity: 'should_fix', title: 'Wrong second line', description: 'two should be 2', file: 'feature.txt', line: 2 }] };
// verdict approve, but a should_fix remains: the form preselects COMMENT, never APPROVE
const APPROVE_WITH_FIX = { verdict: 'approve', summary: 'ok mostly', findings: [{ severity: 'should_fix', title: 'Wrong second line', description: 'two should be 2', file: 'feature.txt', line: 2 }] };

function someonesPr(repo: string, gh: FakeGitHub, author = 'alice'): number {
  sh(repo, ['checkout', '-q', '-b', 'feature']);
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'one\ntwo\nthree\n');
  sh(repo, ['add', '-A']); sh(repo, ['commit', '-q', '-m', 'feature: work']);
  sh(repo, ['push', '-q', 'origin', 'feature']);
  sh(repo, ['checkout', '-q', 'main']); sh(repo, ['branch', '-q', '-D', 'feature']);
  return gh.openPr('feature', 'main', 'Add the feature', 'Adds feature.txt.', author);
}

function setup(prefix: string, act: () => unknown) {
  const dir = tmpDir(prefix);
  const { repo, bare } = makeRemoteRepo(dir);
  const gh = new FakeGitHub(bare);
  const n = someonesPr(repo, gh);
  const app = testApp(dir, new FakeRunner(() => ({ act: act as never })), { repos: [{ name: 'r', path: repo, gh_user: 'tester' }] }, gh);
  return { app, gh, n, repo, bare };
}
const requested = (app: ReturnType<typeof testApp>, taskId: string) => app.events.replay(0, taskId).filter((e) => e.type === 'hil.requested');

describe('auto-answer toggle: edge cases', () => {
  it('a failed review phase (no review output) still waits for the human', async () => {
    const { app, gh, n, repo } = setup('sdlc-aare-failed-', () => ({ subtype: 'error_during_execution' }));
    const task = await app.engine.createTask({ repoPath: repo, pipeline: 'review-pr', prNumber: n, autoAnswerReview: true });
    await app.engine.advance(task.id);
    // the review phase failed: approve_result opens with no review to answer from
    const hil = app.store.listHil({ taskId: task.id }).find((h) => h.kind === 'approve_result')!;
    expect(hil.payload.kind === 'approve_result' && hil.payload.review).toBeFalsy();
    expect([hil.status, hil.answeredVia]).toEqual(['open', null]);
    expect(gh.reviews).toEqual([]);
    expect(app.store.listHil({ taskId: task.id }).filter((h) => h.answeredVia === 'auto')).toEqual([]);
  });

  it('verdict approve with a should_fix left: COMMENT with the finding posted, never APPROVE', async () => {
    const { app, gh, n, repo } = setup('sdlc-aare-approvefix-', () => ({ structured: APPROVE_WITH_FIX }));
    const task = await app.engine.createTask({ repoPath: repo, pipeline: 'review-pr', prNumber: n, reviewMode: 'line', autoAnswerReview: true });
    await app.engine.advance(task.id);
    const hil = app.store.listHil({ taskId: task.id }).find((h) => h.kind === 'approve_result')!;
    expect([hil.status, hil.answeredVia, hil.response?.reviewEvent, hil.response?.findings]).toEqual(['answered', 'auto', 'comment', { 'review:0': 'post' }]);
    expect(gh.reviews.map((r) => r.event)).toEqual(['COMMENT']);
    expect(app.store.getTask(task.id)!.status).toBe('pr_open');
  });

  it('a re-review over new commits is auto-answered again as its own round', async () => {
    const { app, gh, n, repo, bare } = setup('sdlc-aare-rounds-', () => ({ structured: FINDING }));
    const task = await app.engine.createTask({ repoPath: repo, pipeline: 'review-pr', prNumber: n, reviewMode: 'line', autoAnswerReview: true });
    await app.engine.advance(task.id);
    expect([app.store.getTask(task.id)!.status, gh.reviews.length]).toEqual(['pr_open', 1]);

    commitOnRemote(bare, 'feature', 'feature.txt', 'one\n2\nthree\n');
    expect((await app.engine.syncTasks()).changes.length).toBe(1);
    await app.engine.advance(task.id);

    const autos = app.store.listHil({ taskId: task.id }).filter((h) => h.answeredVia === 'auto');
    expect(autos.length).toBe(2);
    expect(requested(app, task.id)).toEqual([]);
    expect(gh.reviews.map((r) => r.event)).toEqual(['COMMENT', 'COMMENT']);
    expect(app.store.openHilForTask(task.id)).toEqual([]);
    expect(app.store.getTask(task.id)!.status).toBe('pr_open');
  });

  it('author role (task implements): the toggle does not post or pass its checkpoint', async () => {
    const dir = tmpDir('sdlc-aare-author-');
    const { repo, bare } = makeRemoteRepo(dir, { 'a.txt': 'x\n' });
    const gh = new FakeGitHub(bare);
    const app = testApp(dir, new FakeRunner((spec) => ({
      act: () => {
        const p = spec.prompt;
        if (p.includes('Phase: clarify')) return { structured: { questions: [], suggestedPrompt: 'Change a.txt to y', assumptions: [] } };
        if (p.includes('Phase: test')) return { structured: PASS };
        if (p.includes('Phase: review')) return { structured: { ...FINDING, verdict: 'approve' } };
        if (p.includes('Phase: QA')) return { structured: QA_OK };
        if (p.includes('Phase: self_check')) return { text: 'checked' };
        fs.writeFileSync(path.join(spec.cwd, 'a.txt'), 'y\n');
        return { text: 'implemented' };
      },
    })), {}, gh);
    const task = await app.engine.createTask({ prompt: 'change a', repoPath: repo, pipeline: 'quick', autoAnswerReview: true });
    await app.engine.advance(task.id);
    const hil = app.store.listHil({ taskId: task.id }).find((h) => h.kind === 'approve_result')!;
    expect([hil.status, hil.answeredVia]).toEqual(['open', null]);
    expect(gh.reviews).toEqual([]);
  }, 20_000);
});

describe('auto-answer toggle through the notifier hub', () => {
  let sent: Record<string, unknown>[] = [];
  let realFetch: typeof globalThis.fetch;
  beforeEach(() => {
    sent = [];
    realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: unknown, init?: { body?: string }) => {
      if (String(url).endsWith('/sendMessage')) sent.push(JSON.parse(init?.body ?? '{}'));
      return { json: async () => ({ ok: true, result: { message_id: sent.length } }), status: 200 } as Response;
    }) as unknown as typeof globalThis.fetch;
  });
  afterEach(() => { globalThis.fetch = realFetch; });

  const run = async (prefix: string, review: unknown, autoAnswerReview: boolean) => {
    const { app, n, repo } = setup(prefix, () => ({ structured: review }));
    const stop = startNotifierHub(app, [new TelegramNotifier(app, { botToken: 'x', chatId: '1', token: 'tok' })], 'http://sdlc.local/');
    try {
      const task = await app.engine.createTask({ repoPath: repo, pipeline: 'review-pr', prNumber: n, reviewMode: 'line', autoAnswerReview });
      await app.engine.advance(task.id);
      await new Promise((r) => setTimeout(r, 20));
      const hil = app.store.listHil({ taskId: task.id }).find((h) => h.kind === 'approve_result')!;
      return { hil, task, msgs: sent.filter((m) => String(m.text).includes('[approve_result]')) };
    } finally { stop(); }
  };

  it('toggle on, findings posted: one informational message with the reason, the Open link and no decision buttons', async () => {
    const { hil, msgs } = await run('sdlc-aare-hub-on-', FINDING, true);
    expect(hil.answeredVia).toBe('auto');
    expect(msgs.length).toBe(1);
    expect(String(msgs[0]!.text)).toContain('auto-answered by automation rule: posting 1 findings, skipping 0 nits; COMMENT');
    const kb = (msgs[0]!.reply_markup as { inline_keyboard: { text: string; url?: string; callback_data?: string }[][] }).inline_keyboard.flat();
    expect(kb.some((b) => b.callback_data !== undefined)).toBe(false);
    expect(kb[0]).toEqual({ text: '🔗 Open', url: `http://sdlc.local/hil/${hil.id}?t=tok` });
  });

  it('toggle off, clean review auto-approved: silent as before', async () => {
    const { hil, msgs } = await run('sdlc-aare-hub-off-', CLEAN, false);
    expect(hil.answeredVia).toBe('auto');
    expect(msgs).toEqual([]);
  });

  it('toggle off, findings: the ordinary card with decision buttons', async () => {
    const { hil, msgs } = await run('sdlc-aare-hub-card-', FINDING, false);
    expect(hil.status).toBe('open');
    expect(msgs.length).toBe(1);
    const kb = (msgs[0]!.reply_markup as { inline_keyboard: { callback_data?: string }[][] }).inline_keyboard.flat();
    expect(kb.some((b) => b.callback_data !== undefined)).toBe(true);
  });
});
