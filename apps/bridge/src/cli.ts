/**
 * Startup flags of the bridge (`npm start -- --frames=cdp`). Each flag overrides one TETHER_* env
 * variable, so the precedence is flag > env (.env) > default and loadConfig stays the one place
 * that reads settings.
 */
import { parseArgs } from 'node:util';
import type { Config } from './config.ts';

export const USAGE = `Usage: npm start -- [flags]        (or: node src/main.ts [flags])

Flags override the TETHER_* variables in .env:
  --frames=repl|cdp    where frames come from                          TETHER_FRAMES (default repl)
                         repl  screenshots through \`aside mcp\` (~15 fps), nothing to set up
                         cdp   CDP screencast of the same tab (up to ~45-60 fps); needs
                               "Allow remote debugging for this browser instance" in
                               aside://inspect/#remote-debugging and an Allow in Aside on every
                               bridge start (REPL screenshots until then)
  --h264, --no-h264    offer H.264 next to JPEG (needs ffmpeg with libx264)  TETHER_H264
  --rtc, --no-rtc      experimental: H.264 over a WebRTC track (needs --h264; UDP on the
                       tailnet IP must reach this Mac)                 TETHER_RTC
  --rtc-host=IPv4      address the WebRTC peers bind to                TETHER_RTC_HOST (default: tailnet IP)
  --rtc-ports=MIN-MAX  UDP port range for WebRTC                       TETHER_RTC_PORTS (default: any)
  --max-fps=N          frame rate cap, 1-60                            TETHER_MAX_FPS (default 24)
  --driver=repl|cdp|auto
                       browser driver                                  TETHER_DRIVER (default repl)
                         repl  \`aside mcp\` for tabs, input and navigation (use this with Aside)
                         cdp   raw CDP only, for a Chromium started with --remote-debugging-port
                         auto  deprecated: try raw CDP at TETHER_CDP_URL first, then repl
  --ts                 also start \`tailscale serve\` and print the tailnet pairing link
  -h, --help           print this and exit`;

export interface Cli {
  /** TETHER_* values set by flags; they win over the environment. */
  env: Record<string, string>;
  tailscale: boolean;
  help: boolean;
}

export class CliError extends Error {}

const FRAMES = ['repl', 'cdp'];
const DRIVERS = ['repl', 'cdp', 'auto'];

export function parseCli(argv: string[]): Cli {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      allowNegative: true,
      options: {
        frames: { type: 'string' },
        driver: { type: 'string' },
        h264: { type: 'boolean' },
        rtc: { type: 'boolean' },
        'rtc-host': { type: 'string' },
        'rtc-ports': { type: 'string' },
        'max-fps': { type: 'string' },
        ts: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (e) {
    throw new CliError((e as Error).message);
  }
  const env: Record<string, string> = {};
  if (values.frames !== undefined) env.TETHER_FRAMES = oneOf('--frames', values.frames, FRAMES);
  if (values.driver !== undefined) env.TETHER_DRIVER = oneOf('--driver', values.driver, DRIVERS);
  if (values.h264 !== undefined) env.TETHER_H264 = values.h264 ? '1' : '0';
  if (values.rtc !== undefined) env.TETHER_RTC = values.rtc ? '1' : '0';
  if (values['rtc-host'] !== undefined) env.TETHER_RTC_HOST = values['rtc-host'];
  if (values['rtc-ports'] !== undefined) env.TETHER_RTC_PORTS = values['rtc-ports'];
  if (values['max-fps'] !== undefined) {
    const v = values['max-fps'];
    const n = Number(v);
    if (!/^\d+$/.test(v) || n < 1 || n > 60) throw new CliError(`--max-fps must be a whole number from 1 to 60, got "${v}"`);
    env.TETHER_MAX_FPS = String(n);
  }
  return { env, tailscale: !!values.ts, help: !!values.help };
}

function oneOf(flag: string, v: string, allowed: string[]): string {
  if (!allowed.includes(v)) throw new CliError(`${flag} must be ${allowed.join('|')}, got "${v}"`);
  return v;
}

/** Where a setting came from, for the startup log. */
function source(key: string, cli: Cli, env: NodeJS.ProcessEnv): string {
  if (key in cli.env) return 'flag';
  if (env[key]) return 'env';
  return 'default';
}

/**
 * Startup lines that say how this bridge gets its frames, and where each choice came from
 * (`env` = the process environment, which includes .env).
 */
export function describeVideo(cfg: Config, cli: Cli, env: NodeJS.ProcessEnv): string[] {
  const src = (key: string) => source(key, cli, env);
  const lines: string[] = [];
  const driver = `driver=${cfg.driver} (${src('TETHER_DRIVER')})`;
  if (cfg.driver === 'cdp') {
    lines.push(`video: ${driver}: raw CDP at ${cfg.cdpUrl} for tabs, input and frames`);
    if (cfg.frames === 'cdp' && src('TETHER_FRAMES') !== 'default') lines.push('video: --frames only applies to the repl driver; the cdp driver always screencasts');
  } else if (cfg.frames === 'cdp') {
    lines.push(`video: frames=cdp (${src('TETHER_FRAMES')}): CDP screencast of the REPL's tab, ${driver}`);
    lines.push(
      'video: needs "Allow remote debugging for this browser instance" in aside://inspect/#remote-debugging; ' +
        'Aside asks to Allow the bridge once per start. Until then, frames are REPL screenshots.',
    );
  } else {
    lines.push(`video: frames=repl (${src('TETHER_FRAMES')}): screenshots through \`${cfg.asideBin} mcp\`, ${driver}`);
  }
  lines.push(`video: max ${cfg.maxFps} fps (${src('TETHER_MAX_FPS')}), h264 ${cfg.h264 ? 'on' : 'off'} (${src('TETHER_H264')})`);
  if (cfg.rtc) {
    const ports = cfg.rtcPorts ? `UDP ${cfg.rtcPorts[0]}-${cfg.rtcPorts[1]}` : 'any UDP port';
    lines.push(`video: rtc on (${src('TETHER_RTC')}), experimental: WebRTC on ${cfg.rtcHost ?? 'the tailnet IP'}, ${ports}`);
  }
  if (cfg.driver === 'auto') {
    lines.push(
      `warning: driver=auto is deprecated: it probes raw CDP at ${cfg.cdpUrl} on every connect and would drive ` +
        'any Chromium listening there. Aside does not serve it; use --driver=repl (the default) or --driver=cdp.',
    );
  }
  return lines;
}
