import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  mergeEnvWithSaved,
  readSavedConfig,
  resolveOrCreateToken,
  resolveStateDir,
  type SavedConfig,
} from './saved-config.ts';

export type DriverChoice = 'auto' | 'cdp' | 'repl';
/** Where the REPL driver's frames come from: its own screenshots, or a CDP screencast of the same tab. */
export type FrameSource = 'repl' | 'cdp';

export interface Config {
  host: string;
  port: number;
  token: string;
  tokenSource: 'env' | 'file' | 'generated';
  /** The token file: read ('file'), just written ('generated'), or unused while TETHER_TOKEN is set ('env'). */
  tokenPath: string;
  allowedTailscaleUsers: string[];
  driver: DriverChoice;
  cdpUrl: string;
  /** Chromium's DevToolsActivePort: where a browser with chrome://inspect remote debugging listens. */
  cdpPortFile: string;
  frames: FrameSource;
  asideBin: string;
  asideProfile: string | null;
  /** Aside account data dir (state.db, models cache, skills). Read-only. */
  asideHome: string;
  /**
   * `asideHome` is the default guess (`~/.aside/u/0`), not TETHER_ASIDE_HOME: the bridge then uses
   * `~/.aside/u/<id>` of the account the browser profile belongs to (`aside account list`).
   */
  asideHomeDefault?: boolean;
  /** Aside's Chromium user data dir (Local State, profile History/Bookmarks). Read-only. */
  asideUserData: string;
  clientDist: string;
  jpegQuality: number;
  maxFps: number;
  /** Auto-enabled when ffmpeg with libx264 is available; set TETHER_H264=0 (--no-h264) to disable. */
  h264: boolean;
  ffmpegBin: string;
  /** TETHER_RTC=1: WebRTC track for H.264 sockets (needs ffmpeg with libx264 and werift). */
  rtc: boolean;
  /** IPv4 the WebRTC peers bind to (TETHER_RTC_HOST); null: the first tailnet address (100.64.0.0/10). */
  rtcHost: string | null;
  /** UDP port range for the peers (TETHER_RTC_PORTS=min-max); null: any free port. */
  rtcPorts: [number, number] | null;
  /** Site patches directory (TETHER_SITE_PATCHES, default <repo>/patches; `off` disables). */
  sitePatchesDir: string | null;
  /** Tether's own state dir (~/.aside-tether or TETHER_HOME): token, config, routines.json. Missing in tests: routines stay in memory. */
  stateDir?: string;
  /** TETHER_DOM=1 (--dom): HTML mode, a live mirror of the tab's DOM that taps, scrolling and typing go through (REPL driver only). */
  dom: boolean;
}

export interface LoadConfigOptions {
  /** Read saved ~/.aside-tether/config.json as base defaults under env. */
  readSaved?: boolean;
  /** Explicit saved config override (takes precedence over readSaved; pass null to disable). */
  savedConfig?: SavedConfig | null;
  /** Override state dir for token & saved config (tests). */
  stateDir?: string;
  /** Override home dir for token & saved config (tests). */
  homeDir?: string;
}

const here = dirname(fileURLToPath(import.meta.url));

/** Resolve the prebuilt PWA static directory both in-repo and when installed as a package. */
export function resolveClientDist(fromDir: string = here, env: NodeJS.ProcessEnv = process.env): string {
  if (env.TETHER_CLIENT_DIST) return resolve(env.TETHER_CLIENT_DIST);
  const candidates = [
    resolve(fromDir, '../../client/dist'),
    resolve(fromDir, '../client/dist'),
    resolve(fromDir, '../../dist/client'),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'index.html'))) return dir;
  }
  return candidates[0]!;
}

/** Resolve the site patches directory both in-repo and when installed as a package. */
export function resolveSitePatchesDir(fromDir: string = here, env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.TETHER_SITE_PATCHES === 'off') return null;
  if (env.TETHER_SITE_PATCHES) return resolve(env.TETHER_SITE_PATCHES);
  const candidates = [
    resolve(fromDir, '../../../patches'),
    resolve(fromDir, '../patches'),
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return candidates[0]!;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, opts: LoadConfigOptions = {}): Config {
  const stateOpts = { env, homeDir: opts.homeDir, stateDir: opts.stateDir };
  const saved = opts.savedConfig !== undefined ? opts.savedConfig : opts.readSaved ? readSavedConfig(stateOpts) : null;
  const effectiveEnv = saved ? mergeEnvWithSaved(saved, env) : env;

  const { token, tokenSource, tokenPath } = resolveOrCreateToken(effectiveEnv.TETHER_TOKEN, stateOpts);
  // repl by default: Aside serves no /json/version, and `auto` would drive any Chromium on TETHER_CDP_URL.
  const driver = (effectiveEnv.TETHER_DRIVER || 'repl') as DriverChoice;
  if (!['auto', 'cdp', 'repl'].includes(driver)) throw new Error(`TETHER_DRIVER must be auto|cdp|repl, got ${driver}`);
  // Auto-enable H.264 offering when ffmpeg with libx264 is found unless explicitly disabled (--no-h264 / TETHER_H264=0).
  const h264 = effectiveEnv.TETHER_H264 !== '0';
  const rtc = effectiveEnv.TETHER_RTC === '1';
  if (rtc && !h264) {
    throw new Error('TETHER_RTC=1 requires H.264 (cannot be used with TETHER_H264=0 / --no-h264): H.264 over the WebSocket is the fallback when WebRTC fails');
  }
  const home = opts.homeDir ?? homedir();
  const asideUserData = effectiveEnv.TETHER_ASIDE_USER_DATA || join(home, 'Library', 'Application Support', 'Aside');
  return {
    host: effectiveEnv.TETHER_HOST || '127.0.0.1',
    port: port(effectiveEnv.TETHER_PORT),
    token,
    tokenSource,
    tokenPath,
    allowedTailscaleUsers: list(effectiveEnv.TETHER_TAILSCALE_USERS),
    driver,
    cdpUrl: effectiveEnv.TETHER_CDP_URL || 'http://127.0.0.1:9222',
    cdpPortFile: effectiveEnv.TETHER_CDP_PORT_FILE || join(asideUserData, 'DevToolsActivePort'),
    frames: frameSource(effectiveEnv.TETHER_FRAMES),
    asideBin: effectiveEnv.TETHER_ASIDE_BIN || 'aside',
    asideProfile: effectiveEnv.TETHER_ASIDE_PROFILE || null,
    asideHome: effectiveEnv.TETHER_ASIDE_HOME || join(home, '.aside', 'u', '0'),
    asideHomeDefault: !effectiveEnv.TETHER_ASIDE_HOME,
    asideUserData,
    clientDist: resolveClientDist(here, effectiveEnv),
    jpegQuality: clamp(int(effectiveEnv.TETHER_JPEG_QUALITY, 60), 30, 90),
    maxFps: clamp(int(effectiveEnv.TETHER_MAX_FPS, 24), 1, 60),
    h264,
    ffmpegBin: effectiveEnv.TETHER_FFMPEG || 'ffmpeg',
    rtc,
    rtcHost: rtcHost(effectiveEnv.TETHER_RTC_HOST),
    rtcPorts: portRange(effectiveEnv.TETHER_RTC_PORTS),
    sitePatchesDir: resolveSitePatchesDir(here, effectiveEnv),
    dom: effectiveEnv.TETHER_DOM === '1',
    stateDir: resolveStateDir(stateOpts),
  };
}

/** TETHER_PORT (or the saved config's port): unset is 8787, anything but 1-65535 is refused like `--port`. */
function port(v: string | undefined): number {
  if (!v) return 8787;
  const n = Number(v);
  if (!/^\d+$/.test(v.trim()) || !Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`TETHER_PORT must be a whole number from 1 to 65535, got "${v}"`);
  return n;
}

function frameSource(v: string | undefined): FrameSource {
  if (!v || v === 'repl') return 'repl';
  if (v === 'cdp') return 'cdp';
  throw new Error(`TETHER_FRAMES must be repl|cdp, got ${v}`);
}

function rtcHost(v: string | undefined): string | null {
  if (!v) return null;
  const parts = v.split('.');
  const ok = parts.length === 4 && parts.every((x) => /^\d{1,3}$/.test(x) && Number(x) <= 255);
  if (!ok || v === '0.0.0.0') throw new Error(`TETHER_RTC_HOST must be one IPv4 address (not 0.0.0.0), got ${v}`);
  return v;
}

function portRange(v: string | undefined): [number, number] | null {
  if (!v) return null;
  const m = /^(\d+)-(\d+)$/.exec(v);
  const lo = Number(m?.[1]);
  const hi = Number(m?.[2]);
  if (!m || lo < 1024 || hi > 65535 || lo >= hi) throw new Error(`TETHER_RTC_PORTS must be min-max with 1024 <= min < max <= 65535, got ${v}`);
  return [lo, hi];
}

const int = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : d);
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const list = (v: string | undefined) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);
