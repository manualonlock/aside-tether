import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CliError, describeVideo, parseCli, USAGE, type Cli } from './cli.ts';
import { claimPidFile } from './commands.ts';
import { loadConfig } from './config.ts';
import { runLaunchWizard } from './launch.ts';
import { renderQr } from './pair.ts';
import { ensureTailscaleServe, localOrigin, pairingBase, pairingUrl, urlHost } from './pairing.ts';
import { mergeEnvWithSaved, readSavedConfig, removePidFile, resolveStateDir } from './saved-config.ts';
import { createBridgeServer } from './server/http.ts';
import { Hub } from './server/hub.ts';

const defaultLog = (m: string) => console.log(`[aside-tether ${new Date().toISOString().slice(11, 19)}] ${m}`);

/** How often a bridge that found another live owner of the PID file tries to claim the file again. */
const PID_RECLAIM_MS = 5000;

export function startBridge(cli: Cli, env: NodeJS.ProcessEnv = process.env, log: (m: string) => void = defaultLog): void {
  if (cli.help) {
    console.log(USAGE);
    process.exit(0);
  }
  const saved = readSavedConfig({ env });
  const cfg = loadConfig({ ...env, ...cli.env }, { savedConfig: saved });
  const useTailscale = cli.tailscaleSet ? cli.tailscale : (saved?.tailscale ?? false);
  const hub = new Hub(cfg, log);
  const server = createBridgeServer(hub, log);

  const onListenError = (error: NodeJS.ErrnoException): void => {
    const message = error.code === 'EADDRINUSE'
      ? `port ${cfg.port} is already in use (another bridge running? use --port=N and pair with \`aside-tether pair --port=N\`, or \`aside-tether stop\`)`
      : error.message.replace(/[\r\n]+/g, ' ');
    console.error(`aside-tether: ${message}`);
    process.exit(1);
  };
  server.once('error', onListenError);
  server.listen(cfg.port, cfg.host, async () => {
    server.off('error', onListenError);
    try {
      const claim = await claimPidFile(process.pid, { env });
      if (claim.ownerPid !== null) {
        log(`another bridge (pid ${claim.ownerPid}) already owns ${claim.file}; \`aside-tether stop\` will not stop this one (port ${cfg.port})`);
        // That bridge may exit first and leave this one running with no PID file: keep trying to claim
        // it, so that `aside-tether stop` finds this bridge once the owner is gone.
        let claiming = false;
        // A removed state dir (`aside-tether uninstall`, or by hand) stays removed: the loop ends there for
        // good and never creates the dir again.
        const stateDir = resolveStateDir({ env });
        const stateDirRemoved = (): boolean => {
          if (existsSync(stateDir)) return false;
          clearInterval(reclaim);
          log(`state dir ${stateDir} was removed; this bridge (pid ${process.pid}, port ${cfg.port}) is no longer tracked — stop it with Ctrl-C or kill ${process.pid}`);
          return true;
        };
        const reclaim = setInterval(async () => {
          if (claiming) return;
          claiming = true;
          try {
            if (stateDirRemoved()) return;
            // createDir: false — the dir may also go away while the claim is checking the current owner.
            const again = await claimPidFile(process.pid, { env }, {}, { createDir: false });
            if (again.ownerPid === null) {
              clearInterval(reclaim);
              log(`took over ${again.file}: \`aside-tether stop\` now stops this bridge (port ${cfg.port})`);
            }
          } catch {
            // Non-fatal: try again on the next tick, unless the state dir went away under the claim.
            stateDirRemoved();
          } finally {
            claiming = false;
          }
        }, PID_RECLAIM_MS);
        reclaim.unref();
      }
    } catch {
      // Non-fatal: bridge can still run without a PID file.
    }
    log(`bridge listening on http://${urlHost(cfg.host)}:${cfg.port}`);
    for (const line of describeVideo(cfg, cli, env)) log(line);
    if (cfg.tokenSource === 'generated') log('generated a new pairing token in ~/.aside-tether/token');
    if (useTailscale) {
      const ts = await ensureTailscaleServe(cfg.port);
      if (ts.started) log(`started tailscale serve for port ${cfg.port}`);
      if (ts.error) log(`warning: failed to start tailscale serve: ${ts.error}`);
      const { base, via, expose, blocked } = await pairingBase(cfg.host, cfg.port, env);
      const url = pairingUrl(base, cfg.token);
      if (cli.interactive) await printQr(url);
      // A bare `pair` in this environment looks at TETHER_PORT, else the saved port, else 8787 (loadConfig):
      // name this bridge's port when that is another one.
      const barePort = mergeEnvWithSaved(saved, env).TETHER_PORT;
      const barePairPort = barePort && Number.isFinite(Number(barePort)) ? Math.trunc(Number(barePort)) : 8787;
      const pairCmd = `aside-tether pair${cfg.port === barePairPort ? '' : ` --port=${cfg.port}`}`;
      log(`pair the phone once: ${url}${cli.interactive ? '' : ` (or run \`${pairCmd}\` for a QR code)`}`);
      if (via === 'tailnet' && !ts.error) log(`expose it on the tailnet (once): ${expose}`);
      if (via === 'local' && !ts.error) log(blocked ? `warning: this link only works on the laptop itself: ${blocked}` : 'warning: Tailscale not found; this link only works on the laptop itself.');
    } else {
      const url = pairingUrl(localOrigin(cfg.host, cfg.port), cfg.token);
      if (cli.interactive) await printQr(url);
      log(`open locally: ${url} (pass --ts for Tailscale)`);
    }
    hub.start();
  });

  // A repeated SIGTERM must not kill the bridge in the middle of shutdown (`aside-tether stop` signals the
  // PID again after `launchctl bootout` already did). A second Ctrl-C still forces the exit.
  let shuttingDown = false;
  const shutdown = async (sig: 'SIGINT' | 'SIGTERM'): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`${sig}: shutting down`);
    await hub.shutdown();
    server.close();
    // Only now: while shutdown is still running `aside-tether stop` must be able to find this process.
    removePidFile(process.pid, { env });
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

async function printQr(url: string): Promise<void> {
  try {
    console.log(`${await renderQr(url)}\n`);
  } catch {
    // The link below still pairs the phone.
  }
}

function isDirectEntry(metaUrl: string): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(process.argv[1]);
  } catch {
    return fileURLToPath(metaUrl) === process.argv[1];
  }
}

if (isDirectEntry(import.meta.url)) {
  try {
    const cli = parseCli(process.argv.slice(2));
    startBridge(cli.interactive ? await runLaunchWizard(cli) : cli);
  } catch (e) {
    console.error(`aside-tether: ${(e as Error).message}`);
    if (e instanceof CliError) console.error(`\n${USAGE}`);
    process.exit(2);
  }
}
