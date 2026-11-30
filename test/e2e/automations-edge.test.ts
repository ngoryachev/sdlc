import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { makeRemoteRepo, sh, testApp, tmpDir } from '../helpers.js';
import type { PrListItem, RepoAuth } from '../../server/src/git/gh.js';
import { runAutomations } from '../../server/src/engine/automations.js';

/** Edge cases of the automation pass that the main suite (automations.test.ts) does not reach. */

const FINDING = { verdict: 'request_changes', summary: 'needs work', findings: [{ severity: 'blocking', title: 'Wrong second line', description: 'two should be 2', file: 'feature.txt', line: 2 }] };

const rule = (name: string, repos: string[], o: { authors?: string[]; per_tick?: number } = {}) => ({
  name, on: 'pr_open', repos, where: { authors: o.authors ?? ['alice'] }, do: { pipeline: 'review-pr' },
  ...(o.per_tick ? { limit: { per_tick: o.per_tick } } : {}),
});

function setup(prefix: string, rules: unknown[], o: { ghUser?: string } = {}) {
  const dir = tmpDir(prefix);
  const { repo, bare } = makeRemoteRepo(dir);
  const gh = new FakeGitHub(bare);
  const app = testApp(dir, new FakeRunner(() => ({ act: () => ({ structured: FINDING }) })), {
    pr_sync_interval: '3m', repos: [{ name: 'acme/a', path: repo, ...(o.ghUser ? { gh_user: o.ghUser } : {}) }], automations: rules,
  }, gh);
  /** A pushed branch with one commit and a pull request for it. */
  const pr = (branch: string, author = 'alice'): number => {
    sh(repo, ['checkout', '-q', '-b', branch, 'main']);
    fs.writeFileSync(path.join(repo, 'feature.txt'), `one\ntwo\n${branch}\n`);
    sh(repo, ['add', '-A']); sh(repo, ['commit', '-q', '-m', `${branch}: work`]);
    sh(repo, ['push', '-q', 'origin', branch]);
    sh(repo, ['checkout', '-q', 'main']); sh(repo, ['branch', '-q', '-D', branch]);
    return gh.openPr(branch, 'main', `PR ${branch}`, '', author);
  };
  /** One automation pass; every task it starts is run to wherever it stops before the test goes on. */
  const tick = async () => {
    const r = await runAutomations(app);
    for (const c of r.created) await app.engine.advance(c.taskId);
    return r;
  };
  const keys = (r: { created: { eventKey: string }[] }) => r.created.map((c) => c.eventKey);
  return { dir, repo, gh, app, pr, tick, keys };
}

describe('automations: the pr_open source', () => {
  it('lists the pull requests with the account of the repository', async () => {
    const { gh, app, pr, tick, keys } = setup('sdlc-auto-edge-auth-', [rule('team', ['acme/a'])], { ghUser: 'sdlc-bot' });
    const n = pr('feature');
    const seen: (RepoAuth | undefined)[] = [];
    const list = gh.prList.bind(gh);
    (gh as unknown as { prList(cwd: string, auth?: RepoAuth): Promise<PrListItem[]> }).prList = async (cwd, auth) => { seen.push(auth); return list(cwd); };
    expect(keys(await tick())).toEqual([`acme/a#${n}`]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.user).toBe('sdlc-bot');
    expect(app.store.listTasks()).toHaveLength(1);
  });

  it('survives a pull request without an author and one without a reviews list', async () => {
    const { gh, pr, tick, keys } = setup('sdlc-auto-edge-shape-', [rule('team', ['acme/a'])], { ghUser: 'sdlc-bot' });
    const ghost = pr('by-ghost');
    const plain = pr('plain');
    const list = gh.prList.bind(gh);
    gh.prList = async (cwd) => (await list(cwd)).map((p) => (p.number === ghost ? { ...p, author: null } : { ...p, reviews: undefined as unknown as PrListItem['reviews'] }));
    const r = await tick();
    expect(r.errors).toEqual([]);
    expect(keys(r)).toEqual([`acme/a#${plain}`]);   // nobody's pull request matches no author
  });

  it('compares the reviewing account case-insensitively, and ignores a review whose author is gone', async () => {
    const { gh, pr, tick, keys } = setup('sdlc-auto-edge-reviewer-', [rule('team', ['acme/a'])], { ghUser: 'SDLC-Bot' });
    const reviewed = pr('reviewed');
    const other = pr('other');
    gh.addReview(reviewed, 'sdlc-bot', 'APPROVED');
    gh.addReview(other, 'carol', 'CHANGES_REQUESTED');   // somebody else's review does not count
    gh.submittedReviews.get(other)!.push({ author: null, state: 'COMMENTED' });
    const r = await tick();
    expect(r.errors).toEqual([]);
    expect(keys(r)).toEqual([`acme/a#${other}`]);
  });
});

describe('automations: one pull request, one task', () => {
  it('a rule that names a repository twice starts one task per pull request', async () => {
    const { app, pr, tick, keys } = setup('sdlc-auto-edge-twice-', [rule('team', ['acme/a', 'acme/a'])]);
    const n = pr('feature');
    const r = await tick();
    expect(r.errors).toEqual([]);
    expect(keys(r)).toEqual([`acme/a#${n}`]);
    expect(app.store.listTasks()).toHaveLength(1);
    expect(app.store.listLedger('team')).toHaveLength(1);
  });

  it('two rules matching one pull request: the first takes it, the second waits quietly and has its own ledger', async () => {
    const { app, pr, tick, keys } = setup('sdlc-auto-edge-tworules-', [rule('first', ['acme/a']), rule('second', ['acme/a'])]);
    const n = pr('feature');
    const r = await tick();
    expect(r.errors).toEqual([]);
    expect(r.created.map((c) => c.automation)).toEqual(['first']);
    expect(app.store.listTasks()).toHaveLength(1);
    expect(app.store.hasLedger('second', `acme/a#${n}`)).toBe(false);
    // while the first rule's task is alive nothing else happens, tick after tick
    expect(await tick()).toEqual({ created: [], errors: [] });
    expect(keys(await tick())).toEqual([]);
    expect(app.store.listTasks()).toHaveLength(1);
  });

  it('the default limit is two tasks per tick', async () => {
    const { pr, tick, keys } = setup('sdlc-auto-edge-default-limit-', [rule('team', ['acme/a'])]);
    const [a, b, c] = [pr('one'), pr('two'), pr('three')];
    expect(keys(await tick())).toEqual([`acme/a#${a}`, `acme/a#${b}`]);
    expect(keys(await tick())).toEqual([`acme/a#${c}`]);
    expect(keys(await tick())).toEqual([]);
  });
});

describe('automations: a pull request that can never be turned into a task', () => {
  /** A pull request whose head branch is not in the repository, as with one opened from a fork: `createTask` fails on it every time. */
  const unstartable = (gh: FakeGitHub, branch: string) => gh.openPr(branch, 'main', `PR ${branch}`, '', 'alice');

  it('per_tick: 1 — the pull request behind it still gets its task', async () => {
    const { gh, app, pr, tick } = setup('sdlc-auto-edge-starve1-', [rule('team', ['acme/a'], { per_tick: 1 })]);
    const bad = unstartable(gh, 'from-a-fork');
    const good = pr('good');

    const started: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await tick();
      started.push(...r.created.map((c) => c.eventKey));
      expect(r.errors.some((e) => e.startsWith(`[automation team] acme/a#${bad}:`))).toBe(true);   // reported on every tick
    }
    expect(app.store.hasLedger('team', `acme/a#${bad}`)).toBe(false);
    // the request: "A failed action writes nothing, so the next tick tries again" and a failure "does not stop the tick";
    // a pull request that fails forever must not keep the ones behind it from ever being reviewed
    expect(started).toEqual([`acme/a#${good}`]);
  });

  it('default per_tick — two such pull requests do not keep a third one waiting forever', async () => {
    const { gh, pr, tick } = setup('sdlc-auto-edge-starve2-', [rule('team', ['acme/a'])]);
    unstartable(gh, 'fork-one'); unstartable(gh, 'fork-two');
    const good = pr('good');

    const started: string[] = [];
    for (let i = 0; i < 3; i++) started.push(...(await tick()).created.map((c) => c.eventKey));
    expect(started).toEqual([`acme/a#${good}`]);
  });

  it('retrying it on every tick leaves nothing behind: no task, no worktree, no branch', async () => {
    const { repo, gh, app, pr, tick } = setup('sdlc-auto-edge-residue-', [rule('team', ['acme/a'], { per_tick: 1 })]);
    // failures are no longer bounded per tick, so every one of them is attempted on every tick
    const bad = ['fork-one', 'fork-two', 'fork-three'].map((b) => unstartable(gh, b));
    const good = [pr('good-one'), pr('good-two')];

    const perTick: string[][] = [];
    for (let i = 0; i < 4; i++) {
      const r = await tick();
      perTick.push(r.created.map((c) => c.eventKey));
      expect(r.errors).toHaveLength(bad.length);   // one line per failing pull request, every tick
    }
    // per_tick still bounds what is started, and the failures in front do not use it up
    expect(perTick).toEqual([[`acme/a#${good[0]}`], [`acme/a#${good[1]}`], [], []]);
    expect(app.store.listTasks().map((t) => t.prNumber).sort()).toEqual(good);
    for (const n of bad) expect(app.store.hasLedger('team', `acme/a#${n}`)).toBe(false);
    // the main checkout plus one worktree per started task; the local branches are those two plus main
    expect(sh(repo, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree '))).toHaveLength(1 + good.length);
    expect(sh(repo, ['branch', '--format=%(refname:short)']).split('\n').filter(Boolean).sort()).toEqual(['good-one', 'good-two', 'main']);
  });
});
