import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { CONFIG_VERSION, loadConfig, saveConfig } from '../../server/src/config/config.js';
import { createApp } from '../../server/src/app.js';
import { createHttpApp } from '../../server/src/http/app.js';
import { FakeRunner } from '../fakes/fake-runner.js';
import { testApp, tmpDir } from '../helpers.js';
import { FakeDocker } from '../fakes/fake-docker.js';

/** SDLC_TELEGRAM_TOKEN and SDLC_TOKEN live in the env file: saving the config must not copy them into config.yaml. */
describe('saveConfig', () => {
  afterEach(() => vi.unstubAllEnvs());

  const setup = (file: Record<string, unknown>) => {
    const dir = tmpDir('sdlc-config-save-');
    const configPath = path.join(dir, 'config.yaml');
    fs.writeFileSync(configPath, YAML.stringify({ data_dir: path.join(dir, 'data'), ...file }));
    return configPath;
  };
  const read = (p: string) => YAML.parse(fs.readFileSync(p, 'utf8'));

  it('leaves secrets taken from the environment out of the file', () => {
    vi.stubEnv('SDLC_TELEGRAM_TOKEN', 'env-bot'); vi.stubEnv('SDLC_TOKEN', 'env-server');
    const configPath = setup({ telegram: { enabled: true, chat_id: '1' } });
    const cfg = loadConfig(configPath);
    expect([cfg.telegram.bot_token, cfg.server.token]).toEqual(['env-bot', 'env-server']);
    cfg.max_loops = 3;
    saveConfig(cfg, configPath);
    const saved = read(configPath);
    expect(saved.max_loops).toBe(3);
    expect(saved.telegram).toEqual({ enabled: true, chat_id: '1' });
    expect(saved.server?.token).toBeUndefined();
    expect(fs.readFileSync(configPath, 'utf8')).not.toContain('env-');
  });

  it('keeps what the file had when the environment overrides it', () => {
    vi.stubEnv('SDLC_TELEGRAM_TOKEN', 'env-bot');
    const configPath = setup({ telegram: { enabled: true, bot_token: 'file-bot' } });
    saveConfig(loadConfig(configPath), configPath);
    expect(read(configPath).telegram.bot_token).toBe('file-bot');
  });

  it('still writes secrets that did not come from the environment', () => {
    vi.stubEnv('SDLC_TELEGRAM_TOKEN', ''); vi.stubEnv('SDLC_TOKEN', '');
    const configPath = setup({});
    const cfg = loadConfig(configPath);
    cfg.server.token = 'generated'; cfg.telegram.bot_token = 'typed';
    saveConfig(cfg, configPath);
    expect(read(configPath).server.token).toBe('generated');
    expect(read(configPath).telegram.bot_token).toBe('typed');
  });

  /** A default frozen into the file is a default that never changes again: only what differs from the schema is written. */
  it('writes only what differs from the defaults', () => {
    vi.stubEnv('SDLC_TELEGRAM_TOKEN', ''); vi.stubEnv('SDLC_TOKEN', '');
    const configPath = setup({ max_loops: 15, max_parallel_tasks: 10, limits: { phases: 'off' }, server: { host: '127.0.0.1', port: 7337, token_in_url: true }, models: { phases: {} }, repos: [] });
    const cfg = loadConfig(configPath);
    cfg.server.port = 7400;
    saveConfig(cfg, configPath);
    const saved = read(configPath);
    expect(Object.keys(saved).sort()).toEqual(['config_version', 'data_dir', 'server']);
    expect(saved.config_version).toBe(CONFIG_VERSION);
    expect(saved.server).toEqual({ port: 7400 });
  });

  /** Pruning is a chance to lose a setting: every value a user really chose has to come back after a save. */
  it('keeps every value that differs from the default across a save', () => {
    vi.stubEnv('SDLC_TELEGRAM_TOKEN', ''); vi.stubEnv('SDLC_TOKEN', '');
    const configPath = setup({
      config_version: CONFIG_VERSION,
      worktrees_dir: '/wt', repos_dir: '/repos', pipelines_dirs: ['/p1'],
      default_pipeline: 'quick', max_parallel_tasks: 3, task_budget_usd: 'off', max_loops: 0,
      recheck_scope: 'full', limits: { phases: 'pipeline' }, merge_method: 'squash',
      models: { default: 'opus', effort: 'max', phases: { review: { model: 'sonnet' } } },
      question_timeout: '3d', subagent_timeout: '2h', auto_resume_on_restart: false, cleanup: 'on_pr',
      pr_feedback_from: 'anyone', env_allow: ['FOO'], git_author: 'Me <m@m>',
      repos: [{ name: 'r', path: '/r', gh_user: 'u' }], pr_sync_interval: 'off',
      server: { host: '0.0.0.0', port: 1234, public_url: 'http://x', token: 'tok', token_in_url: false },
      telegram: { enabled: true, bot_token: 'bt', chat_id: 'ci' },
    });
    const before = loadConfig(configPath);
    saveConfig(before, configPath);
    expect(loadConfig(configPath)).toEqual(before);
  });

  /** The write is a temp file renamed over the config: a crash mid-write leaves the old file, and nothing is left behind. */
  it('replaces the file in one step, leaves no temp file and keeps the file mode', () => {
    vi.stubEnv('SDLC_TELEGRAM_TOKEN', ''); vi.stubEnv('SDLC_TOKEN', '');
    const configPath = setup({ max_loops: 4 });
    fs.chmodSync(configPath, 0o600);   // it holds the access token
    const cfg = loadConfig(configPath);
    // taken after the load: loading migrates the file and already replaces it once, which frees the first inode number
    // for the next temp file to reuse; the file that is in place now cannot share its number with the one replacing it
    const inode = fs.statSync(configPath).ino;
    cfg.max_loops = 7;
    saveConfig(cfg, configPath);
    expect(read(configPath).max_loops).toBe(7);
    expect(fs.readdirSync(path.dirname(configPath)).filter((f) => f !== 'data')).toEqual(['config.yaml']);
    expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(configPath).ino).not.toBe(inode);   // a new file took its place; the old one was never truncated
  });

  it('leaves the old file intact, and no temp file, when the new one cannot be put in place', () => {
    vi.stubEnv('SDLC_TELEGRAM_TOKEN', ''); vi.stubEnv('SDLC_TOKEN', '');
    const configPath = setup({ max_loops: 4 });
    const cfg = loadConfig(configPath);   // stamps the config version into the file
    const before = fs.readFileSync(configPath, 'utf8');
    cfg.max_loops = 7;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('EIO: i/o error, rename'); });
    try { expect(() => saveConfig(cfg, configPath)).toThrow('EIO'); } finally { rename.mockRestore(); }
    expect(fs.readFileSync(configPath, 'utf8')).toBe(before);
    expect(fs.readdirSync(path.dirname(configPath)).filter((f) => f !== 'data')).toEqual(['config.yaml']);
  });

  it('writes a config that does not exist yet', () => {
    vi.stubEnv('SDLC_TELEGRAM_TOKEN', ''); vi.stubEnv('SDLC_TOKEN', '');
    const configPath = setup({});
    const cfg = loadConfig(configPath);
    const fresh = path.join(path.dirname(configPath), 'nested', 'config.yaml');
    cfg.max_loops = 2;
    saveConfig(cfg, fresh);
    expect(read(fresh).max_loops).toBe(2);
    expect(fs.readdirSync(path.dirname(fresh))).toEqual(['config.yaml']);
  });

  it('cleanup: on_pr and the legacy on_approve load as written; a file without it is never', () => {
    vi.stubEnv('SDLC_TELEGRAM_TOKEN', ''); vi.stubEnv('SDLC_TOKEN', '');
    expect(loadConfig(setup({})).cleanup).toBe('never');
    for (const v of ['on_pr', 'on_approve', 'never'] as const) {
      const configPath = setup({ cleanup: v });
      expect(loadConfig(configPath).cleanup).toBe(v);
      saveConfig(loadConfig(configPath), configPath);
      expect(loadConfig(configPath).cleanup).toBe(v);
    }
    expect(() => loadConfig(setup({ cleanup: 'always' }))).toThrow();
  });

  it('PUT /config accepts cleanup on_pr and on_approve, GET returns what was stored', async () => {
    vi.stubEnv('SDLC_TELEGRAM_TOKEN', ''); vi.stubEnv('SDLC_TOKEN', '');
    const dir = tmpDir('sdlc-config-cleanup-');
    const configPath = path.join(dir, 'config.yaml');
    const app = createApp({ config: testApp(dir, new FakeRunner(() => ({}))).config, runner: new FakeRunner(() => ({ act: () => ({}) })), dbFile: ':memory:', docker: new FakeDocker(), configPath });
    const hono = createHttpApp(app);
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${app.config.server.token!}` };
    for (const cleanup of ['on_pr', 'on_approve', 'never']) {
      const res = await hono.request('/api/config', { method: 'PUT', headers, body: JSON.stringify({ cleanup }) });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { cleanup: string }).cleanup).toBe(cleanup);
      expect(app.config.cleanup).toBe(cleanup);
      const got = await hono.request('/api/config', { headers });
      expect(((await got.json()) as { cleanup: string }).cleanup).toBe(cleanup);
      expect(read(configPath).cleanup).toBe(cleanup === 'never' ? undefined : cleanup);   // the default is not written
    }
    const bad = await hono.request('/api/config', { method: 'PUT', headers, body: JSON.stringify({ cleanup: 'always' }) });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(app.config.cleanup).toBe('never');
  });

  it('subagent_timeout: 30m for a file that does not have it; only a positive duration is accepted', () => {
    expect(loadConfig(setup({ question_timeout: '1h' })).subagent_timeout).toBe('30m');
    expect(loadConfig(setup({ subagent_timeout: '90m' })).subagent_timeout).toBe('90m');
    for (const bad of ['0m', 'off', '30', '30s']) expect(() => loadConfig(setup({ subagent_timeout: bad }))).toThrow();
  });

  it('does not put defaults back when the UI saves the settings', async () => {
    vi.stubEnv('SDLC_TELEGRAM_TOKEN', ''); vi.stubEnv('SDLC_TOKEN', '');
    const dir = tmpDir('sdlc-config-put-');
    const configPath = path.join(dir, 'config.yaml');
    const config = { ...testApp(dir, new FakeRunner(() => ({}))).config, subagent_timeout: '1h' };   // file-only: the form neither shows nor sends it
    const runner = () => new FakeRunner(() => ({ act: () => ({}) }));
    const app = createApp({ config, runner: runner(), dbFile: ':memory:', docker: new FakeDocker(), configPath });
    const hono = createHttpApp(app);   // generates and persists the access token
    const token = app.config.server.token!;
    const body = { default_pipeline: 'standard', max_parallel_tasks: 10, max_loops: 15, recheck_scope: 'delta', pr_feedback_from: 'collaborators', pr_sync_interval: 'off', task_budget_usd: 100, limits: { phases: 'off' }, merge_method: 'merge', cleanup: 'never', models: { phases: {} } };
    const res = await hono.request('/api/config', { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    expect(res.status).toBe(200);
    const saved = read(configPath);
    expect(saved.limits).toBeUndefined();
    expect([saved.subagent_timeout, app.config.subagent_timeout]).toEqual(['1h', '1h']);
    expect(saved.max_loops).toBeUndefined();
    expect(saved.task_budget_usd).toBeUndefined();
    expect(saved.config_version).toBe(CONFIG_VERSION);
    expect(saved.server.token).toBe(token);
    expect(saved.pipelines_dirs).toBeUndefined();   // sdlc's own pipelines/ never lands in the file
  });
});
