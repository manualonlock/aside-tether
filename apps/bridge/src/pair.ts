/**
 * `aside-tether pair` / `npm run pair`: print a QR code (and the link) that pairs the phone with
 * this bridge. Uses the same token & config resolution as the bridge (TETHER_TOKEN, else
 * ~/.aside-tether/token).
 *   --copy     also copy the link to the clipboard (macOS pbcopy)
 *   --port=N   the bridge's port, when it was started with `start --port=N` (else TETHER_PORT / the saved port)
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { CliError, PAIR_USAGE, parseCommand } from './cli.ts';
import { loadConfig } from './config.ts';
import { localOrigin, pairingBase, pairingUrl, type ExecFn } from './pairing.ts';

/** What the running bridge says about a token: it takes it, it refuses it, or it could not be asked. */
export type TokenProbe = 'accepted' | 'rejected' | 'unknown';

export interface PairOptions {
  copy?: boolean;
  /** `--port=N`: the port of the running bridge; wins over TETHER_PORT and the saved port, as for `start`. */
  port?: number;
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  homeDir?: string;
  exec?: ExecFn;
  write?: (line: string) => void;
  /** Where the token warning goes (default: stderr). */
  warn?: (line: string) => void;
  checkHealth?: (url: string) => Promise<boolean>;
  /** Override asking the bridge whether it accepts the token (tests). */
  probeToken?: (origin: string, token: string) => Promise<TokenProbe>;
}

export interface PairOutput {
  qr: string;
  url: string;
  maskedUrl: string;
  base: string;
  via: 'env' | 'serve' | 'tailnet' | 'local';
  bridgeUp: boolean;
  /** The running bridge answered that it does not accept the token of this link. */
  tokenRejected: boolean;
}

export function maskPairingUrl(url: string): string {
  return url.replace(/(#token=).+$/, '$1••••••');
}

export async function renderQr(url: string): Promise<string> {
  const { modules } = QRCode.create(url, { errorCorrectionLevel: 'M' });
  const quietZone = 4;
  const end = modules.size + quietZone;
  const darkAt = (row: number, col: number): number =>
    row >= 0 && row < modules.size && col >= 0 && col < modules.size
      ? modules.get(row, col)
      : 0;
  // Paint dark modules with the background so terminal glyph padding does not
  // cut white seams through dark borders. In mixed cells, draw the light half.
  const cells = ['\x1b[107m ', '\x1b[97;40m▀', '\x1b[97;40m▄', '\x1b[40m '];
  const lines: string[] = [];

  for (let row = -quietZone; row < end; row += 2) {
    let line = '';
    for (let col = -quietZone; col < end; col++) {
      line += cells[2 * darkAt(row, col) + darkAt(row + 1, col)];
    }
    lines.push(line + '\x1b[0m');
  }

  return lines.join('\n');
}

/**
 * Does the bridge on `origin` accept `token`? Asks for a screenshot that does not exist, with the token
 * as Bearer: 401 = token refused, 404 = token accepted and nothing found (http.ts serveScreenshot).
 * Plain HTTP on purpose: a WebSocket `hello` would open a session on the bridge. Any other answer, a
 * timeout or a network error is 'unknown'.
 */
export async function probeBridgeToken(origin: string, token: string, timeoutMs = 2000): Promise<TokenProbe> {
  // HTTP strips whitespace around a header value, so such a token cannot be checked this way.
  if (token !== token.trim()) return 'unknown';
  const id = randomBytes(8).toString('hex');
  const head = (path: string, headers: Record<string, string> = {}): Promise<Response> =>
    fetch(`${origin}${path}`, { method: 'HEAD', headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
  try {
    const shot = await head(`/screenshots/${id}`, { Authorization: `Bearer ${token}` });
    if (shot.status === 404) return 'accepted';
    if (shot.status !== 401) return 'unknown';
    // A bridge with a Tailscale user allowlist also answers 401, whatever the token, to a request that
    // carries no tailnet identity. `/res/` takes no token: it answers such a request 403, else 404.
    const open = await head(`/res/${id}/${id}`);
    return open.status === 404 ? 'rejected' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Where a command took the pairing token from, for its own output. */
export function describeTokenSource(
  tokenSource: 'env' | 'file' | 'generated',
  tokenPath: string,
  homeDir: string = homedir(),
): string {
  if (tokenSource === 'env') return "TETHER_TOKEN in this command's environment";
  return tokenPath.startsWith(homeDir + '/') ? `~${tokenPath.slice(homeDir.length)}` : tokenPath;
}

export interface TokenCheck {
  host: string;
  port: number;
  token: string;
  tokenSource: 'env' | 'file' | 'generated';
  tokenPath: string;
  homeDir?: string;
  /** This command has a Tailscale user allowlist configured: a local request cannot check the token. */
  allowlist: boolean;
}

/**
 * The warning to print with a pairing link whose token the running bridge refuses (the bridge and this
 * command resolved different tokens); null when the bridge accepts the token or cannot tell.
 */
export async function tokenRejectedWarning(
  check: TokenCheck,
  probe: (origin: string, token: string) => Promise<TokenProbe> = probeBridgeToken,
): Promise<string | null> {
  if (check.allowlist) return null;
  if ((await probe(localOrigin(check.host, check.port), check.token)) !== 'rejected') return null;
  const from = describeTokenSource(check.tokenSource, check.tokenPath, check.homeDir);
  return [
    `the bridge on ${check.host}:${check.port} rejects this token (from ${from}): the phone cannot pair with this link.`,
    'The bridge was started with a different token (e.g. TETHER_TOKEN in its environment).',
    check.tokenSource === 'env'
      ? "Run `aside-tether pair` with the bridge's TETHER_TOKEN (without TETHER_TOKEN if the bridge has none), or restart the bridge with this TETHER_TOKEN."
      : 'Run `aside-tether pair` with the same TETHER_TOKEN as the bridge, or restart the bridge without TETHER_TOKEN.',
  ].join('\n');
}

export async function runPair(opts: PairOptions = {}): Promise<PairOutput> {
  const baseEnv = opts.env ?? process.env;
  // --port goes in as TETHER_PORT, the way `start` applies its flags: flag > env > saved config.
  const env = opts.port !== undefined ? { ...baseEnv, TETHER_PORT: String(opts.port) } : baseEnv;
  const write = opts.write ?? ((line: string) => console.log(line));
  const warn = opts.warn ?? ((line: string) => console.error(line));
  const cfg = loadConfig(env, { readSaved: true, stateDir: opts.stateDir, homeDir: opts.homeDir });
  const { base, via, expose, blocked } = await pairingBase(cfg.host, cfg.port, env, opts.exec);
  const url = pairingUrl(base, cfg.token);
  const qr = await renderQr(url);

  write(qr);
  write(`Scan with the phone camera, or open: ${url}\n`);
  write(`token from ${describeTokenSource(cfg.tokenSource, cfg.tokenPath, opts.homeDir)}`);

  if (via === 'tailnet') write(`warning: no \`tailscale serve\` entry proxies to port ${cfg.port}. Run once: ${expose}`);
  if (via === 'local') {
    write(blocked
      ? `warning: this link only works on the laptop itself: ${blocked}`
      : 'warning: Tailscale not found; this link only works on the laptop itself.');
  }

  const healthUrl = `http://${cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host}:${cfg.port}/healthz`;
  let bridgeUp = false;
  if (opts.checkHealth) {
    bridgeUp = await opts.checkHealth(healthUrl);
  } else {
    try {
      const r = await fetch(healthUrl, { signal: AbortSignal.timeout(1500) });
      bridgeUp = r.ok;
    } catch {
      bridgeUp = false;
    }
  }
  let tokenRejected = false;
  if (!bridgeUp) {
    write(`warning: the bridge is not running on ${cfg.host}:${cfg.port}. Start it with: aside-tether start${opts.port !== undefined ? ` --port=${opts.port}` : ''}`);
  } else {
    // An injected health check stands in for the bridge: there is then no real bridge to ask.
    const probe = opts.probeToken ?? (opts.checkHealth ? null : probeBridgeToken);
    const rejected = probe
      ? await tokenRejectedWarning({
          host: cfg.host,
          port: cfg.port,
          token: cfg.token,
          tokenSource: cfg.tokenSource,
          tokenPath: cfg.tokenPath,
          homeDir: opts.homeDir,
          allowlist: cfg.allowedTailscaleUsers.length > 0,
        }, probe)
      : null;
    if (rejected) {
      tokenRejected = true;
      warn(`warning: ${rejected}`);
    }
  }

  if (opts.copy) {
    try {
      execFileSync('pbcopy', { input: url });
      write('link copied to the clipboard');
    } catch {
      write('could not copy (pbcopy is macOS only)');
    }
  }

  return { qr, url, maskedUrl: maskPairingUrl(url), base, via, bridgeUp, tokenRejected };
}

function isDirectEntry(metaUrl: string): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(process.argv[1]);
  } catch {
    return fileURLToPath(metaUrl) === process.argv[1];
  }
}

if (isDirectEntry(import.meta.url)) {
  // `npm run pair -- [--copy] [--port=N]`: the same options as `aside-tether pair`.
  try {
    const parsed = parseCommand(['pair', ...process.argv.slice(2)]);
    if (parsed.command === 'pair') {
      if (parsed.help) console.log(PAIR_USAGE);
      else await runPair({ copy: parsed.copy, port: parsed.port });
    }
  } catch (e) {
    if (!(e instanceof CliError)) throw e;
    console.error(`aside-tether: ${e.message}\n\n${PAIR_USAGE}`);
    process.exit(2);
  }
}
