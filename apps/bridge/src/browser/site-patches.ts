import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Site patches: CSS and JS that make a desktop-only site usable on the phone. Files live in one
 * directory, named after the host they apply to: `teams.microsoft.com.css`, `intranet.example.com.js`.
 * A file for `example.com` also covers its subdomains; the longest (most specific) host wins.
 *
 * They are applied only while a phone views the tab and removed when it stops (view.stop, hand
 * back, another tab), so the laptop sees the site as it was.
 */
export type SitePatch = { css?: string; js?: string };
export type SitePatches = Record<string, SitePatch>;

const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

/** Reads the patch directory; a missing directory means no patches. Cheap enough to call per stream start. */
export function loadSitePatches(dir: string | null): SitePatches {
  if (!dir || !existsSync(dir)) return {};
  const out: SitePatches = {};
  for (const name of readdirSync(dir)) {
    const m = /^(.+)\.(css|js)$/i.exec(name);
    if (!m || !HOST.test(m[1]!)) continue;
    const host = m[1]!.toLowerCase();
    const kind = m[2]!.toLowerCase() as 'css' | 'js';
    (out[host] ??= {})[kind] = readFileSync(join(dir, name), 'utf8');
  }
  return out;
}

/**
 * The patch for a URL, or null. Runs in the REPL too (inlined into the bootstrap via toString()),
 * so it must stay self-contained plain JS once types are stripped.
 */
export function matchSitePatch(patches: SitePatches, url: string): SitePatch | null {
  let host: string;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return null; }
  let best: string | null = null;
  for (const key of Object.keys(patches)) {
    if ((host === key || host.endsWith('.' + key)) && (!best || key.length > best.length)) best = key;
  }
  return best ? patches[best]! : null;
}
