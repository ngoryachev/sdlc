import { query } from '@anthropic-ai/claude-agent-sdk';
import type {
  CanUseTool, EffortLevel, Options, PermissionMode, Query, SDKUserMessage, SettingSource,
} from '@anthropic-ai/claude-agent-sdk';
import { buildHooks } from './hooks.js';
import { DEFAULT_SUBAGENT_TIMEOUT_MS, runSession, type RunMessage } from './result-gate.js';
import { shellEnv } from './shell-env.js';

export interface ClaudeRunSpec {
  cwd: string;
  prompt: string;
  resume?: string;
  permissionMode: PermissionMode;
  allowedTools?: string[];
  disallowedTools?: string[];
  systemAppend?: string;
  outputSchema?: Record<string, unknown>;
  maxTurns?: number;
  maxBudgetUsd?: number;
  model?: string;
  effort?: EffortLevel;
  settingSources?: SettingSource[];
  writeScope?: string[];
  canUseTool?: CanUseTool;
  env?: Record<string, string | undefined>;
  /** How long one subagent may run from its launch before it is stopped (default 30 minutes). */
  subagentTimeoutMs?: number;
  includePartialMessages?: boolean;
  onToolUse?: (info: { toolName: string; toolInput: unknown; toolUseId: string }) => void;
  onStderr?: (line: string) => void;
}

export interface ClaudeRunHandle {
  /**
   * Every SDK message including the final `result`. Ends after `result`, which comes once every subagent has answered
   * (see result-gate.ts); the results before it arrive as `sdlc.intermediate_result`.
   */
  messages: AsyncIterable<RunMessage>;
  /** Queue a user message; it arrives after the current turn. */
  inject(text: string): void;
  /** Graceful stop: current tool finishes, SDK yields a result. */
  interrupt(): Promise<void>;
  /** Hard stop. */
  abort(): void;
}

export interface ModelChoice { value: string; displayName: string; description?: string }
export interface ClaudeRunner {
  start(spec: ClaudeRunSpec): ClaudeRunHandle;
  /** Models available to the current account (dynamic, from the CLI); optional for fakes. */
  models?(): Promise<ModelChoice[]>;
  /** Raw plan usage from the CLI (experimental SDK call); null when it is not available (API key, Bedrock, old CLI). */
  usage?(): Promise<unknown | null>;
  /** One tool-less completion in a single turn: the branch slug (haiku, 20s), a checkpoint translation on demand. */
  brief?(prompt: string, opts?: { model?: string; timeoutMs?: number }): Promise<string>;
}

/** Async queue used as the streaming-input prompt so the session stays open for inject()/interrupt(). */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private buf: SDKUserMessage[] = [];
  private waiters: Array<(v: IteratorResult<SDKUserMessage>) => void> = [];
  private closed = false;
  push(m: SDKUserMessage) {
    if (this.closed) return;
    const w = this.waiters.shift();
    if (w) w({ value: m, done: false }); else this.buf.push(m);
  }
  close() {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined as unknown as SDKUserMessage, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const m = this.buf.shift();
        if (m) return Promise.resolve({ value: m, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as unknown as SDKUserMessage, done: true });
        return new Promise((res) => this.waiters.push(res));
      },
    };
  }
}

export function userMessage(text: string): SDKUserMessage {
  return { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null };
}

const SDLC_ENV = /^SDLC_/;
/**
 * Credentials sdlc itself uses that carry repository write access (Bitbucket's API token pushes and opens PRs). Kept
 * out of phases like `SDLC_*`: from the service's environment unless `allow` names one, from the shell's always.
 */
const SDLC_SECRETS = new Set(['BITBUCKET_EMAIL', 'BITBUCKET_API_TOKEN']);
const ownSetting = (k: string) => SDLC_ENV.test(k) || SDLC_SECRETS.has(k);

/**
 * The environment of a phase process, in three layers: the user's login shell at the bottom (`shellEnv()`, so a
 * toolchain that only `~/.bashrc` knows about is visible to a build), then the service's own `process.env` — API keys
 * for MCP servers and skills included, `~/.sdlc/env` and the unit therefore win — then `extra` (the repository's
 * files). sdlc's own `SDLC_*` settings and its Bitbucket credentials are stripped: from the service's environment unless `allow` names one, from the
 * shell's always — `allow` is about this installation's own settings, not about the user's. `PATH` is the one variable
 * merged rather than replaced: the service's entries first, then the shell's entries that are not already there.
 */
export function filteredEnv(extra?: Record<string, string | undefined>, allow: string[] = []): Record<string, string | undefined> {
  const shell = shellEnv();
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(shell)) {
    if (ownSetting(k)) continue;   // the shell's own SDLC_* never win over the service's, whatever `allow` says
    out[k] = v;
  }
  for (const [k, v] of Object.entries(process.env)) {
    if (ownSetting(k) && !allow.includes(k)) continue;
    out[k] = v;
  }
  if (shell.PATH && process.env.PATH) out.PATH = mergePath(process.env.PATH, shell.PATH);
  return { ...out, ...(extra ?? {}) };
}

/** `first` in front, then the entries of `second` it does not already contain; no duplicates, no empty entries. */
function mergePath(first: string, second: string): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of [...first.split(':'), ...second.split(':')]) {
    if (!p || seen.has(p)) continue;
    seen.add(p); out.push(p);
  }
  return out.join(':');
}

// The SDK warns that canUseTool is shadowed in bypassPermissions mode; AskUserQuestion still reaches it, which is all we use it for.
process.on('warning', (w) => { if ((w as { code?: string }).code === 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED') return; });
const origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const code = typeof rest[0] === 'object' && rest[0] ? (rest[0] as { code?: string }).code : typeof rest[1] === 'string' ? rest[1] : undefined;
  const msg = typeof warning === 'string' ? warning : warning.message;
  if (code === 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED' || msg.includes('CLAUDE_SDK_CAN_USE_TOOL_SHADOWED') || msg.includes('SQLite is an experimental feature')) return;
  (origEmitWarning as (...a: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;

/** SDK options of a phase session. Full Claude Code setup: user, project and local settings, the repo's .mcp.json servers approved. */
export function sdkOptions(spec: ClaudeRunSpec, abortController: AbortController): Options {
  return {
    cwd: spec.cwd,
    permissionMode: spec.permissionMode,
    allowDangerouslySkipPermissions: spec.permissionMode === 'bypassPermissions' ? true : undefined,
    allowedTools: spec.allowedTools,
    disallowedTools: spec.disallowedTools,
    systemPrompt: spec.systemAppend
      ? { type: 'preset', preset: 'claude_code', append: spec.systemAppend }
      : undefined,
    outputFormat: spec.outputSchema ? { type: 'json_schema', schema: spec.outputSchema } : undefined,
    maxTurns: spec.maxTurns,
    maxBudgetUsd: spec.maxBudgetUsd,
    model: spec.model,
    effort: spec.effort,
    settingSources: spec.settingSources ?? ['user', 'project', 'local'],
    settings: { enableAllProjectMcpServers: true },   // the repo's .mcp.json servers start without the interactive approval
    resume: spec.resume,
    canUseTool: spec.canUseTool,
    hooks: buildHooks({ cwd: spec.cwd, writeScope: spec.writeScope, onToolUse: spec.onToolUse }),
    env: filteredEnv(spec.env),
    includePartialMessages: spec.includePartialMessages ?? false,
    abortController,
    stderr: spec.onStderr,
  };
}

export class SdkClaudeRunner implements ClaudeRunner {
  private modelCache: { at: number; list: ModelChoice[] } | null = null;

  /** Ask the CLI which models this account may use. Cached for an hour; a short-lived query is opened only for the lookup. */
  async models(): Promise<ModelChoice[]> {
    if (this.modelCache && Date.now() - this.modelCache.at < 3_600_000) return this.modelCache.list;
    const input = new InputQueue();
    const abortController = new AbortController();
    const q: Query = query({ prompt: input, options: { cwd: process.cwd(), maxTurns: 1, abortController, env: filteredEnv({}), settingSources: [] } });
    try {
      const list = await Promise.race([
        q.supportedModels().then((ms) => ms.map((m) => ({ value: m.value, displayName: m.displayName, description: (m as { description?: string }).description }))),
        new Promise<ModelChoice[]>((_, rej) => setTimeout(() => rej(new Error('supportedModels timed out')), 20_000)),
      ]);
      this.modelCache = { at: Date.now(), list };
      return list;
    } finally { input.close(); abortController.abort(); }
  }

  async usage(): Promise<unknown | null> {
    const input = new InputQueue();
    const abortController = new AbortController();
    const q: Query = query({ prompt: input, options: { cwd: process.cwd(), maxTurns: 1, abortController, env: filteredEnv({}), settingSources: [] } });
    try {
      // the SDK marks this call experimental: treat every failure as "not available"
      const call = (q as unknown as Record<string, ((o: { skipBehaviors: boolean }) => Promise<unknown>) | undefined>)['usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'];
      if (typeof call !== 'function') return null;
      return await Promise.race([call.call(q, { skipBehaviors: true }), new Promise<null>((res) => setTimeout(() => res(null), 15_000))]);
    } catch { return null; }
    finally { input.close(); abortController.abort(); }
  }

  async brief(prompt: string, opts: { model?: string; timeoutMs?: number } = {}): Promise<string> {
    const input = new InputQueue();
    input.push(userMessage(prompt));
    const abortController = new AbortController();
    const q: Query = query({ prompt: input, options: { cwd: process.cwd(), model: opts.model ?? 'haiku', maxTurns: 1, permissionMode: 'dontAsk', disallowedTools: ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Agent', 'WebSearch', 'WebFetch', 'AskUserQuestion'], systemPrompt: 'Answer with the requested text only, nothing else.', settingSources: [], abortController, env: filteredEnv({}) } });
    const timer = setTimeout(() => abortController.abort(), opts.timeoutMs ?? 20_000);
    try {
      for await (const m of q) { if (m.type === 'result') { input.close(); return m.subtype === 'success' ? m.result : ''; } }
      return '';
    } finally { clearTimeout(timer); input.close(); abortController.abort(); }
  }

  start(spec: ClaudeRunSpec): ClaudeRunHandle {
    const input = new InputQueue();
    input.push(userMessage(spec.prompt));
    const abortController = new AbortController();

    const options = sdkOptions(spec, abortController);

    const q: Query = query({ prompt: input, options });

    const live = runSession({
      messages: q,
      stopTask: (id) => q.stopTask(id),
      interrupt: () => q.interrupt(),
      endInput: () => input.close(),
      kill: () => { abortController.abort(); input.close(); },
    }, { subagentTimeoutMs: spec.subagentTimeoutMs ?? DEFAULT_SUBAGENT_TIMEOUT_MS, expectsStructured: !!spec.outputSchema });

    return {
      messages: live.messages,
      inject: (text) => input.push(userMessage(text)),
      interrupt: live.interrupt,
      abort: live.abort,
    };
  }
}
