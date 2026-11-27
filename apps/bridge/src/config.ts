import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type DriverChoice = 'auto' | 'cdp' | 'repl';
/** Where the REPL driver's frames come from: its own screenshots, or a CDP screencast of the same tab. */
export type FrameSource = 'repl' | 'cdp';

export interface Config {
  host: string;
  port: number;
  token: string;
  tokenSource: 'env' | 'file' | 'generated';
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
  /** Aside's Chromium user data dir (Local State, profile History/Bookmarks). Read-only. */
  asideUserData: string;
  clientDist: string;
  jpegQuality: number;
  maxFps: number;
  /** TETHER_H264=1: offer H.264 (needs ffmpeg with libx264). */
  h264: boolean;
  ffmpegBin: string;
  /** TETHER_RTC=1: experimental WebRTC track for H.264 sockets (needs TETHER_H264=1 and werift). */
  rtc: boolean;
  /** IPv4 the WebRTC peers bind to (TETHER_RTC_HOST); null: the first tailnet address (100.64.0.0/10). */
  rtcHost: string | null;
  /** UDP port range for the peers (TETHER_RTC_PORTS=min-max); null: any free port. */
  rtcPorts: [number, number] | null;
  /** Site patches directory (TETHER_SITE_PATCHES, default <repo>/patches; `off` disables). */
  sitePatchesDir: string | null;
}

const here = dirname(fileURLToPath(import.meta.url));
const TOKEN_FILE = join(homedir(), '.aside-tether', 'token');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const { token, tokenSource } = resolveToken(env.TETHER_TOKEN);
  // repl by default: Aside serves no /json/version, and `auto` would drive any Chromium on TETHER_CDP_URL.
  const driver = (env.TETHER_DRIVER || 'repl') as DriverChoice;
  if (!['auto', 'cdp', 'repl'].includes(driver)) throw new Error(`TETHER_DRIVER must be auto|cdp|repl, got ${driver}`);
  const h264 = env.TETHER_H264 === '1';
  const rtc = env.TETHER_RTC === '1';
  if (rtc && !h264) throw new Error('TETHER_RTC=1 needs TETHER_H264=1: H.264 over the WebSocket is the fallback when WebRTC fails');
  const asideUserData = env.TETHER_ASIDE_USER_DATA || join(homedir(), 'Library', 'Application Support', 'Aside');
  return {
    host: env.TETHER_HOST || '127.0.0.1',
    port: int(env.TETHER_PORT, 8787),
    token,
    tokenSource,
    allowedTailscaleUsers: list(env.TETHER_TAILSCALE_USERS),
    driver,
    cdpUrl: env.TETHER_CDP_URL || 'http://127.0.0.1:9222',
    cdpPortFile: env.TETHER_CDP_PORT_FILE || join(asideUserData, 'DevToolsActivePort'),
    frames: frameSource(env.TETHER_FRAMES),
    asideBin: env.TETHER_ASIDE_BIN || 'aside',
    asideProfile: env.TETHER_ASIDE_PROFILE || null,
    asideHome: env.TETHER_ASIDE_HOME || join(homedir(), '.aside', 'u', '0'),
    asideUserData,
    clientDist: resolve(here, '../../client/dist'),
    jpegQuality: clamp(int(env.TETHER_JPEG_QUALITY, 60), 30, 90),
    maxFps: clamp(int(env.TETHER_MAX_FPS, 24), 1, 60),
    h264,
    ffmpegBin: env.TETHER_FFMPEG || 'ffmpeg',
    rtc,
    rtcHost: rtcHost(env.TETHER_RTC_HOST),
    rtcPorts: portRange(env.TETHER_RTC_PORTS),
    sitePatchesDir: env.TETHER_SITE_PATCHES === 'off' ? null : resolve(env.TETHER_SITE_PATCHES || resolve(here, '../../../patches')),
  };
}

function resolveToken(fromEnv: string | undefined): { token: string; tokenSource: Config['tokenSource'] } {
  if (fromEnv) return { token: fromEnv, tokenSource: 'env' };
  if (existsSync(TOKEN_FILE)) {
    const t = readFileSync(TOKEN_FILE, 'utf8').trim();
    if (t) return { token: t, tokenSource: 'file' };
  }
  const t = randomBytes(24).toString('base64url');
  mkdirSync(dirname(TOKEN_FILE), { recursive: true, mode: 0o700 });
  writeFileSync(TOKEN_FILE, t + '\n', { mode: 0o600 });
  chmodSync(TOKEN_FILE, 0o600);
  return { token: t, tokenSource: 'generated' };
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
