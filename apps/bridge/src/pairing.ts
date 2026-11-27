import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface PairingBase {
  /** Origin the phone should open, without a trailing slash. */
  base: string;
  /** How it was found: env override, a `tailscale serve` entry for the bridge port, the bare tailnet name, or loopback. */
  via: 'env' | 'serve' | 'tailnet' | 'local';
}

/**
 * Where the phone reaches the bridge. Prefers the `tailscale serve` entry that proxies to the bridge
 * port, so a non-default HTTPS port (e.g. `:8443` when `:443` serves something else) is included.
 */
export async function pairingBase(host: string, port: number, env: NodeJS.ProcessEnv = process.env): Promise<PairingBase> {
  const override = env.TETHER_PUBLIC_URL?.replace(/\/$/, '');
  if (override) return { base: override, via: 'env' };
  const served = await servedOrigin(port);
  if (served) return { base: served, via: 'serve' };
  const name = await tailscaleName();
  if (name) return { base: `https://${name}`, via: 'tailnet' };
  return { base: `http://${host}:${port}`, via: 'local' };
}

export const pairingUrl = (base: string, token: string) => `${base}/#token=${encodeURIComponent(token)}`;

async function servedOrigin(port: number): Promise<string | null> {
  try {
    const { stdout } = await run('tailscale', ['serve', 'status', '--json'], { timeout: 3000 });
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

async function tailscaleName(): Promise<string | null> {
  try {
    const { stdout } = await run('tailscale', ['status', '--json'], { timeout: 3000 });
    const name = (JSON.parse(stdout) as { Self?: { DNSName?: string } }).Self?.DNSName;
    return name ? name.replace(/\.$/, '') : null;
  } catch {
    return null;
  }
}
