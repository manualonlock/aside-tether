import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { parseCommand } from './cli.ts';
import { claimPidFile, pruneDeadPidFiles, runConfig, runSetup, runStop, runUninstall, runUpdate, type CommandDeps } from './commands.ts';
import { loadConfig, resolveClientDist } from './config.ts';
import {
  installStableApp,
  isDirOnPath,
  isEphemeralPath,
  isGlobalNpmPath,
  readPackageVersion,
  syncUpdatedApp,
} from './install.ts';
import {
  buildLaunchdPlist,
  installLaunchdAgent,
  isLaunchdInstalled,
  LAUNCHD_LABEL,
  launchdPlistPath,
  restartLaunchdAgent,
  uninstallLaunchdAgent,
} from './launchd.ts';
import type { ExecFn } from './pairing.ts';
import { checkAside, checkFfmpeg, checkNode, checkTailscale, runPreflight } from './preflight.ts';
import type { PromptIO } from './prompt-ui.ts';
import {
  configFilePath,
  listPidFiles,
  pidFilePath,
  readPidFile,
  readSavedConfig,
  removePidFile,
  resolveOrCreateToken,
  tokenFilePath,
  writePidFile,
  writeSavedConfig,
} from './saved-config.ts';

function makeTempEnv(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'tether-m8-test-'));
  const homeDir = join(root, 'home');
  const stateDir = join(homeDir, '.aside-tether');
  const localBinDir = join(homeDir, '.local', 'bin');
  const launchAgentsDir = join(homeDir, 'Library', 'LaunchAgents');
  mkdirSync(homeDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, homeDir, stateDir, localBinDir, launchAgentsDir };
}

function createFakePackage(dir: string) {
  mkdirSync(join(dir, 'bin'), { recursive: true });
  mkdirSync(join(dir, 'apps', 'bridge', 'dist'), { recursive: true });
  mkdirSync(join(dir, 'apps', 'client', 'dist'), { recursive: true });
  mkdirSync(join(dir, 'packages', 'protocol', 'dist'), { recursive: true });
  mkdirSync(join(dir, 'patches'), { recursive: true });
  mkdirSync(join(dir, 'node_modules', 'ws'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'aside-tether', version: '0.2.0', type: 'module', dependencies: { ws: '8.18.3' } }));
  writeFileSync(join(dir, 'bin', 'aside-tether.mjs'), '#!/usr/bin/env node\nconsole.log("ok");\n');
  writeFileSync(join(dir, 'apps', 'bridge', 'dist', 'bin.js'), 'export async function runCli() { return 0; }\n');
  writeFileSync(join(dir, 'apps', 'client', 'dist', 'index.html'), '<!doctype html><title>Aside Tether</title>\n');
  writeFileSync(join(dir, 'packages', 'protocol', 'dist', 'index.js'), 'export const PROTOCOL_VERSION = 1;\n');
  writeFileSync(join(dir, 'node_modules', 'ws', 'package.json'), '{"name":"ws"}');
}

// ---------------------------------------------------------------------------
// Pre-flight checks
// ---------------------------------------------------------------------------

test('preflight: Node >= 24 passes, older Node fails with fix command', () => {
  assert.equal(checkNode('24.10.1').ok, true);
  assert.equal(checkNode('v26.0.0').ok, true);
  const old = checkNode('22.14.0');
  assert.equal(old.ok, false);
  assert.equal(old.major, 22);
  assert.match(old.fix ?? '', /brew install node@24/);
});

test('preflight: Aside CLI checks missing binary, signed-out state, and profiles JSON', async () => {
  const missing = await checkAside('aside', async () => {
    const err = Object.assign(new Error('spawn aside ENOENT'), { code: 'ENOENT' });
    throw err;
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'missing');
  assert.match(missing.fix ?? '', /aside login/);

  const loggedOut = await checkAside('aside', async () => {
    const err = Object.assign(new Error('Command failed'), { stderr: 'Not logged in. Run aside login.' });
    throw err;
  });
  assert.equal(loggedOut.ok, false);
  assert.equal(loggedOut.reason, 'not_signed_in');
  assert.match(loggedOut.fix ?? '', /aside login/);

  const ok = await checkAside('aside', async () => ({
    stdout: JSON.stringify({
      profiles: [
        { profileId: 'p1', label: 'Home', connected: false },
        { profileId: 'p2', label: 'nShift', connected: true },
      ],
    }),
    stderr: '',
  }));
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.profiles, [
    { id: 'p1', label: 'Home', connected: false },
    { id: 'p2', label: 'nShift', connected: true },
  ]);
});

test('preflight: Tailscale auto-detects running state vs stopped/absent', async () => {
  const running = await checkTailscale(async () => ({
    stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'macbook.tail1234.ts.net.' } }),
    stderr: '',
  }));
  assert.deepEqual(running, { running: true, dnsName: 'macbook.tail1234.ts.net' });

  const stopped = await checkTailscale(async () => ({
    stdout: JSON.stringify({ BackendState: 'Stopped', Self: { DNSName: 'macbook.tail1234.ts.net.' } }),
    stderr: '',
  }));
  assert.deepEqual(stopped, { running: false, dnsName: null });

  const missing = await checkTailscale(async () => {
    throw new Error('ENOENT');
  });
  assert.deepEqual(missing, { running: false, dnsName: null });
});

test('preflight: ffmpeg checks libx264 and only probes brew when missing', async () => {
  let brewChecked = false;
  const present = await checkFfmpeg('ffmpeg', {
    ffmpegHasH264: () => true,
    hasBrew: async () => {
      brewChecked = true;
      return true;
    },
  });
  assert.deepEqual(present, { available: true, hasBrew: false });
  assert.equal(brewChecked, false);

  const missingWithBrew = await checkFfmpeg('ffmpeg', {
    ffmpegHasH264: () => false,
    hasBrew: async () => true,
  });
  assert.deepEqual(missingWithBrew, { available: false, hasBrew: true });

  const missingNoBrew = await checkFfmpeg('ffmpeg', {
    ffmpegHasH264: () => false,
    hasBrew: async () => false,
  });
  assert.deepEqual(missingNoBrew, { available: false, hasBrew: false });
});

test('preflight: runPreflight aggregates all checks', async () => {
  const exec: ExecFn = async (file) => {
    if (file === 'aside') return { stdout: JSON.stringify({ profiles: [{ profileId: 'p1', label: 'Main', connected: true }] }), stderr: '' };
    if (file === 'tailscale') return { stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'mac.ts.net.' } }), stderr: '' };
    throw new Error(`unexpected ${file}`);
  };
  const res = await runPreflight({ nodeVersion: '24.10.1', exec, ffmpegHasH264: () => true });
  assert.equal(res.node.ok, true);
  assert.equal(res.aside.ok, true);
  assert.equal(res.tailscale.running, true);
  assert.equal(res.ffmpeg.available, true);
});

// ---------------------------------------------------------------------------
// Saved config persistence & backwards compatibility
// ---------------------------------------------------------------------------

test('saved-config: writes config.json and token with 0600 permissions and merges precedence cleanly', (t) => {
  const { homeDir, stateDir } = makeTempEnv(t);

  const file = writeSavedConfig(
    { version: 1, asideProfile: 'prof-1', frames: 'cdp', tailscale: true, autostart: true, maxFps: 60, port: 8999 },
    { stateDir },
  );
  assert.equal(file, configFilePath({ stateDir }));
  assert.equal(statSync(file).mode & 0o777, 0o600);

  const loaded = readSavedConfig({ stateDir });
  assert.deepEqual(loaded, {
    version: 1,
    asideProfile: 'prof-1',
    frames: 'cdp',
    tailscale: true,
    autostart: true,
    maxFps: 60,
    port: 8999,
  });

  const tok = resolveOrCreateToken(undefined, { stateDir });
  assert.equal(tok.tokenSource, 'generated');
  assert.equal(statSync(tokenFilePath({ stateDir })).mode & 0o777, 0o600);
  const tok2 = resolveOrCreateToken(undefined, { stateDir });
  assert.equal(tok2.tokenSource, 'file');
  assert.equal(tok2.token, tok.token);

  // Precedence: env overrides saved config, empty env placeholder does not erase saved config.
  const cfgFromSaved = loadConfig({ TETHER_ASIDE_PROFILE: '' }, { readSaved: true, stateDir, homeDir });
  assert.equal(cfgFromSaved.asideProfile, 'prof-1');
  assert.equal(cfgFromSaved.frames, 'cdp');
  assert.equal(cfgFromSaved.maxFps, 60);
  assert.equal(cfgFromSaved.port, 8999);
  assert.equal(cfgFromSaved.token, tok.token);

  const cfgFromEnv = loadConfig({ TETHER_FRAMES: 'repl', TETHER_PORT: '8788' }, { readSaved: true, stateDir, homeDir });
  assert.equal(cfgFromEnv.frames, 'repl');
  assert.equal(cfgFromEnv.port, 8788);
  assert.equal(cfgFromEnv.asideProfile, 'prof-1');
});

test('saved-config: backwards-compatible read fallback from legacy ~/.aside-remote/', (t) => {
  const { homeDir } = makeTempEnv(t);
  const legacyDir = join(homeDir, '.aside-remote');
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(join(legacyDir, 'config.json'), JSON.stringify({ version: 1, frames: 'cdp', asideProfile: 'legacy-p' }));
  writeFileSync(join(legacyDir, 'token'), 'legacy-secret-token\n');

  const cfg = readSavedConfig({ homeDir });
  assert.equal(cfg?.frames, 'cdp');
  assert.equal(cfg?.asideProfile, 'legacy-p');

  const tok = resolveOrCreateToken(undefined, { homeDir });
  assert.equal(tok.token, 'legacy-secret-token');
  assert.equal(tok.tokenSource, 'file');

  // New writes go to canonical ~/.aside-tether/
  const written = writeSavedConfig({ version: 1, frames: 'repl' }, { homeDir });
  assert.equal(written, join(homeDir, '.aside-tether', 'config.json'));
  assert.equal(readSavedConfig({ homeDir })?.frames, 'repl');
});

test('resolveClientDist locates prebuilt PWA both in-repo and in packaged install', (t) => {
  const { root } = makeTempEnv(t);
  const pkg = join(root, 'pkg');
  createFakePackage(pkg);
  const fromDist = join(pkg, 'apps', 'bridge', 'dist');
  assert.equal(resolveClientDist(fromDist, {}), join(pkg, 'apps', 'client', 'dist'));

  const override = join(root, 'custom-dist');
  assert.equal(resolveClientDist(fromDist, { TETHER_CLIENT_DIST: override }), override);
});

// ---------------------------------------------------------------------------
// launchd plist generation & lifecycle
// ---------------------------------------------------------------------------

test('launchd: buildLaunchdPlist emits valid XML with permanent paths, env, and XML escaping', () => {
  const xml = buildLaunchdPlist({
    nodePath: '/opt/homebrew/bin/node',
    entryScript: '/Users/alice/.aside-tether/app/bin/aside-tether.mjs',
    workingDirectory: '/Users/alice/.aside-tether/app',
    stdoutPath: '/Users/alice/.aside-tether/logs/bridge.log',
    stderrPath: '/Users/alice/.aside-tether/logs/bridge.err.log',
    homeDir: '/Users/alice & co',
    stateDir: '/Users/alice & co/.aside-tether-custom',
  });
  assert.match(xml, /<key>Label<\/key>\s*<string>com\.aside-tether\.bridge<\/string>/);
  assert.match(xml, /<string>\/opt\/homebrew\/bin\/node<\/string>/);
  assert.match(xml, /<string>\/Users\/alice\/\.aside-tether\/app\/bin\/aside-tether\.mjs<\/string>/);
  assert.match(xml, /<string>start<\/string>/);
  assert.match(xml, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(
    xml,
    /<key>KeepAlive<\/key>\s*<dict>\s*<key>PathState<\/key>\s*<dict>\s*<key>\/Users\/alice\/\.aside-tether\/app\/bin\/aside-tether\.mjs<\/key>\s*<true\/>\s*<\/dict>\s*<\/dict>/,
  );
  assert.match(xml, /<key>HOME<\/key>\s*<string>\/Users\/alice &amp; co<\/string>/);
  assert.match(xml, /<key>TETHER_HOME<\/key>\s*<string>\/Users\/alice &amp; co\/\.aside-tether-custom<\/string>/);
  assert.match(xml, /\/opt\/homebrew\/bin/);
});

test('launchd: installLaunchdAgent and uninstallLaunchdAgent manage plist in temp dir via mocked launchctl', async (t) => {
  const { homeDir, stateDir, launchAgentsDir } = makeTempEnv(t);
  const calls: string[][] = [];
  const exec: ExecFn = async (file, args) => {
    assert.equal(file, 'launchctl');
    calls.push(args);
    return { stdout: '', stderr: '' };
  };

  const res = await installLaunchdAgent({
    nodePath: '/opt/homebrew/bin/node',
    entryScript: join(stateDir, 'app', 'bin', 'aside-tether.mjs'),
    workingDirectory: join(stateDir, 'app'),
    stdoutPath: join(stateDir, 'logs', 'bridge.log'),
    stderrPath: join(stateDir, 'logs', 'bridge.err.log'),
    homeDir,
    stateDir,
    launchAgentsDir,
    platform: 'darwin',
    uid: 501,
    exec,
  });
  assert.equal(res.loaded, true);
  assert.equal(res.plistPath, launchdPlistPath({ launchAgentsDir }));
  assert.equal(existsSync(res.plistPath), true);
  assert.equal(isLaunchdInstalled({ launchAgentsDir }), true);
  assert.deepEqual(calls, [
    ['bootout', `gui/501/${LAUNCHD_LABEL}`],
    ['bootstrap', 'gui/501', res.plistPath],
  ]);

  const un = await uninstallLaunchdAgent({ launchAgentsDir, platform: 'darwin', uid: 501, exec });
  assert.equal(un.removed, true);
  assert.equal(un.unloaded, true);
  assert.equal(existsSync(res.plistPath), false);

  const nonMac = await installLaunchdAgent({
    nodePath: '/usr/bin/node',
    entryScript: '/app/bin.mjs',
    workingDirectory: '/app',
    stdoutPath: join(stateDir, 'logs', 'bridge.log'),
    stderrPath: join(stateDir, 'logs', 'bridge.err.log'),
    launchAgentsDir,
    platform: 'linux',
    exec,
  });
  assert.equal(nonMac.loaded, false);
  assert.match(nonMac.warning ?? '', /macOS/);
});

// ---------------------------------------------------------------------------
// Stable install & PATH linking
// ---------------------------------------------------------------------------

test('install: detects ephemeral npx paths vs global npm installs and PATH membership', () => {
  assert.equal(isEphemeralPath('/Users/a/.npm/_npx/1234/node_modules/aside-tether'), true);
  assert.equal(isEphemeralPath('/opt/homebrew/lib/node_modules/aside-tether', '/var/tmp'), false);
  assert.equal(isGlobalNpmPath('/opt/homebrew/lib/node_modules/aside-tether', '/var/tmp'), true);
  assert.equal(isGlobalNpmPath('/Users/a/.npm/_npx/1234/node_modules/aside-tether'), false);
  assert.equal(isDirOnPath('/Users/a/.local/bin', '/usr/bin:~/.local/bin:/opt/homebrew/bin', '/Users/a'), true);
  assert.equal(isDirOnPath('/Users/a/.local/bin', '/usr/bin:/opt/homebrew/bin', '/Users/a'), false);
});

test('install: ephemeral npx package is copied to <stateDir>/app and symlinked into ~/.local/bin with conditional PATH hint', async (t) => {
  const { root, homeDir, stateDir, localBinDir } = makeTempEnv(t);
  const npxPkg = join(root, '.npm', '_npx', 'deadbeef', 'node_modules', 'aside-tether');
  createFakePackage(npxPkg);

  const offPath = await installStableApp({
    packageRoot: npxPkg,
    stateDir,
    homeDir,
    localBinDir,
    envPath: '/usr/bin:/bin',
  });
  assert.equal(offPath.method, 'local-app');
  assert.equal(offPath.installDir, join(stateDir, 'app'));
  assert.equal(offPath.entryScript, join(stateDir, 'app', 'bin', 'aside-tether.mjs'));
  assert.equal(existsSync(join(stateDir, 'app', 'apps', 'client', 'dist', 'index.html')), true);
  assert.equal(lstatSync(join(localBinDir, 'aside-tether')).isSymbolicLink(), true);
  assert.equal(readlinkSync(join(localBinDir, 'aside-tether')), offPath.entryScript);
  assert.equal(offPath.inPath, false);
  assert.match(offPath.pathHint ?? '', /export PATH="\$HOME\/\.local\/bin:\$PATH"/);

  const onPath = await installStableApp({
    packageRoot: npxPkg,
    stateDir,
    homeDir,
    localBinDir,
    envPath: `${localBinDir}:/usr/bin`,
  });
  assert.equal(onPath.inPath, true);
  assert.equal(onPath.pathHint, null);

  // Global npm install keeps its stable path without copying.
  const globalPkg = join(root, 'homebrew', 'lib', 'node_modules', 'aside-tether');
  createFakePackage(globalPkg);
  const globalRes = await installStableApp({
    packageRoot: globalPkg,
    stateDir,
    homeDir,
    localBinDir,
    tmpDir: '/nonexistent-tmp',
  });
  assert.equal(globalRes.method, 'global-npm');
  assert.equal(globalRes.installDir, globalPkg);
  assert.equal(globalRes.symlinkPath, null);
  assert.equal(globalRes.pathHint, null);
});

test('install: syncUpdatedApp moves the stable app root package.json to the updated version (B-012)', async (t) => {
  const { root, homeDir, stateDir, localBinDir } = makeTempEnv(t);
  const npxPkg = join(root, '.npm', '_npx', 'deadbeef', 'node_modules', 'aside-tether');
  createFakePackage(npxPkg);
  writeFileSync(
    join(npxPkg, 'package.json'),
    JSON.stringify({ name: 'aside-tether', version: '0.4.0', type: 'module', workspaces: ['apps/*'], dependencies: { ws: '8.18.3' }, devDependencies: { vite: '7.0.0' } }),
  );
  const res = await installStableApp({ packageRoot: npxPkg, stateDir, homeDir, localBinDir, envPath: '/usr/bin:/bin' });
  const appDir = res.installDir;
  const rootPkgFile = join(appDir, 'package.json');
  assert.equal(readPackageVersion(appDir), '0.4.0');

  // What `npm install --prefix <appDir> aside-tether@latest` leaves behind: the new package nested
  // under node_modules, and its own entry saved into the root dependencies.
  const before = JSON.parse(readFileSync(rootPkgFile, 'utf8')) as Record<string, unknown>;
  writeFileSync(
    rootPkgFile,
    JSON.stringify({ ...before, dependencies: { ...(before.dependencies as Record<string, string>), 'aside-tether': '^0.4.1' } }, null, 2) + '\n',
  );
  const updatedPkg = join(appDir, 'node_modules', 'aside-tether');
  createFakePackage(updatedPkg);
  writeFileSync(
    join(updatedPkg, 'package.json'),
    JSON.stringify({ name: 'aside-tether', version: '0.4.1', type: 'module', workspaces: ['apps/*'], dependencies: { ws: '8.19.0', qrcode: '1.5.4' }, devDependencies: { vite: '7.1.0' } }),
  );

  assert.equal(syncUpdatedApp(appDir), true);

  // `--version` reads this file (bin.ts: findPackageRoot + readPackageVersion).
  assert.equal(readPackageVersion(appDir), '0.4.1');
  const after = JSON.parse(readFileSync(rootPkgFile, 'utf8')) as Record<string, unknown>;
  assert.deepEqual(after.dependencies, { ws: '8.19.0', qrcode: '1.5.4', 'aside-tether': '^0.4.1' });
  // Lean shape kept: same keys, nothing but version + dependencies changed.
  assert.deepEqual(Object.keys(after), Object.keys(before));
  assert.deepEqual({ ...after, version: before.version, dependencies: before.dependencies }, before);
});

test('install: syncUpdatedApp leaves the root package.json alone when the updated one is unreadable', async (t) => {
  const { root, homeDir, stateDir, localBinDir } = makeTempEnv(t);
  const npxPkg = join(root, '.npm', '_npx', 'deadbeef', 'node_modules', 'aside-tether');
  createFakePackage(npxPkg);
  const res = await installStableApp({ packageRoot: npxPkg, stateDir, homeDir, localBinDir, envPath: '/usr/bin:/bin' });
  const appDir = res.installDir;
  const before = readFileSync(join(appDir, 'package.json'), 'utf8');
  const updatedPkg = join(appDir, 'node_modules', 'aside-tether');
  createFakePackage(updatedPkg);
  writeFileSync(join(updatedPkg, 'package.json'), '{ not json');

  assert.equal(syncUpdatedApp(appDir), true);
  assert.equal(readFileSync(join(appDir, 'package.json'), 'utf8'), before);
});

// ---------------------------------------------------------------------------
// Interactive & non-interactive CLI commands (setup, config, update, uninstall)
// ---------------------------------------------------------------------------

function mockIO(answers: { confirms?: boolean[]; selects?: unknown[] } = {}) {
  const output: string[] = [];
  const prompts: string[] = [];
  const confirms = [...(answers.confirms ?? [])];
  const selects = [...(answers.selects ?? [])];
  const io: PromptIO = {
    write: (s) => output.push(s),
    confirm: async (opts) => {
      prompts.push(`confirm:${opts.message}`);
      return confirms.length ? confirms.shift()! : opts.defaultValue;
    },
    select: async (opts) => {
      prompts.push(`select:${opts.message}`);
      return (selects.length ? selects.shift() : opts.options[opts.defaultIndex ?? 0]!.value) as never;
    },
  };
  return { io, text: () => output.join(''), prompts };
}

test('setup: exits 1 with fix instructions when Node < 24 or Aside CLI is not signed in', async (t) => {
  const env = makeTempEnv(t);
  const io1 = mockIO();
  const code1 = await runSetup(
    { command: 'setup', yes: true, help: false },
    {
      ...env,
      io: io1.io,
      preflight: {
        nodeVersion: '20.11.0',
        exec: async () => {
          throw new Error('unused');
        },
        ffmpegHasH264: () => true,
      },
    },
  );
  assert.equal(code1, 1);
  assert.match(io1.text(), /requires Node\.js >= 24/);
  assert.match(io1.text(), /brew install node@24/);

  const io2 = mockIO();
  const code2 = await runSetup(
    { command: 'setup', yes: true, help: false },
    {
      ...env,
      io: io2.io,
      preflight: {
        nodeVersion: '24.10.1',
        exec: async (file) => {
          if (file === 'aside') throw Object.assign(new Error('not logged in'), { stderr: 'Please login' });
          throw new Error('missing');
        },
        ffmpegHasH264: () => true,
      },
    },
  );
  assert.equal(code2, 1);
  assert.match(io2.text(), /Aside CLI not signed in/);
  assert.match(io2.text(), /aside login/);
});

test('setup: interactive flow matches M8 spec (ffmpeg+brew prompt, no codec prompt, multi-profile, launchd, QR)', async (t) => {
  const env = makeTempEnv(t);
  const pkg = join(env.root, 'repo');
  createFakePackage(pkg);
  const ui = mockIO({
    confirms: [false, true], // 1) install ffmpeg -> No; 2) autostart -> Yes
    selects: ['p-nshift', 'cdp'], // 1) profile -> nShift; 2) capture mode -> CDP
  });
  const launchctlCalls: string[][] = [];
  const exec: ExecFn = async (file, args) => {
    if (file === 'aside') {
      return {
        stdout: JSON.stringify({
          profiles: [
            { profileId: 'p-home', label: 'Home', connected: false },
            { profileId: 'p-nshift', label: 'nShift', connected: true },
          ],
        }),
        stderr: '',
      };
    }
    if (file === 'tailscale' && args[0] === 'status') {
      return { stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'macbook.tail1234.ts.net.' } }), stderr: '' };
    }
    if (file === 'tailscale' && args[0] === 'serve' && args[1] === 'status') {
      return {
        stdout: JSON.stringify({ Web: { 'macbook.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } } } } }),
        stderr: '',
      };
    }
    if (file === 'launchctl') {
      launchctlCalls.push(args);
      return { stdout: '', stderr: '' };
    }
    throw new Error(`unexpected exec: ${file} ${args.join(' ')}`);
  };

  const deps: CommandDeps = {
    ...env,
    packageRoot: pkg,
    env: { PATH: `${env.localBinDir}:/usr/bin` },
    nodePath: '/opt/homebrew/bin/node',
    platform: 'darwin',
    uid: 501,
    io: ui.io,
    exec,
    preflight: { nodeVersion: '24.10.1', exec, ffmpegHasH264: () => false, hasBrew: async () => true },
    waitForBridge: async () => true,
    renderQr: async () => '[QR-BLOCK]',
  };

  const code = await runSetup({ command: 'setup', yes: false, help: false }, deps);
  assert.equal(code, 0);

  const out = ui.text();
  assert.match(out, /ffmpeg not found — Slower JPEG streaming works without ffmpeg\.\n.*Faster H\.264 & WebRTC require it\./);
  assert.deepEqual(ui.prompts, [
    'confirm:Do you want to install ffmpeg? (runs `brew install ffmpeg`)',
    'select:Default Aside profile',
    'select:Frame capture mode',
    'confirm:Start automatically on macOS login?',
  ]);
  // Never asks a video codec question!
  assert.ok(!ui.prompts.some((p) => /codec|h\.264/i.test(p)));
  assert.match(out, /aside:\/\/inspect\/#remote-debugging/);
  assert.match(out, /Bridge is up on https:\/\/macbook\.tail1234\.ts\.net\//);
  assert.match(out, /\[QR-BLOCK\]/);
  assert.match(out, /URL: https:\/\/macbook\.tail1234\.ts\.net\/#token=••••••/);
  assert.match(out, /aside-tether pair/);
  assert.match(out, /aside-tether config/);
  assert.match(out, /aside-tether update/);
  assert.match(out, /aside-tether uninstall/);

  // Saved config & token + launchd plist in temp dir only.
  const saved = readSavedConfig({ stateDir: env.stateDir });
  assert.equal(saved?.asideProfile, 'p-nshift');
  assert.equal(saved?.frames, 'cdp');
  assert.equal(saved?.tailscale, true);
  assert.equal(saved?.autostart, true);
  assert.equal(saved?.maxFps, 60);
  assert.equal(existsSync(tokenFilePath({ stateDir: env.stateDir })), true);
  assert.equal(existsSync(launchdPlistPath({ launchAgentsDir: env.launchAgentsDir })), true);
  assert.equal(launchctlCalls.some((c) => c[0] === 'bootstrap'), true);
});

test('setup: skips profile prompt when 1 profile exists, and skips brew prompt when brew is absent', async (t) => {
  const env = makeTempEnv(t);
  const pkg = join(env.root, 'repo');
  createFakePackage(pkg);
  const ui = mockIO({ confirms: [false], selects: ['repl'] });
  const exec: ExecFn = async (file) => {
    if (file === 'aside') {
      return { stdout: JSON.stringify({ profiles: [{ profileId: 'only-one', label: 'Solo', connected: true }] }), stderr: '' };
    }
    throw new Error('not available');
  };

  const code = await runSetup(
    { command: 'setup', yes: false, help: false },
    {
      ...env,
      packageRoot: pkg,
      env: { PATH: '/usr/bin' },
      nodePath: '/opt/homebrew/bin/node',
      platform: 'darwin',
      uid: 501,
      io: ui.io,
      exec,
      preflight: { nodeVersion: '24.10.1', exec, ffmpegHasH264: () => false, hasBrew: async () => false },
      waitForBridge: async () => false,
      renderQr: async () => '[QR]',
    },
  );
  assert.equal(code, 0);
  assert.deepEqual(ui.prompts, [
    'select:Frame capture mode',
    'confirm:Start automatically on macOS login?',
  ]);
  assert.match(ui.text(), /ffmpeg not found — Slower JPEG streaming works without ffmpeg/);
  const saved = readSavedConfig({ stateDir: env.stateDir });
  assert.equal(saved?.asideProfile, 'only-one');
  assert.equal(saved?.tailscale, false);
  assert.equal(saved?.autostart, false);
});

test('setup never replaces a foreign `tailscale serve` :443 entry (B-071)', async (t) => {
  const entry = (target: number) => ({ Handlers: { '/': { Proxy: `http://127.0.0.1:${target}` } } });
  const run = async (serveStatus: (served: boolean) => string) => {
    const env = makeTempEnv(t);
    const pkg = join(env.root, 'repo');
    createFakePackage(pkg);
    const ui = mockIO();
    const serveCalls: string[][] = [];
    let served = false;
    const exec: ExecFn = async (file, args) => {
      if (file === 'aside') return { stdout: JSON.stringify({ profiles: [{ profileId: 'p1', label: 'A', connected: true }] }), stderr: '' };
      if (file === 'tailscale' && args[0] === 'status') {
        return { stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'macbook.tail1234.ts.net.' } }), stderr: '' };
      }
      if (file === 'tailscale' && args[0] === 'serve' && args[1] === 'status') return { stdout: serveStatus(served), stderr: '' };
      if (file === 'tailscale' && args[0] === 'serve') {
        serveCalls.push(args);
        served = true;
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(' ')}`);
    };
    const code = await runSetup(
      { command: 'setup', yes: true, autostart: false, help: false },
      {
        ...env,
        packageRoot: pkg,
        env: { PATH: `${env.localBinDir}:/usr/bin` },
        nodePath: '/opt/homebrew/bin/node',
        platform: 'darwin',
        uid: 501,
        io: ui.io,
        exec,
        preflight: { nodeVersion: '24.10.1', exec, ffmpegHasH264: () => false, hasBrew: async () => true },
        waitForBridge: async () => false,
        renderQr: async () => '[QR]',
      },
    );
    assert.equal(code, 0);
    assert.equal(readSavedConfig({ stateDir: env.stateDir })?.tailscale, true);
    return { out: ui.text(), serveCalls };
  };

  // :443 serves another app (port 3000): the bridge gets HTTPS port 8787, and the link names it.
  const taken = await run((served) => JSON.stringify({
    TCP: { '443': { HTTPS: true } },
    Web: {
      'macbook.tail1234.ts.net:443': entry(3000),
      ...(served ? { 'macbook.tail1234.ts.net:8787': entry(8787) } : {}),
    },
  }));
  assert.deepEqual(taken.serveCalls, [['serve', '--bg', '--https=8787', 'http://127.0.0.1:8787']]);
  assert.match(taken.out, /URL: https:\/\/macbook\.tail1234\.ts\.net:8787\/#token=••••••/);
  assert.doesNotMatch(taken.out, /tailscale serve could not start/);

  // :443 free: the bare command and the bare name, as before.
  const free = await run((served) => JSON.stringify(served ? { Web: { 'macbook.tail1234.ts.net:443': entry(8787) } } : {}));
  assert.deepEqual(free.serveCalls, [['serve', '--bg', '8787']]);
  assert.match(free.out, /URL: https:\/\/macbook\.tail1234\.ts\.net\/#token=••••••/);

  // The serve status cannot be read: nothing is changed, setup says why and prints the local link.
  const unreadable = await run(() => { throw Object.assign(new Error('Command failed'), { stderr: 'failed to connect to local tailscaled' }); });
  assert.deepEqual(unreadable.serveCalls, []);
  assert.match(unreadable.out, /tailscale serve could not start: could not read `tailscale serve status` \(failed to connect to local tailscaled\)/);
  assert.match(unreadable.out, /URL: http:\/\/127\.0\.0\.1:8787\/#token=••••••/);
  assert.doesNotMatch(unreadable.out, /https:\/\/macbook\.tail1234\.ts\.net\/#token=/);
});

test('setup --yes runs non-interactively with zero prompts', async (t) => {
  const env = makeTempEnv(t);
  const pkg = join(env.root, 'repo');
  createFakePackage(pkg);
  const ui = mockIO();
  const exec: ExecFn = async (file) => {
    if (file === 'aside') {
      return {
        stdout: JSON.stringify({
          profiles: [
            { profileId: 'p1', label: 'A', connected: false },
            { profileId: 'p2', label: 'B', connected: true },
          ],
        }),
        stderr: '',
      };
    }
    if (file === 'launchctl') return { stdout: '', stderr: '' };
    throw new Error('not available');
  };

  const code = await runSetup(
    { command: 'setup', yes: true, help: false },
    {
      ...env,
      packageRoot: pkg,
      env: { PATH: `${env.localBinDir}:/usr/bin` },
      nodePath: '/opt/homebrew/bin/node',
      platform: 'darwin',
      uid: 501,
      io: ui.io,
      exec,
      preflight: { nodeVersion: '24.10.1', exec, ffmpegHasH264: () => false, hasBrew: async () => true },
      waitForBridge: async () => true,
      renderQr: async () => '[QR]',
    },
  );
  assert.equal(code, 0);
  assert.deepEqual(ui.prompts, []);
  const saved = readSavedConfig({ stateDir: env.stateDir });
  assert.equal(saved?.asideProfile, 'p2', 'connected profile chosen by default');
  assert.equal(saved?.frames, 'repl');
  assert.equal(saved?.autostart, true);
});

/** `setup --yes` on a fake package with a bridge that answers /healthz; `probeToken` decides what the bridge says about the token. */
async function runSetupWithProbe(t: TestContext, probe: 'accepted' | 'rejected' | 'unknown', extra: Partial<CommandDeps> = {}) {
  const env = makeTempEnv(t);
  const pkg = join(env.root, 'repo');
  createFakePackage(pkg);
  const ui = mockIO();
  const exec: ExecFn = async (file) => {
    if (file === 'aside') return { stdout: JSON.stringify({ profiles: [{ profileId: 'p1', label: 'A', connected: true }] }), stderr: '' };
    if (file === 'launchctl') return { stdout: '', stderr: '' };
    throw new Error('not available');
  };
  const probes: Array<[string, string]> = [];
  const code = await runSetup(
    // Manual start: the bridge the user starts from this shell takes the exported TETHER_TOKEN.
    { command: 'setup', yes: true, autostart: false, help: false },
    {
      ...env,
      packageRoot: pkg,
      env: { PATH: `${env.localBinDir}:/usr/bin`, TETHER_TOKEN: 'setup-token' },
      nodePath: '/opt/homebrew/bin/node',
      platform: 'darwin',
      uid: 501,
      io: ui.io,
      exec,
      preflight: { nodeVersion: '24.10.1', exec, ffmpegHasH264: () => true, hasBrew: async () => false },
      waitForBridge: async () => true,
      probeToken: async (origin, token) => {
        probes.push([origin, token]);
        return probe;
      },
      renderQr: async () => '[QR]',
      ...extra,
    },
  );
  return { code, out: ui.text(), probes };
}

test('setup warns when the running bridge rejects the token of the QR it prints', async (t) => {
  const { code, out, probes } = await runSetupWithProbe(t, 'rejected');

  assert.equal(code, 0);
  assert.deepEqual(probes, [['http://127.0.0.1:8787', 'setup-token']]);
  assert.match(out, /the bridge on 127\.0\.0\.1:8787 rejects this token \(from TETHER_TOKEN in this command's environment\)/);
  assert.match(out, /started with a different token/);
  assert.match(out, /\[QR\]/);
});

test('setup with a saved IPv6 host waits for the bridge on a bracketed URL (B-074)', async (t) => {
  const env = makeTempEnv(t);
  const pkg = join(env.root, 'repo');
  createFakePackage(pkg);
  mkdirSync(env.stateDir, { recursive: true });
  writeFileSync(join(env.stateDir, 'config.json'), JSON.stringify({ version: 1, host: '::1', port: 47132 }));
  const ui = mockIO();
  const exec: ExecFn = async (file) => {
    if (file === 'aside') return { stdout: JSON.stringify({ profiles: [{ profileId: 'p1', label: 'A', connected: true }] }), stderr: '' };
    if (file === 'launchctl') return { stdout: '', stderr: '' };
    throw new Error('not available');
  };
  const waits: string[] = [];
  const probes: Array<[string, string]> = [];
  const code = await runSetup(
    { command: 'setup', yes: true, autostart: false, help: false },
    {
      ...env,
      packageRoot: pkg,
      env: { PATH: `${env.localBinDir}:/usr/bin`, TETHER_TOKEN: 'setup-token' },
      nodePath: '/opt/homebrew/bin/node',
      platform: 'darwin',
      uid: 501,
      io: ui.io,
      exec,
      preflight: { nodeVersion: '24.10.1', exec, ffmpegHasH264: () => true, hasBrew: async () => false },
      waitForBridge: async (url) => {
        waits.push(url);
        // As fetch does: a URL that cannot be parsed never reaches a bridge.
        return URL.canParse(url);
      },
      probeToken: async (origin, token) => {
        probes.push([origin, token]);
        return 'accepted';
      },
      renderQr: async () => '[QR]',
    },
  );

  assert.equal(code, 0);
  assert.deepEqual(waits, ['http://[::1]:47132/healthz']);
  assert.deepEqual(probes, [['http://[::1]:47132', 'setup-token']]);
  assert.match(ui.text(), /Bridge is up on http:\/\/\[::1\]:47132\//);
});

test('setup prints no token warning when the bridge accepts the token, cannot tell, or is not up', async (t) => {
  for (const probe of ['accepted', 'unknown'] as const) {
    const { code, out, probes } = await runSetupWithProbe(t, probe);
    assert.equal(code, 0);
    assert.equal(probes.length, 1);
    assert.doesNotMatch(out, /rejects this token/, probe);
  }

  const down = await runSetupWithProbe(t, 'rejected', { waitForBridge: async () => false });
  assert.equal(down.code, 0);
  assert.deepEqual(down.probes, []);
  assert.doesNotMatch(down.out, /rejects this token/);
});

test('setup with autostart pairs with the token the background service uses, not an exported TETHER_TOKEN (B-051)', async (t) => {
  const env = makeTempEnv(t);
  const pkg = join(env.root, 'repo');
  createFakePackage(pkg);
  const ui = mockIO();
  const exec: ExecFn = async (file) => {
    if (file === 'aside') return { stdout: JSON.stringify({ profiles: [{ profileId: 'p1', label: 'A', connected: true }] }), stderr: '' };
    if (file === 'launchctl') return { stdout: '', stderr: '' };
    throw new Error('not available');
  };
  // The launchd service gets no TETHER_TOKEN (the plist carries none): it serves the state-dir token.
  const tokenFile = tokenFilePath({ stateDir: env.stateDir });
  const serviceToken = () => (existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : '<no token file>');
  const probes: string[] = [];
  const qrUrls: string[] = [];
  const code = await runSetup(
    { command: 'setup', yes: true, autostart: true, help: false },
    {
      ...env,
      packageRoot: pkg,
      env: { PATH: `${env.localBinDir}:/usr/bin`, TETHER_TOKEN: 'exported-token' },
      nodePath: '/opt/homebrew/bin/node',
      platform: 'darwin',
      uid: 501,
      io: ui.io,
      exec,
      preflight: { nodeVersion: '24.10.1', exec, ffmpegHasH264: () => true, hasBrew: async () => false },
      waitForBridge: async () => true,
      probeToken: async (_origin, token) => {
        probes.push(token);
        return token === serviceToken() ? 'accepted' : 'rejected';
      },
      renderQr: async (url) => {
        qrUrls.push(url);
        return '[QR]';
      },
    },
  );
  const out = ui.text();

  assert.equal(code, 0);
  assert.doesNotMatch(readFileSync(launchdPlistPath({ launchAgentsDir: env.launchAgentsDir }), 'utf8'), /TETHER_TOKEN/);
  assert.deepEqual(qrUrls, [`http://127.0.0.1:8787/#token=${serviceToken()}`]);
  assert.deepEqual(probes, [serviceToken()]);
  assert.notEqual(serviceToken(), 'exported-token');
  assert.doesNotMatch(out, /rejects this token/);
  assert.match(out, /Ready! Scan this QR code/);
  assert.match(out, /TETHER_TOKEN in this command's environment is not used: the background service pairs with the token in ~\/\.aside-tether\/token/);
});

test('config, update, and uninstall lifecycle preserves config on update and cleans everything on uninstall', async (t) => {
  const env = makeTempEnv(t);
  const appDir = join(env.stateDir, 'app');
  createFakePackage(appDir);
  writeSavedConfig({ version: 1, asideProfile: 'p1', frames: 'repl', tailscale: false, autostart: true, port: 8787 }, { stateDir: env.stateDir });
  const { token } = resolveOrCreateToken(undefined, { stateDir: env.stateDir });

  // Install plist & symlink in temp dir.
  const launchctlCalls: string[][] = [];
  const exec: ExecFn = async (file, args) => {
    if (file === 'launchctl') {
      launchctlCalls.push(args);
      return { stdout: '', stderr: '' };
    }
    throw new Error(`unexpected ${file}`);
  };
  await installLaunchdAgent({
    nodePath: '/opt/homebrew/bin/node',
    entryScript: join(appDir, 'bin', 'aside-tether.mjs'),
    workingDirectory: appDir,
    stdoutPath: join(env.stateDir, 'logs', 'bridge.log'),
    stderrPath: join(env.stateDir, 'logs', 'bridge.err.log'),
    homeDir: env.homeDir,
    stateDir: env.stateDir,
    launchAgentsDir: env.launchAgentsDir,
    platform: 'darwin',
    uid: 501,
    exec,
  });

  // 1) config --show
  const showUi = mockIO();
  assert.equal(await runConfig({ command: 'config', show: true, yes: false, help: false }, { ...env, io: showUi.io }), 0);
  assert.match(showUi.text(), /Profile:\s+p1/);
  assert.match(showUi.text(), /Frames:\s+repl/);

  // 2) config update via flags
  const cfgUi = mockIO();
  assert.equal(
    await runConfig(
      { command: 'config', show: false, yes: true, frames: 'cdp', autostart: true, help: false },
      { ...env, packageRoot: appDir, platform: 'darwin', uid: 501, io: cfgUi.io, exec },
    ),
    0,
  );
  assert.equal(readSavedConfig({ stateDir: env.stateDir })?.frames, 'cdp');

  // 3) update preserves config.json and token, syncs updated files, and restarts launchd
  const updateUi = mockIO();
  const updateCmds: string[][] = [];
  assert.equal(
    await runUpdate(
      { yes: true, help: false },
      {
        ...env,
        packageRoot: appDir,
        platform: 'darwin',
        uid: 501,
        io: updateUi.io,
        exec,
        runUpdateCmd: async (cmd, args) => {
          updateCmds.push([cmd, ...args]);
          const updatedPkg = join(appDir, 'node_modules', 'aside-tether');
          createFakePackage(updatedPkg);
          writeFileSync(join(updatedPkg, 'apps', 'client', 'dist', 'index.html'), '<!doctype html><title>Updated</title>');
        },
      },
    ),
    0,
  );
  assert.deepEqual(updateCmds.map((c) => c.includes('aside-tether@latest')), [true, false]);
  assert.match(readFileSync(join(appDir, 'apps', 'client', 'dist', 'index.html'), 'utf8'), /Updated/);
  assert.equal(readSavedConfig({ stateDir: env.stateDir })?.frames, 'cdp');
  assert.equal(resolveOrCreateToken(undefined, { stateDir: env.stateDir }).token, token);
  assert.ok(launchctlCalls.some((c) => c[0] === 'kickstart'));

  // syncUpdatedApp returns false when no nested package exists
  assert.equal(syncUpdatedApp(join(env.root, 'empty')), false);

  // 4) uninstall --yes unloads launchd, removes plist, removes stateDir
  const unUi = mockIO();
  assert.equal(
    await runUninstall(
      { yes: true, help: false },
      { ...env, packageRoot: appDir, platform: 'darwin', uid: 501, io: unUi.io, exec },
    ),
    0,
  );
  assert.equal(existsSync(launchdPlistPath({ launchAgentsDir: env.launchAgentsDir })), false);
  assert.equal(existsSync(env.stateDir), false);
});

test('update installs the new release\'s dependencies into the stable app, not just its files (B-049)', async (t) => {
  const { root, homeDir, stateDir, localBinDir, launchAgentsDir } = makeTempEnv(t);
  const npxPkg = join(root, '.npm', '_npx', 'deadbeef', 'node_modules', 'aside-tether');
  createFakePackage(npxPkg);
  writeFileSync(
    join(npxPkg, 'package.json'),
    JSON.stringify({ name: 'aside-tether', version: '0.4.0', type: 'module', dependencies: { qrcode: '1.5.4', ws: '8.18.3' }, optionalDependencies: { werift: '0.27.0' } }),
  );
  const { installDir: appDir } = await installStableApp({ packageRoot: npxPkg, stateDir, homeDir, localBinDir, envPath: '/usr/bin:/bin' });
  const manifest = () => JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(manifest().optionalDependencies, { werift: '0.27.0' });

  // npm double. `install <spec>` does what npm does: the new package nested under node_modules, its own
  // entry saved into the root dependencies, the root's other dependencies left at the old versions.
  // A plain `install` installs what the root manifest names at that moment: record it.
  const npmCalls: string[][] = [];
  const installedAgainst: Array<Record<string, unknown>> = [];
  const runUpdateCmd = async (cmd: string, args: string[]) => {
    npmCalls.push([cmd, ...args]);
    if (args.includes('aside-tether@latest')) {
      const updatedPkg = join(appDir, 'node_modules', 'aside-tether');
      createFakePackage(updatedPkg);
      writeFileSync(
        join(updatedPkg, 'package.json'),
        JSON.stringify({ name: 'aside-tether', version: '0.4.1', type: 'module', dependencies: { qrcode: '1.5.4', ws: '8.21.0' }, optionalDependencies: { 'node-datachannel': '0.30.0' } }),
      );
      const rootPkg = manifest();
      writeFileSync(
        join(appDir, 'package.json'),
        JSON.stringify({ ...rootPkg, dependencies: { ...(rootPkg.dependencies as Record<string, string>), 'aside-tether': '^0.4.1' } }, null, 2) + '\n',
      );
    } else {
      const { dependencies, optionalDependencies } = manifest();
      installedAgainst.push({ dependencies, optionalDependencies });
    }
  };
  const ui = mockIO();
  const exec: ExecFn = async (file) => { throw new Error(`unexpected ${file}`); };

  const code = await runUpdate(
    { yes: true, help: false },
    { homeDir, stateDir, localBinDir, launchAgentsDir, packageRoot: appDir, platform: 'darwin', uid: 501, io: ui.io, exec, runUpdateCmd },
  );

  assert.equal(code, 0, ui.text());
  assert.deepEqual(npmCalls, [
    ['npm', 'install', '--prefix', appDir, 'aside-tether@latest', '--no-audit', '--no-fund'],
    ['npm', 'install', '--prefix', appDir, '--no-audit', '--no-fund'],
  ]);
  // The second install ran on the manifest of the new release: new versions, and its optional
  // dependencies in place of the old ones.
  assert.deepEqual(installedAgainst, [{
    dependencies: { qrcode: '1.5.4', ws: '8.21.0', 'aside-tether': '^0.4.1' },
    optionalDependencies: { 'node-datachannel': '0.30.0' },
  }]);
  assert.equal(readPackageVersion(appDir), '0.4.1');
  assert.match(ui.text(), /Updated package \(config & token preserved\)/);

  // A failure of that second install is an update failure, not a silent half-update.
  const failUi = mockIO();
  const failCode = await runUpdate(
    { yes: true, help: false },
    {
      homeDir, stateDir, localBinDir, launchAgentsDir, packageRoot: appDir, platform: 'darwin', uid: 501, io: failUi.io, exec,
      runUpdateCmd: async (cmd, args) => {
        if (!args.includes('aside-tether@latest')) throw new Error('npm ERR! network offline');
        await runUpdateCmd(cmd, args);
      },
    },
  );
  assert.equal(failCode, 1);
  assert.match(failUi.text(), /Update failed: npm ERR! network offline/);
});

test('stop command parses flags and stops launchd service + PID file without deleting plist', async (t) => {
  assert.deepEqual(parseCommand(['stop']), { command: 'stop', help: false });
  assert.deepEqual(parseCommand(['stop', '--help']), { command: 'stop', help: true });

  const env = makeTempEnv(t);
  const appDir = join(env.stateDir, 'app');
  createFakePackage(appDir);

  const launchctlCalls: string[][] = [];
  let launchdRunning = true;
  const exec: ExecFn = async (file, args) => {
    if (file === 'launchctl') {
      launchctlCalls.push(args);
      if (args[0] === 'bootout') {
        if (!launchdRunning) throw new Error('not loaded');
        launchdRunning = false;
      }
      return { stdout: '', stderr: '' };
    }
    if (file === 'ps') return { stdout: args.includes('command=') ? `/opt/homebrew/bin/node ${join(appDir, 'bin', 'aside-tether.mjs')}\n` : '   00:10\n', stderr: '' };
    throw new Error(`unexpected ${file}`);
  };

  await installLaunchdAgent({
    nodePath: '/opt/homebrew/bin/node',
    entryScript: join(appDir, 'bin', 'aside-tether.mjs'),
    workingDirectory: appDir,
    stdoutPath: join(env.stateDir, 'logs', 'bridge.log'),
    stderrPath: join(env.stateDir, 'logs', 'bridge.err.log'),
    homeDir: env.homeDir,
    stateDir: env.stateDir,
    launchAgentsDir: env.launchAgentsDir,
    platform: 'darwin',
    uid: 501,
    exec,
  });
  launchdRunning = true;
  writePidFile(424242, { stateDir: env.stateDir });

  let pidAlive = true;
  const signals: Array<[number, NodeJS.Signals | 0 | undefined]> = [];
  const killPid = (pid: number, sig?: NodeJS.Signals | 0) => {
    signals.push([pid, sig]);
    if (sig === 0) {
      if (!pidAlive) {
        const err = new Error('ESRCH') as NodeJS.ErrnoException;
        err.code = 'ESRCH';
        throw err;
      }
      return;
    }
    if (sig === 'SIGTERM') pidAlive = false;
  };

  const ui1 = mockIO();
  const code1 = await runStop(
    { help: false },
    { ...env, platform: 'darwin', uid: 501, io: ui1.io, exec, killPid },
  );
  assert.equal(code1, 0);
  assert.ok(launchctlCalls.some((c) => c[0] === 'bootout' && c[1] === `gui/501/${LAUNCHD_LABEL}`));
  assert.equal(existsSync(launchdPlistPath({ launchAgentsDir: env.launchAgentsDir })), true);
  assert.equal(existsSync(pidFilePath({ stateDir: env.stateDir })), false);
  assert.ok(signals.some(([p, s]) => p === 424242 && s === 'SIGTERM'));
  assert.match(ui1.text(), /Stopped background service/);
  assert.match(ui1.text(), /Stopped bridge process \(PID 424242\)/);

  // Calling stop again when nothing is running prints a friendly status and exits 0.
  const ui2 = mockIO();
  const code2 = await runStop(
    { help: false },
    { ...env, platform: 'darwin', uid: 501, io: ui2.io, exec, killPid },
  );
  assert.equal(code2, 0);
  assert.match(ui2.text(), /Aside Tether is not running/);
});

// ---------------------------------------------------------------------------
// stop: PID ownership check (B-009) and launchd ownership guard (B-008)
// ---------------------------------------------------------------------------

function errnoError(code: string): NodeJS.ErrnoException {
  const err = new Error(code) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

/** A command line `ps` shows for a bridge started by the launchd service. */
const BRIDGE_COMMAND = '/opt/homebrew/bin/node /Users/alice/.aside-tether/app/bin/aside-tether.mjs\n';

/**
 * exec double: records launchctl + ps calls; `bootout` succeeds only while `loaded` is true.
 * `ps` answers `ps -o etime=`, `command` answers `ps -o command=` (a bridge unless told otherwise);
 * both get the PID that was asked about.
 */
function makeLifecycleExec(
  ps: (pid: number) => string = () => { throw new Error('ps not expected'); },
  command: (pid: number) => string = () => BRIDGE_COMMAND,
) {
  const launchctlCalls: string[][] = [];
  const psCalls: string[][] = [];
  const state = { loaded: false };
  const exec: ExecFn = async (file, args) => {
    if (file === 'launchctl') {
      launchctlCalls.push(args);
      if (args[0] === 'bootout') {
        if (!state.loaded) throw new Error('not loaded');
        state.loaded = false;
      }
      return { stdout: '', stderr: '' };
    }
    if (file === 'ps') {
      psCalls.push(args);
      const pid = Number(args.at(-1));
      return { stdout: args.includes('command=') ? command(pid) : ps(pid), stderr: '' };
    }
    throw new Error(`unexpected ${file}`);
  };
  return { exec, launchctlCalls, psCalls, state };
}

/** killPid double: records every call, never signals anything; `probe` decides what `kill(pid, 0)` does. */
function makeKillPid(probe: () => NodeJS.ErrnoException | null = () => null) {
  const signals: Array<[number, NodeJS.Signals | 0 | undefined]> = [];
  const killPid = (pid: number, sig?: NodeJS.Signals | 0) => {
    signals.push([pid, sig]);
    if (sig === 0) {
      const err = probe();
      if (err) throw err;
    }
  };
  const terms = () => signals.filter(([, s]) => s === 'SIGTERM');
  return { killPid, signals, terms };
}

/**
 * killPid double for several bridges: the PIDs in `alive` answer the probe, any other PID is ESRCH.
 * SIGTERM ends a PID, unless it is in `immortal`. `onTerm` runs when a PID gets SIGTERM.
 */
function makeBridgesKill(alive: number[], immortal: number[] = [], onTerm: (pid: number) => void = () => {}) {
  const live = new Set(alive);
  const signals: Array<[number, NodeJS.Signals | 0 | undefined]> = [];
  const killPid = (pid: number, sig?: NodeJS.Signals | 0) => {
    signals.push([pid, sig]);
    if (!live.has(pid)) throw errnoError('ESRCH');
    if (sig === 'SIGTERM') {
      if (!immortal.includes(pid)) live.delete(pid);
      onTerm(pid);
    }
  };
  const terms = () => signals.filter(([, s]) => s === 'SIGTERM').map(([pid]) => pid);
  return { killPid, signals, terms, live };
}

async function installPlistFor(env: ReturnType<typeof makeTempEnv>, stateDir: string, exec: ExecFn): Promise<string> {
  const res = await installLaunchdAgent({
    nodePath: '/opt/homebrew/bin/node',
    entryScript: join(stateDir, 'app', 'bin', 'aside-tether.mjs'),
    workingDirectory: join(stateDir, 'app'),
    stdoutPath: join(stateDir, 'logs', 'bridge.log'),
    stderrPath: join(stateDir, 'logs', 'bridge.err.log'),
    homeDir: env.homeDir,
    stateDir,
    launchAgentsDir: env.launchAgentsDir,
    platform: 'darwin',
    uid: 501,
    exec,
  });
  return res.plistPath;
}

test('stop does not signal a PID that started after the PID file was written (stale file)', async (t) => {
  const env = makeTempEnv(t);
  const file = writePidFile(424242, { stateDir: env.stateDir });
  const past = new Date(Date.now() - 600_000);
  utimesSync(file, past, past);
  const { exec, psCalls } = makeLifecycleExec(() => '   00:05\n');
  const kill = makeKillPid();
  const ui = mockIO();

  const code = await runStop({ help: false }, { ...env, platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 });

  assert.deepEqual(kill.terms(), []);
  assert.deepEqual(psCalls, [['-o', 'etime=', '-p', '424242']]);
  assert.match(ui.text(), /stale PID file/);
  assert.doesNotMatch(ui.text(), /Stopped bridge process/);
  assert.match(ui.text(), /Aside Tether is not running/);
  assert.equal(existsSync(file), false);
  assert.equal(code, 0);
});

test('stop still signals the real bridge when `ps` is slow or the clocks disagree by under a minute', async (t) => {
  // The process dies on SIGTERM, so `stop` does not wait on the (mocked) clock.
  const makeMortalKill = () => {
    const kill: ReturnType<typeof makeKillPid> = makeKillPid(() => (kill.terms().length > 0 ? errnoError('ESRCH') : null));
    return kill;
  };
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });

  // 1. `ps` takes 90 s to answer "started just now". The clock must be read before `ps` runs, else the
  //    latency of `ps` is added to the start time and the bridge looks younger than its PID file.
  const slow = makeTempEnv(t);
  const slowFile = writePidFile(424242, { stateDir: slow.stateDir });
  const slowExec = makeLifecycleExec(() => {
    t.mock.timers.tick(90_000);
    return '00:00\n';
  });
  const slowKill = makeMortalKill();
  const slowUi = mockIO();
  const slowCode = await runStop(
    { help: false },
    { ...slow, platform: 'darwin', uid: 501, io: slowUi.io, exec: slowExec.exec, killPid: slowKill.killPid, stopWaitMs: 200 },
  );
  assert.deepEqual(slowKill.terms(), [[424242, 'SIGTERM']], slowUi.text());
  assert.doesNotMatch(slowUi.text(), /stale PID file/);
  assert.match(slowUi.text(), /Stopped bridge process \(PID 424242\)/);
  assert.equal(existsSync(slowFile), false);
  assert.equal(slowCode, 0);

  // 2. The start time computed from `ps` is 30 s after the PID file's mtime (etime truncation, 1 s mtime
  //    resolution, a small wall-clock step on Linux). PID reuse is minutes away, so this is still the bridge.
  const skew = makeTempEnv(t);
  const skewFile = writePidFile(424242, { stateDir: skew.stateDir });
  const earlier = new Date(Date.now() - 30_000);
  utimesSync(skewFile, earlier, earlier);
  const skewExec = makeLifecycleExec(() => '00:00\n');
  const skewKill = makeMortalKill();
  const skewUi = mockIO();
  const skewCode = await runStop(
    { help: false },
    { ...skew, platform: 'linux', io: skewUi.io, exec: skewExec.exec, killPid: skewKill.killPid, stopWaitMs: 200 },
  );
  assert.deepEqual(skewKill.terms(), [[424242, 'SIGTERM']], skewUi.text());
  assert.doesNotMatch(skewUi.text(), /stale PID file/);
  assert.match(skewUi.text(), /Stopped bridge process \(PID 424242\)/);
  assert.equal(existsSync(skewFile), false);
  assert.equal(skewCode, 0);
});

test('stop reports a bridge that survives SIGTERM: exit 1, PID file kept', async (t) => {
  const env = makeTempEnv(t);
  const file = writePidFile(424242, { stateDir: env.stateDir });
  const { exec } = makeLifecycleExec(() => '01:00\n');
  const kill = makeKillPid();
  const ui = mockIO();

  const code = await runStop({ help: false }, { ...env, platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 });

  assert.deepEqual(kill.terms(), [[424242, 'SIGTERM']]);
  assert.match(ui.text(), /PID 424242\) is still running/);
  assert.match(ui.text(), /kill -9 424242/);
  assert.doesNotMatch(ui.text(), /Stopped bridge process/);
  assert.doesNotMatch(ui.text(), /Aside Tether stopped/);
  assert.equal(existsSync(file), true);
  assert.equal(code, 1);
});

test('stop refuses to signal when the PID cannot be verified and names the PID file', async (t) => {
  for (const ps of [() => { throw new Error('ps: command not found'); }, () => 'garbage\n']) {
    const env = makeTempEnv(t);
    const file = writePidFile(424242, { stateDir: env.stateDir });
    const { exec } = makeLifecycleExec(ps);
    const kill = makeKillPid();
    const ui = mockIO();

    const code = await runStop({ help: false }, { ...env, platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 });

    assert.deepEqual(kill.terms(), []);
    assert.ok(ui.text().includes('kill 424242'), ui.text());
    assert.ok(ui.text().includes(file), ui.text());
    assert.doesNotMatch(ui.text(), /Stopped bridge process/);
    assert.equal(existsSync(file), true);
    assert.equal(code, 1);
  }
});

test('stop treats a PID file that disappears before it is checked as an already stopped bridge', async (t) => {
  const env = makeTempEnv(t);
  const file = writePidFile(424242, { stateDir: env.stateDir });
  const { exec } = makeLifecycleExec(() => {
    rmSync(file);
    return '00:10\n';
  });
  const kill = makeKillPid();
  const ui = mockIO();

  const code = await runStop({ help: false }, { ...env, platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 });

  assert.deepEqual(kill.terms(), []);
  assert.doesNotMatch(ui.text(), /Stopped bridge process/);
  assert.match(ui.text(), /Aside Tether is not running/);
  assert.equal(code, 0);
});

test('stop treats EPERM from the liveness probe as a stale PID file (another user owns that PID)', async (t) => {
  const env = makeTempEnv(t);
  const file = writePidFile(424242, { stateDir: env.stateDir });
  const { exec, psCalls } = makeLifecycleExec(() => '00:10\n');
  const kill = makeKillPid(() => errnoError('EPERM'));
  const ui = mockIO();

  const code = await runStop({ help: false }, { ...env, platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 });

  assert.deepEqual(kill.terms(), []);
  assert.deepEqual(psCalls, []);
  assert.match(ui.text(), /stale PID file/);
  assert.match(ui.text(), /Aside Tether is not running/);
  assert.equal(existsSync(file), false);
  assert.equal(code, 0);
});

test('stop does not signal a live PID whose command line is not an aside-tether bridge (B-050)', async (t) => {
  // The PID file was written just now and PID 424242 started ten seconds ago: by start time alone it is
  // the writer (a copied or restored state dir, or a PID reused within the slack). Its command line is not.
  for (const command of ['sleep 300\n', '/usr/bin/python3 /Users/alice/src/main.py --serve\n', 'node /Users/alice/other/dist/server.js\n']) {
    const env = makeTempEnv(t);
    const file = writePidFile(424242, { stateDir: env.stateDir });
    const { exec, psCalls } = makeLifecycleExec(() => '   00:10\n', () => command);
    const kill = makeKillPid();
    const ui = mockIO();

    const code = await runStop({ help: false }, { ...env, platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 });

    assert.deepEqual(kill.terms(), [], command);
    assert.deepEqual(psCalls, [['-o', 'etime=', '-p', '424242'], ['-ww', '-o', 'command=', '-p', '424242']]);
    assert.match(ui.text(), /Removed stale PID file \(PID 424242 is not the bridge\)/);
    assert.doesNotMatch(ui.text(), /Stopped bridge process/);
    assert.match(ui.text(), /Aside Tether is not running/);
    assert.equal(existsSync(file), false);
    assert.equal(code, 0);

    // A starting bridge does not take such a process for the owner of its port's PID file either.
    const claimEnv = makeTempEnv(t);
    const claimFile = writePidFile(424242, { stateDir: claimEnv.stateDir }, 47140);
    const claimExec = makeLifecycleExec(() => '   00:10\n', () => command);
    assert.deepEqual(
      await claimPidFile(515151, 47140, { stateDir: claimEnv.stateDir }, { exec: claimExec.exec, killPid: makeKillPid().killPid }),
      { file: claimFile, ownerPid: null },
      command,
    );
    assert.equal(readFileSync(claimFile, 'utf8'), '515151\n', command);
  }
});

test('stop still signals every way a bridge is started, and refuses when the command line cannot be read (B-050)', async (t) => {
  for (const command of [
    '/opt/homebrew/bin/node /Users/alice/.aside-tether/app/bin/aside-tether.mjs\n',
    'node /opt/homebrew/bin/aside-tether start --port=9000\n',
    '/usr/local/bin/node /Users/alice/code/tether/apps/bridge/src/main.ts --frames=repl\n',
    'node --env-file-if-exists=../../.env src/main.ts --frames=repl\n',
    'node --env-file-if-exists=../../.env --watch src/main.ts\n',
    'node /srv/app/apps/bridge/dist/main.js\n',
  ]) {
    const env = makeTempEnv(t);
    const file = writePidFile(424242, { stateDir: env.stateDir });
    const { exec } = makeLifecycleExec(() => '   00:10\n', () => command);
    const kill: ReturnType<typeof makeKillPid> = makeKillPid(() => (kill.terms().length > 0 ? errnoError('ESRCH') : null));
    const ui = mockIO();

    const code = await runStop({ help: false }, { ...env, platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 });

    assert.deepEqual(kill.terms(), [[424242, 'SIGTERM']], command);
    assert.match(ui.text(), /Stopped bridge process \(PID 424242\)/, command);
    assert.equal(existsSync(file), false);
    assert.equal(code, 0);
  }

  for (const command of [() => '\n', () => { throw new Error('ps: operation not permitted'); }]) {
    const env = makeTempEnv(t);
    const file = writePidFile(424242, { stateDir: env.stateDir });
    const { exec } = makeLifecycleExec(() => '   00:10\n', command);
    const kill = makeKillPid();
    const ui = mockIO();

    const code = await runStop({ help: false }, { ...env, platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 });

    assert.deepEqual(kill.terms(), []);
    assert.match(ui.text(), /Could not verify that PID 424242 is the bridge; not signalling it/);
    assert.equal(existsSync(file), true);
    assert.equal(code, 1);
  }
});

test('stop reads the real `ps` command line: it stops a bridge it started, never another process (B-050)', { timeout: 20_000 }, async (t) => {
  const realPs: ExecFn = async (file, args, options) => {
    if (file !== 'ps') throw new Error(`unexpected ${file}`);
    return promisify(execFile)(file, args, options);
  };
  // Two dummy children of this test, both older than their PID file: one is started the way a dev
  // bridge is (`node <dir>/apps/bridge/src/main.ts`), the other is some other program.
  const scratch = makeTempEnv(t);
  const fakeBridge = join(scratch.root, 'apps', 'bridge', 'src', 'main.ts');
  mkdirSync(join(scratch.root, 'apps', 'bridge', 'src'), { recursive: true });
  writeFileSync(fakeBridge, 'setInterval(() => {}, 1000);\n');
  const other = join(scratch.root, 'other.mjs');
  writeFileSync(other, 'setInterval(() => {}, 1000);\n');

  for (const [script, isBridge] of [[other, false], [fakeBridge, true]] as const) {
    const child = spawn(process.execPath, [script], { stdio: 'ignore' });
    t.after(() => { child.kill('SIGKILL'); });
    await once(child, 'spawn');
    const pid = child.pid!;
    const env = makeTempEnv(t);
    const file = writePidFile(pid, { stateDir: env.stateDir });
    const signals: Array<NodeJS.Signals | 0 | undefined> = [];
    // Only ever signals the dummy child of this iteration.
    const killPid = (target: number, sig?: NodeJS.Signals | 0) => {
      assert.equal(target, pid);
      signals.push(sig);
      process.kill(pid, sig);
    };
    const ui = mockIO();

    const code = await runStop({ help: false }, { ...env, platform: 'linux', io: ui.io, exec: realPs, killPid, stopWaitMs: 5000 });

    assert.equal(code, 0, ui.text());
    assert.equal(existsSync(file), false);
    if (isBridge) {
      assert.ok(signals.includes('SIGTERM'), ui.text());
      assert.match(ui.text(), new RegExp(`Stopped bridge process \\(PID ${pid}\\)`));
    } else {
      assert.deepEqual(signals.filter((s) => s !== 0), [], ui.text());
      assert.match(ui.text(), new RegExp(`Removed stale PID file \\(PID ${pid} is not the bridge\\)`));
      assert.equal(child.exitCode, null);
      assert.equal(child.signalCode, null);
    }
  }
});

// ---------------------------------------------------------------------------
// stop / uninstall: every bridge of the state dir (B-072, B-070)
// ---------------------------------------------------------------------------

test('stop stops every bridge of the state dir and names each with PID and port (B-072)', async (t) => {
  const env = makeTempEnv(t);
  const fileA = writePidFile(424242, { stateDir: env.stateDir }, 47140);
  const fileB = writePidFile(424243, { stateDir: env.stateDir }, 47141);
  const { exec } = makeLifecycleExec(() => '   00:10\n');
  const kill = makeBridgesKill([424242, 424243]);
  const ui = mockIO();

  const code = await runStop({ help: false }, { ...env, platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 });

  assert.deepEqual(kill.terms(), [424242, 424243], ui.text());
  assert.ok(ui.text().includes('Stopped bridge process (PID 424242, port 47140)'), ui.text());
  assert.ok(ui.text().includes('Stopped bridge process (PID 424243, port 47141)'), ui.text());
  assert.match(ui.text(), /Aside Tether stopped/);
  assert.equal(existsSync(fileA), false);
  assert.equal(existsSync(fileB), false);
  assert.equal(code, 0);

  // Nothing is left behind for a second `stop` to find (it used to find the second bridge 5 s later).
  const again = mockIO();
  const codeAgain = await runStop({ help: false }, { ...env, platform: 'darwin', uid: 501, io: again.io, exec, killPid: kill.killPid, stopWaitMs: 200 });
  assert.deepEqual(kill.terms(), [424242, 424243]);
  assert.match(again.text(), /Aside Tether is not running/);
  assert.equal(codeAgain, 0);
});

test('stop finds a v0.5.0 bridge (`bridge.pid`) next to the per-port files; the same PID in two files is signalled once', async (t) => {
  const env = makeTempEnv(t);
  const legacy = writePidFile(424242, { stateDir: env.stateDir });
  const fileB = writePidFile(424243, { stateDir: env.stateDir }, 47141);
  // The same bridge under its other name (same port on another host).
  const fileB2 = writePidFile(424243, { stateDir: env.stateDir }, 47141, true);
  const { exec } = makeLifecycleExec(() => '   00:10\n');
  const kill = makeBridgesKill([424242, 424243]);
  const ui = mockIO();

  const code = await runStop({ help: false }, { ...env, platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 });

  assert.deepEqual(kill.terms(), [424242, 424243], ui.text());
  // The legacy file does not say which port its bridge serves.
  assert.ok(ui.text().includes('Stopped bridge process (PID 424242)'), ui.text());
  assert.ok(ui.text().includes('Stopped bridge process (PID 424243, port 47141)'), ui.text());
  assert.equal(ui.text().split('Stopped bridge process').length - 1, 2, ui.text());
  assert.deepEqual([legacy, fileB, fileB2].map((file) => existsSync(file)), [false, false, false]);
  assert.match(ui.text(), /Aside Tether stopped/);
  assert.equal(code, 0);
});

test('stop with one bridge that survives SIGTERM: exit 1 names its PID and port, the others are stopped', async (t) => {
  const env = makeTempEnv(t);
  const fileA = writePidFile(424242, { stateDir: env.stateDir }, 47140);
  const fileB = writePidFile(424243, { stateDir: env.stateDir }, 47141);
  const fileC = writePidFile(424244, { stateDir: env.stateDir }, 47142);
  const { exec } = makeLifecycleExec(() => '   00:10\n');
  const kill = makeBridgesKill([424242, 424243, 424244], [424243]);
  const ui = mockIO();

  const code = await runStop({ help: false }, { ...env, platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 });

  // The survivor gets one SIGTERM: the second look at the PID files does not signal it again.
  assert.deepEqual(kill.terms(), [424242, 424243, 424244], ui.text());
  assert.ok(ui.text().includes('Stopped bridge process (PID 424242, port 47140)'), ui.text());
  assert.ok(ui.text().includes('Stopped bridge process (PID 424244, port 47142)'), ui.text());
  assert.ok(ui.text().includes('Bridge process (PID 424243, port 47141) is still running after SIGTERM.'), ui.text());
  assert.match(ui.text(), /kill -9 424243/);
  assert.ok(ui.text().includes('Aside Tether is still running (PID 424243, port 47141).'), ui.text());
  assert.doesNotMatch(ui.text(), /Aside Tether stopped/);
  assert.deepEqual([fileA, fileB, fileC].map((file) => existsSync(file)), [false, true, false]);
  assert.equal(code, 1);
});

test('stop signals all bridges first and waits for them together: one deadline, not one per bridge', async (t) => {
  const env = makeTempEnv(t);
  const pids = [424242, 424243, 424244, 424245];
  pids.forEach((pid, i) => writePidFile(pid, { stateDir: env.stateDir }, 47140 + i));
  const { exec } = makeLifecycleExec(() => '   00:10\n');
  // None of them exits: the worst case for the wait.
  const kill = makeBridgesKill(pids, pids);
  const ui = mockIO();

  const started = Date.now();
  const code = await runStop({ help: false }, { ...env, platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 300 });
  const elapsed = Date.now() - started;

  assert.deepEqual(kill.terms(), pids, ui.text());
  // Every SIGTERM is sent before the first "has it exited yet?" probe of the wait.
  const lastTerm = kill.signals.findLastIndex(([, sig]) => sig === 'SIGTERM');
  assert.deepEqual(kill.signals.slice(0, lastTerm + 1).filter(([, sig]) => sig === 0).map(([pid]) => pid), pids);
  // Four waits of 300 ms one after another would take 1200 ms.
  assert.ok(elapsed >= 250 && elapsed < 800, `stop took ${elapsed} ms`);
  for (const [i, pid] of pids.entries()) assert.ok(ui.text().includes(`(PID ${pid}, port ${47140 + i}) is still running`), ui.text());
  assert.ok(ui.text().includes('Aside Tether is still running (PID 424242, port 47140; PID 424243, port 47141; PID 424244, port 47142; PID 424245, port 47143).'), ui.text());
  assert.equal(listPidFiles({ stateDir: env.stateDir }).length, 4);
  assert.equal(code, 1);
});

test('stop never signals a PID that is not a bridge of this state dir, whatever the other PID files say', async (t) => {
  const env = makeTempEnv(t);
  const bridge = writePidFile(424242, { stateDir: env.stateDir }, 47140);
  // A live process that is not a bridge (the PID was reused), a dead PID, a recycled PID that started ten
  // minutes after its file was written, this very process, and a file with no PID in it.
  const foreign = writePidFile(424243, { stateDir: env.stateDir }, 47141);
  const dead = writePidFile(424244, { stateDir: env.stateDir }, 47142);
  const recycled = writePidFile(424245, { stateDir: env.stateDir }, 47143);
  const past = new Date(Date.now() - 600_000);
  utimesSync(recycled, past, past);
  const self = writePidFile(process.pid, { stateDir: env.stateDir }, 47144);
  const garbage = pidFilePath({ stateDir: env.stateDir }, 47145);
  writeFileSync(garbage, 'not a pid\n');
  const { exec } = makeLifecycleExec(
    (pid) => (pid === 424245 ? '   00:05\n' : '   00:10\n'),
    (pid) => (pid === 424243 ? 'sleep 300\n' : BRIDGE_COMMAND),
  );
  const kill = makeBridgesKill([424242, 424243, 424245, process.pid]);
  const ui = mockIO();

  const code = await runStop({ help: false }, { ...env, platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 });

  assert.deepEqual(kill.terms(), [424242], ui.text());
  assert.equal(kill.signals.some(([pid]) => pid === process.pid), false);
  assert.ok(ui.text().includes('Stopped bridge process (PID 424242, port 47140)'), ui.text());
  assert.ok(ui.text().includes('Removed stale PID file (PID 424243 is not the bridge)'), ui.text());
  assert.ok(ui.text().includes('Removed stale PID file (PID 424245 is not the bridge)'), ui.text());
  assert.equal(kill.live.has(424243), true);
  assert.equal(kill.live.has(424245), true);
  assert.deepEqual([bridge, foreign, dead, recycled, self, garbage].map((file) => existsSync(file)), [false, false, false, false, true, true]);
  assert.match(ui.text(), /Aside Tether stopped/);
  assert.equal(code, 0);
});

test('stop with a PID it cannot verify next to a bridge: the bridge is stopped, exit 1 names the other PID and its file', async (t) => {
  const env = makeTempEnv(t);
  const fileA = writePidFile(424242, { stateDir: env.stateDir }, 47140);
  const fileB = writePidFile(424243, { stateDir: env.stateDir }, 47141);
  const { exec } = makeLifecycleExec((pid) => {
    if (pid === 424243) throw new Error('ps: operation not permitted');
    return '   00:10\n';
  });
  const kill = makeBridgesKill([424242, 424243]);
  const ui = mockIO();

  const code = await runStop({ help: false }, { ...env, platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 });

  assert.deepEqual(kill.terms(), [424242], ui.text());
  assert.ok(ui.text().includes('Stopped bridge process (PID 424242, port 47140)'), ui.text());
  assert.ok(ui.text().includes('Could not verify that PID 424243 (port 47141) is the bridge; not signalling it.'), ui.text());
  assert.equal(ui.text().split('Could not verify').length - 1, 1, ui.text());
  assert.ok(ui.text().includes(fileB), ui.text());
  assert.match(ui.text(), /Aside Tether may still be running/);
  assert.deepEqual([fileA, fileB].map((file) => existsSync(file)), [false, true]);
  assert.equal(code, 1);
});

test('stop looks at the PID files once more after the wait: a bridge that started or was restarted meanwhile is stopped too', async (t) => {
  // 1. A third bridge writes its PID file while `stop` waits for the first two.
  const env = makeTempEnv(t);
  writePidFile(424242, { stateDir: env.stateDir }, 47140);
  writePidFile(424243, { stateDir: env.stateDir }, 47141);
  const { exec } = makeLifecycleExec(() => '   00:00\n');
  const kill: ReturnType<typeof makeBridgesKill> = makeBridgesKill([424242, 424243], [], (pid) => {
    if (pid !== 424243) return;
    kill.live.add(424246);
    writePidFile(424246, { stateDir: env.stateDir }, 47142);
  });
  const ui = mockIO();

  const code = await runStop({ help: false }, { ...env, platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 });

  assert.deepEqual(kill.terms(), [424242, 424243, 424246], ui.text());
  assert.ok(ui.text().includes('Stopped bridge process (PID 424246, port 47142)'), ui.text());
  assert.deepEqual(listPidFiles({ stateDir: env.stateDir }), []);
  assert.match(ui.text(), /Aside Tether stopped/);
  assert.equal(code, 0);

  // 2. The bridge comes back on its port with a new PID (a service manager restarted it): its PID file is
  //    not removed with the old PID, and the second look stops the new process once. It is not a loop.
  const again = makeTempEnv(t);
  const file = writePidFile(424242, { stateDir: again.stateDir }, 47140);
  let restarts = 0;
  const respawn: ReturnType<typeof makeBridgesKill> = makeBridgesKill([424242], [], (pid) => {
    restarts++;
    respawn.live.add(pid + 10);
    writePidFile(pid + 10, { stateDir: again.stateDir }, 47140);
  });
  const againUi = mockIO();

  await runStop({ help: false }, { ...again, platform: 'darwin', uid: 501, io: againUi.io, exec, killPid: respawn.killPid, stopWaitMs: 200 });

  assert.deepEqual(respawn.terms(), [424242, 424252], againUi.text());
  assert.equal(restarts, 2);
  assert.equal(readPidFile(file), 424262);
});

test('stop unloads the launchd service before it signals any bridge (KeepAlive would restart a signalled service bridge)', async (t) => {
  const env = makeTempEnv(t);
  const events: string[] = [];
  const lifecycle = makeLifecycleExec(() => '   00:10\n');
  const exec: ExecFn = async (file, args, options) => {
    if (file === 'launchctl') events.push(`launchctl ${args[0]}`);
    return lifecycle.exec(file, args, options);
  };
  await installPlistFor(env, env.stateDir, exec);
  lifecycle.state.loaded = true;
  events.length = 0;
  writePidFile(424242, { stateDir: env.stateDir }, 8787);
  writePidFile(424243, { stateDir: env.stateDir }, 47141);
  const kill = makeBridgesKill([424242, 424243], [], (pid) => events.push(`SIGTERM ${pid}`));
  const ui = mockIO();

  for (const run of ['stop', 'uninstall'] as const) {
    const code = run === 'stop'
      ? await runStop({ help: false }, { ...env, platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 })
      : await runUninstall({ yes: true, help: false }, { ...env, packageRoot: join(env.root, 'pkg'), platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 });
    assert.equal(code, 0, ui.text());
    assert.deepEqual(events, ['launchctl bootout', 'SIGTERM 424242', 'SIGTERM 424243'], run);

    // Again for `uninstall`: the service is loaded and both bridges run.
    events.length = 0;
    lifecycle.state.loaded = true;
    kill.live.add(424242).add(424243);
    writePidFile(424242, { stateDir: env.stateDir }, 8787);
    writePidFile(424243, { stateDir: env.stateDir }, 47141);
  }
});

test('uninstall stops every bridge of the state dir before it removes the state dir (B-070)', async (t) => {
  const env = makeTempEnv(t);
  writePidFile(424242, { stateDir: env.stateDir }, 47140);
  writePidFile(424243, { stateDir: env.stateDir }, 47141);
  resolveOrCreateToken(undefined, { stateDir: env.stateDir });
  const { exec } = makeLifecycleExec(() => '01:00\n');
  // What was still on disk when each bridge got its SIGTERM.
  const atSigterm: boolean[] = [];
  const kill = makeBridgesKill([424242, 424243], [], () => atSigterm.push(existsSync(tokenFilePath({ stateDir: env.stateDir }))));
  const ui = mockIO();

  const code = await runUninstall(
    { yes: true, help: false },
    { ...env, packageRoot: join(env.root, 'pkg'), platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 },
  );

  assert.deepEqual(kill.terms(), [424242, 424243], ui.text());
  assert.deepEqual(atSigterm, [true, true]);
  assert.ok(ui.text().includes('Stopped bridge process (PID 424242, port 47140)'), ui.text());
  assert.ok(ui.text().includes('Stopped bridge process (PID 424243, port 47141)'), ui.text());
  assert.match(ui.text(), /Aside Tether uninstalled/);
  assert.equal(existsSync(env.stateDir), false);
  assert.equal(code, 0);
});

test('uninstall keeps the state dir while any of its bridges is still running: exit 1 names PID and port (B-070)', async (t) => {
  const env = makeTempEnv(t);
  const fileA = writePidFile(424242, { stateDir: env.stateDir }, 47140);
  const fileB = writePidFile(424243, { stateDir: env.stateDir }, 47141);
  const { token } = resolveOrCreateToken(undefined, { stateDir: env.stateDir });
  const { exec } = makeLifecycleExec(() => '01:00\n');
  const kill = makeBridgesKill([424242, 424243], [424243]);
  const ui = mockIO();

  const code = await runUninstall(
    { yes: true, help: false },
    { ...env, packageRoot: join(env.root, 'pkg'), platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 },
  );

  assert.deepEqual(kill.terms(), [424242, 424243], ui.text());
  assert.ok(ui.text().includes('Stopped bridge process (PID 424242, port 47140)'), ui.text());
  assert.ok(ui.text().includes('Bridge process (PID 424243, port 47141) is still running after SIGTERM.'), ui.text());
  assert.match(ui.text(), /kill -9 424243/);
  assert.match(ui.text(), /Uninstall not finished/);
  assert.doesNotMatch(ui.text(), /Aside Tether uninstalled/);
  // A second `uninstall` (or `stop`) still finds the survivor, and its token is still the one on disk.
  assert.deepEqual([fileA, fileB].map((file) => existsSync(file)), [false, true]);
  assert.equal(resolveOrCreateToken(undefined, { stateDir: env.stateDir }).token, token);
  assert.equal(code, 1);
});

test('uninstall also stops a bridge that wrote its PID file while the others were being stopped', async (t) => {
  const env = makeTempEnv(t);
  writePidFile(424242, { stateDir: env.stateDir }, 47140);
  const { exec } = makeLifecycleExec(() => '   00:00\n');
  const kill: ReturnType<typeof makeBridgesKill> = makeBridgesKill([424242], [], (pid) => {
    if (pid !== 424242) return;
    kill.live.add(424246);
    writePidFile(424246, { stateDir: env.stateDir }, 47142);
  });
  const ui = mockIO();

  const code = await runUninstall(
    { yes: true, help: false },
    { ...env, packageRoot: join(env.root, 'pkg'), platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 },
  );

  assert.deepEqual(kill.terms(), [424242, 424246], ui.text());
  assert.equal(kill.live.size, 0);
  assert.match(ui.text(), /Aside Tether uninstalled/);
  assert.equal(existsSync(env.stateDir), false);
  assert.equal(code, 0);
});

// ---------------------------------------------------------------------------
// A starting bridge: its own PID file, and the files dead bridges left behind
// ---------------------------------------------------------------------------

test('claimPidFile gives every bridge of a state dir its own PID file, named after its port', async (t) => {
  const env = makeTempEnv(t);
  const { exec, psCalls } = makeLifecycleExec();
  const kill = makeKillPid();
  // A v0.5.0 bridge still runs on this state dir: its `bridge.pid` is not this bridge's business.
  const legacy = writePidFile(424242, { stateDir: env.stateDir });

  const first = await claimPidFile(515151, 47140, { stateDir: env.stateDir }, { exec, killPid: kill.killPid });
  const second = await claimPidFile(616161, 47141, { stateDir: env.stateDir }, { exec, killPid: kill.killPid });

  assert.deepEqual(first, { file: pidFilePath({ stateDir: env.stateDir }, 47140), ownerPid: null });
  assert.deepEqual(second, { file: pidFilePath({ stateDir: env.stateDir }, 47141), ownerPid: null });
  assert.equal(readFileSync(first.file, 'utf8'), '515151\n');
  assert.equal(readFileSync(second.file, 'utf8'), '616161\n');
  assert.equal(statSync(first.file).mode & 0o777, 0o600);
  assert.equal(readFileSync(legacy, 'utf8'), '424242\n');

  // The file already names this process: written again, nobody is asked anything.
  assert.deepEqual(await claimPidFile(515151, 47140, { stateDir: env.stateDir }, { exec, killPid: kill.killPid }), first);
  assert.equal(readFileSync(first.file, 'utf8'), '515151\n');
  assert.deepEqual(psCalls, []);
  assert.deepEqual(kill.signals, []);
});

test('claimPidFile keeps the PID file of another live bridge on the same port and writes its own next to it', async (t) => {
  const env = makeTempEnv(t);
  // PID 424242 has been running for ten minutes and the file was written just now: it is the writer.
  // It serves the same port on another host (e.g. 127.0.0.1 and ::1), so both bridges are running.
  const file = writePidFile(424242, { stateDir: env.stateDir }, 47140);
  const { exec, psCalls } = makeLifecycleExec(() => '   10:00\n');
  const kill = makeKillPid();

  const claim = await claimPidFile(515151, 47140, { stateDir: env.stateDir }, { exec, killPid: kill.killPid });

  const own = join(env.stateDir, 'bridge-47140-515151.pid');
  assert.deepEqual(claim, { file: own, ownerPid: 424242 });
  assert.equal(readFileSync(file, 'utf8'), '424242\n');
  assert.equal(readFileSync(own, 'utf8'), '515151\n');
  assert.deepEqual(psCalls, [['-o', 'etime=', '-p', '424242'], ['-ww', '-o', 'command=', '-p', '424242']]);
  assert.deepEqual(kill.signals, [[424242, 0]]);
  // `stop` finds both.
  assert.deepEqual(listPidFiles({ stateDir: env.stateDir }).map((e) => [e.port, e.pid]), [[47140, 424242], [47140, 515151]]);
});

test('claimPidFile overwrites a stale, dead or unverifiable PID file of its port', async (t) => {
  // Stale: the process holding the PID started ten minutes after the file was written (recycled PID).
  const stale = makeTempEnv(t);
  const staleFile = writePidFile(424242, { stateDir: stale.stateDir }, 47140);
  const past = new Date(Date.now() - 600_000);
  utimesSync(staleFile, past, past);
  const staleExec = makeLifecycleExec(() => '   00:05\n');
  assert.deepEqual(
    await claimPidFile(515151, 47140, { stateDir: stale.stateDir }, { exec: staleExec.exec, killPid: makeKillPid().killPid }),
    { file: staleFile, ownerPid: null },
  );
  assert.equal(readFileSync(staleFile, 'utf8'), '515151\n');

  // Dead (ESRCH) or another user's process (EPERM): no `ps` needed.
  for (const code of ['ESRCH', 'EPERM']) {
    const dead = makeTempEnv(t);
    const deadFile = writePidFile(424242, { stateDir: dead.stateDir }, 47140);
    const deadExec = makeLifecycleExec();
    const claim = await claimPidFile(515151, 47140, { stateDir: dead.stateDir }, { exec: deadExec.exec, killPid: makeKillPid(() => errnoError(code)).killPid });
    assert.deepEqual(claim, { file: deadFile, ownerPid: null }, code);
    assert.equal(readFileSync(deadFile, 'utf8'), '515151\n', code);
    assert.deepEqual(deadExec.psCalls, [], code);
  }

  // Unverifiable: `ps` gives nothing usable, so nothing shows the PID is a bridge. Overwrite, as before.
  const unknown = makeTempEnv(t);
  const unknownFile = writePidFile(424242, { stateDir: unknown.stateDir }, 47140);
  const unknownExec = makeLifecycleExec(() => '');
  const claim = await claimPidFile(515151, 47140, { stateDir: unknown.stateDir }, { exec: unknownExec.exec, killPid: makeKillPid().killPid });
  assert.deepEqual(claim, { file: unknownFile, ownerPid: null });
  assert.equal(readFileSync(unknownFile, 'utf8'), '515151\n');
});

test('a starting bridge removes the per-port PID files dead bridges left behind, never the file of a live process', async (t) => {
  const env = makeTempEnv(t);
  const opts = { stateDir: env.stateDir };
  // Killed with SIGKILL or crashed: no such process any more.
  const dead = writePidFile(424241, opts, 47141);
  // Another user's process holds the PID now.
  const otherUser = writePidFile(424242, opts, 47142);
  // Live processes of this user: a bridge, and a PID file ten minutes older than anything running (a
  // recycled PID, or a bridge whose start time reads wrong). Telling them apart is `stop`'s job: both stay.
  const live = writePidFile(424243, opts, 47143);
  const old = writePidFile(424244, opts, 47144);
  const past = new Date(Date.now() - 600_000);
  utimesSync(old, past, past);
  // The starting bridge itself, a file with no PID, and a v0.5.0 `bridge.pid` whose bridge is gone.
  const own = writePidFile(515151, opts, 47140);
  const garbage = pidFilePath(opts, 47145);
  writeFileSync(garbage, 'not a pid\n');
  const legacy = writePidFile(424247, opts);
  const signals: Array<[number, NodeJS.Signals | 0 | undefined]> = [];
  const killPid = (pid: number, sig?: NodeJS.Signals | 0) => {
    signals.push([pid, sig]);
    if (pid === 424241 || pid === 424247) throw errnoError('ESRCH');
    if (pid === 424242) throw errnoError('EPERM');
  };

  const removed = pruneDeadPidFiles(515151, opts, { killPid });

  assert.deepEqual(removed, [dead, otherUser]);
  assert.deepEqual(
    [dead, otherUser, live, old, own, garbage, legacy].map((file) => existsSync(file)),
    [false, false, true, true, true, true, true],
  );
  // Probes only: nothing is signalled, and neither this bridge nor the legacy file's PID is asked about.
  assert.deepEqual(signals, [[424241, 0], [424242, 0], [424243, 0], [424244, 0]]);
});

test('nothing but a starting bridge creates the state dir: a removed one stays removed (B-070)', async (t) => {
  const env = makeTempEnv(t);
  const opts = { stateDir: env.stateDir };
  const { exec } = makeLifecycleExec(() => '   10:00\n');
  const kill = makeKillPid();
  const file = writePidFile(515151, opts, 47140);

  // `uninstall`, or the user, removed the state dir while this bridge runs. What a running bridge and
  // `stop` do with PID files later (clean up, look, remove their own on exit) leaves it removed.
  rmSync(env.stateDir, { recursive: true, force: true });
  assert.deepEqual(pruneDeadPidFiles(515151, opts, { killPid: kill.killPid }), []);
  assert.deepEqual(listPidFiles(opts), []);
  removePidFile(file, 515151);
  const ui = mockIO();
  assert.equal(await runStop({ help: false }, { ...env, platform: 'linux', io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 }), 0);
  assert.match(ui.text(), /Aside Tether is not running/);
  assert.equal(existsSync(env.stateDir), false);

  // Only a start writes there again.
  assert.deepEqual(await claimPidFile(515151, 47140, opts, { exec, killPid: kill.killPid }), { file, ownerPid: null });
  assert.equal(readFileSync(file, 'utf8'), '515151\n');
});

test('stop with a non-default state dir and no plist calls no launchctl', async (t) => {
  const env = makeTempEnv(t);
  const scratch = join(env.root, 'scratch');
  const { exec, launchctlCalls } = makeLifecycleExec();
  const ui = mockIO();

  const code = await runStop({ help: false }, { ...env, stateDir: scratch, platform: 'darwin', uid: 501, io: ui.io, exec, killPid: makeKillPid().killPid });

  assert.deepEqual(launchctlCalls, []);
  assert.match(ui.text(), /Aside Tether is not running/);
  assert.equal(code, 0);
});

test('stop with a scratch state dir leaves the main launchd service alone; its own service is still stopped', async (t) => {
  const env = makeTempEnv(t);
  const scratch = join(env.root, 'scratch');
  const { exec, launchctlCalls, state } = makeLifecycleExec();

  // Main service: plist written for the default state dir (no TETHER_HOME key).
  const plist = await installPlistFor(env, env.stateDir, exec);
  state.loaded = true;
  launchctlCalls.length = 0;
  const ui = mockIO();
  const code = await runStop({ help: false }, { ...env, stateDir: scratch, platform: 'darwin', uid: 501, io: ui.io, exec, killPid: makeKillPid().killPid });
  assert.deepEqual(launchctlCalls, []);
  assert.equal(state.loaded, true);
  assert.match(ui.text(), /belongs to another state dir/);
  assert.doesNotMatch(ui.text(), /Stopped background service/);
  assert.match(ui.text(), /Aside Tether is not running/);
  assert.equal(existsSync(plist), true);
  assert.equal(code, 0);

  // The reverse: plist carries TETHER_HOME=<scratch>, stop from the default state dir must not touch it either.
  // (The main dir gives the service up first: a dir never rewrites the plist of another live dir.)
  rmSync(plist);
  await installPlistFor(env, scratch, exec);
  state.loaded = true;
  launchctlCalls.length = 0;
  const uiDefault = mockIO();
  await runStop({ help: false }, { ...env, platform: 'darwin', uid: 501, io: uiDefault.io, exec, killPid: makeKillPid().killPid });
  assert.deepEqual(launchctlCalls, []);
  assert.match(uiDefault.text(), /belongs to another state dir/);

  // Positive control: the state dir named in the plist does stop it.
  const uiOwn = mockIO();
  const codeOwn = await runStop({ help: false }, { ...env, stateDir: scratch, platform: 'darwin', uid: 501, io: uiOwn.io, exec, killPid: makeKillPid().killPid });
  assert.deepEqual(launchctlCalls, [['bootout', `gui/501/${LAUNCHD_LABEL}`]]);
  assert.match(uiOwn.text(), /Stopped background service/);
  assert.equal(existsSync(plist), true);
  assert.equal(codeOwn, 0);
});

test('uninstall under a scratch state dir keeps the main launchd plist and service', async (t) => {
  const env = makeTempEnv(t);
  const scratch = join(env.root, 'scratch');
  mkdirSync(scratch, { recursive: true });
  const { exec, launchctlCalls, state } = makeLifecycleExec();
  const plist = await installPlistFor(env, env.stateDir, exec);
  state.loaded = true;
  launchctlCalls.length = 0;
  const ui = mockIO();

  const code = await runUninstall(
    { yes: true, help: false },
    { ...env, stateDir: scratch, packageRoot: join(env.root, 'pkg'), platform: 'darwin', uid: 501, io: ui.io, exec },
  );

  assert.equal(code, 0);
  assert.deepEqual(launchctlCalls, []);
  assert.equal(existsSync(plist), true);
  assert.match(ui.text(), /belongs to another state dir/);
  assert.doesNotMatch(ui.text(), /Unloaded and removed/);
  assert.equal(existsSync(scratch), false);
});

test('uninstall stops the foreground bridge named in the PID file before it removes the state dir (G-018)', async (t) => {
  const env = makeTempEnv(t);
  const file = writePidFile(424242, { stateDir: env.stateDir });
  resolveOrCreateToken(undefined, { stateDir: env.stateDir });
  const { exec } = makeLifecycleExec(() => '01:00\n');
  // The process dies on SIGTERM; what was still on disk at that moment is recorded.
  const atSigterm: boolean[] = [];
  const probes = makeKillPid(() => (atSigterm.length > 0 ? errnoError('ESRCH') : null));
  const killPid = (pid: number, sig?: NodeJS.Signals | 0) => {
    if (sig === 'SIGTERM') atSigterm.push(existsSync(file));
    probes.killPid(pid, sig);
  };
  const ui = mockIO();

  const code = await runUninstall(
    { yes: true, help: false },
    { ...env, packageRoot: join(env.root, 'pkg'), platform: 'darwin', uid: 501, io: ui.io, exec, killPid, stopWaitMs: 200 },
  );

  assert.deepEqual(probes.terms(), [[424242, 'SIGTERM']], ui.text());
  assert.deepEqual(atSigterm, [true]);
  assert.match(ui.text(), /Stopped bridge process \(PID 424242\)/);
  assert.match(ui.text(), /Aside Tether uninstalled/);
  assert.equal(existsSync(env.stateDir), false);
  assert.equal(code, 0);
});

test('uninstall reads the real `ps`: a dummy bridge child is gone before the state dir is removed (G-018)', { timeout: 20_000 }, async (t) => {
  const realPs: ExecFn = async (file, args, options) => {
    if (file !== 'ps') throw new Error(`unexpected ${file}`);
    return promisify(execFile)(file, args, options);
  };
  // A dummy child of this test, started the way a dev bridge is (`node <dir>/apps/bridge/src/main.ts`).
  const scratch = makeTempEnv(t);
  const fakeBridge = join(scratch.root, 'apps', 'bridge', 'src', 'main.ts');
  mkdirSync(join(scratch.root, 'apps', 'bridge', 'src'), { recursive: true });
  writeFileSync(fakeBridge, 'setInterval(() => {}, 1000);\n');
  const child = spawn(process.execPath, [fakeBridge], { stdio: 'ignore' });
  t.after(() => { child.kill('SIGKILL'); });
  await once(child, 'spawn');
  const pid = child.pid!;
  const env = makeTempEnv(t);
  writePidFile(pid, { stateDir: env.stateDir });
  const signals: Array<NodeJS.Signals | 0 | undefined> = [];
  // Only ever signals the dummy child.
  const killPid = (target: number, sig?: NodeJS.Signals | 0) => {
    assert.equal(target, pid);
    signals.push(sig);
    process.kill(pid, sig);
  };
  const ui = mockIO();

  const code = await runUninstall(
    { yes: true, help: false },
    { ...env, packageRoot: join(env.root, 'pkg'), platform: 'linux', io: ui.io, exec: realPs, killPid, stopWaitMs: 5000 },
  );

  assert.equal(code, 0, ui.text());
  assert.ok(signals.includes('SIGTERM'), ui.text());
  assert.match(ui.text(), new RegExp(`Stopped bridge process \\(PID ${pid}\\)`));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal(existsSync(env.stateDir), false);
});

test('uninstall does not signal a stale or dead PID and still removes everything (G-018)', async (t) => {
  // 1. A live PID that started ten minutes after the PID file was written: a recycled PID.
  const stale = makeTempEnv(t);
  const staleFile = writePidFile(424242, { stateDir: stale.stateDir });
  const past = new Date(Date.now() - 600_000);
  utimesSync(staleFile, past, past);
  // 2. A live PID that runs something else. 3. No such process.
  const other = makeTempEnv(t);
  writePidFile(424242, { stateDir: other.stateDir });
  const dead = makeTempEnv(t);
  writePidFile(424242, { stateDir: dead.stateDir });

  for (const [env, lifecycle, kill] of [
    [stale, makeLifecycleExec(() => '   00:05\n'), makeKillPid()],
    [other, makeLifecycleExec(() => '01:00\n', () => '/usr/bin/vim notes.txt\n'), makeKillPid()],
    [dead, makeLifecycleExec(), makeKillPid(() => errnoError('ESRCH'))],
  ] as const) {
    const ui = mockIO();

    const code = await runUninstall(
      { yes: true, help: false },
      { ...env, packageRoot: join(env.root, 'pkg'), platform: 'darwin', uid: 501, io: ui.io, exec: lifecycle.exec, killPid: kill.killPid, stopWaitMs: 200 },
    );

    assert.deepEqual(kill.terms(), [], ui.text());
    assert.doesNotMatch(ui.text(), /Stopped bridge process/);
    assert.match(ui.text(), /Aside Tether uninstalled/);
    assert.equal(existsSync(env.stateDir), false);
    assert.equal(code, 0);
  }
});

test('uninstall reports a bridge that survives SIGTERM: exit 1, no "uninstalled", state dir kept for a retry (G-018)', async (t) => {
  const env = makeTempEnv(t);
  const file = writePidFile(424242, { stateDir: env.stateDir });
  const { token } = resolveOrCreateToken(undefined, { stateDir: env.stateDir });
  const { exec } = makeLifecycleExec(() => '01:00\n');
  const kill = makeKillPid();
  const ui = mockIO();

  const code = await runUninstall(
    { yes: true, help: false },
    { ...env, packageRoot: join(env.root, 'pkg'), platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 },
  );

  assert.deepEqual(kill.terms(), [[424242, 'SIGTERM']], ui.text());
  assert.match(ui.text(), /PID 424242\) is still running/);
  assert.match(ui.text(), /kill -9 424242/);
  assert.match(ui.text(), /aside-tether uninstall/);
  assert.doesNotMatch(ui.text(), /Aside Tether uninstalled/);
  assert.doesNotMatch(ui.text(), /Stopped bridge process/);
  // `stop` and a second `uninstall` can still find the bridge; its token is still the one on disk.
  assert.equal(existsSync(file), true);
  assert.equal(resolveOrCreateToken(undefined, { stateDir: env.stateDir }).token, token);
  assert.equal(code, 1);
});

test('uninstall does not signal a PID it cannot verify and does not finish over it: exit 1, state dir kept, PID and port named (G-018, B-093)', async (t) => {
  const env = makeTempEnv(t);
  const file = writePidFile(424242, { stateDir: env.stateDir }, 47131);
  const { token } = resolveOrCreateToken(undefined, { stateDir: env.stateDir });
  const { exec } = makeLifecycleExec(() => { throw new Error('ps: command not found'); });
  const kill = makeKillPid();
  const ui = mockIO();
  const deps = { ...env, packageRoot: join(env.root, 'pkg'), platform: 'darwin' as const, uid: 501, exec, killPid: kill.killPid, stopWaitMs: 200 };

  const code = await runUninstall({ yes: true, help: false }, { ...deps, io: ui.io });

  // No foreign PID is ever signalled.
  assert.deepEqual(kill.terms(), []);
  assert.ok(ui.text().includes('PID 424242 (port 47131)'), ui.text());
  assert.ok(ui.text().includes('kill 424242'), ui.text());
  // The way out when that PID is not the bridge: the PID file, by its full path.
  assert.ok(ui.text().includes(file), ui.text());
  assert.match(ui.text(), /Uninstall not finished: PID 424242 \(port 47131\) may still be a running bridge/);
  assert.doesNotMatch(ui.text(), /Aside Tether uninstalled/);
  // `stop` and a second `uninstall` can still find the bridge; its token is still the one on disk.
  assert.equal(existsSync(file), true);
  assert.equal(resolveOrCreateToken(undefined, { stateDir: env.stateDir }).token, token);
  assert.equal(code, 1);

  // The user says it is not the bridge (deletes the PID file): the next uninstall finishes.
  rmSync(file);
  const again = mockIO();
  assert.equal(await runUninstall({ yes: true, help: false }, { ...deps, io: again.io }), 0);
  assert.deepEqual(kill.terms(), []);
  assert.match(again.text(), /Aside Tether uninstalled/);
  assert.equal(existsSync(env.stateDir), false);
});

test('uninstall with a bridge it stopped and a PID it cannot verify: the bridge is stopped, exit 1, state dir kept (B-093)', async (t) => {
  const env = makeTempEnv(t);
  writePidFile(111, { stateDir: env.stateDir }, 47131);
  const unknown = writePidFile(222, { stateDir: env.stateDir }, 47132);
  // `ps` answers for the bridge (111) and fails for 222.
  const { exec } = makeLifecycleExec((pid) => {
    if (pid === 222) throw new Error('ps: timed out');
    return '01:00\n';
  });
  const kill = makeBridgesKill([111, 222]);
  const ui = mockIO();

  const code = await runUninstall(
    { yes: true, help: false },
    { ...env, packageRoot: join(env.root, 'pkg'), platform: 'darwin', uid: 501, io: ui.io, exec, killPid: kill.killPid, stopWaitMs: 200 },
  );

  assert.deepEqual(kill.terms(), [111], ui.text());
  assert.ok(ui.text().includes('PID 222 (port 47132)'), ui.text());
  assert.doesNotMatch(ui.text(), /Aside Tether uninstalled/);
  assert.equal(existsSync(unknown), true);
  assert.equal(code, 1);
});

test('uninstall on a state dir it cannot remove says so in one line and exits 1, no stack trace; the next uninstall finishes (B-100)', { skip: process.getuid?.() === 0 }, async (t) => {
  // Two ways the removal fails: a read-only state dir with a file left in it (ENOTEMPTY on macOS, EACCES
  // on Linux), and a read-only parent dir (the files go, the dir itself stays: EACCES).
  for (const readOnly of ['state dir', 'home dir'] as const) {
    const env = makeTempEnv(t);
    writeSavedConfig({ version: 1, asideProfile: 'p1', frames: 'repl', tailscale: false, autostart: false, port: 8787 }, { stateDir: env.stateDir });
    const { exec } = makeLifecycleExec();
    const kill = makeKillPid();
    const deps = { ...env, packageRoot: join(env.root, 'pkg'), platform: 'darwin' as const, uid: 501, exec, killPid: kill.killPid, stopWaitMs: 200 };
    const locked = readOnly === 'state dir' ? env.stateDir : env.homeDir;
    const ui = mockIO();

    chmodSync(locked, 0o500);
    let code: number;
    try {
      code = await runUninstall({ yes: true, help: false }, { ...deps, io: ui.io });
    } finally {
      chmodSync(locked, 0o700);
    }

    assert.equal(ui.text().split('Could not remove ~/.aside-tether: ').length - 1, 1, ui.text());
    assert.match(ui.text(), /Could not remove ~\/\.aside-tether: (ENOTEMPTY|EACCES|EPERM)\b.* — remove it by hand/, readOnly);
    assert.match(ui.text(), /Uninstall not finished: ~\/\.aside-tether could not be removed/);
    assert.doesNotMatch(ui.text(), /Aside Tether uninstalled/);
    assert.doesNotMatch(ui.text(), /Removed ~\/\.aside-tether/);
    assert.doesNotMatch(ui.text(), /\n\s+at /);
    assert.equal(existsSync(env.stateDir), true);
    assert.equal(code, 1, readOnly);

    // Writable again: the same command finishes as before.
    const again = mockIO();
    assert.equal(await runUninstall({ yes: true, help: false }, { ...deps, io: again.io }), 0);
    assert.match(again.text(), /Removed ~\/\.aside-tether/);
    assert.match(again.text(), /Aside Tether uninstalled/);
    assert.doesNotMatch(again.text(), /Could not remove/);
    assert.equal(existsSync(env.stateDir), false);
  }
});

test('stop says "Removed stale PID file" only when the file is gone: not in a read-only state dir (B-100)', { skip: process.getuid?.() === 0 }, async (t) => {
  const env = makeTempEnv(t);
  const file = writePidFile(424242, { stateDir: env.stateDir });
  const { exec } = makeLifecycleExec();
  // PID 424242 belongs to another user: a stale PID file.
  const kill = makeKillPid(() => errnoError('EPERM'));
  const deps = { ...env, platform: 'darwin' as const, uid: 501, exec, killPid: kill.killPid, stopWaitMs: 200 };
  const ui = mockIO();

  chmodSync(env.stateDir, 0o500);
  let code: number;
  try {
    code = await runStop({ help: false }, { ...deps, io: ui.io });
  } finally {
    chmodSync(env.stateDir, 0o700);
  }

  assert.deepEqual(kill.terms(), []);
  assert.equal(existsSync(file), true);
  assert.doesNotMatch(ui.text(), /Removed stale PID file/);
  assert.match(ui.text(), /Aside Tether is not running/);
  assert.equal(code, 0);

  // Writable again: the file goes and the line is printed.
  const again = mockIO();
  assert.equal(await runStop({ help: false }, { ...deps, io: again.io }), 0);
  assert.ok(again.text().includes('Removed stale PID file (PID 424242 belongs to another user)'), again.text());
  assert.equal(existsSync(file), false);
});

test('config --no-autostart under a scratch state dir keeps the main launchd plist and service', async (t) => {
  const env = makeTempEnv(t);
  const scratch = join(env.root, 'scratch');
  writeSavedConfig({ version: 1, asideProfile: 'p1', frames: 'repl', tailscale: false, autostart: true, port: 8787 }, { stateDir: scratch });
  const { exec, launchctlCalls, state } = makeLifecycleExec();
  const plist = await installPlistFor(env, env.stateDir, exec);
  state.loaded = true;
  launchctlCalls.length = 0;
  const ui = mockIO();

  const code = await runConfig(
    { command: 'config', show: false, yes: true, autostart: false, help: false },
    { ...env, stateDir: scratch, packageRoot: join(env.root, 'pkg'), platform: 'darwin', uid: 501, io: ui.io, exec },
  );

  assert.equal(code, 0);
  assert.deepEqual(launchctlCalls, []);
  assert.equal(existsSync(plist), true);
  assert.match(ui.text(), /belongs to another state dir/);
  assert.doesNotMatch(ui.text(), /Stopped & removed/);
  assert.equal(readSavedConfig({ stateDir: scratch })?.autostart, false);
});

test('setup with autostart off under a scratch state dir keeps the main launchd plist and service', async (t) => {
  const env = makeTempEnv(t);
  const scratch = join(env.root, 'scratch');
  const pkg = join(env.root, 'repo');
  createFakePackage(pkg);
  const lifecycle = makeLifecycleExec();
  const plist = await installPlistFor(env, env.stateDir, lifecycle.exec);
  lifecycle.state.loaded = true;
  lifecycle.launchctlCalls.length = 0;
  const exec: ExecFn = async (file, args, opts) => {
    if (file === 'aside') return { stdout: JSON.stringify({ profiles: [{ profileId: 'p1', label: 'A', connected: true }] }), stderr: '' };
    if (file === 'launchctl') return lifecycle.exec(file, args, opts);
    throw new Error('not available');
  };
  const ui = mockIO();

  const code = await runSetup(
    { command: 'setup', yes: true, autostart: false, tailscale: false, help: false },
    {
      ...env,
      stateDir: scratch,
      packageRoot: pkg,
      env: { PATH: `${env.localBinDir}:/usr/bin` },
      nodePath: '/opt/homebrew/bin/node',
      platform: 'darwin',
      uid: 501,
      io: ui.io,
      exec,
      preflight: { nodeVersion: '24.10.1', exec, ffmpegHasH264: () => false, hasBrew: async () => true },
      waitForBridge: async () => false,
      renderQr: async () => '[QR]',
    },
  );

  assert.equal(code, 0);
  assert.deepEqual(lifecycle.launchctlCalls, []);
  assert.equal(existsSync(plist), true);
  assert.match(ui.text(), /belongs to another state dir/);
});

// ---------------------------------------------------------------------------
// The login service has one label per user: only the state dir that owns its plist writes or restarts it
// (B-090). All launchctl is the recording exec double; plists live in the test's temp LaunchAgents dir.
// ---------------------------------------------------------------------------

/** The main state dir owns the login service (plist without TETHER_HOME); `scratch` is a second, existing state dir. */
async function makeForeignService(t: TestContext) {
  const env = makeTempEnv(t);
  const scratch = join(env.root, 'scratch');
  mkdirSync(scratch, { recursive: true });
  const lifecycle = makeLifecycleExec();
  const plist = await installPlistFor(env, env.stateDir, lifecycle.exec);
  lifecycle.state.loaded = true;
  lifecycle.launchctlCalls.length = 0;
  const before = readFileSync(plist, 'utf8');
  /** The service is exactly as the owner left it: same plist bytes, no launchctl call, still loaded. */
  const assertUntouched = (text: string) => {
    assert.equal(readFileSync(plist, 'utf8'), before, text);
    assert.deepEqual(lifecycle.launchctlCalls, [], text);
    assert.equal(lifecycle.state.loaded, true, text);
  };
  return { env, scratch, plist, before, assertUntouched, ...lifecycle };
}

/** Deps of a `setup` run on a fake package: one Aside profile, launchctl goes to `launchctl`. */
function setupDeps(env: ReturnType<typeof makeTempEnv>, launchctl: ExecFn, io: PromptIO): CommandDeps {
  const pkg = join(env.root, 'repo');
  createFakePackage(pkg);
  const exec: ExecFn = async (file, args, opts) => {
    if (file === 'aside') return { stdout: JSON.stringify({ profiles: [{ profileId: 'p1', label: 'A', connected: true }] }), stderr: '' };
    if (file === 'launchctl') return launchctl(file, args, opts);
    throw new Error('not available');
  };
  return {
    ...env,
    packageRoot: pkg,
    env: { PATH: `${env.localBinDir}:/usr/bin` },
    nodePath: '/opt/homebrew/bin/node',
    platform: 'darwin',
    uid: 501,
    io,
    exec,
    preflight: { nodeVersion: '24.10.1', exec, ffmpegHasH264: () => true, hasBrew: async () => false },
    waitForBridge: async () => false,
    renderQr: async () => '[QR]',
  };
}

test('config from a second state dir never takes over the login service of another dir (B-090)', async (t) => {
  const { env, scratch, assertUntouched, exec } = await makeForeignService(t);
  const deps = { ...env, stateDir: scratch, packageRoot: join(env.root, 'pkg'), platform: 'darwin' as const, uid: 501, exec };

  // No config.json in the second dir: "a plist exists" is not "autostart is on here".
  const show = mockIO();
  assert.equal(await runConfig({ command: 'config', show: true, yes: false, help: false }, { ...deps, io: show.io }), 0);
  assert.match(show.text(), /Autostart:\s+off/);
  assert.match(show.text(), /belongs to another state dir \(~\/\.aside-tether\)/);

  // An unrelated flag: the port is saved, the service of the other dir is left alone, one line says whose it is.
  const ui = mockIO();
  const code = await runConfig({ command: 'config', show: false, yes: true, port: 47131, help: false }, { ...deps, io: ui.io });
  assert.equal(code, 0, ui.text());
  assertUntouched(ui.text());
  assert.match(ui.text(), /belongs to another state dir \(~\/\.aside-tether\)/);
  assert.doesNotMatch(ui.text(), /Updated & restarted/);
  assert.equal(readSavedConfig({ stateDir: scratch })?.port, 47131);
  assert.equal(readSavedConfig({ stateDir: scratch })?.autostart, false);

  // A saved `autostart: true` the dir no longer holds (the service moved to the other dir) is no claim either.
  writeSavedConfig({ version: 1, asideProfile: null, frames: 'repl', tailscale: false, autostart: true, port: 47131 }, { stateDir: scratch });
  const saved = mockIO();
  assert.equal(await runConfig({ command: 'config', show: true, yes: false, help: false }, { ...deps, io: saved.io }), 0);
  assert.match(saved.text(), /Autostart:\s+off/);
  const again = mockIO();
  assert.equal(await runConfig({ command: 'config', show: false, yes: true, port: 47132, help: false }, { ...deps, io: again.io }), 0);
  assertUntouched(again.text());
  assert.equal(readSavedConfig({ stateDir: scratch })?.port, 47132);
  assert.equal(readSavedConfig({ stateDir: scratch })?.autostart, false);
});

test('config --autostart from a second state dir is refused before anything is written and says how to move the service (B-090)', async (t) => {
  const { env, scratch, assertUntouched, exec } = await makeForeignService(t);
  const ui = mockIO();

  const code = await runConfig(
    { command: 'config', show: false, yes: true, autostart: true, port: 47131, help: false },
    { ...env, stateDir: scratch, packageRoot: join(env.root, 'pkg'), platform: 'darwin', uid: 501, io: ui.io, exec },
  );

  assert.equal(code, 1, ui.text());
  assertUntouched(ui.text());
  assert.equal(existsSync(configFilePath({ stateDir: scratch })), false, 'nothing saved');
  assert.match(ui.text(), /belongs to another state dir/);
  // The owning dir by its full path, in a command that can be pasted.
  assert.ok(ui.text().includes(`TETHER_HOME="${env.stateDir}" aside-tether config --no-autostart --yes`), ui.text());
  assert.doesNotMatch(ui.text(), /Saved config|Configuration updated/);
});

test('interactive config from a second state dir does not offer autostart (B-090)', async (t) => {
  const { env, scratch, assertUntouched, exec: launchctl } = await makeForeignService(t);
  const exec: ExecFn = async (file, args, opts) => {
    if (file === 'launchctl') return launchctl(file, args, opts);
    throw new Error('not available');
  };
  const ui = mockIO();

  const code = await runConfig(
    { command: 'config', show: false, yes: false, help: false },
    { ...env, stateDir: scratch, packageRoot: join(env.root, 'pkg'), env: {}, platform: 'darwin', uid: 501, io: ui.io, exec },
  );

  assert.equal(code, 0, ui.text());
  assert.ok(ui.prompts.length > 0, 'the other questions are still asked');
  assert.deepEqual(ui.prompts.filter((p) => /macOS login/.test(p)), []);
  assertUntouched(ui.text());
  assert.match(ui.text(), /belongs to another state dir \(~\/\.aside-tether\)/);
  assert.equal(readSavedConfig({ stateDir: scratch })?.autostart, false);
});

test('setup from a second state dir installs without touching the login service of another dir (B-090)', async (t) => {
  const { env, scratch, assertUntouched, exec: launchctl } = await makeForeignService(t);

  // --yes: the default "autostart on" does not apply to a service another dir holds.
  const ui = mockIO();
  const code = await runSetup({ command: 'setup', yes: true, tailscale: false, help: false }, { ...setupDeps(env, launchctl, ui.io), stateDir: scratch });
  assert.equal(code, 0, ui.text());
  assertUntouched(ui.text());
  assert.match(ui.text(), /belongs to another state dir \(~\/\.aside-tether\)/);
  assert.doesNotMatch(ui.text(), /Registered/);
  assert.match(ui.text(), /Manual start selected/);
  assert.equal(readSavedConfig({ stateDir: scratch })?.autostart, false);

  // Interactive: the autostart question is not asked.
  const asked = mockIO();
  assert.equal(await runSetup({ command: 'setup', yes: false, tailscale: false, help: false }, { ...setupDeps(env, launchctl, asked.io), stateDir: scratch }), 0, asked.text());
  assert.deepEqual(asked.prompts.filter((p) => /macOS login/.test(p)), []);
  assertUntouched(asked.text());
  assert.equal(readSavedConfig({ stateDir: scratch })?.autostart, false);
});

test('setup --autostart from a second state dir is refused before anything is installed or written (B-090)', async (t) => {
  const { env, scratch, assertUntouched, exec: launchctl } = await makeForeignService(t);
  const ui = mockIO();
  let installs = 0;

  const code = await runSetup(
    { command: 'setup', yes: true, autostart: true, tailscale: false, help: false },
    {
      ...setupDeps(env, launchctl, ui.io),
      stateDir: scratch,
      installApp: async () => {
        installs++;
        throw new Error('installApp must not run');
      },
    },
  );

  assert.equal(code, 1, ui.text());
  assert.equal(installs, 0);
  assertUntouched(ui.text());
  assert.equal(existsSync(configFilePath({ stateDir: scratch })), false, 'no config saved');
  assert.equal(existsSync(tokenFilePath({ stateDir: scratch })), false, 'no token written');
  assert.ok(ui.text().includes(`TETHER_HOME="${env.stateDir}" aside-tether config --no-autostart --yes`), ui.text());
  assert.doesNotMatch(ui.text(), /Ready!/);
});

test('update from a second state dir does not restart the login service of another dir (B-090)', async (t) => {
  const { env, scratch, assertUntouched, exec } = await makeForeignService(t);
  const appDir = join(scratch, 'app');
  createFakePackage(appDir);
  const ui = mockIO();
  const updateCmds: string[][] = [];

  const code = await runUpdate(
    { yes: true, help: false },
    {
      ...env,
      stateDir: scratch,
      packageRoot: appDir,
      platform: 'darwin',
      uid: 501,
      io: ui.io,
      exec,
      runUpdateCmd: async (cmd, args) => {
        updateCmds.push([cmd, ...args]);
      },
    },
  );

  assert.equal(code, 0, ui.text());
  assert.equal(updateCmds.length, 1, 'the package of this state dir is still updated');
  assertUntouched(ui.text());
  assert.match(ui.text(), /belongs to another state dir \(~\/\.aside-tether\)/);
  assert.doesNotMatch(ui.text(), /Restarted/);
  assert.match(ui.text(), /Update complete/);
});

test('the state dir that owns the login service still rewrites and restarts it: default dir and TETHER_HOME dir (B-090 control)', async (t) => {
  // Default state dir, plist without TETHER_HOME, no config.json: autostart shows on and stays on.
  const main = await makeForeignService(t);
  const mainDeps = { ...main.env, packageRoot: join(main.env.root, 'pkg'), platform: 'darwin' as const, uid: 501, exec: main.exec };
  const show = mockIO();
  assert.equal(await runConfig({ command: 'config', show: true, yes: false, help: false }, { ...mainDeps, io: show.io }), 0);
  assert.match(show.text(), /Autostart:\s+on/);
  assert.doesNotMatch(show.text(), /belongs to another state dir/);
  const ui = mockIO();
  assert.equal(await runConfig({ command: 'config', show: false, yes: true, port: 47131, help: false }, { ...mainDeps, io: ui.io }), 0);
  assert.deepEqual(main.launchctlCalls, [
    ['bootout', `gui/501/${LAUNCHD_LABEL}`],
    ['bootstrap', 'gui/501', main.plist],
  ]);
  assert.match(ui.text(), /Updated & restarted/);
  assert.doesNotMatch(ui.text(), /belongs to another state dir/);
  assert.equal(readSavedConfig({ stateDir: main.env.stateDir })?.autostart, true);
  assert.doesNotMatch(readFileSync(main.plist, 'utf8'), /TETHER_HOME/);

  // No plist at all: a TETHER_HOME dir registers the service, then owns it for config and update.
  const env = makeTempEnv(t);
  const scratch = join(env.root, 'scratch');
  const appDir = join(scratch, 'app');
  createFakePackage(appDir);
  const { exec, launchctlCalls } = makeLifecycleExec();
  const deps = { ...env, stateDir: scratch, packageRoot: appDir, platform: 'darwin' as const, uid: 501, exec };
  const plist = launchdPlistPath({ launchAgentsDir: env.launchAgentsDir });
  const first = mockIO();
  assert.equal(await runConfig({ command: 'config', show: false, yes: true, autostart: true, help: false }, { ...deps, io: first.io }), 0, first.text());
  assert.ok(readFileSync(plist, 'utf8').includes(`<key>TETHER_HOME</key>\n    <string>${scratch}</string>`));
  assert.deepEqual(launchctlCalls.map((c) => c[0]), ['bootout', 'bootstrap']);

  launchctlCalls.length = 0;
  const second = mockIO();
  assert.equal(await runConfig({ command: 'config', show: false, yes: true, port: 47132, help: false }, { ...deps, io: second.io }), 0, second.text());
  assert.deepEqual(launchctlCalls.map((c) => c[0]), ['bootout', 'bootstrap']);
  assert.match(second.text(), /Updated & restarted/);
  assert.equal(readSavedConfig({ stateDir: scratch })?.autostart, true);

  launchctlCalls.length = 0;
  const upd = mockIO();
  assert.equal(await runUpdate({ yes: true, help: false }, { ...deps, io: upd.io, runUpdateCmd: async () => {} }), 0, upd.text());
  assert.deepEqual(launchctlCalls, [['kickstart', '-k', `gui/501/${LAUNCHD_LABEL}`]]);
  assert.match(upd.text(), /Restarted/);
});

test('a login service whose state dir no longer exists can be taken over, never restarted as it is (B-090)', async (t) => {
  const env = makeTempEnv(t);
  const gone = join(env.root, 'gone');
  const scratch = join(env.root, 'scratch');
  const appDir = join(scratch, 'app');
  createFakePackage(appDir);
  const { exec, launchctlCalls, state } = makeLifecycleExec();
  const plist = await installPlistFor(env, gone, exec);
  rmSync(gone, { recursive: true, force: true });
  state.loaded = true;
  launchctlCalls.length = 0;
  const orphan = readFileSync(plist, 'utf8');
  const deps = { ...env, stateDir: scratch, packageRoot: appDir, platform: 'darwin' as const, uid: 501, exec };

  // Nothing but an explicit ask or a setup takes it over: `update` and a plain `config` leave it.
  const upd = mockIO();
  assert.equal(await runUpdate({ yes: true, help: false }, { ...deps, io: upd.io, runUpdateCmd: async () => {} }), 0, upd.text());
  const plain = mockIO();
  assert.equal(await runConfig({ command: 'config', show: false, yes: true, port: 47131, help: false }, { ...deps, io: plain.io }), 0, plain.text());
  assert.deepEqual(launchctlCalls, []);
  assert.equal(readFileSync(plist, 'utf8'), orphan);
  assert.equal(readSavedConfig({ stateDir: scratch })?.autostart, false);

  const ui = mockIO();
  assert.equal(await runConfig({ command: 'config', show: false, yes: true, autostart: true, help: false }, { ...deps, io: ui.io }), 0, ui.text());
  assert.deepEqual(launchctlCalls.map((c) => c[0]), ['bootout', 'bootstrap']);
  assert.ok(readFileSync(plist, 'utf8').includes(`<string>${scratch}</string>`));
  assert.equal(readFileSync(plist, 'utf8').includes(gone), false);
  assert.match(ui.text(), /Updated & restarted/);
  assert.equal(readSavedConfig({ stateDir: scratch })?.autostart, true);
});

test('setup --yes takes over a login service whose state dir no longer exists (B-090)', async (t) => {
  const env = makeTempEnv(t);
  const gone = join(env.root, 'gone');
  const lifecycle = makeLifecycleExec();
  const plist = await installPlistFor(env, gone, lifecycle.exec);
  rmSync(gone, { recursive: true, force: true });
  lifecycle.launchctlCalls.length = 0;
  const ui = mockIO();

  const code = await runSetup({ command: 'setup', yes: true, tailscale: false, help: false }, setupDeps(env, lifecycle.exec, ui.io));

  assert.equal(code, 0, ui.text());
  assert.deepEqual(lifecycle.launchctlCalls.map((c) => c[0]), ['bootout', 'bootstrap']);
  assert.doesNotMatch(readFileSync(plist, 'utf8'), /TETHER_HOME/);
  assert.match(ui.text(), /Registered/);
  assert.equal(readSavedConfig({ stateDir: env.stateDir })?.autostart, true);
});

test('launchd: install and restart leave the plist of another live state dir alone (B-090)', async (t) => {
  const { env, scratch, plist, before, launchctlCalls, exec } = await makeForeignService(t);
  const common = { homeDir: env.homeDir, launchAgentsDir: env.launchAgentsDir, platform: 'darwin' as const, uid: 501, exec };
  const plistFor = (stateDir: string | undefined) => ({
    nodePath: '/opt/homebrew/bin/node',
    entryScript: join(scratch, 'app', 'bin', 'aside-tether.mjs'),
    workingDirectory: join(scratch, 'app'),
    stdoutPath: join(scratch, 'logs', 'bridge.log'),
    stderrPath: join(scratch, 'logs', 'bridge.err.log'),
    stateDir,
    ...common,
  });

  const res = await installLaunchdAgent(plistFor(scratch));
  assert.equal(res.loaded, false);
  assert.equal(res.skipped, true);
  assert.equal(res.warning, undefined);
  assert.equal(readFileSync(plist, 'utf8'), before);
  assert.equal(existsSync(join(scratch, 'logs')), false, 'nothing created');
  assert.deepEqual(launchctlCalls, []);

  const restart = await restartLaunchdAgent({ ...common, stateDir: scratch });
  assert.equal(restart.restarted, false);
  assert.equal(restart.skipped, true);
  assert.deepEqual(launchctlCalls, []);

  // The owner, and a caller that names no state dir (as before), restart it.
  assert.equal((await restartLaunchdAgent({ ...common, stateDir: env.stateDir })).restarted, true);
  assert.equal((await restartLaunchdAgent(common)).restarted, true);
  assert.deepEqual(launchctlCalls, [
    ['kickstart', '-k', `gui/501/${LAUNCHD_LABEL}`],
    ['kickstart', '-k', `gui/501/${LAUNCHD_LABEL}`],
  ]);

  // The reverse: the plist names a TETHER_HOME dir (with characters XML escapes); the default dir, named or not, does not rewrite it.
  rmSync(plist);
  const odd = join(env.root, "o'dd & <dir>");
  mkdirSync(odd, { recursive: true });
  await installPlistFor(env, odd, exec);
  const oddPlist = readFileSync(plist, 'utf8');
  launchctlCalls.length = 0;
  assert.equal((await installLaunchdAgent(plistFor(env.stateDir))).skipped, true);
  assert.equal((await installLaunchdAgent(plistFor(undefined))).skipped, true);
  assert.equal(readFileSync(plist, 'utf8'), oddPlist);
  assert.deepEqual(launchctlCalls, []);
  // Its own dir still rewrites it.
  assert.equal((await installLaunchdAgent({ ...plistFor(odd), stdoutPath: join(odd, 'logs', 'bridge.log'), stderrPath: join(odd, 'logs', 'bridge.err.log') })).loaded, true);

  // Once that dir is gone the plist is nobody's: another dir may write it.
  rmSync(odd, { recursive: true, force: true });
  launchctlCalls.length = 0;
  const taken = await installLaunchdAgent(plistFor(scratch));
  assert.equal(taken.loaded, true);
  assert.notEqual(taken.skipped, true);
  assert.ok(readFileSync(plist, 'utf8').includes(`<string>${scratch}</string>`));
  assert.deepEqual(launchctlCalls.map((c) => c[0]), ['bootout', 'bootstrap']);
});
