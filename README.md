# sdlc — thin SDLC orchestration on top of Claude Code

Runs a coding task through explicit phases (`clarify → refine → plan → approve → implement → self_check → commit → test → review → approve → PR → qa`),
Each task gets its own git worktree and branch; every phase is one Claude Code session (via the Agent SDK) running inside that worktree.
Humans step in only at declared checkpoints (HIL), from a web UI or Telegram. Everything is observable live.

## Requirements

- Node 22.x (uses `node:sqlite`), npm
- Claude Code CLI installed and logged in (`claude`); the SDK spawns it
- git; `gh` (GitHub CLI) for PRs, PR feedback and cloning repos from GitHub

## Install & run

One command on Ubuntu (installs Node 22, `gh` and Claude Code when missing, clones this repo into `~/.sdlc/app`, builds it and registers a systemd user service that starts at boot):

```bash
curl -fsSL https://raw.githubusercontent.com/ngoryachev/sdlc/main/deploy/install.sh | bash
```

The server runs from its own checkout, `~/.sdlc/app`, never from a working copy. That is what makes it safe to develop sdlc with sdlc: tasks and your own edits change a clone (`~/.sdlc/repos/...` or wherever you work), while the running server keeps its code, pipelines and prompts until you update it:

```bash
bash ~/.sdlc/app/deploy/update.sh     # pull → build → test → back up the database → restart; any failure leaves the old version running
journalctl --user -u sdlc -f          # logs; failed HTTP requests are logged with their reason
```

A data directory has one server: a second `sdlc serve` on the same `~/.sdlc` refuses to start (it would resume the same tasks in parallel). For experiments run it on its own data: `SDLC_HOME=$(mktemp -d) node server/dist/cli/index.js serve --port 7400`.

From a working copy, for development:

```bash
npm install
npm run build                # shared + server + ui
SDLC_HOME=/tmp/sdlc-dev node server/dist/cli/index.js serve --port 7400
# dev: npm run dev (tsx watch + vite on :5173 proxying /api to :7337)
```

On first start the server generates an access token and prints a login link `http://…:7337/?t=<token>`.
Open it once per browser (cookie is set). Config lives in `~/.sdlc/config.yaml` (created on first save), data in `~/.sdlc/data/`, the files given to a repository in Settings in `~/.sdlc/files/<repo>-<hash>/` (one directory per repository).
The file stores only values that differ from the shipped defaults, so a later change of a default reaches an existing installation. Every save writes a temporary file next to it and renames that over the config, so an interrupted save leaves the previous file, never half of the new one. A config written before phase limits were turned off is migrated once when it is loaded, and the file is rewritten in the process (comments and unrecognised keys are not kept): a recorded `limits: { phases: pipeline }` becomes `off` and a recorded `task_budget_usd: 20` becomes the current default; after that a `pipeline` chosen in Settings stays.

```yaml
# ~/.sdlc/config.yaml (all keys optional; the file keeps only what differs from the defaults)
server: { host: 0.0.0.0, port: 7337, public_url: http://192.168.1.10:7337 }   # host 0.0.0.0 to open from a phone
default_pipeline: standard
max_parallel_tasks: 10
max_loops: 15              # cap on test→implement / review→implement loops before escalating (overrides pipelines)
recheck_scope: delta       # a repeat pass of review/test/qa checks only what changed since its previous pass (full: everything again)
task_budget_usd: 100       # or off; overall cap per task, checked before each Claude phase starts
# limits: { phases: pipeline }   # phase limits are off by default: max_turns / max_budget_usd from the pipelines are ignored unless this is set
subagent_timeout: 30m      # how long one subagent of a phase may run (m | h | d) before sdlc stops it; the phase result then says its part was not checked
merge_method: merge        # merge | squash | rebase, used by Land
models: { default: opus, effort: high, phases: { review: { model: sonnet } } }   # also editable in the UI (Settings)
archive_after_days: 7     # merged/closed/aborted tasks not updated for this many days leave the task list (GET /api/tasks) for its archive (?archived=1, "show merged / closed" in the UI); 0 = at once, at most 36500
cleanup: never            # never (default: remove explicitly, UI button or `sdlc cleanup`) | on_pr (also after Abort; on_approve is a legacy synonym). Merged or closed PRs always remove the worktree (the branch of a closed PR stays); an open PR or a ready-to-land task keeps it
repos:
  - name: shop
    path: /home/me/Develop/shop
    gh_user: me             # GitHub account for this repo (auto-detected; editable in Settings)
    jira_url: https://company.atlassian.net   # optional; makes the issue key of a task a link (editable in Settings)
    files:                  # files the phases of this repo need but that are not in git; upload them in Settings
      - { env: KEYSTORE, path: /home/me/.sdlc/files/shop-8d9001d32c/release.jks }   # $KEYSTORE is the path, for every phase of a task in this repo
pr_sync_interval: 3m      # background tick: the automations below, then the check of PR states and merged branches (off disables both)
automations:              # rules "event → condition → action", evaluated on every tick; also editable in Settings (Automations)
  - name: review-team-prs   # unique; cannot be changed later (the record of what the rule already fired for is kept under it)
    enabled: true           # default true
    on: pr_open             # the event: an open pull request (the only one for now)
    repos: [shop]           # `name` of entries in `repos:`
    where:
      authors: [alice, bob] # GitHub logins, at least one
      draft: false          # default false: draft pull requests are skipped
      base: []              # default []: any base branch
    do:
      pipeline: review-pr   # the task that is started for the pull request
      review_mode: line     # default line
    limit:
      per_tick: 2           # default 2: tasks this rule starts per tick, over all its repos
telegram: { enabled: true, bot_token: "123:abc", chat_id: "42" }   # or env SDLC_TELEGRAM_TOKEN
```

Per-repository settings in `<repo>/.sdlc.yaml`:

```yaml
test_command: npm test          # hint for the agentic `test` phase (it finds the test setup itself when unset)
setup_command: npm ci           # run once in every new worktree (dependencies); task creation fails if it fails
base_branch: main               # default base; the task form can override (remote/branch)
allow: ["Bash(make *)"]         # extra allow rules for phases that are not in bypassPermissions
copy_untracked: [.env]          # copied from the main checkout into every worktree of this repo (new, adopted, or re-attached for a PR round)
review_mode: line               # line (default) | conceptual
post_review: false              # post line-level findings to the GitHub PR
```

## Using it

- Web UI: create a task (prompt, repo — local or cloned from GitHub via `gh`, base remote/branch, pipeline, review mode, models for this task). A task works on a new branch, an existing branch, or a **pull request** (its head branch becomes the task branch, its base the task base; the prompt then defaults to the PR title and body). Any task runs a **segment** of its pipeline (from phase / to phase); phases outside it are recorded as skipped, and the prompt may be omitted when the segment starts after `implement` on an existing branch (a short summary of the branch is generated). Watch phases live, pause / inject a message / abort. **Land** merges the task branch into its base (through the PR when there is one, otherwise a local merge + push), removes the worktree and the branch, status `merged`.
- Delivery. A task whose pipeline finished without a PR shows as **ready to land**; the dashboard hides only merged, closed and aborted tasks; those older than `archive_after_days` are not even sent until "show merged / closed" loads them page by page. **Create PR** pushes the branch and opens a PR into its base (after catching up with commits merged into the branch on GitHub). **Land** merges (through the PR when there is one), moves tasks stacked on the branch onto its base (their PRs are retargeted on GitHub before the branch is deleted; with a stack only `merge` is allowed, and running stacked tasks block it), then removes the worktree and the branch. **Close** drops a task without merging (closes its PR, optionally deletes the branch). A background sync (every `pr_sync_interval`, after the automation rules of that tick) turns PRs merged or closed on GitHub into `merged`/`closed` with the same cleanup, follows base changes made on GitHub, and notices branches merged by hand. The task page shows the base chain and the tasks stacked on the branch.
- Automations (Settings → Automations, or `automations:` in the config). A rule says: for open pull requests in these repositories, opened by these authors (optionally only into these base branches, optionally drafts too), start a task with this pipeline, `review-pr` by default, so nobody has to create it by hand. While you type in the Authors field of the form, it suggests the authors of recent pull requests and the assignees of the ticked repositories; any other login can still be typed. The rules run on the background tick (`pr_sync_interval`): each tick first evaluates the enabled rules and then reconciles the tasks with GitHub; the manual sync (`sdlc sync`, the Sync button) only reconciles, and with `pr_sync_interval: off` neither happens. A pull request the repository's account has already reviewed is skipped. A rule fires **once per pull request, forever**: what it fired for is kept in a ledger keyed by the rule name and `<repo>#<number>`, so closing the task, or closing and reopening the pull request, does not start another one; the ledger is also kept when the rule is deleted, which is why a rule cannot be renamed. On first enable every matching open pull request qualifies, oldest first, and `limit.per_tick` spreads that backlog over the ticks. A pull request that already has an active task is left alone and looked at again on later ticks; a pull request whose task could not be started (and a repository `gh` could not list) is logged with the rule name as `[automation <name>] …` and tried again on the next tick, without holding up the other pull requests, repositories or rules. Automation-created tasks follow the ordinary reviewer behaviour, including approve-on-clean; findings are posted only through the human checkpoint. Any other pipeline than a review one does to the pull request's branch whatever that pipeline does, with its own checkpoints or none. Each rule lists the tasks it started, and such a task says "created by automation <name>" on its page.
- GitHub accounts. Every repository has its own account (`repos[].gh_user`, auto-detected as the first logged-in `gh` account that can push there); all pushes, PRs and merges for that repository use its token, whatever account is active in `gh`. The repository picker lists cloned repositories first, then every repository the selected account can see (own, collaborator, organisations); picking one that is not cloned clones it with that account.
- Models and effort: Settings holds global defaults and per-phase-type values (list from the CLI via `supportedModels()`); a task can override them for its own phases (form or task page). They are resolved when each phase starts, so edits apply to the next phase of any task.
- HIL queue (`/hil`): refine the prompt (Claude's clarifying questions; a blank answer leaves that one to the implementer), approve or edit the plan, decide on the result item by item (every review finding or QA issue is **fix** → back to the implementer with exactly those items, **post** → published on the pull request, or **skip**), answer Claude's questions, handle escalations. A reviewer task also picks the GitHub review event (comment / approve / request changes). Keyboard: `a` approve, `r` comment, `Ctrl+Enter`, `j/k`. A checkpoint with nothing to decide never reaches the queue: when the defaults would fix and publish nothing (a clean or `nit`-only review verdict) or when `clarify` asked no question, the pipeline answers it itself with exactly those defaults (`answered … via auto`, the reason in the task log), so no card and no notification go out and the run goes on. A clean review on a reviewer task then sends GitHub the `approve` event — turn **Approve on GitHub when the review is clean** off (`sdlc new --no-approve-on-clean`) to be asked anyway. Anything above a `nit`, a failed or missing review, and a QA gate (it exists only when QA reported issues) always stop at the checkpoint, as does a pull request opened by the very account sdlc reviews it with (GitHub refuses that approval; if it is sent anyway the review goes out as a comment and a warning is logged).
- Subagents. A phase ends only after every subagent its session launched has finished and the session has read the answers: launches are made synchronous, and for the ones that still run in the background (a resumed subagent, an agent defined with `background: true`) sdlc holds the result back until they have reported. Background commands do not hold a phase. A subagent that runs longer than `subagent_timeout` is stopped. sdlc itself then adds to the phase result (the `summary` of review, test and qa, the text of the other phases) which subagents did not finish or whose answers may have been missed; the verdict stays as the model gave it. A review with such a list is never approved or answered automatically, and the next pass covers the whole branch again.
- `self_check` continues the implement session: the implementer re-reads its own diff against the request and plan, fixes gaps, and reports a checklist (best effort, never blocks).
- The `test` phase is an agent, not a command: it reads the diff, runs the existing suite, writes tests for the changed behaviour (in the project's framework, or a minimal native one), and returns `pass|fail|skipped`; `fail` loops back into the implement session with the defects. The pull request is opened right after the tests, before review, so review and everything after it happen on the PR. The `review` verdict follows its findings: any `blocking` or `should_fix` finding means `request_changes` and one more implement round; `nit` only means `approve`. Fixes picked by the human at `approve_result` go implement → commit → push → review (`then_goto: review`, the test phase is not repeated); the `publish` phase posts the findings marked `post`. A best-effort `qa` phase then exercises the change end to end (dev server, HTTP, CLI, consumer script), posts its report as a PR comment and opens a gate only when it found a `blocking` or `should_fix` issue; fixes from that gate return straight to QA. The QA verdict follows its issues the same way: `nit`-only issues never open the gate, whatever verdict the model wrote. A repeat pass of review, test or qa is told what it saw last time and checks only the diff since then (`recheck_scope: delta`). Neither phase needs any repo config.
- When its segment is done the task is `pr_open` and the background sync keeps watching the PR. A task whose segment contains `implement` (the author side) gets new review comments as a `pr_feedback` request, comment by comment **fix** or **skip**; the fixes go through the rest of its segment and are pushed, and the reviewers get one "addressed" comment per round. A task that only reviews (the reviewer side, e.g. `review-pr`) starts its review again when the PR gets new commits, narrowed to them, and the findings again wait for you before anything reaches the PR. New commits that arrive while its checkpoint is still open make that checkpoint stale: it is dropped (it never counts as your answer, and an answer sent meanwhile is refused instead of being applied to the old diff) and the fresh checkpoint links back to it. While a reviewer task is `pr_open`, its status chip shows what the account sdlc reviews that repository with last decided on the pull request, whether sdlc published that review or you submitted it on GitHub: `approved` (only while the approval sits on the current head; new commits drop it), `reject` (changes requested) or `comment` (reviewed with comments, neither approved nor rejected). It follows GitHub's own counting: the account's latest approval, change request or dismissal decides, a later comment or thread reply does not replace it, and `comment` shows only when there is none of those; a dismissed review, no review, or other people's reviews leave the plain `pr_open`. `reject` and `comment` stay after new commits until the account reviews again. The mark is read by the background sync (or **Sync with GitHub**), so it appears on the tick after the review was published. An author-side task shows `approved` from GitHub's overall review decision instead. **Poll PR comments** (`sdlc pr <task>`, Telegram `/pr <task>`) does the author-side check on demand. **Request changes…** takes a text and sends an already delivered task (`pr_open` or `succeeded`) straight back to `implement` — the same route the `pr_feedback` fixes take, but without GitHub, which is the only way for a task without a PR and for comments written from the account sdlc itself works with. A reviewer task stops when you press **Stop tracking** (`sdlc close <task>`): the pull request and the branch are somebody else's, so they are never touched — the worktree goes, the task becomes `closed`, the PR stays open on GitHub and its new commits are no longer re-reviewed.
- Telegram: the bot posts each HIL request with Approve/Abort buttons and an Open link. `/status` lists active tasks.
- CLI mirrors the UI and talks to the running server (falls back to in-process when no server): `sdlc new "<prompt>" --repo <path> [--pipeline quick] [--base origin/main] [--no-approve-on-clean]`, `sdlc new … --from <phase> --to <phase> --branch <existing>`, `sdlc new --repo <path> --pr <n> [--pipeline review-pr]`, `sdlc land <task> [--method squash]`, `sdlc create-pr <task> [--title …] [--draft]`, `sdlc close <task> [--delete-branch] [--keep-pr]`, `sdlc sync`, `sdlc list`, `sdlc show <task>`, `sdlc hil`, `sdlc hil-show <hil> [--diff]`, `sdlc approve <hil> [--title …] [--prompt …|--plan file]`, `sdlc changes <hil> -m "…"`, `sdlc answer <hil> --answer "q=a"`, `sdlc decide <hil> retry|resume|skip|abort`, `sdlc pause|resume|abort|inject <task>`, `sdlc pr <task>`, `sdlc tail <task>`, `sdlc cleanup <task>` (remove the worktree; the branch stays).
- Dev: `sdlc run-phase --repo <dir> --prompt-file prompts/plan.md --mode dontAsk --write-scope '.sdlc/**'` runs one phase and prints the stream.

## Bitbucket Cloud repositories

sdlc can open and follow pull requests on bitbucket.org through the Bitbucket Cloud API. A repository whose `origin` (or first remote) points at `bitbucket.org` (`https://[user@]bitbucket.org/ws/repo(.git)`, `git@bitbucket.org:ws/repo(.git)` or `ssh://git@bitbucket.org/ws/repo`) is handled this way; every other repository still goes through `gh`.

- Clone the repository yourself, then register it by its local path: `POST /repos {"path": "/path/to/clone"}` (the picker and "clone from GitHub" only know GitHub).
- Give sdlc an Atlassian API token with the scopes **read/write repository** and **pullrequest:write**, as `BITBUCKET_EMAIL` (your Atlassian account email) and `BITBUCKET_API_TOKEN`. Put them in the file named by `SDLC_SECRETS_FILE` (recommended), or in the sdlc service environment (`KEY=value` lines; `#` comments, `export ` and quotes allowed). From that file sdlc reads only these two keys and nothing else; a key set in the environment wins over the file; the file is re-read on every use, so a rotated token needs no restart. Either way the two keys are kept out of Claude phases, shell steps and `setup_command`, like sdlc's own `SDLC_*` settings (a shell step or `setup_command` gets them only when `env_allow` names them). Without them every Bitbucket call fails with a message saying so.
- Git over HTTPS: while a token is found, sdlc's own fetch and push to `https://bitbucket.org` use a credential helper (user `x-bitbucket-api-token-auth`) that reads the token from the git child's environment; inherited bitbucket.org helpers are reset for those calls. The token never goes into remote URLs, `.git/config` or command lines. SSH remotes need nothing.

What works: opening the PR (an open PR from the same branch is reused), reading it and syncing its state (merged on Bitbucket → `merged`, declined or superseded → `closed`), base changes made on Bitbucket, PR comments (the `comment` and QA report steps, "addressed" comments), retargeting stacked PRs, declining the PR on **Close**, push and fetch over HTTPS, and **Land**:
- Methods: `merge` (a merge commit) and `squash`. `rebase` is refused before anything is sent: Bitbucket Cloud has no rebase merge, and its `fast_forward` is a different strategy, so sdlc does not substitute it.
- A draft PR is undrafted before the merge (best effort, like `gh pr ready`: if that fails, the merge's own error is what you see).
- Bitbucket is asked to keep the source branch (`close_source_branch: false`); sdlc's cleanup deletes it, after stacked PRs were retargeted, as it does for GitHub.
- A refusal from Bitbucket (conflicts, merge checks or restrictions) comes back as a 409 with Bitbucket's message; the task stays `pr_open`.
- When Bitbucket queues the merge (202), sdlc polls its task status (every 3 s, for up to 90 s). If the merge is still running at that point, land fails with "still in progress" and changes nothing; the next sync sees the PR merged and marks the task `merged` (with the usual cleanup).
- State sync covers PRs merged by a human in the Bitbucket web UI too: the task becomes `merged`, its worktree and branch are removed.

What is skipped or reduced:
- Automations, PR-author and assignee suggestions: Bitbucket repositories list no pull requests and no logins.
- PR feedback: review comments from Bitbucket are not pulled into `pr_feedback` requests (only the PR state is read).
- Publishing a review: the findings go out as one plain PR comment, with the inline findings as `path:line` text; there is no review verdict (approve / request changes) and no inline anchor. The `publish` result says what was posted (or `nothing posted` for an approval with nothing said) and that the verdict was not sent.

## Pipelines

`pipelines/*.yaml` (add your own dirs via `pipelines_dirs`). Phase types:

| type | keys |
|---|---|
| `claude` | `prompt` (md, templated), `permission_mode`, `allowed_tools`, `disallowed_tools`, `write_scope`, `output_schema`, `artifacts`, `session: fresh \| {resume: <phase>}`, `mode`, `fail_if`, `max_turns`, `max_budget_usd`, `model`, `effort` |
| `shell` | `command` (templated, runs in the worktree), `timeout_sec`, `tail_lines` |
| `hil` | `hil: refine_prompt \| approve_plan \| approve_result`, `back_to`, `then_goto` (fast return: after `back_to` only git phases run until this phase), `timeout` |
| `git` | `git: commit \| push \| pr \| comment \| review`, `message`, `pr: {draft, title, body}`, `body` (comment template); `review` publishes the findings marked `post` at the last `approve_result` |

Flow control on any phase: `when: <expr>` (skip when false), `on_fail: { retry, back_to, feedback, max_loops, then: hil|fail|continue }` (`continue` skips a best-effort phase), `on_success: { goto }`.
`back_to` resumes the target phase's Claude session with `feedback` as the next message — that's how test output and review findings reach the implementer with full context.

Templates: `{{task.prompt}}`, `{{task.base_ref}}`, `{{task.jira_key}}`, `{{task.jira_url}}`, `{{task.branch_url}}` (empty when the task has none), `{{phases.<name>.output|structured|status|attempt}}`, `{{artifacts.<name>}}`, `{{hil.<phase>.comment}}`, `{{loop.feedback}}`, `{{recheck.note}}` (set on a repeat pass), `{{repo.test_command}}`; `{{x?}}` for optional.
Expressions: `repo.test_command`, `structured.verdict == 'request_changes'`, `!a && (b || c)`.

Shipped: `standard` (all checkpoints), `quick` (no separate plan), `auto` (no checkpoints, no PR; for trivial tasks), and two presets that are segments of `standard`: `review-pr` (`extends: standard`, `segment: {from: review, to: publish}`: review someone's PR) and `fix-pr` (`segment: {from: implement, to: pr}`, `wait_for_feedback: true`: fix review comments on a PR). A pipeline's `segment` is the default slice a task runs; the task form can narrow or widen it.

Language: phases write what they produce — titles, plans, summaries, findings, QA reports, pull request and comment bodies — in English, whatever language the task is written in and whatever `~/.claude/settings.json` says about the answer language (`prompts/system/common.md` plus a reminder in every prompt whose output is published). That is what goes on GitHub; a human reads a checkpoint in their own language with **Translate** in the UI.

Branches are named `sdlc/<slug>-<id>` where the slug is a 2–5 word English summary of the task (a short haiku call at creation; clarify's `branch` field after refine), as long as the branch has not been pushed.

Jira issue key: the first `ABC-123`-shaped token in the task prompt (standards such as `UTF-8` or `CVE-2024` are skipped) is stored on the task and carried into the branch (`sdlc/<KEY>-<slug>-<id>`, set at creation so it survives a failed or slug-less naming call), the published pull request title and every commit subject sdlc writes — each only when the text does not already contain the key. A prompt without a key changes nothing.

Links: given `repos[].jira_url` for the repository, the key becomes a link to `<jira_url>/browse/<KEY>`; a branch sdlc has pushed (or that hangs on a pull request) links to `https://github.com/<slug>/tree/<branch>`, until delivery deletes that branch. Both appear on the task page, on the checkpoint, as Telegram buttons next to **Open**, and in the pull request body (`{{task.jira_url?}}` / `{{task.branch_url?}}` in `prompts/pr_body.md`, each on a line that disappears when it has nothing to show — a custom body template shows them once it uses those variables). Each is left out entirely when anything it needs is missing, so no surface ever shows a link that leads nowhere.

Base ref: `--base origin/main` or a local branch such as `--base feature/x` (a name whose first segment is not a remote is a local branch). A local-only base is pushed before the PR is created, since GitHub needs it on the remote.

## Safety

- Every phase runs in the task's worktree; `.sdlc/` (plan, transcripts) is excluded from git.
- A PreToolUse hook denies writes outside the worktree / `.git`, enforces `write_scope`, and blocks `git push`, `git commit --amend`, `sudo`, `rm -rf /|~`, `curl | sh` in every mode. `Bash(git commit*)`/`Bash(git push*)` are additionally denied in implement phases; the orchestrator commits.
- The pipelines' per-phase `max_turns`/`max_budget_usd` are ignored unless `limits: { phases: pipeline }` is set, so a phase is never cut off mid-answer by default. `task_budget_usd` is the overall cap per task: it is checked before each Claude phase starts (`server/src/engine/engine.ts`) and escalates to a human instead of interrupting a running phase. `max_parallel_tasks` caps how many tasks run at once.
- **A phase's environment** comes in three layers (`filteredEnv` in `server/src/claude/runner.ts`), for Claude phases, shell phases and `setup_command` alike: the user's **login shell** at the bottom — read once at startup by running `$SHELL -ilc` and taking its `env`, so a toolchain that only `~/.bashrc` sets up (`JAVA_HOME`, `ANDROID_HOME`, sdkman/nvm) works in a phase just as it does in a terminal; then the **server's own environment** (API keys for skills and MCP servers, e.g. from `~/.sdlc/env` or the unit), which wins over the shell; then the **repository's files** (below) on top. `PATH` is merged rather than replaced: the server's entries first, then the shell's that are not already there. sdlc's own `SDLC_*` settings are stripped (`env_allow` passes a named one through to shell phases and `setup_command`; a Claude phase never gets one, and from the shell they never pass at all), as are variables that only describe an interactive session (`PS1`, `PWD`, `TERM`, …). Reading the shell is best-effort — on failure one warning is logged and phases run with the server's environment only — and it is cached for the process, so an edit to `~/.bashrc` needs a server restart. `~/.sdlc/env` is therefore only needed for what your terminal does not already have.
- A repository can be given **files** in Settings (Repositories → files): a keystore, a service-account JSON, an `.env` of secrets. Each one is uploaded (at most 10 MB) to `~/.sdlc/files/<repo>-<hash>/` — one `0700` directory per registered repository, the hash of its name keeping two repositories apart — with mode `0600` — outside the repository and outside every worktree — and bound to an environment variable name. Every Claude phase, shell phase and `setup_command` of a task in that repository then runs with that variable holding the file's absolute path, so a phase uses it as `cp "$KEYSTORE" app/release.jks` or `gradle -Pkeystore="$KEYSTORE"`. A name starting with `SDLC_` is refused (those are stripped from a phase's environment, so it would never arrive), and so is one the phase itself needs to run (`PATH`, `HOME`, `SHELL`, `NODE_OPTIONS`, …), since the file env is merged last and would replace it; the contents are never shown in the UI and never returned by any route — only the name, size and date. A file that has gone missing on disk is a warning on the task and leaves its variable unset, it does not fail the phase.
- Claude phases load settings, skills, plugins and MCP servers like an interactive `claude` (`setting_sources: [user, project, local]`); the repo's `.mcp.json` servers start without the approval prompt.

## Tests

`npm test` — unit tests (templates, expressions, schema, store, hooks) and end-to-end pipeline tests against a scratch git repo with a scripted fake Claude runner (`test/fakes/fake-runner.ts`). No API calls.

## Deploy on a server

`SDLC_UNIT=system bash deploy/install.sh` does the same install with a system-wide unit (`deploy/sdlc.service`) and a public-safe `~/.sdlc/config.yaml`
(`token_in_url: false`, `pr_feedback_from: collaborators`). Then:

- **Auth:** `gh auth login`; for Claude either log in once with `claude`, or put `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token` on your laptop) into `/etc/sdlc.env` (`~/.sdlc/env` for the user unit). Never set `ANTHROPIC_API_KEY` there unless you want API billing.
- **Access:** simplest is a VPN (Tailscale) with `server.host: 0.0.0.0` and no proxy. For a public host use `deploy/Caddyfile` (HTTPS + basic auth, long random password) plus `deploy/fail2ban/` (bans IPs after 5 × 401), and keep `token_in_url: false`: the sdlc token is then entered once per device in the login form and never travels in URLs or Telegram links.
- **Blast radius to keep in mind:** whoever can open the UI can run code on this server as the sdlc user with its `gh` and Claude credentials. Claude phases run with full permissions (Bash, network, reads anywhere); only Write/Edit outside the task worktree and a short list of dangerous commands are blocked by hooks, phases get the server's environment except `SDLC_*`, and PR comments are only ingested from repository collaborators by default.
