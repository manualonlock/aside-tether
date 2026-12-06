import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { FrameSource } from './config.ts';

export const STATE_DIR_NAME = '.aside-tether';
export const LEGACY_STATE_DIR_NAME = '.aside-remote';

export interface SavedConfig {
  version: 1;
  asideProfile?: string | null;
  frames?: FrameSource;
  tailscale?: boolean;
  autostart?: boolean;
  maxFps?: number;
  port?: number;
  host?: string;
}

export interface StateDirOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  stateDir?: string;
}

/** Canonical per-user state directory (~/.aside-tether, overridable via TETHER_HOME or stateDir). */
export function resolveStateDir(opts: StateDirOptions = {}): string {
  if (opts.stateDir) return resolve(opts.stateDir);
  if (opts.env?.TETHER_HOME) return resolve(opts.env.TETHER_HOME);
  return join(opts.homeDir ?? homedir(), STATE_DIR_NAME);
}

/** Legacy ~/.aside-remote directory for read-only backwards compatibility (disabled when overridden). */
export function resolveLegacyStateDir(opts: StateDirOptions = {}): string | null {
  if (opts.stateDir || opts.env?.TETHER_HOME) return null;
  return join(opts.homeDir ?? homedir(), LEGACY_STATE_DIR_NAME);
}

export function configFilePath(opts: StateDirOptions = {}): string {
  return join(resolveStateDir(opts), 'config.json');
}

export function tokenFilePath(opts: StateDirOptions = {}): string {
  return join(resolveStateDir(opts), 'token');
}

/**
 * PID file of a bridge. Every bridge has its own, named after its port: `bridge-<port>.pid`
 * (`bridge-<port>-<pid>.pid` when another live bridge serves the same port on another host). Without a
 * port: `bridge.pid`, the one file all bridges shared up to v0.5.0; it is still read, never written.
 */
export function pidFilePath(opts: StateDirOptions = {}, port?: number, pid?: number): string {
  const name = port === undefined ? 'bridge.pid' : pid === undefined ? `bridge-${port}.pid` : `bridge-${port}-${pid}.pid`;
  return join(resolveStateDir(opts), name);
}

const PID_FILE_RE = /^bridge-(\d{1,5})(?:-\d+)?\.pid$/;

export interface PidFileEntry {
  file: string;
  /** null for the legacy `bridge.pid`: it does not say which port its bridge serves. */
  port: number | null;
  /** null when the file holds no usable PID. */
  pid: number | null;
}

/**
 * Every PID file of the state dir: the legacy `bridge.pid` first, then the per-port files by port.
 * Temp files of a write in progress (`*.tmp`) and other names are not PID files. No state dir: none.
 */
export function listPidFiles(opts: StateDirOptions = {}): PidFileEntry[] {
  const dir = resolveStateDir(opts);
  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true }).filter((d) => !d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  const entries: PidFileEntry[] = [];
  for (const name of names) {
    const m = PID_FILE_RE.exec(name);
    const port = m ? Number(m[1]) : null;
    if (port === null ? name !== 'bridge.pid' : port < 1 || port > 65535) continue;
    const file = join(dir, name);
    entries.push({ file, port, pid: readPidFile(file) });
  }
  return entries.sort((a, b) => (a.port ?? 0) - (b.port ?? 0) || a.file.length - b.file.length || (a.file < b.file ? -1 : 1));
}

export function readPidFile(file: string): number | null {
  try {
    const n = Number(readFileSync(file, 'utf8').trim());
    return Number.isInteger(n) && n > 1 ? n : null;
  } catch {
    return null;
  }
}

/**
 * Write `<pid>\n` into the PID file of `port` (`ownName`: the per-process name, see `pidFilePath`).
 * The content goes into a temp file that is then renamed onto the PID file, so a reader sees the old
 * content or the new one, never an empty file. The mtime is the time of this write.
 */
export function writePidFile(pid: number = process.pid, opts: StateDirOptions = {}, port?: number, ownName = false): string {
  const file = pidFilePath(opts, port, ownName ? pid : undefined);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${pid}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return file;
}

/**
 * Remove a PID file; with `expectedPid` only while it still holds that PID. Never creates anything.
 * Never throws: a file that cannot be removed (a read-only state dir) stays, and the next start or
 * `stop` treats it as the file of a dead bridge.
 */
export function removePidFile(file: string, expectedPid?: number): void {
  try {
    if (!existsSync(file)) return;
    if (expectedPid !== undefined && readPidFile(file) !== expectedPid) return;
    rmSync(file, { force: true });
  } catch {
    // Left where it is.
  }
}

/** Config files already reported as unreadable by this process (start reads it more than once). */
const warnedConfigs = new Set<string>();

/**
 * The saved settings, or null. A file that cannot be read or is not valid JSON is not silently taken
 * as "no settings": `warn` names it once (the defaults are used, as before).
 */
export function readSavedConfig(
  opts: StateDirOptions = {},
  warn: (msg: string) => void = (m) => console.warn(`aside-tether: ${m}`),
): SavedConfig | null {
  const candidates = [configFilePath(opts)];
  const legacy = resolveLegacyStateDir(opts);
  if (legacy) candidates.push(join(legacy, 'config.json'));

  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      return parseSavedConfig(raw);
    } catch (e) {
      if (!warnedConfigs.has(file)) {
        warnedConfigs.add(file);
        const why = e instanceof SyntaxError ? 'is not valid JSON' : `could not be read (${(e as Error).message})`;
        warn(`warning: ${file} ${why.replace(/[\r\n]+/g, ' ')}; using the default settings (fix or remove the file)`);
      }
      return null;
    }
  }
  return null;
}

export function parseSavedConfig(raw: Record<string, unknown>): SavedConfig {
  const out: SavedConfig = { version: 1 };
  if (typeof raw.asideProfile === 'string' && raw.asideProfile.trim()) {
    out.asideProfile = raw.asideProfile.trim();
  } else if (raw.asideProfile === null) {
    out.asideProfile = null;
  }
  if (raw.frames === 'repl' || raw.frames === 'cdp') out.frames = raw.frames;
  if (typeof raw.tailscale === 'boolean') out.tailscale = raw.tailscale;
  if (typeof raw.autostart === 'boolean') out.autostart = raw.autostart;
  if (typeof raw.maxFps === 'number' && Number.isInteger(raw.maxFps) && raw.maxFps >= 1 && raw.maxFps <= 60) {
    out.maxFps = raw.maxFps;
  }
  if (typeof raw.port === 'number' && Number.isInteger(raw.port) && raw.port >= 1 && raw.port <= 65535) {
    out.port = raw.port;
  }
  if (typeof raw.host === 'string' && raw.host.trim()) out.host = raw.host.trim();
  return out;
}

export function writeSavedConfig(cfg: SavedConfig, opts: StateDirOptions = {}): string {
  const file = configFilePath(opts);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const clean = parseSavedConfig(cfg as unknown as Record<string, unknown>);
  writeFileSync(file, JSON.stringify(clean, null, 2) + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

export function resolveOrCreateToken(
  fromEnv: string | undefined,
  opts: StateDirOptions = {},
): { token: string; tokenSource: 'env' | 'file' | 'generated'; tokenPath: string } {
  const canonical = tokenFilePath(opts);
  if (fromEnv) return { token: fromEnv, tokenSource: 'env', tokenPath: canonical };

  const candidates = [canonical];
  const legacy = resolveLegacyStateDir(opts);
  if (legacy) candidates.push(join(legacy, 'token'));

  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const t = readFileSync(file, 'utf8').trim();
    if (t) return { token: t, tokenSource: 'file', tokenPath: file };
  }

  const t = randomBytes(24).toString('base64url');
  mkdirSync(dirname(canonical), { recursive: true, mode: 0o700 });
  writeFileSync(canonical, t + '\n', { mode: 0o600 });
  chmodSync(canonical, 0o600);
  return { token: t, tokenSource: 'generated', tokenPath: canonical };
}

/** Convert persisted settings into TETHER_* defaults so CLI flags > env > saved config > built-in defaults. */
export function savedConfigToEnv(saved: SavedConfig | null): Record<string, string> {
  if (!saved) return {};
  const out: Record<string, string> = {};
  if (saved.asideProfile) out.TETHER_ASIDE_PROFILE = saved.asideProfile;
  if (saved.frames) out.TETHER_FRAMES = saved.frames;
  if (saved.maxFps !== undefined) out.TETHER_MAX_FPS = String(saved.maxFps);
  if (saved.port !== undefined) out.TETHER_PORT = String(saved.port);
  if (saved.host) out.TETHER_HOST = saved.host;
  return out;
}

/** Merge saved config < process env (non-empty) < CLI flags. */
export function mergeEnvWithSaved(
  saved: SavedConfig | null,
  env: NodeJS.ProcessEnv,
  cliEnv: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...savedConfigToEnv(saved) };
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && (v !== '' || !(k in merged))) merged[k] = v;
  }
  for (const [k, v] of Object.entries(cliEnv)) merged[k] = v;
  return merged;
}
