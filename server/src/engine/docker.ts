import { execFile } from 'node:child_process';
import type { TaskStatus } from '@sdlc/shared';

/**
 * Docker compose stacks started by phase agents inside a task worktree. When the task ends they are stopped and
 * removed by container ID: compose project names repeat across worktrees (every worktree of a repo has the same
 * folder layout) and across folders outside `.sdlc-worktrees`, so `docker compose -p <name> down` could take down
 * someone else's stack. Volumes are never removed (no `-v`, `--volumes`, `volume rm`): a task retried later keeps
 * its data.
 */

export interface DockerResult { stdout: string; stderr: string; code: number }
/** Runs `docker <args>`. A missing binary (or another spawn failure) rejects; a non-zero exit resolves with its `code`. */
export interface DockerClient { run(args: string[]): Promise<DockerResult> }

export class CliDocker implements DockerClient {
  run(args: string[]): Promise<DockerResult> {
    return new Promise((resolve, reject) => {
      execFile('docker', args, { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (!err) { resolve({ stdout: String(stdout), stderr: String(stderr), code: 0 }); return; }
        const code = (err as NodeJS.ErrnoException & { code?: unknown }).code;
        if (typeof code === 'number') { resolve({ stdout: String(stdout), stderr: String(stderr), code }); return; }
        // ENOENT (no docker binary), a timeout (killed, code null), maxBuffer…
        reject(new Error(`docker not available: ${err.message}`));
      });
    });
  }
}

/** Task statuses after which a task's compose containers are stopped. `pr_open` and `succeeded` keep them. */
export const DOCKER_STOP_STATUSES: readonly TaskStatus[] = ['merged', 'closed', 'aborted', 'failed'];

export interface ComposeContainer { id: string; project: string; workingDir: string }

export const PS_FORMAT = '{{.ID}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.project.working_dir"}}';

const fail = (what: string, r: DockerResult) => new Error(`docker ${what} exited with ${r.code}${r.stderr.trim() ? `: ${r.stderr.trim()}` : ''}`);

export function parsePs(stdout: string): ComposeContainer[] {
  const out: ComposeContainer[] = [];
  for (const line of stdout.split('\n')) {
    const [id = '', project = '', workingDir = ''] = line.replace(/\r$/, '').split('\t');
    if (!id.trim() || !project.trim() || !workingDir.trim()) continue;
    out.push({ id: id.trim(), project: project.trim(), workingDir: workingDir.trim() });
  }
  return out;
}

/** All containers (running or not) that carry compose labels. */
export async function listComposeContainers(docker: DockerClient): Promise<ComposeContainer[]> {
  const r = await docker.run(['ps', '-a', '--format', PS_FORMAT]);
  if (r.code !== 0) throw fail('ps', r);
  return parsePs(r.stdout);
}

export function normWorktree(p: string): string { const s = p.replace(/\/+$/, ''); return s || '/'; }

/** The compose working dir is the worktree or a folder inside it. `t_abc` does not own `t_abcd`. */
export function inWorktree(workingDir: string, worktreePath: string): boolean {
  const w = normWorktree(worktreePath);
  const wd = normWorktree(workingDir);
  return wd === w || wd.startsWith(w === '/' ? '/' : `${w}/`);
}

/** The longest worktree path that contains `workingDir`, or null (nested worktrees: the inner one owns it). */
export function ownerOf(workingDir: string, worktreePaths: Iterable<string>): string | null {
  let best: string | null = null;
  for (const p of worktreePaths) if (inWorktree(workingDir, p) && (best === null || normWorktree(p).length > normWorktree(best).length)) best = p;
  return best;
}

export interface StopResult { stopped: number; projects: string[] }

/**
 * `docker stop` and `docker rm` the given containers by ID. Then, for each affected project with no container left
 * anywhere (any working dir), remove its networks; errors there are ignored (the network may be in use or gone).
 */
export async function stopContainers(docker: DockerClient, cs: ComposeContainer[]): Promise<StopResult> {
  if (!cs.length) return { stopped: 0, projects: [] };
  const ids = [...new Set(cs.map((c) => c.id))];
  const stop = await docker.run(['stop', ...ids]);
  if (stop.code !== 0) throw fail('stop', stop);
  const rm = await docker.run(['rm', ...ids]);
  if (rm.code !== 0) throw fail('rm', rm);
  const projects = [...new Set(cs.map((c) => c.project))].sort();
  let remaining: ComposeContainer[] | null = null;
  try { remaining = await listComposeContainers(docker); } catch { remaining = null; }
  if (remaining) {
    for (const p of projects) {
      if (remaining.some((c) => c.project === p)) continue;
      try {
        const ls = await docker.run(['network', 'ls', '-q', '--filter', `label=com.docker.compose.project=${p}`]);
        if (ls.code !== 0) continue;
        for (const net of ls.stdout.split('\n').map((s) => s.trim()).filter(Boolean)) await docker.run(['network', 'rm', net]).catch(() => undefined);
      } catch { /* the network step never fails the stop */ }
    }
  }
  return { stopped: ids.length, projects };
}

/** Stop the compose containers whose working dir is the worktree or inside it. */
export async function stopWorktreeStacks(docker: DockerClient, worktreePath: string): Promise<StopResult> {
  const all = await listComposeContainers(docker);
  return stopContainers(docker, all.filter((c) => inWorktree(c.workingDir, worktreePath)));
}
