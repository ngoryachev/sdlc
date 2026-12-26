import { Fragment, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'wouter';
import type { ModelOverrides, TranslateLang } from '@sdlc/shared';
import { TRANSLATE_LANGS, TRANSLATE_LANG_NAMES } from '@sdlc/shared';
import { api, type Automation, type AutomationRow, type Config, type GhAccount, type LedgerEntry, type ModelChoice, type PipelineInfo, type RepoFileMeta } from '../lib/api.js';
import { mergeAutomation } from '../lib/automationForm.js';
import { suggestLogins } from '../lib/logins.js';
import { useStore } from '../lib/store.js';
import { EFFORTS, ModelPicker } from '../components/ModelPicker.js';
import { PathText } from '../components/PathText.js';

const PHASE_TYPES = ['clarify', 'plan', 'implement', 'self_check', 'test', 'review', 'qa'];

export function SettingsPage() {
  const [cfg, setCfg] = useState<Config | null>(null);
  const [models, setModels] = useState<ModelChoice[]>([]);
  const [modelsErr, setModelsErr] = useState<string | null>(null);
  const [pipelines, setPipelines] = useState<PipelineInfo[]>([]);
  const [form, setForm] = useState<{ default_pipeline: string; max_parallel_tasks: number; max_loops: number; recheck_scope: 'delta' | 'full'; pr_feedback_from: 'collaborators' | 'anyone'; pr_sync_interval: string; task_budget_usd: string; limits: 'pipeline' | 'off'; merge_method: string; cleanup: string; model: string; effort: string; phases: ModelOverrides } | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useStore((s) => s.toast);
  const readingLang = useStore((s) => s.readingLang);
  const setReadingLang = useStore((s) => s.setReadingLang);
  const load = () => api.config().then((c) => { setCfg(c); setForm({ default_pipeline: c.defaultPipeline, max_parallel_tasks: c.maxParallelTasks, max_loops: c.maxLoops, recheck_scope: c.recheckScope, pr_feedback_from: c.prFeedbackFrom, pr_sync_interval: c.prSyncInterval, task_budget_usd: String(c.taskBudgetUsd), limits: c.limits.phases, merge_method: c.mergeMethod, cleanup: c.cleanup === 'on_approve' ? 'on_pr' : c.cleanup, model: c.models.default ?? '', effort: c.models.effort ?? '', phases: c.models.phases as ModelOverrides }); });
  useEffect(() => { void load(); void api.pipelines().then((p) => setPipelines(p.pipelines)); void api.models().then((r) => { setModels(r.models); if (r.error) setModelsErr(r.error); }).catch((e) => setModelsErr(String(e.message))); }, []);
  if (!cfg || !form) return <div className="muted">loading…</div>;
  const save = async () => {
    setBusy(true);
    try {
      const budget = form.task_budget_usd.trim() === 'off' || form.task_budget_usd.trim() === '' ? 'off' : Number(form.task_budget_usd);
      if (budget !== 'off' && !(budget > 0)) throw new Error('task budget must be a positive number or "off"');
      const models = { ...(form.model ? { default: form.model } : {}), ...(form.effort ? { effort: form.effort } : {}), phases: form.phases };
      const c = await api.updateConfig({ default_pipeline: form.default_pipeline, max_parallel_tasks: form.max_parallel_tasks, max_loops: form.max_loops, recheck_scope: form.recheck_scope, pr_feedback_from: form.pr_feedback_from, pr_sync_interval: form.pr_sync_interval, task_budget_usd: budget, limits: { phases: form.limits }, merge_method: form.merge_method, cleanup: form.cleanup, models });
      setCfg(c); toast('settings saved; they apply from the next phase of every task');
    } catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  };
  const known = new Set(models.map((m) => m.value));
  return (
    <>
      <div className="card">
        <h3 style={{ marginTop: 0 }}>Settings <span className="small muted">(saved to ~/.sdlc/config.yaml, picked up at the next phase start)</span></h3>
        <div className="grid2">
          <div>
            <label className="small muted">Default pipeline</label>
            <select value={form.default_pipeline} onChange={(e) => setForm({ ...form, default_pipeline: e.target.value })}>{pipelines.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}{!pipelines.some((p) => p.name === form.default_pipeline) && <option value={form.default_pipeline}>{form.default_pipeline}</option>}</select>
            <label className="small muted" style={{ marginTop: 6, display: 'block' }}>Parallel tasks</label>
            <input type="number" min={1} value={form.max_parallel_tasks} onChange={(e) => setForm({ ...form, max_parallel_tasks: Math.max(1, Number(e.target.value) || 1) })} />
            <label className="small muted" style={{ marginTop: 6, display: 'block' }}>Max fix loops (test/review → implement before escalating)</label>
            <input type="number" min={0} value={form.max_loops} onChange={(e) => setForm({ ...form, max_loops: Math.max(0, Number(e.target.value) || 0) })} />
            <label className="small muted" style={{ marginTop: 6, display: 'block' }}>Repeat passes of review / test / qa</label>
            <select value={form.recheck_scope} onChange={(e) => setForm({ ...form, recheck_scope: e.target.value as 'delta' | 'full' })}><option value="delta">delta: only what changed since the previous pass</option><option value="full">full: everything again</option></select>
            <label className="small muted" style={{ marginTop: 6, display: 'block' }}>PR comments taken as feedback</label>
            <select value={form.pr_feedback_from} onChange={(e) => setForm({ ...form, pr_feedback_from: e.target.value as 'collaborators' | 'anyone' })}><option value="collaborators">from collaborators, members and owners</option><option value="anyone">from anyone</option></select>
            <label className="small muted" style={{ marginTop: 6, display: 'block' }}>GitHub polling interval (PR state, new comments, new commits; e.g. 3m, 1h, or "off")</label>
            <input value={form.pr_sync_interval} onChange={(e) => setForm({ ...form, pr_sync_interval: e.target.value })} />
            <label className="small muted" style={{ marginTop: 6, display: 'block' }}>Task budget, $ (or "off")</label>
            <input value={form.task_budget_usd} onChange={(e) => setForm({ ...form, task_budget_usd: e.target.value })} />
            <label className="small muted" style={{ marginTop: 6, display: 'block' }}>Phase limits (max_turns / max_budget_usd from pipelines)</label>
            <select value={form.limits} onChange={(e) => setForm({ ...form, limits: e.target.value as 'pipeline' | 'off' })}><option value="pipeline">enforce (from pipeline yaml)</option><option value="off">off (no per-phase limits)</option></select>
          </div>
          <div>
            <label className="small muted">Merge method (Land)</label>
            <select value={form.merge_method} onChange={(e) => setForm({ ...form, merge_method: e.target.value })}><option value="merge">merge commit</option><option value="squash">squash</option><option value="rebase">rebase</option></select>
            <label className="small muted" style={{ marginTop: 6, display: 'block' }}>Worktree cleanup</label>
            <select value={form.cleanup} onChange={(e) => setForm({ ...form, cleanup: e.target.value })}><option value="never">never (explicit: button / sdlc cleanup / Land)</option><option value="on_pr">auto: after merge / PR closed / abort</option></select>
            <label className="small muted" style={{ marginTop: 6, display: 'block' }}>Reading language (the Translate button at a checkpoint)</label>
            <select value={readingLang} onChange={(e) => setReadingLang(e.target.value as TranslateLang)}>{TRANSLATE_LANGS.map((l) => <option key={l} value={l}>{TRANSLATE_LANG_NAMES[l]}</option>)}</select>
            <div className="small muted">kept in this browser, not in config.yaml; translation is on demand, for reading only — the pipeline always writes in English, whatever language a task is written in, because that text goes on GitHub</div>
            <div className="small muted" style={{ marginTop: 10 }}>public URL <PathText className="mono" value={cfg.publicUrl} /> · repos dir <PathText className="mono" value={cfg.reposDir} /></div>
            <div className="small muted" style={{ marginTop: 4 }}>telegram: {cfg.telegram.enabled ? (cfg.telegram.configured ? `enabled · chat ${cfg.telegram.chatId ?? '(unset: message the bot, see server log)'}` : 'enabled but no bot_token') : 'disabled'} {cfg.telegram.configured && <button onClick={() => api.telegramTest().then((r) => toast(r.ok ? 'sent' : r.error ?? 'failed', r.ok ? 'info' : 'error')).catch((e) => toast(e.message, 'error'))}>send test</button>}</div>
          </div>
        </div>
        <h4 style={{ marginBottom: 4 }}>Models</h4>
        <div className="small muted" style={{ marginBottom: 6 }}>Resolution at every phase start: task override → per-phase below → default below → pipeline yaml. {modelsErr ? <span className="chip failed">model list unavailable: {modelsErr}</span> : `${models.length} models from the CLI`}</div>
        <div className="row split-sm">
          <div className="grow"><label className="small muted">Default model</label>
            <select value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })}><option value="">pipeline default</option>{form.model && !known.has(form.model) && <option value={form.model}>{form.model}</option>}{models.map((m) => <option key={m.value} value={m.value} title={m.description}>{m.displayName} ({m.value})</option>)}</select></div>
          <div><label className="small muted">Default effort</label>
            <select value={form.effort} onChange={(e) => setForm({ ...form, effort: e.target.value })}><option value="">pipeline default</option>{EFFORTS.map((x) => <option key={x} value={x}>{x}</option>)}</select></div>
        </div>
        <div style={{ marginTop: 8 }}><ModelPicker phases={PHASE_TYPES} models={models} value={form.phases} onChange={(phases) => setForm({ ...form, phases })} inheritLabel="default" /></div>
        <div className="row" style={{ marginTop: 10 }}><button className="primary" disabled={busy} onClick={save}>Save</button><button disabled={busy} onClick={() => void load()}>Reset</button></div>
      </div>
      <RepoAccountsCard repos={cfg.repos} onChanged={() => void load()} />
      <AutomationsCard repos={cfg.repos.map((r) => r.name)} pipelines={pipelines} />
    </>
  );
}

// one height for the select and the input of a repository row: Chrome sizes a select without the body line-height, an input with it (32 vs 34 px)
const CONTROL_HEIGHT = 34;

function RepoAccountsCard({ repos, onChanged }: { repos: Config['repos']; onChanged: () => void }) {
  const toast = useStore((s) => s.toast);
  const [accounts, setAccounts] = useState<GhAccount[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => { void api.ghAccounts().then((r) => setAccounts(r.accounts)).catch(() => {}); }, []);
  const set = async (name: string, login: string) => {
    try { const r = await api.setRepoAccount(name, login || null); toast(`${name}: ${r.ghUser ?? 'no account'}`); onChanged(); }
    catch (e) { toast((e as Error).message, 'error'); }
  };
  const setJira = async (el: HTMLInputElement, name: string, was: string | null) => {
    const url = el.value.trim();
    if (url === (was ?? '')) return;   // blur without an edit
    try { const r = await api.setRepoJira(name, url || null); toast(`${name}: ${r.jiraUrl ?? 'no Jira'}`); onChanged(); }
    catch (e) { toast((e as Error).message, 'error'); el.value = was ?? ''; }   // refused (not an http(s) URL): show what is still stored
  };
  return (
    <div className="card">
      <h4 style={{ marginTop: 0 }}>Repositories</h4>
      <div className="small muted" style={{ marginBottom: 6 }}>Each repository is worked on with its own GitHub account (push, PRs, merges), independent of the account active in gh. "auto" picks the first logged-in account that can push there. The Jira base URL turns the issue key of a task into a link on the task page, in the checkpoints, in Telegram and in the pull request body.</div>
      <div className="table-wrap"><table className="stack-sm"><thead><tr><th></th><th>repository</th><th>path</th><th>GitHub account</th><th>Jira base URL</th></tr></thead><tbody>
        {repos.map((r) => (
          <Fragment key={r.path}>
            <tr><td className="stack-last"><button style={{ width: 'auto', whiteSpace: 'nowrap' }} title="files given to phases as environment variables" onClick={() => setOpen(open === r.name ? null : r.name)}>{open === r.name ? '▾' : '▸'} files{r.files.length ? ` (${r.files.length})` : ''}</button></td>
              <td><b>{r.name}</b></td><td className="mono small muted" data-label="path"><PathText value={r.path} /></td>
              <td className="col-account" data-label="GitHub account"><select style={{ height: CONTROL_HEIGHT }} value={r.ghUser ?? ''} onChange={(e) => void set(r.name, e.target.value)}>
                <option value="">auto</option>
                {accounts.map((a) => <option key={a.login} value={a.login}>{a.login}{a.active ? ' (gh default)' : ''}</option>)}
                {r.ghUser && !accounts.some((a) => a.login === r.ghUser) && <option value={r.ghUser}>{r.ghUser} (not logged in)</option>}
              </select></td>
              <td className="col-jira" data-label="Jira base URL"><input key={r.jiraUrl ?? ''} style={{ height: CONTROL_HEIGHT }} defaultValue={r.jiraUrl ?? ''} placeholder="https://company.atlassian.net" onBlur={(e) => void setJira(e.currentTarget, r.name, r.jiraUrl)} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} /></td></tr>
            {open === r.name && <tr><td></td><td colSpan={4}><RepoFiles repo={r.name} onChanged={onChanged} /></td></tr>}
          </Fragment>
        ))}
        {repos.length === 0 && <tr><td colSpan={5} className="muted">none registered</td></tr>}
      </tbody></table></div>
    </div>
  );
}

const SIZE = (n: number | null) => (n === null ? '—' : n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/**
 * Files a repository's phases need but that are not in git (keystores, service-account JSON, .env secrets). Each one
 * is bound to an environment variable name holding its path on the server; the contents are never read back here.
 */
function RepoFiles({ repo, onChanged }: { repo: string; onChanged: () => void }) {
  const toast = useStore((s) => s.toast);
  const [files, setFiles] = useState<RepoFileMeta[] | null>(null);
  const [env, setEnv] = useState('');
  const [busy, setBusy] = useState(false);
  const [pick, setPick] = useState(0);   // remounts the file input, so picking the same file twice still fires onChange
  // asked for on expanding, not taken from the config view: whether a file is still on disk can change without any config edit
  useEffect(() => { void api.repoFiles(repo).then((r) => setFiles(r.files)).catch((e) => toast((e as Error).message, 'error')); }, [repo]);
  const upload = async (name: string, file: File) => {
    setBusy(true);
    try { setFiles((await api.uploadRepoFile(repo, name, file)).files); toast(`${repo}: $${name} → ${file.name}`); setEnv(''); onChanged(); }
    catch (e) { toast((e as Error).message, 'error'); }
    finally { setBusy(false); setPick((n) => n + 1); }
  };
  const remove = async (name: string) => {
    if (!confirm(`Delete the file for $${name}? The phases of ${repo} will no longer get this variable.`)) return;
    setBusy(true);
    try { setFiles((await api.deleteRepoFile(repo, name)).files); toast(`${repo}: $${name} removed`); onChanged(); }
    catch (e) { toast((e as Error).message, 'error'); }
    finally { setBusy(false); }
  };
  return (
    <div style={{ padding: '4px 0 10px' }}>
      <div className="small muted">Every Claude phase, shell phase and <span className="mono">setup_command</span> of a task in this repository runs with these variables set to the file's path on the server (max 10 MB each, stored outside the repo with mode 0600). Names starting with <span className="mono">SDLC_</span> are refused (they never reach a phase), as are names the phase itself needs (<span className="mono">PATH</span>, <span className="mono">HOME</span>, …). The contents are never shown or downloaded.</div>
      <div className="table-wrap" style={{ marginTop: 6 }}><table className="stack-sm"><tbody>
        {(files ?? []).map((f) => (
          <tr key={f.env}>
            <td className="mono">${f.env}</td>
            <td className="small" data-label="file">{f.filename}{f.missing && <span className="chip failed" style={{ marginLeft: 6 }}>missing on disk</span>}</td>
            <td className="small muted" data-label="size">{SIZE(f.size)}</td>
            <td className="small muted" data-label="modified">{f.mtime ? new Date(f.mtime).toLocaleString() : '—'}</td>
            <td><div className="row" style={{ gap: 12 }}><label className="small" style={{ cursor: 'pointer' }}>replace<input key={pick} type="file" style={{ display: 'none' }} disabled={busy} onChange={(e) => { const x = e.target.files?.[0]; if (x) void upload(f.env, x); }} /></label>
              <button style={{ width: 'auto' }} disabled={busy} onClick={() => void remove(f.env)}>delete</button></div></td>
          </tr>
        ))}
        {files !== null && files.length === 0 && <tr><td className="muted small">no files for this repository</td></tr>}
        {files === null && <tr><td className="muted small">loading…</td></tr>}
      </tbody></table></div>
      <div className="row" style={{ marginTop: 6 }}>
        <input style={{ width: 260 }} className="mono" placeholder="ENV_VARIABLE_NAME" value={env} onChange={(e) => setEnv(e.target.value)} />
        <label className="small" style={{ cursor: env.trim() && !busy ? 'pointer' : 'default', opacity: env.trim() && !busy ? 1 : 0.5 }}>
          choose a file…
          <input key={pick} type="file" style={{ display: 'none' }} disabled={busy || !env.trim()} onChange={(e) => { const x = e.target.files?.[0]; if (x) void upload(env.trim(), x); }} />
        </label>
      </div>
    </div>
  );
}

const NEW_RULE: Automation = { name: '', enabled: true, on: 'pr_open', repos: [], where: { authors: [], draft: false, base: [] }, do: { pipeline: 'review-pr', review_mode: 'line', auto_answer_review: false }, limit: { per_tick: 2 } };

/**
 * Rules "event → condition → action", evaluated by the server on every background tick: open pull requests by the
 * listed authors get a task with the chosen pipeline, once per rule and pull request.
 */
function AutomationsCard({ repos, pipelines }: { repos: string[]; pipelines: PipelineInfo[] }) {
  const toast = useStore((s) => s.toast);
  const [rules, setRules] = useState<AutomationRow[] | null>(null);
  /** The rule in the form: `isNew` decides between create and edit (the name is fixed once the rule exists). */
  const [editing, setEditing] = useState<{ rule: Automation; isNew: boolean } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => api.automations().then((r) => setRules(r.automations)).catch((e) => toast((e as Error).message, 'error'));
  useEffect(() => { void load(); }, []);
  const run = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try { await fn(); toast(done); await load(); return true; }
    catch (e) { toast((e as Error).message, 'error'); return false; }
    finally { setBusy(false); }
  };
  const fields = ({ name: _name, ...rest }: Automation) => rest;
  const strip = ({ ledgerCount: _n, ...rule }: AutomationRow): Automation => rule;
  const toggle = (r: AutomationRow) => void run(() => api.updateAutomation(r.name, { ...fields(strip(r)), enabled: !r.enabled }), `${r.name}: ${r.enabled ? 'off' : 'on'}`);
  const remove = (r: AutomationRow) => {
    if (!confirm(`Delete the automation "${r.name}"? The tasks it started stay, and so does its record of pull requests it already fired for.`)) return;
    void run(() => api.deleteAutomation(r.name), `${r.name} deleted`).then((ok) => { if (ok && editing?.rule.name === r.name) setEditing(null); });
  };
  /** The rule as saved now, for the form to rebase onto: the table's toggle may change it while the form is open. */
  const latestRow = editing && !editing.isNew ? rules?.find((r) => r.name === editing.rule.name) : undefined;
  const latest = latestRow ? strip(latestRow) : undefined;
  const save = async (rule: Automation, isNew: boolean) => {
    const ok = await run(() => (isNew ? api.createAutomation(rule) : api.updateAutomation(rule.name, fields(rule))), `${rule.name} saved`);
    if (ok) setEditing(null);
  };
  return (
    <div className="card">
      <h4 style={{ marginTop: 0 }}>Automations</h4>
      <div className="small muted" style={{ marginBottom: 6 }}>On every GitHub polling tick, each enabled rule looks at the open pull requests of its repositories and starts a task for those opened by the listed authors, once per pull request (closing the task or reopening the pull request does not start another). Pull requests the repository's account has already reviewed are skipped. Automation-created tasks follow the ordinary reviewer behaviour, including approve-on-clean; findings are posted only through the human checkpoint, unless the rule answers that checkpoint automatically. Any other pipeline than a review one does to the pull request's branch whatever that pipeline does, with its own checkpoints or none. Nothing runs while the polling interval is "off".</div>
      <div className="table-wrap"><table className="stack-sm"><thead><tr><th>on</th><th>rule</th><th>repositories</th><th>authors</th><th>pipeline</th><th>started</th><th></th></tr></thead><tbody>
        {(rules ?? []).map((r) => (
          <Fragment key={r.name}>
            <tr>
              <td data-label="on"><input type="checkbox" style={{ width: 'auto' }} title={r.enabled ? 'enabled' : 'disabled'} disabled={busy} checked={r.enabled} onChange={() => toggle(r)} /></td>
              <td><b>{r.name}</b><div className="small muted">{r.on}{r.where.draft ? ' · drafts too' : ''}{r.where.base.length ? ` · base ${r.where.base.join(', ')}` : ''} · {r.limit.per_tick} per tick</div></td>
              <td className="small" data-label="repositories">{r.repos.map((x) => <div key={x}>{x}{!repos.includes(x) && <span className="chip failed" style={{ marginLeft: 6 }}>not configured</span>}</div>)}</td>
              <td className="small" data-label="authors">{r.where.authors.join(', ')}</td>
              <td className="small" data-label="pipeline">{r.do.pipeline} <span className="muted">· review {r.do.review_mode}{r.do.auto_answer_review ? ' · auto-answer' : ''}</span></td>
              <td><button style={{ width: 'auto' }} title="tasks this rule has started" onClick={() => setOpen(open === r.name ? null : r.name)}>{open === r.name ? '▾' : '▸'} tasks ({r.ledgerCount})</button></td>
              <td><div className="row" style={{ gap: 6 }}><button style={{ width: 'auto' }} disabled={busy} onClick={() => setEditing({ rule: strip(r), isNew: false })}>edit</button><button style={{ width: 'auto' }} className="danger" disabled={busy} onClick={() => remove(r)}>delete</button></div></td>
            </tr>
            {open === r.name && <tr><td></td><td colSpan={6}><AutomationLedger key={r.ledgerCount} name={r.name} /></td></tr>}
          </Fragment>
        ))}
        {rules !== null && rules.length === 0 && <tr><td colSpan={7} className="muted">no rules</td></tr>}
        {rules === null && <tr><td colSpan={7} className="muted">loading…</td></tr>}
      </tbody></table></div>
      {editing
        ? <AutomationForm key={editing.isNew ? '(new)' : editing.rule.name} initial={editing.rule} latest={latest} isNew={editing.isNew} repos={repos} pipelines={pipelines} busy={busy} onSave={(rule) => void save(rule, editing.isNew)} onCancel={() => setEditing(null)} />
        : <div className="row" style={{ marginTop: 10 }}><button style={{ width: 'auto' }} onClick={() => setEditing({ rule: NEW_RULE, isNew: true })}>Add a rule</button></div>}
    </div>
  );
}

/** The tasks a rule has started, newest first, from its ledger. */
function AutomationLedger({ name }: { name: string }) {
  const toast = useStore((s) => s.toast);
  const [entries, setEntries] = useState<LedgerEntry[] | null>(null);
  useEffect(() => { void api.automationLedger(name).then((r) => setEntries(r.entries)).catch((e) => toast((e as Error).message, 'error')); }, [name]);
  if (entries === null) return <div className="small muted">loading…</div>;
  if (!entries.length) return <div className="small muted">this rule has not started a task yet</div>;
  return (
    <div className="table-wrap"><table className="stack-sm"><tbody>
      {entries.map((e) => (
        <tr key={e.eventKey}>
          <td className="mono small"><PathText value={e.eventKey} /></td>
          <td className="small">{e.task ? <><Link href={`/tasks/${e.taskId}`}>{e.task.title}</Link> <span className={`chip ${e.task.status}`}>{e.task.status}</span></> : <span className="muted">{e.taskId} (task no longer exists)</span>}</td>
          <td className="small muted">{new Date(e.createdAt).toLocaleString()}</td>
        </tr>
      ))}
    </tbody></table></div>
  );
}

/** Suggestions for a `Chips` field: `find` gives those matching the typed text, `hint` is a line shown under them. */
interface Suggestions { find: (typed: string) => string[]; hint: string | null; onFocus: () => void }
/** Options drawn at once; the rest is reached by typing more or with the arrows. */
const MAX_OPTIONS = 100;

/**
 * A list of short strings edited as chips: Enter or a comma adds what is typed, × removes, and leaving the field keeps
 * what was typed. With `suggest`, a dropdown offers values while typing (or on ArrowDown); it never restricts the input:
 * Enter adds a suggestion only when the arrows have highlighted one.
 */
function Chips({ value, onChange, placeholder, suggest }: { value: string[]; onChange: (v: string[]) => void; placeholder?: string; suggest?: Suggestions }) {
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  /** The highlighted suggestion itself, not its position: a list that arrives late must not change what Enter adds. */
  const [active, setActive] = useState<string | null>(null);
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (active !== null) listRef.current?.querySelector('.active')?.scrollIntoView({ block: 'nearest' }); }, [active]);
  const options = suggest && open ? suggest.find(text) : [];
  const activeIndex = active === null ? -1 : options.findIndex((o) => o.toLowerCase() === active.toLowerCase());
  const shown = options.slice(0, Math.max(MAX_OPTIONS, activeIndex + 1));
  const expanded = !!suggest && open && (options.length > 0 || !!suggest.hint);
  const close = () => { setOpen(false); setActive(null); };
  const add = () => {
    const fresh = text.split(',').map((x) => x.trim()).filter((x) => x && !value.includes(x));
    if (fresh.length) onChange([...value, ...fresh]);
    setText('');
    close();
  };
  const pick = (login: string) => { onChange([...value, login]); setText(''); close(); };
  /** The keys the dropdown takes for itself; everything else is handled as in a field without suggestions. */
  const dropdownKey = (e: KeyboardEvent): boolean => {
    if (e.key === 'ArrowDown' && !open) setOpen(true);
    else if (!open) return false;
    else if (e.key === 'ArrowDown') setActive(options[Math.min(activeIndex + 1, options.length - 1)] ?? null);
    else if (e.key === 'ArrowUp') setActive(options[activeIndex - 1] ?? null);
    else if (e.key === 'Escape') close();
    else if (e.key === 'Enter' && active !== null) pick(active);
    else return false;
    e.preventDefault();
    return true;
  };
  const input = (
    <input style={{ width: 200, maxWidth: '100%' }} value={text} placeholder={placeholder} onChange={(e) => { setText(e.target.value); if (suggest) { setOpen(!!e.target.value.trim()); setActive(null); } }} onBlur={add}
      {...(suggest && { onFocus: suggest.onFocus, autoComplete: 'off', role: 'combobox', 'aria-autocomplete': 'list' as const, 'aria-expanded': expanded, 'aria-controls': expanded ? listId : undefined, 'aria-activedescendant': activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined })}
      onKeyDown={(e) => { if (suggest && dropdownKey(e)) return; if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); add(); } else if (e.key === 'Backspace' && !text && value.length) onChange(value.slice(0, -1)); }} />
  );
  return (
    <div className="row" style={{ gap: 6 }}>
      {value.map((v) => <span key={v} className="chip">{v} <span role="button" title="remove" style={{ cursor: 'pointer' }} onClick={() => onChange(value.filter((x) => x !== v))}>×</span></span>)}
      {!suggest ? input : (
        <div className="suggest">
          {input}
          {expanded && (
            // the mouse must not take the focus from the input: its onBlur would add the typed fragment as a chip
            <div className="dropdown" onMouseDown={(e) => e.preventDefault()}>
              <div id={listId} role="listbox" ref={listRef}>
                {shown.map((o, i) => <div key={o} id={`${listId}-${i}`} role="option" aria-selected={i === activeIndex} className={`opt${i === activeIndex ? ' active' : ''}`} onClick={() => pick(o)}>{o}</div>)}
              </div>
              {shown.length < options.length && <div className="hint small muted">{options.length - shown.length} more, keep typing</div>}
              {suggest.hint && <div className="hint small muted">{suggest.hint}</div>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Suggestions for the Authors field, from the ticked repositories that are still configured. Each repository is asked
 * once, when it is ticked; one that failed is asked again when the field gains focus, never while typing.
 */
function useAuthorSuggestions(ticked: string[], configured: string[], chosen: string[]): { suggest: Suggestions; incomplete: string[] } {
  const [loaded, setLoaded] = useState<Record<string, { authors: string[]; failed: boolean }>>({});
  const inFlight = useRef(new Set<string>());
  const names = ticked.filter((x) => configured.includes(x));
  const load = async (name: string) => {
    if (inFlight.current.has(name)) return;
    inFlight.current.add(name);
    const { authors, errors } = await api.repoAuthors(name).catch((e) => ({ authors: [] as string[], errors: [String(e)] }));
    inFlight.current.delete(name);
    // an incomplete answer adds to what an earlier attempt returned, it does not replace it
    setLoaded((m) => ({ ...m, [name]: { authors: errors.length ? [...(m[name]?.authors ?? []), ...authors] : authors, failed: errors.length > 0 } }));
  };
  useEffect(() => { for (const x of names) if (!loaded[x]) void load(x); }, [names.join('\n')]);
  return {
    suggest: {
      find: (typed) => suggestLogins(names.map((x) => loaded[x]?.authors ?? []), typed, chosen),
      hint: !names.length ? 'tick a repository to get suggestions' : names.some((x) => !loaded[x]) ? 'loading suggestions…' : null,
      onFocus: () => { for (const x of names) if (loaded[x]?.failed) void load(x); },
    },
    incomplete: names.filter((x) => loaded[x]?.failed),
  };
}

/**
 * `latest` is the rule as saved now (undefined for a new rule, or one deleted meanwhile). The form keeps the saved rule it
 * last synced with as `base`: when `latest` changes (the table's on/off toggle), the fields the form has not changed
 * follow it, and Save sends the same merge, so a stale value never overwrites a change made outside the form.
 */
function AutomationForm({ initial, latest, isNew, repos, pipelines, busy, onSave, onCancel }: { initial: Automation; latest?: Automation; isNew: boolean; repos: string[]; pipelines: PipelineInfo[]; busy: boolean; onSave: (rule: Automation) => void; onCancel: () => void }) {
  const [rule, setRule] = useState<Automation>(initial);
  const [base, setBase] = useState<Automation>(initial);
  const latestKey = latest ? JSON.stringify(latest) : '';
  useEffect(() => {
    if (!latest || latestKey === JSON.stringify(base)) return;
    setRule((d) => mergeAutomation(base, d, latest));
    setBase(latest);
  }, [latestKey]);
  const submit = () => { const d = { ...rule, name: rule.name.trim() }; onSave(latest ? mergeAutomation(base, d, latest) : d); };
  // a repository the rule names but the config no longer has stays visible, so it can be unticked
  const repoChoices = [...repos, ...rule.repos.filter((x) => !repos.includes(x))];
  const problem = !rule.name.trim() ? 'give the rule a name' : !rule.repos.length ? 'pick at least one repository' : !rule.where.authors.length ? 'add at least one author' : null;
  const label = { marginTop: 6, display: 'block' } as const;
  const { suggest, incomplete } = useAuthorSuggestions(rule.repos, repos, rule.where.authors);
  return (
    <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--line)' }}>
      <b>{isNew ? 'New rule' : `Edit ${initial.name}`}</b>
      <div className="grid2" style={{ marginTop: 6 }}>
        <div>
          <label className="small muted">Name{isNew ? ' (cannot be changed later)' : ' (cannot be changed)'}</label>
          <input value={rule.name} readOnly={!isNew} disabled={!isNew} placeholder="review-team-prs" onChange={(e) => setRule({ ...rule, name: e.target.value })} />
          <label className="small muted" style={label}>Event</label>
          <select value={rule.on} onChange={(e) => setRule({ ...rule, on: e.target.value as Automation['on'] })}><option value="pr_open">pr_open: an open pull request</option></select>
          <label className="small muted" style={label}>Repositories</label>
          {repoChoices.map((x) => (
            <label key={x} className="small" style={{ display: 'block' }}><input type="checkbox" style={{ width: 'auto' }} checked={rule.repos.includes(x)} onChange={(e) => setRule({ ...rule, repos: e.target.checked ? [...rule.repos, x] : rule.repos.filter((y) => y !== x) })} /> {x}{!repos.includes(x) && <span className="muted"> (not configured)</span>}</label>
          ))}
          {repoChoices.length === 0 && <div className="small muted">no repositories registered</div>}
          <label className="small" style={label}><input type="checkbox" style={{ width: 'auto' }} checked={rule.enabled} onChange={(e) => setRule({ ...rule, enabled: e.target.checked })} /> enabled (the rule runs on every polling tick)</label>
        </div>
        <div>
          <label className="small muted">Authors (GitHub logins; Enter or a comma adds one)</label>
          <Chips value={rule.where.authors} placeholder="login" suggest={suggest} onChange={(authors) => setRule({ ...rule, where: { ...rule.where, authors } })} />
          {incomplete.length > 0 && <div className="small muted">suggestions may be incomplete: {incomplete.join(', ')}</div>}
          <label className="small muted" style={label}>Base branches (empty: any)</label>
          <Chips value={rule.where.base} placeholder="main" onChange={(base) => setRule({ ...rule, where: { ...rule.where, base } })} />
          <label className="small" style={label}><input type="checkbox" style={{ width: 'auto' }} checked={rule.where.draft} onChange={(e) => setRule({ ...rule, where: { ...rule.where, draft: e.target.checked } })} /> draft pull requests too</label>
          <label className="small muted" style={label}>Pipeline</label>
          <select value={rule.do.pipeline} onChange={(e) => setRule({ ...rule, do: { ...rule.do, pipeline: e.target.value } })}>{pipelines.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}{!pipelines.some((p) => p.name === rule.do.pipeline) && <option value={rule.do.pipeline}>{rule.do.pipeline}</option>}</select>
          {rule.do.pipeline !== 'review-pr' && <div className="small muted">not review-pr: check what this pipeline does to somebody else's pull request branch (a pipeline that implements changes it) and where it stops for you</div>}
          <label className="small muted" style={label}>Review mode</label>
          <select value={rule.do.review_mode} onChange={(e) => setRule({ ...rule, do: { ...rule.do, review_mode: e.target.value as 'conceptual' | 'line' } })}><option value="line">line</option><option value="conceptual">conceptual</option></select>
          <label className="small" style={label}><input type="checkbox" style={{ width: 'auto' }} checked={!!rule.do.auto_answer_review} onChange={(e) => setRule({ ...rule, do: { ...rule.do, auto_answer_review: e.target.checked } })} /> Answer the review checkpoint automatically (post findings, approve when clean)</label>
          <label className="small muted" style={label}>Tasks started per tick, at most</label>
          <input type="number" min={1} value={rule.limit.per_tick} onChange={(e) => setRule({ ...rule, limit: { per_tick: Math.max(1, Math.floor(Number(e.target.value)) || 1) } })} />
        </div>
      </div>
      <div className="row" style={{ marginTop: 10 }}>
        <button className="primary" style={{ width: 'auto' }} disabled={busy || !!problem} title={problem ?? ''} onClick={submit}>{isNew ? 'Create' : 'Save'}</button>
        <button style={{ width: 'auto' }} disabled={busy} onClick={onCancel}>Cancel</button>
        {problem && <span className="small muted">{problem}</span>}
      </div>
    </div>
  );
}
