import type { Config } from '../config.ts';
import { CdpDriver } from './cdp-driver.ts';
import type { BrowserDriver } from './driver.ts';
import { ReplDriver } from './repl-driver.ts';

/**
 * auto: prefer raw CDP (screencast push, real touch, ~25-30 fps) and fall back to the
 * `aside mcp` REPL (screenshot pull, ~12 fps), which works with a stock Aside install.
 */
export async function connectDriver(cfg: Config, log: (msg: string) => void, profile: string | null = cfg.asideProfile): Promise<BrowserDriver> {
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
  const repl = new ReplDriver({ asideBin: cfg.asideBin, profile, maxFps: cfg.maxFps });
  try {
    await repl.connect();
    log(`driver: repl via \`${cfg.asideBin} mcp\`${profile ? ` (profile ${profile})` : ''}`);
    return repl;
  } catch (e) {
    errors.push(`repl: ${(e as Error).message}`);
    throw new Error(errors.join('; '));
  }
}
