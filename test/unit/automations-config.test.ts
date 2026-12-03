import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { AutomationSchema, ConfigSchema, loadConfig, saveConfig, sdlcRoot } from '../../server/src/config/config.js';
import { automationRefErrors, automationRefMessage } from '../../server/src/engine/automations.js';
import { tmpDir } from '../helpers.js';

const minimal = { name: 'team', on: 'pr_open', repos: ['acme/a'], where: { authors: ['alice'] }, do: { pipeline: 'review-pr' } };
const withRule = (patch: Record<string, unknown>) => ConfigSchema.safeParse({ automations: [{ ...minimal, ...patch }] });

describe('automations in the config schema', () => {
  it('defaults to no rules', () => {
    expect(ConfigSchema.parse({}).automations).toEqual([]);
  });

  it('fills in the defaults of a rule', () => {
    const rule = AutomationSchema.parse(minimal);
    expect(rule).toEqual({
      name: 'team', enabled: true, on: 'pr_open', repos: ['acme/a'],
      where: { authors: ['alice'], draft: false, base: [] },
      do: { pipeline: 'review-pr', review_mode: 'line', auto_answer_review: false },
      limit: { per_tick: 2 },
    });
    // the task a rule starts is an ordinary one: a rule has no say in approve-on-clean, and a key written by hand is not kept
    expect(rule.do).not.toHaveProperty('approve_on_clean');
    expect(AutomationSchema.parse({ ...minimal, do: { pipeline: 'review-pr', approve_on_clean: false } }).do).not.toHaveProperty('approve_on_clean');
  });

  it('keeps the review auto-answer toggle off unless the rule turns it on', () => {
    expect(AutomationSchema.parse(minimal).do.auto_answer_review).toBe(false);
    expect(AutomationSchema.parse({ ...minimal, do: { pipeline: 'review-pr', auto_answer_review: true } }).do.auto_answer_review).toBe(true);
    expect(AutomationSchema.parse({ ...minimal, do: { pipeline: 'review-pr', auto_answer_review: false } }).do.auto_answer_review).toBe(false);
    expect(withRule({ do: { pipeline: 'review-pr', auto_answer_review: 'yes' } }).success).toBe(false);
  });

  it('trims the name', () => {
    expect(AutomationSchema.parse({ ...minimal, name: '  team ' }).name).toBe('team');
  });

  it.each([
    ['an empty name', { name: '  ' }],
    ['no authors', { where: { authors: [] } }],
    ['no where at all', { where: undefined }],
    ['no repos', { repos: [] }],
    ['an unknown event', { on: 'review_requested' }],
    ['a bad review mode', { do: { pipeline: 'review-pr', review_mode: 'thorough' } }],
    ['no pipeline', { do: {} }],
    ['per_tick of zero', { limit: { per_tick: 0 } }],
    ['a fractional per_tick', { limit: { per_tick: 1.5 } }],
    ['a per_tick that is not a number', { limit: { per_tick: 'many' } }],
  ])('rejects %s', (_what, patch) => {
    expect(withRule(patch).success).toBe(false);
  });

  it('rejects two rules with one name', () => {
    const r = ConfigSchema.safeParse({ automations: [minimal, { ...minimal, repos: ['acme/b'] }] });
    expect(r.success).toBe(false);
    expect(r.error!.issues.map((i) => i.message)).toEqual(['automation "team" is defined twice']);
    expect(ConfigSchema.safeParse({ automations: [minimal, { ...minimal, name: 'other' }] }).success).toBe(true);
  });
});

describe('automationRefErrors', () => {
  const config = ConfigSchema.parse({ repos: [{ name: 'acme/a', path: '/a' }], pipelines_dirs: [path.join(sdlcRoot(), 'pipelines')] });
  const rule = (patch: Record<string, unknown> = {}) => AutomationSchema.parse({ ...minimal, ...patch });

  it('finds nothing wrong with a rule whose repositories and pipeline exist', () => {
    const refs = automationRefErrors(rule(), config);
    expect(refs).toEqual({ unknownRepos: [], pipeline: null });
    expect(automationRefMessage(refs)).toBeNull();
  });

  it('names the repositories that are not configured', () => {
    const refs = automationRefErrors(rule({ repos: ['acme/a', 'acme/ghost', 'other/x'] }), config);
    expect(refs.unknownRepos).toEqual(['acme/ghost', 'other/x']);
    expect(automationRefMessage(refs)).toBe('unknown repositories "acme/ghost", "other/x" (not in the configured repos)');
  });

  it('names a pipeline that does not resolve', () => {
    const refs = automationRefErrors(rule({ do: { pipeline: 'no-such-pipeline' } }), config);
    expect(refs).toEqual({ unknownRepos: [], pipeline: 'unknown pipeline "no-such-pipeline"' });
    expect(automationRefMessage(automationRefErrors(rule({ repos: ['nope'], do: { pipeline: 'no-such-pipeline' } }), config)))
      .toBe('unknown repository "nope" (not in the configured repos); unknown pipeline "no-such-pipeline"');
  });
});

describe('automations in config.yaml', () => {
  afterEach(() => vi.unstubAllEnvs());
  const file = (content: Record<string, unknown>) => {
    const dir = tmpDir('sdlc-automations-config-');
    const p = path.join(dir, 'config.yaml');
    fs.writeFileSync(p, YAML.stringify({ data_dir: path.join(dir, 'data'), ...content }));
    return p;
  };
  const read = (p: string) => YAML.parse(fs.readFileSync(p, 'utf8'));

  it('loads a hand-edited rule with dangling references; they are a tick-time error, not a load error', () => {
    const p = file({ automations: [{ ...minimal, repos: ['not/configured'], do: { pipeline: 'no-such-pipeline' } }] });
    const cfg = loadConfig(p);
    expect(cfg.automations).toHaveLength(1);
    expect(automationRefErrors(cfg.automations[0]!, cfg)).toEqual({ unknownRepos: ['not/configured'], pipeline: 'unknown pipeline "no-such-pipeline"' });
  });

  it('refuses a file with a broken rule', () => {
    expect(() => loadConfig(file({ automations: [{ ...minimal, where: { authors: [] } }] }))).toThrow();
  });

  it('does not write an empty list, and brings a rule back unchanged', () => {
    vi.stubEnv('SDLC_TELEGRAM_TOKEN', ''); vi.stubEnv('SDLC_TOKEN', '');
    const p = file({});
    const cfg = loadConfig(p);
    cfg.max_loops = 3;
    saveConfig(cfg, p);
    expect(read(p)).not.toHaveProperty('automations');

    cfg.automations.push(AutomationSchema.parse({ ...minimal, where: { authors: ['alice', 'bob'], base: ['main'] }, limit: { per_tick: 5 } }));
    saveConfig(cfg, p);
    expect(read(p).automations).toHaveLength(1);
    expect(loadConfig(p).automations).toEqual(cfg.automations);

    cfg.automations.push(AutomationSchema.parse({ ...minimal, name: 'auto', do: { pipeline: 'review-pr', auto_answer_review: true } }));
    saveConfig(cfg, p);
    expect((read(p).automations as { do: { auto_answer_review: boolean } }[]).map((a) => a.do.auto_answer_review)).toEqual([false, true]);
    expect(loadConfig(p).automations).toEqual(cfg.automations);
  });
});
