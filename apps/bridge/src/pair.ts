/**
 * `aside-tether pair` / `npm run pair`: print a QR code (and the link) that pairs the phone with
 * this bridge. Uses the same token & config resolution as the bridge (TETHER_TOKEN, else
 * ~/.aside-tether/token).
 *   --copy   also copy the link to the clipboard (macOS pbcopy)
 */
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { loadConfig } from './config.ts';
import { pairingBase, pairingUrl, type ExecFn } from './pairing.ts';

export interface PairOptions {
  copy?: boolean;
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  homeDir?: string;
  exec?: ExecFn;
  write?: (line: string) => void;
  checkHealth?: (url: string) => Promise<boolean>;
}

export interface PairOutput {
  qr: string;
  url: string;
  maskedUrl: string;
  base: string;
  via: 'env' | 'serve' | 'tailnet' | 'local';
  bridgeUp: boolean;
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

export async function runPair(opts: PairOptions = {}): Promise<PairOutput> {
  const env = opts.env ?? process.env;
  const write = opts.write ?? ((line: string) => console.log(line));
  const cfg = loadConfig(env, { readSaved: true, stateDir: opts.stateDir, homeDir: opts.homeDir });
  const { base, via } = await pairingBase(cfg.host, cfg.port, env, opts.exec);
  const url = pairingUrl(base, cfg.token);
  const qr = await renderQr(url);

  write(qr);
  write(`Scan with the phone camera, or open: ${url}\n`);
  write(`token from ${cfg.tokenSource === 'env' ? 'TETHER_TOKEN in .env' : '~/.aside-tether/token'}`);

  if (via === 'tailnet') write(`warning: no \`tailscale serve\` entry proxies to port ${cfg.port}. Run once: tailscale serve --bg ${cfg.port}`);
  if (via === 'local') write('warning: Tailscale not found; this link only works on the laptop itself.');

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
  if (!bridgeUp) {
    write(`warning: the bridge is not running on ${cfg.host}:${cfg.port}. Start it with: aside-tether start`);
  }

  if (opts.copy) {
    try {
      execFileSync('pbcopy', { input: url });
      write('link copied to the clipboard');
    } catch {
      write('could not copy (pbcopy is macOS only)');
    }
  }

  return { qr, url, maskedUrl: maskPairingUrl(url), base, via, bridgeUp };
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
  await runPair({ copy: process.argv.includes('--copy') });
}
