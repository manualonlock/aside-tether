import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Config } from '../config.ts';

/**
 * Two layers:
 *  1. Upgrade time: Origin must match Host (blocks cross-site WS from a phone browser tab),
 *     and if an allowlist is configured, the Tailscale-User-Login header injected by
 *     `tailscale serve` must be on it.
 *  2. First message: `hello.token` must equal the bridge token (constant-time compare).
 *
 * The bridge binds to loopback, so the only remote path in is Tailscale Serve (HTTPS + identity).
 */
export function checkUpgrade(req: IncomingMessage, cfg: Config): { ok: true; user: string | null } | { ok: false; reason: string } {
  const origin = req.headers.origin;
  const host = req.headers['x-forwarded-host'] ?? req.headers.host;
  if (origin) {
    let originHost: string;
    try {
      originHost = new URL(origin).host;
    } catch {
      return { ok: false, reason: 'bad origin' };
    }
    const isDevProxy = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(originHost);
    if (originHost !== host && !isDevProxy) return { ok: false, reason: `origin ${origin} != host ${String(host)}` };
  }
  const tsUser = header(req, 'tailscale-user-login');
  if (cfg.allowedTailscaleUsers.length > 0 && (!tsUser || !cfg.allowedTailscaleUsers.includes(tsUser))) {
    return { ok: false, reason: `tailscale user ${tsUser ?? '(none)'} not allowed` };
  }
  return { ok: true, user: tsUser };
}

export function tokenMatches(given: unknown, expected: string): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function header(req: IncomingMessage, name: string): string | null {
  const v = req.headers[name];
  return typeof v === 'string' && v ? v : null;
}
