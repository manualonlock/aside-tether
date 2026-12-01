import { execFile, spawn } from 'node:child_process';
import { existsSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { ProfileInfo } from '@aside-tether/protocol';
import type { ConfigCommand, SetupCommand } from './cli.ts';
import type { FrameSource } from './config.ts';
import {
  findPackageRoot,
  installStableApp,
  isGlobalNpmPath,
  readPackageVersion,
  syncUpdatedApp,
  unlinkBinaryIfOwned,
  type InstallResult,
} from './install.ts';
import {
  installLaunchdAgent,
  isLaunchdInstalled,
  LAUNCHD_LABEL,
  restartLaunchdAgent,
  stopLaunchdAgent,
  uninstallLaunchdAgent,
} from './launchd.ts';
import { maskPairingUrl, probeBridgeToken, renderQr, tokenRejectedWarning, type TokenProbe } from './pair.ts';
import { ensureTailscaleServe, pairingBase, pairingUrl, type ExecFn } from './pairing.ts';
import { checkAside, checkTailscale, runPreflight, type PreflightDeps, type PreflightResult } from './preflight.ts';
import { createTerminalPromptIO, PromptPrinter, type PromptIO } from './prompt-ui.ts';
import {
  pidFilePath,
  readPidFile,
  readSavedConfig,
  removePidFile,
  resolveOrCreateToken,
  resolveStateDir,
  writePidFile,
  writeSavedConfig,
  type SavedConfig,
  type StateDirOptions,
} from './saved-config.ts';

const defaultExec: ExecFn = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));

export interface CommandDeps {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  stateDir?: string;
  localBinDir?: string;
  launchAgentsDir?: string;
  packageRoot?: string;
  nodePath?: string;
  platform?: NodeJS.Platform;
  uid?: number;
  io?: PromptIO;
  exec?: ExecFn;
  preflight?: PreflightDeps;
  /** Override running `brew install ffmpeg` (tests). */
  installFfmpeg?: () => Promise<boolean>;
  /** Override waiting for bridge /healthz (tests). */
  waitForBridge?: (url: string, timeoutMs: number) => Promise<boolean>;
  /** Override asking the bridge whether it accepts the pairing token (tests). */
  probeToken?: (origin: string, token: string) => Promise<TokenProbe>;
  /** Override QR rendering (tests). */
  renderQr?: (url: string) => Promise<string>;
  /** Override `installStableApp` (tests). */
  installApp?: () => Promise<InstallResult>;
  /** Override `npm` update command (tests). */
  runUpdateCmd?: (cmd: string, args: string[]) => Promise<void>;
  /** Override `process.kill` for stop command (tests). */
  killPid?: (pid: number, signal?: NodeJS.Signals | 0) => void;
  /** Override how long `stop` waits for the bridge to exit after SIGTERM (tests). */
  stopWaitMs?: number;
}

function resolveCommon(deps: CommandDeps) {
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? homedir();
  const stateDir = resolveStateDir({ env, homeDir, stateDir: deps.stateDir });
  const localBinDir = deps.localBinDir ?? join(homeDir, '.local', 'bin');
  const launchAgentsDir = deps.launchAgentsDir ?? join(homeDir, 'Library', 'LaunchAgents');
  const packageRoot = deps.packageRoot ?? findPackageRoot(here);
  const nodePath = deps.nodePath ?? process.execPath;
  const platform = deps.platform ?? process.platform;
  const exec = deps.exec ?? defaultExec;
  const ui = new PromptPrinter(deps.io ?? createTerminalPromptIO());
  return { env, homeDir, stateDir, localBinDir, launchAgentsDir, packageRoot, nodePath, platform, exec, ui };
}

const FOREIGN_SERVICE_NOTE = `Background service ${LAUNCHD_LABEL} belongs to another state dir; left running.`;

/** Parses `ps -o etime=` output (`[[dd-]hh:]mm:ss`) into seconds; null when it is not in that format. */
export function parseEtime(out: string): number | null {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(out.trim());
  if (!m) return null;
  return (Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

/**
 * How much later than the PID file's mtime a process may appear to have started and still count as its
 * writer. Covers whole-second `etime`, coarse mtime and a wall-clock step (Linux `etime` counts from boot,
 * mtime is wall clock). A wrong 'stale' deletes the PID file of a live bridge; a recycled PID starts
 * minutes or a reboot later, so a minute costs nothing.
 */
const PID_START_SLACK_MS = 60_000;

/**
 * What `ps -o command=` shows for a running bridge: the launcher (`…/bin/aside-tether.mjs`, the
 * `aside-tether` link of a global install) or the bridge entry run directly (`node src/main.ts` from
 * `npm start`, `…/apps/bridge/src/main.ts`, `…/dist/main.js`).
 */
const BRIDGE_COMMAND_RE = /aside-tether|(?:^|[\s/])(?:src\/main\.ts|dist\/(?:bin|main)\.js)(?:\s|$)/;

/**
 * Is the process that holds `pid` now the bridge that wrote `pidFile`? A PID cannot be reused while its
 * owner lives, so a process that started before the file was written is the writer; one that started
 * later got a recycled PID.
 * The start time alone is not proof (a copied or restored state dir, a PID reused within the slack), so
 * the command line must look like a bridge as well.
 *  - 'owned'   started at or before the file's mtime, give or take PID_START_SLACK_MS, and runs a bridge
 *  - 'stale'   started well after the file was written, or runs something else
 *  - 'gone'    the PID file disappeared meanwhile (the bridge exited on its own)
 *  - 'unknown' the start time or the command line could not be read
 */
async function verifyBridgePid(pid: number, pidFile: string, exec: ExecFn): Promise<'owned' | 'stale' | 'gone' | 'unknown'> {
  // Read the clock before `ps` runs: its latency must not make the process look younger than it is.
  const now = Date.now();
  let etime: number | null = null;
  try {
    const { stdout } = await exec('ps', ['-o', 'etime=', '-p', String(pid)], { timeout: 3000 });
    etime = parseEtime(stdout);
  } catch {
    etime = null;
  }
  let mtimeMs: number;
  try {
    mtimeMs = statSync(pidFile).mtimeMs;
  } catch {
    return 'gone';
  }
  if (etime === null) return 'unknown';
  if (now - etime * 1000 > mtimeMs + PID_START_SLACK_MS) return 'stale';
  let command = '';
  try {
    // -ww: never cut the command line (a long node path would hide the script name).
    command = (await exec('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { timeout: 3000 })).stdout.trim();
  } catch {
    command = '';
  }
  if (!command) return 'unknown';
  return BRIDGE_COMMAND_RE.test(command) ? 'owned' : 'stale';
}

export interface PidClaim {
  file: string;
  /** The live bridge that keeps the PID file; null when this process wrote it. */
  ownerPid: number | null;
}

/**
 * Write a starting bridge's PID file, unless the file names another live bridge of the same state dir.
 * That first bridge stays the one `aside-tether stop` stops: a second bridge (another port) must not take
 * the file over, and then delete it when it exits. A dead, recycled or unverifiable PID is overwritten.
 * `write.createDir: false` (a later re-claim) rejects with ENOENT rather than re-create a removed state dir.
 */
export async function claimPidFile(
  pid: number,
  opts: StateDirOptions = {},
  deps: Pick<CommandDeps, 'exec' | 'killPid'> = {},
  write: { createDir?: boolean } = {},
): Promise<PidClaim> {
  const file = pidFilePath(opts);
  const owner = readPidFile(opts);
  if (owner !== null && owner !== pid) {
    const killFn = deps.killPid ?? ((p: number, sig?: NodeJS.Signals | 0) => process.kill(p, sig));
    let alive = true;
    try {
      killFn(owner, 0);
    } catch {
      // ESRCH: gone. EPERM: another user's process, so not this user's bridge.
      alive = false;
    }
    if (alive && (await verifyBridgePid(owner, file, deps.exec ?? defaultExec)) === 'owned') return { file, ownerPid: owner };
  }
  writePidFile(pid, opts, write);
  return { file, ownerPid: null };
}

function displayPath(p: string, homeDir: string): string {
  return p.startsWith(homeDir + '/') ? `~${p.slice(homeDir.length)}` : p;
}

function sortProfiles(profiles: ProfileInfo[]): ProfileInfo[] {
  return [...profiles].sort((a, b) => Number(b.connected) - Number(a.connected));
}

async function runBrewInstallFfmpeg(): Promise<boolean> {
  return new Promise<boolean>((resolveRun) => {
    const child = spawn('brew', ['install', 'ffmpeg'], { stdio: 'inherit' });
    child.on('error', () => resolveRun(false));
    child.on('exit', (code) => resolveRun(code === 0));
  });
}

async function defaultWaitForBridge(healthUrl: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(800) });
      if (res.ok) return true;
    } catch {
      // Not ready yet.
    }
    await sleep(250);
  }
  return false;
}

export const SETUP_HELP = `Usage: aside-tether setup [options]

Interactive setup wizard for Aside Tether.

Options:
  -y, --yes               Accept defaults without prompting
  --profile=ID            Default Aside profile ID
  --frames=repl|cdp       Frame capture mode (default: repl)
  --ts, --no-ts           Enable or disable Tailscale Serve (default: auto-detect)
  --autostart, --no-autostart
                          Start automatically on macOS login (default: yes on macOS)
  --port=N                Bridge port (default: 8787)
  --max-fps=N             Max frame rate, 1-60
  --install-ffmpeg        Run \`brew install ffmpeg\` when ffmpeg is missing
  -h, --help              Show this help`;

export const CONFIG_HELP = `Usage: aside-tether config [options]

View or update saved Aside Tether settings (~/.aside-tether/config.json).

Options:
  --show                  Print current configuration and exit
  -y, --yes               Apply flag changes without prompting
  --profile=ID            Set default Aside profile ID
  --frames=repl|cdp       Set frame capture mode
  --ts, --no-ts           Enable or disable Tailscale Serve
  --autostart, --no-autostart
                          Enable or disable macOS login autostart
  --port=N                Set bridge port (1-65535)
  --max-fps=N             Set max frame rate (1-60)
  -h, --help              Show this help`;

export async function runSetup(cmd: SetupCommand, deps: CommandDeps = {}): Promise<number> {
  const ctx = resolveCommon(deps);
  if (cmd.help) {
    ctx.ui.info(SETUP_HELP);
    return 0;
  }

  const version = readPackageVersion(ctx.packageRoot);
  ctx.ui.intro(`Aside Tether — setup (v${version})`);
  ctx.ui.step('Checking environment');

  const pre: PreflightResult = await runPreflight({
    asideBin: ctx.env.TETHER_ASIDE_BIN || 'aside',
    ffmpegBin: ctx.env.TETHER_FFMPEG || 'ffmpeg',
    exec: ctx.exec,
    ...deps.preflight,
  });

  if (!pre.node.ok) {
    ctx.ui.fail(`Node.js v${pre.node.version} — requires Node.js >= 24\n${pre.node.fix}`);
    return 1;
  }
  ctx.ui.ok(`Node.js v${pre.node.version}`);

  if (!pre.aside.ok) {
    const label = pre.aside.reason === 'missing' ? 'Aside CLI not found' : 'Aside CLI not signed in';
    const detail = pre.aside.detail ? ` (${pre.aside.detail})` : '';
    ctx.ui.fail(`${label}${detail}\n${pre.aside.fix}`);
    return 1;
  }
  const nProfiles = pre.aside.profiles.length;
  ctx.ui.ok(`Aside CLI signed in (${nProfiles} profile${nProfiles === 1 ? '' : 's'} found)`);

  if (pre.tailscale.running && pre.tailscale.dnsName) {
    ctx.ui.ok(`Tailscale running (${pre.tailscale.dnsName}) — will use Tailscale automatically`);
  } else {
    ctx.ui.warn('Tailscale not running — will use localhost only (run `aside-tether config` after enabling Tailscale)');
  }

  if (pre.ffmpeg.available) {
    ctx.ui.ok('ffmpeg with libx264 found — H.264 enabled automatically');
  } else {
    ctx.ui.warn('ffmpeg not found — Slower JPEG streaming works without ffmpeg.\nFaster H.264 & WebRTC require it.');
    if (pre.ffmpeg.hasBrew) {
      let wantInstall = false;
      if (cmd.installFfmpeg) {
        wantInstall = true;
      } else if (!cmd.yes) {
        ctx.ui.gap();
        wantInstall = await ctx.ui.confirm({
          message: 'Do you want to install ffmpeg? (runs `brew install ffmpeg`)',
          yesLabel: 'Yes',
          noLabel: 'No, continue with JPEG',
          defaultValue: false,
        });
      }
      if (wantInstall) {
        ctx.ui.step('Installing ffmpeg via Homebrew…');
        const installed = await (deps.installFfmpeg ? deps.installFfmpeg() : runBrewInstallFfmpeg());
        if (installed) {
          ctx.ui.ok('Installed ffmpeg — H.264 will be enabled automatically');
        } else {
          ctx.ui.warn('`brew install ffmpeg` did not complete — continuing with JPEG streaming');
        }
      }
    }
  }

  ctx.ui.gap();

  const existing = readSavedConfig({ env: ctx.env, homeDir: ctx.homeDir, stateDir: ctx.stateDir });

  // 1. Default Aside profile (skip silently when 0 or 1 profile exists).
  const sortedProfiles = sortProfiles(pre.aside.profiles);
  let asideProfile: string | null = cmd.profile ?? null;
  if (cmd.profile === undefined) {
    if (sortedProfiles.length === 0) {
      asideProfile = existing?.asideProfile ?? null;
    } else if (sortedProfiles.length === 1) {
      asideProfile = sortedProfiles[0]!.id;
    } else {
      const defIdx = Math.max(
        0,
        existing?.asideProfile ? sortedProfiles.findIndex((p) => p.id === existing.asideProfile) : 0,
      );
      if (cmd.yes) {
        asideProfile = sortedProfiles[defIdx]!.id;
      } else {
        asideProfile = await ctx.ui.select({
          message: 'Default Aside profile',
          defaultIndex: defIdx,
          options: sortedProfiles.map((p) => ({
            value: p.id,
            label: `${p.label}${p.connected ? ' (connected)' : ''}`,
          })),
        });
      }
    }
  }

  // 2. Frame capture mode (REPL default vs CDP). No video codec question!
  let frames: FrameSource;
  if (cmd.frames !== undefined) {
    frames = cmd.frames;
  } else if (cmd.yes) {
    frames = existing?.frames ?? 'repl';
  } else {
    frames = await ctx.ui.select<FrameSource>({
      message: 'Frame capture mode',
      defaultIndex: (existing?.frames ?? 'repl') === 'cdp' ? 1 : 0,
      options: [
        { value: 'repl', label: 'REPL — works out of the box (~15 fps, no browser setup)' },
        { value: 'cdp', label: 'CDP  — smoother (up to 60 fps; requires remote debugging enabled once in Aside)' },
      ],
    });
  }
  if (frames === 'cdp') {
    ctx.ui.info('Tip: In Aside, open aside://inspect/#remote-debugging and enable "Allow remote debugging for this browser instance".');
  }

  // 3. Autostart on macOS login.
  let autostart = false;
  if (ctx.platform === 'darwin') {
    if (cmd.autostart !== undefined) {
      autostart = cmd.autostart;
    } else if (cmd.yes) {
      autostart = existing?.autostart ?? true;
    } else {
      autostart = await ctx.ui.confirm({
        message: 'Start automatically on macOS login?',
        yesLabel: 'Yes (recommended)',
        noLabel: "No, I'll start it manually",
        defaultValue: existing?.autostart ?? true,
      });
    }
  }

  const tailscale = cmd.tailscale !== undefined ? cmd.tailscale : pre.tailscale.running;
  const port = cmd.port ?? existing?.port ?? 8787;
  const host = existing?.host ?? '127.0.0.1';
  const maxFps = cmd.maxFps ?? existing?.maxFps ?? (frames === 'cdp' ? 60 : 24);

  // 4. Install, save config & token, register launchd, verify bridge.
  ctx.ui.step('Installing aside-tether (bridge + prebuilt PWA)…');

  const installed = deps.installApp
    ? await deps.installApp()
    : await installStableApp({
        packageRoot: ctx.packageRoot,
        stateDir: ctx.stateDir,
        homeDir: ctx.homeDir,
        localBinDir: ctx.localBinDir,
        envPath: ctx.env.PATH,
        exec: ctx.exec,
      });

  const where = displayPath(installed.installDir, ctx.homeDir);
  const pathNote = installed.inPath ? ' (linked `aside-tether` in PATH)' : '';
  ctx.ui.ok(`Installed to ${where}${pathNote}`);
  if (installed.pathHint) ctx.ui.warn(installed.pathHint);

  const saved: SavedConfig = {
    version: 1,
    asideProfile,
    frames,
    tailscale,
    autostart,
    maxFps,
    port,
    host,
  };
  writeSavedConfig(saved, { env: ctx.env, homeDir: ctx.homeDir, stateDir: ctx.stateDir });
  // The launchd service gets no TETHER_TOKEN (its plist carries none) and serves the state-dir token:
  // with autostart the QR must hold that one, not a token exported in this shell.
  const { token, tokenSource, tokenPath } = resolveOrCreateToken(autostart ? undefined : ctx.env.TETHER_TOKEN, { env: ctx.env, homeDir: ctx.homeDir, stateDir: ctx.stateDir });
  ctx.ui.ok(`Saved config & token to ${displayPath(ctx.stateDir, ctx.homeDir)}/`);
  if (autostart && ctx.env.TETHER_TOKEN && ctx.env.TETHER_TOKEN !== token) {
    ctx.ui.info(`TETHER_TOKEN in this command's environment is not used: the background service pairs with the token in ${displayPath(tokenPath, ctx.homeDir)}.`);
  }

  if (tailscale) {
    const tsServe = await ensureTailscaleServe(port, ctx.exec);
    if (tsServe.error) ctx.ui.warn(`tailscale serve could not start: ${tsServe.error}`);
  }

  if (autostart) {
    const ld = await installLaunchdAgent({
      nodePath: ctx.nodePath,
      entryScript: installed.entryScript,
      workingDirectory: installed.installDir,
      stdoutPath: join(ctx.stateDir, 'logs', 'bridge.log'),
      stderrPath: join(ctx.stateDir, 'logs', 'bridge.err.log'),
      homeDir: ctx.homeDir,
      stateDir: ctx.stateDir,
      launchAgentsDir: ctx.launchAgentsDir,
      platform: ctx.platform,
      uid: deps.uid,
      exec: ctx.exec,
    });
    if (ld.loaded) {
      ctx.ui.ok(`Registered ${displayPath(ld.plistPath, ctx.homeDir)}`);
    } else if (ld.warning) {
      ctx.ui.warn(ld.warning);
    }
  } else if (isLaunchdInstalled({ homeDir: ctx.homeDir, launchAgentsDir: ctx.launchAgentsDir })) {
    const ld = await uninstallLaunchdAgent({
      homeDir: ctx.homeDir,
      stateDir: ctx.stateDir,
      launchAgentsDir: ctx.launchAgentsDir,
      platform: ctx.platform,
      uid: deps.uid,
      exec: ctx.exec,
    });
    if (ld.skipped) ctx.ui.info(FOREIGN_SERVICE_NOTE);
  }

  const { base } = await pairingBase(host, port, ctx.env, ctx.exec);
  const fullUrl = pairingUrl(base, token);
  const healthUrl = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}/healthz`;
  const waitFn = deps.waitForBridge ?? defaultWaitForBridge;
  const bridgeUp = await waitFn(healthUrl, autostart ? 5000 : 1000);

  if (bridgeUp) {
    ctx.ui.ok(`Bridge is up on ${base}/`);
    // An injected health wait stands in for the bridge: there is then no real bridge to ask.
    const probe = deps.probeToken ?? (deps.waitForBridge ? null : probeBridgeToken);
    const rejected = probe
      ? await tokenRejectedWarning({
          host,
          port,
          token,
          tokenSource,
          tokenPath,
          homeDir: ctx.homeDir,
          allowlist: (ctx.env.TETHER_TAILSCALE_USERS ?? '').split(',').some((s) => s.trim()),
        }, probe)
      : null;
    if (rejected) ctx.ui.warn(rejected);
  } else if (autostart) {
    ctx.ui.warn(`Bridge did not respond on ${healthUrl} yet. Check ${displayPath(join(ctx.stateDir, 'logs', 'bridge.err.log'), ctx.homeDir)}`);
  } else {
    ctx.ui.info('Manual start selected — run `aside-tether start` to start the bridge.');
  }

  ctx.ui.gap();
  const qr = await (deps.renderQr ?? renderQr)(fullUrl);
  const qrLines = qr.trimEnd().split('\n');
  ctx.ui.outro('Ready! Scan this QR code on your phone to pair:', [
    ...qrLines,
    `URL: ${maskPairingUrl(fullUrl)}`,
    '',
    'Useful commands:',
    '  aside-tether pair       Show this QR code again',
    '  aside-tether stop       Stop the running bridge',
    '  aside-tether config     Change profile, capture mode, or autostart',
    '  aside-tether update     Update to the latest version (keeps config)',
    '  aside-tether uninstall  Stop background service and remove all files',
  ]);
  return 0;
}

export async function runConfig(cmd: ConfigCommand, deps: CommandDeps = {}): Promise<number> {
  const ctx = resolveCommon(deps);
  if (cmd.help) {
    ctx.ui.info(CONFIG_HELP);
    return 0;
  }

  const current = readSavedConfig({ env: ctx.env, homeDir: ctx.homeDir, stateDir: ctx.stateDir }) ?? {
    version: 1 as const,
    asideProfile: null,
    frames: 'repl' as const,
    tailscale: false,
    autostart: isLaunchdInstalled({ homeDir: ctx.homeDir, launchAgentsDir: ctx.launchAgentsDir }),
    maxFps: 24,
    port: 8787,
    host: '127.0.0.1',
  };

  if (cmd.show) {
    ctx.ui.intro('Aside Tether — config');
    ctx.ui.info(`State dir: ${displayPath(ctx.stateDir, ctx.homeDir)}`);
    ctx.ui.info(`Profile:   ${current.asideProfile ?? '(default)'}`);
    ctx.ui.info(`Frames:    ${current.frames ?? 'repl'}`);
    ctx.ui.info(`Tailscale: ${current.tailscale ? 'on' : 'off'}`);
    ctx.ui.info(`Autostart: ${current.autostart ? 'on' : 'off'}`);
    ctx.ui.info(`Port:      ${current.port ?? 8787}`);
    ctx.ui.info(`Max FPS:   ${current.maxFps ?? 24}`);
    ctx.ui.outro('Run `aside-tether config` to change settings.');
    return 0;
  }

  const hasFlagChanges =
    cmd.profile !== undefined ||
    cmd.frames !== undefined ||
    cmd.tailscale !== undefined ||
    cmd.autostart !== undefined ||
    cmd.port !== undefined ||
    cmd.maxFps !== undefined;

  ctx.ui.intro('Aside Tether — config');

  let asideProfile = cmd.profile !== undefined ? cmd.profile : (current.asideProfile ?? null);
  let frames: FrameSource = cmd.frames ?? current.frames ?? 'repl';
  let tailscale = cmd.tailscale ?? current.tailscale ?? false;
  let autostart = cmd.autostart ?? current.autostart ?? false;
  const port = cmd.port ?? current.port ?? 8787;
  const maxFps = cmd.maxFps ?? (cmd.frames ? (cmd.frames === 'cdp' ? 60 : 24) : (current.maxFps ?? 24));

  if (!cmd.yes && !hasFlagChanges) {
    const aside = await checkAside(ctx.env.TETHER_ASIDE_BIN || 'aside', ctx.exec);
    const profiles = sortProfiles(aside.profiles);
    if (aside.ok && profiles.length >= 2) {
      const defIdx = Math.max(0, asideProfile ? profiles.findIndex((p) => p.id === asideProfile) : 0);
      asideProfile = await ctx.ui.select({
        message: 'Default Aside profile',
        defaultIndex: defIdx,
        options: profiles.map((p) => ({
          value: p.id,
          label: `${p.label}${p.connected ? ' (connected)' : ''}`,
        })),
      });
    } else if (aside.ok && profiles.length === 1) {
      asideProfile = profiles[0]!.id;
    }

    frames = await ctx.ui.select<FrameSource>({
      message: 'Frame capture mode',
      defaultIndex: frames === 'cdp' ? 1 : 0,
      options: [
        { value: 'repl', label: 'REPL — works out of the box (~15 fps, no browser setup)' },
        { value: 'cdp', label: 'CDP  — smoother (up to 60 fps; requires remote debugging enabled once in Aside)' },
      ],
    });

    const ts = await checkTailscale(ctx.exec);
    tailscale = await ctx.ui.confirm({
      message: ts.running
        ? `Expose bridge over Tailscale (${ts.dnsName})?`
        : 'Expose bridge over Tailscale?',
      yesLabel: 'Yes',
      noLabel: 'No, localhost only',
      defaultValue: tailscale || ts.running,
    });

    if (ctx.platform === 'darwin') {
      autostart = await ctx.ui.confirm({
        message: 'Start automatically on macOS login?',
        yesLabel: 'Yes (recommended)',
        noLabel: "No, I'll start it manually",
        defaultValue: autostart,
      });
    }
  }

  const next: SavedConfig = {
    version: 1,
    asideProfile,
    frames,
    tailscale,
    autostart,
    maxFps: cmd.maxFps ?? (frames === 'cdp' && current.frames !== 'cdp' ? 60 : maxFps),
    port,
    host: current.host ?? '127.0.0.1',
  };
  writeSavedConfig(next, { env: ctx.env, homeDir: ctx.homeDir, stateDir: ctx.stateDir });
  ctx.ui.ok(`Saved config to ${displayPath(join(ctx.stateDir, 'config.json'), ctx.homeDir)}`);

  if (ctx.platform === 'darwin') {
    if (autostart) {
      const appDir = existsSync(join(ctx.stateDir, 'app', 'bin', 'aside-tether.mjs'))
        ? join(ctx.stateDir, 'app')
        : ctx.packageRoot;
      const ld = await installLaunchdAgent({
        nodePath: ctx.nodePath,
        entryScript: join(appDir, 'bin', 'aside-tether.mjs'),
        workingDirectory: appDir,
        stdoutPath: join(ctx.stateDir, 'logs', 'bridge.log'),
        stderrPath: join(ctx.stateDir, 'logs', 'bridge.err.log'),
        homeDir: ctx.homeDir,
        stateDir: ctx.stateDir,
        launchAgentsDir: ctx.launchAgentsDir,
        platform: ctx.platform,
        uid: deps.uid,
        exec: ctx.exec,
      });
      if (ld.loaded) ctx.ui.ok(`Updated & restarted ${LAUNCHD_LABEL}`);
      else if (ld.warning) ctx.ui.warn(ld.warning);
    } else if (isLaunchdInstalled({ homeDir: ctx.homeDir, launchAgentsDir: ctx.launchAgentsDir })) {
      const ld = await uninstallLaunchdAgent({
        homeDir: ctx.homeDir,
        stateDir: ctx.stateDir,
        launchAgentsDir: ctx.launchAgentsDir,
        platform: ctx.platform,
        uid: deps.uid,
        exec: ctx.exec,
      });
      if (ld.skipped) ctx.ui.info(FOREIGN_SERVICE_NOTE);
      else ctx.ui.ok(`Stopped & removed ${LAUNCHD_LABEL}`);
    }
  }

  ctx.ui.outro('Configuration updated.');
  return 0;
}

export async function runUpdate(cmd: { yes: boolean; help: boolean }, deps: CommandDeps = {}): Promise<number> {
  const ctx = resolveCommon(deps);
  if (cmd.help) {
    ctx.ui.info('Usage: aside-tether update [--yes]\n\nUpdate aside-tether to the latest version while keeping ~/.aside-tether/config.json and token.');
    return 0;
  }

  ctx.ui.intro('Aside Tether — update');
  const appDir = join(ctx.stateDir, 'app');
  const runCmd =
    deps.runUpdateCmd ??
    (async (file: string, args: string[]) => {
      await ctx.exec(file, args, { timeout: 180_000 });
    });

  if (existsSync(join(appDir, 'package.json'))) {
    ctx.ui.step(`Updating ${displayPath(appDir, ctx.homeDir)}…`);
    try {
      await runCmd('npm', ['install', '--prefix', appDir, 'aside-tether@latest', '--no-audit', '--no-fund']);
      // That install left the app's own node_modules at the old release's versions (the new ones sit
      // nested under node_modules/aside-tether, where the copied dist does not look). The manifest can
      // only be synced once the new package is there, so install once more, now against it.
      if (syncUpdatedApp(appDir)) await runCmd('npm', ['install', '--prefix', appDir, '--no-audit', '--no-fund']);
      ctx.ui.ok('Updated package (config & token preserved)');
    } catch (e) {
      ctx.ui.fail(`Update failed: ${(e as Error).message}`);
      return 1;
    }
  } else if (isGlobalNpmPath(ctx.packageRoot)) {
    ctx.ui.step('Updating global npm installation…');
    try {
      await runCmd('npm', ['install', '-g', 'aside-tether@latest']);
      ctx.ui.ok('Updated global aside-tether package (config & token preserved)');
    } catch (e) {
      ctx.ui.fail(`Update failed: ${(e as Error).message}`);
      return 1;
    }
  } else {
    ctx.ui.info(`Running from local checkout at ${displayPath(ctx.packageRoot, ctx.homeDir)}.`);
    ctx.ui.info('To update, run: git pull && npm install && npm run build');
    ctx.ui.outro('Config & token in ~/.aside-tether/ are untouched.');
    return 0;
  }

  if (isLaunchdInstalled({ homeDir: ctx.homeDir, launchAgentsDir: ctx.launchAgentsDir })) {
    const res = await restartLaunchdAgent({
      homeDir: ctx.homeDir,
      launchAgentsDir: ctx.launchAgentsDir,
      platform: ctx.platform,
      uid: deps.uid,
      exec: ctx.exec,
    });
    if (res.restarted) ctx.ui.ok(`Restarted ${LAUNCHD_LABEL}`);
    else if (res.warning) ctx.ui.warn(`Could not restart ${LAUNCHD_LABEL}: ${res.warning}`);
  }

  ctx.ui.outro('Update complete.');
  return 0;
}

/** What became of the bridge named in the PID file (see `stopPidFileBridge`). */
type PidFileBridgeStop =
  /** No PID file, or it named a dead or recycled PID (the stale file is removed). */
  | { state: 'none' }
  /** The bridge got SIGTERM and exited; its PID file is removed. */
  | { state: 'stopped'; pid: number }
  /** A process with this PID runs, but it could not be told whether it is the bridge: not signalled. */
  | { state: 'unverified'; pid: number; pidFile: string }
  /** SIGTERM could not be sent. */
  | { state: 'signal-failed'; pid: number; message: string }
  /** The bridge is still running after SIGTERM and the wait. */
  | { state: 'survived'; pid: number };

/**
 * Stop the bridge named in the PID file of this state dir (`stop`, `uninstall`). Only a process verified
 * to be that bridge is signalled. Reports stale PID files and a stopped bridge itself; the cases where a
 * bridge may still be running are left to the caller, and the PID file is kept for them.
 */
async function stopPidFileBridge(ctx: ReturnType<typeof resolveCommon>, deps: CommandDeps): Promise<PidFileBridgeStop> {
  const killFn = deps.killPid ?? ((pid: number, sig?: NodeJS.Signals | 0) => process.kill(pid, sig));
  const stateOpts = { env: ctx.env, homeDir: ctx.homeDir, stateDir: ctx.stateDir };
  const pid = readPidFile(stateOpts);
  if (pid === null || pid === process.pid) return { state: 'none' };

  const pidFile = pidFilePath(stateOpts);
  const isAlive = (): boolean => {
    try {
      killFn(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const removeStale = (why: string): void => {
    ctx.ui.info(`Removed stale PID file (PID ${pid} ${why}).`);
    removePidFile(pid, stateOpts);
  };

  let probe: NodeJS.ErrnoException | null = null;
  try {
    killFn(pid, 0);
  } catch (e) {
    probe = e as NodeJS.ErrnoException;
  }

  if (probe?.code === 'EPERM') {
    // Another user's process: never this user's bridge, so the PID was reused.
    removeStale('belongs to another user');
    return { state: 'none' };
  }
  if (probe) {
    // No such process (ESRCH): the bridge is gone and left its PID file behind.
    removePidFile(pid, stateOpts);
    return { state: 'none' };
  }

  // A process with this PID exists. Signal it only when it is the bridge that wrote the PID file.
  const owner = await verifyBridgePid(pid, pidFile, ctx.exec);
  if (owner === 'gone') {
    // The bridge exited and removed its own PID file meanwhile: nothing left to stop.
    return { state: 'none' };
  }
  if (owner === 'stale') {
    removeStale('is not the bridge');
    return { state: 'none' };
  }
  if (owner === 'unknown') {
    if (isAlive()) return { state: 'unverified', pid, pidFile };
    removePidFile(pid, stateOpts);
    return { state: 'none' };
  }

  let signalError: NodeJS.ErrnoException | null = null;
  try {
    killFn(pid, 'SIGTERM');
  } catch (e) {
    signalError = e as NodeJS.ErrnoException;
  }
  if (signalError?.code === 'ESRCH') {
    removePidFile(pid, stateOpts);
    return { state: 'none' };
  }
  if (signalError?.code === 'EPERM') {
    removeStale('belongs to another user');
    return { state: 'none' };
  }
  if (signalError) return { state: 'signal-failed', pid, message: signalError.message };

  // Wait for the bridge to shut down (it removes its own PID file as the last step).
  const deadline = Date.now() + (deps.stopWaitMs ?? 5000);
  let exited = !isAlive();
  while (!exited && Date.now() < deadline) {
    await sleep(100);
    exited = !isAlive();
  }
  if (!exited) return { state: 'survived', pid };
  ctx.ui.ok(`Stopped bridge process (PID ${pid})`);
  removePidFile(pid, stateOpts);
  return { state: 'stopped', pid };
}

export async function runUninstall(cmd: { yes: boolean; help: boolean }, deps: CommandDeps = {}): Promise<number> {
  const ctx = resolveCommon(deps);
  if (cmd.help) {
    ctx.ui.info('Usage: aside-tether uninstall [--yes]\n\nUnload launchd agent and remove installed files, config, and token.');
    return 0;
  }

  ctx.ui.intro('Aside Tether — uninstall');

  if (!cmd.yes) {
    const ok = await ctx.ui.confirm({
      message: `Stop service and remove ${displayPath(ctx.stateDir, ctx.homeDir)}?`,
      yesLabel: 'Yes, uninstall',
      noLabel: 'Cancel',
      defaultValue: false,
    });
    if (!ok) {
      ctx.ui.outro('Uninstall cancelled.');
      return 0;
    }
  }

  const ld = await uninstallLaunchdAgent({
    homeDir: ctx.homeDir,
    stateDir: ctx.stateDir,
    launchAgentsDir: ctx.launchAgentsDir,
    platform: ctx.platform,
    uid: deps.uid,
    exec: ctx.exec,
  });
  if (ld.removed || ld.unloaded) {
    ctx.ui.ok(`Unloaded and removed ${displayPath(ld.plistPath, ctx.homeDir)}`);
  } else if (ld.skipped && existsSync(ld.plistPath)) {
    ctx.ui.info(FOREIGN_SERVICE_NOTE);
  }

  // A bridge started by hand (`aside-tether start`) is not the launchd service: stop it through its PID
  // file while that file and the command are still there. Once the state dir is gone, `stop` finds nothing.
  const bridge = await stopPidFileBridge(ctx, deps);
  if (bridge.state === 'survived' || bridge.state === 'signal-failed') {
    ctx.ui.warn(
      (bridge.state === 'survived'
        ? `Bridge process (PID ${bridge.pid}) is still running after SIGTERM.\n`
        : `Could not stop PID ${bridge.pid}: ${bridge.message}\n`) +
        `Run \`aside-tether uninstall\` again, or force it with: kill -9 ${bridge.pid}`,
    );
    ctx.ui.outro(`Uninstall not finished: the bridge is still running. ${displayPath(ctx.stateDir, ctx.homeDir)} was kept.`);
    return 1;
  }
  if (bridge.state === 'unverified') {
    ctx.ui.warn(
      `Could not verify that PID ${bridge.pid} is the bridge; not signalling it.\n` +
        `If it is the bridge, stop it with: kill ${bridge.pid}`,
    );
  }

  const unlinked = unlinkBinaryIfOwned(ctx.localBinDir, [ctx.stateDir, ctx.packageRoot]);
  if (unlinked) {
    ctx.ui.ok(`Removed ${displayPath(join(ctx.localBinDir, 'aside-tether'), ctx.homeDir)}`);
  }

  if (existsSync(ctx.stateDir)) {
    rmSync(ctx.stateDir, { recursive: true, force: true });
    ctx.ui.ok(`Removed ${displayPath(ctx.stateDir, ctx.homeDir)}`);
  }

  const notes: string[] = [];
  if (isGlobalNpmPath(ctx.packageRoot)) {
    notes.push('To remove the global npm package as well, run: npm uninstall -g aside-tether');
  }
  ctx.ui.outro('Aside Tether uninstalled.', notes);
  return 0;
}

export async function runStop(cmd: { help: boolean }, deps: CommandDeps = {}): Promise<number> {
  const ctx = resolveCommon(deps);
  if (cmd.help) {
    ctx.ui.info('Usage: aside-tether stop\n\nStop the running bridge (unloads the launchd background service without removing its plist, and stops any foreground bridge process).');
    return 0;
  }

  ctx.ui.intro('Aside Tether — stop');
  let stoppedAny = false;

  const ld = await stopLaunchdAgent({
    homeDir: ctx.homeDir,
    stateDir: ctx.stateDir,
    launchAgentsDir: ctx.launchAgentsDir,
    platform: ctx.platform,
    uid: deps.uid,
    exec: ctx.exec,
  });
  if (ld.stopped) {
    ctx.ui.ok(`Stopped background service (${LAUNCHD_LABEL})`);
    stoppedAny = true;
  } else if (ld.skipped && ld.plistExists) {
    ctx.ui.info(FOREIGN_SERVICE_NOTE);
  }

  /** Set when a bridge may still be running: outro line, exit code 1, PID file kept. */
  let notStopped: string | null = null;
  const bridge = await stopPidFileBridge(ctx, deps);
  if (bridge.state === 'stopped') {
    stoppedAny = true;
  } else if (bridge.state === 'unverified') {
    ctx.ui.warn(
      `Could not verify that PID ${bridge.pid} is the bridge; not signalling it.\n` +
        `If it is the bridge, stop it with: kill ${bridge.pid}\n` +
        `If it is not, delete the stale PID file: ${bridge.pidFile}`,
    );
    notStopped = 'Aside Tether may still be running.';
  } else if (bridge.state === 'signal-failed') {
    ctx.ui.warn(`Could not stop PID ${bridge.pid}: ${bridge.message}`);
    notStopped = 'Aside Tether may still be running.';
  } else if (bridge.state === 'survived') {
    ctx.ui.warn(
      `Bridge process (PID ${bridge.pid}) is still running after SIGTERM.\n` +
        `Run \`aside-tether stop\` again, or force it with: kill -9 ${bridge.pid}`,
    );
    notStopped = 'Aside Tether is still running.';
  }

  if (notStopped) {
    ctx.ui.outro(notStopped);
    return 1;
  }
  if (stoppedAny) {
    const notes = ld.plistExists && !ld.skipped
      ? ['Run `aside-tether start` to start manually, or `aside-tether config` to change autostart.']
      : [];
    ctx.ui.outro('Aside Tether stopped.', notes);
  } else {
    ctx.ui.outro('Aside Tether is not running.');
  }
  return 0;
}
