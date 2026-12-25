import type { ArchivedTaskListResponse, ClaudeQuota, EffortLevel, HilRequest, HilResponse, ModelOverrides, PhaseRun, PipelineRun, Task, TaskListResponse, TaskRole, TaskSummary, TranslateLang, WithEventCut } from '@sdlc/shared';

export class ApiError extends Error { constructor(public status: number, message: string, public body: unknown) { super(message); } }

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(`/api${path}`, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(r.status, (j as { error?: string }).error ?? r.statusText, j);
  return j as T;
}
const text = async (path: string) => { const r = await fetch(`/api${path}`); if (!r.ok) throw new ApiError(r.status, r.statusText, null); return r.text(); };

/** A task list row: the narrow summary the server sends, never a full Task (no prompts). */
export type TaskRow = TaskSummary;
export type HilRow = HilRequest & { task: { id: string; title: string; status: string; jiraUrl: string | null; branchUrl: string | null; prUrl: string | null; prNumber: number | null; prAuthor: string | null } };
export interface BaseChainItem { branch: string; taskId?: string; title?: string; status?: string }
export interface TaskChild { id: string; title: string; status: string; branch: string; prUrl: string | null; prNumber: number | null; prAuthor: string | null }
export interface TaskDetail { task: Task; run: PipelineRun | null; segment: { from: string; to: string } | null; role: TaskRole | null; phaseRuns: PhaseRun[]; openHil: HilRequest[]; worktreeExists: boolean; baseChain: BaseChainItem[]; children: TaskChild[]; jiraUrl: string | null; branchUrl: string | null; /** Name of the automation rule that started this task, if one did. */ automation: string | null }
export interface GhAccount { login: string; active: boolean }
export interface RepoSettings { name: string; path: string; ghUser: string | null; jiraUrl: string | null }
export interface RegisteredRepo { name: string; path: string; ghUser: string | null; exists: boolean }
export interface GhRepoRow { slug: string; description: string; isFork: boolean; isPrivate: boolean; pushedAt: string | null; defaultBranch: string; canPush: boolean; cloned: boolean }
/** What the server tells the UI about a per-repository file: never its contents. */
export interface RepoFileMeta { env: string; filename: string; size: number | null; mtime: string | null; missing: boolean }
export interface SyncResult { checked: number; changes: { taskId: string; title: string; change: string }[]; errors: string[] }
export interface ModelsConfig { default?: string; effort?: EffortLevel; phases: Record<string, { model?: string; effort?: EffortLevel }> }
export interface Config { publicUrl: string; repos: { name: string; path: string; ghUser: string | null; jiraUrl: string | null; files: RepoFileMeta[] }[]; reposDir: string; prSyncInterval: string; defaultPipeline: string; maxParallelTasks: number; maxLoops: number; recheckScope: 'delta' | 'full'; prFeedbackFrom: 'collaborators' | 'anyone'; taskBudgetUsd: number | 'off'; limits: { phases: 'pipeline' | 'off' }; mergeMethod: 'merge' | 'squash' | 'rebase'; cleanup: string; models: ModelsConfig; telegram: { enabled: boolean; configured: boolean; chatId: string | null } }
export type ConfigPatch = Partial<Pick<Config, 'limits' | 'mergeMethod' | 'cleanup' | 'models'>> & { default_pipeline?: string; max_parallel_tasks?: number; task_budget_usd?: number | 'off'; merge_method?: string };
/** An automation rule, in the config format: open pull requests by `where.authors` in `repos` get a task with `do.pipeline`. */
export interface Automation { name: string; enabled: boolean; on: 'pr_open'; repos: string[]; where: { authors: string[]; draft: boolean; base: string[] }; do: { pipeline: string; review_mode: 'conceptual' | 'line'; auto_answer_review: boolean }; limit: { per_tick: number } }
/** `ledgerCount`: how many tasks the rule has started so far. */
export type AutomationRow = Automation & { ledgerCount: number };
/** One firing of a rule; `task` is null when the task no longer exists. */
export interface LedgerEntry { eventKey: string; taskId: string; createdAt: string; task: { title: string; status: string } | null }
export interface ModelChoice { value: string; displayName: string; description?: string }
export interface PipelineInfo { name: string; description?: string; segment?: { from?: string; to?: string }; needsPr?: boolean; phases: { name: string; type: string; hil?: string }[] }

export const api = {
  config: () => req<Config>('GET', '/config'),
  updateConfig: (b: Record<string, unknown>) => req<Config>('PUT', '/config', b),
  models: () => req<{ models: ModelChoice[]; error?: string }>('GET', '/models'),
  quota: () => req<{ quota: ClaudeQuota | null }>('GET', '/quota'),
  land: (id: string, method?: string) => req<{ method: string; via: string; notes: string[] }>('POST', `/tasks/${id}/land`, method ? { method } : {}),
  createPr: (id: string, b: { title?: string; draft?: boolean }) => req<Task>('POST', `/tasks/${id}/pr`, b),
  closeTask: (id: string, b: { deleteBranch?: boolean; closePr?: boolean }) => req<Task>('POST', `/tasks/${id}/close`, b),
  sync: () => req<SyncResult>('POST', '/tasks/sync'),
  ghAccounts: () => req<{ accounts: GhAccount[]; error?: string }>('GET', '/gh/accounts'),
  setRepoAccount: (name: string, ghUser: string | null) => req<RepoSettings>('PUT', `/repos/${encodeURIComponent(name)}`, { gh_user: ghUser }),
  /** Jira base URL of a repository (`https://company.atlassian.net`); empty clears it, and with it the issue links. */
  setRepoJira: (name: string, jiraUrl: string | null) => req<RepoSettings>('PUT', `/repos/${encodeURIComponent(name)}`, { jira_url: jiraUrl }),
  githubBranches: (slug: string, account: string | null) => req<{ branches: { remote: string | null; branch: string }[] }>('GET', `/repos/github/branches?slug=${encodeURIComponent(slug)}${account ? `&account=${encodeURIComponent(account)}` : ''}`),
  taskModels: (id: string, modelOverrides: ModelOverrides | null) => req<Task>('PUT', `/tasks/${id}/models`, { modelOverrides }),
  pipelines: () => req<{ pipelines: PipelineInfo[] }>('GET', '/pipelines'),
  automations: () => req<{ automations: AutomationRow[] }>('GET', '/automations'),
  createAutomation: (rule: Automation) => req<AutomationRow>('POST', '/automations', rule),
  /** Replaces every field but the name (the ledger is keyed by it); also what the on/off toggle sends. */
  updateAutomation: (name: string, rule: Omit<Automation, 'name'>) => req<AutomationRow>('PUT', `/automations/${encodeURIComponent(name)}`, rule),
  deleteAutomation: (name: string) => req<{ ok: boolean }>('DELETE', `/automations/${encodeURIComponent(name)}`),
  automationLedger: (name: string) => req<{ entries: LedgerEntry[] }>('GET', `/automations/${encodeURIComponent(name)}/ledger`),
  /** Every task but the archived ones (old merged/closed/aborted); `archivedCount` says how many those are. `eventId`: the snapshot cut, apply only events with a larger id over this list. */
  tasks: (status?: string) => req<TaskListResponse>('GET', `/tasks${status ? `?status=${status}` : ''}`),
  /** One page of archived tasks, newest first; pass the previous page's `nextCursor` as `before`. */
  archivedTasks: (before?: string | null, limit = 50) => req<ArchivedTaskListResponse>('GET', `/tasks?archived=1&limit=${limit}${before ? `&before=${encodeURIComponent(before)}` : ''}`),
  task: (id: string) => req<TaskDetail>('GET', `/tasks/${id}`),
  createTask: (b: { prompt?: string; repoPath: string; pipeline?: string; baseRemote?: string | null; baseBranch?: string; reviewMode?: string; approveOnClean?: boolean; branch?: string; prNumber?: number; startAt?: string; stopAfter?: string; modelOverrides?: ModelOverrides | null }) => req<Task>('POST', '/tasks', b),
  control: (id: string, action: 'pause' | 'resume' | 'abort' | 'retry', body?: unknown) => req<Task>('POST', `/tasks/${id}/${action}`, body),
  inject: (id: string, t: string) => req<{ deliveredTo: string }>('POST', `/tasks/${id}/inject`, { text: t }),
  worktreeRemove: (id: string) => req<{ removed: boolean }>('POST', `/tasks/${id}/worktree/remove`),
  prPoll: (id: string) => req<{ new: number; hilId?: string; state?: string }>('POST', `/tasks/${id}/pr/poll`),
  /** Send a finished task back to its implementer with a text, without going through the pull request. */
  requestChanges: (id: string, text: string) => req<{ phase: string }>('POST', `/tasks/${id}/request-changes`, { text }),
  diff: (id: string) => req<{ stat: string; patch: string; commits: string[]; missing?: boolean }>('GET', `/tasks/${id}/diff`),
  artifacts: (id: string) => req<{ artifacts: { name: string; size: number }[] }>('GET', `/tasks/${id}/artifacts`),
  artifact: (id: string, name: string) => text(`/tasks/${id}/artifacts/${encodeURIComponent(name)}`),
  transcript: (phaseRunId: string, from = 0, limit = 500) => req<{ lines: unknown[]; next: number; eof: boolean }>('GET', `/phase-runs/${phaseRunId}/transcript?from=${from}&limit=${limit}`),
  /** `eventId`: the snapshot cut, apply only events with a larger id over this list. */
  hil: (status = 'open') => req<WithEventCut<{ requests: HilRow[] }>>('GET', `/hil?status=${status}`),
  hilOne: (id: string) => req<HilRow>('GET', `/hil/${id}`),
  respond: (id: string, r: HilResponse) => req<HilRequest>('POST', `/hil/${id}/respond`, r),
  /** The last event id (0 with no events): where a stream opened before a snapshot load starts. */
  eventsLast: () => req<{ id: number }>('GET', '/events/last'),
  events: (since = 0, limit = 200) => req<{ events: unknown[] }>('GET', `/events/history?since=${since}&limit=${limit}`),
  repos: () => req<{ repos: RegisteredRepo[] }>('GET', '/repos'),
  githubRepos: (account?: string, fresh = false) => req<{ account: string | null; repos: GhRepoRow[] }>('GET', `/repos/github?${new URLSearchParams({ ...(account ? { account } : {}), ...(fresh ? { fresh: '1' } : {}) })}`),
  addRepo: (b: { path?: string; slug?: string; gh_user?: string | null }) => req<{ name: string; path: string; ghUser: string | null }>('POST', '/repos', { ...b, gh_user: b.gh_user ?? undefined }),
  /** Logins to suggest as pull request authors; non-empty `errors` means that GitHub did not answer everything and the list may be incomplete. */
  repoAuthors: (name: string) => req<{ authors: string[]; errors: string[] }>('GET', `/repos/${encodeURIComponent(name)}/authors`),
  repoFiles: (name: string) => req<{ files: RepoFileMeta[] }>('GET', `/repos/${encodeURIComponent(name)}/files`),
  /** multipart, so it bypasses req(): the file is sent as it is, and only its path ever comes back. */
  uploadRepoFile: async (name: string, env: string, file: File) => {
    const fd = new FormData(); fd.set('env', env); fd.set('file', file);
    const r = await fetch(`/api/repos/${encodeURIComponent(name)}/files`, { method: 'POST', body: fd });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new ApiError(r.status, (j as { error?: string }).error ?? r.statusText, j);
    return j as { files: RepoFileMeta[] };
  },
  deleteRepoFile: (name: string, env: string) => req<{ files: RepoFileMeta[] }>('DELETE', `/repos/${encodeURIComponent(name)}/files/${encodeURIComponent(env)}`),
  branches: (name: string) => req<{ branches: { remote: string | null; branch: string }[]; default: { remote: string | null; branch: string } }>('GET', `/repos/${encodeURIComponent(name)}/branches`),
  telegramTest: () => req<{ ok: boolean; error?: string }>('POST', '/config/telegram/test'),
  /** Read-only translation of checkpoint texts; the answer has one string per input, in the same order. */
  translate: (texts: string[], lang: TranslateLang) => req<{ texts: string[] }>('POST', '/translate', { texts, lang }),
};
