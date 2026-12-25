export type PhaseType = 'claude' | 'shell' | 'hil' | 'git';

export type TaskStatus =
  | 'created' | 'running' | 'waiting_hil' | 'paused' | 'pr_open' | 'succeeded' | 'merged' | 'closed' | 'failed' | 'aborted';

/** Every task status, for validating one that arrives as text. */
export const TASK_STATUSES = ['created', 'running', 'waiting_hil', 'paused', 'pr_open', 'succeeded', 'merged', 'closed', 'failed', 'aborted'] as const satisfies readonly TaskStatus[];

/** Statuses of tasks whose work is over: delivered (merged), dropped (closed) or cancelled (aborted). */
export const FINISHED_STATUSES: readonly TaskStatus[] = ['merged', 'closed', 'aborted'];
/** Statuses in which a pipeline is still active. */
export const ACTIVE_STATUSES: readonly TaskStatus[] = ['created', 'running', 'waiting_hil', 'paused'];

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export interface PhaseModel { model?: string; effort?: EffortLevel }
/** Per-task overrides keyed by phase name ('*' = every Claude phase). Not persisted beyond the task. */
export type ModelOverrides = Record<string, PhaseModel>;

export type ReviewMode = 'conceptual' | 'line';

/** Reading languages the on-demand translation of checkpoint texts offers; a new language is added to this list only. */
export const TRANSLATE_LANGS = ['ru', 'uk', 'sv'] as const;
export type TranslateLang = typeof TRANSLATE_LANGS[number];
/** Shown in the language selector; the model is told the English name. */
export const TRANSLATE_LANG_NAMES: Record<TranslateLang, string> = { ru: 'Russian', uk: 'Ukrainian', sv: 'Swedish' };

/** A reviewing account's own verdict on a pull request, in GitHub's review states. */
export type OwnReview = 'APPROVED' | 'COMMENTED' | 'CHANGES_REQUESTED';
export const OWN_REVIEWS: readonly OwnReview[] = ['APPROVED', 'COMMENTED', 'CHANGES_REQUESTED'];

export interface Task {
  id: string;
  title: string;
  initialPrompt: string;
  refinedPrompt: string | null;
  repoPath: string;
  repoSlug: string | null;
  baseRemote: string | null;
  baseBranch: string;
  branch: string;
  worktreePath: string;
  pipelineName: string;
  reviewMode: ReviewMode;
  postReview: boolean;
  /** A reviewer task whose review came out clean approves the pull request without asking the human first. */
  approveOnClean: boolean;
  /** Started by an automation rule with `auto_answer_review`: the review checkpoint is answered with its defaults, no human involved. */
  autoAnswerReview: boolean;
  status: TaskStatus;
  totalCostUsd: number;
  prUrl: string | null;
  prNumber: number | null;
  /** GitHub login of the pull request's author; null until known (filled in on creation or by PR sync). */
  prAuthor: string | null;
  /** Legacy: id of the last PR comment handled, by position. No longer written; read once to seed `prFeedbackSeen`, then cleared. */
  prFeedbackCursor: string | null;
  /** Ids of PR comments/reviews already shown to the human (or filtered out as not feedback); they never open a pr_feedback request again. */
  prFeedbackSeen: string[];
  /** Head commit of the PR the last review pass looked at (reviewer tasks re-review when it changes). */
  prHeadSha: string | null;
  /** GitHub's review verdict for the PR, as sdlc trusts it: `APPROVED` only while the head has not moved since, else what GitHub reports (or null). */
  reviewDecision: string | null;
  /** PR head an `APPROVED` was first seen at; once the head differs the approval is treated as stale and dropped locally. */
  reviewDecisionSha: string | null;
  /**
   * Reviewer tasks only: what the account sdlc reviews this repository with last decided on the PR (posted by sdlc or
   * by hand on GitHub). `APPROVED` is kept only while it sits on the current PR head; null = no verdict to show.
   */
  ownReview: OwnReview | null;
  /** Commit the review behind `ownReview` was submitted on. */
  ownReviewSha: string | null;
  modelOverrides: ModelOverrides | null;
  /** Issue key found in the task prompt (`ABC-123`), used in the branch name, the PR title and commit subjects. */
  jiraKey: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * A row of `GET /api/tasks`: the fields the task list, the task page and the HIL list read, nothing more. Prompts,
 * the PR-feedback bookkeeping and model overrides stay on `GET /api/tasks/:id` and in the `task.*` event payloads.
 */
export interface TaskSummary {
  id: string;
  title: string;
  status: TaskStatus;
  repoPath: string;
  repoSlug: string | null;
  baseBranch: string;
  branch: string;
  pipelineName: string;
  totalCostUsd: number;
  prUrl: string | null;
  prNumber: number | null;
  prAuthor: string | null;
  reviewDecision: string | null;
  ownReview: OwnReview | null;
  jiraKey: string | null;
  createdAt: string;
  updatedAt: string;
  /** Open HIL requests of the task. */
  openHil: number;
  /** Phase at the cursor of the task's latest run; null without a run. */
  currentPhase: string | null;
}

/**
 * A task reduced to its list row. An explicit pick, not a spread: a field added to `Task` later does not reach the
 * list (or the UI store) until it is added here.
 */
export function toTaskSummary(t: Task, extra: { openHil: number; currentPhase: string | null }): TaskSummary {
  return {
    id: t.id, title: t.title, status: t.status, repoPath: t.repoPath, repoSlug: t.repoSlug, baseBranch: t.baseBranch, branch: t.branch,
    pipelineName: t.pipelineName, totalCostUsd: t.totalCostUsd, prUrl: t.prUrl, prNumber: t.prNumber, prAuthor: t.prAuthor,
    reviewDecision: t.reviewDecision, ownReview: t.ownReview, jiraKey: t.jiraKey, createdAt: t.createdAt, updatedAt: t.updatedAt,
    openHil: extra.openHil, currentPhase: extra.currentPhase,
  };
}

/**
 * `GET /api/tasks` (no `archived`): every task except the archived ones (a `FINISHED_STATUSES` task not updated for
 * `archive_after_days`), not paginated; with `status=` exactly those statuses over all tasks, archived included.
 * `archivedCount`: how many tasks are archived in total, whatever `status` says (with `archived=1`: only those with one of `status`).
 */
export interface TaskListResponse { tasks: TaskSummary[]; archivedCount: number; eventId: number }
/** `GET /api/tasks?archived=1`: one page of archived tasks, newest `createdAt` first; `nextCursor` is the `before` of the next page, null on the last one. */
export interface ArchivedTaskListResponse extends TaskListResponse { nextCursor: string | null }

export type RunStatus = 'running' | 'waiting_hil' | 'paused' | 'succeeded' | 'failed' | 'aborted';

export interface PendingResume { phase: string; feedback: string }

export interface PipelineRun {
  id: string;
  taskId: string;
  pipelineName: string;
  pipelineSnapshot: unknown; // PipelineSpec, typed on the server
  cursor: number;
  loopCounts: Record<string, number>;
  pendingResume: PendingResume | null;
  /** Fast return after a HIL sent the run back: between `after` and `to` only git phases run, the rest is skipped. */
  returnTo: { to: string; after: string } | null;
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
}

export type PhaseRunStatus =
  | 'pending' | 'running' | 'waiting_hil' | 'paused' | 'succeeded' | 'failed' | 'skipped' | 'aborted';

export interface PhaseRun {
  id: string;
  runId: string;
  taskId: string;
  phaseName: string;
  phaseType: PhaseType;
  attempt: number;
  status: PhaseRunStatus;
  sessionId: string | null;
  resumedFromSessionId: string | null;
  costUsd: number;
  numTurns: number;
  resultText: string | null;
  structuredOutput: unknown | null;
  resultSubtype: string | null;
  error: string | null;
  transcriptPath: string | null;
  artifacts: Record<string, string>;
  /** HEAD of the worktree when the phase started; a repeat pass of the same phase checks only what changed since. */
  headSha: string | null;
  startedAt: string | null;
  endedAt: string | null;
}

export type HilKind = 'refine_prompt' | 'approve_plan' | 'approve_result' | 'pr_feedback' | 'question' | 'escalation';

export type HilDecision =
  | 'approve' | 'request_changes' | 'abort'
  | 'allow' | 'allow_session' | 'deny'
  | 'answer'
  | 'retry' | 'resume' | 'skip';

export interface ReviewFinding {
  severity: 'blocking' | 'should_fix' | 'nit';
  file?: string;
  line?: number;
  title: string;
  description: string;
  suggestion?: string;
}
/**
 * A subagent whose part is missing from the result of a phase, as sdlc itself saw it: stopped at its time limit, cut off by
 * the end of the session, or finished without a sign that the main session read its answer.
 */
export interface UnfinishedSubagent { description: string; reason: 'timeout' | 'session_ended' | 'not_delivered' }
/** Added by sdlc, never by the model, to the structured output of any phase; absent when every subagent answered and in old records. */
export interface WithUnfinishedSubagents { unfinished_subagents?: UnfinishedSubagent[] }
export interface ReviewOutput extends WithUnfinishedSubagents { verdict: 'approve' | 'request_changes'; summary: string; findings: ReviewFinding[] }

export interface TestOutput extends WithUnfinishedSubagents { verdict: 'pass' | 'fail' | 'skipped'; summary: string; commands: string[]; tests_added: string[]; failures: { title: string; description: string; file?: string; line?: number }[]; notes: string }
export interface QaOutput extends WithUnfinishedSubagents { verdict: 'pass' | 'issues' | 'skipped'; summary: string; checks: { name: string; method: string; result: 'ok' | 'failed' | 'not_run' }[]; issues: { severity: 'blocking' | 'should_fix' | 'nit'; title: string; description: string }[] }

export interface ClarifyQuestion { question: string; header: string; options?: string[] }
export interface ClarifyOutput { title?: string; branch?: string; questions: ClarifyQuestion[]; suggestedPrompt: string; assumptions: string[] }

export interface AskUserQuestionItem {
  question: string; header: string; multiSelect?: boolean;
  options: { label: string; description?: string }[];
}

export type HilPayload =
  | { kind: 'refine_prompt'; prompt: string; questions: ClarifyQuestion[]; suggestedPrompt: string | null; assumptions: string[]; suggestedTitle: string | null; suggestedBranch: string | null; clarifyError?: string | null }
  | { kind: 'approve_plan'; planMd: string; summary: string; costUsd: number }
  | { kind: 'approve_result'; diffStat: string; diff: string; testOutput: string | null; test: TestOutput | null; review: ReviewOutput | null; qa: QaOutput | null; commits: string[]; branch: string;
      /** Which list the human decides on: review findings, or QA issues at a gate placed after the QA phase. */
      focus: 'review' | 'qa';
      /** `fix` is offered only when the implementing phase is inside the task's segment; `post` only when there is a PR. */
      canFix: boolean; canPost: boolean; role: TaskRole;
      /** Id of the checkpoint this one replaces: that one was dropped because the PR got new commits while it was open. */
      supersedes?: string | null }
  | { kind: 'pr_feedback'; prUrl: string; comments: { id: string; author: string; body: string; path?: string; line?: number; url: string; reviewState?: string }[] }
  | { kind: 'question'; questions: AskUserQuestionItem[] }
  | { kind: 'escalation'; phaseName: string; error: string; resultSubtype: string | null };

export interface HilResponse {
  decision: HilDecision;
  comment?: string;
  edited?: { prompt?: string; planMd?: string; title?: string };
  answers?: Record<string, string>;
  /** approve_result: what to do with each item, keyed `review:<index>` / `qa:<index>`. Default: skip. */
  findings?: Record<string, FindingAction>;
  /** pr_feedback: per comment id. Default: fix. */
  comments?: Record<string, 'fix' | 'skip'>;
  /** Reviewer tasks: the GitHub review event the selected findings are published with. */
  reviewEvent?: ReviewEvent;
}

export type FindingAction = 'fix' | 'post' | 'skip';
export type ReviewEvent = 'comment' | 'approve' | 'request_changes';

/**
 * The GitHub review event an open review checkpoint proposes: approve when the reviewer approved and found nothing above
 * a nit. Nits do not hold an approval back: the ones the human posts go out with it, and skipping them must not drop it.
 * A blocking or should_fix finding is not approved by default.
 */
export function defaultReviewEvent(p: HilPayload): ReviewEvent {
  return p.kind === 'approve_result' && p.focus === 'review' && p.review?.verdict === 'approve' && p.review.findings.every((f) => f.severity === 'nit') ? 'approve' : 'comment';
}

/** What the checkpoint proposes before the human touches anything: the implementer fixes real defects, a reviewer posts everything but nits. */
export function defaultFindingActions(p: HilPayload, saved: HilResponse | null): Record<string, FindingAction> {
  if (p.kind !== 'approve_result') return {};
  if (saved?.findings) return saved.findings;
  const out: Record<string, FindingAction> = {};
  if (p.focus === 'qa') { (p.qa?.issues ?? []).forEach((f, i) => { out[`qa:${i}`] = p.canFix && f.severity !== 'nit' ? 'fix' : 'skip'; }); return out; }
  (p.review?.findings ?? []).forEach((f, i) => { out[`review:${i}`] = p.role === 'reviewer' ? (p.canPost && f.severity !== 'nit' ? 'post' : 'skip') : p.canFix && f.severity !== 'nit' ? 'fix' : 'skip'; });
  return out;
}
/** Heading of the section an approval comment is appended to the plan under (`approve_plan` + approve). */
export const HUMAN_ADDITIONS_HEADING = '## Human additions';

/**
 * Where the comment of an answer ends up: `agent` — a later phase sees it; `pr` — it is published on the pull request as
 * the review text; `none` — nothing reads it. The server refuses a comment that would go nowhere, the UI uses the same
 * answer to hint, relabel and disable. `hasFix`: at least one item of the checkpoint is marked `fix`.
 * `abort` is never refused: there is nobody to deliver to, and an abort must always go through.
 */
export function commentDelivery(p: HilPayload, decision: HilDecision, hasFix: boolean): 'agent' | 'pr' | 'none' {
  if (decision === 'abort') return 'none';
  switch (p.kind) {
    case 'approve_plan': return decision === 'approve' || decision === 'request_changes' ? 'agent' : 'none';
    case 'refine_prompt': return decision === 'approve' ? 'agent' : 'none';
    case 'approve_result':
      if (decision === 'request_changes' || hasFix) return 'agent';
      return decision === 'approve' && p.canPost ? 'pr' : 'none';
    case 'pr_feedback': return decision === 'approve' ? 'agent' : 'none';
    case 'question': return decision === 'answer' ? 'agent' : 'none';
    case 'escalation': return decision === 'resume' ? 'agent' : 'none';
  }
}

/** author: the task's segment contains the implementing phase (it fixes PR comments); reviewer: it only reviews (it re-reviews new commits). */
export type TaskRole = 'author' | 'reviewer';

/** Plan usage windows of the Claude subscription, as last reported by the CLI. Utilization is 0-100. */
export interface QuotaWindow { utilization: number; resetsAt: string | null }
export interface ClaudeQuota { fiveHour: QuotaWindow | null; sevenDay: QuotaWindow | null; status: string | null; updatedAt: string }

export type HilStatus = 'open' | 'answered' | 'expired' | 'cancelled';

export interface HilRequest {
  id: string;
  taskId: string;
  phaseRunId: string | null;
  kind: HilKind;
  title: string;
  summary: string;
  payload: HilPayload;
  allowedDecisions: HilDecision[];
  next: Partial<Record<HilDecision, string>>;
  status: HilStatus;
  response: HilResponse | null;
  /** `auto`: the pipeline answered it itself, because the checkpoint had nothing to decide. */
  answeredVia: 'web' | 'telegram' | 'cli' | 'timeout' | 'auto' | null;
  expiresAt: string | null;
  createdAt: string;
  answeredAt: string | null;
}

export const HIL_DECISIONS: Record<HilKind, HilDecision[]> = {
  refine_prompt: ['approve', 'abort'],
  approve_plan: ['approve', 'request_changes', 'abort'],
  approve_result: ['approve', 'request_changes', 'abort'],
  pr_feedback: ['approve', 'skip', 'abort'],
  question: ['answer', 'abort'],
  escalation: ['retry', 'resume', 'skip', 'abort'],
};
