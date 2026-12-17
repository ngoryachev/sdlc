import fs from 'node:fs';
import type { PhaseRun, ReviewFinding } from '@sdlc/shared';
import type { GitPhaseSpec } from '../pipeline/schema.js';
import { renderBody, renderTemplate } from '../pipeline/template.js';
import { resolvePipelineFile } from '../pipeline/loader.js';
import { commitAll, diffRightLines, push, pushBranch, remoteHasBranch } from '../git/git.js';
import { bitbucketSlugFromRemote } from '../git/bitbucket.js';
import { reviewBody, type ReviewEventName } from '../git/gh.js';
import { nowIso } from '../store/ids.js';
import type { PhaseContext, PhaseExecutor, PhaseOutcome } from './executor.js';
import { catchUpBeforePush } from './catchup.js';
import { withJiraKey } from '../engine/jira.js';
import { LINK_VARS, linkTemplateVars } from '../engine/links.js';

export class GitPhaseExecutor implements PhaseExecutor<GitPhaseSpec> {
  async run(phase: GitPhaseSpec, pr: PhaseRun, ctx: PhaseContext): Promise<PhaseOutcome> {
    const { task, events, config, github } = ctx;
    try {
      if (phase.git === 'commit') {
        const msg = withJiraKey(renderTemplate(phase.message ?? 'sdlc({{task.id}}): {{task.title}}', ctx.tpl), task.jiraKey) + `\n\nTask: ${task.id}`;
        const r = await commitAll(task.worktreePath, msg, config.git_author);
        pr.resultText = r.skipped ? 'nothing to commit' : `committed ${r.sha}`;
        if (r.sha) events.emit('git.committed', { taskId: task.id, sha: r.sha, message: msg.split('\n')[0]! }, { taskId: task.id, phaseRunId: pr.id });
        pr.endedAt = nowIso();
        return { kind: 'ok' };
      }
      const auth = await ctx.accounts.forRepo(task.repoPath);
      if (phase.git === 'push') {
        const remote = task.baseRemote ?? 'origin';
        await catchUpBeforePush(ctx, pr);           // commits pushed to the branch from outside sdlc: no non-fast-forward
        await push(task.worktreePath, remote, task.branch, auth);
        pr.resultText = `pushed ${task.branch} to ${remote}${auth.user ? ` as ${auth.user}` : ''}`;
        events.emit('git.pushed', { taskId: task.id, branch: task.branch }, { taskId: task.id, phaseRunId: pr.id });
      } else if (phase.git === 'comment') {
        if (!task.prNumber) { pr.resultText = 'no pull request; nothing to comment on'; pr.endedAt = nowIso(); return { kind: 'skipped' }; }
        const body = phase.body ? renderTemplate(fs.readFileSync(resolvePipelineFile(ctx.loaded, phase.body), 'utf8'), ctx.tpl) : renderTemplate(phase.message ?? '', ctx.tpl);
        if (!body.trim()) { pr.resultText = 'empty comment; skipped'; pr.endedAt = nowIso(); return { kind: 'skipped' }; }
        await github.prComment(task.repoPath, task.prNumber, body.slice(0, 60_000), auth);
        pr.resultText = `commented on PR #${task.prNumber}`;
      } else if (phase.git === 'review') {
        // publish what the human marked `post` at the latest approved result checkpoint
        if (!task.prNumber) { pr.resultText = 'no pull request; nothing to publish'; pr.endedAt = nowIso(); return { kind: 'skipped' }; }
        const hil = ctx.store.listHil({ taskId: task.id, status: 'answered' }).find((h) => h.payload.kind === 'approve_result' && h.payload.focus === 'review' && h.response?.decision === 'approve');
        if (!hil || hil.payload.kind !== 'approve_result' || !hil.response) { pr.resultText = 'no approved review; nothing to publish'; pr.endedAt = nowIso(); return { kind: 'skipped' }; }
        if (ctx.store.phaseRunsForRun(ctx.run.id).some((p) => p.phaseName === phase.name && p.status === 'succeeded' && p.resultText?.includes(hil.id))) { pr.resultText = `already published (${hil.id})`; pr.endedAt = nowIso(); return { kind: 'skipped' }; }
        const resp = hil.response;
        const chosen = (hil.payload.review?.findings ?? []).filter((_, i) => resp.findings?.[`review:${i}`] === 'post');
        // approving or requesting changes on your own pull request is rejected by GitHub: the author side only comments
        const event = (ctx.role === 'reviewer' ? (resp.reviewEvent ?? 'comment') : 'comment').toUpperCase() as ReviewEventName;
        const note = resp.comment?.trim() ?? '';
        if (!chosen.length && !note && event === 'COMMENT') { pr.resultText = 'nothing marked to publish'; pr.endedAt = nowIso(); return { kind: 'skipped' }; }
        const text = (f: ReviewFinding) => `**${f.severity}: ${f.title}**\n\n${f.description}${f.suggestion ? `\n\nSuggestion: ${f.suggestion}` : ''}`;
        const anchors = await diffRightLines(task.worktreePath, (ctx.tpl.task as { base_ref: string }).base_ref);
        const inline = chosen.filter((f) => f.file && f.line && anchors.get(f.file)?.has(f.line));
        const loose = chosen.filter((f) => !inline.includes(f));
        const body = [note, ...loose.map((f) => `${f.file ? `\`${f.file}${f.line ? `:${f.line}` : ''}\` ` : ''}${text(f)}`)].filter(Boolean).join('\n\n---\n\n');
        const comments = inline.map((f) => ({ path: f.file!, line: f.line!, body: text(f) }));
        let sent = event;
        try { await github.postReview({ cwd: task.repoPath, number: task.prNumber, event, body, comments }, auth); }
        catch (e) {
          // the PR turned out to be sdlc's own (the same account reviews and opened it): GitHub refuses the verdict,
          // but the review itself is worth keeping, so it goes out as a plain comment rather than failing the phase
          const msg = e instanceof Error ? e.message : String(e);
          if (event === 'COMMENT' || !/own pull request/i.test(msg)) throw e;
          sent = 'COMMENT';
          events.emit('engine.warning', { taskId: task.id, message: `GitHub refused ${event} on PR #${task.prNumber} (sdlc opened it itself); posted the review as a comment instead` }, { taskId: task.id, phaseRunId: pr.id });
          // a comment review needs words of its own, and a clean review has none: the reason stands in for them
          const why = `sdlc reviewed this pull request${chosen.length ? '' : ' and found nothing to report'}; the \`${event.toLowerCase()}\` verdict cannot be submitted on a pull request opened by the same account.`;
          await github.postReview({ cwd: task.repoPath, number: task.prNumber, event: 'COMMENT', body: body || why, comments }, auth);
        }
        pr.resultText = `published ${chosen.length} finding(s) on PR #${task.prNumber} as ${sent}${sent === event ? '' : ` (${event} refused: own pull request)`} (${inline.length} inline, ${loose.length} in the review text) from ${hil.id}`;
        if (await bitbucketSlugFromRemote(task.repoPath).catch(() => null)) {
          // Bitbucket has no review verdicts: the text went out as one plain comment, or nothing did (an approval with nothing said)
          const posted = !!(reviewBody({ event, body, comments }).trim() || comments.length);
          pr.resultText = `${posted ? `posted ${chosen.length} finding(s) on PR #${task.prNumber} as a plain comment (${inline.length} with a \`path:line\` reference)` : `nothing posted on PR #${task.prNumber}`} (verdict ${event} not sent: Bitbucket has no review verdicts) from ${hil.id}`;
        }
      } else {
        const remote = task.baseRemote ?? 'origin';
        // a local-only base branch cannot be the base of a PR: publish it first
        if (!task.baseRemote && !task.prNumber && !(await remoteHasBranch(task.worktreePath, remote, task.baseBranch, auth))) {
          await pushBranch(task.worktreePath, remote, task.baseBranch, auth);
          events.emit('git.pushed', { taskId: task.id, branch: task.baseBranch }, { taskId: task.id, phaseRunId: pr.id });
        }
        await catchUpBeforePush(ctx, pr);           // commits pushed to the branch from outside sdlc: no non-fast-forward
        await push(task.worktreePath, remote, task.branch, auth);
        events.emit('git.pushed', { taskId: task.id, branch: task.branch }, { taskId: task.id, phaseRunId: pr.id });
        if (task.prNumber) {
          // the PR exists: every loop only pushes; reviewers hear back once per round of their comments that was taken into work
          const prevPush = ctx.store.phaseRunsForRun(ctx.run.id).filter((p) => p.phaseName === phase.name && p.status === 'succeeded').at(-1);
          const round = ctx.store.listHil({ taskId: task.id, status: 'answered' }).find((h) => h.kind === 'pr_feedback' && h.response?.decision === 'approve');
          if (round?.answeredAt && round.answeredAt > (prevPush?.endedAt ?? '')) {
            const impl = ctx.store.latestPhaseRun(ctx.run.id, 'implement', ['succeeded']);
            await github.prComment(task.repoPath, task.prNumber, `sdlc addressed the review comments in the latest push.\n\n${impl?.resultText ?? ''}`.slice(0, 60_000), auth);
            pr.resultText = `pushed and commented on PR #${task.prNumber}`;
          } else pr.resultText = `pushed to PR #${task.prNumber}`;
          pr.endedAt = nowIso();
          return { kind: 'ok' };
        }
        const p = phase.pr ?? { draft: false, post_review: false };
        const draft = typeof p.draft === 'string' ? renderTemplate(p.draft, ctx.tpl) === 'true' : p.draft;
        const title = withJiraKey(renderTemplate(p.title ?? '{{task.title}}', ctx.tpl), task.jiraKey);
        // the branch was pushed a moment ago, inside this phase: {{task.branch_url}} only has a value now
        const bodyTpl = { ...ctx.tpl, task: { ...(ctx.tpl.task as Record<string, unknown>), ...linkTemplateVars(ctx, task) } };
        const body = p.body ? renderBody(fs.readFileSync(resolvePipelineFile(ctx.loaded, p.body), 'utf8'), bodyTpl, LINK_VARS) : `Task: ${task.id}`;
        const created = await github.prCreate({ cwd: task.repoPath, head: task.branch, base: task.baseBranch, title, body, draft }, auth);
        task.prUrl = created.url; task.prNumber = created.number;
        // best effort: the author is shown next to the PR link; a failed lookup leaves it null for sync to fill in
        task.prAuthor = (await github.prView(task.repoPath, created.number, auth).catch(() => null))?.author?.login ?? null;
        pr.resultText = created.url;
        events.emit('git.pr_created', { taskId: task.id, url: created.url, number: created.number }, { taskId: task.id, phaseRunId: pr.id });
      }
      pr.endedAt = nowIso();
      return { kind: 'ok' };
    } catch (e) {
      pr.error = e instanceof Error ? e.message : String(e);
      pr.endedAt = nowIso();
      return { kind: 'failed', error: pr.error };
    }
  }
}
