import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { BinKind, Codec, FrameFlags, decodeFrame, encodeFrame, type DomSnapshot, type ServerMessage, type Viewport } from '@aside-tether/protocol';
import type { BrowserDriver, DomScroll, DomTap, DomTapResult, DriverEvents, DriverInput, RawDom, StreamOptions } from '../browser/driver.ts';
import type { Config } from '../config.ts';
import type { ClientSession } from './client-session.ts';
import { FramePump } from './frame-pump.ts';
import { Hub } from './hub.ts';

const viewport: Viewport = { width: 390, height: 700, dpr: 2, mobile: true };

class FakeDriver extends EventEmitter<DriverEvents> {
  kind = 'repl' as const;
  capabilities: { driver: 'repl'; touch: boolean; dialogs: boolean; mobileEmulation: boolean; maxFps: number; agent: boolean; dom?: boolean } = { driver: 'repl', touch: false, dialogs: false, mobileEmulation: false, maxFps: 15, agent: true, dom: true };
  frameDemand = false;
  domDemand = false;
  snapshots = 0;
  refused: { ids: number[]; shot: boolean }[] = [];
  refusePics(ids: number[], shot: boolean): void {
    this.refused.push({ ids, shot });
  }
  inputs: DriverInput[] = [];
  async startStream(opts: StreamOptions): Promise<{ tabId: string }> {
    return { tabId: opts.tabId ?? 'A' };
  }
  async updateViewport(): Promise<void> {}
  async stopStream(): Promise<void> {}
  async close(): Promise<void> {}
  async input(ev: DriverInput): Promise<void> {
    this.inputs.push(ev);
  }
  setFrameDemand(w: boolean): void {
    this.frameDemand = w;
  }
  setDomDemand(w: boolean): void {
    this.domDemand = w;
  }
  requestDomSnapshot(): void {
    this.snapshots++;
  }
  releases = 0;
  async releaseDom(): Promise<void> {
    this.releases++;
  }
  taps: DomTap[] = [];
  tapResult: DomTapResult = { ok: true };
  async domTap(tap: DomTap): Promise<DomTapResult> {
    this.taps.push(tap);
    return this.tapResult;
  }
  scrolls: DomScroll[] = [];
  domScroll(sc: DomScroll): void {
    this.scrolls.push(sc);
  }
}

type Phone = ClientSession & { sent: ServerMessage[]; bins: Uint8Array[]; doms: Uint8Array[] };

function testHub(t: TestContext, dom = true) {
  const asideHome = mkdtempSync(join(tmpdir(), 'tether-test-hub-dom-'));
  const hub = new Hub({ asideBin: join(asideHome, 'unused'), asideHome, asideProfile: null, jpegQuality: 60, maxFps: 24 } as Config, () => {});
  const driver = new FakeDriver();
  if (!dom) delete driver.capabilities.dom;
  const internals = hub as unknown as { driver: BrowserDriver; driverStatus: string; wire(d: BrowserDriver): void };
  internals.wire(driver as unknown as BrowserDriver);
  internals.driver = driver as unknown as BrowserDriver;
  internals.driverStatus = 'ready';
  t.after(async () => {
    await hub.shutdown();
    rmSync(asideHome, { recursive: true, force: true });
  });
  const phone = (ackTimeoutMs?: number): Phone => {
    const sent: ServerMessage[] = [];
    const bins: Uint8Array[] = [];
    const doms: Uint8Array[] = [];
    const domPump = new FramePump({ send: (b) => doms.push(b), bufferedAmount: () => 0 }, { maxInFlight: 4, ackTimeoutMs });
    domPump.setKeyed(true);
    const s = {
      authed: true,
      viewing: false,
      viewport: null,
      codec: 'jpeg',
      mode: 'frames',
      domBlocked: false,
      domLive: false,
      rtc: null,
      sent,
      bins,
      doms,
      pump: new FramePump({ send: (b) => bins.push(b), bufferedAmount: () => 0 }),
      domPump,
      send: (m: ServerMessage) => sent.push(m),
      close: () => {},
    };
    hub.add(s as unknown as ClientSession);
    return s as unknown as Phone;
  };
  /** DOM batches are rewritten and gzipped in order, off the event loop: wait for them. */
  const flush = () => (hub as unknown as { domChain: Promise<void> }).domChain;
  return { hub, driver, phone, flush };
}

const snap = (doc = 7, extra: Partial<Extract<RawDom, { kind: 'snap' }>> = {}): RawDom => ({
  kind: 'snap',
  doc,
  url: 'https://site.test/a/page',
  base: 'https://site.test/a/page',
  root: {
    i: 1,
    n: 'html',
    c: [
      { i: 2, n: 'head', c: [{ i: 3, n: 'link', a: { rel: 'stylesheet', href: '/s.css', integrity: 'sha-x' } }] },
      { i: 4, n: 'body', c: [{ i: 5, n: 'img', a: { src: 'img/x.png', onerror: 'alert(1)' } }, { i: 6, n: 'a', a: { href: 'javascript:alert(1)' }, c: [{ i: 7, n: '#t', v: 'link' }] }] },
    ],
  },
  styles: ['.x { background: url(bg.png) }'],
  scroll: { x: 0, y: 40 },
  viewport: { width: 390, height: 700 },
  ts: 1000,
  ...extra,
});
const patch = (doc = 7, v = 'x'): RawDom => ({ kind: 'patch', doc, ops: [{ o: 'text', i: 7, v }], viewport: { width: 390, height: 700 }, ts: 2000 });
const types = (p: Phone) => p.sent.map((m) => m.t);
const payload = <T>(bytes: Uint8Array): T => JSON.parse(gunzipSync(decodeFrame(bytes).payload).toString()) as T;

test('M16 a DOM viewer asks for takes, never for screenshots, and starts at a snapshot', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const p = phone();
  const r = await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  assert.equal(r.mode, 'dom');
  assert.equal(driver.frameDemand, false);
  assert.equal(driver.domDemand, true);
  assert.equal(driver.snapshots, 1);
});

test('M16 a snapshot goes out as a keyframe with every URL rewritten to /res and the page base left out', async (t) => {
  const { hub, driver, phone, flush } = testHub(t);
  const p = phone();
  const { streamId } = await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  driver.emit('dom', snap());
  await flush();
  assert.equal(p.doms.length, 1);
  assert.equal(p.bins.length, 0, 'no picture for a DOM viewer');
  const { header } = decodeFrame(p.doms[0]!);
  assert.equal(header.kind, BinKind.DomSnapshot);
  assert.equal(header.streamId, streamId);
  assert.equal(header.seq, 1);
  assert.ok(header.flags & FrameFlags.KeyFrame);
  assert.deepEqual([header.viewportWidth, header.viewportHeight], [390, 700]);
  const s = payload<DomSnapshot & { base?: string }>(p.doms[0]!);
  assert.equal(s.base, undefined);
  assert.deepEqual(s.scroll, { x: 0, y: 40 });
  const key = hub.resources.runKey;
  const link = s.root.c![0]!.c![0]!;
  assert.match(link.a!.href!, new RegExp(`^/res/${key}/\\w+$`));
  assert.equal(link.a!.integrity, undefined, 'integrity cannot hold for rewritten CSS');
  const img = s.root.c![1]!.c![0]!;
  assert.match(img.a!.src!, new RegExp(`^/res/${key}/\\w+$`));
  assert.equal(img.a!.onerror, undefined);
  assert.equal(s.root.c![1]!.c![1]!.a, undefined, 'links are inert');
  assert.match(s.styles[0]!, new RegExp(`url\\("/res/${key}/\\w+"\\)`));
  assert.equal(hub.resources.lookup(key, img.a!.src!.split('/')[3]!)?.url, 'https://site.test/a/img/x.png');
  assert.equal(hub.resources.lookup(key, link.a!.href!.split('/')[3]!)?.kind, 'css');
  assert.ok(types(p).includes('dom.state'));
  assert.deepEqual(p.sent.find((m) => m.t === 'dom.state'), { t: 'dom.state', streamId, status: 'live' });
});

test('M16 a patch the window has no room for breaks the chain: the viewer waits for a new snapshot', async (t) => {
  const { hub, driver, phone, flush } = testHub(t);
  const p = phone();
  const { streamId } = await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  driver.emit('dom', snap());
  for (let k = 0; k < 3; k++) driver.emit('dom', patch(7, `v${k}`));
  await flush();
  assert.equal(p.doms.length, 4, 'snapshot and three patches fill the window of 4');
  const asked = driver.snapshots;
  driver.emit('dom', patch(7, 'dropped'));
  driver.emit('dom', patch(7, 'more'));
  await flush();
  assert.equal(driver.snapshots, asked + 1, 'a dropped patch asks for one snapshot (not one per patch)');
  hub.onEvent(p, { t: 'dom.ack', streamId, seq: 4 });
  driver.emit('dom', patch(7, 'after'));
  await flush();
  assert.equal(p.doms.length, 4, 'deltas after a drop are not sent');
  driver.emit('dom', snap());
  await flush();
  assert.equal(p.doms.length, 5);
  assert.equal(decodeFrame(p.doms[4]!).header.kind, BinKind.DomSnapshot);
  assert.equal(decodeFrame(p.doms[4]!).header.seq, 8, 'seq counts every batch of the stream, sent or dropped');
});

test('M16 a patch of a document the phones never got asks for a snapshot instead', async (t) => {
  const { hub, driver, phone, flush } = testHub(t);
  const p = phone();
  await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  driver.emit('dom', snap(7));
  driver.emit('dom', patch(8));
  await flush();
  assert.equal(p.doms.length, 1);
  assert.equal(driver.snapshots, 2);
});

test('M16 view.mode switches one socket and sends view.started again; pictures resume from the latest frame', async (t) => {
  const { hub, driver, phone, flush } = testHub(t);
  const p = phone();
  const { streamId } = await hub.handlers['view.start'](p, { tabId: 'A', viewport });
  driver.emit('frame', { data: Buffer.from('jpeg'), codec: Codec.Jpeg, viewport: { width: 390, height: 700 }, ts: 1 });
  assert.equal(p.bins.length, 1);
  assert.equal(driver.domDemand, false);

  assert.deepEqual(await hub.handlers['view.mode'](p, { mode: 'dom' }), { streamId, mode: 'dom' });
  assert.deepEqual(p.sent.filter((m) => m.t === 'view.started').length, 2);
  assert.equal(driver.snapshots, 1);
  assert.equal(driver.domDemand, true);
  assert.equal(driver.frameDemand, false);
  driver.emit('dom', snap());
  await flush();
  assert.equal(p.doms.length, 1);

  assert.deepEqual(await hub.handlers['view.mode'](p, { mode: 'frames' }), { streamId, mode: 'frames' });
  assert.deepEqual(p.sent.filter((m) => m.t === 'view.started').length, 3);
  assert.equal(p.bins.length, 2, 'the latest picture at once');
  assert.equal(driver.frameDemand, true);
  assert.equal(driver.domDemand, false);
});

test('M16 input is accepted once the first snapshot of the stream is taken', async (t) => {
  const { hub, driver, phone, flush } = testHub(t);
  const p = phone();
  const { streamId } = await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  await hub.onEvent(p, { t: 'input.key', streamId, key: 'Tab' });
  await hub.onEvent(p, { t: 'input.touch', streamId, phase: 'start', points: [{ id: 1, x: 0.5, y: 0.5 }] });
  assert.equal(driver.inputs.length, 0, 'nothing on screen yet');
  driver.emit('dom', snap());
  await flush();
  await hub.onEvent(p, { t: 'input.key', streamId, key: 'Tab' });
  await hub.onEvent(p, { t: 'input.touch', streamId, phase: 'start', points: [{ id: 1, x: 0.5, y: 0.5 }] });
  assert.deepEqual(driver.inputs.map((i) => i.type), ['key', 'touch']);
  assert.deepEqual(driver.inputs[1], { type: 'touch', phase: 'start', points: [{ id: 1, x: 195, y: 350 }] });
});

test('M16 a second viewer on pictures still gets frames, byte for byte as before', async (t) => {
  const { hub, driver, phone, flush } = testHub(t);
  const html = phone();
  const pics = phone();
  await hub.handlers['view.start'](html, { tabId: 'A', viewport, mode: 'dom' });
  const { streamId } = await hub.handlers['view.start'](pics, { tabId: 'A', viewport, join: true });
  assert.equal(driver.frameDemand, true);
  assert.equal(driver.domDemand, true);
  driver.emit('frame', { data: Buffer.from('jpeg-bytes'), codec: Codec.Jpeg, viewport: { width: 390, height: 700 }, ts: 123 });
  driver.emit('dom', snap());
  await flush();
  assert.equal(html.bins.length, 0);
  assert.equal(pics.doms.length, 0);
  assert.equal(html.doms.length, 1);
  const expected = encodeFrame({ kind: BinKind.VideoFrame, codec: Codec.Jpeg, streamId, seq: 1, viewportWidth: 390, viewportHeight: 700, flags: FrameFlags.StreamStart, captureTs: 123 }, Buffer.from('jpeg-bytes'));
  assert.deepEqual(pics.bins, [expected]);
});

test('M16 a snapshot over the cap: dom.state unavailable too_large, and no more takes for that phone', async (t) => {
  const { hub, driver, phone, flush } = testHub(t);
  const p = phone();
  const { streamId } = await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  const noise = [{ i: 100, n: '#t', v: randomBytes(700 * 1024).toString('base64') }];
  driver.emit('dom', snap(7, { root: { i: 1, n: 'html', c: [{ i: 2, n: 'body', c: noise }] } }));
  await flush();
  assert.equal(p.doms.length, 0);
  assert.deepEqual(p.sent.find((m) => m.t === 'dom.state'), { t: 'dom.state', streamId, status: 'unavailable', reason: 'too_large' });
  assert.equal(driver.domDemand, false);
  // The phone answers with view.mode frames: pictures from then on.
  await hub.handlers['view.mode'](p, { mode: 'frames' });
  assert.equal(driver.frameDemand, true);
});

test('M16 takes that time out are reported to DOM viewers as unavailable', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const p = phone();
  const { streamId } = await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  driver.emit('domFail', 'timeout', 'timeout');
  assert.deepEqual(p.sent.find((m) => m.t === 'dom.state'), { t: 'dom.state', streamId, status: 'unavailable', reason: 'timeout' });
});

test('M16 without the capability: view.start falls back to pictures, view.mode dom is unsupported', async (t) => {
  const { hub, driver, phone } = testHub(t, false);
  const p = phone();
  const r = await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  assert.equal(r.mode, 'frames');
  assert.equal(driver.frameDemand, true);
  await assert.rejects(hub.handlers['view.mode'](p, { mode: 'dom' }), { code: 'unsupported' });
  await assert.rejects(hub.handlers['view.mode'](p, { mode: 'html' as never }), { code: 'bad_request' });
  assert.equal(hub.capabilities.dom, undefined);
});

test('M16 a resize starts a new stream: DOM viewers get view.started and a fresh snapshot is asked for', async (t) => {
  const { hub, driver, phone, flush } = testHub(t);
  const p = phone();
  await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  driver.emit('dom', snap());
  await flush();
  const asked = driver.snapshots;
  await hub.onEvent(p, { t: 'view.resize', viewport: { ...viewport, height: 600 } });
  assert.equal(driver.snapshots, asked + 1);
  const started = p.sent.filter((m): m is Extract<ServerMessage, { t: 'view.started' }> => m.t === 'view.started');
  assert.equal(started.length, 2);
  driver.emit('dom', patch());
  await flush();
  assert.equal(p.doms.length, 1, 'no patch of the old stream on the new one');
  driver.emit('dom', snap());
  await flush();
  assert.equal(decodeFrame(p.doms[1]!).header.streamId, started[1]!.streamId);
  assert.equal(decodeFrame(p.doms[1]!).header.seq, 1);
});

test('M16 view.mode dom on a socket that mirrors already asks for a fresh snapshot (the phone lost its chain)', async (t) => {
  const { hub, driver, phone, flush } = testHub(t);
  const p = phone();
  const { streamId } = await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  driver.emit('dom', snap());
  await flush();
  const asked = driver.snapshots;
  assert.deepEqual(await hub.handlers['view.mode'](p, { mode: 'dom' }), { streamId, mode: 'dom' });
  assert.equal(driver.snapshots, asked + 1);
  assert.equal(p.sent.filter((m) => m.t === 'view.started').length, 1, 'same stream, no new view.started');
  hub.onEvent(p, { t: 'dom.ack', streamId, seq: 1 });
  driver.emit('dom', patch());
  await flush();
  assert.equal(p.doms.length, 1, 'no patch until the snapshot');
  driver.emit('dom', snap());
  await flush();
  assert.equal(p.doms.length, 2);
});

test('B-031 a patch taken after the page base changed (pushState, <base>) resolves its URLs against the new base', async (t) => {
  const { hub, driver, phone, flush } = testHub(t);
  const p = phone();
  const { streamId } = await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  driver.emit('dom', snap());
  await flush();
  const key = hub.resources.runKey;
  const entry = (path: string) => hub.resources.lookup(key, path.split('/')[3]!);
  const s = payload<DomSnapshot>(p.doms[0]!);
  const oldImg = s.root.c![1]!.c![0]!.a!.src!;
  assert.equal(entry(oldImg)?.url, 'https://site.test/a/img/x.png');
  const added = (i: number): RawDom => ({
    kind: 'patch',
    doc: 7,
    ops: [
      { o: 'kids', i: 4, ids: [5, 6, i, i + 1], add: [{ i, n: 'img', a: { src: 'img/x.png', srcset: 'img/x2.png 2x', style: 'background: url(tile.png)' } }, { i: i + 1, n: 'link', a: { rel: 'stylesheet', href: 's.css' } }] },
      { o: 'attr', i: 5, k: 'src', v: 'pic.svg' },
      { o: 'css', i: 3, v: 'a { background: url(bg.png) }' },
      { o: 'styles', v: ['b { background: url(adopted.png) }'] },
    ],
    viewport: { width: 390, height: 700 },
    ts: 2000,
  });
  type Ops = { ops: [{ add: { a: Record<string, string> }[] }, { v: string }, { v: string }, { v: string[] }] };
  const cssUrl = (css: string) => entry(/url\("([^"]+)"\)/.exec(css)![1]!)?.url;
  const urls = (bytes: Uint8Array) => {
    const [kids, attr, css, styles] = payload<Ops>(bytes).ops;
    const img = kids.add[0]!.a;
    return [entry(img.src!)?.url, entry(img.srcset!.split(' ')[0]!)?.url, cssUrl(img.style!), entry(kids.add[1]!.a.href!)?.url, entry(attr.v)?.url, cssUrl(css.v), cssUrl(styles.v[0]!)];
  };
  const under = (dir: string) => ['img/x.png', 'img/x2.png', 'tile.png', 's.css', 'pic.svg', 'bg.png', 'adopted.png'].map((f) => `https://site.test/${dir}/${f}`);

  // The page went to /two/page with history.pushState: same document, no snapshot, a new base.
  driver.emit('dom', { ...added(9), base: 'https://site.test/two/page', url: 'https://site.test/two/page' } as RawDom);
  await flush();
  assert.equal(p.doms.length, 2);
  assert.equal(decodeFrame(p.doms[1]!).header.kind, BinKind.DomPatch);
  assert.deepEqual(urls(p.doms[1]!), under('two'));
  const newImg = payload<Ops>(p.doms[1]!).ops[0].add[0]!.a.src!;
  assert.notEqual(newImg, oldImg, 'not the image of the old directory');
  assert.equal(entry(newImg)?.referer, 'https://site.test/two/page', 'fetched as the page it is now');
  const sent = payload<{ base?: string; url?: string }>(p.doms[1]!);
  assert.equal(sent.base, undefined, 'the phone gets no page base');
  assert.equal(sent.url, undefined);

  // A patch that names no base (an older helper still in the page) keeps the last one known.
  driver.emit('dom', added(11));
  await flush();
  assert.deepEqual(urls(p.doms[2]!), under('two'));
  hub.onEvent(p, { t: 'dom.ack', streamId, seq: 3 });

  // A snapshot brings its own base, as before, and patches without one resolve against it.
  driver.emit('dom', snap(7, { url: 'https://site.test/three/page', base: 'https://site.test/three/page' }));
  await flush();
  const again = payload<DomSnapshot>(p.doms[3]!);
  assert.equal(entry(again.root.c![1]!.c![0]!.a!.src!)?.url, 'https://site.test/three/img/x.png');
  driver.emit('dom', added(13));
  await flush();
  assert.deepEqual(urls(p.doms[4]!), under('three'));
  assert.equal(driver.snapshots, 1, 'a changed base asks for no snapshot');
});

// ---------------------------------------------------------------- Phase 2: interaction

const tapped = (p: Phone) => p.sent.filter((m): m is Extract<ServerMessage, { t: 'dom.tapped' }> => m.t === 'dom.tapped');

test('M16b dom.tap reaches the driver with the streamed tab and is answered; refusals carry the reason', async (t) => {
  const { hub, driver, phone, flush } = testHub(t);
  const p = phone();
  const { streamId } = await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  await hub.onEvent(p, { t: 'dom.tap', streamId, doc: 7, node: 6, fx: 0.5, fy: 0.5, text: 'link' });
  assert.equal(driver.taps.length, 0, 'nothing on screen yet');
  assert.deepEqual(tapped(p).at(-1), { t: 'dom.tapped', streamId, ok: false, reason: 'stale' });
  driver.emit('dom', snap());
  await flush();
  await hub.onEvent(p, { t: 'dom.tap', streamId, doc: 7, node: 6, fx: 1.5, fy: -1, text: 'link' });
  assert.deepEqual(driver.taps, [{ tabId: 'A', doc: 7, node: 6, fx: 1, fy: 0, text: 'link' }], 'fractions clamped to the box');
  assert.deepEqual(tapped(p).at(-1), { t: 'dom.tapped', streamId, ok: true });
  driver.tapResult = { ok: false, reason: 'changed' };
  await hub.onEvent(p, { t: 'dom.tap', streamId, doc: 7, node: 6, fx: 0.5, fy: 0.5 });
  assert.deepEqual(tapped(p).at(-1), { t: 'dom.tapped', streamId, ok: false, reason: 'changed' });
  // Malformed: never reaches the driver.
  const n = driver.taps.length;
  for (const bad of [{ node: 0 }, { node: 1.5 }, { doc: 'x' }, { fx: Number.NaN }, { text: 'x'.repeat(201) }]) {
    await hub.onEvent(p, { t: 'dom.tap', streamId, doc: 7, node: 6, fx: 0.5, fy: 0.5, ...bad } as never);
  }
  assert.equal(driver.taps.length, n);
});

test('B-032 dom.tapped names the tap it answers (answers can overtake each other); no id, none echoed', async (t) => {
  const { hub, driver, phone, flush } = testHub(t);
  const p = phone();
  const first = await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  driver.emit('dom', snap());
  await flush();
  const streamId = first.streamId;
  const tap = { t: 'dom.tap', streamId, doc: 7, node: 6, fx: 0.5, fy: 0.5 } as const;
  await hub.onEvent(p, { ...tap, tap: 41 });
  assert.deepEqual(tapped(p).at(-1), { t: 'dom.tapped', streamId, ok: true, tap: 41 });
  driver.tapResult = { ok: false, reason: 'changed' };
  await hub.onEvent(p, { ...tap, tap: 42 });
  assert.deepEqual(tapped(p).at(-1), { t: 'dom.tapped', streamId, ok: false, reason: 'changed', tap: 42 });
  assert.deepEqual(driver.taps.at(-1), { tabId: 'A', doc: 7, node: 6, fx: 0.5, fy: 0.5 }, 'the id is the phone\'s own business, not the driver\'s');
  // A slow refusal of tap 1 is overtaken by tap 2's answer: each still says which tap it is for.
  let refuse!: (r: DomTapResult) => void;
  driver.domTap = async (tp) => {
    driver.taps.push(tp);
    return tp.node === 5 ? new Promise<DomTapResult>((res) => (refuse = res)) : { ok: true };
  };
  const slow = hub.onEvent(p, { ...tap, node: 5, tap: 1 });
  await hub.onEvent(p, { ...tap, tap: 2 });
  refuse({ ok: false, reason: 'changed' });
  await slow;
  assert.deepEqual(tapped(p).slice(-2), [
    { t: 'dom.tapped', streamId, ok: true, tap: 2 },
    { t: 'dom.tapped', streamId, ok: false, reason: 'changed', tap: 1 },
  ]);
  // An id that is no non-negative integer is not echoed, and the tap is clicked all the same.
  const n = driver.taps.length;
  for (const bad of ['x', 1.5, -1, null, 2 ** 53]) {
    await hub.onEvent(p, { ...tap, tap: bad } as never);
    assert.deepEqual(tapped(p).at(-1), { t: 'dom.tapped', streamId, ok: true });
  }
  assert.equal(driver.taps.length, n + 5);
  // Refused on arrival (a tap for the stream before this one): the id comes back too.
  const second = await hub.handlers['view.start'](p, { tabId: 'B', viewport, mode: 'dom' });
  driver.emit('dom', snap(8));
  await flush();
  await hub.onEvent(p, { ...tap, tap: 43 });
  assert.deepEqual(tapped(p).at(-1), { t: 'dom.tapped', streamId, ok: false, reason: 'stale', tap: 43 });
  assert.notEqual(second.streamId, streamId);
  assert.equal(driver.taps.length, n + 5);
});

test('M16b a tap for another tab or an older stream is refused on arrival (wrong-tab rejection)', async (t) => {
  const { hub, driver, phone, flush } = testHub(t);
  const p = phone();
  const first = await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  driver.emit('dom', snap(7));
  await flush();
  // The phone tapped tab A's mirror while the stream moved to tab B.
  const second = await hub.handlers['view.start'](p, { tabId: 'B', viewport, mode: 'dom' });
  driver.emit('dom', snap(8));
  await flush();
  await hub.onEvent(p, { t: 'dom.tap', streamId: first.streamId, doc: 7, node: 6, fx: 0.5, fy: 0.5 });
  assert.equal(driver.taps.length, 0);
  assert.deepEqual(tapped(p).at(-1), { t: 'dom.tapped', streamId: first.streamId, ok: false, reason: 'stale' });
  await hub.onEvent(p, { t: 'dom.tap', streamId: second.streamId, doc: 8, node: 6, fx: 0.5, fy: 0.5 });
  assert.equal(driver.taps.at(-1)?.tabId, 'B');
  // A socket on pictures cannot send DOM taps.
  const pics = phone();
  const { streamId } = await hub.handlers['view.start'](pics, { tabId: 'B', viewport, join: true });
  await hub.onEvent(pics, { t: 'dom.tap', streamId, doc: 8, node: 6, fx: 0.5, fy: 0.5 });
  assert.equal(driver.taps.length, 1);
});

test('M16b dom.scroll goes to the driver for the streamed tab; bad positions and stale streams are dropped', async (t) => {
  const { hub, driver, phone, flush } = testHub(t);
  const p = phone();
  const { streamId } = await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  driver.emit('dom', snap());
  await flush();
  await hub.onEvent(p, { t: 'dom.scroll', streamId, doc: 7, node: 0, x: 0, y: 812.6 });
  await hub.onEvent(p, { t: 'dom.scroll', streamId, doc: 7, node: 42, x: 3, y: 90 });
  for (const bad of [{ y: -5 }, { y: Number.POSITIVE_INFINITY }, { node: -1 }, { doc: 1.5 }, { streamId: streamId + 1 }]) {
    await hub.onEvent(p, { t: 'dom.scroll', streamId, doc: 7, node: 0, x: 0, y: 1, ...bad } as never);
  }
  assert.deepEqual(driver.scrolls, [
    { tabId: 'A', doc: 7, node: 0, x: 0, y: 813 },
    { tabId: 'A', doc: 7, node: 42, x: 3, y: 90 },
  ]);
});

test('M16b element scroll positions of a snapshot reach the phone', async (t) => {
  const { hub, driver, phone, flush } = testHub(t);
  const p = phone();
  await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  driver.emit('dom', snap(7, { scrolls: [{ i: 4, x: 0, y: 250 }] }));
  await flush();
  assert.deepEqual(payload<DomSnapshot>(p.doms[0]!).scrolls, [{ i: 4, x: 0, y: 250 }]);
});

test('B-002 the last HTML viewer leaving releases the page: mode switch, view.stop, disconnect, unavailable', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const p = phone();
  await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  assert.equal(driver.releases, 0);
  await hub.handlers['view.mode'](p, { mode: 'frames' });
  assert.equal(driver.releases, 1, 'HTML -> pictures with the phone still viewing');
  await hub.handlers['view.mode'](p, { mode: 'dom' });
  await hub.onEvent(p, { t: 'view.stop' });
  assert.equal(driver.releases, 2, 'view.stop');
  await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  hub.remove(p);
  assert.equal(driver.releases, 3, 'socket closed');
  const q = phone();
  await hub.handlers['view.start'](q, { tabId: 'A', viewport, mode: 'dom' });
  driver.emit('domFail', 'timeout', 'timeout');
  assert.equal(driver.releases, 4, 'the page cannot be mirrored: nobody mirrors it any more');
});

test('B-002 two HTML phones: the page is released only when the second one leaves; a picture viewer keeps its frames', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  const pic = phone();
  await hub.handlers['view.start'](a, { tabId: 'A', viewport, mode: 'dom' });
  await hub.handlers['view.start'](b, { tabId: 'A', viewport, mode: 'dom' });
  await hub.handlers['view.start'](pic, { tabId: 'A', viewport });
  await hub.handlers['view.mode'](a, { mode: 'frames' });
  assert.equal(driver.releases, 0, 'b still mirrors');
  assert.equal(driver.domDemand, true);
  hub.remove(b);
  assert.equal(driver.releases, 1);
  assert.equal(driver.domDemand, false);
  assert.equal(driver.frameDemand, true, 'pictures go on');
});

test('B-002 a full ack window stops the takes but keeps the mirror: no release while the viewer is there', async (t) => {
  const { hub, driver, phone, flush } = testHub(t);
  const p = phone();
  await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  driver.emit('dom', snap());
  for (let k = 0; k < 3; k++) driver.emit('dom', patch(7, `v${k}`));
  await flush();
  assert.equal(p.doms.length, 4, 'the window of 4 is full');
  (hub as unknown as { refreshDemand(): void }).refreshDemand();
  assert.equal(driver.domDemand, false, 'no capacity: no takes');
  assert.equal(driver.releases, 0, 'but the phone still mirrors');
});

/**
 * B-057: two HTML phones mirror one page, then `b` stops acking (a hidden page: its socket stays
 * open). `round` plays one second of a busy page: five patches, each acked by `a` only, and the
 * snapshot the hub asked for, if it asked. `b`'s window (4) is full and its lost-ack timeout has
 * passed when this returns, unless `alone`: then `b` is the only viewer. `mute`: `a` stops acking too.
 */
async function withSilentDomPeer(t: TestContext, alone = false) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { hub, driver, phone, flush } = testHub(t);
  const a = alone ? null : phone(30);
  const b = phone(30);
  let streamId = 0;
  for (const p of [a, b]) if (p) ({ streamId } = await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' }));
  const kinds = (p: Phone, from = 0) => p.doms.slice(from).map((x) => (decodeFrame(x).header.kind === BinKind.DomSnapshot ? 'snap' : 'patch'));
  const ackAll = (p: Phone) => hub.onEvent(p, { t: 'dom.ack', streamId, seq: decodeFrame(p.doms.at(-1)!).header.seq });
  let acking = true;
  const take = async (d: RawDom) => {
    driver.emit('dom', d);
    await flush();
    if (a && acking) await ackAll(a);
  };
  /** One second of the page; returns how many snapshots the hub asked the driver for in it. */
  const round = async (): Promise<number> => {
    t.mock.timers.tick(1100);
    const asked = driver.snapshots;
    for (let k = 0; k < 5; k++) await take(patch(7, `v${k}`));
    const n = driver.snapshots - asked;
    if (n) await take(snap());
    return n;
  };
  await take(snap());
  for (let k = 0; k < 3; k++) await take(patch(7, `w${k}`));
  assert.equal(b.doms.length, 4, "b's window of 4 is full");
  const asked = driver.snapshots;
  await take(patch(7, 'dropped'));
  assert.equal(driver.snapshots, asked + 1, 'b may only be slow: its dropped patch asks for a snapshot');
  await take(snap());
  return { driver, a, b, kinds, ackAll, take, round, mute: () => void (acking = false) };
}

test('B-057 a viewer that stops acking does not cost a healthy HTML viewer a snapshot a second', async (t) => {
  const { driver, a, b, kinds, round } = await withSilentDomPeer(t);
  const from = a!.doms.length;
  let asked = 0;
  for (let i = 0; i < 10; i++) asked += await round();
  assert.equal(b.domPump.stalled, true, "b's lost-ack timeout fired");
  assert.equal(asked, 0, `snapshots asked for in 10 s with a silent second viewer: ${asked}`);
  assert.deepEqual(kinds(a!, from), Array<string>(50).fill('patch'), 'the healthy viewer got every patch and no snapshot');
  assert.equal(a!.domPump.needKey, false, 'and its chain never broke');
  assert.equal(driver.domDemand, true, 'nor do the takes wait for the silent one');
});

test('B-057 a stalled HTML viewer gets a snapshot when it acks again, and patches after it', async (t) => {
  const { driver, b, kinds, ackAll, take, round } = await withSilentDomPeer(t);
  for (let i = 0; i < 3; i++) await round();
  assert.equal(b.domPump.needKey, true, 'it dropped patches meanwhile');
  const asked = driver.snapshots;
  const from = b.doms.length;
  // The page stands still now: no patch comes that would ask on its behalf.
  await ackAll(b);
  assert.equal(b.domPump.stalled, false);
  assert.equal(driver.snapshots, asked + 1, 'a snapshot for it at once');
  await take(patch(7, 'meanwhile'));
  assert.equal(driver.snapshots, asked + 1, 'asked once, not again for the patch it drops while that snapshot is taken');
  await take(snap());
  await ackAll(b);
  await take(patch(7, 'after'));
  assert.deepEqual(kinds(b, from), ['snap', 'patch'], 'it mirrors again from the snapshot on');
  assert.equal(driver.snapshots, asked + 1);
});

test('B-057 an ack from a stalled HTML viewer whose chain is whole asks for no snapshot', async (t) => {
  const { driver, b, ackAll, take } = await withSilentDomPeer(t);
  // The snapshot b was owed is parked behind its full window; the timeout passes and a patch takes both out.
  t.mock.timers.tick(40);
  await take(patch(7, 'next'));
  assert.equal(b.domPump.stalled, true);
  assert.equal(b.domPump.needKey, false, 'snapshot and patch were sent: nothing dropped since');
  const asked = driver.snapshots;
  await ackAll(b);
  assert.equal(b.domPump.stalled, false);
  assert.equal(driver.snapshots, asked);
});

test('B-057 a lone stalled HTML viewer is still resynced as before: a snapshot, at most once a second', async (t) => {
  const { b, kinds, round } = await withSilentDomPeer(t, true);
  const from = b.doms.length;
  const asked: number[] = [];
  for (let i = 0; i < 5; i++) asked.push(await round());
  assert.equal(b.domPump.stalled, true);
  assert.deepEqual(asked, [1, 1, 1, 1, 1], 'nobody else to protect: one snapshot per second of drops');
  assert.ok(kinds(b, from).filter((k) => k === 'snap').length >= 4, `snapshots sent to it: ${kinds(b, from).join(' ')}`);
});

test('B-057 two HTML viewers that both stopped acking are resynced as a lone one', async (t) => {
  const { a, b, round, mute } = await withSilentDomPeer(t);
  mute();
  const asked: number[] = [];
  for (let i = 0; i < 5; i++) asked.push(await round());
  assert.deepEqual([a!.domPump.stalled, b.domPump.stalled], [true, true]);
  assert.deepEqual(asked.slice(1), [1, 1, 1, 1], 'no viewer answers: one snapshot per second of drops, as for one');
});

test('F2 a take\'s stills go to the still store and out as pic ops with /res URLs; a snapshot keeps them on its placeholders', async (t) => {
  const { hub, driver, phone, flush } = testHub(t);
  const p = phone();
  await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  const root = { i: 1, n: 'html', c: [{ i: 4, n: 'body', c: [{ i: 8, n: 'canvas', box: [100, 50] as [number, number] }, { i: 9, n: 'canvas', box: [100, 50] as [number, number] }] }] };
  driver.emit('dom', snap(7, { root: structuredClone(root) }));
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const url = 'data:image/jpeg;base64,' + jpeg.toString('base64');
  // A take with no DOM change: only pictures (one read back, one cropped from the shot, one refused).
  driver.emit('dom', {
    kind: 'patch',
    doc: 7,
    ops: [],
    viewport: { width: 390, height: 700 },
    ts: 2000,
    pics: [
      { i: 8, data: url, w: 100, h: 50 },
      { i: 9, shot: true, w: 100, h: 50, crop: [0, 300, 390, 700] },
      { i: 8, data: 'data:image/svg+xml;base64,' + Buffer.from('<svg/>').toString('base64'), w: 1, h: 1 },
    ],
    shot: jpeg,
  });
  await flush();
  assert.equal(p.doms.length, 2);
  const ops = payload<{ ops: { o: string; i: number; pic: { src: string; crop?: number[] } }[] }>(p.doms[1]!).ops;
  assert.deepEqual(ops.map((o) => [o.o, o.i]), [['pic', 8], ['pic', 9]]);
  const key = hub.resources.runKey;
  for (const o of ops) assert.match(o.pic.src, new RegExp(`^/res/${key}/S\\w+$`));
  assert.deepEqual(ops[1]!.pic.crop, [0, 300, 390, 700]);
  assert.equal((await hub.resources.serve(hub.resources.lookup(key, ops[0]!.pic.src.split('/')[3]!)!)).mime, 'image/jpeg');
  // Nothing left (all refused): nothing sent.
  driver.emit('dom', { kind: 'patch', doc: 7, ops: [], viewport: { width: 390, height: 700 }, ts: 3000, pics: [{ i: 8, data: 'javascript:alert(1)', w: 1, h: 1 }] });
  await flush();
  assert.equal(p.doms.length, 2);
  // A snapshot of the same document: its placeholders carry what the phone showed.
  driver.emit('dom', snap(7, { root: structuredClone(root) }));
  await flush();
  const s = payload<DomSnapshot>(p.doms[2]!);
  const body = s.root.c![0]!;
  assert.equal(body.c![0]!.pic?.src, ops[0]!.pic.src);
  assert.deepEqual(body.c![1]!.pic?.crop, [0, 300, 390, 700]);
  // Another document: no pictures carried over, and the old stills are gone.
  driver.emit('dom', snap(8, { root: structuredClone(root) }));
  await flush();
  assert.equal(payload<DomSnapshot>(p.doms[3]!).root.c![0]!.c![0]!.pic, undefined);
  assert.equal(hub.resources.lookup(key, ops[0]!.pic.src.split('/')[3]!), null);
});

test('F2 a still over the per-take budget is reported to the driver (it comes again), the viewport shot is outside the budget and a refused one is reported too', async (t) => {
  const { hub, driver, phone, flush } = testHub(t);
  const p = phone();
  await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  const ids = Array.from({ length: 12 }, (_, k) => 20 + k);
  const box = (i: number) => ({ i, n: 'canvas', box: [100, 50] as [number, number] });
  driver.emit('dom', snap(7, { root: { i: 1, n: 'html', c: [{ i: 4, n: 'body', c: [...ids.map(box), box(14)] }] } }));
  // Twelve stills of ~95 KB: ten fit the 1 MB budget, two wait. A 300 KB shot beside them is not counted.
  const still = (n: number) => 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(95 * 1024, n)]).toString('base64');
  const shot = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300 * 1024, 1)]);
  const crop: [number, number, number, number] = [0, 0, 390, 700];
  driver.emit('dom', {
    kind: 'patch',
    doc: 7,
    ops: [],
    viewport: { width: 390, height: 700 },
    ts: 2000,
    pics: [{ i: 14, shot: true as const, w: 100, h: 50, crop }, ...ids.map((i) => ({ i, data: still(i), w: 100, h: 50 }))],
    shot,
  });
  await flush();
  const sent = payload<{ ops: { o: string; i: number }[] }>(p.doms[1]!).ops.map((o) => o.i);
  assert.deepEqual(sent, [14, ...ids.slice(0, 10)]);
  assert.deepEqual(driver.refused, [{ ids: ids.slice(10), shot: false }]);
  // A shot the store refuses (not a JPEG) is reported as such.
  driver.emit('dom', { kind: 'patch', doc: 7, ops: [], viewport: { width: 390, height: 700 }, ts: 3000, pics: [{ i: 14, shot: true as const, w: 100, h: 50, crop }], shot: Buffer.from('not a picture') });
  await flush();
  assert.deepEqual(driver.refused.at(-1), { ids: [], shot: true });
});

test('F2 a node a patch adds gets the still the bridge holds for it; stills go with the end of the HTML viewing (release) and the next snapshot does not point at them', async (t) => {
  const { hub, driver, phone, flush } = testHub(t);
  const p = phone();
  await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  driver.emit('dom', snap(7, { root: { i: 1, n: 'html', c: [{ i: 4, n: 'body', c: [{ i: 8, n: 'canvas', box: [100, 50] as [number, number] }] }] } }));
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  driver.emit('dom', { kind: 'patch', doc: 7, ops: [], viewport: { width: 390, height: 700 }, ts: 2000, pics: [{ i: 8, data: 'data:image/jpeg;base64,' + jpeg.toString('base64'), w: 100, h: 50 }] });
  await flush();
  const src = payload<{ ops: { pic: { src: string } }[] }>(p.doms[1]!).ops[0]!.pic.src;
  // A framework detaches and re-attaches the canvas: the kids op adds it again, the helper sends no still for it.
  driver.emit('dom', { kind: 'patch', doc: 7, ops: [{ o: 'kids', i: 4, ids: [8], add: [{ i: 8, n: 'canvas', box: [100, 50] }] }], viewport: { width: 390, height: 700 }, ts: 3000 });
  await flush();
  const kids = payload<{ ops: { o: string; add?: { i: number; pic?: { src: string } }[] }[] }>(p.doms[2]!).ops[0]!;
  assert.equal(kids.add![0]!.pic?.src, src);
  // The last DOM viewer leaves: the store and the bridge's record of what the phones had are cleared.
  const key = hub.resources.runKey;
  assert.ok(hub.resources.lookup(key, src.split('/')[3]!));
  await hub.onEvent(p, { t: 'view.stop' });
  assert.equal(hub.resources.lookup(key, src.split('/')[3]!), null);
});

test('P-cache-res a2 item 2: a DOM take of the old profile queued across a switch registers nothing under the new key', async (t) => {
  const { hub, driver, phone, flush } = testHub(t);
  const p = phone();
  await hub.handlers['view.start'](p, { tabId: 'A', viewport, mode: 'dom' });
  const internals = hub as unknown as {
    switchProfile: (v: { profileId: string; order: number }) => Promise<void>;
    settleProfileWaiters: (e?: unknown) => void;
  };
  driver.emit('dom', snap());
  const switching = internals.switchProfile.call(hub, { profileId: 'other', order: 1 });
  driver.emit('dom', snap(8)); // the outgoing driver keeps talking while it closes
  await flush();
  const byId = (hub.resources as unknown as { byId: Map<string, unknown> }).byId;
  assert.equal(byId.size, 0, 'no URL of profile A is registered under the new key');
  assert.equal(p.doms.length, 0, 'nothing of profile A goes out after the switch');
  internals.settleProfileWaiters.call(hub);
  await switching;
});
