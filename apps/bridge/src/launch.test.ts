import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseCli, parseCommand } from './cli.ts';
import { equivalentFlags, runLaunchWizard } from './launch.ts';
import type { ExecFn } from './pairing.ts';
import type { PromptIO } from './prompt-ui.ts';

function tempEnv(t: TestContext): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), 'tether-launch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { TETHER_HOME: dir, TETHER_TOKEN: 't' };
}

function mockIO(answers: { selects?: unknown[]; confirms?: boolean[] } = {}) {
  const prompts: string[] = [];
  const out: string[] = [];
  const selects = [...(answers.selects ?? [])];
  const confirms = [...(answers.confirms ?? [])];
  const io: PromptIO = {
    write: (s) => out.push(s),
    select: async (o) => {
      prompts.push(`select:${o.message}:${o.options.map((x) => String(x.value)).join(',')}`);
      return (selects.length ? selects.shift() : o.options[o.defaultIndex ?? 0]!.value) as never;
    },
    confirm: async (o) => {
      prompts.push(`confirm:${o.message}`);
      return confirms.length ? confirms.shift()! : o.defaultValue;
    },
  };
  return { io, prompts, text: () => out.join('') };
}

const exec = (tailscale: boolean): ExecFn => async (file) => {
  if (file === 'aside') {
    return {
      stdout: JSON.stringify({
        profiles: [
          { profileId: 'p1', label: 'Work', connected: true },
          { profileId: 'p2', label: 'Home', connected: false },
        ],
      }),
      stderr: '',
    };
  }
  if (file === 'tailscale' && tailscale) {
    return { stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'mac.tail.ts.net.' } }), stderr: '' };
  }
  throw new Error('missing');
};

test('-i / --interactive parse as start flags; default start is not interactive', () => {
  assert.equal(parseCli([]).interactive, false);
  assert.equal(parseCli(['-i']).interactive, true);
  assert.equal(parseCli(['--interactive', '--ts']).interactive, true);
  const c = parseCommand(['-i']);
  assert.equal(c.command, 'start');
  assert.equal(c.command === 'start' && c.cli.interactive, true);
});

test('wizard asks profile, frames, video (with WebRTC on a tailnet), HTML mode and Tailscale', async (t) => {
  const ui = mockIO({ selects: ['p2', 'cdp', 'rtc'], confirms: [true, true] });
  const cli = await runLaunchWizard(parseCli(['-i']), {
    env: tempEnv(t),
    io: ui.io,
    preflight: { exec: exec(true), ffmpegHasH264: () => true },
  });
  assert.deepEqual(ui.prompts, [
    'select:Aside profile:p1,p2',
    'select:Frames:repl,cdp',
    'select:Video:h264,jpeg,rtc',
    'confirm:HTML mode (phones can mirror the page as HTML instead of pictures; read-only)?',
    'confirm:Share over Tailscale (`tailscale serve`)?',
  ]);
  assert.deepEqual(cli.env, { TETHER_ASIDE_PROFILE: 'p2', TETHER_FRAMES: 'cdp', TETHER_H264: '1', TETHER_RTC: '1', TETHER_DOM: '1' });
  assert.equal(cli.tailscale, true);
  assert.equal(cli.interactive, true);
  assert.match(ui.text(), /same as: aside-tether start --profile=p2 --frames=cdp --h264 --rtc --dom --ts/);
});

test('wizard skips what flags set, and forces JPEG without ffmpeg and no Tailscale', async (t) => {
  const ui = mockIO();
  const cli = await runLaunchWizard(parseCli(['-i', '--profile=p1', '--frames=repl', '--no-dom']), {
    env: tempEnv(t),
    io: ui.io,
    preflight: { exec: exec(false), ffmpegHasH264: () => false, hasBrew: async () => false },
  });
  assert.deepEqual(ui.prompts, []);
  assert.equal(cli.env.TETHER_H264, '0');
  assert.equal(cli.env.TETHER_RTC, '0');
  assert.equal(cli.env.TETHER_DOM, '0');
  assert.equal(cli.tailscale, false);
  assert.match(ui.text(), /H\.264 and WebRTC won't work without it/);
});

test('equivalentFlags reproduces the launch', () => {
  assert.equal(equivalentFlags(parseCli(['--no-h264', '--no-ts', '--max-fps=30'])), '--no-h264 --max-fps=30 --no-ts');
  assert.equal(equivalentFlags(parseCli(['--dom', '--ts'])), '--dom --ts');
});

test('--dom: off by default, a flag beats the environment', () => {
  assert.deepEqual(parseCli(['--dom']).env, { TETHER_DOM: '1' });
  assert.deepEqual(parseCli(['--no-dom']).env, { TETHER_DOM: '0' });
  assert.deepEqual(parseCli([]).env, {});
});
