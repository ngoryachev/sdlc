import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Hono } from 'hono';
import { FakeRunner } from '../fakes/fake-runner.js';
import { FakeGitHub } from '../fakes/fake-github.js';
import { makeRemoteRepo, tmpDir } from '../helpers.js';
import { createApp } from '../../server/src/app.js';
import { loadConfig } from '../../server/src/config/config.js';
import { HttpError } from '../../server/src/engine/engine.js';
import { automationsRoutes } from '../../server/src/http/routes/automations.js';
import type { Automation, AutomationRow } from '../../ui/src/lib/api.js';
import { mergeAutomation } from '../../ui/src/lib/automationForm.js';
import { FakeDocker } from '../fakes/fake-docker.js';

/**
 * The Settings card's automation form against the real PUT route and config.yaml: the card's `strip`/`fields`, the
 * table toggle's body, the form's rebase on reload and its Save body, all built the way Settings.tsx builds them.
 */
const withErrors = (hono: Hono) => hono.onError((err, c) => (err instanceof HttpError ? c.json({ error: err.message }, err.status as 400) : c.json({ error: err.message }, 500)));

function setup(prefix: string) {
  vi.stubEnv('SDLC_TELEGRAM_TOKEN', ''); vi.stubEnv('SDLC_TOKEN', '');
  const dir = tmpDir(prefix);
  const { repo, bare } = makeRemoteRepo(dir);
  const configPath = path.join(dir, 'config.yaml');
  fs.writeFileSync(configPath, YAML.stringify({ data_dir: path.join(dir, 'data'), worktrees_dir: path.join(dir, 'wt'), repos: [{ name: 'acme/a', path: repo }] }));
  const app = createApp({ config: loadConfig(configPath), configPath, dbFile: ':memory:', docker: new FakeDocker(), github: new FakeGitHub(bare), runner: new FakeRunner(() => ({ act: () => ({ structured: {} }) })) });
  const hono = withErrors(new Hono().route('/api', automationsRoutes(app)));
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await hono.request(`/api${url}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json() as Record<string, unknown> };
  };
  const onDisk = (name: string) => loadConfig(configPath).automations.find((a) => a.name === name);
  return { call, onDisk };
}

// the card's helpers, as in Settings.tsx
const fields = ({ name: _name, ...rest }: Automation) => rest;
const strip = ({ ledgerCount: _n, ...rule }: AutomationRow): Automation => rule;

/** The form component's state machine: `rule` (draft) and `base`, rebased when `latest` changes, merged on Save. */
class Form {
  rule: Automation; base: Automation;
  constructor(initial: Automation) { this.rule = structuredClone(initial); this.base = structuredClone(initial); }
  edit(f: (d: Automation) => Automation) { this.rule = f(this.rule); }
  rebase(latest: Automation | undefined) {
    if (!latest || JSON.stringify(latest) === JSON.stringify(this.base)) return;
    this.rule = mergeAutomation(this.base, this.rule, latest);
    this.base = latest;
  }
  submit(latest: Automation | undefined) { const d = { ...this.rule, name: this.rule.name.trim() }; return latest ? mergeAutomation(this.base, d, latest) : d; }
}

const RULE: Automation = { name: 'team', enabled: false, on: 'pr_open', repos: ['acme/a'], where: { authors: ['alice'], draft: false, base: [] }, do: { pipeline: 'review-pr', review_mode: 'line', auto_answer_review: false }, limit: { per_tick: 2 } };

describe('automation form sync through the PUT route and config.yaml', () => {
  afterEach(() => vi.unstubAllEnvs());

  async function card(prefix: string, rule: Automation) {
    const s = setup(prefix);
    expect((await s.call('POST', '/automations', rule)).status).toBe(201);
    const load = async () => ((await s.call('GET', '/automations')).json.automations as AutomationRow[]).find((r) => r.name === rule.name);
    const toggle = async () => { const r = (await load())!; expect((await s.call('PUT', `/automations/${r.name}`, { ...fields(strip(r)), enabled: !r.enabled })).status).toBe(200); };
    const save = async (form: Form) => { const latest = strip((await load())!); const body = fields(form.submit(latest)); const res = await s.call('PUT', `/automations/${rule.name}`, body); expect(res.status, JSON.stringify(res.json)).toBe(200); };
    return { ...s, load, toggle, save };
  }

  for (const enabled of [false, true]) {
    it(`a rule ${enabled ? 'enabled' : 'disabled'} when Edit opens, toggled in the table, then Saved: the toggle survives on disk and in the reopened form`, async () => {
      const c = await card(`sdlc-auto-form-sync-${enabled}-`, { ...RULE, enabled });
      const form = new Form(strip((await c.load())!));
      await c.toggle();
      form.rebase(strip((await c.load())!));
      expect(form.rule.enabled).toBe(!enabled);
      await c.save(form);
      expect(c.onDisk('team')?.enabled).toBe(!enabled);
      expect(new Form(strip((await c.load())!)).rule.enabled).toBe(!enabled);
    });
  }

  it('the form ticks enabled itself, plus auto_answer_review and draft: all reach config.yaml', async () => {
    const c = await card('sdlc-auto-form-sync-own-', RULE);
    const form = new Form(strip((await c.load())!));
    form.edit((d) => ({ ...d, enabled: true, where: { ...d.where, draft: true }, do: { ...d.do, auto_answer_review: true } }));
    await c.save(form);
    expect(c.onDisk('team')).toMatchObject({ enabled: true, where: { draft: true }, do: { auto_answer_review: true } });
    expect(new Form(strip((await c.load())!)).rule).toMatchObject({ enabled: true, where: { draft: true }, do: { auto_answer_review: true } });
  });

  it('form edits auto_answer_review and draft, the table toggles enabled twice meanwhile: the last toggle and the form edits all survive', async () => {
    const c = await card('sdlc-auto-form-sync-twice-', RULE);
    const form = new Form(strip((await c.load())!));
    form.edit((d) => ({ ...d, where: { ...d.where, draft: true }, do: { ...d.do, auto_answer_review: true } }));
    await c.toggle(); form.rebase(strip((await c.load())!));
    expect(form.rule.enabled).toBe(true);
    await c.toggle(); form.rebase(strip((await c.load())!));
    expect(form.rule.enabled).toBe(false);
    expect(form.rule).toMatchObject({ where: { draft: true }, do: { auto_answer_review: true } });
    await c.save(form);
    expect(c.onDisk('team')).toMatchObject({ enabled: false, where: { draft: true }, do: { auto_answer_review: true } });
  });

  it('Save before the reload reaches the form still keeps the table toggle (merge on Save)', async () => {
    const c = await card('sdlc-auto-form-sync-norebase-', RULE);
    const form = new Form(strip((await c.load())!));
    form.edit((d) => ({ ...d, do: { ...d.do, auto_answer_review: true } }));
    await c.toggle();   // no rebase: the form still holds enabled:false
    await c.save(form);
    expect(c.onDisk('team')).toMatchObject({ enabled: true, do: { auto_answer_review: true } });
  });

  it('the merged Save body passes the strict PUT schema (no name, no ledgerCount, no extra keys)', async () => {
    const c = await card('sdlc-auto-form-sync-strict-', RULE);
    const form = new Form(strip((await c.load())!));
    const body = fields(form.submit(strip((await c.load())!)));
    expect(Object.keys(body).sort()).toEqual(['do', 'enabled', 'limit', 'on', 'repos', 'where']);
    await c.save(form);
    expect(c.onDisk('team')).toEqual(RULE);
  });
});
