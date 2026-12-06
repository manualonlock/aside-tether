import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fakeRepl, waitFor } from './browser/fake-repl-testkit.ts';
import { CLI_USAGE, CliError, describeVideo, PAIR_USAGE, parseCli, parseCommand } from './cli.ts';
import { loadConfig } from './config.ts';

const base = { TETHER_TOKEN: 'test-token' };
const configFor = (argv: string[], env: NodeJS.ProcessEnv = {}) => {
  const cli = parseCli(argv);
  return { cli, cfg: loadConfig({ ...base, ...env, ...cli.env }) };
};

test('the README opens with an install quick start using the installed CLI', () => {
  const readme = readFileSync(new URL('../../../README.md', import.meta.url), 'utf8');
  const [, install, development] = readme.split(/^## /m);
  assert.match(install ?? '', /^Install\n/);
  assert.match(development ?? '', /^Development\n/);
  const commands = Array.from(install!.matchAll(/```bash\n([\s\S]*?)```/g), ([, code]) => code!.trim().split('\n')).flat();
  assert.equal(commands.shift(), 'npm i -g aside-tether');
  const parsed = commands.map((line) => {
    const [executable, ...args] = line.split(' ');
    assert.equal(executable, 'aside-tether');
    return parseCommand(args).command;
  });
  // On macOS `setup` (autostart: default yes) installs a login service that already runs the bridge, so a
  // `start` right after it exits with "port … is already in use". The block goes from `setup` to `pair`.
  assert.deepEqual(parsed, ['setup', 'pair']);
  const prose = install!.replace(/```[\s\S]*?```/g, '');
  assert.match(prose, /`setup`[^.]*\blogin service\b[^.]*\balready runs the bridge\b/, 'says that setup already started the bridge');
  assert.match(prose, /\bdeclined\b[^.]*`aside-tether start`[^.]*\bforeground\b/, 'says when `start` is the step to run');
});

test('defaults: REPL frames and the REPL driver, H.264 auto-enabled unless --no-h264', () => {
  const { cfg, cli } = configFor([]);
  assert.equal(cfg.frames, 'repl');
  assert.equal(cfg.driver, 'repl');
  assert.equal(cfg.h264, true);
  assert.equal(cli.tailscale, false);
  assert.equal(cli.tailscaleSet, false);
  assert.deepEqual(cli.env, {});
});

test('flags win over the environment, which wins over defaults', () => {
  const env = { TETHER_FRAMES: 'cdp', TETHER_H264: '1', TETHER_MAX_FPS: '60', TETHER_DRIVER: 'auto' };
  assert.equal(configFor([], env).cfg.frames, 'cdp');
  const { cfg } = configFor(['--frames=repl', '--no-h264', '--max-fps', '30', '--driver=repl'], env);
  assert.equal(cfg.frames, 'repl');
  assert.equal(cfg.h264, false);
  assert.equal(cfg.maxFps, 30);
  assert.equal(cfg.driver, 'repl');
  const on = configFor(['--frames', 'cdp', '--h264', '--ts', '--profile=p1', '--port=9000']);
  assert.equal(on.cfg.frames, 'cdp');
  assert.equal(on.cfg.h264, true);
  assert.equal(on.cfg.asideProfile, 'p1');
  assert.equal(on.cfg.port, 9000);
  assert.equal(on.cli.tailscale, true);
  assert.equal(on.cli.tailscaleSet, true);
  const noTs = configFor(['--no-ts']);
  assert.equal(noTs.cli.tailscale, false);
  assert.equal(noTs.cli.tailscaleSet, true);
});

test('an empty TETHER_DRIVER means the default', () => {
  assert.equal(configFor([], { TETHER_DRIVER: '' }).cfg.driver, 'repl');
});

test('bad flags fail with the flag name', () => {
  assert.throws(() => parseCli(['--frames=screencast']), (e: Error) => e instanceof CliError && /--frames must be repl\|cdp, got "screencast"/.test(e.message));
  assert.throws(() => parseCli(['--driver=chrome']), /--driver must be repl\|cdp\|auto/);
  assert.throws(() => parseCli(['--max-fps=0']), /--max-fps must be a whole number from 1 to 60/);
  assert.throws(() => parseCli(['--max-fps=24.5']), /--max-fps/);
  assert.throws(() => parseCli(['--port=0']), /--port must be a whole number from 1 to 65535/);
  assert.throws(() => parseCli(['--port=70000']), /--port/);
  assert.throws(() => parseCli(['--frame=cdp']), (e: Error) => e instanceof CliError && /--frame/.test(e.message));
  assert.throws(() => parseCli(['--frames']), CliError);
  assert.throws(() => parseCli(['cdp']), CliError);
  assert.equal(parseCli(['-h']).help, true);
});

test('bad env values still fail in loadConfig', () => {
  assert.throws(() => loadConfig({ ...base, TETHER_FRAMES: 'x' }), /TETHER_FRAMES must be repl\|cdp/);
});

test('TETHER_PORT that is not a port 1-65535 fails with a clear message; a valid one is used as is', () => {
  for (const v of ['0', '70000', '-1', '65536', 'abc', '8787.9']) {
    assert.throws(() => loadConfig({ ...base, TETHER_PORT: v }), new RegExp(`TETHER_PORT must be a whole number from 1 to 65535, got "${v.replace('.', '\\.')}"`), v);
  }
  assert.equal(loadConfig({ ...base, TETHER_PORT: '19410' }).port, 19410);
  assert.equal(loadConfig({ ...base, TETHER_PORT: '65535' }).port, 65535);
  assert.equal(loadConfig({ ...base, TETHER_PORT: '1' }).port, 1);
  assert.equal(loadConfig({ ...base }).port, 8787);
  assert.equal(loadConfig({ ...base, TETHER_PORT: '' }).port, 8787);
});

test('--rtc: off by default, incompatible with --no-h264, validates host and ports', () => {
  const off = configFor([]);
  assert.equal(off.cfg.rtc, false);
  assert.equal(off.cfg.rtcHost, null);
  assert.equal(off.cfg.rtcPorts, null);
  assert.ok(!describeVideo(off.cfg, off.cli, {}).some((l) => l.includes('rtc')), 'no rtc line when off');

  const on = configFor(['--h264', '--rtc', '--rtc-host=100.101.102.103', '--rtc-ports', '41000-41015']);
  assert.equal(on.cfg.rtc, true);
  assert.equal(on.cfg.rtcHost, '100.101.102.103');
  assert.deepEqual(on.cfg.rtcPorts, [41000, 41015]);
  assert.ok(describeVideo(on.cfg, on.cli, {}).some((l) => l.startsWith('video: rtc on (flag)')));
  assert.equal(configFor(['--rtc']).cfg.rtc, true, 'auto h264 allows --rtc without explicit --h264');
  assert.equal(configFor([], { TETHER_H264: '1', TETHER_RTC: '1' }).cfg.rtc, true);
  assert.equal(configFor(['--no-rtc'], { TETHER_H264: '1', TETHER_RTC: '1' }).cfg.rtc, false);

  assert.throws(() => configFor(['--no-h264', '--rtc']), /TETHER_RTC=1 requires H\.264/);
  for (const host of ['0.0.0.0', '100.1.2', '300.1.2.3', 'tailnet']) assert.throws(() => configFor(['--h264', '--rtc', `--rtc-host=${host}`]), /TETHER_RTC_HOST/);
  for (const ports of ['41000-41000', '80-90', '41000', 'a-b', '60000-70000']) assert.throws(() => configFor(['--h264', '--rtc', `--rtc-ports=${ports}`]), /TETHER_RTC_PORTS/);
});

test('the startup lines name the frame source and where each choice came from', () => {
  const env = { TETHER_FRAMES: 'cdp', TETHER_H264: '1' };
  const { cfg, cli } = configFor(['--max-fps=45'], env);
  const lines = describeVideo(cfg, cli, env).join('\n');
  assert.match(lines, /frames=cdp \(env\): CDP screencast/);
  assert.match(lines, /driver=repl \(default\)/);
  assert.match(lines, /aside:\/\/inspect\/#remote-debugging/);
  assert.match(lines, /max 45 fps \(flag\), h264 on \(env\)/);
  assert.doesNotMatch(lines, /deprecated/);

  const def = configFor([]);
  assert.match(describeVideo(def.cfg, def.cli, {}).join('\n'), /h264 auto \(default\)/);

  const disabled = configFor(['--no-h264']);
  assert.match(describeVideo(disabled.cfg, disabled.cli, {}).join('\n'), /h264 off \(flag\)/);

  const repl = configFor(['--frames=repl'], env);
  assert.match(describeVideo(repl.cfg, repl.cli, env).join('\n'), /frames=repl \(flag\): screenshots through `aside mcp`/);

  const auto = configFor([], { TETHER_DRIVER: 'auto' });
  assert.match(describeVideo(auto.cfg, auto.cli, { TETHER_DRIVER: 'auto' }).join('\n'), /warning: driver=auto is deprecated/);

  const raw = configFor(['--driver=cdp', '--frames=cdp']);
  const rawLines = describeVideo(raw.cfg, raw.cli, {}).join('\n');
  assert.match(rawLines, /driver=cdp \(flag\): raw CDP/);
  assert.match(rawLines, /--frames only applies to the repl driver/);
});

test('parseCommand routes all aside-tether subcommands and flags', () => {
  assert.deepEqual(parseCommand([]), { command: 'help' });
  assert.deepEqual(parseCommand(['--help']), { command: 'help' });
  assert.deepEqual(parseCommand(['-v']), { command: 'version' });

  const setup = parseCommand(['setup', '--yes', '--profile=p1', '--frames=cdp', '--no-ts', '--no-autostart', '--port=8888', '--max-fps=60', '--install-ffmpeg']);
  assert.deepEqual(setup, {
    command: 'setup',
    yes: true,
    profile: 'p1',
    frames: 'cdp',
    tailscale: false,
    autostart: false,
    port: 8888,
    maxFps: 60,
    installFfmpeg: true,
    help: false,
  });

  const start = parseCommand(['start', '--frames=cdp', '--ts']);
  assert.equal(start.command, 'start');
  assert.equal(start.cli.env.TETHER_FRAMES, 'cdp');
  assert.equal(start.cli.tailscale, true);

  // Flag-only invocation maps to `start`.
  const implicitStart = parseCommand(['--frames=repl', '--no-h264']);
  assert.equal(implicitStart.command, 'start');
  assert.equal(implicitStart.cli.env.TETHER_H264, '0');

  assert.deepEqual(parseCommand(['pair', '--copy']), { command: 'pair', copy: true, help: false });
  assert.deepEqual(parseCommand(['config', '--show']), { command: 'config', show: true, yes: false, help: false });
  assert.deepEqual(parseCommand(['config', '--frames=cdp', '-y']), { command: 'config', show: false, yes: true, frames: 'cdp', help: false });
  assert.deepEqual(parseCommand(['update', '--yes']), { command: 'update', yes: true, help: false });
  assert.deepEqual(parseCommand(['uninstall', '-y']), { command: 'uninstall', yes: true, help: false });

  assert.throws(() => parseCommand(['bogus']), (e: Error) => e instanceof CliError && /Unknown command: "bogus"/.test(e.message));
  assert.throws(() => parseCommand(['setup', '--frames=invalid']), CliError);
  assert.throws(() => parseCommand(['pair', '--bogus']), CliError);
});

test('pair takes --port=N, validated like the --port of start (G-013)', () => {
  assert.deepEqual(parseCommand(['pair', '--port=47141', '--copy']), { command: 'pair', copy: true, port: 47141, help: false });
  assert.deepEqual(parseCommand(['pair', '--port', '47141']), { command: 'pair', copy: false, port: 47141, help: false });
  // No --port: no `port` key, so the saved/TETHER_PORT port keeps applying.
  assert.deepEqual(parseCommand(['pair']), { command: 'pair', copy: false, help: false });

  for (const bad of ['0', '65536', 'abc', '8787.5', '']) {
    const sameError = (e: Error) =>
      e instanceof CliError && e.message === `--port must be a whole number from 1 to 65535, got "${bad}"`;
    assert.throws(() => parseCommand(['pair', `--port=${bad}`]), sameError, `pair --port=${bad}`);
    assert.throws(() => parseCommand(['start', `--port=${bad}`]), sameError, `start --port=${bad}`);
  }
});

test('the help lists --port for pair (G-013)', () => {
  assert.match(CLI_USAGE, /^  pair  .*--port=N/m);
  assert.match(PAIR_USAGE, /^Usage: aside-tether pair \[--copy\] \[--port=N\]$/m);
  assert.match(PAIR_USAGE, /^  --port=N .*start --port=N/m);
  assert.match(PAIR_USAGE, /^  --copy /m);
});

const main = join(import.meta.dirname, 'main.ts');

function runMain(args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [main, ...args], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  return { child, output: () => out, exited };
}

test('main: a bad flag exits 2 with the reason and the usage', async () => {
  const run = runMain(['--frames=gpu'], { TETHER_TOKEN: 'test-token' });
  assert.equal(await run.exited, 2);
  assert.match(run.output(), /--frames must be repl\|cdp, got "gpu"/);
  assert.match(run.output(), /Usage: aside-tether start/);
});

test('main: --help prints the usage and exits 0', async () => {
  const run = runMain(['--help'], { TETHER_TOKEN: 'test-token' });
  assert.equal(await run.exited, 0);
  assert.match(run.output(), /--frames=repl\|cdp/);
});

test('main: --frames=cdp logs the frame source and why CDP is not connected, REPL still serves', async (t) => {
  const fake = fakeRepl();
  t.after(() => fake.cleanup());
  const run = runMain(['--frames=cdp', '--max-fps=30'], {
    TETHER_HOME: fake.dir,
    TETHER_TOKEN: 'test-token',
    TETHER_HOST: '127.0.0.1',
    TETHER_PORT: String(18900 + Math.floor(Math.random() * 90)),
    TETHER_ASIDE_BIN: fake.asideBin,
    TETHER_ASIDE_HOME: fake.dir,
    TETHER_ASIDE_PROFILE: 'p1',
    TETHER_FRAMES: 'repl',
    TETHER_CDP_PORT_FILE: join(fake.dir, 'no-DevToolsActivePort'),
    TETHER_CDP_URL: 'http://127.0.0.1:9', // nothing listens: connection refused
  });
  t.after(() => run.child.kill('SIGKILL'));
  await waitFor(t, () => /remote debugging looks off/.test(run.output()) && /driver: repl/.test(run.output()), `startup log:\n${run.output()}`, 10_000);
  const out = run.output();
  assert.match(out, /video: frames=cdp \(flag\): CDP screencast/);
  assert.match(out, /video: max 30 fps \(flag\), h264 auto \(default\)/);
  assert.match(out, /no DevToolsActivePort at .*no-DevToolsActivePort/);
  assert.match(out, /Allow remote debugging for this browser instance/);
  assert.match(out, /REPL screenshots, next try in 10 s/);
  run.child.kill('SIGTERM');
  await run.exited;
});

test('the launcher refuses Node < 24 with one line, before it imports anything that needs Node 24 (B-048)', () => {
  // Preload: pose as Node 22.12, where `node:sqlite` (imported by the bridge) does not exist.
  const preload = `data:text/javascript,${encodeURIComponent(`
    import { registerHooks } from 'node:module';
    Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '22.12.0' } });
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === 'node:sqlite') {
          throw Object.assign(new Error('No such built-in module: node:sqlite'), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' });
        }
        return nextResolve(specifier, context);
      },
    });
  `)}`;
  const bin = fileURLToPath(new URL('../../../bin/aside-tether.mjs', import.meta.url));
  for (const args of [['--version'], ['--help'], ['setup', '--help']]) {
    const run = spawnSync(process.execPath, ['--import', preload, bin, ...args], {
      env: { PATH: process.env.PATH, TETHER_HOME: join(tmpdir(), 'tether-no-such-home') },
      encoding: 'utf8',
      timeout: 10_000,
      killSignal: 'SIGKILL',
    });
    assert.ifError(run.error);
    assert.equal(run.stderr, 'aside-tether: requires Node.js >= 24 (you have 22.12.0)\n', args.join(' '));
    assert.equal(run.stdout, '', args.join(' '));
    assert.equal(run.status, 1, args.join(' '));
  }
});
