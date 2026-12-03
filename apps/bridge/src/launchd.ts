import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { ExecFn } from './pairing.ts';

export const LAUNCHD_LABEL = 'com.aside-tether.bridge';

const defaultExec: ExecFn = promisify(execFile);

export interface LaunchdPlistOptions {
  label?: string;
  nodePath: string;
  entryScript: string;
  args?: string[];
  workingDirectory: string;
  stdoutPath: string;
  stderrPath: string;
  homeDir?: string;
  stateDir?: string;
  extraPathDirs?: string[];
}

export interface LaunchdInstallOptions extends LaunchdPlistOptions {
  launchAgentsDir?: string;
  platform?: NodeJS.Platform;
  uid?: number;
  exec?: ExecFn;
}

export interface LaunchdUninstallOptions {
  label?: string;
  homeDir?: string;
  /** State dir of the caller. When set, the agent is only touched if its plist belongs to this state dir. */
  stateDir?: string;
  launchAgentsDir?: string;
  platform?: NodeJS.Platform;
  uid?: number;
  exec?: ExecFn;
}

export function launchdPlistPath(opts: { label?: string; homeDir?: string; launchAgentsDir?: string } = {}): string {
  const label = opts.label ?? LAUNCHD_LABEL;
  const dir = opts.launchAgentsDir ?? join(opts.homeDir ?? homedir(), 'Library', 'LaunchAgents');
  return join(dir, `${label}.plist`);
}

export function isLaunchdInstalled(opts: { label?: string; homeDir?: string; launchAgentsDir?: string } = {}): boolean {
  return existsSync(launchdPlistPath(opts));
}

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function buildLaunchdPath(nodePath: string, extraDirs: string[] = [], homeDir: string = homedir()): string {
  const seen = new Set<string>();
  const dirs = [
    dirname(nodePath),
    ...extraDirs,
    join(homeDir, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  const out: string[] = [];
  for (const d of dirs) {
    if (!d || seen.has(d)) continue;
    seen.add(d);
    out.push(d);
  }
  return out.join(':');
}

export function buildLaunchdPlist(opts: LaunchdPlistOptions): string {
  const label = opts.label ?? LAUNCHD_LABEL;
  const home = opts.homeDir ?? homedir();
  const programArgs = [opts.nodePath, opts.entryScript, ...(opts.args ?? ['start'])];
  const envVars: Record<string, string> = {
    HOME: home,
    PATH: buildLaunchdPath(opts.nodePath, opts.extraPathDirs, home),
  };
  if (opts.stateDir && opts.stateDir !== join(home, '.aside-tether')) {
    envVars.TETHER_HOME = opts.stateDir;
  }

  const argsXml = programArgs.map((a) => `    <string>${escapeXml(a)}</string>`).join('\n');
  const envXml = Object.entries(envVars)
    .map(([k, v]) => `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`)
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(opts.workingDirectory)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>PathState</key>
    <dict>
      <key>${escapeXml(opts.entryScript)}</key>
      <true/>
    </dict>
  </dict>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${escapeXml(opts.stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(opts.stderrPath)}</string>
</dict>
</plist>
`;
}

/**
 * Whether the launchd agent described by `file` belongs to `stateDir`. Mirror of `buildLaunchdPlist`,
 * which writes TETHER_HOME only for a non-default state dir: a plist without that key (or no plist at
 * all) belongs to the default state dir of `homeDir`.
 */
export function launchdPlistOwnedBy(file: string, stateDir: string, homeDir: string): boolean {
  const isDefault = stateDir === join(homeDir, '.aside-tether');
  let xml: string;
  try {
    xml = readFileSync(file, 'utf8');
  } catch {
    return isDefault;
  }
  const m = /<key>TETHER_HOME<\/key>\s*<string>([^<]*)<\/string>/.exec(xml);
  return m ? m[1] === escapeXml(stateDir) : isDefault;
}

/**
 * The state dir the launchd agent described by `file` was written for; null when there is no plist.
 * Mirror of `buildLaunchdPlist`: a plist without TETHER_HOME is the default state dir of `homeDir`.
 */
export function launchdPlistStateDir(file: string, homeDir: string): string | null {
  let xml: string;
  try {
    xml = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const m = /<key>TETHER_HOME<\/key>\s*<string>([^<]*)<\/string>/.exec(xml);
  return m ? unescapeXml(m[1]!) : join(homeDir, '.aside-tether');
}

/**
 * The other state dir that holds the launchd agent, which `stateDir` must therefore not write: the label
 * is global per user, so writing the plist takes the login service away from that dir.
 * Null when `stateDir` may write it: there is no plist, the plist is its own, or the state dir the plist
 * names no longer exists (nothing there could give the service up; the plist is nobody's).
 */
export function launchdForeignOwner(file: string, stateDir: string, homeDir: string): string | null {
  const owner = launchdPlistStateDir(file, homeDir);
  if (owner === null || launchdPlistOwnedBy(file, stateDir, homeDir)) return null;
  return existsSync(owner) ? owner : null;
}

export async function installLaunchdAgent(
  opts: LaunchdInstallOptions,
): Promise<{ plistPath: string; loaded: boolean; warning?: string; skipped?: boolean }> {
  const label = opts.label ?? LAUNCHD_LABEL;
  const platform = opts.platform ?? process.platform;
  const file = launchdPlistPath(opts);

  if (platform !== 'darwin') {
    return { plistPath: file, loaded: false, warning: 'launchd autostart is only supported on macOS.' };
  }

  // The label is global per user: never rewrite or reload a service that belongs to another live state dir.
  const home = opts.homeDir ?? homedir();
  if (launchdForeignOwner(file, opts.stateDir ?? join(home, '.aside-tether'), home) !== null) {
    return { plistPath: file, loaded: false, skipped: true };
  }

  mkdirSync(dirname(file), { recursive: true });
  mkdirSync(dirname(opts.stdoutPath), { recursive: true });
  mkdirSync(dirname(opts.stderrPath), { recursive: true });
  writeFileSync(file, buildLaunchdPlist(opts), 'utf8');

  const exec = opts.exec ?? defaultExec;
  const uid = opts.uid ?? process.getuid?.() ?? 501;
  const domain = `gui/${uid}`;

  // Unload any previous instance (ignore errors if not currently loaded).
  try {
    await exec('launchctl', ['bootout', `${domain}/${label}`], { timeout: 10_000 });
  } catch {
    // Not loaded yet.
  }

  try {
    await exec('launchctl', ['bootstrap', domain, file], { timeout: 10_000 });
    return { plistPath: file, loaded: true };
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    return {
      plistPath: file,
      loaded: false,
      warning: `Could not load launchd agent: ${(e.stderr || e.message || String(err)).trim()}`,
    };
  }
}

export async function stopLaunchdAgent(
  opts: LaunchdUninstallOptions = {},
): Promise<{ plistPath: string; stopped: boolean; plistExists: boolean; skipped: boolean }> {
  const label = opts.label ?? LAUNCHD_LABEL;
  const platform = opts.platform ?? process.platform;
  const file = launchdPlistPath(opts);
  const plistExists = existsSync(file);
  let stopped = false;

  // The label is global per user: never stop a service that belongs to another state dir.
  if (opts.stateDir !== undefined && !launchdPlistOwnedBy(file, opts.stateDir, opts.homeDir ?? homedir())) {
    return { plistPath: file, stopped, plistExists, skipped: true };
  }

  if (platform === 'darwin') {
    const exec = opts.exec ?? defaultExec;
    const uid = opts.uid ?? process.getuid?.() ?? 501;
    try {
      await exec('launchctl', ['bootout', `gui/${uid}/${label}`], { timeout: 10_000 });
      stopped = true;
    } catch {
      // Service was not running.
    }
  }

  return { plistPath: file, stopped, plistExists, skipped: false };
}

export async function uninstallLaunchdAgent(
  opts: LaunchdUninstallOptions = {},
): Promise<{ plistPath: string; removed: boolean; unloaded: boolean; skipped: boolean }> {
  const label = opts.label ?? LAUNCHD_LABEL;
  const platform = opts.platform ?? process.platform;
  const file = launchdPlistPath(opts);
  let unloaded = false;

  // The label is global per user: never unload or delete a service that belongs to another state dir.
  if (opts.stateDir !== undefined && !launchdPlistOwnedBy(file, opts.stateDir, opts.homeDir ?? homedir())) {
    return { plistPath: file, removed: false, unloaded, skipped: true };
  }

  if (platform === 'darwin') {
    const exec = opts.exec ?? defaultExec;
    const uid = opts.uid ?? process.getuid?.() ?? 501;
    try {
      await exec('launchctl', ['bootout', `gui/${uid}/${label}`], { timeout: 10_000 });
      unloaded = true;
    } catch {
      // Service was not running.
    }
  }

  const existed = existsSync(file);
  if (existed) rmSync(file, { force: true });
  return { plistPath: file, removed: existed, unloaded, skipped: false };
}

export async function restartLaunchdAgent(
  opts: LaunchdUninstallOptions = {},
): Promise<{ restarted: boolean; warning?: string; skipped?: boolean }> {
  const label = opts.label ?? LAUNCHD_LABEL;
  const platform = opts.platform ?? process.platform;
  const file = launchdPlistPath(opts);
  if (platform !== 'darwin' || !existsSync(file)) return { restarted: false };

  // The label is global per user: never restart a service that belongs to another state dir.
  if (opts.stateDir !== undefined && !launchdPlistOwnedBy(file, opts.stateDir, opts.homeDir ?? homedir())) {
    return { restarted: false, skipped: true };
  }

  const exec = opts.exec ?? defaultExec;
  const uid = opts.uid ?? process.getuid?.() ?? 501;
  const domain = `gui/${uid}`;
  try {
    await exec('launchctl', ['kickstart', '-k', `${domain}/${label}`], { timeout: 10_000 });
    return { restarted: true };
  } catch {
    try {
      await exec('launchctl', ['bootout', `${domain}/${label}`], { timeout: 10_000 }).catch(() => {});
      await exec('launchctl', ['bootstrap', domain, file], { timeout: 10_000 });
      return { restarted: true };
    } catch (err) {
      const e = err as { stderr?: string; message?: string };
      return { restarted: false, warning: (e.stderr || e.message || String(err)).trim() };
    }
  }
}
