import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Hono } from 'hono';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { makeRemoteRepo, someonesPr, tmpDir } from '../helpers.js';
import { createApp } from '../../server/src/app.js';
import { loadConfig } from '../../server/src/config/config.js';
import { HttpError } from '../../server/src/engine/engine.js';
import { runAutomations } from '../../server/src/engine/automations.js';
import { automationsRoutes } from '../../server/src/http/routes/automations.js';
import { tasksRoutes } from '../../server/src/http/routes/tasks.js';
import { FakeDocker } from '../fakes/fake-docker.js';

/** The status mapping createHttpApp installs: without it every refusal reads as a 500. */
const withErrors = (hono: Hono) => hono.onError((err, c) => (err instanceof HttpError ? c.json({ error: err.message, ...err.extra }, err.status as 400) : c.json({ error: err.message }, 500)));

const RULE = { name: 'team', on: 'pr_open', repos: ['acme/a'], where: { authors: ['alice'] }, do: { pipeline: 'review-pr' } };
const FULL = { name: 'team', enabled: true, on: 'pr_open', repos: ['acme/a'], where: { authors: ['alice'], draft: false, base: [] }, do: { pipeline: 'review-pr', review_mode: 'line', auto_answer_review: false }, limit: { per_tick: 2 } };
const { name: _name, ...FIELDS } = FULL;

/** An app on a real config.yaml, so a write that should not have happened would show in the file. */
function setup(prefix: string) {
  vi.stubEnv('SDLC_TELEGRAM_TOKEN', ''); vi.stubEnv('SDLC_TOKEN', '');
  const dir = tmpDir(prefix);
  const { repo, bare } = makeRemoteRepo(dir);
  const gh = new FakeGitHub(bare);
  const configPath = path.join(dir, 'config.yaml');
  fs.writeFileSync(configPath, YAML.stringify({ data_dir: path.join(dir, 'data'), worktrees_dir: path.join(dir, 'wt'), repos: [{ name: 'acme/a', path: repo }] }));
  const app = createApp({ config: loadConfig(configPath), configPath, dbFile: ':memory:', docker: new FakeDocker(), github: gh, runner: new FakeRunner(() => ({ act: () => ({ structured: { verdict: 'approve', summary: 'ok', findings: [] } }) })) });
  const hono = withErrors(new Hono().route('/api', automationsRoutes(app)).route('/api', tasksRoutes(app)));
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await hono.request(`/api${url}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: res.status, json: await res.json() as Record<string, unknown> };
  };
  const onDisk = () => (YAML.parse(fs.readFileSync(configPath, 'utf8')) as { automations?: unknown[] }).automations;
  return { app, repo, gh, configPath, call, onDisk };
}

describe('automation routes', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('creates a rule with its defaults, lists it, and writes it to config.yaml', async () => {
    const { app, call, onDisk, configPath } = setup('sdlc-auto-route-create-');
    expect((await call('GET', '/automations')).json).toEqual({ automations: [] });

    const created = await call('POST', '/automations', RULE);
    expect(created.status).toBe(201);
    expect(created.json).toEqual({ ...FULL, ledgerCount: 0 });
    expect(app.config.automations).toEqual([FULL]);
    expect(onDisk()).toEqual([FULL]);
    expect(loadConfig(configPath).automations).toEqual([FULL]);
    expect((await call('GET', '/automations')).json).toEqual({ automations: [{ ...FULL, ledgerCount: 0 }] });
  });

  it('keeps the review auto-answer toggle through POST, PUT, GET and config.yaml', async () => {
    const { app, call, onDisk, configPath } = setup('sdlc-auto-route-aar-');
    const on = { ...FULL, do: { ...FULL.do, auto_answer_review: true } };
    expect((await call('POST', '/automations', { ...RULE, do: { pipeline: 'review-pr', auto_answer_review: true } })).json).toEqual({ ...on, ledgerCount: 0 });
    expect((await call('GET', '/automations')).json).toEqual({ automations: [{ ...on, ledgerCount: 0 }] });
    expect(onDisk()).toEqual([on]);
    expect(loadConfig(configPath).automations).toEqual([on]);

    const { name: _n, ...onFields } = on;
    const off = await call('PUT', '/automations/team', { ...onFields, do: { ...on.do, auto_answer_review: false } });
    expect(off.status).toBe(200);
    expect(off.json).toEqual({ ...FULL, ledgerCount: 0 });
    expect(app.config.automations).toEqual([FULL]);
    expect(loadConfig(configPath).automations).toEqual([FULL]);
  });

  it('answers 409 for a name that is taken', async () => {
    const { app, call } = setup('sdlc-auto-route-dup-');
    await call('POST', '/automations', RULE);
    const again = await call('POST', '/automations', { ...RULE, where: { authors: ['bob'] } });
    expect(again.status).toBe(409);
    expect(again.json.error).toBe('automation "team" already exists');
    expect(app.config.automations).toEqual([FULL]);
  });

  it.each([
    ['an unknown repository', { ...RULE, repos: ['acme/a', 'acme/ghost'] }, 'unknown repository "acme/ghost" (not in the configured repos)'],
    ['an unknown pipeline', { ...RULE, do: { pipeline: 'no-such-pipeline' } }, 'unknown pipeline "no-such-pipeline"'],
    ['no authors', { ...RULE, where: { authors: [] } }, /^where\.authors: /],
    ['no repos', { ...RULE, repos: [] }, /^repos: /],
    ['an unknown event', { ...RULE, on: 'review_requested' }, /^on: /],
    ['a bad review mode', { ...RULE, do: { pipeline: 'review-pr', review_mode: 'deep' } }, /^do\.review_mode: /],
    ['a bad per_tick', { ...RULE, limit: { per_tick: 0 } }, /^limit\.per_tick: /],
    ['a body that is not JSON', '{not json', /./],
  ])('answers 400 for %s and leaves the config as it was', async (_what, body, message) => {
    const { app, call, onDisk, configPath } = setup('sdlc-auto-route-400-');
    await call('POST', '/automations', { ...RULE, name: 'existing' });
    const before = structuredClone(app.config.automations);
    const fileBefore = fs.readFileSync(configPath, 'utf8');

    const res = await call('POST', '/automations', body);
    expect(res.status).toBe(400);
    if (typeof message === 'string') expect(res.json.error).toBe(message); else expect(res.json.error).toMatch(message);
    expect(app.config.automations).toEqual(before);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(fileBefore);
    expect(onDisk()).toHaveLength(1);
    expect(loadConfig(configPath).automations).toEqual(before);   // the file still loads
  });

  it('edits a rule in place; the name stays', async () => {
    const { app, call, configPath } = setup('sdlc-auto-route-edit-');
    await call('POST', '/automations', RULE);
    await call('POST', '/automations', { ...RULE, name: 'other' });

    const edited = { ...FIELDS, where: { authors: ['alice', 'bob'], draft: true, base: ['main'] }, do: { pipeline: 'review-pr', review_mode: 'conceptual', auto_answer_review: true }, limit: { per_tick: 5 } };
    const res = await call('PUT', '/automations/team', edited);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ...edited, name: 'team', ledgerCount: 0 });
    expect(app.config.automations.map((a) => a.name)).toEqual(['team', 'other']);   // same place in the list
    expect(loadConfig(configPath).automations[0]).toEqual({ ...edited, name: 'team' });
    expect(loadConfig(configPath).automations[1]).toEqual({ ...FULL, name: 'other' });   // the other rule is untouched
  });

  it('addresses a rule whose name needs escaping in the URL', async () => {
    const { app, call } = setup('sdlc-auto-route-name-');
    const name = 'team/prs & drafts';
    expect((await call('POST', '/automations', { ...RULE, name })).status).toBe(201);
    const url = `/automations/${encodeURIComponent(name)}`;
    expect((await call('PUT', url, { ...FIELDS, enabled: false })).json).toMatchObject({ name, enabled: false });
    expect((await call('GET', `${url}/ledger`)).json).toEqual({ entries: [] });
    expect((await call('DELETE', url)).status).toBe(200);
    expect(app.config.automations).toEqual([]);
  });

  it('refuses an edit that renames, is invalid, dangles, or names no rule', async () => {
    const { app, call, configPath } = setup('sdlc-auto-route-edit-400-');
    await call('POST', '/automations', RULE);
    const fileBefore = fs.readFileSync(configPath, 'utf8');

    const renamed = await call('PUT', '/automations/team', { ...FIELDS, name: 'renamed' });
    expect(renamed.status).toBe(400);   // refused, not silently dropped: the ledger is keyed by the name
    expect((await call('PUT', '/automations/team', { ...FIELDS, where: { authors: [] } })).status).toBe(400);
    const dangling = await call('PUT', '/automations/team', { ...FIELDS, repos: ['acme/ghost'] });
    expect([dangling.status, dangling.json.error]).toEqual([400, 'unknown repository "acme/ghost" (not in the configured repos)']);
    expect((await call('PUT', '/automations/team', { ...FIELDS, do: { pipeline: 'nope' } })).status).toBe(400);
    expect((await call('PUT', '/automations/nobody', FIELDS)).status).toBe(404);

    expect(app.config.automations).toEqual([FULL]);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(fileBefore);
    expect(loadConfig(configPath).automations).toEqual([FULL]);
  });

  it('a hand-edited rule with a dangling reference does not block writing another rule', async () => {
    const { app, call, configPath } = setup('sdlc-auto-route-dangling-');
    app.config.automations.push({ ...FULL, name: 'by-hand', repos: ['acme/ghost'] } as typeof app.config.automations[number]);
    expect((await call('POST', '/automations', RULE)).status).toBe(201);
    expect(loadConfig(configPath).automations.map((a) => a.name)).toEqual(['by-hand', 'team']);
  });

  it('lets a rule with a dangling reference be switched off, but not back on', async () => {
    const { app, call, configPath } = setup('sdlc-auto-route-off-dangling-');
    // as after a hand edit, or after its repository was removed from the config
    app.config.automations.push({ ...FULL, name: 'by-hand', repos: ['acme/ghost'], do: { ...FULL.do, pipeline: 'no-such-pipeline' } } as typeof app.config.automations[number]);
    const { name: _n, ...fields } = app.config.automations[0]!;

    const off = await call('PUT', '/automations/by-hand', { ...fields, enabled: false });
    expect([off.status, off.json.enabled]).toEqual([200, false]);
    expect(loadConfig(configPath).automations[0]).toMatchObject({ name: 'by-hand', enabled: false, repos: ['acme/ghost'] });

    const on = await call('PUT', '/automations/by-hand', { ...fields, enabled: true });
    expect([on.status, on.json.error]).toEqual([400, 'unknown repository "acme/ghost" (not in the configured repos); unknown pipeline "no-such-pipeline"']);
    expect(app.config.automations[0]!.enabled).toBe(false);
    // creating a rule is checked whether it is on or not
    expect((await call('POST', '/automations', { ...RULE, enabled: false, repos: ['acme/ghost'] })).status).toBe(400);
  });

  it('turns a rule off and on with a PUT of the rule', async () => {
    const { app, repo, gh, call, configPath } = setup('sdlc-auto-route-toggle-');
    someonesPr(repo, gh);
    await call('POST', '/automations', RULE);

    const off = await call('PUT', '/automations/team', { ...FIELDS, enabled: false });
    expect([off.status, off.json.enabled]).toEqual([200, false]);
    expect(loadConfig(configPath).automations[0]!.enabled).toBe(false);
    expect(await runAutomations(app)).toEqual({ created: [], errors: [] });   // a rule that is off does nothing

    const on = await call('PUT', '/automations/team', { ...FIELDS, enabled: true });
    expect(on.json.enabled).toBe(true);
    const r = await runAutomations(app);
    for (const c of r.created) await app.engine.advance(c.taskId);
    expect(r.created).toHaveLength(1);
  });

  it('shows what a rule started, on the rule and on the task', async () => {
    const { app, repo, gh, call } = setup('sdlc-auto-route-ledger-');
    const n = someonesPr(repo, gh);
    await call('POST', '/automations', RULE);
    expect((await call('GET', '/automations/team/ledger')).json).toEqual({ entries: [] });

    const r = await runAutomations(app);
    const taskId = r.created[0]!.taskId;
    await app.engine.advance(taskId);

    expect((await call('GET', '/automations')).json).toMatchObject({ automations: [{ name: 'team', ledgerCount: 1 }] });
    // a row whose task is gone still shows, without the task
    app.store.insertLedger({ automation: 'team', eventKey: 'acme/a#99', taskId: 't_gone', createdAt: '2020-01-01T00:00:00.000Z' });
    expect((await call('GET', '/automations/team/ledger')).json).toEqual({ entries: [
      { eventKey: `acme/a#${n}`, taskId, createdAt: expect.any(String), task: { title: 'Add the feature', status: 'pr_open' } },
      { eventKey: 'acme/a#99', taskId: 't_gone', createdAt: '2020-01-01T00:00:00.000Z', task: null },
    ] });

    expect((await call('GET', `/tasks/${taskId}`)).json.automation).toBe('team');
    // a task somebody created by hand has no rule behind it
    const other = someonesPr(repo, gh, 'other');
    const byHand = await app.engine.createTask({ repoPath: repo, pipeline: 'review-pr', prNumber: other });
    await app.engine.advance(byHand.id);
    expect((await call('GET', `/tasks/${byHand.id}`)).json.automation).toBeNull();
  });

  it('deletes a rule and keeps its ledger, so the same name never fires twice for a pull request', async () => {
    const { app, repo, gh, call, onDisk, configPath } = setup('sdlc-auto-route-delete-');
    someonesPr(repo, gh);
    await call('POST', '/automations', RULE);
    const r = await runAutomations(app);
    await app.engine.advance(r.created[0]!.taskId);
    await app.engine.closeTask(r.created[0]!.taskId);

    const del = await call('DELETE', '/automations/team');
    expect([del.status, del.json]).toEqual([200, { ok: true }]);
    expect(app.config.automations).toEqual([]);
    expect(onDisk()).toBeUndefined();   // an empty list is not written
    expect(loadConfig(configPath).automations).toEqual([]);
    expect((await call('DELETE', '/automations/team')).status).toBe(404);
    expect(((await call('GET', '/automations/team/ledger')).json.entries as unknown[])).toHaveLength(1);

    // created again under the old name: the pull request it already fired for stays fired
    expect((await call('POST', '/automations', RULE)).json).toMatchObject({ name: 'team', ledgerCount: 1 });
    expect(await runAutomations(app)).toEqual({ created: [], errors: [] });
  });

  it('does not keep a rule in memory that could not be written to the file', async () => {
    const { app, call } = setup('sdlc-auto-route-persist-');
    app.persistConfig = () => { throw new Error('ENOSPC: no space left on device'); };
    const res = await call('POST', '/automations', RULE);
    expect(res.status).toBe(500);
    expect(app.config.automations).toEqual([]);
  });
});
