import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { makeRemoteRepo, sh, testApp, tmpDir } from '../helpers.js';
import type { GitHub } from '../../server/src/git/gh.js';
import { backgroundTick, runAutomations } from '../../server/src/engine/automations.js';

const CLEAN = { verdict: 'approve', summary: 'looks good', findings: [] };
const FINDING = { verdict: 'request_changes', summary: 'needs work', findings: [{ severity: 'blocking', title: 'Wrong second line', description: 'two should be 2', file: 'feature.txt', line: 2 }] };
const runner = (review: unknown = CLEAN) => new FakeRunner(() => ({ act: () => ({ structured: review }) }));

interface Site { name: string; repo: string; gh: FakeGitHub }

/** A repository with a bare remote and its own fake GitHub, in a subdirectory of the test's temp dir. */
function site(dir: string, name: string): Site {
  const sub = path.join(dir, name.replace('/', '-'));
  fs.mkdirSync(sub);
  const { repo, bare } = makeRemoteRepo(sub);
  return { name, repo, gh: new FakeGitHub(bare) };
}

/** A pushed branch with one commit and a pull request for it. */
function pr(s: Site, branch: string, o: { author?: string; base?: string; draft?: boolean } = {}): number {
  const base = o.base ?? 'main';
  sh(s.repo, ['checkout', '-q', '-b', branch, base]);
  fs.writeFileSync(path.join(s.repo, 'feature.txt'), `one\ntwo\n${branch}\n`);
  sh(s.repo, ['add', '-A']); sh(s.repo, ['commit', '-q', '-m', `${branch}: work`]);
  sh(s.repo, ['push', '-q', 'origin', branch]);
  sh(s.repo, ['checkout', '-q', 'main']); sh(s.repo, ['branch', '-q', '-D', branch]);
  return s.gh.openPr(branch, base, `PR ${branch}`, '', o.author ?? 'alice', o.draft ?? false);
}

/** One GitHub for the app, answering every call from the fake of the repository the call is about. */
function routed(sites: Site[]): GitHub {
  const byRepo = new Map(sites.map((s) => [s.repo, s.gh]));
  return new Proxy(sites[0]!.gh, {
    get(target, prop) {
      const v = (target as unknown as Record<string | symbol, unknown>)[prop];
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) => {
        const cwd = typeof args[0] === 'string' ? args[0] : (args[0] as { cwd?: string } | undefined)?.cwd;
        const gh = (cwd && byRepo.get(cwd)) || target;
        return (gh as unknown as Record<string | symbol, (...a: unknown[]) => unknown>)[prop]!(...args);
      };
    },
  }) as GitHub;
}

const rule = (name: string, repos: string[], o: { authors?: string[]; draft?: boolean; base?: string[]; pipeline?: string; review_mode?: string; auto_answer_review?: boolean; per_tick?: number; enabled?: boolean } = {}) => ({
  name, enabled: o.enabled ?? true, on: 'pr_open', repos,
  where: { authors: o.authors ?? ['alice'], draft: o.draft ?? false, base: o.base ?? [] },
  do: { pipeline: o.pipeline ?? 'review-pr', ...(o.review_mode ? { review_mode: o.review_mode } : {}), ...(o.auto_answer_review !== undefined ? { auto_answer_review: o.auto_answer_review } : {}) },
  limit: { per_tick: o.per_tick ?? 10 },
});

function setup(prefix: string, names: string[], rules: (sites: Site[]) => unknown[], o: { review?: unknown; ghUser?: string; config?: Record<string, unknown> } = {}) {
  const dir = tmpDir(prefix);
  const sites = names.map((n) => site(dir, n));
  const app = testApp(dir, runner(o.review), {
    pr_sync_interval: '3m',
    repos: sites.map((s) => ({ name: s.name, path: s.repo, ...(o.ghUser ? { gh_user: o.ghUser } : {}) })),
    automations: rules(sites), ...o.config,
  }, routed(sites));
  /** One automation pass; every task it starts is run to wherever it stops before the test goes on. */
  const tick = async () => {
    const r = await runAutomations(app);
    for (const c of r.created) await app.engine.advance(c.taskId);
    return r;
  };
  const keys = (r: { created: { eventKey: string }[] }) => r.created.map((c) => c.eventKey);
  return { dir, sites, app, tick, keys };
}

describe('automations: pr_open → start a task', () => {
  it('starts a review task for a pull request by a listed author, once', async () => {
    const { sites: [a], app, tick } = setup('sdlc-auto-basic-', ['acme/a'], () => [rule('team', ['acme/a'], { authors: ['Alice'] })]);
    const n = pr(a!, 'feature');

    const first = await tick();
    expect(first.errors).toEqual([]);
    expect(first.created).toEqual([{ automation: 'team', eventKey: `acme/a#${n}`, taskId: expect.any(String) }]);
    const task = app.store.getTask(first.created[0]!.taskId)!;
    // the rule's defaults: the line review mode; everything else is what a task created by hand gets
    expect(task).toMatchObject({ prNumber: n, pipelineName: 'review-pr', reviewMode: 'line', approveOnClean: true, autoAnswerReview: false, repoPath: a!.repo });
    expect(app.store.listLedger('team')).toEqual([{ automation: 'team', eventKey: `acme/a#${n}`, taskId: task.id, createdAt: expect.any(String) }]);
    expect(app.store.ledgerByTask(task.id)?.automation).toBe('team');

    const second = await tick();
    expect(second).toEqual({ created: [], errors: [] });
    expect(app.store.listTasks()).toHaveLength(1);
  });

  it('passes the rule\'s review auto-answer toggle into the task', async () => {
    const { sites: [a], app, tick } = setup('sdlc-auto-aar-', ['acme/a'], () => [rule('team', ['acme/a'], { auto_answer_review: true })]);
    pr(a!, 'feature');
    const r = await tick();
    expect(app.store.getTask(r.created[0]!.taskId)).toMatchObject({ autoAnswerReview: true, approveOnClean: true });
  });

  it('takes the review mode from the rule', async () => {
    const { sites: [a], app, tick } = setup('sdlc-auto-mode-', ['acme/a'], () => [rule('team', ['acme/a'], { review_mode: 'conceptual' })]);
    pr(a!, 'feature');
    const r = await tick();
    expect(app.store.getTask(r.created[0]!.taskId)!.reviewMode).toBe('conceptual');
  });

  it('filters by author (case-insensitively), draft and base branch', async () => {
    const { sites: [a], tick, keys, app } = setup('sdlc-auto-filter-', ['acme/a'], () => [
      rule('strict', ['acme/a'], { authors: ['ALICE', 'bob'], base: ['main'] }),
    ]);
    const s = a!;
    sh(s.repo, ['branch', '-q', 'release']); sh(s.repo, ['push', '-q', 'origin', 'release']);
    const byAlice = pr(s, 'f-alice', { author: 'alice' });
    const byBob = pr(s, 'f-bob', { author: 'Bob' });
    pr(s, 'f-carol', { author: 'carol' });                      // not a listed author
    const draft = pr(s, 'f-draft', { author: 'alice', draft: true });    // a draft
    const onRelease = pr(s, 'f-release', { author: 'alice', base: 'release' });   // another base

    expect(keys(await tick())).toEqual([`acme/a#${byAlice}`, `acme/a#${byBob}`]);

    // drafts on, any base: the two that were held back now qualify; the ones already in the ledger do not fire again
    Object.assign(app.config.automations[0]!.where, { draft: true, base: [] });
    expect(keys(await tick())).toEqual([`acme/a#${draft}`, `acme/a#${onRelease}`]);
    expect(app.store.listTasks()).toHaveLength(4);
  });

  it('skips a pull request the repository account has already reviewed; a pending review or an unknown account does not skip', async () => {
    const { sites: [a], tick, keys, app } = setup('sdlc-auto-reviewed-', ['acme/a'], () => [rule('team', ['acme/a'])], { ghUser: 'tester' });
    const s = a!;
    const reviewed = pr(s, 'f-reviewed');
    const pending = pr(s, 'f-pending');
    const byOther = pr(s, 'f-other');
    s.gh.addReview(reviewed, 'Tester', 'COMMENTED');   // logins compare case-insensitively
    s.gh.addReview(pending, 'tester', 'PENDING');
    s.gh.addReview(byOther, 'someone-else', 'APPROVED');

    const r = await tick();
    expect(r.errors).toEqual([]);
    expect(keys(r)).toEqual([`acme/a#${pending}`, `acme/a#${byOther}`]);
    // skipped, not recorded: nothing in the ledger says the rule fired for it
    expect(app.store.hasLedger('team', `acme/a#${reviewed}`)).toBe(false);

    // the same pull request under an account sdlc cannot name: the check is not made
    const anon = setup('sdlc-auto-reviewed-anon-', ['acme/a'], () => [rule('team', ['acme/a'])]);
    const n = pr(anon.sites[0]!, 'f-reviewed');
    anon.sites[0]!.gh.addReview(n, 'tester', 'COMMENTED');
    expect(anon.keys(await anon.tick())).toEqual([`acme/a#${n}`]);
  });

  it('fires once per pull request forever: not after its task is closed, not after the PR is closed and reopened', async () => {
    const { sites: [a], tick, app } = setup('sdlc-auto-ledger-', ['acme/a'], () => [rule('team', ['acme/a'])]);
    const s = a!;
    const n = pr(s, 'feature');
    const first = await tick();
    const taskId = first.created[0]!.taskId;

    await app.engine.closeTask(taskId);
    expect(app.store.getTask(taskId)!.status).toBe('closed');
    expect(await tick()).toEqual({ created: [], errors: [] });

    s.gh.prs.get(n)!.state = 'CLOSED';
    expect(await tick()).toEqual({ created: [], errors: [] });
    s.gh.prs.get(n)!.state = 'OPEN';
    const calls = s.gh.prListCalls.length;
    expect(await tick()).toEqual({ created: [], errors: [] });
    expect(s.gh.prListCalls.length).toBe(calls + 1);   // the rule did look, and the ledger said no
    expect(app.store.listTasks()).toHaveLength(1);
    expect(app.store.listLedger('team')).toHaveLength(1);

    // the ledger is per rule: another rule has never fired for this pull request, so it does
    app.config.automations.push({ ...app.config.automations[0]!, name: 'second' });
    const r = await tick();
    expect(r.created.map((c) => [c.automation, c.eventKey])).toEqual([['second', `acme/a#${n}`]]);
  });

  it('starts at most per_tick tasks per rule over all its repositories, oldest first, and works the backlog off over the ticks', async () => {
    const { sites: [a, b], tick, keys } = setup('sdlc-auto-limit-', ['acme/a', 'acme/b'], () => [rule('team', ['acme/a', 'acme/b'], { per_tick: 2 })]);
    const a1 = pr(a!, 'a-one'); const a2 = pr(a!, 'a-two'); const a3 = pr(a!, 'a-three');
    const b1 = pr(b!, 'b-one'); const b2 = pr(b!, 'b-two');

    expect(keys(await tick())).toEqual([`acme/a#${a1}`, `acme/a#${a2}`]);
    expect(b!.gh.prListCalls).toEqual([]);   // the limit was reached in the first repository: the second was not asked
    expect(keys(await tick())).toEqual([`acme/a#${a3}`, `acme/b#${b1}`]);
    expect(keys(await tick())).toEqual([`acme/b#${b2}`]);
    expect(await tick()).toEqual({ created: [], errors: [] });
  });

  it('skips a pull request that already has an active task, quietly, and takes it once that task is over', async () => {
    const { sites: [a], tick, keys, app } = setup('sdlc-auto-attached-', ['acme/a'], () => [rule('team', ['acme/a'], { per_tick: 1 })]);
    const s = a!;
    const taken = pr(s, 'f-taken');
    const free = pr(s, 'f-free');
    const byHand = await app.engine.createTask({ repoPath: s.repo, pipeline: 'review-pr', prNumber: taken });
    await app.engine.advance(byHand.id);

    // not an error, not a ledger row, and it does not use up the one task this tick may start
    const r = await tick();
    expect(r.errors).toEqual([]);
    expect(keys(r)).toEqual([`acme/a#${free}`]);
    expect(app.store.hasLedger('team', `acme/a#${taken}`)).toBe(false);
    expect(await tick()).toEqual({ created: [], errors: [] });

    await app.engine.closeTask(byHand.id);
    expect(keys(await tick())).toEqual([`acme/a#${taken}`]);
  });

  it('does nothing for a disabled rule', async () => {
    const { sites: [a], tick, app } = setup('sdlc-auto-disabled-', ['acme/a'], () => [rule('team', ['acme/a'], { enabled: false })]);
    pr(a!, 'feature');
    expect(await tick()).toEqual({ created: [], errors: [] });
    expect(a!.gh.prListCalls).toEqual([]);
    expect(app.store.listTasks()).toEqual([]);

    app.config.automations[0]!.enabled = true;
    expect((await tick()).created).toHaveLength(1);
  });
});

describe('automations: failures stay where they happen', () => {
  it('a failing prList in one repository leaves the other repository, the other rule and the task sync working', async () => {
    const { sites: [a, b], app } = setup('sdlc-auto-ghfail-', ['acme/a', 'acme/b'], () => [
      rule('team', ['acme/a', 'acme/b']),
      rule('bobs', ['acme/b'], { authors: ['bob'] }),
    ]);
    pr(a!, 'a-one');
    const b1 = pr(b!, 'b-one');
    const b2 = pr(b!, 'b-bob', { author: 'bob' });
    // a task the sync has something to say about: its pull request was closed on GitHub
    const b3 = pr(b!, 'b-carol', { author: 'carol' });
    const old = await app.engine.createTask({ repoPath: b!.repo, pipeline: 'review-pr', prNumber: b3 });
    await app.engine.advance(old.id);
    b!.gh.prs.get(b3)!.state = 'CLOSED';
    a!.gh.failPrList.add(a!.repo);

    const out: string[] = []; const err: string[] = [];
    const r = await backgroundTick(app, { log: (...x: unknown[]) => { out.push(x.join(' ')); }, error: (...x: unknown[]) => { err.push(x.join(' ')); } });
    for (const c of r.automations!.created) await app.engine.advance(c.taskId);

    expect(r.automations!.errors).toEqual(['[automation team] acme/a: gh pr list --repo failed: HTTP 502: Bad Gateway']);
    expect(r.automations!.created.map((c) => [c.automation, c.eventKey])).toEqual([['team', `acme/b#${b1}`], ['bobs', `acme/b#${b2}`]]);
    expect(app.store.getTask(old.id)!.status).toBe('closed');
    expect(r.sync!.changes).toEqual([{ taskId: old.id, title: old.title, change: 'closed (on GitHub)' }]);
    // the log names the rule
    expect(err).toEqual(['[automation team] acme/a: gh pr list --repo failed: HTTP 502: Bad Gateway']);
    expect(out).toContain(`[automation team] created task ${r.automations!.created[0]!.taskId} for acme/b#${b1}`);
    expect(out.some((l) => l.startsWith('[sync] ') && l.endsWith('closed (on GitHub)'))).toBe(true);

    // gh is back: the repository that failed is simply picked up
    a!.gh.failPrList.clear();
    const again = await runAutomations(app);
    for (const c of again.created) await app.engine.advance(c.taskId);
    expect(again.errors).toEqual([]);
    expect(again.created.map((c) => c.eventKey)).toEqual(['acme/a#1']);
  });

  it('a rule naming a repository that is not configured, or one that is gone from the disk, fails alone', async () => {
    const { sites: [a], dir, app, tick, keys } = setup('sdlc-auto-norepo-', ['acme/a'], () => [rule('team', ['acme/ghost', 'acme/gone', 'acme/a'])]);
    app.config.repos.push({ name: 'acme/gone', path: path.join(dir, 'no-such-dir'), files: [] });
    const n = pr(a!, 'feature');
    const r = await tick();
    expect(r.errors).toEqual([
      '[automation team] acme/ghost: repository is not in the config',
      `[automation team] acme/gone: repository path ${path.join(dir, 'no-such-dir')} does not exist`,
    ]);
    expect(keys(r)).toEqual([`acme/a#${n}`]);
  });

  it('a rule with an unknown pipeline is reported and does nothing; fixed, it fires', async () => {
    const { sites: [a], app, tick, keys } = setup('sdlc-auto-nopipe-', ['acme/a'], () => [rule('broken', ['acme/a'], { pipeline: 'no-such-pipeline' }), rule('fine', ['acme/a'], { authors: ['bob'] })]);
    const n = pr(a!, 'feature');
    const forBob = pr(a!, 'f-bob', { author: 'bob' });

    const r = await tick();
    expect(r.errors).toEqual(['[automation broken] unknown pipeline "no-such-pipeline"']);
    expect(keys(r)).toEqual([`acme/a#${forBob}`]);   // the other rule is not affected
    expect(app.store.listLedger('broken')).toEqual([]);

    app.config.automations[0]!.do.pipeline = 'review-pr';
    expect(keys(await tick())).toEqual([`acme/a#${n}`]);
  });

  it('a failed action writes nothing to the ledger, does not block the next pull request, and is tried again', async () => {
    const { sites: [a], app, tick, keys } = setup('sdlc-auto-actionfail-', ['acme/a'], () => [rule('team', ['acme/a'])]);
    const first = pr(a!, 'f-one');
    const second = pr(a!, 'f-two');
    const create = app.engine.createTask.bind(app.engine);
    let broken = true;
    app.engine.createTask = async (input) => { if (broken && input.prNumber === first) throw new Error('worktree could not be created'); return create(input); };

    const r = await tick();
    expect(r.errors).toEqual([`[automation team] acme/a#${first}: worktree could not be created`]);
    expect(keys(r)).toEqual([`acme/a#${second}`]);
    expect(app.store.hasLedger('team', `acme/a#${first}`)).toBe(false);

    // still failing: reported again, still no row
    expect((await tick()).errors).toHaveLength(1);
    expect(app.store.listLedger('team')).toHaveLength(1);

    broken = false;
    const ok = await tick();
    expect(ok.errors).toEqual([]);
    expect(keys(ok)).toEqual([`acme/a#${first}`]);
  });

  it('a repository where every pull request fails holds up neither its own later pull requests nor the rule\'s other repository', async () => {
    const { sites: [a, b], app, tick, keys } = setup('sdlc-auto-failall-', ['acme/a', 'acme/b'], () => [rule('team', ['acme/a', 'acme/b'], { per_tick: 2 })]);
    const a1 = pr(a!, 'a-one'); const a2 = pr(a!, 'a-two'); const a3 = pr(a!, 'a-three');
    const b1 = pr(b!, 'b-one');
    const create = app.engine.createTask.bind(app.engine);
    const attempted: number[] = [];
    let healthy = [a3];   // the only pull request of acme/a that can be turned into a task
    app.engine.createTask = async (input) => {
      if (input.repoPath === a!.repo) { attempted.push(input.prNumber!); if (!healthy.includes(input.prNumber!)) throw new Error('setup_command failed'); }
      return create(input);
    };

    // more failures than per_tick, all older than the pull request that works: it is still reached, in the same tick
    const r = await tick();
    expect(attempted).toEqual([a1, a2, a3]);
    expect(r.errors).toEqual([`[automation team] acme/a#${a1}: setup_command failed`, `[automation team] acme/a#${a2}: setup_command failed`]);
    expect(keys(r)).toEqual([`acme/a#${a3}`, `acme/b#${b1}`]);   // failures do not use up per_tick either

    // the failed ones are tried again on every tick, and start once they can
    expect((await tick()).errors).toHaveLength(2);
    healthy = [a1, a2, a3];
    const ok = await tick();
    expect(ok.errors).toEqual([]);
    expect(keys(ok)).toEqual([`acme/a#${a1}`, `acme/a#${a2}`]);
  });
});

describe('the background tick', () => {
  it('runs the automations and then the task sync; the task sync alone does not evaluate rules', async () => {
    const { sites: [a], app } = setup('sdlc-auto-tick-', ['acme/a'], () => [rule('team', ['acme/a'])]);
    pr(a!, 'feature');

    // what POST /tasks/sync and `sdlc sync` call
    await app.engine.syncTasks();
    expect(a!.gh.prListCalls).toEqual([]);
    expect(app.store.listTasks()).toEqual([]);

    const r = await backgroundTick(app, { log: () => {}, error: () => {} });
    for (const c of r.automations!.created) await app.engine.advance(c.taskId);
    expect(r.automations!.created).toHaveLength(1);
    expect(r.sync).not.toBeNull();
  });

  it('does nothing at all with pr_sync_interval: off', async () => {
    const { sites: [a], app } = setup('sdlc-auto-off-', ['acme/a'], () => [rule('team', ['acme/a'])], { config: { pr_sync_interval: 'off' } });
    pr(a!, 'feature');
    let synced = 0;
    app.engine.syncTasks = async () => { synced++; return { checked: 0, changes: [], errors: [] }; };
    expect(await backgroundTick(app, { log: () => {}, error: () => {} })).toEqual({ automations: null, sync: null });
    expect(a!.gh.prListCalls).toEqual([]);
    expect(synced).toBe(0);
    expect(app.store.listTasks()).toEqual([]);
  });

  it('still syncs the tasks when the automation pass itself blows up', async () => {
    const { app } = setup('sdlc-auto-tick-throw-', ['acme/a'], () => [rule('team', ['acme/a'])]);
    // not the failure of one rule: the pass cannot even read its rules
    Object.defineProperty(app.config, 'automations', { get() { throw new Error('config is being replaced'); }, configurable: true });
    const err: string[] = [];
    const r = await backgroundTick(app, { log: () => {}, error: (...x: unknown[]) => { err.push(x.join(' ')); } });
    expect(r.automations).toBeNull();
    expect(r.sync).toEqual({ checked: 0, changes: [], errors: [] });
    expect(err).toEqual(['[automation] failed: config is being replaced']);
  });
});

describe('a task started by an automation is an ordinary reviewer task', () => {
  it('clean review: the checkpoint answers itself and the pull request is approved on GitHub', async () => {
    const { sites: [a], app, tick } = setup('sdlc-auto-clean-', ['acme/a'], () => [rule('team', ['acme/a'])]);
    const n = pr(a!, 'feature');
    const { created } = await tick();
    const taskId = created[0]!.taskId;

    expect(app.store.getTask(taskId)).toMatchObject({ approveOnClean: true, status: 'pr_open' });
    expect(app.store.openHilForTask(taskId)).toEqual([]);
    const hil = app.store.listHil({ taskId }).find((h) => h.kind === 'approve_result')!;
    expect([hil.status, hil.answeredVia, hil.response?.reviewEvent]).toEqual(['answered', 'auto', 'approve']);
    expect(a!.gh.reviews).toEqual([{ number: n, event: 'APPROVE', body: '', comments: [] }]);
  });

  it('review with findings: waits at approve_result, nothing is posted', async () => {
    const { sites: [a], app, tick } = setup('sdlc-auto-findings-', ['acme/a'], () => [rule('team', ['acme/a'])], { review: FINDING });
    pr(a!, 'feature');
    const { created } = await tick();
    const taskId = created[0]!.taskId;

    expect(app.store.getTask(taskId)!.status).toBe('waiting_hil');
    expect(app.store.openHilForTask(taskId).map((h) => h.kind)).toEqual(['approve_result']);
    expect(a!.gh.reviews).toEqual([]);
    expect(a!.gh.calls.filter((c) => c.startsWith('review') || c.startsWith('comment'))).toEqual([]);
  });

  it('review with findings and the rule\'s auto-answer on: the findings are posted without asking', async () => {
    const { sites: [a], app, tick } = setup('sdlc-auto-findings-aar-', ['acme/a'], () => [rule('team', ['acme/a'], { auto_answer_review: true })], { review: FINDING });
    const n = pr(a!, 'feature');
    const { created } = await tick();
    const taskId = created[0]!.taskId;

    expect(app.store.openHilForTask(taskId)).toEqual([]);
    const hil = app.store.listHil({ taskId }).find((h) => h.kind === 'approve_result')!;
    expect([hil.status, hil.answeredVia, hil.response?.reviewEvent, hil.response?.findings]).toEqual(['answered', 'auto', 'comment', { 'review:0': 'post' }]);
    expect(hil.summary).toContain('auto-answered by automation rule: posting 1 findings, skipping 0 nits; COMMENT');
    expect(a!.gh.reviews.map((r) => [r.number, r.event])).toEqual([[n, 'COMMENT']]);
    expect(app.store.getTask(taskId)!.status).toBe('pr_open');
  });
});
