import type { DockerClient, DockerResult } from '../../server/src/engine/docker.js';

export interface FakeContainer { id: string; project: string; workingDir: string; running?: boolean }
export interface FakeNetwork { id: string; project: string }

/**
 * An in-memory docker: `ps -a --format …`, `stop`, `rm`, `network ls -q --filter label=…`, `network rm`. Every call
 * is recorded in `calls`. `fail` simulates a missing binary (`'enoent'`, the promise rejects like `CliDocker`) or a
 * non-zero exit, optionally only for one subcommand (`on: 'ps' | 'stop' | 'rm' | 'network'`).
 */
export class FakeDocker implements DockerClient {
  containers: FakeContainer[] = [];
  networks: FakeNetwork[] = [];
  calls: string[][] = [];
  fail: 'enoent' | { code: number; on?: string } | null = null;
  /** Only `network rm` fails (non-zero exit), to check that the network step never fails a stop. */
  failNetworkRm = false;

  constructor(containers: FakeContainer[] = [], networks: FakeNetwork[] = []) {
    this.containers = containers.map((c) => ({ running: true, ...c }));
    this.networks = [...networks];
  }

  add(...cs: FakeContainer[]): this { for (const c of cs) this.containers.push({ running: true, ...c }); return this; }
  ids(): string[] { return this.containers.map((c) => c.id).sort(); }
  /** The calls of one subcommand (`stop`, `rm`, `ps`, `network`). */
  callsOf(sub: string): string[][] { return this.calls.filter((c) => c[0] === sub); }

  async run(args: string[]): Promise<DockerResult> {
    this.calls.push([...args]);
    await Promise.resolve();
    if (this.fail === 'enoent') throw new Error('docker not available: spawn docker ENOENT');
    if (this.fail && (!this.fail.on || this.fail.on === args[0])) return { stdout: '', stderr: 'Cannot connect to the Docker daemon', code: this.fail.code };
    const ok = (stdout = ''): DockerResult => ({ stdout, stderr: '', code: 0 });
    switch (args[0]) {
      case 'ps':
        return ok(this.containers.map((c) => `${c.id}\t${c.project}\t${c.workingDir}\n`).join(''));
      case 'stop':
        for (const id of args.slice(1)) { const c = this.containers.find((x) => x.id === id); if (c) c.running = false; }
        return ok(args.slice(1).join('\n'));
      case 'rm': {
        const ids = new Set(args.slice(1));
        const running = this.containers.filter((c) => ids.has(c.id) && c.running);
        if (running.length) return { stdout: '', stderr: `container ${running[0]!.id} is running`, code: 1 };
        this.containers = this.containers.filter((c) => !ids.has(c.id));
        return ok([...ids].join('\n'));
      }
      case 'network': {
        if (args[1] === 'ls') {
          const f = args.find((a) => a.startsWith('label=com.docker.compose.project='));
          const project = f?.slice('label=com.docker.compose.project='.length);
          return ok(this.networks.filter((n) => project === undefined || n.project === project).map((n) => `${n.id}\n`).join(''));
        }
        if (args[1] === 'rm') {
          if (this.failNetworkRm) return { stdout: '', stderr: 'network has active endpoints', code: 1 };
          this.networks = this.networks.filter((n) => !args.slice(2).includes(n.id));
          return ok();
        }
        return { stdout: '', stderr: `unknown: network ${args[1]}`, code: 1 };
      }
      default:
        return { stdout: '', stderr: `unknown command: ${args[0]}`, code: 1 };
    }
  }
}
