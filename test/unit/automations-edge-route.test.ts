import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { makeRemoteRepo, tmpDir } from '../helpers.js';
import { createApp } from '../../server/src/app.js';
import { loadConfig, saveConfig } from '../../server/src/config/config.js';
import { createHttpApp } from '../../server/src/http/app.js';
import { FakeDocker } from '../fakes/fake-docker.js';

/** The automation routes through the real HTTP app (auth, error mapping, mounting), on a real config.yaml. */

const RULE = { name: 'team', on: 'pr_open', repos: ['acme/a'], where: { authors: ['alice'] }, do: { pipeline: 'review-pr' } };
const FULL = { name: 'team', enabled: true, on: 'pr_open', repos: ['acme/a'], where: { authors: ['alice'], draft: false, base: [] }, do: { pipeline: 'review-pr', review_mode: 'line', auto_answer_review: false }, limit: { per_tick: 2 } };
const { name: _name, ...FIELDS } = FULL;

function setup(prefix: string, file: Record<string, unknown> = {}) {
  vi.stubEnv('SDLC_TELEGRAM_TOKEN', ''); vi.stubEnv('SDLC_TOKEN', '');
  const dir = tmpDir(prefix);
  const { repo, bare } = makeRemoteRepo(dir);
  const configPath = path.join(dir, 'config.yaml');
  fs.writeFileSync(configPath, YAML.stringify({ data_dir: path.join(dir, 'data'), worktrees_dir: path.join(dir, 'wt'), server: { token: 'secret' }, repos: [{ name: 'acme/a', path: repo }], ...file }));
  const app = createApp({ config: loadConfig(configPath), configPath, dbFile: ':memory:', docker: new FakeDocker(), github: new FakeGitHub(bare), runner: new FakeRunner(() => ({ act: () => ({}) })) });
  const hono = createHttpApp(app);
  const call = async (method: string, url: string, body?: unknown, auth = true) => {
    const headers: Record<string, string> = {};
    if (auth) headers.authorization = 'Bearer secret';
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await hono.request(`/api${url}`, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: res.status, json: await res.json() as Record<string, unknown> };
  };
  const text = () => fs.readFileSync(configPath, 'utf8');
  return { app, dir, repo, configPath, call, text };
}

describe('automation routes in the real HTTP app', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it('are behind the access token like the rest of the API', async () => {
    const { app, call } = setup('sdlc-auto-http-auth-');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await call('GET', '/automations', undefined, false)).status).toBe(401);
    expect((await call('POST', '/automations', RULE, false)).status).toBe(401);
    expect((await call('PUT', '/automations/team', FIELDS, false)).status).toBe(401);
    expect((await call('DELETE', '/automations/team', undefined, false)).status).toBe(401);
    expect((await call('GET', '/automations/team/ledger', undefined, false)).status).toBe(401);
    expect(app.config.automations).toEqual([]);
    expect(await call('GET', '/automations')).toEqual({ status: 200, json: { automations: [] } });
  });

  it('answers every malformed body with a 400 that names the field, and leaves the file as it was', async () => {
    const { app, call, text, configPath } = setup('sdlc-auto-http-400-');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = text();
    const bad: [string, unknown, RegExp][] = [
      ['not JSON', '{ nope', /./],
      ['an array', [], /./],
      ['no name', { ...RULE, name: '   ' }, /name/],
      ['unknown event', { ...RULE, on: 'review_requested' }, /on/],
      ['no repos', { ...RULE, repos: [] }, /repos/],
      ['no authors', { ...RULE, where: { authors: [] } }, /where\.authors/],
      ['blank author', { ...RULE, where: { authors: [' '] } }, /where\.authors/],
      ['bad review mode', { ...RULE, do: { pipeline: 'review-pr', review_mode: 'deep' } }, /do\.review_mode/],
      ['zero per tick', { ...RULE, limit: { per_tick: 0 } }, /limit\.per_tick/],
      ['fractional per tick', { ...RULE, limit: { per_tick: 1.5 } }, /limit\.per_tick/],
      ['per tick as text', { ...RULE, limit: { per_tick: '2' } }, /limit\.per_tick/],
      ['enabled as text', { ...RULE, enabled: 'yes' }, /enabled/],
      ['unknown repo', { ...RULE, repos: ['acme/a', 'acme/zzz'] }, /acme\/zzz/],
      ['unknown pipeline', { ...RULE, do: { pipeline: 'no-such-pipeline' } }, /no-such-pipeline/],
    ];
    for (const [what, body, message] of bad) {
      const res = await call('POST', '/automations', body);
      expect([what, res.status]).toEqual([what, 400]);
      expect(String(res.json.error)).toMatch(message);
      expect(app.config.automations).toEqual([]);
    }
    expect(text()).toBe(before);
    expect(loadConfig(configPath).automations).toEqual([]);
  });

  it('stores the trimmed name, and a name that differs only by surrounding spaces is the same rule', async () => {
    const { app, call, configPath } = setup('sdlc-auto-http-trim-');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await call('POST', '/automations', { ...RULE, name: '  team ' })).status).toBe(201);
    expect(app.config.automations.map((a) => a.name)).toEqual(['team']);
    expect((await call('POST', '/automations', { ...RULE, name: 'team  ' })).status).toBe(409);
    expect(loadConfig(configPath).automations).toHaveLength(1);
  });

  it('a refused edit leaves the stored rule and the file untouched; an accepted one is what the next load reads', async () => {
    const { app, call, text, configPath } = setup('sdlc-auto-http-edit-');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await call('POST', '/automations', RULE)).status).toBe(201);
    const before = text();
    for (const body of [{ ...FIELDS, repos: ['acme/zzz'] }, { ...FIELDS, do: { pipeline: 'nope' } }, { ...FIELDS, where: { authors: [] } }, { ...FIELDS, name: 'other' }, { enabled: false }, 'garbage']) {
      expect((await call('PUT', '/automations/team', body)).status).toBe(400);
      expect(app.config.automations).toEqual([FULL]);
    }
    expect(text()).toBe(before);

    const edited = { ...FIELDS, enabled: false, where: { authors: ['bob', 'carol'], draft: true, base: ['main'] }, do: { pipeline: 'review-pr', review_mode: 'conceptual', auto_answer_review: true }, limit: { per_tick: 5 } };
    const res = await call('PUT', '/automations/team', edited);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ name: 'team', ...edited, ledgerCount: 0 });
    expect(loadConfig(configPath).automations).toEqual([{ name: 'team', ...edited }]);
  });

  it('keeps the other settings of the file when rules are written, and the rules when the settings are saved', async () => {
    const { app, call, configPath } = setup('sdlc-auto-http-mix-', { max_loops: 7, pr_sync_interval: '10m' });
    expect((await call('POST', '/automations', RULE)).status).toBe(201);
    let cfg = loadConfig(configPath);
    expect([cfg.max_loops, cfg.pr_sync_interval, cfg.server.token, cfg.repos.map((r) => r.name)]).toEqual([7, '10m', 'secret', ['acme/a']]);

    // the Settings page saves the rest of the config through PUT /config
    expect((await call('PUT', '/config', { max_loops: 9 })).status).toBe(200);
    cfg = loadConfig(configPath);
    expect(cfg.max_loops).toBe(9);
    expect(cfg.automations).toEqual([FULL]);
    expect(app.config.automations).toEqual([FULL]);

    expect((await call('DELETE', '/automations/team')).status).toBe(200);
    expect(loadConfig(configPath).automations).toEqual([]);
    expect(YAML.parse(fs.readFileSync(configPath, 'utf8'))).not.toHaveProperty('automations');   // an empty list is a default: not written
    expect(loadConfig(configPath).max_loops).toBe(9);
  });

  it('answers the ledger of a name that never existed with an empty list, and 404 for writes to it', async () => {
    const { call } = setup('sdlc-auto-http-unknown-');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await call('GET', '/automations/nobody/ledger')).toEqual({ status: 200, json: { entries: [] } });
    expect((await call('PUT', '/automations/nobody', FIELDS)).status).toBe(404);
    expect((await call('DELETE', '/automations/nobody')).status).toBe(404);
  });
});

describe('saveConfig is atomic', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it('a save that dies before the rename leaves the previous file whole and no temp file behind', () => {
    vi.stubEnv('SDLC_TELEGRAM_TOKEN', ''); vi.stubEnv('SDLC_TOKEN', '');
    const dir = tmpDir('sdlc-config-atomic-');
    const configPath = path.join(dir, 'config.yaml');
    fs.writeFileSync(configPath, YAML.stringify({ data_dir: path.join(dir, 'data'), max_loops: 4 }));
    const cfg = loadConfig(configPath);   // the first load migrates the file and rewrites it once
    const before = fs.readFileSync(configPath, 'utf8');
    cfg.max_loops = 8;

    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('EIO: i/o error, rename'); });
    expect(() => saveConfig(cfg, configPath)).toThrow(/EIO/);
    rename.mockRestore();

    expect(fs.readFileSync(configPath, 'utf8')).toBe(before);
    expect(loadConfig(configPath).max_loops).toBe(4);
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('config.yaml'))).toEqual(['config.yaml']);

    // and the same config saves fine afterwards
    saveConfig(cfg, configPath);
    expect(loadConfig(configPath).max_loops).toBe(8);
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('config.yaml'))).toEqual(['config.yaml']);
  });

  it('never exposes a half-written config.yaml: the target is only ever replaced by a rename', () => {
    vi.stubEnv('SDLC_TELEGRAM_TOKEN', ''); vi.stubEnv('SDLC_TOKEN', '');
    const dir = tmpDir('sdlc-config-atomic-rename-');
    const configPath = path.join(dir, 'config.yaml');
    fs.writeFileSync(configPath, YAML.stringify({ data_dir: path.join(dir, 'data') }));
    const cfg = loadConfig(configPath);
    cfg.max_loops = 6;
    const inode = fs.statSync(configPath).ino;
    const renames: [string, string][] = [];
    const real = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      // at the moment of the rename the temp file already holds the complete new config, next to the target
      expect(path.dirname(String(from))).toBe(dir);
      expect((YAML.parse(fs.readFileSync(from, 'utf8')) as { max_loops: number }).max_loops).toBe(6);
      renames.push([String(from), String(to)]);
      real(from, to);
    });
    saveConfig(cfg, configPath);
    expect(renames).toHaveLength(1);
    expect(renames[0]![1]).toBe(configPath);
    expect(fs.statSync(configPath).ino).not.toBe(inode);   // a new file took its place; the old one was not written into
  });
});
