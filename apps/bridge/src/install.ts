import { execFile } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { ExecFn } from './pairing.ts';

const defaultExec: ExecFn = promisify(execFile);

export interface InstallResult {
  installDir: string;
  entryScript: string;
  symlinkPath: string | null;
  inPath: boolean;
  pathHint: string | null;
  method: 'global-npm' | 'local-app' | 'repo-link';
}

export interface InstallOptions {
  packageRoot: string;
  stateDir: string;
  homeDir?: string;
  localBinDir?: string;
  envPath?: string;
  tmpDir?: string;
  /** Force copying into <stateDir>/app even when not running from an ephemeral npx cache. */
  forceCopy?: boolean;
  exec?: ExecFn;
}

/** True when `p` looks like an ephemeral npx / temp cache that launchd must never point to. */
export function isEphemeralPath(p: string, tmp: string = tmpdir()): boolean {
  const norm = resolve(p).replace(/\\/g, '/');
  const normTmp = resolve(tmp).replace(/\\/g, '/').replace(/\/$/, '');
  if (norm.includes('/_npx/') || norm.includes('/.npm/_npx/')) return true;
  if (norm === normTmp || norm.startsWith(normTmp + '/')) return true;
  return false;
}

/** True when `p` looks like a stable global npm install (e.g. /opt/homebrew/lib/node_modules/aside-tether). */
export function isGlobalNpmPath(p: string, tmp: string = tmpdir()): boolean {
  if (isEphemeralPath(p, tmp)) return false;
  const norm = resolve(p).replace(/\\/g, '/');
  return /\/node_modules\/aside-tether\/?$/.test(norm);
}

/** True when `dir` is present on `$PATH`. */
export function isDirOnPath(dir: string, envPath: string = process.env.PATH ?? '', homeDir: string = homedir()): boolean {
  const target = resolve(dir);
  for (const raw of envPath.split(delimiter)) {
    if (!raw) continue;
    const expanded = raw.startsWith('~/') ? join(homeDir, raw.slice(2)) : raw === '~' ? homeDir : raw;
    if (resolve(expanded) === target) return true;
  }
  return false;
}

/** Walk upward from `fromDir` to locate the root `aside-tether` package directory. */
export function findPackageRoot(fromDir: string): string {
  let cur = resolve(fromDir);
  for (let i = 0; i < 8; i++) {
    const pkgFile = join(cur, 'package.json');
    if (existsSync(pkgFile)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) as { name?: string };
        if (pkg.name === 'aside-tether') return cur;
      } catch {
        // Keep walking.
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return resolve(fromDir, '../../..');
}

export function readPackageVersion(packageRoot: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as { version?: string };
    return pkg.version ?? '0.2.0';
  } catch {
    return '0.2.0';
  }
}

/**
 * Ensure `aside-tether` lives at a permanent path (never an ephemeral `npx` cache) and is linked
 * into `~/.local/bin/aside-tether` when not already installed globally on `$PATH`.
 */
export async function installStableApp(opts: InstallOptions): Promise<InstallResult> {
  const home = opts.homeDir ?? homedir();
  const localBin = opts.localBinDir ?? join(home, '.local', 'bin');
  const envPath = opts.envPath ?? process.env.PATH ?? '';
  const pkgRoot = resolve(opts.packageRoot);
  const tmp = opts.tmpDir ?? tmpdir();

  // Case 1: already installed stably via `npm i -g aside-tether`.
  if (!opts.forceCopy && isGlobalNpmPath(pkgRoot, tmp)) {
    const entryScript = join(pkgRoot, 'bin', 'aside-tether.mjs');
    ensureExecutable(entryScript);
    return {
      installDir: pkgRoot,
      entryScript,
      symlinkPath: null,
      inPath: true,
      pathHint: null,
      method: 'global-npm',
    };
  }

  // Case 2: ephemeral npx cache (or forced standalone copy) -> copy into <stateDir>/app.
  if (opts.forceCopy || isEphemeralPath(pkgRoot, tmp)) {
    const appDir = join(resolve(opts.stateDir), 'app');
    await copyRuntimePackage(pkgRoot, appDir, opts.exec ?? defaultExec);
    const entryScript = join(appDir, 'bin', 'aside-tether.mjs');
    ensureExecutable(entryScript);
    const symlinkPath = linkBinary(localBin, entryScript);
    const inPath = isDirOnPath(localBin, envPath, home);
    return {
      installDir: appDir,
      entryScript,
      symlinkPath,
      inPath,
      pathHint: inPath ? null : `Add ~/.local/bin to your PATH:\n  export PATH="$HOME/.local/bin:$PATH"`,
      method: 'local-app',
    };
  }

  // Case 3: permanent local checkout (in-repo) -> symlink into ~/.local/bin/aside-tether.
  const entryScript = join(pkgRoot, 'bin', 'aside-tether.mjs');
  ensureExecutable(entryScript);
  const symlinkPath = linkBinary(localBin, entryScript);
  const inPath = isDirOnPath(localBin, envPath, home);
  return {
    installDir: pkgRoot,
    entryScript,
    symlinkPath,
    inPath,
    pathHint: inPath ? null : `Add ~/.local/bin to your PATH:\n  export PATH="$HOME/.local/bin:$PATH"`,
    method: 'repo-link',
  };
}

async function copyRuntimePackage(srcRoot: string, destDir: string, exec: ExecFn): Promise<void> {
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true, mode: 0o755 });

  const copyItems = [
    'bin',
    'apps/bridge/dist',
    'apps/client/dist',
    'packages/protocol/dist',
    'patches',
  ];
  for (const rel of copyItems) {
    const from = join(srcRoot, rel);
    if (existsSync(from)) {
      const to = join(destDir, rel);
      mkdirSync(dirname(to), { recursive: true });
      cpSync(from, to, { recursive: true });
    }
  }

  // Write a lean runtime package.json (no workspaces/devDependencies).
  const srcPkgPath = join(srcRoot, 'package.json');
  if (existsSync(srcPkgPath)) {
    const raw = JSON.parse(readFileSync(srcPkgPath, 'utf8')) as Record<string, unknown>;
    const lean: Record<string, unknown> = {
      name: raw.name ?? 'aside-tether',
      version: raw.version ?? '0.2.0',
      type: 'module',
      bin: raw.bin ?? { 'aside-tether': './bin/aside-tether.mjs' },
      dependencies: raw.dependencies ?? {},
      optionalDependencies: raw.optionalDependencies ?? {},
    };
    writeFileSync(join(destDir, 'package.json'), JSON.stringify(lean, null, 2) + '\n', 'utf8');
  }

  // Reuse node_modules when running inside an npx cache (already prod-only), else install prod deps.
  const localNm = join(srcRoot, 'node_modules');
  const parentNm = dirname(srcRoot);
  if (existsSync(localNm)) {
    cpSync(localNm, join(destDir, 'node_modules'), { recursive: true, dereference: false });
  } else if (parentNm.endsWith('node_modules') && existsSync(parentNm)) {
    // Running inside <cache>/node_modules/aside-tether: copy sibling packages except aside-tether itself.
    const destNm = join(destDir, 'node_modules');
    mkdirSync(destNm, { recursive: true });
    cpSync(parentNm, destNm, {
      recursive: true,
      filter: (src) => resolve(src) !== resolve(srcRoot),
    });
  } else {
    await exec('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { timeout: 120_000 });
  }
}

export function linkBinary(localBinDir: string, targetScript: string): string {
  mkdirSync(localBinDir, { recursive: true });
  const linkPath = join(localBinDir, 'aside-tether');
  try {
    if (lstatSync(linkPath)) rmSync(linkPath, { force: true });
  } catch {
    // Does not exist.
  }
  symlinkSync(targetScript, linkPath);
  return linkPath;
}

/**
 * After `npm install --prefix <appDir> aside-tether@latest`, sync the newly installed package
 * files up into `<appDir>` so `<appDir>/bin/aside-tether.mjs` and static assets stay in place.
 */
export function syncUpdatedApp(appDir: string): boolean {
  const installedPkg = join(appDir, 'node_modules', 'aside-tether');
  if (!existsSync(join(installedPkg, 'bin'))) return false;
  for (const rel of ['bin', 'apps/bridge/dist', 'apps/client/dist', 'packages/protocol/dist', 'patches']) {
    const from = join(installedPkg, rel);
    const to = join(appDir, rel);
    if (!existsSync(from)) continue;
    rmSync(to, { recursive: true, force: true });
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to, { recursive: true });
  }
  syncRootPackageJson(appDir, installedPkg);
  ensureExecutable(join(appDir, 'bin', 'aside-tether.mjs'));
  return true;
}

/**
 * `--version` reads `<appDir>/package.json`, the lean file written once at install time. Move its
 * `version` (and `dependencies`, `optionalDependencies`: `update` installs against them) to the updated
 * package's; every other field stays as it is.
 */
function syncRootPackageJson(appDir: string, installedPkg: string): void {
  const rootPkgPath = join(appDir, 'package.json');
  try {
    const next = JSON.parse(readFileSync(join(installedPkg, 'package.json'), 'utf8')) as Record<string, unknown>;
    const root = JSON.parse(readFileSync(rootPkgPath, 'utf8')) as Record<string, unknown>;
    if (typeof next.version !== 'string') return;
    root.version = next.version;
    if ('dependencies' in root) {
      // npm saves the package itself into the root dependencies on update: keep that entry.
      const self = (root.dependencies as Record<string, unknown> | null)?.['aside-tether'];
      root.dependencies = { ...((next.dependencies as Record<string, unknown> | undefined) ?? {}), ...(self === undefined ? {} : { 'aside-tether': self }) };
    }
    if ('optionalDependencies' in root || next.optionalDependencies !== undefined) {
      root.optionalDependencies = (next.optionalDependencies as Record<string, unknown> | undefined) ?? {};
    }
    writeFileSync(rootPkgPath, JSON.stringify(root, null, 2) + '\n', 'utf8');
  } catch {
    // Missing or unreadable package.json: keep the root file as it is.
  }
}

export function unlinkBinaryIfOwned(localBinDir: string, ownedRoots: string[]): boolean {
  const linkPath = join(localBinDir, 'aside-tether');
  try {
    const st = lstatSync(linkPath);
    if (!st.isSymbolicLink()) return false;
    const target = resolve(localBinDir, readlinkSync(linkPath));
    const owned = ownedRoots.some((root) => {
      const r = resolve(root);
      return target === r || target.startsWith(r + '/');
    });
    if (!owned) return false;
    rmSync(linkPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

function ensureExecutable(file: string): void {
  if (existsSync(file)) {
    try {
      chmodSync(file, 0o755);
    } catch {
      // Read-only install location (e.g. global npm owned by another user).
    }
  }
}
