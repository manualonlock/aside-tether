import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Codec, type ServerMessage, type Viewport } from '@aside-tether/protocol';
import type { BrowserDriver, DriverEvents, StreamOptions } from '../browser/driver.ts';
import type { Config } from '../config.ts';
import type { ClientSession } from './client-session.ts';
import { FramePump } from './frame-pump.ts';
import { Hub } from './hub.ts';

const vpA: Viewport = { width: 390, height: 700, dpr: 2, mobile: true };
const vpB: Viewport = { width: 360, height: 640, dpr: 2, mobile: true };

/** Records what the hub asks of the browser. Tabs 1 and 2 exist. */
class FakeDriver extends EventEmitter<DriverEvents> {
  kind = 'repl' as const;
  capabilities = { driver: 'repl' as const, touch: false, dialogs: true, mobileEmulation: false, maxFps: 15, agent: true };
  starts: { tabId: string | undefined; viewport: Viewport }[] = [];
  viewports: Viewport[] = [];
  stops = 0;
  async startStream(opts: StreamOptions): Promise<{ tabId: string }> {
    this.starts.push({ tabId: opts.tabId, viewport: opts.viewport });
    return { tabId: opts.tabId ?? '1' };
  }
  async updateViewport(v: Viewport): Promise<void> {
    this.viewports.push(v);
  }
  async stopStream(): Promise<void> {
    this.stops++;
  }
  async close(): Promise<void> {}
  setFrameDemand(): void {}
}

type Phone = ClientSession & { sent: ServerMessage[]; frames: Uint8Array[] };

function testHub(t: TestContext): { hub: Hub; driver: FakeDriver; phone: () => Phone } {
  const asideHome = mkdtempSync(join(tmpdir(), 'tether-test-hub-multi-'));
  const hub = new Hub({ asideBin: join(asideHome, 'unused'), asideHome, asideProfile: null, jpegQuality: 60, maxFps: 24 } as Config, () => {});
  const driver = new FakeDriver();
  const internals = hub as unknown as { driver: BrowserDriver; driverStatus: string; wire(d: BrowserDriver): void };
  internals.wire(driver as unknown as BrowserDriver);
  internals.driver = driver as unknown as BrowserDriver;
  internals.driverStatus = 'ready';
  t.after(async () => {
    await hub.shutdown();
    rmSync(asideHome, { recursive: true, force: true });
  });
  const phone = (): Phone => {
    const sent: ServerMessage[] = [];
    const frames: Uint8Array[] = [];
    const s = { authed: true, viewing: false, viewport: null, sent, frames, pump: new FramePump({ send: (bytes) => frames.push(bytes), bufferedAmount: () => 0 }), send: (m: ServerMessage) => sent.push(m), close: () => {} };
    hub.add(s as unknown as ClientSession);
    return s as unknown as Phone;
  };
  return { hub, driver, phone };
}

const started = (p: Phone) => p.sent.filter((m) => m.t === 'view.started') as Extract<ServerMessage, { t: 'view.started' }>[];
const tick = () => new Promise((r) => setImmediate(r));

test('B-031 a second phone that starts automatically joins the stream: the first keeps its tab and viewport', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  const r = await hub.handlers['view.start'](b, { tabId: '2', viewport: vpB, join: true });

  assert.deepEqual(r, { streamId: 1, tabId: '1', joined: true });
  assert.equal(driver.starts.length, 1, 'the joining phone does not re-attach the browser');
  assert.deepEqual(driver.viewports, [], 'nor change the viewport');
  assert.equal(started(a).length, 1, 'the first phone gets no new view.started');
  assert.equal(b.viewing, true);
  assert.deepEqual(started(b), [{ t: 'view.started', streamId: 1, tabId: '1', viewport: vpA }]);
});

/** Holds the driver's next `startStream` calls open until the returned function is called (`fail` rejects the first). */
function holdStarts(driver: FakeDriver, fail?: Error): () => void {
  const real = driver.startStream.bind(driver);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let first = true;
  driver.startStream = async (opts) => {
    const r = await real(opts);
    const failing = first && fail;
    first = false;
    await held;
    if (failing) throw fail;
    return r;
  };
  return release;
}

test('B-040 two phones that start automatically at the same moment share one stream', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  const [ra, rb] = await Promise.all([
    hub.handlers['view.start'](a, { viewport: vpA, join: true }),
    hub.handlers['view.start'](b, { viewport: vpB, join: true }),
  ]);

  assert.equal(driver.starts.length, 1, 'the browser is attached once');
  assert.deepEqual(ra, { streamId: 1, tabId: '1' });
  assert.deepEqual(rb, { streamId: 1, tabId: '1', joined: true }, 'the second joins the stream the first started');
  assert.deepEqual(started(a), [{ t: 'view.started', streamId: 1, tabId: '1', viewport: vpA }], 'the first gets no second view.started');
  assert.deepEqual(started(b), [{ t: 'view.started', streamId: 1, tabId: '1', viewport: vpA }]);
  assert.equal(a.viewing && b.viewing, true);

  // The first owns the viewport: a resize of the joiner does not move the stream.
  await hub.onEvent(b, { t: 'view.resize', viewport: { ...vpB, height: 500 } });
  assert.deepEqual(driver.viewports, []);
});

test('B-040 an automatic start waits for a slow start in flight, then joins it', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  const c = phone();
  const release = holdStarts(driver);
  const pa = hub.handlers['view.start'](a, { tabId: '2', viewport: vpA });
  const pb = hub.handlers['view.start'](b, { viewport: vpB, join: true });
  const pc = hub.handlers['view.start'](c, { viewport: vpB, join: true });
  await tick();
  assert.equal(driver.starts.length, 1, 'the joiners wait instead of attaching');
  assert.equal(b.viewing || c.viewing, false);

  release();
  assert.deepEqual(await pa, { streamId: 1, tabId: '2' });
  assert.deepEqual(await pb, { streamId: 1, tabId: '2', joined: true });
  assert.deepEqual(await pc, { streamId: 1, tabId: '2', joined: true });
  assert.equal(driver.starts.length, 1);
});

test('B-040 a phone that stops while it waits for another start stays stopped', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  const release = holdStarts(driver);
  const pa = hub.handlers['view.start'](a, { viewport: vpA, join: true });
  const pb = hub.handlers['view.start'](b, { viewport: vpB, join: true });
  await tick();
  await hub.onEvent(b, { t: 'view.stop' });
  release();
  const [ra, rb] = await Promise.all([pa, pb]);

  assert.equal(driver.starts.length, 1, 'no stream is started for the phone that left');
  assert.equal(b.viewing, false);
  assert.deepEqual(started(b), []);
  assert.equal(rb.joined, undefined);
  assert.deepEqual(ra, { streamId: 1, tabId: '1' });
  assert.equal(a.viewing, true, 'the first keeps its stream');
});

test('B-040 a phone that disconnects while it waits for another start is not counted as a viewer', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  const release = holdStarts(driver);
  const pa = hub.handlers['view.start'](a, { viewport: vpA, join: true });
  const pb = hub.handlers['view.start'](b, { viewport: vpB, join: true });
  await tick();
  hub.remove(b);
  release();
  await Promise.all([pa, pb]);

  assert.equal(driver.starts.length, 1);
  assert.equal(b.viewing, false);
  assert.equal(a.viewing, true);
});

test('B-040 when the start in flight fails, the waiting phones start one stream of their own', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  const c = phone();
  const release = holdStarts(driver, new Error('attach failed'));
  const pa = hub.handlers['view.start'](a, { viewport: vpA, join: true });
  const pb = hub.handlers['view.start'](b, { viewport: vpB, join: true });
  const pc = hub.handlers['view.start'](c, { viewport: vpB, join: true });
  await tick();
  release();
  const [ra, rb, rc] = await Promise.allSettled([pa, pb, pc]);

  assert.equal(ra.status, 'rejected');
  assert.equal(a.viewing, false);
  assert.deepEqual(driver.starts.map((x) => x.viewport), [vpA, vpB], 'one of the waiting phones starts, the other joins it');
  assert.deepEqual(rb.status === 'fulfilled' && rb.value, { streamId: 1, tabId: '1' });
  assert.deepEqual(rc.status === 'fulfilled' && rc.value, { streamId: 1, tabId: '1', joined: true });
  assert.equal(b.viewing && c.viewing, true);
  assert.deepEqual(started(b), [{ t: 'view.started', streamId: 1, tabId: '1', viewport: vpB }]);

  // Nothing is left waiting: a later automatic start joins at once.
  const d = phone();
  assert.deepEqual(await hub.handlers['view.start'](d, { viewport: vpA, join: true }), { streamId: 1, tabId: '1', joined: true });
});

test('B-040 an explicit start does not wait for a start in flight: it takes the stream', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  const release = holdStarts(driver);
  const pa = hub.handlers['view.start'](a, { tabId: '1', viewport: vpA, join: true });
  const pb = hub.handlers['view.start'](b, { tabId: '2', viewport: vpB });
  await tick();
  assert.equal(driver.starts.length, 2, 'both attach, as before');
  release();
  await Promise.all([pa, pb]);
  assert.deepEqual(started(a).at(-1), { t: 'view.started', streamId: 2, tabId: '2', viewport: vpB, byOther: true });
});

test('B-031 a single phone that starts automatically streams the tab it asked for', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const r = await hub.handlers['view.start'](a, { tabId: '2', viewport: vpA, join: true });
  assert.deepEqual(r, { streamId: 1, tabId: '2' });
  assert.deepEqual(driver.starts, [{ tabId: '2', viewport: vpA }]);
});

test('B-031 a phone joining a static stream receives the last frame without a repaint', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  driver.emit('frame', { data: Buffer.from('still image'), codec: Codec.Jpeg, viewport: vpA, ts: Date.now() });
  assert.equal(a.frames.length, 1);

  await hub.handlers['view.start'](b, { tabId: '2', viewport: vpB, join: true });
  assert.equal(b.frames.length, 1, 'the joiner receives a frame before the driver emits another');
  assert.deepEqual(b.frames[0], a.frames[0]);
  assert.equal(a.frames.length, 1, 'the original viewer receives no duplicate');
});

test('B-031 joining a new stream before its first frame does not replay the old picture', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  driver.emit('frame', { data: Buffer.from('old tab'), codec: Codec.Jpeg, viewport: vpA, ts: Date.now() });
  await hub.handlers['view.start'](a, { tabId: '2', viewport: vpA });

  await hub.handlers['view.start'](b, { tabId: '2', viewport: vpB, join: true });
  assert.deepEqual(b.frames, []);
  driver.emit('frame', { data: Buffer.from('new tab'), codec: Codec.Jpeg, viewport: vpA, ts: Date.now() });
  assert.deepEqual(b.frames, [a.frames[1]]);
});

test('B-031 an explicit start moves the shared stream and tells the other phone', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  await hub.handlers['view.start'](b, { tabId: '1', viewport: vpB, join: true });
  const r = await hub.handlers['view.start'](b, { tabId: '2', viewport: vpB });

  assert.deepEqual(r, { streamId: 2, tabId: '2' });
  assert.deepEqual(driver.starts.at(-1), { tabId: '2', viewport: vpB });
  assert.deepEqual(started(a).at(-1), { t: 'view.started', streamId: 2, tabId: '2', viewport: vpB, byOther: true });
  assert.deepEqual(started(b).at(-1), { t: 'view.started', streamId: 2, tabId: '2', viewport: vpB }, 'the phone that moved it is not told');
});

test('B-031 a tab picked on one phone (tabs.activate) tells the other phone', async (t) => {
  const { hub, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  await hub.handlers['view.start'](b, { tabId: '1', viewport: vpB, join: true });
  await hub.handlers['tabs.activate'](b, { tabId: '2' });
  assert.equal(started(a).at(-1)?.byOther, true);
  assert.equal(started(b).at(-1)?.byOther, undefined);
});

test('B-031 only the phone that owns the viewport resizes the stream', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  await hub.handlers['view.start'](b, { tabId: '1', viewport: vpB, join: true });

  await hub.onEvent(b, { t: 'view.resize', viewport: { ...vpB, height: 500 } });
  assert.deepEqual(driver.viewports, [], 'a resize of the joined phone does not change the stream');

  const rotated = { ...vpA, width: 700, height: 390 };
  await hub.onEvent(a, { t: 'view.resize', viewport: rotated });
  assert.deepEqual(driver.viewports, [rotated]);
});

test('M15 a Display switch on a joined phone takes the viewport (a plain resize does not)', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  const desk = { ...vpA, mobile: false, desktop: true };
  await hub.handlers['view.start'](a, { tabId: '1', viewport: desk });
  await hub.handlers['view.start'](b, { tabId: '1', viewport: { ...vpB, mobile: false, desktop: true }, join: true });

  await hub.onEvent(b, { t: 'view.resize', viewport: vpB });
  assert.deepEqual(driver.viewports, [vpB], 'b switched the stream back to phone');

  // b owns it now: its resizes apply, a's (same mode) do not.
  await hub.onEvent(b, { t: 'view.resize', viewport: { ...vpB, height: 500 } });
  assert.deepEqual(driver.viewports.at(-1), { ...vpB, height: 500 });
  await hub.onEvent(a, { t: 'view.resize', viewport: { ...desk, height: 600 } });
  assert.equal(driver.viewports.length, 2, "a plain resize of the phone that lost the viewport is kept for later");
});

test('B-001 a plain resize of a phone whose Display differs from the stream does not take the viewport', async (t) => {
  // The other phone switched Display; this one still reports its own (old) mode with every resize.
  for (const [mine, theirs] of [
    [{ ...vpA, mobile: false, desktop: true }, { ...vpB, mobile: false, desktop: true }],
    [vpA, vpB],
  ] as [Viewport, Viewport][]) {
    const { hub, driver, phone } = testHub(t);
    const a = phone();
    const b = phone();
    const switched: Viewport = theirs.desktop ? vpB : { ...vpB, mobile: false, desktop: true };
    await hub.handlers['view.start'](a, { tabId: '1', viewport: mine });
    await hub.handlers['view.start'](b, { tabId: '1', viewport: theirs, join: true });
    await hub.onEvent(b, { t: 'view.resize', viewport: switched });
    assert.deepEqual(driver.viewports, [switched], 'b switched Display and took the viewport');

    await hub.onEvent(a, { t: 'view.resize', viewport: { ...mine, height: 600 } });
    assert.equal(driver.viewports.length, 1, "a's resize in its own unchanged mode is not a Display switch");
    assert.deepEqual(started(b).at(-1)?.viewport, switched);
  }
});

test('B-001 a joiner with another saved Display does not take the viewport by resizing', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  const desk = { ...vpB, mobile: false, desktop: true };
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  await hub.handlers['view.start'](b, { tabId: '1', viewport: desk, join: true });

  await hub.onEvent(b, { t: 'view.resize', viewport: { ...desk, height: 500 } });
  assert.deepEqual(driver.viewports, [], 'the first resize after joining is not a Display switch');
});

test('B-023 a resize to the size the stream already has does not restart it', async (t) => {
  // A phone reports its stage once right after it mounted: the same viewport its view.start carried.
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const { streamId } = await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });

  await hub.onEvent(a, { t: 'view.resize', viewport: { ...vpA } });
  assert.deepEqual(driver.viewports, [], 'the browser is not resized to the size it already has');
  assert.deepEqual(started(a).map((m) => m.streamId), [streamId], 'exactly one stream');
});

test('B-023 a resize of the owner to another size or sharpness still restarts the stream', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });

  const keyboard = { ...vpA, height: 500 };
  await hub.onEvent(a, { t: 'view.resize', viewport: keyboard });
  assert.deepEqual(driver.viewports, [keyboard]);
  assert.deepEqual(started(a).map((m) => m.streamId), [1, 2]);
  assert.deepEqual(started(a).at(-1)?.viewport, keyboard);

  const sharper = { ...keyboard, dpr: 1 };
  await hub.onEvent(a, { t: 'view.resize', viewport: sharper });
  assert.deepEqual(driver.viewports, [keyboard, sharper]);
  await hub.onEvent(a, { t: 'view.resize', viewport: { ...sharper } });
  assert.deepEqual(started(a).map((m) => m.streamId), [1, 2, 3], 'the repeated report of the new size is skipped too');

  await hub.onEvent(a, { t: 'view.resize', viewport: vpA });
  assert.deepEqual(driver.viewports, [keyboard, sharper, vpA], 'back to the first size is a real change');
});

test('B-023 a Display switch to the size the stream has still hands the viewport over', async (t) => {
  // Only the owner's own repeated size is skipped: a phone that takes the viewport restarts as before.
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  await hub.handlers['view.start'](b, { tabId: '1', viewport: { ...vpA, mobile: false, desktop: true }, join: true });

  await hub.onEvent(b, { t: 'view.resize', viewport: vpA });
  assert.deepEqual(driver.viewports, [vpA]);
  await hub.onEvent(a, { t: 'view.resize', viewport: { ...vpA, height: 500 } });
  assert.equal(driver.viewports.length, 1, 'b owns the viewport now');
});

test('B-031 when the owner leaves, the viewport goes to a phone that still watches', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  await hub.handlers['view.start'](b, { tabId: '1', viewport: vpB, join: true });
  const resized = { ...vpB, height: 500 };
  await hub.onEvent(b, { t: 'view.resize', viewport: resized });

  hub.remove(a);
  await tick();
  assert.deepEqual(driver.viewports, [resized], "the remaining phone's last reported size");
  assert.deepEqual(started(b).at(-1), { t: 'view.started', streamId: 2, tabId: '1', viewport: resized });
  assert.equal(driver.stops, 0);

  // b owns it now: its resizes apply.
  await hub.onEvent(b, { t: 'view.resize', viewport: vpB });
  assert.deepEqual(driver.viewports, [resized, vpB]);
});

test('B-031 when the owner goes to the background (view.stop), the viewport goes to the other phone', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  await hub.handlers['view.start'](b, { tabId: '1', viewport: vpB, join: true });

  await hub.onEvent(a, { t: 'view.stop' });
  assert.deepEqual(driver.viewports, [vpB]);
  assert.deepEqual(started(b).at(-1), { t: 'view.started', streamId: 2, tabId: '1', viewport: vpB });

  // a wakes up: it joins b's stream instead of taking it back.
  const r = await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA, join: true });
  assert.equal(r.joined, true);
  assert.deepEqual(driver.viewports, [vpB]);
  assert.equal(driver.starts.length, 1);
});

test('B-031 after a tab closes the phone that resumes can resize its view', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  await hub.handlers['view.start'](b, { tabId: '1', viewport: vpB, join: true });
  driver.emit('streamLost', '1');

  await hub.handlers['tabs.activate'](b, { tabId: '2' });
  assert.equal(a.viewing, false);
  assert.equal(b.viewing, true);
  const resized = { ...vpB, height: 500 };
  await hub.onEvent(b, { t: 'view.resize', viewport: resized });
  assert.deepEqual(driver.viewports, [resized]);
  assert.deepEqual(driver.starts.at(-1), { tabId: '2', viewport: vpB });
  assert.equal(started(b).at(-1)?.viewport.height, resized.height);
});

/**
 * B-059: `a` owns the viewport and `b` joined. A frame goes to both; `b` acks it, `a` does not.
 * `silent()` lets a's lost-ack timeout pass and sends the next frame, which is when the pump notices.
 */
async function withJoinedPhones(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  await hub.handlers['view.start'](b, { tabId: '1', viewport: vpB, join: true });
  let seq = 0;
  const frame = async () => {
    driver.emit('frame', { data: Buffer.from('jpeg'), codec: Codec.Jpeg, viewport: vpA, ts: Date.now() });
    await hub.onEvent(b, { t: 'frame.ack', streamId: 1, seq: ++seq });
  };
  await frame();
  const silent = async () => {
    t.mock.timers.tick(2001);
    await frame();
  };
  return { hub, driver, a, b, silent };
}

test('B-059 a phone takes the viewport by resizing when the owner stopped acking', async (t) => {
  const { hub, driver, a, b, silent } = await withJoinedPhones(t);
  await silent();
  assert.equal(a.pump.stalled, true, "a's lost-ack timeout fired");
  assert.equal(b.pump.stalled, false);

  const resized = { ...vpB, height: 500 };
  await hub.onEvent(b, { t: 'view.resize', viewport: resized });
  assert.deepEqual(driver.viewports, [resized], "the stream moved to b's size");
  assert.deepEqual(started(b).at(-1), { t: 'view.started', streamId: 2, tabId: '1', viewport: resized });

  // b owns it now: its resizes apply, and a's do not once it answers again.
  await hub.onEvent(a, { t: 'frame.ack', streamId: 1, seq: 2 });
  assert.equal(a.pump.stalled, false);
  await hub.onEvent(a, { t: 'view.resize', viewport: { ...vpA, height: 600 } });
  assert.deepEqual(driver.viewports, [resized], 'a plain resize of the phone that lost the viewport is kept for later');
  await hub.onEvent(b, { t: 'view.resize', viewport: vpB });
  assert.deepEqual(driver.viewports, [resized, vpB]);
});

test('B-059 an owner that is only slow, or answers again, keeps the viewport', async (t) => {
  const { hub, driver, a, b, silent } = await withJoinedPhones(t);
  // One unacked frame inside the timeout: slow, not silent.
  t.mock.timers.tick(1000);
  assert.equal(a.pump.hasCapacity(), true);
  assert.equal(a.pump.stalled, false);
  await hub.onEvent(b, { t: 'view.resize', viewport: { ...vpB, height: 500 } });
  assert.deepEqual(driver.viewports, []);

  await silent();
  assert.equal(a.pump.stalled, true);
  await hub.onEvent(a, { t: 'frame.ack', streamId: 1, seq: 2 });
  await hub.onEvent(b, { t: 'view.resize', viewport: { ...vpB, height: 520 } });
  assert.deepEqual(driver.viewports, [], 'a acked again before b resized');
  assert.deepEqual(started(b).map((m) => m.streamId), [1]);
});

test('B-059 an owner in HTML mode keeps the viewport: its frame pump is not what it answers on', async (t) => {
  const { hub, driver, a, b, silent } = await withJoinedPhones(t);
  await silent();
  assert.equal(a.pump.stalled, true);
  // It switched to HTML since: no frame goes to it and no frame ack comes back to clear the flag.
  (a as { mode?: string }).mode = 'dom';
  await hub.onEvent(b, { t: 'view.resize', viewport: { ...vpB, height: 500 } });
  assert.deepEqual(driver.viewports, []);
});
