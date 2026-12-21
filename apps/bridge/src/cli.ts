/**
 * CLI argument parsing for both the `aside-tether` CLI (`setup`, `start`, `pair`, `config`,
 * `update`, `uninstall`, `bug`) and direct bridge runs (`npm start -- --frames=cdp`).
 * Each bridge flag overrides one TETHER_* env variable, so precedence is:
 *   flag > env (.env) > ~/.aside-tether/config.json > default.
 */
import { parseArgs } from 'node:util';
import type { Config, FrameSource } from './config.ts';

export const USAGE = `Usage: aside-tether start [flags]  (or: npm start -- [flags])

Flags override the TETHER_* variables in .env and ~/.aside-tether/config.json:
  --frames=repl|cdp    where frames come from                          TETHER_FRAMES (default repl)
                         repl  screenshots through \`aside mcp\` (~15 fps), nothing to set up
                         cdp   CDP screencast of the same tab (up to ~45-60 fps); needs
                               "Allow remote debugging for this browser instance" in
                               aside://inspect/#remote-debugging and an Allow in Aside on every
                               bridge start (REPL screenshots until then)
  --profile=ID         default Aside browser profile                   TETHER_ASIDE_PROFILE
  --port=N             loopback HTTP/WS port, 1-65535                  TETHER_PORT (default 8787)
  --h264, --no-h264    offer H.264 next to JPEG when ffmpeg+libx264    TETHER_H264 (default auto)
                       is found (use --no-h264 to force JPEG only)
  --rtc, --no-rtc      H.264 over a WebRTC track (needs H.264; UDP on  TETHER_RTC
                       the tailnet IP must reach this Mac)
  --rtc-host=IPv4      address the WebRTC peers bind to                TETHER_RTC_HOST (default: tailnet IP)
  --rtc-ports=MIN-MAX  UDP port range for WebRTC                       TETHER_RTC_PORTS (default: any)
  --max-fps=N          frame rate cap, 1-60                            TETHER_MAX_FPS (default 24)
  --dom, --no-dom      HTML mode: the phone can mirror the tab's DOM   TETHER_DOM (default off)
                       instead of pictures (REPL driver)
  --driver=repl|cdp|auto
                       browser driver                                  TETHER_DRIVER (default repl)
                         repl  \`aside mcp\` for tabs, input and navigation (use this with Aside)
                         cdp   raw CDP only, for a Chromium started with --remote-debugging-port
                         auto  deprecated: try raw CDP at TETHER_CDP_URL first, then repl
  --ts, --no-ts        start \`tailscale serve\` and print the tailnet pairing link
  -i, --interactive    ask for the profile, frames, video and Tailscale before starting
                       (flags given here are not asked), then print the pairing QR code
  -h, --help           print this and exit`;

export const CLI_USAGE = `Usage: aside-tether <command> [options]

Commands:
  setup       Interactive installer & configuration wizard (supports --yes)
  start       Start the bridge in the foreground (-i: choose options first)
  stop        Stop every bridge started with this state dir (background service and foreground processes)
  pair        Show the phone pairing QR code and URL (--copy to copy URL, --port=N for a bridge on another port)
  config      View or change profile, capture mode, Tailscale, or autostart
  update      Update aside-tether to the latest version (keeps config & token)
  uninstall   Stop every bridge started with this state dir, remove installed files & token
  bug         Report a bug as a GitHub issue (shows the whole report first; --web for the browser form)

Options:
  -h, --help     Show help
  -v, --version  Show version

Run \`aside-tether <command> --help\` for command-specific options.`;

export const PAIR_USAGE = `Usage: aside-tether pair [--copy] [--port=N]

Print the phone pairing QR code and URL.

Options:
  --copy                  Also copy the URL to the clipboard
  --port=N                Port of the running bridge, when it was started with \`aside-tether start --port=N\`
                          (default: TETHER_PORT, else the saved port, else 8787)
  -h, --help              Show this help`;

export const BUG_USAGE = `Usage: aside-tether bug [description] [options]

Report a bug as a GitHub issue in manualonlock/aside-tether.

The report holds your description, the version, the OS, the bridge settings and the last bridge log
lines. The pairing token, host names, e-mail addresses and your home directory are removed. The whole
report is printed first, and nothing is sent before you say yes.

How it is sent: first through your GitHub CLI (\`gh\`), under your GitHub account. If \`gh\` is missing,
signed out or GitHub refuses, a link opens the issue form in your browser with everything filled in,
and you press Create there.

Options:
  --steps=TEXT            Steps to reproduce
  --no-logs               Leave the bridge log lines out
  --attach=FILE           Add a screenshot (PNG, JPEG, GIF or WebP, 10 MB at most); repeat for up to 4.
                          Nothing in a picture is removed: look at what it shows. gh 2.99 or newer
                          attaches it if your account has push access; otherwise you add it by hand.
  --web                   Open the filled-in issue form in the browser instead of filing with gh
  --print                 Print the report and exit; nothing is sent
  -y, --yes               File without asking (needed when there is no terminal to ask on)
  -h, --help              Show this help`;

export interface BugCommand {
  command: 'bug';
  description: string;
  steps?: string;
  /** Pictures to go with the report (--attach, repeatable). */
  attach: string[];
  /** False with --no-logs. */
  logs: boolean;
  web: boolean;
  print: boolean;
  yes: boolean;
  help: boolean;
}

export interface Cli {
  /** TETHER_* values set by flags; they win over the environment. */
  env: Record<string, string>;
  tailscale: boolean;
  /** True when --ts or --no-ts was explicitly passed on the command line. */
  tailscaleSet: boolean;
  /** -i / --interactive: ask before starting and print the pairing QR code once up. */
  interactive: boolean;
  help: boolean;
}

export interface SetupCommand {
  command: 'setup';
  yes: boolean;
  profile?: string;
  frames?: FrameSource;
  tailscale?: boolean;
  autostart?: boolean;
  port?: number;
  maxFps?: number;
  installFfmpeg?: boolean;
  help: boolean;
}

export interface ConfigCommand {
  command: 'config';
  show: boolean;
  yes: boolean;
  profile?: string;
  frames?: FrameSource;
  tailscale?: boolean;
  autostart?: boolean;
  port?: number;
  maxFps?: number;
  help: boolean;
}

export type ParsedCommand =
  | SetupCommand
  | { command: 'start'; cli: Cli }
  | { command: 'stop'; help: boolean }
  | { command: 'pair'; copy: boolean; port?: number; help: boolean }
  | ConfigCommand
  | { command: 'update'; yes: boolean; help: boolean }
  | { command: 'uninstall'; yes: boolean; help: boolean }
  | BugCommand
  | { command: 'help' }
  | { command: 'version' };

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
        profile: { type: 'string' },
        port: { type: 'string' },
        h264: { type: 'boolean' },
        rtc: { type: 'boolean' },
        'rtc-host': { type: 'string' },
        'rtc-ports': { type: 'string' },
        'max-fps': { type: 'string' },
        dom: { type: 'boolean' },
        ts: { type: 'boolean' },
        interactive: { type: 'boolean', short: 'i' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (e) {
    throw new CliError((e as Error).message);
  }
  const env: Record<string, string> = {};
  if (values.frames !== undefined) env.TETHER_FRAMES = oneOf('--frames', values.frames, FRAMES);
  if (values.driver !== undefined) env.TETHER_DRIVER = oneOf('--driver', values.driver, DRIVERS);
  if (values.profile !== undefined) env.TETHER_ASIDE_PROFILE = values.profile;
  if (values.port !== undefined) env.TETHER_PORT = String(parseIntRange('--port', values.port, 1, 65535));
  if (values.h264 !== undefined) env.TETHER_H264 = values.h264 ? '1' : '0';
  if (values.rtc !== undefined) env.TETHER_RTC = values.rtc ? '1' : '0';
  if (values['rtc-host'] !== undefined) env.TETHER_RTC_HOST = values['rtc-host'];
  if (values['rtc-ports'] !== undefined) env.TETHER_RTC_PORTS = values['rtc-ports'];
  if (values['max-fps'] !== undefined) env.TETHER_MAX_FPS = String(parseIntRange('--max-fps', values['max-fps'], 1, 60));
  if (values.dom !== undefined) env.TETHER_DOM = values.dom ? '1' : '0';
  return {
    env,
    tailscale: !!values.ts,
    tailscaleSet: values.ts !== undefined,
    interactive: !!values.interactive,
    help: !!values.help,
  };
}

export function parseCommand(argv: string[]): ParsedCommand {
  if (argv.length === 0) return { command: 'help' };
  const [first, ...rest] = argv;
  if (first === '-h' || first === '--help' || first === 'help') return { command: 'help' };
  if (first === '-v' || first === '--version' || first === 'version') return { command: 'version' };

  // Flag-only invocations default to `start` (e.g. `aside-tether --frames=cdp --ts`).
  if (first!.startsWith('-')) return { command: 'start', cli: parseCli(argv) };

  switch (first) {
    case 'start':
      return { command: 'start', cli: parseCli(rest) };
    case 'stop':
      return parseStopArgs(rest);
    case 'setup':
      return parseSetupArgs(rest);
    case 'config':
      return parseConfigArgs(rest);
    case 'pair':
      return parsePairArgs(rest);
    case 'update':
      return parseSimpleYesArgs('update', rest);
    case 'uninstall':
      return parseSimpleYesArgs('uninstall', rest);
    case 'bug':
      return parseBugArgs(rest);
    default:
      throw new CliError(`Unknown command: "${first}"`);
  }
}

function parseStopArgs(argv: string[]): { command: 'stop'; help: boolean } {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (e) {
    throw new CliError((e as Error).message);
  }
  return { command: 'stop', help: !!values.help };
}

function parseSetupArgs(argv: string[]): SetupCommand {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      allowNegative: true,
      options: {
        yes: { type: 'boolean', short: 'y' },
        profile: { type: 'string' },
        frames: { type: 'string' },
        ts: { type: 'boolean' },
        autostart: { type: 'boolean' },
        port: { type: 'string' },
        'max-fps': { type: 'string' },
        'install-ffmpeg': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (e) {
    throw new CliError((e as Error).message);
  }
  return {
    command: 'setup',
    yes: !!values.yes,
    ...(values.profile !== undefined ? { profile: values.profile } : {}),
    ...(values.frames !== undefined ? { frames: oneOf('--frames', values.frames, FRAMES) as FrameSource } : {}),
    ...(values.ts !== undefined ? { tailscale: values.ts } : {}),
    ...(values.autostart !== undefined ? { autostart: values.autostart } : {}),
    ...(values.port !== undefined ? { port: parseIntRange('--port', values.port, 1, 65535) } : {}),
    ...(values['max-fps'] !== undefined ? { maxFps: parseIntRange('--max-fps', values['max-fps'], 1, 60) } : {}),
    ...(values['install-ffmpeg'] !== undefined ? { installFfmpeg: values['install-ffmpeg'] } : {}),
    help: !!values.help,
  };
}

function parseConfigArgs(argv: string[]): ConfigCommand {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      allowNegative: true,
      options: {
        show: { type: 'boolean' },
        yes: { type: 'boolean', short: 'y' },
        profile: { type: 'string' },
        frames: { type: 'string' },
        ts: { type: 'boolean' },
        autostart: { type: 'boolean' },
        port: { type: 'string' },
        'max-fps': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (e) {
    throw new CliError((e as Error).message);
  }
  return {
    command: 'config',
    show: !!values.show,
    yes: !!values.yes,
    ...(values.profile !== undefined ? { profile: values.profile } : {}),
    ...(values.frames !== undefined ? { frames: oneOf('--frames', values.frames, FRAMES) as FrameSource } : {}),
    ...(values.ts !== undefined ? { tailscale: values.ts } : {}),
    ...(values.autostart !== undefined ? { autostart: values.autostart } : {}),
    ...(values.port !== undefined ? { port: parseIntRange('--port', values.port, 1, 65535) } : {}),
    ...(values['max-fps'] !== undefined ? { maxFps: parseIntRange('--max-fps', values['max-fps'], 1, 60) } : {}),
    help: !!values.help,
  };
}

function parsePairArgs(argv: string[]): { command: 'pair'; copy: boolean; port?: number; help: boolean } {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        copy: { type: 'boolean' },
        port: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (e) {
    throw new CliError((e as Error).message);
  }
  return {
    command: 'pair',
    copy: !!values.copy,
    ...(values.port !== undefined ? { port: parseIntRange('--port', values.port, 1, 65535) } : {}),
    help: !!values.help,
  };
}

function parseBugArgs(argv: string[]): BugCommand {
  let values;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      strict: true,
      // The description, quoted or not: `aside-tether bug the picture freezes`.
      allowPositionals: true,
      allowNegative: true,
      options: {
        steps: { type: 'string' },
        attach: { type: 'string', multiple: true },
        logs: { type: 'boolean' },
        web: { type: 'boolean' },
        print: { type: 'boolean' },
        yes: { type: 'boolean', short: 'y' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (e) {
    throw new CliError((e as Error).message);
  }
  if (values.web && values.yes) throw new CliError('--web and --yes cannot be used together: the browser form is submitted by hand');
  return {
    command: 'bug',
    description: positionals.join(' '),
    ...(values.steps !== undefined ? { steps: values.steps } : {}),
    attach: values.attach ?? [],
    logs: values.logs !== false,
    web: !!values.web,
    print: !!values.print,
    yes: !!values.yes,
    help: !!values.help,
  };
}

function parseSimpleYesArgs<T extends 'update' | 'uninstall'>(
  command: T,
  argv: string[],
): { command: T; yes: boolean; help: boolean } {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        yes: { type: 'boolean', short: 'y' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (e) {
    throw new CliError((e as Error).message);
  }
  return { command, yes: !!values.yes, help: !!values.help };
}

function oneOf(flag: string, v: string, allowed: string[]): string {
  if (!allowed.includes(v)) throw new CliError(`${flag} must be ${allowed.join('|')}, got "${v}"`);
  return v;
}

function parseIntRange(flag: string, v: string, min: number, max: number): number {
  const n = Number(v);
  if (!/^\d+$/.test(v) || n < min || n > max) {
    throw new CliError(`${flag} must be a whole number from ${min} to ${max}, got "${v}"`);
  }
  return n;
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
  const h264Src = src('TETHER_H264');
  const h264Label = h264Src === 'default' ? 'auto (default)' : `${cfg.h264 ? 'on' : 'off'} (${h264Src})`;
  lines.push(`video: max ${cfg.maxFps} fps (${src('TETHER_MAX_FPS')}), h264 ${h264Label}`);
  if (cfg.rtc) {
    const ports = cfg.rtcPorts ? `UDP ${cfg.rtcPorts[0]}-${cfg.rtcPorts[1]}` : 'any UDP port';
    lines.push(`video: rtc on (${src('TETHER_RTC')}): WebRTC on ${cfg.rtcHost ?? 'the tailnet IP'}, ${ports}`);
  }
  if (cfg.dom) {
    lines.push(cfg.driver === 'cdp'
      ? `html: --dom (${src('TETHER_DOM')}) needs the repl driver; the cdp driver shows pictures only`
      : `html: on (${src('TETHER_DOM')}): phones can mirror the tab's DOM (Settings → View: HTML) and tap, scroll and type in it`);
  }
  if (cfg.driver === 'auto') {
    lines.push(
      `warning: driver=auto is deprecated: it probes raw CDP at ${cfg.cdpUrl} on every connect and would drive ` +
        'any Chromium listening there. Aside does not serve it; use --driver=repl (the default) or --driver=cdp.',
    );
  }
  return lines;
}
