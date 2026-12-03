import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { makeRemoteRepo, testApp, tmpDir } from '../helpers.js';
import { reposRoutes } from '../../server/src/http/routes/repos.js';

/** Two configured repositories: `acme/web` is worked on as alice-bot, `acme/api` as tester. GitHub is the fake, so no `gh` is needed. */
function setup() {
  const dir = tmpDir('sdlc-repo-authors-');
  const { repo: web, bare } = makeRemoteRepo(dir);
  const api = `${dir}/api`;
  const gh = new FakeGitHub(bare);
  const app = testApp(dir, new FakeRunner(() => ({ act: () => ({ text: 'ok' }) })), { repos: [{ name: 'acme/web', path: web, gh_user: 'alice-bot' }, { name: 'acme/api', path: api, gh_user: 'tester' }] }, gh);
  const hono = new Hono().route('/api', reposRoutes(app));
  hono.onError((e, c) => c.json({ error: e.message }, ((e as { status?: number }).status ?? 500) as 500));
  const authors = async (name: string) => {
    const r = await hono.request(`/api/repos/${encodeURIComponent(name)}/authors`);
    return { status: r.status, body: await r.json() as { authors: string[]; errors: string[] } };
  };
  return { gh, app, web, api, authors };
}

describe('GET /repos/:id/authors', () => {
  it('joins the authors of pull requests in every state with the assignees, each login once', async () => {
    const { gh, web, authors } = setup();
    const merged = gh.openPr('a', 'main', 'a', '', 'Carol');
    const closed = gh.openPr('b', 'main', 'b', '', 'dave');
    gh.openPr('c', 'main', 'c', '', 'app/dependabot');
    gh.openPr('d', 'main', 'd', '', 'carol');
    gh.prs.get(merged)!.state = 'MERGED';
    gh.prs.get(closed)!.state = 'CLOSED';
    gh.assigneeLists.set(web, ['DAVE', 'erin']);
    expect(await authors('acme/web')).toEqual({ status: 200, body: { authors: ['carol', 'app/dependabot', 'dave', 'erin'], errors: [] } });
  });

  it('asks GitHub as the account of that repository', async () => {
    const { gh, web, api, authors } = setup();
    await authors('acme/web');
    await authors('acme/api');
    expect(gh.peopleCalls).toEqual([
      { source: 'prAuthors', cwd: web, user: 'alice-bot' }, { source: 'assignees', cwd: web, user: 'alice-bot' },
      { source: 'prAuthors', cwd: api, user: 'tester' }, { source: 'assignees', cwd: api, user: 'tester' },
    ]);
  });

  it('keeps what one source returned when the other fails, and says the list is incomplete', async () => {
    const { gh, web, authors } = setup();
    gh.prAuthorLists.set(web, ['carol']);
    gh.assigneeLists.set(web, ['erin']);
    gh.failAssignees.add(web);
    expect(await authors('acme/web')).toEqual({ status: 200, body: { authors: ['carol'], errors: [expect.stringContaining('403')] } });
    gh.failAssignees.clear(); gh.failPrAuthors.add(web);
    expect(await authors('acme/web')).toEqual({ status: 200, body: { authors: ['erin'], errors: [expect.stringContaining('502')] } });
  });

  it('a repository GitHub fails for answers with an empty list, and the other one is not affected', async () => {
    const { gh, web, api, authors } = setup();
    for (const p of [web, api]) { gh.prAuthorLists.set(p, ['carol']); gh.assigneeLists.set(p, ['erin']); }
    gh.failPrAuthors.add(web); gh.failAssignees.add(web);
    const [broken, fine] = await Promise.all([authors('acme/web'), authors('acme/api')]);
    expect(broken.status).toBe(200);
    expect(broken.body.authors).toEqual([]);
    expect(broken.body.errors).toHaveLength(2);
    expect(fine).toEqual({ status: 200, body: { authors: ['carol', 'erin'], errors: [] } });
  });

  it('is not an error either when the account of the repository cannot be resolved', async () => {
    const { app, authors } = setup();
    app.accounts.forRepo = async () => { throw new Error('keyring is locked'); };
    expect(await authors('acme/web')).toEqual({ status: 200, body: { authors: [], errors: ['keyring is locked'] } });
  });

  it('answers 404 for a repository that is not configured', async () => {
    const { gh, authors } = setup();
    expect((await authors('acme/gone')).status).toBe(404);
    expect(gh.peopleCalls).toEqual([]);
  });
});
