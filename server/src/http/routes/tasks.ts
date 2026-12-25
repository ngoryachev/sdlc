import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import type { App } from '../../app.js';
import { HttpError } from '../../engine/engine.js';
import { readTranscript } from '../../claude/transcript.js';
import { diffAgainst } from '../../git/git.js';
import { loadPipeline, roleOf } from '../../pipeline/loader.js';
import { snapshot } from '../../engine/engine.js';
import { taskLinks } from '../../engine/links.js';
import { nowIso } from '../../store/ids.js';
import { TASK_STATUSES, type ArchivedTaskListResponse, type TaskListResponse } from '@sdlc/shared';

const Effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
const ModelOverrides = z.record(z.string(), z.object({ model: z.string().optional(), effort: Effort.optional() }).strict()).nullable().optional();
const CreateTask = z.object({
  prompt: z.string().optional(), repoPath: z.string().min(1), pipeline: z.string().optional(), title: z.string().optional(),
  baseRemote: z.string().nullable().optional(), baseBranch: z.string().optional(),
  reviewMode: z.enum(['conceptual', 'line']).optional(), postReview: z.boolean().optional(), approveOnClean: z.boolean().optional(),
  branch: z.string().optional(), prNumber: z.number().int().positive().optional(), startAt: z.string().optional(), stopAfter: z.string().optional(), modelOverrides: ModelOverrides,
});
/**
 * Query of `GET /tasks`. `archived=1` selects the archive (paged by `limit`/`before`); without it (or with
 * `archived=0`) the list is every task but the archived ones, or, with `status`, exactly those statuses over all tasks.
 */
const ListQuery = z.object({
  status: z.string().optional().transform((v, ctx) => {
    const parts = (v ?? '').split(',').filter(Boolean);
    const bad = parts.filter((p) => !(TASK_STATUSES as readonly string[]).includes(p));
    if (bad.length) { ctx.addIssue({ code: 'custom', message: `unknown status: ${bad.join(', ')}` }); return z.NEVER; }
    return parts.length ? parts : undefined;
  }),
  archived: z.enum(['1', 'true', '0', 'false']).optional().transform((v) => v === '1' || v === 'true'),
  limit: z.string().regex(/^\d+$/, 'limit must be an integer').transform(Number).pipe(z.number().int().min(1).max(200)).optional(),
  before: z.string().optional().transform((v, ctx) => {
    if (v === undefined) return undefined;
    const c = decodeCursor(v);
    if (!c) { ctx.addIssue({ code: 'custom', message: 'malformed cursor' }); return z.NEVER; }
    return c;
  }),
}).refine((q) => q.archived || (q.limit === undefined && q.before === undefined), { message: 'limit and before need archived=1' });

/** Keyset cursor of the archive pages: the last row's `(createdAt, id)`, opaque to the client. */
export function encodeCursor(c: { createdAt: string; id: string }): string { return Buffer.from(`${c.createdAt}\n${c.id}`, 'utf8').toString('base64url'); }
export function decodeCursor(s: string): { createdAt: string; id: string } | null {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return null;
  const parts = Buffer.from(s, 'base64url').toString('utf8').split('\n');
  if (parts.length !== 2) return null;
  const [createdAt, id] = parts as [string, string];
  if (!createdAt || !id || Number.isNaN(Date.parse(createdAt))) return null;
  return { createdAt, id };
}
const DAY_MS = 86_400_000;

export function tasksRoutes(app: App) {
  const r = new Hono();
  const { store, engine } = app;
  const mustTask = (id: string) => { const t = store.getTask(id); if (!t) throw new HttpError(404, 'task not found'); return t; };

  // `eventId`: the snapshot cut (see EventBus.withEventCut); the handler stays synchronous, every read happens inside
  // the cut, so the rows, the counts and the cut describe one moment
  r.get('/tasks', (c) => {
    const parsed = ListQuery.safeParse(c.req.query());
    if (!parsed.success) throw new HttpError(400, parsed.error.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; '));
    const q = parsed.data;
    const cutoff = new Date(Date.parse(nowIso()) - app.config.archive_after_days * DAY_MS).toISOString();
    if (q.archived) {
      return c.json(app.events.withEventCut((): Omit<ArchivedTaskListResponse, 'eventId'> => {
        const page = store.listTaskSummaries({ scope: 'archive', cutoff, status: q.status, before: q.before, limit: q.limit ?? 50 });
        const last = page.tasks[page.tasks.length - 1];
        return { tasks: page.tasks, nextCursor: page.more && last ? encodeCursor(last) : null, archivedCount: store.countArchivedTasks(cutoff, q.status) };
      }));
    }
    return c.json(app.events.withEventCut((): Omit<TaskListResponse, 'eventId'> => ({
      // an explicit status list keeps its meaning over every task, archive included; only the default list leaves the archive out
      tasks: store.listTaskSummaries({ scope: q.status ? 'all' : 'live', cutoff, status: q.status }).tasks,
      archivedCount: store.countArchivedTasks(cutoff),
    })));
  });
  r.post('/tasks', async (c) => {
    const body = CreateTask.parse(await c.req.json());
    const task = await engine.createTask(body);
    return c.json(task, 201);
  });
  r.get('/models', async (c) => {
    try { return c.json({ models: app.runner.models ? await app.runner.models() : [] }); }
    catch (e) { return c.json({ models: [], error: e instanceof Error ? e.message : String(e) }); }
  });
  r.post('/tasks/sync', async (c) => c.json(await engine.syncTasks()));
  r.get('/tasks/:id', (c) => {
    const t = mustTask(c.req.param('id'));
    const children = engine.childTasks(t, true).map((x) => ({ id: x.id, title: x.title, status: x.status, branch: x.branch, prUrl: x.prUrl, prNumber: x.prNumber, prAuthor: x.prAuthor ?? null }));
    const run = store.latestRunForTask(t.id);
    // the slice of the pipeline this task runs, and what that makes it on its pull request
    let segment: { from: string; to: string } | null = null; let role: string | null = null;
    if (run) { try { const { spec, seg } = snapshot(run); segment = { from: spec.phases[seg.fromIdx]!.name, to: spec.phases[seg.toIdx]!.name }; role = roleOf(spec, seg); } catch { /* snapshot of an older schema */ } }
    // ready URLs, not the pieces: the Jira base lives in the config and "is the branch pushed" in the event history
    const { jiraUrl, branchUrl } = taskLinks(app, t);
    return c.json({ task: t, run, segment, role, phaseRuns: store.phaseRunsForTask(t.id), openHil: store.openHilForTask(t.id), worktreeExists: fs.existsSync(path.join(t.worktreePath, '.git')), baseChain: baseChain(app, t), children, jiraUrl, branchUrl,
      // the rule that started this task, when one did
      automation: store.ledgerByTask(t.id)?.automation ?? null });
  });
  r.post('/tasks/:id/pr', async (c) => {
    const b = z.object({ title: z.string().optional(), draft: z.boolean().optional() }).parse(await c.req.json().catch(() => ({})));
    mustTask(c.req.param('id'));
    return c.json(await engine.createPrForTask(c.req.param('id'), b));
  });
  r.post('/tasks/:id/close', async (c) => {
    const b = z.object({ deleteBranch: z.boolean().optional(), closePr: z.boolean().optional() }).parse(await c.req.json().catch(() => ({})));
    mustTask(c.req.param('id'));
    return c.json(await engine.closeTask(c.req.param('id'), b));
  });
  r.post('/tasks/:id/land', async (c) => {
    const b = z.object({ method: z.enum(['merge', 'squash', 'rebase']).optional() }).parse(await c.req.json().catch(() => ({})));
    mustTask(c.req.param('id'));
    return c.json(await engine.landTask(c.req.param('id'), b.method));
  });
  r.put('/tasks/:id/models', async (c) => {
    const b = z.object({ modelOverrides: ModelOverrides }).parse(await c.req.json());
    return c.json(engine.setModelOverrides(c.req.param('id'), b.modelOverrides ?? null));
  });
  r.post('/tasks/:id/pause', async (c) => { await engine.pause(c.req.param('id')); return c.json(mustTask(c.req.param('id'))); });
  r.post('/tasks/:id/resume', async (c) => { const b = await c.req.json().catch(() => ({})) as { guidance?: string }; await engine.resume(c.req.param('id'), b.guidance); return c.json(mustTask(c.req.param('id'))); });
  r.post('/tasks/:id/retry', async (c) => {
    const b = z.object({ resume: z.boolean().optional(), guidance: z.string().optional() }).parse(await c.req.json().catch(() => ({})));
    mustTask(c.req.param('id')); await engine.retry(c.req.param('id'), b); return c.json(mustTask(c.req.param('id')));
  });
  r.post('/tasks/:id/abort', async (c) => { await engine.abort(c.req.param('id')); return c.json(mustTask(c.req.param('id'))); });
  r.post('/tasks/:id/inject', async (c) => { const b = z.object({ text: z.string().min(1) }).parse(await c.req.json()); mustTask(c.req.param('id')); return c.json({ accepted: true, ...engine.inject(c.req.param('id'), b.text) }); });
  r.post('/tasks/:id/worktree/remove', async (c) => { mustTask(c.req.param('id')); return c.json(await engine.removeTaskWorktree(c.req.param('id'))); });
  r.post('/tasks/:id/pr/poll', async (c) => { mustTask(c.req.param('id')); return c.json(await engine.pollPrFeedback(c.req.param('id'))); });
  // a finished task sent back to its implementer with a text, without a pull request comment
  r.post('/tasks/:id/request-changes', async (c) => {
    const b = z.object({ text: z.string().trim().min(1) }).safeParse(await c.req.json().catch(() => ({})));
    if (!b.success) throw new HttpError(400, 'request-changes needs a non-empty text');
    mustTask(c.req.param('id'));
    return c.json(await engine.requestChanges(c.req.param('id'), b.data.text));
  });

  r.get('/tasks/:id/diff', async (c) => {
    const t = mustTask(c.req.param('id'));
    if (!fs.existsSync(t.worktreePath)) return c.json({ stat: '', patch: '', commits: [], truncated: false, missing: true });
    const baseRef = t.baseRemote ? `${t.baseRemote}/${t.baseBranch}` : t.baseBranch;
    return c.json(await diffAgainst(t.worktreePath, baseRef));
  });
  r.get('/tasks/:id/artifacts', (c) => {
    const t = mustTask(c.req.param('id'));
    const dir = path.join(t.worktreePath, '.sdlc');
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => fs.statSync(path.join(dir, f)).isFile()).map((f) => ({ name: f, size: fs.statSync(path.join(dir, f)).size })) : [];
    return c.json({ artifacts: files });
  });
  r.get('/tasks/:id/artifacts/:name', (c) => {
    const t = mustTask(c.req.param('id'));
    const name = path.basename(c.req.param('name'));
    const p = path.join(t.worktreePath, '.sdlc', name);
    if (!fs.existsSync(p)) throw new HttpError(404, 'artifact not found');
    return c.text(fs.readFileSync(p, 'utf8'));
  });
  r.get('/phase-runs/:id/transcript', async (c) => {
    const pr = store.getPhaseRun(c.req.param('id'));
    if (!pr) throw new HttpError(404, 'phase run not found');
    if (!pr.transcriptPath) return c.json({ lines: [], next: 0, eof: true });
    const from = Number(c.req.query('from') ?? 0); const limit = Number(c.req.query('limit') ?? 500);
    return c.json(await readTranscript(pr.transcriptPath, from, limit));
  });
  r.get('/pipelines', (c) => {
    const out: { name: string; description?: string; segment?: { from?: string; to?: string }; needsPr?: boolean; phases: { name: string; type: string; hil?: string }[] }[] = [];
    for (const d of app.config.pipelines_dirs) {
      if (!fs.existsSync(d)) continue;
      for (const f of fs.readdirSync(d).filter((x) => /\.ya?ml$/.test(x))) {
        try {
          const lp = loadPipeline(path.join(d, f));
          out.push({ name: lp.spec.name, description: lp.spec.description, segment: lp.spec.segment, needsPr: lp.spec.wait_for_feedback, phases: lp.spec.phases.map((p) => ({ name: p.name, type: p.type, hil: p.type === 'hil' ? p.hil : undefined })) });
        } catch (e) { out.push({ name: f, description: `invalid: ${e instanceof Error ? e.message : String(e)}`, phases: [] }); }
      }
    }
    return c.json({ pipelines: out });
  });
  r.get('/stats', (c) => {
    const rows = store.db.prepare(`SELECT substr(created_at,1,10) day, COUNT(*) tasks, SUM(total_cost_usd) cost FROM tasks GROUP BY day ORDER BY day DESC LIMIT 30`).all();
    return c.json({ days: rows });
  });
  return r;
}

/** The base branch and, when that branch belongs to another sdlc task, that task, recursively (newest task per branch wins). */
function baseChain(app: App, t: { baseBranch: string; baseRemote: string | null; repoPath: string }): { branch: string; taskId?: string; title?: string; status?: string }[] {
  const out: { branch: string; taskId?: string; title?: string; status?: string }[] = [];
  const all = app.store.listTasks().filter((x) => x.repoPath === t.repoPath);
  let cur = t.baseBranch;
  for (let i = 0; i < 10; i++) {
    const owner = all.find((x) => x.branch === cur);
    out.push(owner ? { branch: cur, taskId: owner.id, title: owner.title, status: owner.status } : { branch: cur });
    if (!owner) break;
    cur = owner.baseBranch;
  }
  return out;
}
