#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Before the bridge is imported: on an older Node that import dies with a raw stack (`node:sqlite`).
if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error(`aside-tether: requires Node.js >= 24 (you have ${process.versions.node})`);
  process.exit(1);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distBin = join(root, 'apps', 'bridge', 'dist', 'bin.js');
const srcBin = join(root, 'apps', 'bridge', 'src', 'bin.ts');

// Inside node_modules (global npm / npx), Node refuses to strip TypeScript types, so always use
// the compiled dist output. In-repo during dev, prefer live TypeScript sources unless TETHER_USE_DIST=1.
const inNodeModules = root.replace(/\\/g, '/').includes('/node_modules/');
const preferDist = inNodeModules || process.env.TETHER_USE_DIST === '1' || !existsSync(srcBin);
const entry = preferDist && existsSync(distBin) ? distBin : srcBin;

if (!existsSync(entry)) {
  console.error('aside-tether: bridge is not built yet. Run `npm run build` first.');
  process.exit(1);
}

const { runCli } = await import(pathToFileURL(entry).href);
try {
  const code = await runCli(process.argv.slice(2));
  if (typeof code === 'number' && code !== 0) process.exit(code);
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg === 'Setup cancelled.') {
    console.error(msg);
    process.exit(130);
  }
  console.error(`aside-tether: ${msg}`);
  process.exit(1);
}
