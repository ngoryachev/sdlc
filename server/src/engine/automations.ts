import fs from 'node:fs';
import type { App } from '../app.js';
import type { Automation, SdlcConfig } from '../config/config.js';
import { findPipelineFile } from '../pipeline/loader.js';
import { nowIso } from '../store/ids.js';
import { PrAttachedError } from './engine.js';

/**
 * Automations: rules "event → condition → action" from `automations:` in the config, evaluated on every background
 * tick before the tasks are reconciled. A source turns a rule and one of its repositories into events (it owns the
 * rule's `where`), the action turns an event into a task, and the ledger remembers every (rule, event key) that
 * produced a task, so a rule fires once per event, forever. A second source or action plugs in below without
 * touching the rule format, the ledger or the tick.
 */

type Repo = SdlcConfig['repos'][number];

/** Something a rule may react to. `key` identifies it in the ledger and is unique within the rule. */
export interface AutomationEvent { key: string; repoPath: string; prNumber: number; title: string }

/** Lists what currently matches the rule in one repository, already filtered by `where`, in the order to act on. */
export interface EventSource { events(rule: Automation, repo: Repo, app: App): Promise<AutomationEvent[]> }

/**
 * Acts on one event. Returns the id of the task it started, or null when there is nothing to do for this event right
 * now: no ledger row is written, it does not count towards `per_tick`, and the event is offered again on a later tick.
 * A throw is a failure: nothing is written either, and the next tick tries again.
 */
export interface Action { run(rule: Automation, event: AutomationEvent, app: App): Promise<string | null> }

/** Open pull requests of the repository by the listed authors that the account sdlc uses there has not reviewed yet. */
const prOpen: EventSource = {
  async events(rule, repo, app) {
    const auth = await app.accounts.forRepo(repo.path);
    const prs = await app.github.prList(repo.path, auth);
    // GitHub logins are case-insensitive
    const authors = new Set(rule.where.authors.map((a) => a.toLowerCase()));
    const me = auth.user?.toLowerCase() ?? null;   // unknown account: the "already reviewed" check cannot be made
    return prs
      .filter((pr) => !!pr.author && authors.has(pr.author.login.toLowerCase()))
      .filter((pr) => rule.where.draft || !pr.isDraft)
      .filter((pr) => !rule.where.base.length || rule.where.base.includes(pr.baseRefName))
      // a review that was started but not submitted (PENDING) is not a review yet
      .filter((pr) => !me || !(pr.reviews ?? []).some((r) => r.state !== 'PENDING' && r.author?.login.toLowerCase() === me))
      .sort((a, b) => a.number - b.number)
      .map((pr) => ({ key: `${repo.name}#${pr.number}`, repoPath: repo.path, prNumber: pr.number, title: pr.title }));
  },
};

/**
 * Starts an ordinary task on the pull request with the rule's pipeline. Automation-created tasks follow the ordinary
 * reviewer behaviour, including approve-on-clean; findings are posted only through the human checkpoint unless the
 * rule's `do.auto_answer_review` is on, in which case the checkpoint is answered with its defaults (see phases/hil.ts).
 * `approveOnClean` is not passed, so `createTask`'s default (true) applies, as for a `review-pr` task created by hand.
 */
const startTask: Action = {
  async run(rule, event, app) {
    try {
      return (await app.engine.createTask({ repoPath: event.repoPath, prNumber: event.prNumber, pipeline: rule.do.pipeline, reviewMode: rule.do.review_mode, autoAnswerReview: rule.do.auto_answer_review })).id;
    } catch (e) {
      // somebody (or another rule) already works on this pull request; when that task is over, the rule gets its turn
      if (e instanceof PrAttachedError) return null;
      throw e;
    }
  },
};

const SOURCES: Record<Automation['on'], EventSource> = { pr_open: prOpen };
const ACTION: Action = startTask;

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** What a rule points at that does not exist: repository names missing from `repos:`, and its pipeline (null = found). */
export function automationRefErrors(rule: Automation, config: SdlcConfig): { unknownRepos: string[]; pipeline: string | null } {
  const known = new Set(config.repos.map((r) => r.name));
  let pipeline: string | null = null;
  try { findPipelineFile(rule.do.pipeline, config.pipelines_dirs); } catch { pipeline = `unknown pipeline "${rule.do.pipeline}"`; }
  return { unknownRepos: rule.repos.filter((r) => !known.has(r)), pipeline };
}

/** One readable sentence for the HTTP 400, or null when every reference resolves. */
export function automationRefMessage(refs: { unknownRepos: string[]; pipeline: string | null }): string | null {
  const parts: string[] = [];
  if (refs.unknownRepos.length) parts.push(`unknown ${refs.unknownRepos.length > 1 ? 'repositories' : 'repository'} ${refs.unknownRepos.map((r) => `"${r}"`).join(', ')} (not in the configured repos)`);
  if (refs.pipeline) parts.push(refs.pipeline);
  return parts.length ? parts.join('; ') : null;
}

export interface AutomationsResult { created: { automation: string; eventKey: string; taskId: string }[]; errors: string[] }

/**
 * One pass over the enabled rules. Nothing here throws for a single bad rule, repository or pull request: each
 * failure becomes a line in `errors` (prefixed with the rule name) and the pass goes on.
 */
export async function runAutomations(app: App): Promise<AutomationsResult> {
  const created: AutomationsResult['created'] = [];
  const errors: string[] = [];
  for (const rule of [...app.config.automations]) {
    if (!rule.enabled) continue;
    const fail = (where: string | null, e: unknown) => { errors.push(`[automation ${rule.name}] ${where ? `${where}: ` : ''}${msg(e)}`); };
    try {
      // a file edited by hand may name a pipeline that is not there: the rule cannot act at all
      const refs = automationRefErrors(rule, app.config);
      if (refs.pipeline) { fail(null, refs.pipeline); continue; }
      const source = SOURCES[rule.on];
      const limit = rule.limit.per_tick;
      let started = 0;
      for (const name of rule.repos) {
        if (started >= limit) break;   // the rest of the backlog waits for the next tick; its repositories are not even asked
        try {
          const repo = app.config.repos.find((r) => r.name === name);
          if (!repo) throw new Error('repository is not in the config');
          if (!fs.existsSync(repo.path)) throw new Error(`repository path ${repo.path} does not exist`);
          const events = (await source.events(rule, repo, app)).filter((ev) => !app.store.hasLedger(rule.name, ev.key));
          for (const ev of events) {
            if (started >= limit) break;
            try {
              const taskId = await ACTION.run(rule, ev, app);
              if (!taskId) continue;
              app.store.insertLedger({ automation: rule.name, eventKey: ev.key, taskId, createdAt: nowIso() });
              started++;
              created.push({ automation: rule.name, eventKey: ev.key, taskId });
            } catch (e) {
              // reported and offered again on the next tick. Failures are not counted and do not end the loop: the
              // oldest pull requests come first on every tick, so one that can never be turned into a task (its head
              // branch is in a fork) would otherwise keep every pull request behind it from ever getting its task
              fail(ev.key, e);
            }
          }
        } catch (e) { fail(name, e); }
      }
    } catch (e) { fail(null, e); }
  }
  return { created, errors };
}

type SyncResult = Awaited<ReturnType<App['engine']['syncTasks']>>;

/**
 * What the server does every `pr_sync_interval`: evaluate the automation rules, then reconcile the tasks with GitHub.
 * The two halves fail independently. The manual sync (`POST /tasks/sync`, `sdlc sync`) runs only the second half,
 * and with `pr_sync_interval: off` nothing runs at all.
 */
export async function backgroundTick(app: App, log: Pick<Console, 'log' | 'error'> = console): Promise<{ automations: AutomationsResult | null; sync: SyncResult | null }> {
  if (app.config.pr_sync_interval === 'off') return { automations: null, sync: null };
  let automations: AutomationsResult | null = null;
  let sync: SyncResult | null = null;
  try {
    automations = await runAutomations(app);
    for (const c of automations.created) log.log(`[automation ${c.automation}] created task ${c.taskId} for ${c.eventKey}`);
    for (const e of automations.errors) log.error(e);
  } catch (e) { log.error('[automation] failed:', msg(e)); }
  try {
    sync = await app.engine.syncTasks();
    for (const ch of sync.changes) log.log(`[sync] ${ch.title} (${ch.taskId}): ${ch.change}`);
    for (const e of sync.errors) log.error(`[sync] ${e}`);
  } catch (e) { log.error('[sync] failed:', msg(e)); }
  return { automations, sync };
}
