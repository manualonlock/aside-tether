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
  /**
   * How it was found: env override, a `tailscale serve` entry for the bridge port, the tailnet address
   * the bridge would get from `expose` (no entry yet), or loopback.
   */
  via: 'env' | 'serve' | 'tailnet' | 'local';
  /** With `tailnet`: the command that serves the bridge at `base` without replacing another serve entry. */
  expose?: string;
  /** With `local` although Tailscale runs: why no tailnet address can be named, and what to run. */
  blocked?: string;
}

export interface TailscaleServeResult {
  origin: string | null;
  started: boolean;
  error?: string;
}

/** A host as it goes into a URL: an IPv6 address (`::1`) in brackets. */
export const urlHost = (host: string) => (host.includes(':') ? `[${host}]` : host);

export const localOrigin = (host: string, port: number) =>
  `http://${host === '0.0.0.0' ? '127.0.0.1' : urlHost(host)}:${port}`;

/**
 * Where the phone reaches the bridge. Prefers the `tailscale serve` entry that proxies to the bridge
 * port, so a non-default HTTPS port (e.g. `:8443` when `:443` serves something else) is included.
 * Without such an entry it names the address `ensureTailscaleServe` would use, never the bare tailnet
 * name while HTTPS :443 serves something else.
 */
export async function pairingBase(
  host: string,
  port: number,
  env: NodeJS.ProcessEnv = process.env,
  exec: ExecFn = run,
): Promise<PairingBase> {
  const override = env.TETHER_PUBLIC_URL?.replace(/\/$/, '');
  if (override) return { base: override, via: 'env' };
  const plan = await planTailscaleServe(port, exec);
  if (plan.kind === 'served') return { base: plan.origin, via: 'serve' };
  const name = await tailscaleName(exec);
  if (!name) return { base: localOrigin(host, port), via: 'local' };
  if (plan.kind === 'refused') return { base: localOrigin(host, port), via: 'local', blocked: plan.error };
  return { base: `https://${name}${plan.httpsPort === 443 ? '' : `:${plan.httpsPort}`}`, via: 'tailnet', expose: plan.command };
}

/**
 * Ensure `tailscale serve` proxies an HTTPS port to the bridge port, without replacing an entry that
 * is already there: `tailscale serve --bg <port>` (HTTPS :443) when :443 is free, otherwise HTTPS
 * port `<port>`. No-op if a matching serve entry already exists; refuses when neither port is free
 * or the serve status cannot be read.
 */
export async function ensureTailscaleServe(
  port: number,
  exec: ExecFn = run,
): Promise<TailscaleServeResult> {
  const plan = await planTailscaleServe(port, exec);
  if (plan.kind === 'served') return { origin: plan.origin, started: false };
  if (plan.kind === 'refused') return { origin: null, started: false, error: plan.error };
  try {
    await exec('tailscale', plan.args, { timeout: 10000 });
  } catch (err) {
    return { origin: null, started: false, error: execDetail(err) };
  }
  const after = await serveStatus(exec);
  return { origin: 'error' in after ? null : servedOrigin(after.status, port), started: true };
}

export const pairingUrl = (base: string, token: string) => `${base}/#token=${encodeURIComponent(token)}`;

interface ServeConfig {
  TCP?: Record<string, unknown>;
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
  /** Serves started without `--bg`, by session id. */
  Foreground?: Record<string, ServeConfig | null>;
}

type ServePlan =
  /** An entry already proxies to the bridge port. */
  | { kind: 'served'; origin: string }
  /** `tailscale <args>` (shown to the user as `command`) serves the bridge on a free HTTPS port. */
  | { kind: 'start'; args: string[]; command: string; httpsPort: number }
  /** Nothing can be run without the risk of replacing another entry. */
  | { kind: 'refused'; error: string };

/**
 * The one place that decides how the bridge port gets a `tailscale serve` entry. It reads the serve
 * status first and only ever plans a command for an HTTPS port nothing else is served on.
 */
async function planTailscaleServe(port: number, exec: ExecFn): Promise<ServePlan> {
  const own = `tailscale serve --bg --https=${port} http://127.0.0.1:${port}`;
  const read = await serveStatus(exec);
  if ('error' in read) {
    return {
      kind: 'refused',
      error: `could not read \`tailscale serve status\` (${read.error}), so \`tailscale serve\` was left as it is. `
        + `Check that Tailscale is running, then expose this bridge with: ${own}`,
    };
  }
  const origin = servedOrigin(read.status, port);
  if (origin) return { kind: 'served', origin };
  const configs = [read.status, ...Object.values(read.status.Foreground ?? {})];
  const taken = (httpsPort: number) => configs.some((cfg) =>
    String(httpsPort) in (cfg?.TCP ?? {}) || Object.keys(cfg?.Web ?? {}).some((hostPort) => hostPort.endsWith(`:${httpsPort}`)));
  if (!taken(443)) return { kind: 'start', args: ['serve', '--bg', String(port)], command: `tailscale serve --bg ${port}`, httpsPort: 443 };
  if (port !== 443 && !taken(port)) {
    return { kind: 'start', args: ['serve', '--bg', `--https=${port}`, `http://127.0.0.1:${port}`], command: own, httpsPort: port };
  }
  const free = [8443, 10000].find((httpsPort) => !taken(httpsPort)) ?? '<free port>';
  return {
    kind: 'refused',
    error: `HTTPS ports ${[...new Set([443, port])].join(' and ')} already have other \`tailscale serve\` entries, which are not replaced. `
      + `Expose this bridge on a free HTTPS port: tailscale serve --bg --https=${free} http://127.0.0.1:${port}`,
  };
}

/** The serve config, or why it cannot be read. A JSON `null` means there is no serve config yet: nothing is served. */
async function serveStatus(exec: ExecFn): Promise<{ status: ServeConfig } | { error: string }> {
  try {
    const { stdout } = await exec('tailscale', ['serve', 'status', '--json'], { timeout: 3000 });
    const status = JSON.parse(stdout) as ServeConfig | null;
    if (status === null) return { status: {} };
    if (typeof status !== 'object' || Array.isArray(status)) return { error: 'unexpected output' };
    return { status };
  } catch (err) {
    // tailscale missing, logged out, or not answering
    return { error: execDetail(err) };
  }
}

function servedOrigin(status: ServeConfig, port: number): string | null {
  const target = new RegExp(`^(https?://)?(127\\.0\\.0\\.1|localhost)?:?${port}/?$`);
  for (const [hostPort, cfg] of Object.entries(status.Web ?? {})) {
    if (target.test(cfg?.Handlers?.['/']?.Proxy ?? '')) return `https://${hostPort.replace(/:443$/, '')}`;
  }
  return null;
}

function execDetail(err: unknown): string {
  const e = err as { stderr?: string; message?: string };
  return (e.stderr || e.message || String(err)).trim();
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
