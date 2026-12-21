import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BugReports, describeSetup, LogRing, osFacts, utcStamp } from './bug-report.ts';
import { CliError, describeVideo, parseCli, USAGE, type Cli } from './cli.ts';
import { claimPidFile, pruneDeadPidFiles, verifyBridgePid } from './commands.ts';
import { loadConfig } from './config.ts';
import { findPackageRoot, readPackageVersion } from './install.ts';
import { runLaunchWizard } from './launch.ts';
import { LAUNCHD_LABEL } from './launchd.ts';
import { renderQr } from './pair.ts';
import { ensureTailscaleServe, localOrigin, pairingBase, pairingUrl, urlHost } from './pairing.ts';
import { checkTailscale } from './preflight.ts';
import { listPidFiles, mergeEnvWithSaved, pidFilePath, readSavedConfig, removePidFile } from './saved-config.ts';
import { createBridgeServer } from './server/http.ts';
import { Hub } from './server/hub.ts';

const defaultLog = (m: string) => console.log(`[aside-tether ${new Date().toISOString().slice(11, 19)}] ${m}`);

/**
 * Does a live bridge of this state dir hold `port`? Yes when a PID file of that port (`bridge-<port>.pid`,
 * `bridge-<port>-<pid>.pid`) names a running process that is verified as the bridge that wrote it. The
 * legacy `bridge.pid` does not say which port its bridge serves, so it is not asked. Never throws.
 */
async function ownBridgeHoldsPort(port: number, env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    for (const entry of listPidFiles({ env })) {
      if (entry.port !== port || entry.pid === null || entry.pid === process.pid) continue;
      try {
        process.kill(entry.pid, 0);
      } catch {
        // ESRCH: gone. EPERM: another user's process, so not this user's bridge.
        continue;
      }
      if ((await verifyBridgePid(entry.pid, entry.file, promisify(execFile))) === 'owned') return true;
    }
  } catch {
    // Not verified: the port is somebody else's as far as this bridge can tell.
  }
  return false;
}

export function startBridge(cli: Cli, env: NodeJS.ProcessEnv = process.env, logTo: (m: string) => void = defaultLog): void {
  if (cli.help) {
    console.log(USAGE);
    process.exit(0);
  }
  const saved = readSavedConfig({ env });
  const cfg = loadConfig({ ...env, ...cli.env }, { savedConfig: saved });
  const useTailscale = cli.tailscaleSet ? cli.tailscale : (saved?.tailscale ?? false);
  // The last lines also stay in memory, for bug reports: a foreground bridge writes no log file.
  const logRing = new LogRing();
  const log = (m: string): void => {
    logRing.push(`[${utcStamp(Date.now())}] ${m}`);
    logTo(m);
  };
  const exec = promisify(execFile);
  const bugReports = new BugReports({
    version: readPackageVersion(findPackageRoot(dirname(fileURLToPath(import.meta.url)))),
    stateDir: cfg.stateDir,
    secrets: [cfg.token],
    exec,
    ring: logRing,
    environment: async () => {
      const [os, tailscale] = await Promise.all([osFacts(exec), checkTailscale(exec)]);
      return {
        os,
        setup: describeSetup(cfg),
        runsAs: env.XPC_SERVICE_NAME === LAUNCHD_LABEL ? 'login service' : 'foreground',
        tailscale: tailscale.running ? 'running' : 'not running',
      };
    },
  });
  const hub = new Hub(cfg, log);
  const server = createBridgeServer(hub, log, { bugReports, logRing, setup: describeSetup(cfg) });

  const onListenError = (error: NodeJS.ErrnoException): void => {
    const fail = (message: string): never => {
      console.error(`aside-tether: ${message}`);
      process.exit(1);
    };
    if (error.code !== 'EADDRINUSE') fail(error.message.replace(/[\r\n]+/g, ' '));
    // `aside-tether stop` frees the port only when a bridge of this state dir holds it, and it stops the
    // other bridges of the state dir as well: say which of the two cases this is.
    void ownBridgeHoldsPort(cfg.port, env).then((own) => fail(own
      ? `a bridge of this state dir already runs on port ${cfg.port} — pair with \`aside-tether pair --port=${cfg.port}\`, or \`aside-tether stop\` (stops every bridge of this state dir)`
      : `port ${cfg.port} is used by another program — start with another port (--port=N)`));
  };
  server.once('error', onListenError);
  /** The PID file this bridge wrote; null until `listen` succeeded. */
  let pidFile: string | null = null;
  server.listen(cfg.port, cfg.host, async () => {
    server.off('error', onListenError);
    try {
      // This bridge's own PID file, written once: `aside-tether stop` and `uninstall` stop every bridge
      // that has one in the state dir. Never written again, so a removed state dir stays removed.
      pidFile = (await claimPidFile(process.pid, cfg.port, { env })).file;
    } catch (e) {
      // Non-fatal: the bridge can still run without a PID file, but `stop` and `uninstall` cannot find it.
      const reason = (e instanceof Error ? e.message : String(e)).replace(/[\r\n]+/g, ' ');
      log(`warning: could not write the PID file ${pidFilePath({ env }, cfg.port)} (${reason}): \`aside-tether stop\` will not find this bridge; stop it with Ctrl-C or \`kill ${process.pid}\``);
    }
    try {
      // Bridges that were killed or crashed left theirs behind.
      pruneDeadPidFiles(process.pid, { env });
    } catch {
      // Non-fatal: the next bridge that starts, or `stop`, clears them.
    }
    log(`bridge listening on http://${urlHost(cfg.host)}:${cfg.port}`);
    for (const line of describeVideo(cfg, cli, env)) log(line);
    if (cfg.tokenSource === 'generated') log(`generated a new pairing token in ${cfg.tokenPath.replace(homedir(), '~')}`);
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
    if (pidFile) removePidFile(pidFile, process.pid);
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
