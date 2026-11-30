import { Hono } from 'hono';
import type { z } from 'zod';
import type { App } from '../../app.js';
import { AutomationSchema, ConfigSchema, type Automation } from '../../config/config.js';
import { automationRefErrors, automationRefMessage } from '../../engine/automations.js';
import { HttpError } from '../../engine/engine.js';

/** Everything of a rule but its name: the ledger is keyed by the name, so a `name` in the body is refused, not dropped. */
const AutomationUpdate = AutomationSchema.omit({ name: true }).strict();

const issues = (e: z.ZodError) => e.issues.map((i) => `${i.path.length ? `${i.path.join('.')}: ` : ''}${i.message}`).join('; ');

/** Automation rules. They travel in the config format (snake_case) in both directions. */
export function automationsRoutes(app: App) {
  const r = new Hono();
  const row = (rule: Automation) => ({ ...rule, ledgerCount: app.store.countLedger(rule.name) });
  const mustRule = (name: string) => { const rule = app.config.automations.find((a) => a.name === name); if (!rule) throw new HttpError(404, 'automation not found'); return rule; };
  const body = async (c: { req: { json(): Promise<unknown> } }) => c.req.json().catch(() => null);

  /**
   * The only way a rule reaches the config: the whole new config is validated, and the written rule's references are
   * checked, before the running config is touched. A refused write changes neither the memory nor the file.
   */
  const write = (automations: Automation[], written?: Automation) => {
    const merged = ConfigSchema.safeParse({ ...app.config, automations });
    if (!merged.success) throw new HttpError(400, issues(merged.error));
    if (written) { const m = automationRefMessage(automationRefErrors(written, app.config)); if (m) throw new HttpError(400, m); }
    const before = app.config.automations;
    Object.assign(app.config, merged.data);
    try { app.persistConfig(); }
    catch (e) { app.config.automations = before; throw e; }   // not on disk: do not pretend it is saved
  };

  r.get('/automations', (c) => c.json({ automations: app.config.automations.map(row) }));

  r.post('/automations', async (c) => {
    const parsed = AutomationSchema.safeParse(await body(c));
    if (!parsed.success) throw new HttpError(400, issues(parsed.error));
    const rule = parsed.data;
    if (app.config.automations.some((a) => a.name === rule.name)) throw new HttpError(409, `automation "${rule.name}" already exists`);
    write([...app.config.automations, rule], rule);
    return c.json(row(mustRule(rule.name)), 201);
  });

  /** Replaces every field but the name; the on/off toggle sends the whole rule with `enabled` flipped. */
  r.put('/automations/:name', async (c) => {
    const stored = mustRule(c.req.param('name'));
    const parsed = AutomationUpdate.safeParse(await body(c));
    if (!parsed.success) throw new HttpError(400, issues(parsed.error));
    const rule: Automation = { ...parsed.data, name: stored.name };
    // a rule that is being switched off is not checked for dangling references: one whose repository or pipeline is gone
    // (a hand-edited file) must be stoppable from the UI; switching it back on goes through the check again
    write(app.config.automations.map((a) => (a.name === stored.name ? rule : a)), rule.enabled ? rule : undefined);
    return c.json(row(mustRule(stored.name)));
  });

  /** The ledger rows stay: a rule created again under the same name does not fire a second time for the same pull requests. */
  r.delete('/automations/:name', (c) => {
    const stored = mustRule(c.req.param('name'));
    write(app.config.automations.filter((a) => a.name !== stored.name));
    return c.json({ ok: true });
  });

  /** What the rule has fired for, newest first. Also answers for the name of a deleted rule: its rows outlive it. */
  r.get('/automations/:name/ledger', (c) => {
    const entries = app.store.listLedger(c.req.param('name')).map((e) => {
      const t = app.store.getTask(e.taskId);
      return { eventKey: e.eventKey, taskId: e.taskId, createdAt: e.createdAt, task: t ? { title: t.title, status: t.status } : null };
    });
    return c.json({ entries });
  });

  return r;
}
