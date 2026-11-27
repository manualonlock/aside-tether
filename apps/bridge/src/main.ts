import { CliError, describeVideo, parseCli, USAGE } from './cli.ts';
import { loadConfig } from './config.ts';
import { ensureTailscaleServe, localOrigin, pairingBase, pairingUrl } from './pairing.ts';
import { createBridgeServer } from './server/http.ts';
import { Hub } from './server/hub.ts';

const log = (m: string) => console.log(`[aside-tether ${new Date().toISOString().slice(11, 19)}] ${m}`);

let cli;
let cfg;
try {
  cli = parseCli(process.argv.slice(2));
  if (cli.help) {
    console.log(USAGE);
    process.exit(0);
  }
  cfg = loadConfig({ ...process.env, ...cli.env });
} catch (e) {
  console.error(`aside-tether: ${(e as Error).message}`);
  if (e instanceof CliError) console.error(`\n${USAGE}`);
  process.exit(2);
}
const useTailscale = cli.tailscale;
const hub = new Hub(cfg, log);
const server = createBridgeServer(hub, log);

server.listen(cfg.port, cfg.host, async () => {
  log(`bridge listening on http://${cfg.host}:${cfg.port}`);
  for (const line of describeVideo(cfg, cli, process.env)) log(line);
  if (cfg.tokenSource === 'generated') log('generated a new pairing token in ~/.aside-tether/token');
  if (useTailscale) {
    const ts = await ensureTailscaleServe(cfg.port);
    if (ts.started) log(`started tailscale serve for port ${cfg.port}`);
    if (ts.error) log(`warning: failed to start tailscale serve: ${ts.error}`);
    const { base, via } = await pairingBase(cfg.host, cfg.port);
    log(`pair the phone once: ${pairingUrl(base, cfg.token)} (or run \`npm run pair\` for a QR code)`);
    if (via === 'tailnet' && !ts.error) log(`expose it on the tailnet (once): tailscale serve --bg ${cfg.port}`);
    if (via === 'local' && !ts.error) log('warning: Tailscale not found; this link only works on the laptop itself.');
  } else {
    log(`open locally: ${pairingUrl(localOrigin(cfg.host, cfg.port), cfg.token)} (pass --ts for Tailscale)`);
  }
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
