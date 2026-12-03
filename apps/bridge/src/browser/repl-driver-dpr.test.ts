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

function setup(t: TestContext, opts: { frames?: CdpFrames; captureBackoffMs?: number } = {}) {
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
  const arm = async (cmd: 'fail-capture' | 'no-cdp' | 'hang-capture' | 'hang-capture-off') => {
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

test('B-003 M2 a scaled capture the tab refuses: frames come from the plain screenshot for the back-off without asking again, it is logged once, and the stream goes on', { timeout: 20000 }, async (t) => {
  const { fake, driver, shots, logs, arm, captures } = setup(t, { captureBackoffMs: 1500 });
  const lost: string[] = [];
  const stalled: boolean[] = [];
  driver.on('streamLost', (id) => lost.push(id));
  driver.on('stalled', (_id, reloaded) => stalled.push(reloaded));
  await driver.connect();
  await driver.startStream({ tabId: 'a', viewport: fast, quality: 60, maxFps: 15 });
  driver.setFrameDemand(true);
  await waitFor(t, () => shots.length > 0, 'first frame', 3000);
  for (let round = 1; round <= 2; round++) {
    const start = shots.length;
    await arm('fail-capture');
    await waitFor(t, () => fake.count('capture refused a') === round, 'the capture is refused', 3000);
    // The refused frame and the ones after it are plain: the channel is not asked with every frame.
    const asked = captures().length;
    await waitFor(t, () => shots.slice(start).filter((s) => s.px === undefined).length >= 3, 'plain frames during the back-off', 2500);
    assert.equal(captures().length, asked, 'no scaled capture is asked during the back-off');
    assert.equal(fake.count('capture refused a'), round);
    // The back-off over, the channel answers: scaled frames again.
    await waitFor(t, () => shots.at(-1)!.px === '507x1014', 'scaled frames come back', 4000);
    const n = shots.length;
    await waitFor(t, () => shots.length >= n + 2, 'scaled frames go on', 3000);
    for (const s of shots.slice(n)) assert.equal(s.px, '507x1014');
  }
  driver.setFrameDemand(false);
  for (const s of shots) assert.equal(s.css, '390x780');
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

test('B-003 R2 a scaled capture that never answers: frames flow from the plain screenshot, the tab is not reloaded, it is logged once', { timeout: 12000 }, async (t) => {
  const { fake, driver, shots, logs, arm } = setup(t);
  const lost: string[] = [];
  const stalled: boolean[] = [];
  driver.on('streamLost', (id) => lost.push(id));
  driver.on('stalled', (_id, reloaded) => stalled.push(reloaded));
  await driver.connect();
  await driver.startStream({ tabId: 'a', viewport: fast, quality: 60, maxFps: 15 });
  driver.setFrameDemand(true);
  await waitFor(t, () => shots.length > 0, 'first frame', 3000);
  assert.equal(shots[0]!.px, '507x1014');
  await arm('hang-capture');
  await waitFor(t, () => fake.count('capture hung a') === 1, 'a capture is asked and not answered', 3000);
  const n = shots.length;
  // Well inside the 3.5 s after which a screenshot counts as a tab that does not draw.
  await waitFor(t, () => shots.length >= n + 5, 'frames go on', 2500);
  driver.setFrameDemand(false);
  for (const s of shots.slice(n)) assert.deepEqual(s, { label: '390x780', css: '390x780', px: undefined }, 'the plain screenshot');
  assert.equal(fake.count('capture hung a'), 1, 'the following frames do not wait for a scaled capture again');
  assert.equal(fake.count('reload a'), 0, 'the tab is not reloaded');
  assert.deepEqual(stalled, []);
  assert.deepEqual(lost, []);
  const told = logs.filter((l) => SCALED_LOG.test(l));
  assert.equal(told.length, 1, `logged once: ${JSON.stringify(logs)}`);
  assert.match(told[0]!, /no answer/);
});

test('B-003 R2 after a capture that did not answer, the scaled capture is tried again when the back-off is over, and used again once it answers', { timeout: 15000 }, async (t) => {
  const { fake, driver, shots, logs, arm } = setup(t, { captureBackoffMs: 1500 });
  const stalled: boolean[] = [];
  driver.on('stalled', (_id, reloaded) => stalled.push(reloaded));
  await driver.connect();
  await driver.startStream({ tabId: 'a', viewport: fast, quality: 60, maxFps: 15 });
  driver.setFrameDemand(true);
  await waitFor(t, () => shots.length > 0, 'first frame', 3000);
  await arm('hang-capture');
  await waitFor(t, () => fake.count('capture hung a') === 1, 'a capture is asked and not answered', 3000);
  let n = shots.length;
  await waitFor(t, () => shots.length >= n + 3, 'plain frames during the back-off', 2500);
  assert.equal(fake.count('capture hung a'), 1, 'no scaled capture is asked during the back-off');
  // Still hung when the back-off is over: one more try, and plain frames again.
  await waitFor(t, () => fake.count('capture hung a') === 2, 'the scaled capture is tried again', 4000);
  n = shots.length;
  await waitFor(t, () => shots.length >= n + 3, 'plain frames again', 2500);
  assert.ok(shots.slice(n).every((s) => s.px === undefined));
  // The channel answers again: the next try brings the scaled frames back.
  await arm('hang-capture-off');
  await waitFor(t, () => shots.at(-1)!.px === '507x1014', 'scaled frames come back', 4000);
  n = shots.length;
  await waitFor(t, () => shots.length >= n + 3, 'scaled frames go on', 3000);
  driver.setFrameDemand(false);
  for (const s of shots.slice(n)) assert.equal(s.px, '507x1014');
  assert.equal(fake.count('capture hung a'), 2);
  assert.equal(fake.count('reload a'), 0);
  assert.deepEqual(stalled, []);
  assert.equal(logs.filter((l) => SCALED_LOG.test(l)).length, 1, 'logged once');
});

test('B-003 R2 a tab that really does not draw (the plain screenshot times out too) is still reloaded once', { timeout: 12000 }, async (t) => {
  const { fake, driver, shots, arm } = setup(t);
  const stalled: boolean[] = [];
  driver.on('stalled', (_id, reloaded) => stalled.push(reloaded));
  await driver.connect();
  await driver.startStream({ tabId: 'a', viewport: fast, quality: 60, maxFps: 15 });
  driver.setFrameDemand(true);
  await waitFor(t, () => shots.length > 0, 'first frame', 3000);
  // Both armed while no frame is taken: the scaled capture hangs, then the plain screenshot times out.
  driver.setFrameDemand(false);
  await arm('hang-capture');
  fake.command('timeout-shot');
  await driver.listTabs();
  const n = shots.length;
  driver.setFrameDemand(true);
  await waitFor(t, () => stalled.length > 0, 'the stalled tab is reloaded', 4000);
  await waitFor(t, () => shots.length >= n + 2, 'frames come again', 4000);
  driver.setFrameDemand(false);
  assert.deepEqual(stalled, [true]);
  assert.equal(fake.count('reload a'), 1);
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
  // Nor a plain screenshot in place of the scaled capture that got no answer.
  assert.equal(fake.count('shot unanswered a'), 0);
  assert.equal(fake.count('picture a'), pictures);
  assert.equal(shots.length, got);
  fake.command('nav-commit');
  await waitFor(t, () => shots.length >= got + 2, 'frames come again after the commit', 3000);
  driver.setFrameDemand(false);
  assert.deepEqual(shots.at(-1), { label: '390x780', css: '390x780', px: '507x1014' });
});

test('B-003 R1 desktop mode: Sharp is the screen\'s own scale as before (no pixel cap), Fast is 1.3x, and nothing is drawn above the screen\'s scale', { timeout: 10000 }, async (t) => {
  const { fake, driver, shots, captures } = setup(t);
  const desktop = { mobile: false, desktop: true };
  await driver.connect();
  await driver.startStream({ tabId: 'a', viewport: { ...sharp, ...desktop }, quality: 60, maxFps: 15 });
  driver.setFrameDemand(true);
  await waitFor(t, () => shots.length > 0, 'first desktop frame', 3000);
  // 1520x1008 on the 2x screen: 3040x2016 (6.1 MP), what the plain screenshot gave before.
  assert.deepEqual(shots[0], { label: '1520x1008', css: '1520x1008', px: '3040x2016' });
  assert.ok(fake.count('capture a 1520x1008 scale=1 jpeg q60') >= 1);
  await driver.updateViewport({ ...fast, ...desktop });
  let n = shots.length;
  await waitFor(t, () => shots.length >= n + 2, 'Fast desktop frames', 3000);
  assert.deepEqual(shots.at(-1), { label: '1520x1008', css: '1520x1008', px: '1976x1310' });
  // A phone that asks for more than the screen has (3x on the 2x screen) gets the screen's scale,
  // not a larger drawing of the page.
  await driver.updateViewport({ ...sharp, dpr: 3, ...desktop });
  n = shots.length;
  await waitFor(t, () => shots.length >= n + 2, 'frames at the screen\'s scale', 3000);
  driver.setFrameDemand(false);
  assert.deepEqual(shots.at(-1), { label: '1520x1008', css: '1520x1008', px: '3040x2016' });
  const scales = captures().map((l) => Number(/ scale=(\S+)/.exec(l)![1]));
  assert.ok(scales.length >= 5 && scales.every((x) => x > 0 && x <= 1), `no desktop capture above the screen's scale: ${[...new Set(scales)].join(', ')}`);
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

test('B-003 R1 captureDpr: the phone\'s dpr; up to 2x is never cut, above it 2.8 MP a frame (never under 2x); desktop mode has no pixel limit', () => {
  const phone = { width: 390, height: 780 };
  assert.equal(captureDpr(phone, 2), 2);
  assert.equal(captureDpr(phone, 1.3), 1.3);
  assert.equal(captureDpr(phone, 1), 1);
  // 1170x2340 = 2.74 MP: the largest a phone of this size can ask for (measured live: 430 KB, 6.6 fps).
  assert.equal(captureDpr(phone, 3), 3);
  assert.equal(captureDpr(phone, 4), 3);
  assert.equal(captureDpr(phone, 0.5), 1);
  assert.equal(captureDpr({ width: 844, height: 390 }, 2), 2, 'a phone held sideways is not cut');
  // Sharp (2x) is what the plain screenshot gave before: never cut, whatever the size of the page.
  assert.equal(captureDpr({ width: 1024, height: 768 }, 2), 2, 'a tablet: 3.1 MP at 2x');
  assert.equal(captureDpr({ width: 1024, height: 768 }, 1.3), 1.3);
  assert.equal(captureDpr({ width: 1520, height: 1008 }, 2), 2);
  assert.equal(captureDpr({ width: 1520, height: 1008 }, 1.3), 1.3);
  assert.equal(captureDpr({ width: 2560, height: 1440 }, 2), 2);
  // Above 2x the pixel limit holds, down to 2x and no further.
  assert.equal(captureDpr({ width: 600, height: 900 }, 3), 2.277);
  assert.ok(600 * 900 * 2.277 ** 2 <= 2_800_000 && 600 * 900 * 2.278 ** 2 > 2_800_000, 'cut down to the limit, not over it');
  assert.equal(captureDpr({ width: 600, height: 900 }, 2.2), 2.2);
  assert.equal(captureDpr({ width: 1024, height: 768 }, 3), 2);
  assert.equal(captureDpr({ width: 1024, height: 768 }, 2.5), 2);
  assert.equal(captureDpr({ width: 1520, height: 1008 }, 3), 2);
  assert.equal(captureDpr({ width: 1520, height: 1008 }, 4), 2);
  // Desktop mode: no pixel limit (the capture itself never goes above the screen's own scale).
  assert.equal(captureDpr({ width: 1520, height: 1008 }, 2, true), 2);
  assert.equal(captureDpr({ width: 1520, height: 1008 }, 1.3, true), 1.3);
  assert.equal(captureDpr({ width: 1728, height: 1117 }, 2, true), 2, 'a full-screen 16" window: 7.7 MP at 2x, as before');
  assert.equal(captureDpr({ width: 2560, height: 1440 }, 2, true), 2);
  assert.equal(captureDpr({ width: 1520, height: 1008 }, 3, true), 3);
  assert.equal(captureDpr({ width: 1520, height: 1008 }, 4, true), 3);
  assert.equal(captureDpr({ width: 1520, height: 1008 }, 0.5, true), 1);
  for (const none of [undefined, 0, NaN, -1, Infinity]) {
    assert.equal(captureDpr(phone, none), 0);
    assert.equal(captureDpr(phone, none, true), 0);
  }
  assert.equal(captureDpr({ width: 0, height: 780 }, 2), 0);
});
