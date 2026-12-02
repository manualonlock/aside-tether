import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Viewport } from '@aside-tether/protocol';
import type { CdpFrames } from './cdp-frames.ts';
import { fakeRepl, waitFor } from './fake-repl-testkit.ts';
import { ReplDriver, captureDpr } from './repl-driver.ts';

// B-003: the REPL driver takes its frames at the phone's dpr (Sharp 2x, Fast 1.3x). The fake's
// laptop screen is 2x, as the real one: a plain screenshot() is always css size x 2.
const sharp: Viewport = { width: 390, height: 780, dpr: 2, mobile: true };
const fast: Viewport = { ...sharp, dpr: 1.3 };
const SCALED_LOG = /^repl: .*scale/;

type Shot = { label: string; css: string; px: string | undefined };

function setup(t: TestContext, opts: { frames?: CdpFrames } = {}) {
  const fake = fakeRepl();
  const logs: string[] = [];
  const driver = new ReplDriver({ asideBin: fake.asideBin, profile: null, maxFps: 15, log: (m) => logs.push(m), ...opts });
  const shots: Shot[] = [];
  // The fake's picture says "<tab> <css size>" and, for a scaled capture, " <pixel size>".
  driver.on('frame', (f) => {
    const [, css, px] = f.data.toString().split(' ');
    shots.push({ label: `${f.viewport.width}x${f.viewport.height}`, css: css!, px });
  });
  t.after(async () => {
    await driver.close();
    fake.cleanup();
  });
  /** The fake reads a control at its next call. */
  const arm = async (cmd: 'fail-capture' | 'no-cdp') => {
    fake.capture(cmd);
    await driver.listTabs();
  };
  const captures = () => fake.lines().filter((l) => l.startsWith('capture a '));
  return { fake, driver, shots, logs, arm, captures };
}

test('B-003 M1 Sharp and Fast differ: 390x780 at dpr 2 is captured at 780x1560, at dpr 1.3 at 507x1014; the frame keeps its css size', { timeout: 8000 }, async (t) => {
  const { fake, driver, shots } = setup(t);
  await driver.connect();
  await driver.startStream({ tabId: 'a', viewport: sharp, quality: 60, maxFps: 15 });
  driver.setFrameDemand(true);
  await waitFor(t, () => shots.length >= 2, 'Sharp frames', 3000);
  driver.setFrameDemand(false);
  assert.ok(fake.count('capture a 390x780 scale=1 jpeg q60') >= 2, `the capture is asked at the screen's own scale: ${fake.lines().filter((l) => l.startsWith('capture')).join(' | ')}`);
  for (const s of shots) assert.deepEqual(s, { label: '390x780', css: '390x780', px: '780x1560' });

  await driver.stopStream();
  shots.length = 0;
  await driver.startStream({ tabId: 'a', viewport: fast, quality: 60, maxFps: 15 });
  driver.setFrameDemand(true);
  await waitFor(t, () => shots.length >= 2, 'Fast frames', 3000);
  driver.setFrameDemand(false);
  assert.ok(fake.count('capture a 390x780 scale=0.65 jpeg q60') >= 2, 'the capture is asked at 1.3 / 2');
  for (const s of shots) assert.deepEqual(s, { label: '390x780', css: '390x780', px: '507x1014' });
});

test('B-003 M3 a Sharp to Fast tap (same css size, new dpr) changes the size of the next frames without attaching the tab again', { timeout: 8000 }, async (t) => {
  const { fake, driver, shots } = setup(t);
  await driver.connect();
  await driver.startStream({ tabId: 'a', viewport: sharp, quality: 60, maxFps: 15 });
  driver.setFrameDemand(true);
  await waitFor(t, () => shots.length > 0, 'first Sharp frame', 3000);
  // A Sharp capture is in flight when the phone asks for Fast: it is not sent as a Fast frame.
  fake.command('slow-shot');
  await waitFor(t, () => fake.count('slow shot 390x780') === 1, 'a capture at 2x is in flight', 3000);
  const before = shots.length;
  await driver.updateViewport(fast);
  const after = shots.length;
  await waitFor(t, () => shots.length >= after + 3, 'Fast frames', 3000);
  assert.ok(after - before <= 1, 'frames do not pile up during the switch');
  for (const s of shots.slice(after)) assert.deepEqual(s, { label: '390x780', css: '390x780', px: '507x1014' }, 'every frame after the switch is a Fast one');
  assert.equal(shots.slice(0, before).every((s) => s.px === '780x1560'), true, 'Sharp frames before it');

  // And back: Sharp again, on the same attach.
  const mark = shots.length;
  await driver.updateViewport(sharp);
  const resumed = shots.length;
  await waitFor(t, () => shots.length >= resumed + 2, 'Sharp frames again', 3000);
  driver.setFrameDemand(false);
  for (const s of shots.slice(resumed)) assert.equal(s.px, '780x1560');
  assert.ok(resumed - mark <= 1);
  assert.equal(fake.count('call Attach tab for Aside Tether'), 1, 'the tab is not attached again');
  assert.equal(fake.count('reload a'), 0);
});

test('B-003 M2 an Aside without the private channel: frames flow from the plain screenshot, as before', { timeout: 8000 }, async (t) => {
  const { fake, driver, shots, logs, arm, captures } = setup(t);
  await driver.connect();
  await arm('no-cdp');
  await driver.startStream({ tabId: 'a', viewport: fast, quality: 60, maxFps: 15 });
  driver.setFrameDemand(true);
  await waitFor(t, () => shots.length >= 3, 'frames', 3000);
  driver.setFrameDemand(false);
  for (const s of shots) assert.deepEqual(s, { label: '390x780', css: '390x780', px: undefined }, 'the plain screenshot (the screen\'s own scale)');
  assert.deepEqual(captures(), []);
  assert.ok(fake.count('picture a') >= 3);
  assert.deepEqual(logs.filter((l) => SCALED_LOG.test(l)), [], 'nothing to report: it is not a failure');
});

test('B-003 M2 a scaled capture the tab refuses: that frame comes from the plain screenshot, it is logged once, and the stream goes on', { timeout: 10000 }, async (t) => {
  const { fake, driver, shots, logs, arm } = setup(t);
  const lost: string[] = [];
  const stalled: boolean[] = [];
  driver.on('streamLost', (id) => lost.push(id));
  driver.on('stalled', (_id, reloaded) => stalled.push(reloaded));
  await driver.connect();
  await driver.startStream({ tabId: 'a', viewport: fast, quality: 60, maxFps: 15 });
  driver.setFrameDemand(true);
  await waitFor(t, () => shots.length > 0, 'first frame', 3000);
  for (let round = 1; round <= 2; round++) {
    await arm('fail-capture');
    await waitFor(t, () => fake.count('capture refused a') === round, 'the capture is refused', 3000);
    await waitFor(t, () => shots.filter((s) => s.px === undefined).length === round, 'that frame is the plain screenshot', 3000);
    const n = shots.length;
    await waitFor(t, () => shots.length >= n + 2, 'frames go on', 3000);
    assert.equal(shots.at(-1)!.px, '507x1014', 'the next frames are scaled again');
  }
  driver.setFrameDemand(false);
  const told = logs.filter((l) => SCALED_LOG.test(l));
  assert.equal(told.length, 1, `logged once: ${JSON.stringify(logs)}`);
  assert.match(told[0]!, /synthetic refusal/);
  assert.deepEqual(lost, []);
  assert.deepEqual(stalled, []);
  assert.equal(fake.count('reload a'), 0);
});

test('B-003 M2 a scaled capture that times out is a tab that does not draw, as before: reloaded once, no second screenshot for it', { timeout: 10000 }, async (t) => {
  const { fake, driver, shots, logs } = setup(t);
  const stalled: boolean[] = [];
  driver.on('stalled', (_id, reloaded) => stalled.push(reloaded));
  await driver.connect();
  await driver.startStream({ tabId: 'a', viewport: sharp, quality: 60, maxFps: 15 });
  driver.setFrameDemand(true);
  await waitFor(t, () => shots.length > 0, 'first frame', 3000);
  fake.command('timeout-shot');
  await waitFor(t, () => stalled.length > 0, 'the stalled tab is reloaded', 3000);
  const n = shots.length;
  await waitFor(t, () => shots.length >= n + 2, 'frames come again', 3000);
  driver.setFrameDemand(false);
  assert.deepEqual(stalled, [true]);
  assert.equal(fake.count('reload a'), 1);
  assert.ok(shots.every((s) => s.px === '780x1560'), 'no frame from a plain retry');
  assert.deepEqual(logs.filter((l) => SCALED_LOG.test(l)), []);
});

test('B-003 M4 a page that has not committed its navigation is not captured (scaled or plain) until it commits', { timeout: 15000 }, async (t) => {
  const { fake, driver, shots, captures } = setup(t);
  await driver.connect();
  await driver.startStream({ tabId: 'a', viewport: fast, quality: 60, maxFps: 15 });
  driver.setFrameDemand(true);
  await waitFor(t, () => shots.length > 0, 'first frame', 3000);
  fake.command('nav-uncommitted');
  await driver.listTabs();
  await driver.navigate('goto', 'https://silent.test/');
  // The one capture that is tried is given up after a second; then none is asked for.
  await sleep(1600);
  const calls = fake.count('call Frame');
  const asked = captures().length;
  const pictures = fake.count('picture a');
  const got = shots.length;
  await waitFor(t, () => fake.count('call Frame') >= calls + 4, 'frame calls go on (page state, dialogs)', 3000);
  assert.equal(captures().length, asked, 'no capture is asked of the uncommitted page');
  assert.equal(fake.count('picture a'), pictures);
  assert.equal(shots.length, got);
  fake.command('nav-commit');
  await waitFor(t, () => shots.length >= got + 2, 'frames come again after the commit', 3000);
  driver.setFrameDemand(false);
  assert.deepEqual(shots.at(-1), { label: '390x780', css: '390x780', px: '507x1014' });
});

test('B-003 M1 desktop mode: Sharp and Fast differ too, and Sharp stays under the pixel cap', { timeout: 8000 }, async (t) => {
  const { fake, driver, shots } = setup(t);
  await driver.connect();
  await driver.startStream({ tabId: 'a', viewport: { ...sharp, mobile: false, desktop: true }, quality: 60, maxFps: 15 });
  driver.setFrameDemand(true);
  await waitFor(t, () => shots.length > 0, 'first desktop frame', 3000);
  // 1520x1008 at 2x would be 6.1 MP: cut to 2.8 MP (1.351x).
  assert.deepEqual(shots[0], { label: '1520x1008', css: '1520x1008', px: '2054x1362' });
  assert.ok(2054 * 1362 <= 2_800_000);
  await driver.updateViewport({ ...fast, mobile: false, desktop: true });
  const n = shots.length;
  await waitFor(t, () => shots.length >= n + 2, 'Fast desktop frames', 3000);
  driver.setFrameDemand(false);
  assert.deepEqual(shots.at(-1), { label: '1520x1008', css: '1520x1008', px: '1976x1310' });
  assert.equal(fake.count('viewport a 390x780'), 0, 'the tab keeps its laptop size');
});

test('B-003 M1 beside a screencast the keep-alive screenshot is taken at the cast\'s scale', { timeout: 8000 }, async (t) => {
  // A screencast that never sends a frame: the REPL shoots once a second.
  let target: string | null = null;
  const cast = { showing: (id: string) => id === target, onFrame: () => () => {}, follow: async (id: string) => void (target = id), rearm: async () => {}, stop: async () => void (target = null), setMobileUa: async () => {} };
  const { fake, driver, shots } = setup(t, { frames: cast as unknown as CdpFrames });
  await driver.connect();
  await driver.startStream({ tabId: 'a', viewport: fast, quality: 60, maxFps: 15 });
  driver.setFrameDemand(true);
  await waitFor(t, () => shots.length > 0, 'a keep-alive screenshot', 6000);
  driver.setFrameDemand(false);
  assert.deepEqual(shots[0], { label: '390x780', css: '390x780', px: '507x1014' });
  assert.ok(fake.count('capture a 390x780 scale=0.65 jpeg q60') >= 1);
});

test('B-003 M1 captureDpr: the phone\'s dpr, between 1 and 3, cut to 2.8 MP a frame; none given means the plain screenshot', () => {
  const phone = { width: 390, height: 780 };
  assert.equal(captureDpr(phone, 2), 2);
  assert.equal(captureDpr(phone, 1.3), 1.3);
  assert.equal(captureDpr(phone, 1), 1);
  // 1170x2340 = 2.74 MP: the largest a phone of this size can ask for (measured live: 430 KB, 6.6 fps).
  assert.equal(captureDpr(phone, 3), 3);
  assert.equal(captureDpr(phone, 4), 3);
  assert.equal(captureDpr(phone, 0.5), 1);
  assert.equal(captureDpr({ width: 844, height: 390 }, 2), 2, 'a phone held sideways is not cut');
  // A tablet: 1024x768 at 2x is 3.1 MP.
  assert.equal(captureDpr({ width: 1024, height: 768 }, 2), 1.886);
  assert.ok(1024 * 768 * 1.886 ** 2 <= 2_800_000 && 1024 * 768 * 1.887 ** 2 > 2_800_000, 'cut down to the limit, not over it');
  assert.equal(captureDpr({ width: 1520, height: 1008 }, 2), 1.351);
  assert.equal(captureDpr({ width: 1520, height: 1008 }, 1.3), 1.3);
  // Never under the css size, however large the window is.
  assert.equal(captureDpr({ width: 2560, height: 1440 }, 2), 1);
  for (const none of [undefined, 0, NaN, -1, Infinity]) assert.equal(captureDpr(phone, none), 0);
  assert.equal(captureDpr({ width: 0, height: 780 }, 2), 0);
});
