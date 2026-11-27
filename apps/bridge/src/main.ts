import { loadConfig } from './config.ts';
import { pairingBase, pairingUrl } from './pairing.ts';
import { createBridgeServer } from './server/http.ts';
import { Hub } from './server/hub.ts';

const log = (m: string) => console.log(`[aside-tether ${new Date().toISOString().slice(11, 19)}] ${m}`);

const cfg = loadConfig();
const hub = new Hub(cfg, log);
const server = createBridgeServer(hub, log);

server.listen(cfg.port, cfg.host, async () => {
  log(`bridge listening on http://${cfg.host}:${cfg.port} (driver=${cfg.driver})`);
  if (cfg.tokenSource === 'generated') log('generated a new pairing token in ~/.aside-tether/token');
  const { base, via } = await pairingBase(cfg.host, cfg.port);
  log(`pair the phone once: ${pairingUrl(base, cfg.token)} (or run \`npm run pair\` for a QR code)`);
  if (via === 'tailnet') log(`expose it on the tailnet (once): tailscale serve --bg ${cfg.port}`);
  hub.start();
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, async () => {
    log(`${sig}: shutting down`);
    await hub.shutdown();
    server.close();
    process.exit(0);
  });
}
