import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { fakeRepl, waitFor } from './browser/fake-repl-testkit.ts';
import { CliError, describeVideo, parseCli } from './cli.ts';
import { loadConfig } from './config.ts';

const base = { TETHER_TOKEN: 'test-token' };
const configFor = (argv: string[], env: NodeJS.ProcessEnv = {}) => {
  const cli = parseCli(argv);
  return { cli, cfg: loadConfig({ ...base, ...env, ...cli.env }) };
};

test('defaults: REPL frames and the REPL driver, no H.264', () => {
  const { cfg, cli } = configFor([]);
  assert.equal(cfg.frames, 'repl');
  assert.equal(cfg.driver, 'repl');
  assert.equal(cfg.h264, false);
  assert.equal(cli.tailscale, false);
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
  const on = configFor(['--frames', 'cdp', '--h264', '--ts']);
  assert.equal(on.cfg.frames, 'cdp');
  assert.equal(on.cfg.h264, true);
  assert.equal(on.cli.tailscale, true);
});

test('an empty TETHER_DRIVER means the default', () => {
  assert.equal(configFor([], { TETHER_DRIVER: '' }).cfg.driver, 'repl');
});

test('bad flags fail with the flag name', () => {
  assert.throws(() => parseCli(['--frames=screencast']), (e: Error) => e instanceof CliError && /--frames must be repl\|cdp, got "screencast"/.test(e.message));
  assert.throws(() => parseCli(['--driver=chrome']), /--driver must be repl\|cdp\|auto/);
  assert.throws(() => parseCli(['--max-fps=0']), /--max-fps must be a whole number from 1 to 60/);
  assert.throws(() => parseCli(['--max-fps=24.5']), /--max-fps/);
  assert.throws(() => parseCli(['--frame=cdp']), (e: Error) => e instanceof CliError && /--frame/.test(e.message));
  assert.throws(() => parseCli(['--frames']), CliError);
  assert.throws(() => parseCli(['cdp']), CliError);
  assert.equal(parseCli(['-h']).help, true);
});

test('bad env values still fail in loadConfig', () => {
  assert.throws(() => loadConfig({ ...base, TETHER_FRAMES: 'x' }), /TETHER_FRAMES must be repl\|cdp/);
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

  const repl = configFor(['--frames=repl'], env);
  assert.match(describeVideo(repl.cfg, repl.cli, env).join('\n'), /frames=repl \(flag\): screenshots through `aside mcp`/);

  const auto = configFor([], { TETHER_DRIVER: 'auto' });
  assert.match(describeVideo(auto.cfg, auto.cli, { TETHER_DRIVER: 'auto' }).join('\n'), /warning: driver=auto is deprecated/);

  const raw = configFor(['--driver=cdp', '--frames=cdp']);
  const rawLines = describeVideo(raw.cfg, raw.cli, {}).join('\n');
  assert.match(rawLines, /driver=cdp \(flag\): raw CDP/);
  assert.match(rawLines, /--frames only applies to the repl driver/);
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
  assert.match(run.output(), /Usage: npm start/);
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
  assert.match(out, /video: max 30 fps \(flag\), h264 off \(default\)/);
  assert.match(out, /no DevToolsActivePort at .*no-DevToolsActivePort/);
  assert.match(out, /Allow remote debugging for this browser instance/);
  assert.match(out, /REPL screenshots, next try in 10 s/);
  run.child.kill('SIGTERM');
  await run.exited;
});
