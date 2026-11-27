/**
 * `npm run pair`: print a QR code (and the link) that pairs the phone with this bridge.
 * Uses the same token resolution as the bridge (TETHER_TOKEN, else ~/.aside-tether/token).
 *   --copy   also copy the link to the clipboard (macOS pbcopy)
 */
import { execFileSync } from 'node:child_process';
import QRCode from 'qrcode';
import { loadConfig } from './config.ts';
import { pairingBase, pairingUrl } from './pairing.ts';

const cfg = loadConfig();
const { base, via } = await pairingBase(cfg.host, cfg.port);
const url = pairingUrl(base, cfg.token);

console.log(await QRCode.toString(url, { type: 'terminal', small: true, errorCorrectionLevel: 'L' }));
console.log(`Scan with the phone camera, or open: ${url}\n`);
console.log(`token from ${cfg.tokenSource === 'env' ? 'TETHER_TOKEN in .env' : '~/.aside-tether/token'}`);

if (via === 'tailnet') console.log(`warning: no \`tailscale serve\` entry proxies to port ${cfg.port}. Run once: tailscale serve --bg ${cfg.port}`);
if (via === 'local') console.log('warning: Tailscale not found; this link only works on the laptop itself.');

try {
  await fetch(`http://${cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host}:${cfg.port}/`, { signal: AbortSignal.timeout(1500) });
} catch {
  console.log(`warning: the bridge is not running on ${cfg.host}:${cfg.port}. Start it with: npm start`);
}

if (process.argv.includes('--copy')) {
  try {
    execFileSync('pbcopy', { input: url });
    console.log('link copied to the clipboard');
  } catch {
    console.log('could not copy (pbcopy is macOS only)');
  }
}
