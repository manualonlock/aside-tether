import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ProfileInfo } from '@aside-tether/protocol';
import type { ExecFn } from './pairing.ts';
import { ffmpegHasH264 } from './server/h264-encoder.ts';

export const MIN_NODE_MAJOR = 24;

const defaultExec: ExecFn = promisify(execFile);

export interface NodeCheck {
  ok: boolean;
  version: string;
  major: number;
  fix?: string;
}

export interface AsideCheck {
  ok: boolean;
  profiles: ProfileInfo[];
  reason?: 'missing' | 'not_signed_in';
  detail?: string;
  fix?: string;
}

export interface TailscaleCheck {
  running: boolean;
  dnsName: string | null;
}

export interface FfmpegCheck {
  available: boolean;
  hasBrew: boolean;
}

export interface PreflightResult {
  node: NodeCheck;
  aside: AsideCheck;
  tailscale: TailscaleCheck;
  ffmpeg: FfmpegCheck;
}

export interface PreflightDeps {
  nodeVersion?: string;
  asideBin?: string;
  ffmpegBin?: string;
  exec?: ExecFn;
  ffmpegHasH264?: (bin: string) => boolean;
  hasBrew?: () => Promise<boolean>;
}

export function parseNodeMajor(version: string): number {
  const m = /^v?(\d+)/.exec(version.trim());
  return m ? Number(m[1]) : 0;
}

export function checkNode(version: string = process.versions.node): NodeCheck {
  const clean = version.replace(/^v/, '');
  const major = parseNodeMajor(clean);
  if (major >= MIN_NODE_MAJOR) {
    return { ok: true, version: clean, major };
  }
  return {
    ok: false,
    version: clean,
    major,
    fix: `Install Node.js ${MIN_NODE_MAJOR}+ (e.g. \`brew install node@24\` or from https://nodejs.org/) and re-run.`,
  };
}

export async function checkAside(asideBin = 'aside', exec: ExecFn = defaultExec): Promise<AsideCheck> {
  try {
    const { stdout } = await exec(asideBin, ['host', 'profiles', '--json'], { timeout: 15_000 });
    const raw = JSON.parse(stdout) as { profiles?: { profileId: string; label: string; connected: boolean }[] };
    const profiles: ProfileInfo[] = (raw.profiles ?? []).map((p) => ({
      id: p.profileId,
      label: p.label,
      connected: !!p.connected,
    }));
    return { ok: true, profiles };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string };
    if (e.code === 'ENOENT') {
      return {
        ok: false,
        profiles: [],
        reason: 'missing',
        fix: 'Install Aside from https://aside.com, enable the CLI, and run `aside login`.',
      };
    }
    const detail = (e.stderr || e.message || String(err)).trim().split('\n')[0];
    return {
      ok: false,
      profiles: [],
      reason: 'not_signed_in',
      detail,
      fix: 'Sign in with `aside login`, then re-run `aside-tether setup`.',
    };
  }
}

export async function checkTailscale(exec: ExecFn = defaultExec): Promise<TailscaleCheck> {
  try {
    const { stdout } = await exec('tailscale', ['status', '--json'], { timeout: 3000 });
    const data = JSON.parse(stdout) as { BackendState?: string; Self?: { DNSName?: string } };
    if (data.BackendState === 'Running' && data.Self?.DNSName) {
      return { running: true, dnsName: data.Self.DNSName.replace(/\.$/, '') };
    }
    return { running: false, dnsName: null };
  } catch {
    return { running: false, dnsName: null };
  }
}

export async function checkBrew(exec: ExecFn = defaultExec): Promise<boolean> {
  try {
    await exec('brew', ['--version'], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

export async function checkFfmpeg(
  ffmpegBin = 'ffmpeg',
  deps: Pick<PreflightDeps, 'exec' | 'ffmpegHasH264' | 'hasBrew'> = {},
): Promise<FfmpegCheck> {
  const probe = deps.ffmpegHasH264 ?? ffmpegHasH264;
  const available = probe(ffmpegBin);
  const hasBrew = available ? false : await (deps.hasBrew ? deps.hasBrew() : checkBrew(deps.exec));
  return { available, hasBrew };
}

export async function runPreflight(deps: PreflightDeps = {}): Promise<PreflightResult> {
  const exec = deps.exec ?? defaultExec;
  const node = checkNode(deps.nodeVersion);
  const [aside, tailscale, ffmpeg] = await Promise.all([
    checkAside(deps.asideBin ?? 'aside', exec),
    checkTailscale(exec),
    checkFfmpeg(deps.ffmpegBin ?? 'ffmpeg', deps),
  ]);
  return { node, aside, tailscale, ffmpeg };
}
