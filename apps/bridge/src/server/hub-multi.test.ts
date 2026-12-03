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

test('B-031 a second phone that starts automatically joins the stream: the first keeps its tab', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  const r = await hub.handlers['view.start'](b, { tabId: '2', viewport: { ...vpA }, join: true });

  assert.deepEqual(r, { streamId: 1, tabId: '1', joined: true });
  assert.equal(driver.starts.length, 1, 'the joining phone does not re-attach the browser');
  assert.deepEqual(driver.viewports, [], 'the same viewport: nothing to change');
  assert.equal(started(a).length, 1, 'the first phone gets no new view.started');
  assert.equal(b.viewing, true);
  assert.deepEqual(started(b), [{ t: 'view.started', streamId: 1, tabId: '1', viewport: vpA }]);
});

test('G-020 a phone that joins with another viewport takes the stream over: same tab, one resize, everyone is told', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  const desk: Viewport = { ...vpB, mobile: false, desktop: true };
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  const r = await hub.handlers['view.start'](b, { tabId: '2', viewport: desk, join: true });

  assert.deepEqual(r, { streamId: 2, tabId: '1', joined: true });
  assert.equal(driver.starts.length, 1, 'the joining phone does not re-attach the browser');
  assert.deepEqual(driver.viewports, [desk], 'one viewport change');
  assert.deepEqual(started(a).at(-1), { t: 'view.started', streamId: 2, tabId: '1', viewport: desk }, 'the first phone learns the new mode, without a tab notice');
  assert.deepEqual(started(b), [{ t: 'view.started', streamId: 2, tabId: '1', viewport: desk }], 'the joiner gets exactly one view.started');

  // The joiner owns the viewport now: its plain resizes apply, the first phone's do not.
  await hub.onEvent(a, { t: 'view.resize', viewport: { ...vpA, height: 600 } });
  assert.equal(driver.viewports.length, 1);
  await hub.onEvent(b, { t: 'view.resize', viewport: { ...desk, height: 500 } });
  assert.deepEqual(driver.viewports.at(-1), { ...desk, height: 500 });
});

test('G-020 a join with the same viewport starts no new stream, and the joiner still becomes the owner', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  const r = await hub.handlers['view.start'](b, { viewport: { ...vpA }, join: true });
  assert.deepEqual(r, { streamId: 1, tabId: '1', joined: true });
  assert.deepEqual(driver.viewports, []);
  assert.equal(started(a).length, 1);

  await hub.onEvent(a, { t: 'view.resize', viewport: { ...vpA, height: 600 } });
  assert.deepEqual(driver.viewports, [], 'the first phone no longer owns the viewport');
  await hub.onEvent(b, { t: 'view.resize', viewport: { ...vpA, height: 500 } });
  assert.deepEqual(driver.viewports, [{ ...vpA, height: 500 }], "the joiner's resize applies");
});

test('G-020 a dpr-only difference (Sharp/Fast) is another viewport: the joiner takes over', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  const fast = { ...vpA, dpr: 1.3 };
  await hub.handlers['view.start'](b, { viewport: fast, join: true });
  assert.deepEqual(driver.viewports, [fast]);
  assert.equal(started(a).at(-1)?.viewport.dpr, 1.3);
});

test('B-095 an automatic rejoin (wake, reconnect) joins the stream as it is: no resize, no new stream, the owner stays; a fresh page load still takes over', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  const desk: Viewport = { ...vpA, mobile: false, desktop: true };
  const fast: Viewport = { ...vpB, mobile: false, desktop: true, dpr: 1.3 };
  // a owns Desktop/Sharp, b opens the app and then taps Fast.
  await hub.handlers['view.start'](a, { tabId: '1', viewport: desk });
  await hub.handlers['view.start'](b, { tabId: '1', viewport: { ...desk, width: vpB.width, height: vpB.height }, join: true });
  await hub.onEvent(b, { t: 'view.resize', viewport: fast, take: true });
  assert.equal(started(b).at(-1)?.streamId, 3);
  const changes = driver.viewports.length;
  const told = started(b).length;

  // a goes to the background and comes back: its automatic start still carries its own saved Desktop/Sharp.
  await hub.onEvent(a, { t: 'view.stop' });
  const wake = await hub.handlers['view.start'](a, { tabId: '1', viewport: desk, join: true, rejoin: true });
  assert.deepEqual(wake, { streamId: 3, tabId: '1', joined: true });
  assert.equal(driver.viewports.length, changes, 'the tab is not resized');
  assert.equal(started(b).length, told, 'the phone that chose Fast is told nothing');
  assert.deepEqual(started(a).at(-1), { t: 'view.started', streamId: 3, tabId: '1', viewport: fast }, 'the phone that came back gets the stream as it is');

  // b still owns the viewport: its layout resizes apply, those of a do not.
  await hub.onEvent(a, { t: 'view.resize', viewport: { ...fast, width: vpA.width, height: 600 }, take: false });
  assert.equal(driver.viewports.length, changes);
  await hub.onEvent(b, { t: 'view.resize', viewport: { ...fast, height: 500 }, take: false });
  assert.deepEqual(driver.viewports.at(-1), { ...fast, height: 500 });
  await hub.onEvent(b, { t: 'view.resize', viewport: fast, take: false });
  const stream = started(b).at(-1)!.streamId;
  const changes2 = driver.viewports.length;
  const told2 = started(b).length;

  // a's socket drops and reconnects (a new session of the same page).
  hub.remove(a);
  const a2 = phone();
  const back = await hub.handlers['view.start'](a2, { tabId: '1', viewport: desk, join: true, rejoin: true });
  assert.deepEqual(back, { streamId: stream, tabId: '1', joined: true });
  assert.equal(driver.viewports.length, changes2);
  assert.equal(started(b).length, told2);
  assert.deepEqual(started(a2), [{ t: 'view.started', streamId: stream, tabId: '1', viewport: fast }]);
  assert.equal(driver.starts.length, 1, 'nothing is attached again');

  // a reloads the page: a new page session joins without `rejoin` and is the latest phone.
  hub.remove(a2);
  const a3 = phone();
  const load = await hub.handlers['view.start'](a3, { tabId: '1', viewport: desk, join: true });
  assert.deepEqual(load, { streamId: stream + 1, tabId: '1', joined: true });
  assert.deepEqual(driver.viewports.at(-1), desk);
  assert.deepEqual(started(b).at(-1), { t: 'view.started', streamId: stream + 1, tabId: '1', viewport: desk });
});

test('B-095 a rejoin with nobody else viewing starts the stream at its own viewport, and `rejoin` without `join` is a plain start', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  const fast: Viewport = { ...vpA, dpr: 1.3 };
  const alone = await hub.handlers['view.start'](a, { tabId: '1', viewport: fast, join: true, rejoin: true });
  assert.deepEqual(alone, { streamId: 1, tabId: '1' });
  assert.deepEqual(driver.starts, [{ tabId: '1', viewport: fast }]);
  // It owns the viewport of the stream it started.
  await hub.onEvent(a, { t: 'view.resize', viewport: { ...fast, height: 600 }, take: false });
  assert.deepEqual(driver.viewports, [{ ...fast, height: 600 }]);

  // A tab the user chose (no `join`) moves the shared stream, whatever `rejoin` says.
  await hub.handlers['view.start'](b, { tabId: '2', viewport: vpB, rejoin: true });
  assert.deepEqual(driver.starts.at(-1), { tabId: '2', viewport: vpB });
  assert.equal(started(a).at(-1)?.tabId, '2');
});

test('G-020 when the viewport change of a join fails, the phone joins the stream as it is', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  driver.emit('frame', { data: Buffer.from('still image'), codec: Codec.Jpeg, viewport: vpA, ts: Date.now() });
  driver.updateViewport = async () => {
    throw new Error('resize failed');
  };
  const r = await hub.handlers['view.start'](b, { viewport: vpB, join: true });

  assert.deepEqual(r, { streamId: 1, tabId: '1', joined: true }, 'the request resolves');
  assert.equal(b.viewing, true);
  assert.deepEqual(started(b), [{ t: 'view.started', streamId: 1, tabId: '1', viewport: vpA }]);
  assert.equal(started(a).length, 1, 'the first phone is not disturbed');
  assert.equal(b.frames.length, 1, 'the joiner gets the latest frame, as for any join');

  // The first phone still owns the viewport.
  delete (driver as { updateViewport?: unknown }).updateViewport;
  await hub.onEvent(a, { t: 'view.resize', viewport: { ...vpA, height: 600 } });
  assert.deepEqual(driver.viewports, [{ ...vpA, height: 600 }]);
});

test('G-020 two phones that join a running stream at the same moment with other viewports: the later one decides', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  const c = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  const vpC: Viewport = { width: 412, height: 800, dpr: 2, mobile: true };
  const [rb, rc] = await Promise.all([
    hub.handlers['view.start'](b, { viewport: vpB, join: true }),
    hub.handlers['view.start'](c, { viewport: vpC, join: true }),
  ]);
  assert.equal(rb.joined && rc.joined, true);
  assert.equal(driver.starts.length, 1);
  assert.deepEqual(driver.viewports, [vpB, vpC]);
  for (const p of [a, b, c]) assert.deepEqual(started(p).at(-1)?.viewport, vpC, 'everyone ends on the latest phone');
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
  assert.deepEqual(await hub.handlers['view.start'](d, { viewport: vpB, join: true }), { streamId: 1, tabId: '1', joined: true });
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

  await hub.handlers['view.start'](b, { tabId: '2', viewport: { ...vpA }, join: true });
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

  await hub.handlers['view.start'](b, { tabId: '2', viewport: { ...vpA }, join: true });
  assert.deepEqual(b.frames, []);
  driver.emit('frame', { data: Buffer.from('new tab'), codec: Codec.Jpeg, viewport: vpA, ts: Date.now() });
  assert.deepEqual(b.frames, [a.frames[1]]);
});

test('B-031 an explicit start moves the shared stream and tells the other phone', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  await hub.handlers['view.start'](b, { tabId: '1', viewport: { ...vpA }, join: true });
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
  assert.deepEqual(driver.viewports, [vpB], 'the latest phone owns the viewport (G-020)');

  // Layout resizes (rotation, keyboard): with `take: false` from the current PWA, without `take` from an older one.
  await hub.onEvent(a, { t: 'view.resize', viewport: { ...vpA, height: 500 } });
  await hub.onEvent(a, { t: 'view.resize', viewport: { ...vpA, height: 520 }, take: false });
  assert.deepEqual(driver.viewports, [vpB], 'a resize of the phone that does not own it does not change the stream');

  const rotated = { ...vpB, width: 640, height: 360 };
  await hub.onEvent(b, { t: 'view.resize', viewport: rotated, take: false });
  assert.deepEqual(driver.viewports, [vpB, rotated]);
});

test('B-077 a Sharp/Fast tap (take) on the phone that does not own the viewport applies and tells every phone', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  await hub.handlers['view.start'](b, { tabId: '1', viewport: { ...vpA }, join: true });

  // Without `take` a dpr-only change of the phone that does not own the viewport is no choice.
  const fast = { ...vpA, dpr: 1.3 };
  await hub.onEvent(a, { t: 'view.resize', viewport: fast });
  assert.deepEqual(driver.viewports, []);

  await hub.onEvent(a, { t: 'view.resize', viewport: fast, take: true });
  assert.deepEqual(driver.viewports, [fast]);
  assert.deepEqual(started(a).at(-1), { t: 'view.started', streamId: 2, tabId: '1', viewport: fast });
  assert.deepEqual(started(b).at(-1), { t: 'view.started', streamId: 2, tabId: '1', viewport: fast });

  // The phone that tapped owns the viewport now.
  await hub.onEvent(b, { t: 'view.resize', viewport: { ...vpA, height: 500 }, take: false });
  assert.equal(driver.viewports.length, 1);
  await hub.onEvent(a, { t: 'view.resize', viewport: { ...fast, height: 500 }, take: false });
  assert.deepEqual(driver.viewports.at(-1), { ...fast, height: 500 });
});

test('G-020 a take with the viewport the stream already has starts no new stream, and the ownership still moves', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  await hub.handlers['view.start'](b, { tabId: '1', viewport: { ...vpA }, join: true });

  await hub.onEvent(a, { t: 'view.resize', viewport: { ...vpA }, take: true });
  assert.deepEqual(driver.viewports, []);
  assert.deepEqual(started(a).map((m) => m.streamId), [1]);
  assert.deepEqual(started(b).map((m) => m.streamId), [1]);

  await hub.onEvent(b, { t: 'view.resize', viewport: { ...vpA, height: 500 }, take: false });
  assert.deepEqual(driver.viewports, [], 'b no longer owns the viewport');
  await hub.onEvent(a, { t: 'view.resize', viewport: { ...vpA, height: 600 }, take: false });
  assert.deepEqual(driver.viewports, [{ ...vpA, height: 600 }]);
});

test('G-020 a layout resize (take: false) never takes the viewport, also when its Display differs from the last report', async (t) => {
  // A phone that shows the stream's Display (set by the other phone) reports it with its next layout resize.
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  const desk: Viewport = { ...vpB, mobile: false, desktop: true };
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  await hub.handlers['view.start'](b, { tabId: '1', viewport: desk, join: true });
  const { streamId } = started(a).at(-1)!;

  for (let i = 0; i < 5; i++) await hub.onEvent(a, { t: 'view.resize', viewport: { ...vpA, mobile: false, desktop: true, height: 600 + i }, take: false });
  assert.deepEqual(driver.viewports, [desk]);
  assert.equal(started(b).at(-1)?.streamId, streamId, 'no new stream');
});

test('M15 a Display switch on a joined phone takes the viewport (a plain resize does not)', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  // An older PWA sends no `take`: there a change of its own Display is still read as the choice it is.
  const desk = { ...vpA, mobile: false, desktop: true };
  await hub.handlers['view.start'](b, { tabId: '1', viewport: { ...vpB, mobile: false, desktop: true } });
  await hub.handlers['view.start'](a, { tabId: '1', viewport: desk, join: true });
  assert.deepEqual(driver.viewports, [desk], 'a joined last and owns the viewport');

  await hub.onEvent(b, { t: 'view.resize', viewport: vpB });
  assert.deepEqual(driver.viewports, [desk, vpB], 'b switched the stream back to phone');

  // b owns it now: its resizes apply, a's (same mode) do not.
  await hub.onEvent(b, { t: 'view.resize', viewport: { ...vpB, height: 500 } });
  assert.deepEqual(driver.viewports.at(-1), { ...vpB, height: 500 });
  await hub.onEvent(a, { t: 'view.resize', viewport: { ...desk, height: 600 } });
  assert.equal(driver.viewports.length, 3, "a plain resize of the phone that lost the viewport is kept for later");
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
    await hub.handlers['view.start'](b, { tabId: '1', viewport: theirs });
    await hub.handlers['view.start'](a, { tabId: '1', viewport: mine, join: true });
    await hub.onEvent(b, { t: 'view.resize', viewport: switched });
    assert.deepEqual(driver.viewports, [mine, switched], 'b switched Display and took the viewport');

    await hub.onEvent(a, { t: 'view.resize', viewport: { ...mine, height: 600 } });
    assert.equal(driver.viewports.length, 2, "a's resize in its own unchanged mode is not a Display switch");
    assert.deepEqual(started(b).at(-1)?.viewport, switched);
  }
});

test('B-001 a joiner with another saved Display takes the stream when it joins, not again with its first resize report', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  const desk = { ...vpB, mobile: false, desktop: true };
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  await hub.handlers['view.start'](b, { tabId: '1', viewport: desk, join: true });
  assert.deepEqual(driver.viewports, [desk], 'the latest phone decides Display (G-020)');
  assert.equal(started(a).at(-1)?.viewport.desktop, true);

  // A phone reports its stage once right after it started: the same viewport, no second stream.
  await hub.onEvent(b, { t: 'view.resize', viewport: { ...desk } });
  assert.deepEqual(driver.viewports, [desk]);
  assert.deepEqual(started(a).map((m) => m.streamId), [1, 2]);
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
  // (An older PWA, no `take`.) b showed Desktop before; a joined last with Phone and owns the viewport.
  await hub.handlers['view.start'](b, { tabId: '1', viewport: { ...vpA, mobile: false, desktop: true } });
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA, join: true });
  assert.deepEqual(driver.viewports, [vpA]);

  await hub.onEvent(b, { t: 'view.resize', viewport: vpA });
  assert.deepEqual(driver.viewports, [vpA, vpA]);
  await hub.onEvent(a, { t: 'view.resize', viewport: { ...vpA, height: 500 } });
  assert.equal(driver.viewports.length, 2, 'b owns the viewport now');
});

test('B-031 when the owner leaves, the viewport goes to a phone that still watches', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](b, { tabId: '1', viewport: vpB });
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA, join: true });
  const resized = { ...vpB, height: 500 };
  await hub.onEvent(b, { t: 'view.resize', viewport: resized, take: false });
  assert.deepEqual(driver.viewports, [vpA], 'a joined last and owns the viewport; the resize of b is kept for later');

  hub.remove(a);
  await tick();
  assert.deepEqual(driver.viewports, [vpA, resized], "the remaining phone's last reported size");
  assert.deepEqual(started(b).at(-1), { t: 'view.started', streamId: 3, tabId: '1', viewport: resized });
  assert.equal(driver.stops, 0);

  // b owns it now: its resizes apply.
  await hub.onEvent(b, { t: 'view.resize', viewport: vpB, take: false });
  assert.deepEqual(driver.viewports, [vpA, resized, vpB]);
});

test('B-031 when the owner goes to the background (view.stop), the viewport goes to the other phone', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](b, { tabId: '1', viewport: vpB });
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA, join: true });

  await hub.onEvent(a, { t: 'view.stop' });
  assert.deepEqual(driver.viewports, [vpA, vpB]);
  assert.deepEqual(started(b).at(-1), { t: 'view.started', streamId: 3, tabId: '1', viewport: vpB });

  // a wakes up: it joins the stream (nothing is re-attached) and, as the latest phone, takes the viewport again (G-020).
  const r = await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA, join: true });
  assert.equal(r.joined, true);
  assert.deepEqual(driver.viewports, [vpA, vpB, vpA]);
  assert.equal(driver.starts.length, 1);
});

test('G-020 when the owner stops viewing, the stream keeps its Display and Sharp: only the size follows the remaining phone', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  // b views Phone/Sharp; a joins last with Desktop/Fast and decides the stream.
  const deskFast: Viewport = { ...vpA, dpr: 1.3, mobile: false, desktop: true };
  await hub.handlers['view.start'](b, { tabId: '1', viewport: vpB });
  await hub.handlers['view.start'](a, { tabId: '1', viewport: deskFast, join: true });

  await hub.onEvent(a, { t: 'view.stop' });
  const kept: Viewport = { ...deskFast, width: vpB.width, height: vpB.height };
  assert.deepEqual(driver.viewports, [deskFast, kept], "b's size, the stream's Display and Sharp");
  assert.deepEqual(started(b).at(-1), { t: 'view.started', streamId: 3, tabId: '1', viewport: kept });

  // b owns the viewport now.
  await hub.onEvent(b, { t: 'view.resize', viewport: { ...kept, height: 500 }, take: false });
  assert.deepEqual(driver.viewports.at(-1), { ...kept, height: 500 });
});

test('G-020 a hand-over to a phone of the same size starts no new stream', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  const desk: Viewport = { ...vpA, mobile: false, desktop: true };
  await hub.handlers['view.start'](b, { tabId: '1', viewport: vpA });
  await hub.handlers['view.start'](a, { tabId: '1', viewport: desk, join: true });
  hub.remove(a);
  await tick();
  assert.deepEqual(driver.viewports, [desk], "b's own Display (Phone) does not come back");
  assert.deepEqual(started(b).map((m) => m.streamId), [1, 2]);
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
  assert.deepEqual(driver.viewports, [vpB, resized], 'its join (the latest phone) and its resize after the resume');
  assert.deepEqual(driver.starts.at(-1), { tabId: '2', viewport: vpB });
  assert.equal(started(b).at(-1)?.viewport.height, resized.height);
});

/**
 * B-059: `b` started the stream and `a` joined last (same viewport, so no new stream): `a` owns the
 * viewport. A frame goes to both; `b` acks it, `a` does not.
 * `silent()` lets a's lost-ack timeout pass and sends the next frame, which is when the pump notices.
 */
async function withJoinedPhones(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](b, { tabId: '1', viewport: vpA });
  await hub.handlers['view.start'](a, { tabId: '1', viewport: { ...vpA }, join: true });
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
