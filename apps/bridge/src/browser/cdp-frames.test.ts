import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { browserWsFromPortFile } from './cdp-client.ts';
import { CdpFrames, type CastFrame } from './cdp-frames.ts';
import { fakeRepl, viewport, waitFor } from './fake-repl-testkit.ts';
import { ReplDriver } from './repl-driver.ts';

/** A browser-level CDP connection: records calls, plays screencast frames. */
class FakeLink extends EventEmitter {
  calls: string[] = [];
  closed = false;
  private sessions = 0;
  /** Set: Input.* commands wait here until released (a page whose main thread is busy). */
  held: (() => void)[] | null = null;
  async send(method: string, params: { targetId?: string; maxWidth?: number; maxHeight?: number; everyNthFrame?: number; type?: string; deltaY?: number; enabled?: boolean; userAgent?: string } = {}, sessionId?: string): Promise<any> {
    const detail =
      method === 'Page.startScreencast' ? ` ${params.maxWidth}x${params.maxHeight}/${params.everyNthFrame}`
      : method === 'Emulation.setFocusEmulationEnabled' ? ` ${params.enabled ? 'on' : 'off'}`
      : method === 'Emulation.setUserAgentOverride' ? ` ${params.userAgent ? 'mobile' : 'reset'}`
      : method === 'Target.attachToTarget' ? ` ${params.targetId}`
      : params.type === 'mouseWheel' ? ` wheel ${params.deltaY}`
      : '';
    if (method !== 'Page.screencastFrameAck') this.calls.push(`${method}${detail}${sessionId ? ` @${sessionId}` : ''}`);
    if (method.startsWith('Input.') && this.held) await new Promise<void>((r) => this.held!.push(r));
    if (method === 'Target.attachToTarget') return { sessionId: `S${++this.sessions}` };
    return {};
  }
  close(): void {
    this.closed = true;
  }
  frame(sessionId: string, width: number, height: number, data = 'jpeg'): void {
    this.emit('event', 'Page.screencastFrame', { sessionId: 7, data: Buffer.from(data).toString('base64'), metadata: { deviceWidth: width, deviceHeight: height, timestamp: 1_700_000_000 } }, sessionId);
  }
  /** Chromium says the cast page was shown or hidden. */
  visibility(sessionId: string, visible: boolean): void {
    this.emit('event', 'Page.screencastVisibilityChanged', { visible }, sessionId);
  }
  lose(): void {
    this.emit('close', new Error('CDP socket closed'));
  }
}

const opts = { width: 390, height: 700, dpr: 2, quality: 60, maxFps: 30 };

function frames(t: TestContext, connect?: () => Promise<FakeLink>) {
  const links: FakeLink[] = [];
  const log: string[] = [];
  const f = new CdpFrames({
    log: (m) => log.push(m),
    connect:
      connect ??
      (async () => {
        const l = new FakeLink();
        links.push(l);
        return l;
      }),
  });
  const got: CastFrame[] = [];
  f.onFrame((x) => got.push(x));
  t.after(() => f.close());
  return { f, links, log, got };
}

test('reads the browser websocket from DevToolsActivePort', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tether-test-cdp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'DevToolsActivePort');
  assert.equal(browserWsFromPortFile(file), null, 'no file: remote debugging is off');
  writeFileSync(file, '9222\n/devtools/browser/68551ffb-cdd6\n');
  assert.equal(browserWsFromPortFile(file), 'ws://127.0.0.1:9222/devtools/browser/68551ffb-cdd6');
  writeFileSync(file, 'garbage');
  assert.equal(browserWsFromPortFile(file), null);
});

test('casts the followed tab at viewport x dpr and passes its frames on', async (t) => {
  const { f, links, got } = frames(t);
  await f.follow('A', opts);
  const [l] = links;
  assert.deepEqual(l!.calls, ['Target.attachToTarget A', 'Emulation.setFocusEmulationEnabled on @S1', 'Page.startScreencast 780x1400/1 @S1']);
  l!.frame('S1', 390, 700);
  l!.frame('S9', 390, 700); // another session: not ours
  assert.deepEqual(got.map((x) => [x.targetId, x.viewport.width, x.data.toString(), x.ts]), [['A', 390, 'jpeg', 1_700_000_000_000]]);
  assert.equal(f.fresh('A', 1000), true);
  assert.equal(f.fresh('B', 1000), false);
});

test('a resize restarts the screencast on the same session; a tab switch moves it', async (t) => {
  const { f, links } = frames(t);
  await f.follow('A', opts);
  await f.follow('A', { ...opts, width: 360, height: 640 });
  await f.follow('B', opts);
  await f.stop();
  assert.deepEqual(links[0]!.calls, [
    'Target.attachToTarget A',
    'Emulation.setFocusEmulationEnabled on @S1',
    'Page.startScreencast 780x1400/1 @S1',
    'Page.stopScreencast @S1',
    'Page.startScreencast 720x1280/1 @S1',
    'Page.stopScreencast @S1',
    'Emulation.setFocusEmulationEnabled off @S1',
    'Target.detachFromTarget',
    'Target.attachToTarget B',
    'Emulation.setFocusEmulationEnabled on @S2',
    'Page.startScreencast 780x1400/1 @S2',
    'Page.stopScreencast @S2',
    'Emulation.setFocusEmulationEnabled off @S2',
    'Target.detachFromTarget',
  ]);
  assert.equal(f.casting('B'), false);
});

test('rearm restarts the screencast of the cast tab on its session, and only that tab', async (t) => {
  const { f, links } = frames(t);
  await f.follow('A', opts);
  await f.rearm('B');
  await f.rearm('A');
  assert.deepEqual(links[0]!.calls.slice(3), ['Page.stopScreencast @S1', 'Page.startScreencast 780x1400/1 @S1']);
  await f.stop();
  const n = links[0]!.calls.length;
  await f.rearm('A');
  assert.equal(links[0]!.calls.length, n, 'nothing to rearm once stopped');
});

test('a refused connection is retried later, not on every follow (each try may prompt the user)', async (t) => {
  let tries = 0;
  const { f, log } = frames(t, async () => {
    tries++;
    throw new Error('CDP connection was not accepted within 60 s');
  });
  await f.follow('A', opts);
  await f.follow('A', { ...opts, width: 360 });
  assert.equal(tries, 1);
  assert.equal(f.casting('A'), false);
  assert.match(log.at(-1)!, /REPL screenshots, next try in 10 s/);
});

test('a lost connection is reopened and the tab cast again', async (t) => {
  const { f, links } = frames(t);
  await f.follow('A', opts);
  links[0]!.lose();
  await waitFor(t, () => links.length === 2 && f.casting('A'), 'reconnects and casts A again');
  assert.deepEqual(links[1]!.calls, ['Target.attachToTarget A', 'Emulation.setFocusEmulationEnabled on @S1', 'Page.startScreencast 780x1400/1 @S1']);
});

// ---------------------------------------------------------------- with the REPL driver

test('REPL driver with CDP frames: pushed frames replace screenshots, stale sizes are dropped', { timeout: 8000 }, async (t) => {
  const fake = fakeRepl();
  const { f, links } = frames(t);
  const driver = new ReplDriver({ asideBin: fake.asideBin, profile: null, maxFps: 60, frames: f });
  t.after(async () => {
    await driver.close();
    fake.cleanup();
  });
  assert.equal(driver.capabilities.maxFps, 60);
  const got: string[] = [];
  driver.on('frame', (x) => got.push(`${x.viewport.width}x${x.viewport.height} ${x.data.toString()}`));
  await driver.connect();
  await driver.startStream({ tabId: 'a', viewport, quality: 60, maxFps: 60 });
  driver.setFrameDemand(true);
  await waitFor(t, () => f.casting('a'), 'the screencast follows the attached tab', 2000);
  for (let i = 0; i < 5; i++) links[0]!.frame('S1', 390, 700, `cast${i}`);
  links[0]!.frame('S1', 360, 640, 'old-size'); // not the stream's size: a frame from a resize in flight
  // maxFps applies here (not with everyNthFrame): the first frame at once, then the latest of the burst.
  await waitFor(t, () => got.some((g) => g.includes('cast4')), 'the last frame of the burst goes out after the gap', 1000);
  assert.deepEqual(got.filter((g) => g.includes('cast') || g.includes('old')), ['390x700 cast0', '390x700 cast4']);

  // While the screencast is fresh the REPL only polls page state: no screenshots.
  const shots = fake.count('picture a');
  const polls = fake.count('call Frame');
  const keepFresh = setInterval(() => links[0]!.frame('S1', 390, 700, 'tick'), 100);
  t.after(() => clearInterval(keepFresh));
  await new Promise((r) => setTimeout(r, 700));
  clearInterval(keepFresh);
  assert.equal(fake.count('picture a'), shots, 'no screenshot while frames are pushed');
  assert.ok(fake.count('call Frame') > polls, 'page state is still read');

  // A silent screencast is restarted (a still page sends a frame then); when the restart brings
  // nothing either (this fake link sends none), keep-alive screenshots take over.
  await waitFor(t, () => fake.count('picture a') > shots, 'keep-alive screenshot', 4500);

  await driver.updateViewport({ ...viewport, width: 360, height: 640 });
  await waitFor(t, () => links[0]!.calls.includes('Page.startScreencast 720x1280/1 @S1'), 'the screencast follows the resize: ' + links[0]!.calls.join(' / '));
  await driver.stopStream();
  await waitFor(t, () => !f.casting('a'), 'stopping the stream stops the screencast');
});

test('REPL driver with CDP frames: the screencast is restarted after a navigation and when it goes silent', { timeout: 8000 }, async (t) => {
  const fake = fakeRepl();
  const { f, links } = frames(t);
  const driver = new ReplDriver({ asideBin: fake.asideBin, profile: null, maxFps: 60, frames: f });
  t.after(async () => {
    await driver.close();
    fake.cleanup();
  });
  await driver.connect();
  await driver.startStream({ tabId: 'a', viewport, quality: 60, maxFps: 60 });
  driver.setFrameDemand(true);
  await waitFor(t, () => f.casting('a'), 'casting a', 2000);
  const starts = () => links[0]!.calls.filter((c) => c.startsWith('Page.startScreencast')).length;
  const keepFresh = setInterval(() => links[0]!.frame('S1', 390, 700, 'tick'), 100);
  t.after(() => clearInterval(keepFresh));
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(starts(), 1, 'a casting tab that keeps the URL is left alone');

  // The page navigates: Chromium may have stopped casting it, so the screencast starts again.
  fake.command('foreign-navigation');
  await waitFor(t, () => starts() === 2, 'restarted after the navigation', 2000);
  clearInterval(keepFresh);

  // No frames at all (a dead screencast, or a still page): restarted about every 2 s.
  await waitFor(t, () => starts() === 3, 'restarted after 2 s of silence', 3500);
  // Frames of another size do not count as alive.
  const wrongSize = setInterval(() => links[0]!.frame('S1', 360, 640, 'stale'), 100);
  t.after(() => clearInterval(wrongSize));
  await waitFor(t, () => starts() === 4, 'frames the driver drops do not keep the cast alive', 3500);
});

test('a streamed tab in the background of its window is cast too; screenshots take over only while Chromium says it is hidden', { timeout: 5000 }, async (t) => {
  const fake = fakeRepl();
  const { f, links } = frames(t);
  const driver = new ReplDriver({ asideBin: fake.asideBin, profile: null, maxFps: 60, frames: f });
  t.after(async () => {
    await driver.close();
    fake.cleanup();
  });
  const got: string[] = [];
  driver.on('frame', (x) => got.push(x.data.toString()));
  await driver.connect();
  // In the fake, tab 'a' is the active one of the window and 'b' is in the background.
  await driver.startStream({ tabId: 'b', viewport, quality: 60, maxFps: 60 });
  driver.setFrameDemand(true);
  await waitFor(t, () => f.casting('b'), 'casting b', 2000);
  const l = links[0]!;
  assert.ok(l.calls.includes('Emulation.setFocusEmulationEnabled on @S1'), 'focus emulation keeps the background tab painting');
  assert.ok(!l.calls.some((c) => c.startsWith('Page.bringToFront')), "the laptop's selected tab is left alone");

  await driver.listTabs(); // the tab poll: 'b' is not the active tab of its window
  l.frame('S1', 390, 700, 'background-cast');
  assert.ok(got.includes('background-cast'), 'frames of a background tab are shown');
  await driver.input({ type: 'scroll', x: 10, y: 20, dx: 0, dy: 120 });
  assert.ok(l.calls.includes('Input.dispatchMouseEvent wheel 120 @S1'), 'its input goes over CDP');

  // Focus emulation did not take: Chromium reports the screencast hidden.
  l.visibility('S1', false);
  l.frame('S1', 390, 700, 'hidden-cast');
  assert.ok(!got.includes('hidden-cast'), 'frames of a hidden cast are not shown');
  const shots = fake.count('picture b');
  await waitFor(t, () => fake.count('picture b') >= shots + 3, 'screenshots at full rate', 2000);

  l.visibility('S1', true);
  l.frame('S1', 390, 700, 'shown-again');
  assert.ok(got.includes('shown-again'), 'the screencast takes over again once Chromium paints the tab');
});

test('REPL driver with CDP frames: input goes to the cast tab over CDP, the REPL takes over when it is not cast', { timeout: 5000 }, async (t) => {
  const fake = fakeRepl();
  const { f, links } = frames(t);
  const driver = new ReplDriver({ asideBin: fake.asideBin, profile: null, maxFps: 60, frames: f });
  t.after(async () => {
    await driver.close();
    fake.cleanup();
  });
  await driver.connect();
  await driver.startStream({ tabId: 'a', viewport, quality: 60, maxFps: 60 });
  await waitFor(t, () => links[0]?.calls.some((c) => c.startsWith('Page.startScreencast')) ?? false, 'casting a', 2000);
  const before = links[0]!.calls.length;
  await driver.input({ type: 'scroll', x: 10, y: 20, dx: 0, dy: 120 });
  await driver.input({ type: 'touch', phase: 'start', points: [{ id: 1, x: 5, y: 6 }] });
  await driver.input({ type: 'touch', phase: 'end', points: [{ id: 1, x: 5, y: 6 }] });
  await driver.input({ type: 'text', text: 'привет' });
  await driver.input({ type: 'key', key: 'Enter', modifiers: 0 });
  assert.deepEqual(links[0]!.calls.slice(before), [
    'Input.dispatchMouseEvent wheel 120 @S1',
    'Input.dispatchMouseEvent @S1',
    'Input.dispatchMouseEvent @S1',
    'Input.dispatchMouseEvent @S1',
    'Input.dispatchMouseEvent @S1',
    'Input.insertText @S1',
    'Input.dispatchKeyEvent @S1',
    'Input.dispatchKeyEvent @S1',
  ]);
  for (const title of ['Scroll', 'Tap', 'Release', 'Type', 'Key']) assert.equal(fake.count(`call ${title}`), 0, `${title} did not go through the REPL`);

  // A slow page: one wheel in flight, what comes meanwhile is summed into the next one.
  const l = links[0]!;
  l.held = [];
  const mark = l.calls.length;
  const scrolls = [10, 20, 30, 40].map((dy) => driver.input({ type: 'scroll', x: 10, y: 20, dx: 0, dy }));
  await waitFor(t, () => l.held!.length === 1, 'the first wheel is in flight');
  assert.deepEqual(l.calls.slice(mark), ['Input.dispatchMouseEvent wheel 10 @S1']);
  l.held.shift()!();
  await waitFor(t, () => l.held!.length === 1, 'then one wheel with the rest');
  assert.deepEqual(l.calls.slice(mark), ['Input.dispatchMouseEvent wheel 10 @S1', 'Input.dispatchMouseEvent wheel 90 @S1']);
  l.held.shift()!();
  l.held = null;
  await Promise.all(scrolls);

  await f.stop();
  // The fake REPL has no mouse: the call reaching it is what counts here.
  await driver.input({ type: 'scroll', x: 10, y: 20, dx: 0, dy: 120 }).catch(() => {});
  await waitFor(t, () => fake.count('call Scroll') === 1, 'not cast: the REPL scrolls', 2000);
});

test('status follows the connection, and a pending Allow gets a reminder in the log', async (t) => {
  let accept!: (l: FakeLink) => void;
  const log: string[] = [];
  const f = new CdpFrames({ log: (m) => log.push(m), waitNoticeMs: 20, connect: () => new Promise<FakeLink>((r) => (accept = r)) });
  t.after(() => f.close());
  assert.equal(f.status, 'idle');
  const warm = f.warmUp();
  await waitFor(t, () => f.status === 'waiting', 'connecting');
  await waitFor(t, () => log.some((m) => /still waiting for Allow in Aside/.test(m)), 'reminder logged');
  const link = new FakeLink();
  accept(link);
  await warm;
  assert.equal(f.status, 'connected');
  assert.ok(log.includes('cdp frames: connected; frames now come from the CDP screencast'));
  link.lose();
  assert.equal(f.status, 'idle');
});

test('a refused connection is retrying and logs no reminder', async (t) => {
  const log: string[] = [];
  const f = new CdpFrames({ log: (m) => log.push(m), waitNoticeMs: 30, connect: async () => { throw new Error('CDP connection was not accepted within 300 s'); } });
  t.after(() => f.close());
  await f.warmUp();
  assert.equal(f.status, 'retrying');
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(!log.some((m) => /still waiting/.test(m)), log.join('\n'));
  assert.match(log.join('\n'), /not accepted within 300 s; REPL screenshots, next try in 10 s/);
});

test('mobileUa applies on attach with one reload, toggles via setMobileUa, and resets on stop', async (t) => {
  const { f, links } = frames(t);
  await f.follow('A', { ...opts, mobileUa: true });
  await f.setMobileUa('A', false);
  await f.setMobileUa('A', true);
  await f.stop();
  assert.deepEqual(links[0]!.calls, [
    'Target.attachToTarget A',
    'Emulation.setFocusEmulationEnabled on @S1',
    'Emulation.setUserAgentOverride mobile @S1',
    'Page.startScreencast 780x1400/1 @S1',
    'Page.reload @S1',
    'Emulation.setUserAgentOverride reset @S1',
    'Emulation.setUserAgentOverride mobile @S1',
    'Page.stopScreencast @S1',
    'Emulation.setFocusEmulationEnabled off @S1',
    'Emulation.setUserAgentOverride reset @S1',
    'Target.detachFromTarget',
  ]);
});
