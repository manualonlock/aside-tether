import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const bridgeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(bridgeRoot, '../..');
const distDir = join(bridgeRoot, 'dist');
const protocolEntry = join(repoRoot, 'packages', 'protocol', 'dist', 'index.js');

rmSync(distDir, { recursive: true, force: true });

const tsc = join(repoRoot, 'node_modules', '.bin', 'tsc');
execFileSync(tsc, ['-p', join(bridgeRoot, 'tsconfig.build.json')], { stdio: 'inherit' });

// Rewrite workspace imports (`@aside-tether/protocol`) to relative paths into packages/protocol/dist
// so the compiled bridge runs inside `npm i -g`, `npx`, and `~/.aside-tether/app` without workspace symlinks.
function rewriteDir(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      rewriteDir(full);
    } else if (name.endsWith('.js')) {
      const src = readFileSync(full, 'utf8');
      if (!src.includes('@aside-tether/protocol')) continue;
      let rel = relative(dirname(full), protocolEntry).replace(/\\/g, '/');
      if (!rel.startsWith('.')) rel = `./${rel}`;
      const next = src.replace(/(['"])@aside-tether\/protocol\1/g, `$1${rel}$1`);
      if (next !== src) writeFileSync(full, next, 'utf8');
    }
  }
}

rewriteDir(distDir);
