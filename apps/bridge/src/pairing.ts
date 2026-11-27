import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export type ExecFn = (
  file: string,
  args: string[],
  options: { timeout: number },
) => Promise<{ stdout: string; stderr: string }>;

const run: ExecFn = promisify(execFile);

export interface PairingBase {
  /** Origin the phone should open, without a trailing slash. */
  base: string;
  /** How it was found: env override, a `tailscale serve` entry for the bridge port, the bare tailnet name, or loopback. */
  via: 'env' | 'serve' | 'tailnet' | 'local';
}

export interface TailscaleServeResult {
  origin: string | null;
  started: boolean;
  error?: string;
}

export const localOrigin = (host: string, port: number) =>
  `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`;

/**
 * Where the phone reaches the bridge. Prefers the `tailscale serve` entry that proxies to the bridge
 * port, so a non-default HTTPS port (e.g. `:8443` when `:443` serves something else) is included.
 */
export async function pairingBase(
  host: string,
  port: number,
  env: NodeJS.ProcessEnv = process.env,
  exec: ExecFn = run,
): Promise<PairingBase> {
  const override = env.TETHER_PUBLIC_URL?.replace(/\/$/, '');
  if (override) return { base: override, via: 'env' };
  const served = await servedOrigin(port, exec);
  if (served) return { base: served, via: 'serve' };
  const name = await tailscaleName(exec);
  if (name) return { base: `https://${name}`, via: 'tailnet' };
  return { base: localOrigin(host, port), via: 'local' };
}

/**
 * Ensure `tailscale serve --bg <port>` is active for the bridge port.
 * No-op if a matching serve entry already exists.
 */
export async function ensureTailscaleServe(
  port: number,
  exec: ExecFn = run,
): Promise<TailscaleServeResult> {
  const existing = await servedOrigin(port, exec);
  if (existing) return { origin: existing, started: false };
  try {
    await exec('tailscale', ['serve', '--bg', String(port)], { timeout: 10000 });
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    const detail = (e.stderr || e.message || String(err)).trim();
    return { origin: null, started: false, error: detail };
  }
  const origin = await servedOrigin(port, exec);
  return { origin, started: true };
}

export const pairingUrl = (base: string, token: string) => `${base}/#token=${encodeURIComponent(token)}`;

async function servedOrigin(port: number, exec: ExecFn = run): Promise<string | null> {
  try {
    const { stdout } = await exec('tailscale', ['serve', 'status', '--json'], { timeout: 3000 });
    const web = (JSON.parse(stdout) as { Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }> }).Web ?? {};
    const target = new RegExp(`^(https?://)?(127\\.0\\.0\\.1|localhost)?:?${port}/?$`);
    for (const [hostPort, cfg] of Object.entries(web)) {
      if (target.test(cfg.Handlers?.['/']?.Proxy ?? '')) return `https://${hostPort.replace(/:443$/, '')}`;
    }
  } catch {
    // tailscale missing, logged out, or nothing served: fall through
  }
  return null;
}

async function tailscaleName(exec: ExecFn = run): Promise<string | null> {
  try {
    const { stdout } = await exec('tailscale', ['status', '--json'], { timeout: 3000 });
    const name = (JSON.parse(stdout) as { Self?: { DNSName?: string } }).Self?.DNSName;
    return name ? name.replace(/\.$/, '') : null;
  } catch {
    return null;
  }
}
