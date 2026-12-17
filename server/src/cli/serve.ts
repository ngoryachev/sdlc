import type { Command } from 'commander';
import { serve } from '@hono/node-server';
import { createApp } from '../app.js';
import { createHttpApp, ensureToken } from '../http/app.js';
import { startNotifierHub, ConsoleNotifier } from '../notifiers/hub.js';
import type { Notifier } from '../notifiers/types.js';
import { TelegramNotifier } from '../notifiers/telegram.js';
import { loadConfig, parseDuration } from '../config/config.js';
import { acquireServerLock } from './lock.js';
import { initShellEnv } from '../claude/shell-env.js';
import { backgroundTick } from '../engine/automations.js';

export function registerServe(program: Command) {
  program.command('serve').description('Start the orchestrator: engine + API + UI')
    .option('--port <n>', 'port').option('--host <h>', 'bind address')
    .action(async (o) => {
      // before the database is opened: a second server on the same data would resume the same tasks in parallel
      let unlock: () => void;
      try { unlock = acquireServerLock(loadConfig().data_dir); }
      catch (e) { console.error(`[sdlc] ${e instanceof Error ? e.message : String(e)}`); process.exit(1); }
      process.on('exit', unlock);
      // the bottom layer of every phase's environment, read once here and not in createApp(): the test suites must not spawn a shell
      initShellEnv();
      const app = createApp();
      if (o.port) app.config.server.port = Number(o.port);
      if (o.host) app.config.server.host = o.host;
      const token = ensureToken(app);
      const publicUrl = app.config.server.public_url ?? `http://${app.config.server.host === '0.0.0.0' ? 'localhost' : app.config.server.host}:${app.config.server.port}`;
      const notifiers: Notifier[] = [new ConsoleNotifier()];
      if (app.config.telegram.enabled && app.config.telegram.bot_token) notifiers.push(new TelegramNotifier(app, { botToken: app.config.telegram.bot_token, chatId: app.config.telegram.chat_id, token: app.config.server.token_in_url ? token : null }));
      app.notifiers = notifiers;
      const stop = startNotifierHub(app, notifiers, publicUrl);
      const hono = createHttpApp(app);
      const server = serve({ fetch: hono.fetch, hostname: app.config.server.host, port: app.config.server.port }, (info) => {
        console.log(`sdlc serve listening on http://${info.address}:${info.port}`);
        if (app.config.server.token_in_url) console.log(`open: ${publicUrl}/?t=${token}`);
        else console.log(`open: ${publicUrl}/  (token login via URL disabled; paste the token from config.yaml into the login form once per device)`);
      });
      await app.engine.recover();
      // compose stacks left running by tasks that already ended; never blocks the start (docker may be missing)
      void app.engine.sweepDockerStacks().catch((e) => console.error(`docker sweep failed: ${e instanceof Error ? e.message : String(e)}`));
      // in the background: the automation rules first (new pull requests → tasks), then the reconciliation with GitHub: merged/closed PRs,
      // bases changed on GitHub, branches merged outside sdlc; author tasks also get new review comments, reviewer tasks new commits.
      // The interval is read on every tick, so a Settings change applies without a restart.
      let syncTimer: NodeJS.Timeout | null = null;
      let busy = false;
      const tick = async () => {
        if (busy || app.config.pr_sync_interval === 'off') return;
        busy = true;
        try { await backgroundTick(app); }
        finally { busy = false; }
      };
      const schedule = (ms: number) => { syncTimer = setTimeout(() => { void tick().finally(() => schedule(app.config.pr_sync_interval === 'off' ? 60_000 : parseDuration(app.config.pr_sync_interval))); }, ms); };
      schedule(5_000);
      const shutdown = () => { console.log('\n[sdlc] shutting down'); stop(); if (syncTimer) clearTimeout(syncTimer); server.close(); setTimeout(() => process.exit(0), 500); };
      process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
    });
}
