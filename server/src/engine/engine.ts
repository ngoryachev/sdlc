import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileP = promisify(execFile);
import path from 'node:path';
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk';
import type { AskUserQuestionItem, ClarifyQuestion, HilRequest, HilResponse, ModelOverrides, PhaseRun, PipelineRun, Task, TaskRole, TaskStatus, WithUnfinishedSubagents } from '@sdlc/shared';
import { ACTIVE_STATUSES, FINISHED_STATUSES, HUMAN_ADDITIONS_HEADING, commentDelivery } from '@sdlc/shared';
import type { SdlcConfig } from '../config/config.js';
import { loadRepoConfig, parseDuration } from '../config/config.js';
import { missingFileWarning, repoFileEnv } from '../config/repo-files.js';
import { filteredEnv, type ClaudeRunner } from '../claude/runner.js';
import { findPipelineFile, loadPipeline, phaseIndex, resolvePipelineFile, roleOf, segmentOf, type LoadedPipeline } from '../pipeline/loader.js';
import type { PhaseSpec, PipelineSpec, RepoConfig } from '../pipeline/schema.js';
import { PipelineSchema } from '../pipeline/schema.js';
import { evalExpr } from '../pipeline/expr.js';
import { renderBody, renderTemplate } from '../pipeline/template.js';
import { jiraKeyFrom, withJiraKey } from './jira.js';
import { adoptWorktree, branchNameFor, createWorktree, defaultBase, deleteLocalBranch, deleteRemoteBranch, diffAgainst, fetchBranch, git, isAncestor, isSdlcBranch, mergeLocally, push, pushBranch, recreateWorktree, refExists, remoteHasBranch, remotes, removeWorktree, renameBranch, repoToplevel, slugFromRemote, syncBranchWithRemote, syncLocalBase, taskCommitCount } from '../git/git.js';
import { TRUSTED_ASSOCIATIONS, ownReviewOf, type GitHub, type MergeMethod, type PrComment, type PrInfo, type RepoAuth } from '../git/gh.js';
import type { RepoAccounts } from '../git/accounts.js';
import type { Store } from '../store/repo.js';
import type { EventBus } from '../store/events.js';
import { newId, nowIso } from '../store/ids.js';
import type { LiveHandle, PhaseContext, PhaseExecutor, PhaseOutcome } from '../phases/executor.js';
import { ClaudePhaseExecutor } from '../phases/claude.js';
import { ShellPhaseExecutor } from '../phases/shell.js';
import { GitPhaseExecutor } from '../phases/git.js';
import { HilPhaseExecutor, newHilRequest } from '../phases/hil.js';
import { buildTemplateContext } from './context.js';
import { LINK_VARS, taskLinks } from './links.js';
import { HilBroker } from './hil-broker.js';
import { DOCKER_STOP_STATUSES, listComposeContainers, normWorktree, ownerOf, stopContainers, stopWorktreeStacks, type ComposeContainer, type DockerClient } from './docker.js';

/** Stands in for a clarifying answer the developer deliberately did not give. Defers to the prompt body: clarify writes `suggestedPrompt` so a question can be answered inline there instead. */
export const NO_ANSWER = '(no separate answer — if the task text above does not settle it, decide it yourself and say what you chose)';

export interface CreateTaskInput {
  /** May be omitted for a pull request (its title and body are used) or when starting after `implement` on an existing branch (a short summary of the branch is generated). */
  prompt?: string; repoPath: string; pipeline?: string; baseRemote?: string | null; baseBranch?: string;
  reviewMode?: 'conceptual' | 'line'; postReview?: boolean; title?: string;
  /** Reviewer tasks: approve the pull request without asking when the review came out clean. Default: true. */
  approveOnClean?: boolean;
  /** Reviewer tasks: answer the review checkpoint with its defaults, with no human involved (automation rules). Default: false. */
  autoAnswerReview?: boolean;
  /** Work on an existing branch instead of creating one ("start from this branch"). */
  branch?: string;
  /** An open pull request as the source: its head branch becomes the task branch, its base the task base. */
  prNumber?: number;
  /** First phase to run; earlier phases are recorded as skipped. 'end' = run nothing (the task idles). Default: the pipeline's `segment.from`, else the first phase. */
  startAt?: string;
  /** Last phase to run (inclusive). Default: the pipeline's `segment.to`, else the last phase. */
  stopAfter?: string;
  modelOverrides?: ModelOverrides | null;
}

export interface EngineDeps { config: SdlcConfig; store: Store; events: EventBus; runner: ClaudeRunner; github: GitHub; accounts: RepoAccounts; persistConfig: () => void; docker: DockerClient }

class Semaphore {
  private q: Array<() => void> = [];
  private n = 0;
  constructor(private max: number) {}
  async acquire(): Promise<() => void> {
    if (this.n < this.max) { this.n++; return () => this.release(); }
    await new Promise<void>((r) => this.q.push(r));
    this.n++;
    return () => this.release();
  }
  private release() { this.n--; const w = this.q.shift(); if (w) w(); }
  /** Applied at once: waiters are woken up to the new limit; running phases are never interrupted. */
  setMax(max: number) { this.max = max; for (let free = this.max - this.n; free > 0 && this.q.length; free--) this.q.shift()!(); }
}

export class Engine {
  private handles = new Map<string, LiveHandle>();
  private chains = new Map<string, Promise<void>>();
  private abortFlags = new Set<string>();
  private pauseFlags = new Set<string>();
  private pendingInject = new Map<string, string[]>();
  /** Tasks whose running phase is being stopped by `stopPhaseQuietly`: the reason, and no `aborted` task status. */
  private quietStops = new Map<string, string>();
  private slots: Semaphore;
  readonly broker = new HilBroker();
  private executors: Record<PhaseSpec['type'], PhaseExecutor> = {
    claude: new ClaudePhaseExecutor() as PhaseExecutor, shell: new ShellPhaseExecutor() as PhaseExecutor,
    git: new GitPhaseExecutor() as PhaseExecutor, hil: new HilPhaseExecutor() as PhaseExecutor,
  };

  constructor(private d: EngineDeps) { this.slots = new Semaphore(d.config.max_parallel_tasks); }

  /** Called after a config change: `max_parallel_tasks` takes effect without a restart. */
  applyConfig(): void { this.slots.setMax(this.d.config.max_parallel_tasks); }

  // ------------------------------------------------------------------ tasks
  async createTask(input: CreateTaskInput): Promise<Task> {
    const { config, store, events } = this.d;
    const repoPath = await repoToplevel(path.resolve(input.repoPath));
    const repoConfig = loadRepoConfig(repoPath);
    const pipelineFile = findPipelineFile(input.pipeline ?? config.default_pipeline, config.pipelines_dirs);
    const loaded = loadPipeline(pipelineFile);
    const spec = loaded.spec;
    const auth = await this.d.accounts.forRepo(repoPath);

    // a pull request as the source of the task
    let pr: PrInfo | null = null;
    if (input.prNumber) {
      pr = await this.d.github.prView(repoPath, input.prNumber, auth);
      if (pr.state !== 'OPEN') throw new HttpError(409, `PR #${input.prNumber} is ${pr.state}`);
      if (store.listTasks().some((t) => t.prNumber === pr!.number && t.repoPath === repoPath && !['failed', 'aborted', 'merged', 'closed'].includes(t.status))) throw new PrAttachedError(pr.number);
    }
    if (spec.wait_for_feedback && !pr) throw new HttpError(400, `pipeline ${spec.name} works on an existing pull request: pass its number`);

    // the slice of the pipeline this task runs
    const fromName = input.startAt && input.startAt !== 'end' ? input.startAt : spec.segment?.from;
    const toName = input.stopAfter ?? spec.segment?.to;
    const seg = segmentOf(spec, fromName, toName);
    if (seg.toIdx < seg.fromIdx) throw new HttpError(400, `the segment ends (${toName}) before it starts (${fromName})`);
    const idle = input.startAt === 'end' || spec.wait_for_feedback;
    const startIdx = idle ? spec.phases.length : seg.fromIdx;

    const def = await defaultBase(repoPath);
    let baseRemote = pr ? await defaultRemote(repoPath) : input.baseRemote === undefined ? (repoConfig.base_remote ?? def.remote) : input.baseRemote;
    let baseBranch = pr ? pr.baseRefName : input.baseBranch ?? repoConfig.base_branch ?? def.branch;
    // "sdlc/t_123" split on the first slash is not remote "sdlc": when the remote does not exist, treat the whole ref as a local branch.
    if (baseRemote && !(await remotes(repoPath)).includes(baseRemote)) { baseBranch = `${baseRemote}/${baseBranch}`; baseRemote = null; }
    if (pr && baseRemote) await fetchBranch(repoPath, baseRemote, baseBranch, auth).catch(() => false);
    const baseRef = baseRemote ? `${baseRemote}/${baseBranch}` : baseBranch;
    if (!(await refExists(repoPath, baseRef))) throw new Error(`base ref ${baseRef} does not exist in ${repoPath}`);
    const existingBranch = pr?.headRefName ?? input.branch;

    // the prompt may be omitted when the change already exists: a pull request describes itself, a finished branch is summarised
    let prompt = input.prompt?.trim() || (pr ? [pr.title, pr.body].filter(Boolean).join('\n\n') : '');
    const implIdx = spec.phases.findIndex((p) => p.name === 'implement');
    const summarise = !prompt;
    if (summarise && !(existingBranch && implIdx >= 0 && seg.fromIdx > implIdx)) throw new HttpError(400, 'prompt is required; it may be omitted only for a pull request, or when starting after implement on an existing branch');

    const id = newId('t');
    const worktreesDir = config.worktrees_dir ?? path.join(path.dirname(repoPath), '.sdlc-worktrees', path.basename(repoPath));
    const wt = existingBranch
      ? await adoptWorktree({ repo: repoPath, worktreesDir, taskId: id, branch: existingBranch, remote: baseRemote, copyUntracked: repoConfig.copy_untracked, auth })
      : await createWorktree({ repo: repoPath, worktreesDir, taskId: id, baseRemote, baseBranch, copyUntracked: repoConfig.copy_untracked, auth });
    // the repository's configured files reach setup_command too (a build that needs a keystore)
    const fileEnv = repoFileEnv(config, repoPath);
    try { await runSetup(repoConfig, wt.worktreePath, fileEnv.env, config.env_allow); }
    catch (e) { await removeWorktree(repoPath, wt.worktreePath, wt.branch, { deleteBranchIfEmpty: wt.baseRef }).catch(() => {}); throw e; }
    if (summarise) prompt = await this.describeBranch(wt.worktreePath, baseRef);
    // the key goes on the branch at once: naming runs in the background, may fail, and may produce no slug at all
    const jiraKey = jiraKeyFrom(prompt);
    if (jiraKey && !existingBranch) {
      const named = branchNameFor('', id, jiraKey);
      try { await renameBranch(wt.worktreePath, named); wt.branch = named; }
      catch { /* the branch simply stays sdlc/<id>; the key is still stored on the task */ }
    }
    const slug = await slugFromRemote(repoPath);
    const now = nowIso();
    const title = input.title ?? pr?.title ?? titleFrom(prompt);
    const task: Task = {
      id, title, initialPrompt: prompt, refinedPrompt: null, repoPath, repoSlug: slug,
      baseRemote, baseBranch, branch: wt.branch, worktreePath: wt.worktreePath, pipelineName: spec.name,
      reviewMode: input.reviewMode ?? repoConfig.review_mode ?? 'line', postReview: input.postReview ?? repoConfig.post_review ?? false,
      approveOnClean: input.approveOnClean ?? true, autoAnswerReview: input.autoAnswerReview ?? false,
      status: 'created', totalCostUsd: 0, prUrl: pr?.url ?? null, prNumber: pr?.number ?? null, prAuthor: pr?.author?.login ?? null, prFeedbackCursor: null, prFeedbackSeen: [], prHeadSha: pr?.headRefOid ?? null,
      reviewDecision: null, reviewDecisionSha: null, ownReview: null, ownReviewSha: null,
      modelOverrides: input.modelOverrides ?? null, jiraKey, createdAt: now, updatedAt: now,
    };
    const run: PipelineRun = { id: newId('r'), taskId: id, pipelineName: spec.name,
      pipelineSnapshot: { spec, baseDir: loaded.baseDir, filePath: loaded.filePath, from: spec.phases[seg.fromIdx]!.name, to: spec.phases[seg.toIdx]!.name },
      cursor: startIdx, loopCounts: {}, pendingResume: null, returnTo: null, status: idle ? 'succeeded' : 'running', createdAt: now, updatedAt: now };
    store.tx(() => {
      store.insertTask(task); store.insertRun(run);
      for (const ph of spec.phases.slice(0, seg.fromIdx)) { const p = this.newPhaseRun(run, task, ph); p.status = 'skipped'; p.resultText = `skipped: task starts at ${spec.phases[seg.fromIdx]!.name}`; p.endedAt = now; store.insertPhaseRun(p); }
    });
    events.emit('task.created', { task }, { taskId: id });
    // only now that the task exists can a warning be attached to it
    for (const f of fileEnv.missing) events.emit('engine.warning', { taskId: id, message: missingFileWarning(f) }, { taskId: id });
    this.registerRepo(repoPath, slug);
    // a readable title and branch (sdlc/<english-slug>-<id>) come from a short haiku call in the background;
    // refine may rename them again later, as long as the branch has not been pushed
    const want = { title: !input.title && !pr, branch: !existingBranch };
    if (want.title || want.branch) this.background(id, this.nameTask(id, want));
    if (idle) {
      this.setTaskStatus(task, task.prUrl ? 'pr_open' : 'succeeded');
      // a task that lives on review comments picks up the ones already there
      if (spec.wait_for_feedback) this.background(id, this.pollPrFeedback(id).then(() => {}));
      return task;
    }
    this.setTaskStatus(task, 'running');
    void this.advance(id);
    return task;
  }

  /** A task statement for a branch nobody described: one cheap model call over its commits and diffstat. */
  private async describeBranch(worktree: string, baseRef: string): Promise<string> {
    const d = await diffAgainst(worktree, baseRef, 1);
    const facts = `Commits (newest first):\n${d.commits.slice(0, 40).join('\n') || '(none)'}\n\nFiles changed:\n${d.stat.slice(0, 4000) || '(none)'}`;
    const fallback = `No task description was given. Judge the change on this branch by its diff against ${baseRef}.\n\n${facts}`;
    if (!this.d.runner.brief) return fallback;
    try {
      const text = (await this.d.runner.brief(`Describe, in 3 to 6 sentences, what the change on this git branch does, written as the task statement a developer would have been given. Answer in English, whatever language the commit messages are in: this text is published in the pull request body. Use only the facts below, do not invent details.\n\n${facts}`)).trim();
      return text ? `${text}\n\n(This description was generated from the branch itself; the diff against ${baseRef} is the source of truth.)` : fallback;
    } catch { return fallback; }
  }

  // ------------------------------------------------------------------ delivery
  /**
   * Merge the task branch into its base (through the PR when there is one), move tasks stacked on this branch onto
   * its base (PRs retargeted on GitHub first), then remove the worktree and the branch.
   */
  async landTask(taskId: string, method?: MergeMethod): Promise<{ method: MergeMethod; via: 'pr' | 'local'; restacked: string[]; notes: string[] }> {
    return this.withLock(taskId, async () => {
      const { store, events, config } = this.d;
      const task = this.mustTask(taskId);
      if (!['pr_open', 'succeeded'].includes(task.status)) throw new HttpError(409, `task is ${task.status}; only pr_open or succeeded tasks can be landed`);
      const m = method ?? config.merge_method;
      const children = this.childTasks(task);
      const busy = children.filter((c) => ACTIVE_STATUSES.includes(c.status));
      if (busy.length) throw new HttpError(409, `tasks stacked on ${task.branch} are still running: ${busy.map(taskLabel).join(', ')}. Wait for them or abort them, then land.`);
      if (children.length && m !== 'merge') throw new HttpError(409, `${children.length} task(s) are stacked on ${task.branch}: ${children.map(taskLabel).join(', ')}. "${m}" would rewrite the commits they build on; land with "merge", or land the stacked tasks first.`);
      const auth = await this.d.accounts.forRepo(task.repoPath);
      const remote = task.baseRemote ?? (await defaultRemote(task.repoPath));
      const notes: string[] = [];
      // the local branch may lag behind its remote copy (PRs merged into it on GitHub) or carry unpushed commits
      const synced = await syncBranchWithRemote({ repo: task.repoPath, remote, branch: task.branch, auth, push: !!task.prNumber }).catch((e) => { throw new HttpError(409, msg(e)); });
      if (synced === 'fast-forwarded' || synced === 'pushed' || synced === 'created') notes.push(`${task.branch}: ${synced} (${remote})`);
      const into = task.baseRemote ? `${task.baseRemote}/${task.baseBranch}` : task.baseBranch;
      let via: 'pr' | 'local';
      // a refusal (conflicts, checks or merge restrictions, a Bitbucket merge still running) is the caller's to read, not a server error
      if (task.prNumber) { await this.d.github.prMerge(task.repoPath, task.prNumber, m, auth).catch((e) => { throw new HttpError(409, msg(e)); }); via = 'pr'; }
      else { await mergeLocally({ repo: task.repoPath, base: task.baseBranch, baseRemote: task.baseRemote, head: task.branch, method: m, message: `${withJiraKey(task.title, task.jiraKey)}\n\nsdlc task ${task.id}`, author: config.git_author, auth }); via = 'local'; }
      events.emit('git.merged', { taskId: task.id, method: m, into, via }, { taskId: task.id });
      const re = await this.restack(task, children, auth);
      notes.push(...re.notes);
      // the remote branch goes only when every stacked PR was retargeted: deleting a PR's base closes the PR
      await this.cleanupDelivered(task, auth, { remote, deleteRemote: re.ok });
      const run = store.latestRunForTask(task.id);
      if (run && run.status !== 'succeeded') { run.status = 'succeeded'; this.saveRun(run); }
      this.setTaskStatus(task, 'merged');
      return { method: m, via, restacked: re.moved, notes };
    });
  }

  /** Open a pull request for a finished task that has none (auto pipeline, or PR phase skipped). */
  async createPrForTask(taskId: string, o: { title?: string; draft?: boolean } = {}): Promise<Task> {
    return this.withLock(taskId, async () => {
      const { store, events } = this.d;
      const task = this.mustTask(taskId);
      if (task.prNumber) throw new HttpError(409, `task already has PR #${task.prNumber}`);
      if (task.status !== 'succeeded') throw new HttpError(409, `task is ${task.status}; a pull request can be opened for a finished (succeeded) task`);
      const remote = task.baseRemote ?? (await defaultRemote(task.repoPath));
      if (!remote) throw new HttpError(409, 'the repository has no remote to open a pull request on');
      const auth = await this.d.accounts.forRepo(task.repoPath);
      // catch up with commits merged into the branch on GitHub (stacked PRs); refuse when it diverged
      await syncBranchWithRemote({ repo: task.repoPath, remote, branch: task.branch, auth, push: false }).catch((e) => { throw new HttpError(409, msg(e)); });
      if (!task.baseRemote && !(await remoteHasBranch(task.repoPath, remote, task.baseBranch, auth))) {
        await pushBranch(task.repoPath, remote, task.baseBranch, auth);
        events.emit('git.pushed', { taskId, branch: task.baseBranch }, { taskId });
      }
      await push(task.repoPath, remote, task.branch, auth);
      events.emit('git.pushed', { taskId, branch: task.branch }, { taskId });
      const title = o.title?.trim() || task.title;
      // the issue key is a property of the published title, not of the task's own
      const created = await this.d.github.prCreate({ cwd: task.repoPath, head: task.branch, base: task.baseBranch, title: withJiraKey(title, task.jiraKey), body: this.prBody(task), draft: !!o.draft }, auth);
      // best effort: the author is shown next to the PR link; sync fills it in later when this lookup fails
      const author = (await this.d.github.prView(task.repoPath, created.number, auth).catch(() => null))?.author?.login ?? null;
      const fresh = this.mustTask(taskId);
      fresh.prUrl = created.url; fresh.prNumber = created.number; fresh.prAuthor = author; fresh.title = title; fresh.updatedAt = nowIso(); store.updateTask(fresh);
      events.emit('git.pr_created', { taskId, url: created.url, number: created.number }, { taskId });
      this.setTaskStatus(fresh, 'pr_open');
      return this.mustTask(taskId);
    });
  }

  /**
   * Drop a task without merging: worktree removed, PR closed (optional), branch deleted (optional).
   * On a reviewer task the pull request and the branch belong to somebody else: closing only stops tracking them,
   * whatever the caller asked for.
   */
  async closeTask(taskId: string, o: { deleteBranch?: boolean; closePr?: boolean } = {}): Promise<Task> {
    return this.withLock(taskId, async () => {
      const task = this.mustTask(taskId);
      if (!['succeeded', 'failed', 'pr_open'].includes(task.status)) throw new HttpError(409, `task is ${task.status}; only finished tasks (succeeded, failed, pr_open) can be closed; use Abort for a running one`);
      const reviewer = this.roleOfTask(taskId) === 'reviewer';
      const deleteBranch = !reviewer && !!o.deleteBranch;
      const closePr = !reviewer && o.closePr !== false;
      const children = this.childTasks(task);
      if (deleteBranch && children.length) throw new HttpError(409, `tasks are stacked on ${task.branch}: ${children.map(taskLabel).join(', ')}. Close without deleting the branch, or deal with them first.`);
      const auth = await this.d.accounts.forRepo(task.repoPath);
      if (task.prNumber && task.status === 'pr_open' && closePr) await this.d.github.prClose(task.repoPath, task.prNumber, auth);
      const wt = await removeWorktree(task.repoPath, task.worktreePath, task.branch).catch(() => ({ removed: false }));
      let branchDeleted = false;
      if (deleteBranch) {
        branchDeleted = await deleteLocalBranch(task.repoPath, task.branch);
        if (isSdlcBranch(task.branch, task.id)) branchDeleted = (await deleteRemoteBranch(task.repoPath, task.baseRemote ?? (await defaultRemote(task.repoPath)), task.branch, auth)) || branchDeleted;
      }
      if (wt.removed || branchDeleted) this.d.events.emit('task.worktree', { taskId, action: 'removed', branchDeleted }, { taskId });
      this.setTaskStatus(task, 'closed');
      return this.mustTask(taskId);
    });
  }

  /**
   * Background reconciliation with GitHub (every `pr_sync_interval`, and on demand): merged PRs → merged (with cleanup),
   * closed PRs → closed, base changed on GitHub → followed; tasks without a PR whose commits reached the base → merged;
   * a reviewer waiting at a result checkpoint whose PR moved on → checkpoint dropped as stale and reviewed again.
   *
   * Every task that still has a pull request is checked, not only the finished ones: a task that is still running,
   * waiting at a checkpoint or `failed` whose PR was merged or closed by hand is over too, and would otherwise hang
   * forever with a checkpoint nobody can answer any more.
   */
  async syncTasks(): Promise<{ checked: number; changes: { taskId: string; title: string; change: string }[]; errors: string[] }> {
    const tasks = this.d.store.listTasks(['pr_open', 'succeeded', 'failed', ...ACTIVE_STATUSES]);
    const changes: { taskId: string; title: string; change: string }[] = [];
    const errors: string[] = [];
    for (const t of tasks) {
      try { const change = await this.withLock(t.id, () => this.syncOne(t.id)); if (change) changes.push({ taskId: t.id, title: t.title, change }); }
      catch (e) { errors.push(`${t.id}: ${msg(e)}`); }
    }
    // merged tasks never keep their worktree or branch (e.g. merged before this cleanup existed)
    for (const t of this.d.store.listTasks(['merged'])) {
      try { const change = await this.withLock(t.id, () => this.sweepMerged(t.id)); if (change) changes.push({ taskId: t.id, title: t.title, change }); }
      catch (e) { errors.push(`${t.id}: ${msg(e)}`); }
    }
    return { checked: tasks.length, changes, errors };
  }

  private async sweepMerged(taskId: string): Promise<string | null> {
    const t = this.d.store.getTask(taskId);
    if (!t || t.status !== 'merged' || !fs.existsSync(t.repoPath)) return null;
    const remote = t.baseRemote ?? (await defaultRemote(t.repoPath));
    const local = await refExists(t.repoPath, `refs/heads/${t.branch}`);
    // only a branch sdlc created is deleted on the remote: a tracking ref of somebody else's branch (a reviewer task)
    // is never leftover to clean up, and counting it as one would report the same sweep on every tick
    const tracked = remote && isSdlcBranch(t.branch, t.id) ? await refExists(t.repoPath, `refs/remotes/${remote}/${t.branch}`) : false;
    if (!local && !tracked && !fs.existsSync(t.worktreePath)) return null;
    const auth = await this.d.accounts.forRepo(t.repoPath);
    const re = await this.restack(t, this.childTasks(t), auth);
    await this.cleanupDelivered(t, auth, { remote, deleteRemote: re.ok && tracked });
    return 'leftover worktree/branch removed';
  }

  private async syncOne(taskId: string): Promise<string | null> {
    const { store } = this.d;
    const t = store.getTask(taskId);
    if (!t) return null;
    const auth = await this.d.accounts.forRepo(t.repoPath);
    if (t.prNumber) {
      const pr = await this.d.github.prView(t.repoPath, t.prNumber, auth);
      // the PR author is shown next to the PR link; this also backfills tasks created before it was stored.
      // Written on a fresh read (abort does not take the task lock) and mirrored on `t`, so later writes of `t` keep it.
      const author = pr.author?.login;
      if (author && author !== t.prAuthor) {
        const fresh = store.getTask(taskId);
        if (fresh) {
          fresh.prAuthor = author; store.updateTask(fresh);
          // reaches an open dashboard live; not a sync change, so `syncTasks().changes` stays as it was
          this.d.events.emit('task.updated', { task: fresh, change: `PR author @${author}` }, { taskId });
        }
        t.prAuthor = author;
      }
      // a pull request that is over decides the task, whatever the task was doing: before the stale-checkpoint
      // check and before following the base, because none of that matters once the PR is merged or closed
      if (pr.state === 'MERGED' || pr.state === 'CLOSED') {
        const fresh = store.getTask(taskId);   // abort does not take the task lock: re-read before writing
        if (!fresh) return null;
        if (ACTIVE_STATUSES.includes(fresh.status) || fresh.status === 'failed') return this.finishFromTerminalPr(fresh, pr.state, auth);
        if (fresh.status !== 'pr_open') return null;
        if (pr.state === 'MERGED') { await this.markMerged(fresh, auth); return 'merged (on GitHub)'; }
        await this.closeFromGitHub(fresh); return 'closed (on GitHub)';
      }
      if (t.status === 'waiting_hil') return this.syncStaleCheckpoint(t, pr, auth);
      if (t.status !== 'pr_open') return null;
      if (pr.baseRefName && pr.baseRefName !== t.baseBranch) {
        const from = t.baseBranch;
        t.baseBranch = pr.baseRefName; t.updatedAt = nowIso(); this.d.store.updateTask(t);
        this.d.events.emit('task.updated', { task: t, change: `base ${from} → ${pr.baseRefName} (changed on GitHub)` }, { taskId });
        return `base → ${pr.baseRefName}`;
      }
      // every pr_open task keeps a review verdict: the reviewer side its own account's, the author side GitHub's overall
      // one. Before `syncPrRole`, so a moved head drops an approval in the same sync that starts the re-review.
      const mark = this.roleOfTask(t.id) === 'reviewer' ? this.applyOwnReview(t, pr, auth) : this.applyReviewDecision(t, pr);
      const rest = await this.syncPrRole(t, pr, auth);
      return [mark, rest].filter(Boolean).join('; ') || null;
    }
    if (!['pr_open', 'succeeded'].includes(t.status)) return null;
    // no PR: did the branch reach its base some other way (merged by hand, another tool)?
    if (!(await refExists(t.repoPath, `refs/heads/${t.branch}`))) return null;
    if ((await taskCommitCount(t.repoPath, t.branch, t.id)) === 0) return null;
    if (t.baseRemote && !(await fetchBranch(t.repoPath, t.baseRemote, t.baseBranch, auth).catch(() => false))) return null;
    const baseRef = t.baseRemote ? `refs/remotes/${t.baseRemote}/${t.baseBranch}` : `refs/heads/${t.baseBranch}`;
    if (!(await refExists(t.repoPath, baseRef)) || !(await isAncestor(t.repoPath, `refs/heads/${t.branch}`, baseRef))) return null;
    await this.markMerged(t, auth);
    return 'merged (branch found in its base)';
  }

  /** The side-specific half of a `pr_open` sync: the reviewer follows new commits, the author new review comments. */
  private async syncPrRole(t: Task, pr: PrInfo, auth: RepoAuth): Promise<string | null> {
    if (this.roleOfTask(t.id) === 'reviewer') {
      if (!pr.headRefOid || pr.headRefOid === t.prHeadSha) return null;
      await this.rereview(t, pr.headRefOid, auth);
      return `new commits (${pr.headRefOid.slice(0, 7)}) → review`;
    }
    if (this.d.store.openHilForTask(t.id).some((h) => h.kind === 'pr_feedback')) return null;
    const fb = await this.pollPrFeedbackInner(t.id);
    return fb.new ? `${fb.new} new PR comment(s) → HIL` : null;
  }

  /**
   * Keeps GitHub's review verdict on the task. An `APPROVED` is remembered together with the PR head it was seen at:
   * GitHub keeps reporting `APPROVED` after new commits unless the repository dismisses stale reviews, so once the head
   * moves the mark is dropped locally (the sha stays, so it stays dropped). Anything else from GitHub clears the mark
   * and re-arms it for the next approval. Returns a note only when the visible mark appeared or disappeared.
   */
  private applyReviewDecision(t: Task, pr: PrInfo): string | null {
    const raw = pr.reviewDecision || null;
    // an approval with no head to anchor it to (or to compare against) decides nothing: leave what is stored alone,
    // or the mark would flap between the syncs that do see a head sha
    if (raw === 'APPROVED' && !pr.headRefOid) return null;
    const stale = raw === 'APPROVED' && !!t.reviewDecisionSha && pr.headRefOid !== t.reviewDecisionSha;
    const decision = raw !== 'APPROVED' ? raw : stale ? null : 'APPROVED';
    const sha = raw !== 'APPROVED' ? null : t.reviewDecisionSha ?? pr.headRefOid ?? null;
    if (decision === t.reviewDecision && sha === t.reviewDecisionSha) return null;
    const wasMarked = t.reviewDecision === 'APPROVED';
    const isMarked = decision === 'APPROVED';
    t.reviewDecision = decision; t.reviewDecisionSha = sha; t.updatedAt = nowIso();
    this.d.store.updateTask(t);
    if (wasMarked === isMarked) return null;              // e.g. null → REVIEW_REQUIRED: persisted, but nothing to show
    const note = isMarked ? 'approved on GitHub' : stale ? 'approval dropped (new commits)' : `approval dropped (${raw ?? 'no review'} on GitHub)`;
    this.d.events.emit('task.updated', { task: t, change: note }, { taskId: t.id });
    return note;
  }

  /**
   * Reviewer side: keeps what the account sdlc reviews this repository with last decided on the PR (`ownReviewOf`),
   * whether sdlc posted that review or it was submitted by hand. GitHub's overall `reviewDecision` is not used here and
   * a stored one (a task synced by an older build) is cleared, so the dashboard needs no role to pick the chip.
   * When the verdict cannot be told (no account, no reviews in the answer, an approval with no PR head to compare it
   * with) the stored one is left alone, or the mark would flap. Returns a note only when the visible mark changed.
   */
  private applyOwnReview(t: Task, pr: PrInfo, auth: RepoAuth): string | null {
    const legacy = !t.ownReview && t.reviewDecision === 'APPROVED';   // the overall approval an older build showed
    const before = legacy ? 'APPROVED' : t.ownReview;
    const own = auth.user && pr.reviews ? ownReviewOf(pr.reviews, auth.user, pr.headRefOid) : null;
    const state = own ? own.state : t.ownReview;
    const sha = own ? own.sha : t.ownReviewSha;
    if (state === t.ownReview && sha === t.ownReviewSha && t.reviewDecision === null && t.reviewDecisionSha === null) return null;
    t.ownReview = state; t.ownReviewSha = sha; t.reviewDecision = null; t.reviewDecisionSha = null; t.updatedAt = nowIso();
    this.d.store.updateTask(t);
    if (state === before) return null;                    // e.g. only the commit of a `comment` moved: persisted, nothing to show
    const note = state === 'APPROVED' ? 'you approved on GitHub'
      : state === 'CHANGES_REQUESTED' ? 'your review: changes requested'
      : state === 'COMMENTED' ? 'your review: comment'
      : own?.dropped === 'stale' ? (before === 'APPROVED' ? 'approval dropped (new commits)' : 'your review dropped (approved on an older commit)')
      : legacy ? 'approval dropped (not your own review)'
      : own?.dropped === 'dismissed' ? 'your review dropped (dismissed on GitHub)'
      : 'your review dropped (no review on GitHub)';
    this.d.events.emit('task.updated', { task: t, change: note }, { taskId: t.id });
    return note;
  }

  /**
   * A reviewer waiting at its result checkpoint decides on the diff its review pass saw. When the author pushes
   * meanwhile, that decision would be made on a stale diff: the checkpoint is dropped (never counted as an answer,
   * so `answeredVia` stays empty) and the review runs again on the new head.
   */
  private async syncStaleCheckpoint(t: Task, pr: PrInfo, auth: RepoAuth): Promise<string | null> {
    const { store, events } = this.d;
    // only the reviewer side follows new commits; an author waiting at a checkpoint is left alone
    if (!t.prNumber || this.roleOfTask(t.id) !== 'reviewer') return null;
    const open = store.openHilForTask(t.id).find((h) => h.kind === 'approve_result');
    if (!open) return null;
    if (!pr.headRefOid) return null;
    const base = this.checkpointHead(t, open);
    if (!base || pr.headRefOid === base) return null;
    if (store.getHil(open.id)?.status !== 'open') return null;   // aborted while we were asking GitHub (abort does not take the task lock)
    // the worktree moves to the new head first: when that fails, nothing is written and the next sync tries again
    // with the checkpoint still open, instead of leaving a task with no checkpoint and no running phase
    await this.fetchPrHead(t, pr.headRefOid, auth);
    const n = await this.commitsBetween(t.repoPath, base, pr.headRefOid);
    // re-read last, with no fallible step left before the write: meanwhile the human may have answered (respondHil
    // takes the same lock and then wins this comparison) or aborted the task
    const task = store.getTask(t.id);
    const hil = store.getHil(open.id);
    if (!task || task.status !== 'waiting_hil' || !hil || hil.status !== 'open') return null;
    const note = `stale: the PR got ${n ? `${n} new commit(s)` : 'new commits'} (${pr.headRefOid.slice(0, 7)}) while this checkpoint was open`;
    hil.status = 'cancelled'; hil.summary = `${hil.summary} — ${note}`;
    store.updateHil(hil);
    this.broker.cancel(hil.id, note);
    events.emit('hil.answered', { hil }, { taskId: task.id, phaseRunId: hil.phaseRunId });   // notifiers rewrite the card they sent
    const phaseRun = hil.phaseRunId ? store.getPhaseRun(hil.phaseRunId) : null;
    if (phaseRun) {
      phaseRun.status = 'skipped'; phaseRun.resultText = note; phaseRun.endedAt = nowIso();
      store.updatePhaseRun(phaseRun);
      events.emit('phase.finished', { phaseRun }, { taskId: task.id, phaseRunId: phaseRun.id });
    }
    this.startRereview(task, pr.headRefOid);
    return `new commits (${pr.headRefOid.slice(0, 7)}) → review (stale checkpoint dropped)`;
  }

  /**
   * The commit an open checkpoint was built from, to tell a moved PR head from one that never moved: the HEAD recorded
   * when the checkpoint opened, else the last pass that recorded one, else the PR head of the last re-review. A task
   * that opened the pull request itself has no `prHeadSha` yet, so null here means "nothing to compare with".
   */
  private checkpointHead(task: Task, hil: HilRequest): string | null {
    const { store } = this.d;
    const own = hil.phaseRunId ? store.getPhaseRun(hil.phaseRunId)?.headSha : null;
    if (own) return own;
    const run = store.latestRunForTask(task.id);
    const seen = run ? store.phaseRunsForRun(run.id).filter((p) => p.headSha && (p.status === 'succeeded' || p.status === 'failed')).at(-1)?.headSha : null;
    return seen ?? task.prHeadSha;
  }

  /** How far the PR head moved past what the checkpoint saw; 0 when that cannot be counted locally. */
  private async commitsBetween(repo: string, from: string, head: string): Promise<number> {
    return Number(await git(repo, ['rev-list', '--count', `${from}..${head}`], { allowFail: true })) || 0;
  }

  /** The task's work reached its base outside sdlc: restack children, clean up, status merged. */
  private async markMerged(task: Task, auth: RepoAuth): Promise<void> {
    const re = await this.restack(task, this.childTasks(task), auth);
    const remote = task.baseRemote ?? (await defaultRemote(task.repoPath));
    await this.cleanupDelivered(task, auth, { remote, deleteRemote: re.ok && isSdlcBranch(task.branch, task.id) });
    this.d.events.emit('git.merged', { taskId: task.id, method: 'unknown', into: task.baseRemote ? `${task.baseRemote}/${task.baseBranch}` : task.baseBranch, via: 'external' }, { taskId: task.id });
    const run = this.d.store.latestRunForTask(task.id);
    if (run && run.status !== 'succeeded') { run.status = 'succeeded'; this.saveRun(run); }
    this.setTaskStatus(task, 'merged');
  }

  /**
   * The pull request of a task that was still in flight ended on GitHub: the checkpoints nobody can answer any more
   * are cancelled, the live phase is stopped without an `aborted` detour (so a notifier rewrites its card once), and
   * the task ends as the pull request did — `merged` with the full delivery cleanup, `closed` with the worktree only,
   * because closed work was dropped rather than delivered and its branch is all that is left of it.
   */
  private async finishFromTerminalPr(t: Task, state: 'MERGED' | 'CLOSED', auth: RepoAuth): Promise<string | null> {
    const { store } = this.d;
    const reason = state === 'MERGED' ? 'PR merged on GitHub' : 'PR closed on GitHub';
    // cancelling first releases a phase parked on a question; both calls run in one synchronous step, so that
    // phase cannot reach its own end before `stopPhaseQuietly` has armed the flags that keep it quiet
    this.cancelOpenHils(t.id, reason, { note: true });
    await this.stopPhaseQuietly(t.id, reason);
    this.cancelOpenHils(t.id, reason, { note: true });   // one the stopped phase opened while we waited for it
    const task = store.getTask(t.id);   // the phase wrote while we waited for it
    if (!task || FINISHED_STATUSES.includes(task.status)) return null;
    if (state === 'MERGED') { await this.markMerged(task, auth); return 'merged (on GitHub)'; }
    const run = store.latestRunForTask(task.id);
    if (run && !['succeeded', 'failed', 'aborted'].includes(run.status)) { run.status = 'aborted'; this.saveRun(run); }
    await this.closeFromGitHub(task);
    return 'closed (on GitHub)';
  }

  /**
   * The pull request of a task was closed on GitHub without merging: the worktree goes (whatever the `cleanup`
   * policy, as with `closeTask`), the local branch stays because it is all that is left of the work, and the task
   * ends `closed`. Uncommitted changes in the worktree are lost.
   */
  private async closeFromGitHub(task: Task): Promise<void> {
    const wt = await removeWorktree(task.repoPath, task.worktreePath, task.branch).catch(() => ({ removed: false }));
    if (wt.removed) this.d.events.emit('task.worktree', { taskId: task.id, action: 'removed', branchDeleted: false }, { taskId: task.id });
    this.setTaskStatus(task, 'closed');
  }

  /**
   * Cancel every open checkpoint of a task: the waiter is released, and `hil.answered` lets a notifier rewrite the
   * card it sent. With `note` the reason is recorded on the request and the phase run it parked is closed out too.
   */
  private cancelOpenHils(taskId: string, reason: string, o: { note?: boolean } = {}): void {
    const { store, events } = this.d;
    for (const hil of store.openHilForTask(taskId)) {
      hil.status = 'cancelled';
      if (o.note) hil.summary = `${hil.summary} — ${reason}`;
      store.updateHil(hil);
      this.broker.cancel(hil.id, reason);
      events.emit('hil.answered', { hil }, { taskId, phaseRunId: hil.phaseRunId });
      // only a phase that is parked on this request is closed out here; one that is still live (a question from a
      // running Claude phase) is ended by the phase itself, so it does not report finished twice
      const phaseRun = o.note && hil.phaseRunId && !this.handles.has(taskId) ? store.getPhaseRun(hil.phaseRunId) : null;
      if (phaseRun && phaseRun.status === 'waiting_hil') {
        phaseRun.status = 'skipped'; phaseRun.resultText = reason; phaseRun.endedAt = nowIso();
        store.updatePhaseRun(phaseRun);
        events.emit('phase.finished', { phaseRun }, { taskId, phaseRunId: phaseRun.id });
      }
    }
  }

  /**
   * Stop the phase a task is running without finishing the task as `aborted`: the caller gives it its own final
   * status, so the task gets one status transition instead of a detour through `aborted`.
   *
   * A live Claude session is interrupted and waited for, which is safe from inside the task lock because `advance`
   * never takes it. A phase with no session to interrupt is only flagged: it may be queued for a slot behind another
   * task's phase, and waiting for that would hold the task lock — and with it the whole sync tick — for as long as
   * that phase runs. The flag makes it stop at its own next check, and the quiet finish there cleans up after it.
   */
  private async stopPhaseQuietly(taskId: string, reason: string): Promise<void> {
    const handle = this.handles.get(taskId);
    // nothing in flight and nothing queued: no phase to stop (a task parked at a checkpoint, a failed one)
    if (!handle && this.d.store.getTask(taskId)?.status !== 'running') return;
    this.abortFlags.add(taskId);
    this.quietStops.set(taskId, reason);
    if (!handle) return;
    handle.abort();
    await (this.chains.get(taskId) ?? Promise.resolve()).catch(() => {});
    this.quietStops.delete(taskId); this.abortFlags.delete(taskId);
  }

  /** Tasks stacked on this one move onto its base: their PRs are retargeted on GitHub, their base updated in sdlc. */
  private async restack(parent: Task, children: Task[], auth: RepoAuth): Promise<{ ok: boolean; moved: string[]; notes: string[] }> {
    let ok = true; const moved: string[] = []; const notes: string[] = [];
    for (const c of children) {
      if (c.prNumber) {
        try { await this.d.github.prEditBase(c.repoPath, c.prNumber, parent.baseBranch, auth); }
        catch (e) { ok = false; notes.push(`PR #${c.prNumber} of ${taskLabel(c)} was not retargeted: ${msg(e)}`); continue; }
      }
      const fresh = this.d.store.getTask(c.id);
      if (!fresh) continue;
      const from = fresh.baseBranch;
      fresh.baseBranch = parent.baseBranch; fresh.baseRemote = parent.baseRemote; fresh.updatedAt = nowIso(); this.d.store.updateTask(fresh);
      this.d.events.emit('task.updated', { task: fresh, change: `base ${from} → ${parent.baseBranch} (${taskLabel(parent)} was merged)` }, { taskId: c.id });
      moved.push(c.id);
      notes.push(`${taskLabel(c)} now builds on ${parent.baseBranch}${c.prNumber ? ` (PR #${c.prNumber} retargeted)` : ''}`);
    }
    return { ok, moved, notes };
  }

  private async cleanupDelivered(task: Task, auth: RepoAuth, o: { remote: string | null; deleteRemote: boolean }): Promise<void> {
    const wt = await removeWorktree(task.repoPath, task.worktreePath, task.branch).catch(() => ({ removed: false }));
    await syncLocalBase(task.repoPath, task.baseRemote, task.baseBranch, auth).catch(() => {});
    const local = await deleteLocalBranch(task.repoPath, task.branch);
    const remote = o.deleteRemote ? await deleteRemoteBranch(task.repoPath, o.remote, task.branch, auth) : false;
    if (wt.removed || local || remote) this.d.events.emit('task.worktree', { taskId: task.id, action: 'removed', branchDeleted: local || remote }, { taskId: task.id });
  }

  /** Tasks whose base is this task's branch (stacked on it); finished ones only on request. */
  childTasks(task: Task, includeFinished = false): Task[] {
    return this.d.store.listTasks().filter((t) => t.id !== task.id && t.repoPath === task.repoPath && t.baseBranch === task.branch && (includeFinished || !FINISHED_STATUSES.includes(t.status)));
  }

  /** The task's Jira issue and branch URLs, for the templates and (through the routes) the UI. */
  private links(task: Task) { return taskLinks(this.d, task); }

  private prBody(task: Task): string {
    const { store } = this.d;
    const run = store.latestRunForTask(task.id);
    let body = `Task: ${task.id}`;
    if (run) {
      try {
        const { spec, loaded } = snapshot(run);
        const tpl = buildTemplateContext({ task, run, spec, repoConfig: loadRepoConfig(task.repoPath), store, links: this.links(task) });
        // renderBody, not renderTemplate: a link line with nothing to show disappears instead of leaving a blank line
        body = renderBody(fs.readFileSync(resolvePipelineFile(loaded, 'prompts/pr_body.md'), 'utf8'), tpl, LINK_VARS);
      } catch { /* keep the minimal body */ }
    }
    const stacked = this.childTasks(task, true).filter((c) => c.status === 'merged');
    if (!stacked.length) return body;
    const section = `### Stacked tasks already merged into this branch\n\n${stacked.map((c) => `- ${c.title}${c.prUrl ? ` (${c.prUrl})` : ''}`).join('\n')}\n\n`;
    const footer = body.lastIndexOf('\n---\n');
    return footer >= 0 ? `${body.slice(0, footer + 1)}\n${section}${body.slice(footer + 1)}` : `${body}\n\n${section}`;
  }

  private registerRepo(repoPath: string, slug: string | null): void {
    const { config } = this.d;
    if (config.repos.some((r) => path.resolve(r.path) === path.resolve(repoPath))) return;
    const base = slug ?? path.basename(repoPath);
    config.repos.push({ name: config.repos.some((r) => r.name === base) ? `${base} (${repoPath})` : base, path: repoPath, files: [] });
    this.d.persistConfig();
  }

  /** Title and branch slug from one cheap model call, applied only if nobody (refine) changed them meanwhile. */
  private async nameTask(taskId: string, want: { title: boolean; branch: boolean }): Promise<void> {
    if (!this.d.runner.brief) return;
    const before = this.d.store.getTask(taskId);
    if (!before) return;
    let raw = '';
    try { raw = await this.d.runner.brief(namingPrompt(before.initialPrompt)); } catch { return; }
    const named = parseNaming(raw);
    const task = this.d.store.getTask(taskId);
    if (!task) return;
    if (want.title && named.title && !task.refinedPrompt && task.title === before.title && named.title !== task.title) {
      task.title = named.title; task.updatedAt = nowIso(); this.d.store.updateTask(task);
      this.d.events.emit('task.updated', { task, change: 'title' }, { taskId });
    }
    if (want.branch && named.branch && isUnnamedBranch(task)) await this.renameBranchTo(task, named.branch);
  }

  private bg = new Map<string, Promise<void>>();
  private background(taskId: string, p: Promise<void>): void {
    const q: Promise<void> = p.catch((e) => { this.d.events.emit('engine.warning', { taskId, message: `background: ${msg(e)}` }, { taskId }); }).finally(() => { if (this.bg.get(taskId) === q) this.bg.delete(taskId); });
    this.bg.set(taskId, q);
  }
  /** Wait for a task's background work (naming). Used by tests and the CLI. */
  async settled(taskId: string): Promise<void> { await this.bg.get(taskId); }

  private locks = new Map<string, Promise<unknown>>();
  /** Serialize delivery operations (land, create PR, close, sync, PR feedback) per task. */
  private withLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(taskId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    this.locks.set(taskId, tail);
    void tail.finally(() => { if (this.locks.get(taskId) === tail) this.locks.delete(taskId); });
    return run;
  }

  private mustTask(id: string): Task { const t = this.d.store.getTask(id); if (!t) throw new HttpError(404, 'task not found'); return t; }

  /** Rename the task branch while it is still local (no PR, sdlc-created, worktree present). */
  private async renameBranchTo(task: Task, summary: string): Promise<void> {
    if (task.prNumber || !isSdlcBranch(task.branch, task.id) || !fs.existsSync(path.join(task.worktreePath, '.git'))) return;
    if (await refExists(task.repoPath, `refs/remotes/${task.baseRemote ?? 'origin'}/${task.branch}`)) return;   // already pushed
    const to = branchNameFor(summary, task.id, task.jiraKey);
    if (to === task.branch) return;
    const from = task.branch;
    try { await renameBranch(task.worktreePath, to); }
    catch (e) { this.d.events.emit('engine.warning', { taskId: task.id, message: `branch rename failed: ${e instanceof Error ? e.message : String(e)}` }, { taskId: task.id }); return; }
    task.branch = to;
    const fresh = this.d.store.getTask(task.id);
    if (fresh) { fresh.branch = to; fresh.updatedAt = nowIso(); this.d.store.updateTask(fresh); }
    this.d.events.emit('task.branch', { taskId: task.id, from, to }, { taskId: task.id });
  }

  setModelOverrides(taskId: string, overrides: ModelOverrides | null): Task {
    const task = this.d.store.getTask(taskId);
    if (!task) throw new HttpError(404, 'task not found');
    task.modelOverrides = overrides && Object.keys(overrides).length ? overrides : null;
    task.updatedAt = nowIso(); this.d.store.updateTask(task);
    return task;
  }

  /** Kick the state machine for a task. Serialized per task; safe to call from anywhere. */
  advance(taskId: string): Promise<void> {
    const prev = this.chains.get(taskId) ?? Promise.resolve();
    const next = prev.then(() => this.advanceInner(taskId)).catch((e) => this.onEngineError(taskId, e));
    this.chains.set(taskId, next);
    return next;
  }

  /**
   * A bug or a broken environment surfaced while advancing: the task stops at an escalation (retry / resume / skip / abort)
   * on the phase it was at, rather than ending as `failed`, which nothing can bring back.
   */
  private onEngineError(taskId: string, e: unknown) {
    const { store, events } = this.d;
    const message = e instanceof Error ? e.message : String(e);
    events.emit('engine.error', { taskId, message, stack: e instanceof Error ? e.stack : undefined }, { taskId });
    const t = store.getTask(taskId);
    if (!t || ['succeeded', 'merged', 'closed', 'failed', 'aborted', 'pr_open'].includes(t.status)) return;
    if (store.openHilForTask(taskId).length) return;   // the human already has something to answer
    const run = store.latestRunForTask(taskId);
    const pr = run && store.phaseRunsForRun(run.id).at(-1);
    if (run && pr) { this.escalate(t, run, pr, `sdlc error: ${message}`); return; }
    this.setTaskStatus(t, 'failed');
  }

  private async advanceInner(taskId: string): Promise<void> {
    const { config, store, events } = this.d;
    for (;;) {
      const task = store.getTask(taskId);
      const run = task && store.latestRunForTask(taskId);
      if (!task || !run) return;
      if (run.status !== 'running') return;
      const { spec, loaded, seg } = snapshot(run);
      const repoConfig = loadRepoConfig(task.repoPath);
      const phase = spec.phases[run.cursor];
      if (!phase || run.cursor > seg.toIdx) { this.finishTask(task, run, 'succeeded'); return; }

      // fast return (hil `then_goto`): after the phase the human sent the run back to, only git phases run until the target
      if (run.returnTo) {
        const toIdx = phaseIndex(spec, run.returnTo.to); const afterIdx = phaseIndex(spec, run.returnTo.after);
        if (run.cursor >= toIdx || run.cursor < afterIdx) { run.returnTo = null; this.saveRun(run); }
        else if (run.cursor > afterIdx && phase.type !== 'git') {
          const pr = this.newPhaseRun(run, task, phase);
          pr.status = 'skipped'; pr.resultText = `skipped: fast return to ${run.returnTo.to}`; pr.startedAt = pr.endedAt = nowIso();
          store.insertPhaseRun(pr);
          events.emit('phase.finished', { phaseRun: pr }, { taskId, phaseRunId: pr.id });
          run.cursor++; this.saveRun(run); continue;
        }
      }

      // loop / resume context
      const resume = run.pendingResume && run.pendingResume.phase === phase.name ? run.pendingResume : null;
      if (resume) { run.pendingResume = null; this.saveRun(run); }
      const loopCount = Object.values(run.loopCounts).reduce((a, b) => a + b, 0);
      let tpl = buildTemplateContext({ task, run, spec, repoConfig, store, links: this.links(task), loop: resume ? { feedback: resume.feedback, count: loopCount } : null });

      if (phase.when && !evalExpr(phase.when, tpl)) {
        const pr = this.newPhaseRun(run, task, phase);
        pr.status = 'skipped'; pr.endedAt = nowIso();
        store.insertPhaseRun(pr);
        events.emit('phase.finished', { phaseRun: pr }, { taskId, phaseRunId: pr.id });
        run.cursor++; this.saveRun(run); continue;
      }

      // task budget gate
      if (phase.type === 'claude' && this.d.config.task_budget_usd !== 'off' && task.totalCostUsd >= this.d.config.task_budget_usd) {
        const pr = this.newPhaseRun(run, task, phase); pr.status = 'failed'; pr.error = `task budget exhausted ($${task.totalCostUsd.toFixed(2)} >= $${this.d.config.task_budget_usd})`; pr.endedAt = nowIso();
        store.insertPhaseRun(pr);
        this.escalate(task, run, pr, pr.error); return;
      }

      const pr = this.newPhaseRun(run, task, phase);
      pr.status = 'running'; pr.startedAt = nowIso();
      // a hil phase records it too: that is the commit the human is shown and decides on
      if (phase.type === 'claude' || phase.type === 'hil') pr.headSha = (await git(task.worktreePath, ['rev-parse', 'HEAD'], { allowFail: true })) || null;
      if (phase.type === 'claude') tpl.recheck = { note: this.recheckNote(run, phase.name, pr.headSha) };
      store.insertPhaseRun(pr);
      events.emit('phase.started', { phaseRun: pr }, { taskId, phaseRunId: pr.id });
      let injected = this.pendingInject.get(taskId)?.splice(0).join('\n\n') ?? '';
      const feedback = [resume?.feedback, injected].filter(Boolean).join('\n\n') || null;

      const abortFlags = this.abortFlags;
      const ctx: PhaseContext = {
        task, run, spec, loaded, repoConfig, config: this.d.config, store, events, runner: this.d.runner, github: this.d.github, accounts: this.d.accounts, tpl,
        segment: seg, role: roleOf(spec, seg),
        resumeFeedback: feedback,
        get abortRequested() { return abortFlags.has(taskId); },   // read live: a flag can arrive after the phase started
        canUseTool: (p) => this.makeCanUseTool(task, p),
        registerHandle: (h) => { if (h) this.handles.set(taskId, h); else this.handles.delete(taskId); },
        persistPhase: (p) => store.updatePhaseRun(p),
      };

      const needsSlot = phase.type === 'claude' || phase.type === 'shell';
      const release = needsSlot ? await this.slots.acquire() : () => {};
      // flagged before it could start (it waited for a slot, or the flag arrived between phases): running it only to
      // throw the result away below would burn a whole phase, so it is skipped and classified right here
      let outcome: PhaseOutcome = { kind: 'aborted' };
      try {
        if (!this.abortFlags.has(taskId)) outcome = await this.executors[phase.type].run(phase, pr, ctx);
      } catch (e) {
        outcome = { kind: 'failed', error: e instanceof Error ? e.message : String(e) };
        pr.error = outcome.error;
      } finally { release(); this.handles.delete(taskId); }

      // classify by flags set while running
      if (this.abortFlags.has(taskId)) outcome = { kind: 'aborted' };
      else if (this.pauseFlags.has(taskId) && outcome.kind !== 'wait_hil') outcome = { kind: 'paused', reason: 'paused by user' };
      this.pauseFlags.delete(taskId);

      // refresh task (git phase may have set pr fields) and account cost
      const fresh = store.getTask(taskId)!;
      fresh.prUrl = task.prUrl; fresh.prNumber = task.prNumber;
      // a login sync wrote while the phase ran survives the phase's stale in-memory null
      fresh.prAuthor = task.prAuthor ?? fresh.prAuthor;
      if (pr.costUsd) { fresh.totalCostUsd += pr.costUsd; events.emit('task.cost', { taskId, totalCostUsd: fresh.totalCostUsd }, { taskId }); }
      fresh.updatedAt = nowIso(); store.updateTask(fresh);

      switch (outcome.kind) {
        case 'ok':
          pr.status = 'succeeded'; pr.endedAt = pr.endedAt ?? nowIso(); store.updatePhaseRun(pr);
          events.emit('phase.finished', { phaseRun: pr }, { taskId, phaseRunId: pr.id });
          run.cursor = phase.on_success ? phaseIndex(spec, phase.on_success.goto) : run.cursor + 1;
          this.saveRun(run);
          continue;
        case 'skipped':
          pr.status = 'skipped'; pr.endedAt = nowIso(); store.updatePhaseRun(pr); run.cursor++; this.saveRun(run); continue;
        case 'wait_hil':
          // a checkpoint with nothing to decide answered itself: apply that answer here, inside this loop,
          // and go on to the next phase without ever stopping the task (see HilPhaseExecutor)
          if (outcome.autoResponse) {
            const hil = store.getHil(outcome.hilId)!;
            const reason = pr.resultText ?? 'answered by the pipeline';
            const { done } = await this.applyHilResponse(hil, outcome.autoResponse, fresh, run, { resultText: reason });
            this.saveRun(run);
            fresh.updatedAt = nowIso(); store.updateTask(fresh);
            // after the answer was applied: refine renames the task and its branch, so the payload must carry the new ones
            events.emit('task.updated', { task: fresh, change: `${phase.name}: ${reason}` }, { taskId, phaseRunId: pr.id });
            if (done) return;   // unreachable for the kinds that auto-answer; the task is settled either way
            continue;
          }
          pr.status = 'waiting_hil'; store.updatePhaseRun(pr);
          run.status = 'waiting_hil'; this.saveRun(run);
          this.setTaskStatus(fresh, 'waiting_hil');
          return;
        case 'paused':
          pr.status = 'paused'; pr.endedAt = nowIso(); store.updatePhaseRun(pr);
          events.emit('phase.paused', { phaseRun: pr, reason: outcome.reason }, { taskId, phaseRunId: pr.id });
          run.status = 'paused'; this.saveRun(run);
          this.setTaskStatus(fresh, 'paused');
          return;
        case 'aborted': {
          pr.status = 'aborted'; pr.endedAt = nowIso();
          const quiet = this.quietStops.get(taskId);
          if (!quiet) { store.updatePhaseRun(pr); this.finishTask(fresh, run, 'aborted'); return; }
          // stopped to give the task another final status (its PR is merged or closed): the caller sets it, so the
          // task is left as it is here — no `aborted` status event, and no cleanup racing the caller's own
          pr.resultText = quiet; store.updatePhaseRun(pr);                   // why it stopped, not what the cut-off turn said
          events.emit('phase.finished', { phaseRun: pr }, { taskId, phaseRunId: pr.id });
          // the caller may already have given the run its own end while this phase was queued, so re-read it: it
          // does not wait for a phase it cannot interrupt
          const liveRun = store.getRun(run.id) ?? run;
          if (!['succeeded', 'failed', 'aborted'].includes(liveRun.status)) { liveRun.status = 'aborted'; this.saveRun(liveRun); }
          this.cancelOpenHils(taskId, quiet, { note: true });                 // one this phase opened on its way out
          this.quietStops.delete(taskId); this.abortFlags.delete(taskId); this.pauseFlags.delete(taskId); this.pendingInject.delete(taskId);
          return;
        }
        case 'failed': {
          pr.status = 'failed'; pr.error = pr.error ?? outcome.error; pr.endedAt = nowIso(); store.updatePhaseRun(pr);
          events.emit('phase.finished', { phaseRun: pr }, { taskId, phaseRunId: pr.id });
          // stopped by its own turn or budget cap, the phase judged nothing: looping back, retrying or moving on would throw its
          // work away. The human decides; `resume` continues the same session
          if (pr.resultSubtype === 'error_max_turns' || pr.resultSubtype === 'error_max_budget_usd') { this.escalate(fresh, run, pr, outcome.error); return; }
          const policy = phase.on_fail;
          const attempts = store.countAttempts(run.id, phase.name);
          const retriesUsed = attempts - 1 - (run.loopCounts[`retry:${phase.name}`] ?? 0) * 0; // attempts include loop re-entries; track retries separately
          const retryKey = `retry:${phase.name}`;
          if (policy?.retry && (run.loopCounts[retryKey] ?? 0) < policy.retry) {
            run.loopCounts[retryKey] = (run.loopCounts[retryKey] ?? 0) + 1; this.saveRun(run);
            void retriesUsed;
            continue; // same cursor, fresh attempt
          }
          // a loop target outside the task's segment (a review-only task has no implement) is never entered
          const loopable = !!policy?.back_to && phaseIndex(spec, policy.back_to) >= seg.fromIdx;
          if (policy?.back_to && !loopable && isSoftFailure(phase)) { run.cursor++; this.saveRun(run); continue; }
          if (policy?.back_to && loopable) {
            const key = `${phase.name}->${policy.back_to}`;
            const maxLoops = config.max_loops;   // global cap; the pipeline's own max_loops is only the fallback documented in the yaml
            if ((run.loopCounts[key] ?? 0) < maxLoops) {
              run.loopCounts[key] = (run.loopCounts[key] ?? 0) + 1;
              tpl = buildTemplateContext({ task: fresh, run, spec, repoConfig, store, links: this.links(fresh) });
              const fb = loopFeedback(policy.feedback, tpl, phase.name, outcome.error);
              run.pendingResume = { phase: policy.back_to, feedback: fb };
              run.returnTo = null;
              run.cursor = phaseIndex(spec, policy.back_to);
              this.saveRun(run);
              continue;
            }
            // loops exhausted
            if (policy.then === 'hil') { this.escalate(fresh, run, pr, `${outcome.error} (after ${maxLoops} loop(s) back to ${policy.back_to})`); return; }
            // then: fail
            if (isSoftFailure(phase)) { run.cursor++; this.saveRun(run); continue; }
          }
          if (policy?.then === 'continue') { run.cursor++; this.saveRun(run); continue; }   // best-effort phase: go on without it
          if (!policy || policy.then === 'hil') { this.escalate(fresh, run, pr, outcome.error); return; }
          this.finishTask(fresh, run, 'failed');
          return;
        }
      }
    }
  }

  // ------------------------------------------------------------------ HIL
  async respondHil(hilId: string, response: HilResponse, via: HilRequest['answeredVia'] = 'web'): Promise<HilRequest> {
    const hil = this.d.store.getHil(hilId);
    if (!hil) throw new HttpError(404, 'hil not found');
    // serialized with the GitHub sync: an answer racing a checkpoint being dropped as stale is not lost
    return this.withLock(hil.taskId, () => this.respondHilInner(hilId, response, via));
  }

  private async respondHilInner(hilId: string, response: HilResponse, via: HilRequest['answeredVia']): Promise<HilRequest> {
    const { store, events } = this.d;
    const hil = store.getHil(hilId);
    if (!hil) throw new HttpError(404, 'hil not found');
    if (hil.status !== 'open') throw new HttpError(409, `already ${hil.status}`, { answeredVia: hil.answeredVia });
    if (!hil.allowedDecisions.includes(response.decision)) throw new HttpError(400, `decision ${response.decision} not allowed for ${hil.kind}`);
    const fixKeys = Object.entries(response.findings ?? {}).filter(([, a]) => a === 'fix').map(([k]) => k);
    if (response.decision === 'request_changes' && !response.comment?.trim() && !fixKeys.length) throw new HttpError(400, 'request_changes needs a comment or at least one finding marked to fix');

    const task = store.getTask(hil.taskId)!;
    const run = store.latestRunForTask(task.id)!;
    if (hil.payload.kind === 'approve_result' && (response.decision === 'request_changes' || fixKeys.length) && !hil.payload.canFix) throw new HttpError(400, 'this task has no implementing phase in its segment: findings can be published or skipped, not fixed');
    // a comment nothing would read is refused rather than dropped: the human believes it was passed on
    if (response.comment?.trim() && response.decision !== 'abort') {
      if (commentDelivery(hil.payload, response.decision, fixKeys.length > 0) === 'none') throw new HttpError(400, `${hil.kind}: a comment is not delivered with ${response.decision}; ${COMMENT_INSTEAD[hil.kind]}`);
      if (hil.kind === 'approve_plan' && response.decision === 'approve' && !latestArtifact(store, run.id, 'plan_md')) throw new HttpError(400, 'approve_plan: this pipeline has no plan artifact to carry the comment; request changes instead, or clear the comment');
    }
    hil.status = 'answered'; hil.response = response; hil.answeredVia = via; hil.answeredAt = nowIso();
    store.updateHil(hil);
    events.emit('hil.answered', { hil }, { taskId: task.id, phaseRunId: hil.phaseRunId });

    if (response.decision === 'abort') { await this.abort(task.id, 'aborted from HIL'); return hil; }

    const { done } = await this.applyHilResponse(hil, response, task, run);
    if (done) return hil;
    run.status = 'running'; this.saveRun(run);
    task.updatedAt = nowIso(); store.updateTask(task);
    this.setTaskStatus(task, 'running');
    void this.advance(task.id);
    return hil;
  }

  /**
   * The effects of an answer: close the checkpoint's phase run and move the cursor the way its kind prescribes.
   * Shared by a human answer (respondHilInner) and by one the pipeline gave itself (an auto-passed checkpoint).
   * `done`: the task is already settled, the caller must not keep advancing it.
   */
  private async applyHilResponse(hil: HilRequest, response: HilResponse, task: Task, run: PipelineRun, opts?: { resultText?: string }): Promise<{ done: boolean }> {
    const { store, events } = this.d;
    const { spec } = snapshot(run);
    const fixKeys = Object.entries(response.findings ?? {}).filter(([, a]) => a === 'fix').map(([k]) => k);
    const phaseRun = hil.phaseRunId ? store.getPhaseRun(hil.phaseRunId) : null;
    const closePhase = (status: PhaseRun['status'], text: string) => {
      if (!phaseRun) return;
      phaseRun.status = status; phaseRun.resultText = text; phaseRun.endedAt = nowIso(); store.updatePhaseRun(phaseRun);
      events.emit('phase.finished', { phaseRun }, { taskId: task.id, phaseRunId: phaseRun.id });
    };
    /** `thenGoto`: fast return, see PipelineRun.returnTo. */
    const goBack = (target: string, feedback: string, thenGoto?: string) => {
      const idx = phaseIndex(spec, target);
      run.pendingResume = { phase: target, feedback };
      run.returnTo = thenGoto && phaseIndex(spec, thenGoto) > idx ? { to: thenGoto, after: target } : null;
      run.cursor = idx;
    };
    const hilPhase = phaseRun ? spec.phases[run.cursor] : undefined;
    const backTarget = (fallbacks: string[]) => {
      if (hilPhase?.type === 'hil' && hilPhase.back_to) return hilPhase.back_to;
      for (const f of fallbacks) if (spec.phases.some((p) => p.name === f)) return f;
      for (let i = run.cursor - 1; i >= 0; i--) if (spec.phases[i]!.type === 'claude') return spec.phases[i]!.name;
      throw new HttpError(400, 'no phase to go back to');
    };

    switch (hil.kind) {
      case 'refine_prompt': {
        const p = hil.payload as Extract<typeof hil.payload, { kind: 'refine_prompt' }>;
        const base = response.edited?.prompt?.trim() || p.suggestedPrompt || task.initialPrompt;
        // an unanswered question is a legal answer in itself: the developer left that call to the implementer, so say so in the prompt
        const asked = (q: ClarifyQuestion) => `- **${q.header}**: ${q.question}\n  → ${response.answers?.[q.question]?.trim() || NO_ANSWER}`;
        task.refinedPrompt = p.questions.length ? `${base}\n\n## Clarifying questions\n${p.questions.map(asked).join('\n')}` : base;
        if (response.comment?.trim()) task.refinedPrompt = `${task.refinedPrompt}\n\n## Additional notes from the human\n${response.comment.trim()}`;
        task.title = response.edited?.title?.trim() || p.suggestedTitle || task.title;
        if (!task.jiraKey) task.jiraKey = jiraKeyFrom(task.refinedPrompt);
        if (p.suggestedBranch) await this.renameBranchTo(task, p.suggestedBranch);
        else if (task.jiraKey && isUnnamedBranch(task)) await this.renameBranchTo(task, '');   // a key found only now still lands on the branch
        closePhase('succeeded', opts?.resultText ?? 'approved');
        run.cursor++;
        break;
      }
      case 'approve_plan': {
        if (response.decision === 'approve') {
          if (response.edited?.planMd !== undefined) {
            const planPath = latestArtifact(store, run.id, 'plan_md');
            if (planPath) fs.writeFileSync(planPath, response.edited.planMd);
          }
          // approved "with a couple of fixes": the fixes travel in the plan itself, so implement, review and qa all read them
          if (response.comment?.trim()) {
            const planPath = latestArtifact(store, run.id, 'plan_md');
            if (planPath) {
              const current = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
              fs.writeFileSync(planPath, `${current.trimEnd()}${current.trim() ? '\n\n' : ''}${humanAdditions(response.comment)}`);
            }
          }
          closePhase('succeeded', opts?.resultText ?? 'approved'); run.cursor++;
        } else { closePhase('succeeded', 'request_changes'); goBack(backTarget(['plan']), `The human reviewed your plan and requested changes:\n\n${response.comment}\n\nUpdate .sdlc/plan.md accordingly and reply with a short summary of what changed.`); }
        break;
      }
      case 'approve_result': {
        const p = hil.payload as Extract<typeof hil.payload, { kind: 'approve_result' }>;
        if (response.decision === 'approve' && !fixKeys.length) { closePhase('succeeded', opts?.resultText ?? 'approved'); run.cursor++; break; }
        // the human picked what to fix: only those items go back to the implementer, the rest was deliberately left out
        const picked = fixKeys.map((k) => { const [list, i] = k.split(':'); return list === 'qa' ? p.qa?.issues[Number(i)] : p.review?.findings[Number(i)]; }).filter(Boolean);
        const parts = ['The human reviewed the result and requested changes.'];
        if (picked.length) parts.push(`Fix exactly these ${picked.length} item(s); other findings were deliberately skipped, do not touch them:\n\n${JSON.stringify(picked, null, 2)}`);
        if (response.comment?.trim()) parts.push(picked.length ? `Comment from the human:\n\n${response.comment.trim()}` : response.comment.trim());
        parts.push('Address this, keep the change minimal, then stop.');
        closePhase('succeeded', 'request_changes');
        goBack(backTarget(['implement']), parts.join('\n\n'), hilPhase?.type === 'hil' ? hilPhase.then_goto : undefined);
        break;
      }
      case 'pr_feedback': {
        const p = hil.payload as Extract<typeof hil.payload, { kind: 'pr_feedback' }>;
        // whatever the answer (fix all, fix some, skip), every comment the human was shown is handled: it never comes back
        this.markPrFeedbackSeen(task, p.comments.map((c) => c.id));
        if (response.decision === 'approve') {
          await this.ensureWorktree(task);
          // per comment: fix (default) or skip
          const picked = p.comments.filter((c) => response.comments?.[c.id] !== 'skip');
          // every comment skipped but guidance typed: the guidance alone still goes to the implementer, it is not dropped
          if (!picked.length && response.comment?.trim()) { goBack(backTarget(['implement']), `The human reviewed the pull request comments and left guidance. Address it, keep changes minimal, then stop.\n\n${response.comment.trim()}`); break; }
          if (!picked.length) { closePhase('skipped', 'skipped'); run.status = 'succeeded'; this.saveRun(run); this.setTaskStatus(task, 'pr_open'); return { done: true }; }
          const text = picked.map((c) => `- ${c.author}${c.path ? ` (${c.path}${c.line ? `:${c.line}` : ''})` : ''}: ${c.body}`).join('\n');
          goBack(backTarget(['implement']), `Reviewers left comments on the pull request. Address each one, keep changes minimal, then stop.\n\n${text}${response.comment ? `\n\nAdditional guidance: ${response.comment}` : ''}`);
        } else { // skip: stay idle with the PR open
          closePhase('skipped', 'skipped');
          run.status = 'succeeded'; this.saveRun(run);
          this.setTaskStatus(task, 'pr_open');
          return { done: true };
        }
        break;
      }
      case 'question': {
        const consumed = this.broker.resolve(hil.id, response);
        if (!consumed) {
          // phase was paused meanwhile: resume its session with the answers as text
          const p = hil.payload as Extract<typeof hil.payload, { kind: 'question' }>;
          const answers = [...Object.entries(response.answers ?? {}).map(([q, a]) => `Q: ${q}\nA: ${a}`), response.comment?.trim() ?? ''].filter(Boolean).join('\n\n');
          const target = phaseRun?.phaseName ?? spec.phases[run.cursor]?.name;
          if (target) goBack(target, `Answers to your questions:\n\n${answers || p.questions.map((q) => q.question).join('\n')}`);
        }
        task.updatedAt = nowIso(); store.updateTask(task);
        if (consumed) return { done: true }; // phase is still running; nothing else to do
        break;
      }
      case 'escalation': {
        const p = hil.payload as Extract<typeof hil.payload, { kind: 'escalation' }>;
        if (response.decision === 'retry') { /* same cursor, fresh attempt */ }
        else if (response.decision === 'resume') goBack(p.phaseName, response.comment ?? 'Continue from where you left off.');
        else if (response.decision === 'skip') run.cursor++;
        break;
      }
    }
    return { done: false };
  }

  /**
   * On demand (button / HTTP): send a finished task back to its implementer with a text, without going through GitHub.
   * The way out of a pull request is a comment, but sdlc never reads the comments of the account it works with;
   * and a task that finished without a PR has no way back at all. This is that way: same route as `pr_feedback`, no `gh`.
   */
  async requestChanges(taskId: string, text: string): Promise<{ phase: string }> {
    return this.withLock(taskId, async () => {
      const { store, events } = this.d;
      const task = store.getTask(taskId);
      if (!task) throw new HttpError(404, 'task not found');
      if (!['pr_open', 'succeeded'].includes(task.status)) throw new HttpError(409, `task is ${task.status}; changes can be requested only on a finished task (pr_open or succeeded)`);
      if (this.roleOfTask(taskId) === 'reviewer') throw new HttpError(409, 'this task has no implementing phase in its segment: it only reviews the pull request and has nobody to send changes to');
      if (store.openHilForTask(taskId).length) throw new HttpError(409, 'a human request is already open for this task; answer it instead');
      const message = text.trim();
      if (!message) throw new HttpError(400, 'the change request is empty');
      await this.ensureWorktree(task);   // the worktree may have been cleaned up after delivery

      const run = store.latestRunForTask(taskId)!;
      const { spec } = snapshot(run);
      const target = 'implement';   // the role check above is exactly "the segment runs implement" (roleOf), so it is there

      run.pendingResume = { phase: target, feedback: `The developer requested changes to this task (outside the pull request).\n\n${message}\n\nAddress this, keep the change minimal, then stop.` };
      run.returnTo = null;
      run.cursor = phaseIndex(spec, target);
      run.status = 'running';
      this.saveRun(run);
      this.setTaskStatus(task, 'running');
      task.updatedAt = nowIso(); store.updateTask(task);
      events.emit('task.updated', { task, change: `changes requested → ${target}` }, { taskId });
      void this.advance(taskId);
      return { phase: target };
    });
  }

  /** On demand (button / CLI): read new PR comments via gh and open a pr_feedback HIL. */
  async pollPrFeedback(taskId: string): Promise<{ new: number; hilId?: string; state?: string }> {
    return this.withLock(taskId, () => this.pollPrFeedbackInner(taskId));
  }
  private async pollPrFeedbackInner(taskId: string): Promise<{ new: number; hilId?: string; state?: string }> {
    const { store, events } = this.d;
    const task = store.getTask(taskId);
    if (!task) throw new HttpError(404, 'task not found');
    if (!task.prNumber) throw new HttpError(409, 'task has no pull request');
    if (task.status !== 'pr_open') throw new HttpError(409, `task is ${task.status}; PR feedback can be pulled only while the PR is open and the task idle`);
    if (store.openHilForTask(taskId).some((h) => h.kind === 'pr_feedback')) throw new HttpError(409, 'a pr_feedback request is already open');
    if (this.roleOfTask(taskId) === 'reviewer') throw new HttpError(409, 'this task only reviews the pull request; it re-reviews new commits and does not take review comments');
    const auth = await this.d.accounts.forRepo(task.repoPath);
    const fb = await this.d.github.prFeedback(task.repoPath, task.prNumber, auth);
    if (fb.state === 'MERGED') { await this.markMerged(task, auth); return { new: 0, state: fb.state }; }
    if (fb.state === 'CLOSED') { await this.closeFromGitHub(task); return { new: 0, state: fb.state }; }
    this.migratePrFeedbackCursor(task, fb.comments);
    // by id, not by position: GitHub's order shifts (inline comments of a pending review predate the review, deletions)
    const seen = new Set(task.prFeedbackSeen);
    const unseen = fb.comments.filter((c) => !seen.has(c.id));
    // the body of an APPROVED review is a sign-off, not a request for changes; inline comments inside it carry
    // `inline:*` ids and no reviewState, so they still count
    const isApprovedReviewBody = (c: PrComment) => c.id.startsWith('review:') && c.reviewState === 'APPROVED';
    const all = unseen.filter((c) => c.body.trim() && !isApprovedReviewBody(c));
    const me = auth.user;   // the account sdlc posts with for this repo: its own comments (QA report, "addressed" notes) are never feedback
    const others = me ? all.filter((c) => c.author !== me) : all;
    const fresh = this.d.config.pr_feedback_from === 'anyone' ? others : others.filter((c) => !c.association || TRUSTED_ASSOCIATIONS.has(c.association));
    if (others.length !== fresh.length) events.emit('engine.warning', { taskId, message: `pr feedback: ignored ${others.length - fresh.length} comment(s) from non-collaborators (pr_feedback_from: collaborators)` }, { taskId });
    // what is not feedback (empty, APPROVED review bodies, sdlc's own, non-collaborators) is settled now, so it is neither counted nor warned about again
    const freshIds = new Set(fresh.map((c) => c.id));
    const dropped = unseen.filter((c) => !freshIds.has(c.id)).map((c) => c.id);
    if (dropped.length) this.markPrFeedbackSeen(task, dropped);
    if (!fresh.length) return { new: 0, state: fb.state };
    const hil = newHilRequest({ taskId, phaseRunId: null, kind: 'pr_feedback', title: task.title, summary: `${fresh.length} new comment(s) on the PR`,
      payload: { kind: 'pr_feedback', prUrl: task.prUrl ?? '', comments: fresh.map((c) => ({ id: c.id, author: c.author, body: c.body, path: c.path, line: c.line, url: c.url, reviewState: c.reviewState })) } });
    store.insertHil(hil);
    events.emit('hil.requested', { hil }, { taskId });
    const run = store.latestRunForTask(taskId)!;
    run.status = 'waiting_hil'; this.saveRun(run);
    this.setTaskStatus(task, 'waiting_hil');
    return { new: fresh.length, hilId: hil.id, state: fb.state };
  }

  /** Adds comment ids to the task's handled set (deduplicated) and saves the task. */
  private markPrFeedbackSeen(task: Task, ids: string[]): void {
    const seen = new Set(task.prFeedbackSeen ?? []);
    const before = seen.size;
    for (const id of ids) seen.add(id);
    if (seen.size === before) return;
    task.prFeedbackSeen = [...seen];
    task.updatedAt = nowIso(); this.d.store.updateTask(task);
  }

  /**
   * A task from before `prFeedbackSeen` remembers handled feedback as a positional cursor (the last comment id handled).
   * On its first poll that becomes part of the seen set: every comment up to and including the cursor. If the cursor's
   * comment is gone, there is no telling what came after it, so everything there is now counts as handled (a warning
   * says so) rather than flooding the human with the PR's whole history. The cursor is cleared and never written again.
   * Runs whenever a cursor is still set, even if the seen set is not empty: a request open at upgrade time and answered
   * after it already fills the set with its own comments, and those up to the cursor must still count as handled.
   */
  private migratePrFeedbackCursor(task: Task, comments: PrComment[]): void {
    const cursor = task.prFeedbackCursor;
    if (!cursor) return;
    const idx = comments.findIndex((c) => c.id === cursor);
    const ids = (idx >= 0 ? comments.slice(0, idx + 1) : comments).map((c) => c.id);
    if (idx < 0) this.d.events.emit('engine.warning', { taskId: task.id, message: `pr feedback: legacy cursor ${cursor} not found; marked ${ids.length} existing comment(s) as seen` }, { taskId: task.id });
    task.prFeedbackSeen = [...new Set([...(task.prFeedbackSeen ?? []), ...ids])];
    task.prFeedbackCursor = null;
    task.updatedAt = nowIso(); this.d.store.updateTask(task);
  }

  roleOfTask(taskId: string): TaskRole {
    const run = this.d.store.latestRunForTask(taskId);
    if (!run) return 'author';
    const { spec, seg } = snapshot(run);
    return roleOf(spec, seg);
  }

  /** The pull request under review got new commits: bring the worktree to its head and run the task's segment again. */
  private async rereview(task: Task, headSha: string, auth: RepoAuth): Promise<void> {
    await this.fetchPrHead(task, headSha, auth);
    this.startRereview(task, headSha);
  }

  /**
   * Bring the worktree to the head of the pull request. This is the part that can fail (no remote access, bad git
   * credentials, or the head branch renamed on GitHub, where `fetchBranch` simply finds nothing), so callers do it
   * before they change any state: it either leaves the worktree holding that head, or throws having changed nothing.
   */
  private async fetchPrHead(task: Task, headSha: string, auth: RepoAuth): Promise<void> {
    await this.ensureWorktree(task);
    const remote = task.baseRemote ?? (await defaultRemote(task.repoPath));
    if (remote && (await fetchBranch(task.repoPath, remote, task.branch, auth))) {
      // a reviewer never commits, so the local branch simply follows the remote one (also after a force-push)
      await git(task.worktreePath, ['reset', '--hard', '--quiet', `refs/remotes/${remote}/${task.branch}`]);
    }
    // a pass on a worktree that never got there would review other code than the pull request has, and the head
    // recorded as reviewed would be one nothing looked at: the next sync would see it move again, endlessly
    if (!(await isAncestor(task.worktreePath, headSha, 'HEAD').catch(() => false))) {
      throw new Error(`${task.branch} in the worktree did not reach the pull request head ${headSha.slice(0, 7)}: is it still the head branch of PR #${task.prNumber} on ${remote ?? 'the remote'}?`);
    }
  }

  /** Run the task's segment again on the head the worktree is now at. Nothing here awaits: callers rely on that. */
  private startRereview(task: Task, headSha: string): void {
    const { store } = this.d;
    const run = store.latestRunForTask(task.id)!;
    const { seg } = snapshot(run);
    const fresh = store.getTask(task.id)!;
    fresh.prHeadSha = headSha; fresh.updatedAt = nowIso(); store.updateTask(fresh);
    run.cursor = seg.fromIdx; run.pendingResume = null; run.returnTo = null; run.status = 'running'; this.saveRun(run);
    this.setTaskStatus(fresh, 'running');
    void this.advance(task.id);
  }

  /** Text for `{{recheck.note?}}`: on a repeat pass of a checking phase, narrow it to what changed since its previous pass. */
  private recheckNote(run: PipelineRun, phaseName: string, head: string | null): string {
    if (this.d.config.recheck_scope !== 'delta' || !head) return '';
    const prev = this.d.store.phaseRunsForRun(run.id).filter((p) => p.phaseName === phaseName && p.headSha && (p.status === 'succeeded' || p.status === 'failed')).at(-1);
    if (!prev?.headSha || prev.headSha === head) return '';
    // that pass did not cover everything (some of its subagents did not finish), so this one cannot lean on it
    if ((prev.structuredOutput as WithUnfinishedSubagents | null)?.unfinished_subagents?.length) return '';
    const found = prev.structuredOutput ? `\n\nWhat you reported on that pass:\n\n${JSON.stringify(prev.structuredOutput, null, 2)}` : '';
    return `## Repeat pass: check only what changed

You already went over this branch at commit \`${prev.headSha.slice(0, 12)}\`. Since then it changed: \`git diff ${prev.headSha}..HEAD\`.

- First confirm that what you reported on that pass is really resolved.
- Then look only at what that diff changes and at what it can affect (callers, shared state, related tests). Do not go over the rest of the branch again, it was already covered.
- If you run the project's test suite, run all of it: that is cheap and catches regressions. Narrow your investigation and any new tests, not the suite.
- Report only what is wrong now.${found}`;
  }

  private escalate(task: Task, run: PipelineRun, pr: PhaseRun, error: string) {
    const hil = newHilRequest({ taskId: task.id, phaseRunId: pr.id, kind: 'escalation', title: task.title, summary: `${pr.phaseName} failed: ${error.slice(0, 160)}`,
      payload: { kind: 'escalation', phaseName: pr.phaseName, error, resultSubtype: pr.resultSubtype } });
    this.d.store.insertHil(hil);
    this.d.events.emit('hil.requested', { hil }, { taskId: task.id, phaseRunId: pr.id });
    run.status = 'waiting_hil'; this.saveRun(run);
    this.setTaskStatus(task, 'waiting_hil');
  }

  /** canUseTool bridge: AskUserQuestion → HIL question; anything else that reaches the prompt is denied. */
  private makeCanUseTool(task: Task, pr: PhaseRun): CanUseTool {
    return async (toolName, input) => {
      if (toolName !== 'AskUserQuestion') {
        return { behavior: 'deny', message: `sdlc: ${toolName} is not pre-approved for this phase; proceed without it or explain what you need in your final message.` };
      }
      const questions = ((input as { questions?: AskUserQuestionItem[] }).questions ?? []);
      const hil = newHilRequest({ taskId: task.id, phaseRunId: pr.id, kind: 'question', title: task.title, summary: questions.map((q) => q.question).join(' / ').slice(0, 200), payload: { kind: 'question', questions } });
      this.d.store.insertHil(hil);
      pr.status = 'waiting_hil'; this.d.store.updatePhaseRun(pr);
      this.setTaskStatus(this.d.store.getTask(task.id)!, 'waiting_hil');
      this.d.events.emit('hil.requested', { hil }, { taskId: task.id, phaseRunId: pr.id });
      try {
        const resp = await this.broker.wait(hil.id, parseDuration(this.d.config.question_timeout), () => { void this.pause(task.id, 'question timeout'); });
        pr.status = 'running'; this.d.store.updatePhaseRun(pr);
        this.setTaskStatus(this.d.store.getTask(task.id)!, 'running');
        return { behavior: 'allow', updatedInput: { questions, answers: resp.answers ?? {}, ...(resp.comment ? { response: resp.comment } : {}) } };
      } catch (e) {
        return { behavior: 'deny', message: `sdlc: no answer (${e instanceof Error ? e.message : String(e)}). Proceed with your best assumption.` };
      }
    };
  }

  // ------------------------------------------------------------------ controls
  async pause(taskId: string, reason = 'paused by user'): Promise<void> {
    const task = this.d.store.getTask(taskId);
    if (!task) throw new HttpError(404, 'task not found');
    if (task.status !== 'running' && task.status !== 'waiting_hil') throw new HttpError(409, `cannot pause task in status ${task.status}`);
    const h = this.handles.get(taskId);
    if (h) {
      this.pauseFlags.add(taskId);
      const fallback = setTimeout(() => h.abort(), 30_000);
      try { await h.interrupt(); } catch { h.abort(); } finally { clearTimeout(fallback); }
    } else {
      const run = this.d.store.latestRunForTask(taskId);
      if (run) { run.status = 'paused'; this.saveRun(run); }
      this.setTaskStatus(task, 'paused');
    }
    void reason;
  }

  async resume(taskId: string, guidance?: string): Promise<void> {
    const { store } = this.d;
    const task = store.getTask(taskId);
    const run = task && store.latestRunForTask(taskId);
    if (!task || !run) throw new HttpError(404, 'task not found');
    if (run.status !== 'paused') throw new HttpError(409, `task is ${task.status}, not paused`);
    const phase = snapshot(run).spec.phases[run.cursor];
    const openHil = store.openHilForTask(taskId);
    if (openHil.length && phase?.type === 'hil') { run.status = 'waiting_hil'; this.saveRun(run); this.setTaskStatus(task, 'waiting_hil'); return; }
    if (phase && phase.type === 'claude') {
      const paused = store.latestPhaseRun(run.id, phase.name, ['paused']);
      run.pendingResume = { phase: phase.name, feedback: guidance ?? (paused?.sessionId ? 'You were interrupted. Continue the task from where you left off.' : '') };
      if (!run.pendingResume.feedback) run.pendingResume = null;
    }
    run.status = 'running'; this.saveRun(run);
    this.setTaskStatus(task, 'running');
    void this.advance(taskId);
  }

  /**
   * Bring a `failed` task back at the phase it stopped on: a fresh attempt, or (`resume`) the same Claude session continued
   * with optional guidance; either way with the limits and settings as they are now. The worktree has to still be there.
   */
  async retry(taskId: string, opts: { resume?: boolean; guidance?: string } = {}): Promise<void> {
    await this.withLock(taskId, async () => {
      const { store } = this.d;
      const task = store.getTask(taskId);
      const run = task && store.latestRunForTask(taskId);
      if (!task || !run) throw new HttpError(404, 'task not found');
      if (task.status !== 'failed') throw new HttpError(409, `task is ${task.status}; only a failed task can be retried`);
      const phase = snapshot(run).spec.phases[run.cursor];
      if (!phase) throw new HttpError(409, 'the run has no phase to retry');
      if (!fs.existsSync(task.worktreePath)) throw new HttpError(409, `the worktree ${task.worktreePath} is gone`);
      run.pendingResume = opts.resume ? { phase: phase.name, feedback: opts.guidance?.trim() || 'You were stopped before you finished. Continue the task from where you left off.' } : null;
      run.returnTo = null; run.status = 'running'; this.saveRun(run);
      this.setTaskStatus(task, 'running');
    });
    void this.advance(taskId);
  }

  async abort(taskId: string, reason = 'aborted by user'): Promise<void> {
    const { store } = this.d;
    const task = store.getTask(taskId);
    const run = task && store.latestRunForTask(taskId);
    if (!task || !run) throw new HttpError(404, 'task not found');
    if (['succeeded', 'merged', 'closed', 'failed', 'aborted'].includes(task.status)) throw new HttpError(409, `task already ${task.status}`);
    this.abortFlags.add(taskId);
    this.cancelOpenHils(taskId, reason);
    const h = this.handles.get(taskId);
    if (h) { h.abort(); await (this.chains.get(taskId) ?? Promise.resolve()).catch(() => {}); }
    else this.finishTask(task, run, 'aborted');
  }

  inject(taskId: string, text: string): { deliveredTo: 'session' | 'queued' } {
    const h = this.handles.get(taskId);
    if (h) { h.inject(text); return { deliveredTo: 'session' }; }
    const q = this.pendingInject.get(taskId) ?? [];
    q.push(text); this.pendingInject.set(taskId, q);
    return { deliveredTo: 'queued' };
  }

  /** After a restart: running phases become paused; optionally auto-resume. */
  async recover(): Promise<void> {
    const { store, events, config } = this.d;
    for (const pr of store.phaseRunsByStatus('running')) {
      pr.status = 'paused'; pr.endedAt = nowIso(); store.updatePhaseRun(pr);
      events.emit('phase.paused', { phaseRun: pr, reason: 'engine restart' }, { taskId: pr.taskId, phaseRunId: pr.id });
      const run = store.latestRunForTask(pr.taskId);
      const task = store.getTask(pr.taskId);
      if (run && task) { run.status = 'paused'; this.saveRun(run); this.setTaskStatus(task, 'paused'); if (config.auto_resume_on_restart) await this.resume(task.id).catch(() => {}); }
    }
    for (const pr of store.phaseRunsByStatus('waiting_hil')) {
      // a question HIL whose waiter died with the process: keep the request, park the phase
      if (pr.phaseType === 'claude') { pr.status = 'paused'; store.updatePhaseRun(pr); const run = store.latestRunForTask(pr.taskId); const t = store.getTask(pr.taskId); if (run && t && run.status !== 'waiting_hil') { run.status = 'paused'; this.saveRun(run); this.setTaskStatus(t, 'paused'); } }
    }
    for (const t of store.listTasks(['running'])) {
      const run = store.latestRunForTask(t.id);
      if (run?.status === 'running') void this.advance(t.id);
    }
  }

  /** Worktrees are removed by the cleanup policy; a PR feedback round needs it back. */
  private async ensureWorktree(task: Task): Promise<void> {
    if (fs.existsSync(path.join(task.worktreePath, '.git'))) return;
    const repoConfig = loadRepoConfig(task.repoPath);
    await recreateWorktree({ repo: task.repoPath, worktreePath: task.worktreePath, branch: task.branch, remote: task.baseRemote ?? (await defaultRemote(task.repoPath)), copyUntracked: repoConfig.copy_untracked, auth: await this.d.accounts.forRepo(task.repoPath) });
    await runSetup(repoConfig, task.worktreePath, this.fileEnvFor(task), this.d.config.env_allow);
    this.d.events.emit('task.worktree', { taskId: task.id, action: 'recreated' }, { taskId: task.id });
  }

  // ------------------------------------------------------------------ helpers
  /** Env variables for the repository's configured files; one that is gone from disk warns instead of failing. */
  private fileEnvFor(task: Task): Record<string, string> {
    const { env, missing } = repoFileEnv(this.d.config, task.repoPath);
    for (const f of missing) this.d.events.emit('engine.warning', { taskId: task.id, message: missingFileWarning(f) }, { taskId: task.id });
    return env;
  }
  private newPhaseRun(run: PipelineRun, task: Task, phase: PhaseSpec): PhaseRun {
    return { id: newId('p'), runId: run.id, taskId: task.id, phaseName: phase.name, phaseType: phase.type, attempt: this.d.store.countAttempts(run.id, phase.name) + 1,
      status: 'pending', sessionId: null, resumedFromSessionId: null, costUsd: 0, numTurns: 0, resultText: null, structuredOutput: null, resultSubtype: null,
      error: null, transcriptPath: null, artifacts: {}, startedAt: null, endedAt: null, headSha: null };
  }
  private saveRun(run: PipelineRun) { run.updatedAt = nowIso(); this.d.store.updateRun(run); }
  private setTaskStatus(task: Task, status: TaskStatus) {
    const fresh = this.d.store.getTask(task.id) ?? task;
    if (fresh.status === status) return;
    const from = fresh.status; fresh.status = status; fresh.updatedAt = nowIso();
    this.d.store.updateTask(fresh);
    task.status = status;
    this.d.events.emit('task.status', { task: fresh, from, to: status }, { taskId: task.id });
    // the compose stacks a phase started in the worktree; found by label, so whatever the cleanup policy or the worktree
    if (DOCKER_STOP_STATUSES.includes(status)) this.trackDocker(this.stopDockerStacks(fresh));
  }

  // ------------------------------------------------------------------ docker compose stacks
  private dockerJobs = new Set<Promise<void>>();
  private trackDocker(p: Promise<void>): void {
    const q = p.catch(() => {}).finally(() => { this.dockerJobs.delete(q); });
    this.dockerJobs.add(q);
  }
  /** Wait for the background docker stops started so far. Used by tests. */
  async dockerSettled(): Promise<void> { while (this.dockerJobs.size) await Promise.all([...this.dockerJobs]); }

  /** Stop and remove the task's compose containers (volumes kept). Errors become one `engine.warning`; the task status is never touched. */
  private async stopDockerStacks(task: Task): Promise<void> {
    const { events } = this.d;
    try {
      const r = await stopWorktreeStacks(this.d.docker, task.worktreePath);
      if (r.stopped > 0) events.emit('task.docker', { taskId: task.id, stopped: r.stopped, projects: r.projects }, { taskId: task.id });
    } catch (e) {
      events.emit('engine.warning', { taskId: task.id, message: `docker: ${msg(e)}` }, { taskId: task.id });
    }
  }

  /**
   * One pass at server start: the compose containers of tasks that already ended (merged, closed, aborted, failed),
   * e.g. stopped by nothing because they ended before this feature or while the server was down. A container goes to
   * the task with the longest worktree path that contains its compose working dir; containers of no task, or of a task
   * still active / `pr_open` / `succeeded`, are left alone.
   */
  async sweepDockerStacks(): Promise<void> {
    const { events, store } = this.d;
    let all: ComposeContainer[];
    try { all = await listComposeContainers(this.d.docker); }
    catch (e) { events.emit('engine.warning', { message: `docker sweep: ${msg(e)}` }); return; }
    if (!all.length) return;
    const byPath = new Map<string, Task>();
    for (const t of store.listTasks()) if (t.worktreePath) byPath.set(normWorktree(t.worktreePath), t);
    const perTask = new Map<string, { task: Task; cs: ComposeContainer[] }>();
    for (const c of all) {
      const owner = ownerOf(c.workingDir, byPath.keys());
      const task = owner ? byPath.get(owner) : undefined;
      if (!task || !DOCKER_STOP_STATUSES.includes(task.status)) continue;
      const g = perTask.get(task.id) ?? { task, cs: [] };
      g.cs.push(c); perTask.set(task.id, g);
    }
    const errors: string[] = [];
    for (const { task, cs } of perTask.values()) {
      try {
        const r = await stopContainers(this.d.docker, cs);
        if (r.stopped > 0) events.emit('task.docker', { taskId: task.id, stopped: r.stopped, projects: r.projects }, { taskId: task.id });
      } catch (e) { errors.push(`${task.id}: ${msg(e)}`); }
    }
    if (errors.length) events.emit('engine.warning', { message: `docker sweep: ${errors.join('; ')}` });
  }
  private finishTask(task: Task, run: PipelineRun, status: 'succeeded' | 'failed' | 'aborted') {
    run.status = status; this.saveRun(run);
    this.abortFlags.delete(task.id); this.pauseFlags.delete(task.id); this.pendingInject.delete(task.id);
    const final: TaskStatus = status === 'succeeded' && task.prUrl ? 'pr_open' : status;
    this.setTaskStatus(task, final);
    // only an aborted task loses its worktree here (see `cleanup`); `pr_open` keeps it for PR feedback rounds
    void this.cleanup(task, final);
  }
  /**
   * Automatic worktree removal when a task's pipeline ends. Policy `never` (default): nothing is removed
   * automatically; worktrees go through `removeTaskWorktree` (UI button / `sdlc cleanup`), Land or Close.
   * `on_pr` and `on_approve` are synonyms (`on_approve` is legacy): the worktree is removed after Abort here, and
   * after a merge (`cleanupDelivered`) and a PR closed on GitHub (`closeFromGitHub`) — those two run whatever the
   * policy. A task that ends `pr_open`, `succeeded` (ready to land) or `failed` keeps its worktree: the untracked
   * `.sdlc/plan.md` lives there, and PR feedback rounds, Land and retries need it.
   */
  private async cleanup(task: Task, final: TaskStatus) {
    const policy = this.d.config.cleanup;
    // the single switch for which final statuses are auto-cleaned (`succeeded` is kept until the owner decides)
    const autoCleanupOnFinish = (s: TaskStatus) => s === 'aborted';
    if (policy === 'never' || !autoCleanupOnFinish(final)) return;
    try { await this.dropWorktree(task, final === 'aborted'); }
    catch (e) { this.d.events.emit('engine.warning', { taskId: task.id, message: `cleanup failed: ${e instanceof Error ? e.message : String(e)}` }, { taskId: task.id }); }
  }

  /** Explicit worktree removal (UI button / `sdlc cleanup`). The branch is kept; a PR feedback round re-creates the worktree. */
  async removeTaskWorktree(taskId: string): Promise<{ removed: boolean }> {
    const task = this.d.store.getTask(taskId);
    if (!task) throw new HttpError(404, 'task not found');
    if (!['succeeded', 'merged', 'closed', 'failed', 'aborted', 'pr_open'].includes(task.status)) throw new HttpError(409, `task is ${task.status}; the worktree can be removed only when the task is idle`);
    return this.dropWorktree(task, task.status === 'aborted');
  }

  private async dropWorktree(task: Task, deleteEmptyBranch: boolean): Promise<{ removed: boolean }> {
    const baseRef = task.baseRemote ? `${task.baseRemote}/${task.baseBranch}` : task.baseBranch;
    const r = await removeWorktree(task.repoPath, task.worktreePath, task.branch, { deleteBranchIfEmpty: deleteEmptyBranch ? baseRef : undefined });
    if (r.removed) this.d.events.emit('task.worktree', { taskId: task.id, action: 'removed', branchDeleted: r.branchDeleted }, { taskId: task.id });
    return { removed: r.removed };
  }
}

async function runSetup(repoConfig: RepoConfig, cwd: string, fileEnv: Record<string, string> = {}, envAllow: string[] = []): Promise<void> {
  if (!repoConfig.setup_command) return;
  try {
    // the same environment a phase gets: login shell, then the service's own, then the repository's files
    await execFileP('sh', ['-c', repoConfig.setup_command], { cwd, timeout: repoConfig.setup_timeout_sec * 1000, maxBuffer: 16 * 1024 * 1024, env: filteredEnv(fileEnv, envAllow) as NodeJS.ProcessEnv });
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    throw new HttpError(500, `setup_command failed in worktree: ${(err.stderr || err.message).slice(0, 2000)}`);
  }
}

export class HttpError extends Error { constructor(public status: number, message: string, public extra: Record<string, unknown> = {}) { super(message); } }
/** The pull request already belongs to a task that is not over. Its own class so a caller (automations) can tell it from other refusals without reading the message. */
export class PrAttachedError extends HttpError { constructor(prNumber: number) { super(409, `PR #${prNumber} is already attached to a task`); } }

export function snapshot(run: PipelineRun): { spec: PipelineSpec; loaded: LoadedPipeline; seg: { fromIdx: number; toIdx: number } } {
  const s = run.pipelineSnapshot as { spec: unknown; baseDir: string; filePath: string; from?: string; to?: string };
  const spec = PipelineSchema.parse(s.spec);
  return { spec, loaded: { spec, baseDir: s.baseDir, filePath: s.filePath }, seg: segmentOf(spec, s.from, s.to) };
}

/** What to do instead, when a comment is refused for a decision that does not deliver it. */
const COMMENT_INSTEAD: Record<HilRequest['kind'], string> = {
  refine_prompt: 'approve to append it to the task prompt, or clear the comment',
  approve_plan: 'approve or request changes to pass it on, or clear the comment',
  approve_result: 'mark items fix or request changes to send it to the implementer, or clear the comment',
  pr_feedback: 'approve to send it to the implementer with the comments, or clear the comment',
  question: 'answer to pass it on, or clear the comment',
  escalation: 'use resume to pass it to the phase, or clear the comment',
};

/** The section an approval comment becomes at the end of the plan. */
function humanAdditions(comment: string): string {
  return `${HUMAN_ADDITIONS_HEADING}\n\nThe human approved the plan with these additions; they take precedence over the plan where they conflict:\n\n${comment.trim()}\n`;
}

function latestArtifact(store: Store, runId: string, name: string): string | null {
  for (const pr of store.phaseRunsForRun(runId).reverse()) if (pr.artifacts[name]) return pr.artifacts[name]!;
  return null;
}

function isSoftFailure(phase: PhaseSpec): boolean { return phase.type === 'claude' && !!phase.fail_if; }

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const taskLabel = (t: Task) => `"${t.title}" (${t.id})`;
async function defaultRemote(repo: string): Promise<string | null> { const rs = await remotes(repo).catch(() => [] as string[]); return rs.includes('origin') ? 'origin' : rs[0] ?? null; }

export function namingPrompt(text: string): string {
  // the title is the pull request title too, so it is English whatever language the task is written in
  return `Name this development task. Reply with one line of JSON and nothing else: {"title": "...", "branch": "..."}
- title: at most 60 characters, imperative mood, written in English whatever language the task text is in, no trailing period.
- branch: 2 to 5 English words, lowercase, hyphen-separated, no ids or punctuation.

Task:
${text.slice(0, 3000)}`;
}

export function parseNaming(raw: string): { title?: string; branch?: string } {
  const m = /\{[\s\S]*\}/.exec(raw);
  if (m) {
    try {
      const j = JSON.parse(m[0]) as { title?: unknown; branch?: unknown };
      let title = typeof j.title === 'string' ? j.title.trim().replace(/[.。]+$/, '') : undefined;
      if (title && title.length > 60) title = title.slice(0, 59).replace(/\s+\S*$/, '') + '…';
      return { title: title || undefined, branch: typeof j.branch === 'string' && j.branch.trim() ? j.branch.trim() : undefined };
    } catch { /* fall through */ }
  }
  const line = raw.trim().split('\n').pop()?.trim();
  return line && /^[a-z0-9-]+$/.test(line) ? { branch: line } : {};
}

/** The branch still carries nothing but the task id (and its issue key): naming or refine may rename it. */
function isUnnamedBranch(task: Task): boolean {
  return task.branch === branchNameFor('', task.id, task.jiraKey) || task.branch === branchNameFor('', task.id, null);
}

export function titleFrom(prompt: string): string {
  const first = (prompt.trim().split('\n').find((l) => l.trim()) ?? 'task').replace(/^#+\s*/, '');
  const sentence = first.split(/(?<=[.!?])\s/)[0] ?? first;
  return sentence.length > 60 ? sentence.slice(0, 57).replace(/\s+\S*$/, '') + '…' : sentence;
}

export type { RepoConfig };

/** Feedback for an on_fail loop. A phase that failed without the output the template quotes (a crash, a cap) still loops, with its error. */
function loopFeedback(tpl: string | undefined, ctx: Record<string, unknown>, phaseName: string, error: string): string {
  if (!tpl) return `Phase ${phaseName} failed: ${error}`;
  try { return renderTemplate(tpl, ctx); }
  catch { return `Phase ${phaseName} failed without a usable report: ${error}`; }
}
