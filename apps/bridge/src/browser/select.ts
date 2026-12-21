import type { Config } from '../config.ts';
import { browserWsFromPortFile, CdpConnection } from './cdp-client.ts';
import { CdpDriver } from './cdp-driver.ts';
import { CdpFrames } from './cdp-frames.ts';
import type { BrowserDriver } from './driver.ts';
import { ReplDriver } from './repl-driver.ts';

/** How long a new CDP connection may wait for the user to allow it in the browser. */
const CDP_ALLOW_TIMEOUT_MS = 5 * 60_000;
/** When to remind that the connection still waits for that Allow. */
const CDP_WAIT_NOTICE_MS = 15_000;

let sharedFrames: CdpFrames | null = null;

/**
 * TETHER_FRAMES=cdp: one screencast source for every REPL driver of this process (a profile
 * switch restarts the driver; a new CDP connection would ask the user to allow it again).
 */
export function framesFor(cfg: Config, log: (msg: string) => void): CdpFrames | null {
  if (cfg.frames !== 'cdp') return null;
  sharedFrames ??= new CdpFrames({
    log,
    connect: async () => {
      const viaPortFile = !!browserWsFromPortFile(cfg.cdpPortFile);
      log(viaPortFile ? 'cdp frames: connecting; click Allow in Aside when it asks' : `cdp frames: no DevToolsActivePort at ${cfg.cdpPortFile}; trying ${cfg.cdpUrl}`);
      try {
        return await CdpConnection.connect(cfg.cdpUrl, 2000, { portFile: cfg.cdpPortFile, openTimeoutMs: CDP_ALLOW_TIMEOUT_MS });
      } catch (e) {
        if (viaPortFile) throw e;
        throw new Error(`remote debugging looks off (${(e as Error).message}): turn on "Allow remote debugging for this browser instance" in aside://inspect/#remote-debugging`);
      }
    },
    waitNoticeMs: CDP_WAIT_NOTICE_MS,
  });
  void sharedFrames.warmUp();
  return sharedFrames;
}

/**
 * auto: prefer raw CDP (screencast push, real touch, ~25-30 fps) and fall back to the
 * `aside mcp` REPL (screenshot pull, ~12 fps), which works with a stock Aside install.
 */
export async function connectDriver(cfg: Config, log: (msg: string) => void, profile: string | null = cfg.asideProfile, account: string | null = null): Promise<BrowserDriver> {
  const errors: string[] = [];
  if (cfg.driver !== 'repl') {
    const cdp = new CdpDriver({ cdpUrl: cfg.cdpUrl, maxFps: cfg.maxFps });
    try {
      await cdp.connect();
      log(`driver: cdp @ ${cfg.cdpUrl}`);
      return cdp;
    } catch (e) {
      errors.push(`cdp: ${(e as Error).message}`);
      if (cfg.driver === 'cdp') throw new Error(errors.join('; '));
      log(`driver: CDP unavailable at ${cfg.cdpUrl} (${(e as Error).message}); falling back to aside mcp`);
    }
  }
  const frames = framesFor(cfg, log);
  const repl = new ReplDriver({ asideBin: cfg.asideBin, profile, account, maxFps: cfg.maxFps, frames, sitePatchesDir: cfg.sitePatchesDir, dom: cfg.dom, log });
  try {
    await repl.connect();
    log(`driver: repl via \`${cfg.asideBin} mcp\`${profile ? ` (profile ${profile}${account ? `, account ${account}` : ''})` : account ? ` (account ${account})` : ''}${frames ? ', frames from a CDP screencast' : ''}`);
    return repl;
  } catch (e) {
    errors.push(`repl: ${(e as Error).message}`);
    throw new Error(errors.join('; '));
  }
}
