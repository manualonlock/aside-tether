/**
 * M11: `aside-tether start -i` asks what to enable before the bridge starts: Aside profile, frame
 * source, video (JPEG / H.264 / H.264 + WebRTC), HTML mode and Tailscale. Anything already set by a flag is
 * not asked. The answers become flags for this run only (nothing is saved), and the equivalent
 * command line is printed so the same launch can be repeated without -i.
 */
import type { ProfileInfo } from '@aside-tether/protocol';
import { profileDisplayLabel } from './agent/accounts.ts';
import type { Cli } from './cli.ts';
import { loadConfig } from './config.ts';
import { checkAside, checkFfmpeg, checkTailscale, type PreflightDeps } from './preflight.ts';
import { createTerminalPromptIO, PromptPrinter, type PromptIO } from './prompt-ui.ts';
import { readSavedConfig } from './saved-config.ts';

export interface LaunchDeps {
  env?: NodeJS.ProcessEnv;
  io?: PromptIO;
  preflight?: PreflightDeps;
}

type Video = 'jpeg' | 'h264' | 'rtc';

/** Ask for the start options and return a Cli with the answers as flags. */
export async function runLaunchWizard(cli: Cli, deps: LaunchDeps = {}): Promise<Cli> {
  const env = deps.env ?? process.env;
  const ui = new PromptPrinter(deps.io ?? createTerminalPromptIO());
  const saved = readSavedConfig({ env });
  // What a plain start would use, so it is the preselected answer.
  const cfg = loadConfig({ ...env, ...cli.env }, { savedConfig: saved });
  const exec = deps.preflight?.exec;

  ui.intro('Aside Tether — start');
  ui.step('Checking environment');
  const [aside, tailscale, ffmpeg] = await Promise.all([
    checkAside(cfg.asideBin, exec),
    checkTailscale(exec),
    checkFfmpeg(cfg.ffmpegBin, deps.preflight ?? {}),
  ]);
  if (aside.ok) ui.ok(`Aside CLI signed in (${aside.profiles.length} profile${aside.profiles.length === 1 ? '' : 's'})`);
  else ui.warn(`Aside CLI ${aside.reason === 'missing' ? 'not found' : 'not signed in'}\n${aside.fix}`);
  if (tailscale.running) ui.ok(`Tailscale running (${tailscale.dnsName})`);
  else ui.warn('Tailscale not running: the link works on this Mac only, and WebRTC is unavailable');
  if (ffmpeg.available) ui.ok('ffmpeg with libx264 found');
  else ui.warn('ffmpeg with libx264 not found: H.264 and WebRTC won\'t work without it (`brew install ffmpeg`)');
  ui.gap();

  const out: Cli = { ...cli, env: { ...cli.env } };

  // 1. Aside profile, when there is a choice.
  if (!('TETHER_ASIDE_PROFILE' in cli.env) && aside.profiles.length > 1) {
    const profiles: ProfileInfo[] = [...aside.profiles].sort((a, b) => Number(b.connected) - Number(a.connected));
    const cur = profiles.findIndex((p) => p.id === cfg.asideProfile);
    out.env.TETHER_ASIDE_PROFILE = await ui.select({
      message: 'Aside profile',
      defaultIndex: Math.max(0, cur),
      options: profiles.map((p) => ({ value: p.id, label: `${profileDisplayLabel(p)}${p.connected ? ' (connected)' : ''}` })),
    });
  }

  // 2. Frame source (the cdp driver always screencasts, so only ask for repl).
  if (!('TETHER_FRAMES' in cli.env) && cfg.driver === 'repl') {
    out.env.TETHER_FRAMES = await ui.select({
      message: 'Frames',
      defaultIndex: cfg.frames === 'cdp' ? 1 : 0,
      options: [
        { value: 'repl', label: 'REPL screenshots — works out of the box (~15 fps)' },
        { value: 'cdp', label: 'CDP screencast — smoother (up to 60 fps); Aside asks to Allow on every start' },
      ],
    });
  }

  // 3. Video codec and transport.
  if (!('TETHER_H264' in cli.env) && !('TETHER_RTC' in cli.env)) {
    if (!ffmpeg.available) {
      ui.info('Video: JPEG (H.264 and WebRTC need ffmpeg with libx264)');
      out.env.TETHER_H264 = '0';
      out.env.TETHER_RTC = '0';
    } else {
      const options: { value: Video; label: string }[] = [
        { value: 'h264', label: 'H.264 next to JPEG over the WebSocket' },
        { value: 'jpeg', label: 'JPEG only' },
      ];
      if (tailscale.running) options.push({ value: 'rtc', label: 'H.264 + WebRTC track (UDP on the tailnet IP must reach this Mac)' });
      const current: Video = cfg.rtc ? 'rtc' : cfg.h264 ? 'h264' : 'jpeg';
      const video = await ui.select<Video>({
        message: 'Video',
        defaultIndex: Math.max(0, options.findIndex((o) => o.value === current)),
        options,
      });
      out.env.TETHER_H264 = video === 'jpeg' ? '0' : '1';
      out.env.TETHER_RTC = video === 'rtc' ? '1' : '0';
    }
  }

  // 4. HTML mode (the REPL driver mirrors the DOM; CDP does not).
  if (!('TETHER_DOM' in cli.env) && cfg.driver === 'repl') {
    const dom = await ui.confirm({
      message: 'HTML mode (phones can mirror the page as HTML instead of pictures)?',
      yesLabel: 'Yes',
      noLabel: 'No, pictures only',
      defaultValue: cfg.dom,
    });
    out.env.TETHER_DOM = dom ? '1' : '0';
  }

  // 5. Tailscale link.
  if (!cli.tailscaleSet) {
    out.tailscale = tailscale.running
      ? await ui.confirm({
          message: 'Share over Tailscale (`tailscale serve`)?',
          yesLabel: 'Yes',
          noLabel: 'No, this Mac only',
          defaultValue: saved?.tailscale ?? true,
        })
      : false;
    out.tailscaleSet = true;
  }

  ui.outro('Starting the bridge', [`same as: aside-tether start ${equivalentFlags(out)}`.trimEnd(), '']);
  return out;
}

/** The flags that reproduce this launch without -i. */
export function equivalentFlags(cli: Cli): string {
  const e = cli.env;
  const flags: string[] = [];
  if (e.TETHER_ASIDE_PROFILE) flags.push(`--profile=${e.TETHER_ASIDE_PROFILE}`);
  if (e.TETHER_FRAMES) flags.push(`--frames=${e.TETHER_FRAMES}`);
  if (e.TETHER_DRIVER) flags.push(`--driver=${e.TETHER_DRIVER}`);
  if (e.TETHER_PORT) flags.push(`--port=${e.TETHER_PORT}`);
  if (e.TETHER_H264) flags.push(e.TETHER_H264 === '1' ? '--h264' : '--no-h264');
  if (e.TETHER_RTC === '1') flags.push('--rtc');
  if (e.TETHER_RTC_HOST) flags.push(`--rtc-host=${e.TETHER_RTC_HOST}`);
  if (e.TETHER_RTC_PORTS) flags.push(`--rtc-ports=${e.TETHER_RTC_PORTS}`);
  if (e.TETHER_MAX_FPS) flags.push(`--max-fps=${e.TETHER_MAX_FPS}`);
  if (e.TETHER_DOM === '1') flags.push('--dom');
  if (cli.tailscaleSet) flags.push(cli.tailscale ? '--ts' : '--no-ts');
  return flags.join(' ');
}
