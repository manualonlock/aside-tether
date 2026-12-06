import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { BinKind, Codec, FrameFlags, decodeFrame, encodeFrame, type ServerMessage, type Viewport } from '@aside-tether/protocol';
import type { BrowserDriver, DriverEvents, RawFrame, StreamOptions } from '../browser/driver.ts';
import type { Config } from '../config.ts';
import type { ClientSession } from './client-session.ts';
import { FramePump } from './frame-pump.ts';
import { H264Encoder, type EncodedUnit, type FrameEncoder } from './h264-encoder.ts';
import { alive, nalTypes, needsFfmpeg, probeSize, testJpegs } from './h264-testkit.ts';
import { Hub, type HubDeps } from './hub.ts';

const vpA: Viewport = { width: 390, height: 700, dpr: 2, mobile: true };
const vpB: Viewport = { width: 360, height: 640, dpr: 2, mobile: true };

class FakeDriver extends EventEmitter<DriverEvents> {
  kind = 'repl' as const;
  capabilities = { driver: 'repl' as const, touch: false, dialogs: false, mobileEmulation: false, maxFps: 15, agent: true };
  async startStream(opts: StreamOptions): Promise<{ tabId: string }> {
    return { tabId: opts.tabId ?? '1' };
  }
  async updateViewport(): Promise<void> {}
  async stopStream(): Promise<void> {}
  async close(): Promise<void> {}
  setFrameDemand(): void {}
}

type Meta = { streamId: number; seq: number; viewport: { width: number; height: number }; captureTs: number; flags: number };

/** Records what the hub asks of the encoder; `unit()` plays ffmpeg's output. */
class FakeEncoder implements FrameEncoder<Meta> {
  pushes: Meta[] = [];
  keyRequests: ('now' | 'throttled')[] = [];
  stops = 0;
  running = false;
  failing = false;
  private emitted = 0;
  private onUnit: (u: EncodedUnit<Meta>) => void;
  constructor(onUnit: (u: EncodedUnit<Meta>) => void) {
    this.onUnit = onUnit;
  }
  push(_jpeg: Buffer, meta: Meta): void {
    this.running = true;
    this.pushes.push(meta);
  }
  requestKeyframe(throttled = false, _reason?: string): void {
    this.keyRequests.push(throttled ? 'throttled' : 'now');
  }
  async stop(): Promise<void> {
    this.running = false;
    this.stops++;
    this.emitted = this.pushes.length; // like ffmpeg exiting: nothing stays inside
  }
  get inside(): number {
    return Math.max(0, this.pushes.length - this.emitted);
  }
  unit(meta: Meta, key: boolean, epochStart = key): void {
    this.emitted++;
    this.onUnit({ data: Buffer.from([0, 0, 0, 1, key ? 0x65 : 0x41, meta.seq]), key, epochStart, epoch: 1, size: { width: 780, height: 1400 }, meta });
  }
}

type Phone = ClientSession & { sent: ServerMessage[]; frames: Uint8Array[] };

function testHub(t: TestContext, opts: { h264?: 'fake' | 'ffmpeg' | 'none'; window?: number; ackTimeoutMs?: number; adaptive?: boolean } = {}) {
  const asideHome = mkdtempSync(join(tmpdir(), 'tether-test-hub-h264-'));
  let fake: FakeEncoder | null = null;
  const deps: HubDeps = {};
  if ((opts.h264 ?? 'fake') === 'fake') deps.h264Encoder = (onUnit) => (fake = new FakeEncoder(onUnit));
  if (opts.h264 === 'ffmpeg') deps.h264Encoder = (onUnit) => new H264Encoder({ onUnit });
  const hub = new Hub({ asideBin: join(asideHome, 'unused'), asideHome, asideProfile: null, jpegQuality: 60, maxFps: 24 } as Config, () => {}, deps);
  const driver = new FakeDriver();
  const internals = hub as unknown as { driver: BrowserDriver; driverStatus: string; wire(d: BrowserDriver): void };
  internals.wire(driver as unknown as BrowserDriver);
  internals.driver = driver as unknown as BrowserDriver;
  internals.driverStatus = 'ready';
  t.after(async () => {
    await hub.shutdown();
    rmSync(asideHome, { recursive: true, force: true });
  });
  const phone = (buffered: () => number = () => 0): Phone => {
    const sent: ServerMessage[] = [];
    const frames: Uint8Array[] = [];
    const pump = new FramePump({ send: (bytes) => frames.push(bytes), bufferedAmount: buffered }, opts.adaptive
        ? // Like ClientSession: H.264 window 3..12 sized for the bridge cap of 60 fps until the hub says otherwise.
          { maxInFlight: 2, keyedMaxInFlight: 3, keyedMaxInFlightCap: 12, keyedTargetFps: 60 }
        : { maxInFlight: opts.window ?? 2, ackTimeoutMs: opts.ackTimeoutMs });
    const s = { authed: true, viewing: false, viewport: null, codec: 'jpeg', sent, frames, pump, send: (m: ServerMessage) => sent.push(m), close: () => {} };
    hub.add(s as unknown as ClientSession);
    return s as unknown as Phone;
  };
  const frame = (data: Buffer = Buffer.from([0xff, 0xd8, 1, 2]), viewport = { width: vpA.width, height: vpA.height }, ts = 1000) => {
    const f: RawFrame = { data, codec: Codec.Jpeg, viewport, ts };
    driver.emit('frame', f);
  };
  return { hub, driver, phone, frame, encoder: () => fake, encoderInternal: () => (hub as unknown as { encoder: H264Encoder<Meta> | null }).encoder };
}

const decoded = (p: Phone) => p.frames.map((b) => decodeFrame(b));
const ack = (hub: Hub, p: Phone, streamId: number, seq: number) => hub.onEvent(p, { t: 'frame.ack', streamId, seq });

test('capabilities list h264 only when the bridge can encode it', (t) => {
  assert.deepEqual(testHub(t, { h264: 'none' }).hub.capabilities.codecs, ['jpeg']);
  assert.deepEqual(testHub(t).hub.capabilities.codecs, ['jpeg', 'h264']);
});

test('M8: Hub.start auto-enables H.264 when ffmpeg+libx264 is available unless disabled with --no-h264', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tether-test-h264-auto-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const baseCfg = {
    asideBin: join(dir, 'unused'),
    asideHome: dir,
    asideUserData: dir,
    asideProfile: null,
    driver: 'repl',
    frames: 'repl',
    cdpUrl: 'http://127.0.0.1:9',
    cdpPortFile: join(dir, 'no-port'),
    jpegQuality: 60,
    maxFps: 24,
    ffmpegBin: 'ffmpeg',
    rtc: false,
    rtcHost: null,
    rtcPorts: null,
    sitePatchesDir: null,
  } as Config;

  const logs: string[] = [];
  const hubWithFfmpeg = new Hub({ ...baseCfg, h264: true }, (m) => logs.push(m), { ffmpegHasH264: () => true });
  t.after(() => hubWithFfmpeg.shutdown());
  hubWithFfmpeg.start();
  assert.deepEqual(hubWithFfmpeg.capabilities.codecs, ['jpeg', 'h264']);
  assert.ok(logs.some((l) => /h264: available/.test(l)));

  const hubWithoutFfmpeg = new Hub({ ...baseCfg, h264: true }, () => {}, { ffmpegHasH264: () => false });
  t.after(() => hubWithoutFfmpeg.shutdown());
  hubWithoutFfmpeg.start();
  assert.deepEqual(hubWithoutFfmpeg.capabilities.codecs, ['jpeg']);

  let probed = false;
  const hubDisabled = new Hub({ ...baseCfg, h264: false }, () => {}, {
    ffmpegHasH264: () => {
      probed = true;
      return true;
    },
  });
  t.after(() => hubDisabled.shutdown());
  hubDisabled.start();
  assert.equal(probed, false, '--no-h264 skips ffmpeg probe');
  assert.deepEqual(hubDisabled.capabilities.codecs, ['jpeg']);
});

test('a JPEG and an H.264 viewer together: same stream, seq and viewport; JPEG bytes unchanged', async (t) => {
  const { hub, phone, frame, encoder } = testHub(t);
  const a = phone();
  const b = phone();
  const ra = await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  const rb = await hub.handlers['view.start'](b, { viewport: vpA, codec: 'h264', join: true });
  assert.deepEqual(ra, { streamId: 1, tabId: '1' }, 'a request without codec gets the old reply');
  assert.deepEqual(rb, { streamId: 1, tabId: '1', joined: true, codec: 'h264' });

  const jpeg = Buffer.from([0xff, 0xd8, 7, 7, 7]);
  frame(jpeg, { width: 390, height: 700 }, 1234.5);
  const expected = encodeFrame({ kind: BinKind.VideoFrame, codec: Codec.Jpeg, streamId: 1, seq: 1, viewportWidth: 390, viewportHeight: 700, flags: FrameFlags.StreamStart, captureTs: 1234.5 }, jpeg);
  assert.deepEqual(a.frames, [expected], 'the JPEG viewer gets exactly the bytes it got before H.264 existed');
  assert.deepEqual(b.frames, [], 'the H.264 viewer gets no JPEG');
  const enc = encoder()!;
  assert.deepEqual(enc.pushes, [{ streamId: 1, seq: 1, viewport: { width: 390, height: 700 }, captureTs: 1234.5, flags: FrameFlags.StreamStart }]);

  enc.unit(enc.pushes[0]!, true);
  assert.equal(a.frames.length, 1, 'the JPEG viewer gets no access unit');
  const [au] = decoded(b);
  assert.deepEqual(au!.header, { kind: 1, codec: Codec.H264, streamId: 1, seq: 1, viewportWidth: 390, viewportHeight: 700, flags: FrameFlags.StreamStart | FrameFlags.KeyFrame, captureTs: 1234.5 });
  assert.deepEqual([...au!.payload], [0, 0, 0, 1, 0x65, 1]);

  // Input from either phone is checked against the one shared stream.
  assert.equal((hub as unknown as { acceptsInput(s: ClientSession, id: number): boolean }).acceptsInput(b, 1), true);
});

test('drop-until-key: a full window drops deltas until a keyframe and asks for one', async (t) => {
  const { hub, phone, frame, encoder } = testHub(t);
  const b = phone();
  await hub.handlers['view.start'](b, { tabId: '1', viewport: vpA, codec: 'h264' });
  frame();
  const enc = encoder()!;
  // Units that arrive faster than the window, whatever the cause (here played directly; normally
  // the hub holds frames back before the encoder, so this is the safety net).
  const meta = (seq: number) => ({ streamId: 1, seq, viewport: { width: 390, height: 700 }, captureTs: 1000, flags: 0 });
  const [m1, m2, m3, m4, m5, m6] = [1, 2, 3, 4, 5, 6].map(meta);
  enc.keyRequests = [];
  enc.unit(m1!, true);
  enc.unit(m2!, false);
  enc.unit(m3!, false); // window (2) full: dropped, the chain is broken
  assert.deepEqual(decoded(b).map((f) => f.header.seq), [1, 2]);
  assert.deepEqual(enc.keyRequests, ['throttled']);
  await ack(hub, b, 1, 2);
  enc.unit(m4!, false); // room again, but 4 needs 3
  assert.deepEqual(decoded(b).map((f) => f.header.seq), [1, 2]);
  enc.unit(m5!, true, true);
  enc.unit(m6!, false);
  assert.deepEqual(decoded(b).map((f) => [f.header.seq, f.header.flags & FrameFlags.KeyFrame]), [[1, 2], [2, 0], [5, 2], [6, 0]]);
});

test('faster capture than the window: frames are skipped before the encoder, never mid-chain', async (t) => {
  // CDP pushes 40+ fps; a phone acks ~2 frames per round trip. Dropping deltas after encoding would
  // mean a keyframe wait (about 1 s) every time: the skip has to happen before the encoder.
  const { hub, phone, frame, encoder } = testHub(t);
  const b = phone();
  await hub.handlers['view.start'](b, { tabId: '1', viewport: vpA, codec: 'h264' });
  frame();
  const enc = encoder()!;
  enc.keyRequests = [];
  enc.unit(enc.pushes[0]!, true); // seq 1 in flight
  frame(); // seq 2: one slot left, nothing inside the encoder: encoded
  frame(); // seq 3: the one slot is taken by seq 2 inside the encoder: held
  enc.unit(enc.pushes[1]!, false); // seq 2 in flight: the window is full
  frame(); // seq 4 replaces the held seq 3
  assert.deepEqual(enc.pushes.map((m) => m.seq), [1, 2]);
  await ack(hub, b, 1, 2);
  assert.deepEqual(enc.pushes.map((m) => m.seq), [1, 2, 4], 'the newest held frame goes in on the ack');
  enc.unit(enc.pushes[2]!, false);
  assert.deepEqual(decoded(b).map((f) => f.header.seq), [1, 2, 4]);
  assert.equal(b.pump.needKey, false, 'the chain never broke');
  assert.deepEqual(enc.keyRequests, [], 'so no keyframe restart was asked for');
});

test('while a viewer waits for its keyframe, the encoder is not fed past its window either', async (t) => {
  const { hub, phone, frame, encoder } = testHub(t);
  const b = phone();
  await hub.handlers['view.start'](b, { tabId: '1', viewport: vpA, codec: 'h264' });
  for (let i = 0; i < 5; i++) frame(); // the viewer waits for a keyframe with an empty window (2)
  const enc = encoder()!;
  assert.deepEqual(enc.pushes.map((m) => m.seq), [1, 2], 'two frames fill the window; the rest wait');
  enc.unit(enc.pushes[0]!, true);
  enc.unit(enc.pushes[1]!, false);
  await ack(hub, b, 1, 2);
  assert.deepEqual(enc.pushes.map((m) => m.seq), [1, 2, 5], 'the newest waiting frame follows the ack');
  enc.unit(enc.pushes[2]!, false);
  assert.deepEqual(decoded(b).map((f) => f.header.seq), [1, 2, 5]);
  assert.equal(b.pump.needKey, false, 'the chain that started with the keyframe holds');
});

/**
 * B-004: two H.264 phones in sync on stream 1, then `b` stops acking. `round` plays one capture
 * through the encoder and acks it on `a` only; it returns false when the hub held the capture back.
 */
async function withSilentPeer(t: TestContext, bBuffered?: () => number) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { hub, phone, frame, encoder } = testHub(t, { ackTimeoutMs: 30 });
  const a = phone();
  const b = phone(bBuffered);
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA, codec: 'h264' });
  await hub.handlers['view.start'](b, { viewport: vpA, codec: 'h264', join: true });
  frame();
  const enc = encoder()!;
  enc.unit(enc.pushes[0]!, true);
  await ack(hub, a, 1, 1);
  await ack(hub, b, 1, 1);
  const round = async (key = false): Promise<boolean> => {
    const n = enc.pushes.length;
    frame();
    if (enc.pushes.length === n) return false;
    const m = enc.pushes.at(-1)!;
    enc.unit(m, key);
    await ack(hub, a, m.streamId, m.seq);
    return true;
  };
  // b's window (2) fills and the next captures are held for it; then its lost-ack timeout passes.
  for (let i = 0; i < 4; i++) await round();
  assert.deepEqual(enc.pushes.map((m) => m.seq), [1, 2, 3], 'held while b may only be slow');
  t.mock.timers.tick(40);
  enc.keyRequests = [];
  return { hub, a, b, enc, round };
}

test('B-004 a viewer that stops acking does not hold back another H.264 viewer', async (t) => {
  const { a, enc, round } = await withSilentPeer(t);
  const before = enc.pushes.length;
  for (let i = 0; i < 10; i++) await round();
  const pushed = enc.pushes.slice(before).map((m) => m.seq);
  assert.ok(pushed.length >= 8, `captures encoded after the timeout: ${pushed.length} of 10`);
  assert.deepEqual(decoded(a).map((f) => f.header.seq).slice(-pushed.length), pushed, 'the healthy viewer got every one of them');
  assert.equal(a.pump.needKey, false, 'and its chain never broke');
});

test('B-004 a stalled viewer does not ask for keyframes', async (t) => {
  const { b, enc, round } = await withSilentPeer(t);
  for (let i = 0; i < 10; i++) await round();
  assert.equal(b.pump.needKey, true, 'it dropped deltas meanwhile');
  assert.deepEqual(enc.keyRequests, [], 'no encoder restart for a viewer that does not answer');
});

test('B-004 a stalled viewer catches up when it acks again', async (t) => {
  const { hub, b, enc, round } = await withSilentPeer(t);
  for (let i = 0; i < 10; i++) await round();
  const latest = enc.pushes.at(-1)!.seq;
  const before = enc.pushes.length;
  const got = decoded(b).map((f) => f.header.seq);
  await ack(hub, b, 1, got.at(-1)!);
  assert.equal(b.pump.stalled, false);
  assert.equal(enc.keyRequests.at(-1), 'now', 'a keyframe for it at once');
  assert.deepEqual(enc.pushes.slice(before).map((m) => m.seq), [latest], 'the latest capture goes in again');
  enc.unit(enc.pushes.at(-1)!, true);
  assert.deepEqual(decoded(b).map((f) => [f.header.seq, f.header.flags & FrameFlags.KeyFrame]).at(-1), [latest, FrameFlags.KeyFrame]);
  assert.equal(b.pump.needKey, false);
});

/**
 * B-037: `b` is stalled with a full socket buffer when `a` moves the stream to another tab. The new
 * stream's keyframe cannot reach `b` and the deltas after it break its chain.
 */
async function withSilentPeerOnNewStream(t: TestContext, bFull: boolean) {
  let full = false;
  const peer = await withSilentPeer(t, () => (full ? 1e7 : 0));
  const { hub, a, b, enc, round } = peer;
  full = bFull;
  for (let i = 0; i < 3; i++) await round();
  assert.equal(b.pump.stalled, true, 'the lost-ack timeout fired on stream 1');
  const lastSeen = decoded(b).at(-1)!.header;
  assert.equal(lastSeen.streamId, 1);
  await hub.handlers['view.start'](a, { tabId: '2', viewport: vpA, codec: 'h264' });
  assert.equal(await round(true), true, 'the first capture of stream 2 is not held for b');
  for (let i = 0; i < 3; i++) await round();
  enc.keyRequests = [];
  return { ...peer, lastSeen, drain: () => void (full = false) };
}

test('B-037 a stalled viewer that missed a new stream gets its keyframe when it acks again', async (t) => {
  const { hub, b, enc, lastSeen, drain } = await withSilentPeerOnNewStream(t, true);
  assert.deepEqual(decoded(b).filter((f) => f.header.streamId === 2), [], 'nothing of stream 2 got through the full socket');
  assert.equal(b.pump.needKey, true);
  // The socket drains; the phone acks the last frame it has, which is of stream 1.
  drain();
  const latest = enc.pushes.at(-1)!;
  const before = enc.pushes.length;
  await ack(hub, b, 1, lastSeen.seq);
  assert.equal(b.pump.stalled, false, 'any ack shows the peer is alive');
  assert.equal(enc.keyRequests.at(-1), 'now', 'a keyframe of stream 2 for it at once');
  assert.deepEqual(enc.pushes.slice(before), [latest], 'the latest capture goes in again');
  enc.unit(enc.pushes.at(-1)!, true);
  const got = decoded(b).at(-1)!.header;
  assert.deepEqual([got.streamId, got.seq, got.flags & FrameFlags.KeyFrame], [2, latest.seq, FrameFlags.KeyFrame]);
  assert.equal(b.pump.needKey, false);
});

test('B-037 a stalled viewer that never acks again does not hold back the new stream', async (t) => {
  for (const bFull of [true, false]) {
    const { a, b, enc, round } = await withSilentPeerOnNewStream(t, bFull);
    const before = enc.pushes.length;
    for (let i = 0; i < 10; i++) await round();
    const pushed = enc.pushes.slice(before).map((m) => m.seq);
    assert.equal(pushed.length, 10, `socket full ${bFull}: every capture of stream 2 is encoded`);
    assert.deepEqual(decoded(a).map((f) => f.header.seq).slice(-10), pushed, 'the healthy viewer got every one of them');
    assert.equal(a.pump.needKey, false);
    assert.equal(b.pump.stalled, true);
    assert.deepEqual(enc.keyRequests, [], 'no encoder restart for a viewer that does not answer');
    t.mock.timers.reset();
  }
});

/**
 * B-038: `b` is stalled with a full socket buffer and nothing in flight. One late ack arrives (for
 * the frame before the last it was sent, of stream 1) while the buffer is still full, then it is
 * silent again. `newStream`: `a` moved the stream to another tab meanwhile, so that ack is for a
 * stream that ended. `lastSeen` is the frame it has yet to ack.
 */
async function withLateAckThenSilence(t: TestContext, newStream: boolean) {
  let full = false;
  const buffered = () => (full ? 1e7 : 0);
  let peer: Awaited<ReturnType<typeof withSilentPeer>>;
  if (newStream) {
    // Same as withSilentPeerOnNewStream(t, true), with the buffer in this function's hands.
    peer = await withSilentPeer(t, buffered);
    full = true;
    for (let i = 0; i < 3; i++) await peer.round();
    await peer.hub.handlers['view.start'](peer.a, { tabId: '2', viewport: vpA, codec: 'h264' });
    assert.equal(await peer.round(true), true, 'the first capture of stream 2 is not held for b');
    for (let i = 0; i < 3; i++) await peer.round();
  } else {
    peer = await withSilentPeer(t, buffered);
    full = true;
    for (let i = 0; i < 3; i++) await peer.round();
  }
  const { hub, b, enc, round } = peer;
  assert.equal(b.pump.stalled, true, 'the lost-ack timeout fired');
  assert.deepEqual(b.pump.state, { inFlight: 0, buffered: 1e7 }, 'nothing in flight, the socket is full');
  const lastSeen = decoded(b).at(-1)!.header;
  assert.equal(lastSeen.streamId, 1);
  await ack(hub, b, 1, lastSeen.seq - 1);
  assert.equal(b.pump.stalled, false, 'the late ack shows the peer alive');
  for (let i = 0; i < 3; i++) assert.equal(await round(), false, 'held while b may only be slow');
  t.mock.timers.tick(40);
  enc.keyRequests = [];
  return { ...peer, lastSeen, drain: () => void (full = false) };
}

test('B-038 a viewer that acks once with a full socket and goes silent does not hold back the other viewer', async (t) => {
  for (const newStream of [false, true]) {
    const { a, b, enc, round } = await withLateAckThenSilence(t, newStream);
    const before = enc.pushes.length;
    for (let i = 0; i < 10; i++) await round();
    const pushed = enc.pushes.slice(before).map((m) => m.seq);
    assert.ok(pushed.length >= 9, `new stream ${newStream}: captures encoded after the timeout: ${pushed.length} of 10`);
    assert.deepEqual(decoded(a).map((f) => f.header.seq).slice(-pushed.length), pushed, 'the healthy viewer got every one of them');
    assert.equal(a.pump.needKey, false, 'and its chain never broke');
    assert.equal(b.pump.stalled, true, `new stream ${newStream}: b is latched again`);
    assert.deepEqual(enc.keyRequests, [], 'no encoder restart for a viewer that does not answer');
    t.mock.timers.reset();
  }
});

test('B-038 a viewer latched with a full socket catches up when it drains and acks', async (t) => {
  for (const newStream of [false, true]) {
    const { hub, b, enc, round, lastSeen, drain } = await withLateAckThenSilence(t, newStream);
    for (let i = 0; i < 10; i++) await round();
    assert.equal(b.pump.stalled, true, `new stream ${newStream}: b is latched again`);
    assert.equal(b.pump.needKey, true);
    drain();
    const latest = enc.pushes.at(-1)!;
    const before = enc.pushes.length;
    await ack(hub, b, 1, lastSeen.seq);
    assert.equal(b.pump.stalled, false);
    assert.equal(enc.keyRequests.at(-1), 'now', 'a keyframe for it at once');
    assert.deepEqual(enc.pushes.slice(before), [latest], 'the latest capture goes in again');
    enc.unit(enc.pushes.at(-1)!, true);
    const got = decoded(b).at(-1)!.header;
    assert.deepEqual([got.streamId, got.seq, got.flags & FrameFlags.KeyFrame], [newStream ? 2 : 1, latest.seq, FrameFlags.KeyFrame]);
    assert.equal(b.pump.needKey, false);
    t.mock.timers.reset();
  }
});

test('B-038 a slow viewer whose acks keep coming inside the timeout is paced, never latched', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let full = false;
  const { hub, phone, frame, encoder } = testHub(t, { ackTimeoutMs: 30 });
  const a = phone();
  const b = phone(() => (full ? 1e7 : 0));
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA, codec: 'h264' });
  await hub.handlers['view.start'](b, { viewport: vpA, codec: 'h264', join: true });
  frame();
  const enc = encoder()!;
  enc.unit(enc.pushes[0]!, true);
  await ack(hub, a, 1, 1);
  await ack(hub, b, 1, 1);
  enc.keyRequests = [];
  // b's socket stays full for five timeouts, and an ack from it lands every 20 ms: slow, not silent.
  full = true;
  for (let i = 0; i < 8; i++) {
    t.mock.timers.tick(20);
    await ack(hub, b, 1, 1);
    frame();
    assert.deepEqual(enc.pushes.map((m) => m.seq), [1], `capture ${i} is held for b`);
    assert.equal(b.pump.stalled, false, `capture ${i}: not latched`);
  }
  full = false;
  frame();
  assert.equal(enc.pushes.length, 2, 'room again: the capture goes in');
  enc.unit(enc.pushes[1]!, false);
  assert.deepEqual(decoded(b).map((f) => f.header.seq), [1, enc.pushes[1]!.seq], 'b gets it as a delta');
  assert.equal(b.pump.needKey, false, 'the gate kept its chain whole');
  assert.deepEqual(enc.keyRequests, []);
  assert.equal(a.pump.stalled, false);
});

test('B-038 a viewer that joins with a full socket is waited for and starts when it drains', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let full = true;
  const { hub, phone, frame, encoder } = testHub(t, { ackTimeoutMs: 30 });
  const a = phone();
  const b = phone(() => (full ? 1e7 : 0));
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA, codec: 'h264' });
  frame();
  const enc = encoder()!;
  enc.unit(enc.pushes[0]!, true);
  await ack(hub, a, 1, 1);
  await hub.handlers['view.start'](b, { viewport: vpA, codec: 'h264', join: true });
  // It was never sent a frame, so it has no ack to come back with: latching it would leave it
  // without a keyframe (none is asked for a stalled viewer) after its socket drains.
  t.mock.timers.tick(40);
  frame();
  assert.equal(b.pump.stalled, false);
  assert.deepEqual(enc.pushes.map((m) => m.seq), [1], 'held for it');
  full = false;
  frame();
  enc.unit(enc.pushes.at(-1)!, true);
  const got = decoded(b).at(-1)!.header;
  assert.deepEqual([got.seq, got.flags & FrameFlags.KeyFrame], [enc.pushes.at(-1)!.seq, FrameFlags.KeyFrame]);
  assert.equal(b.pump.needKey, false);
});

test('B-004 a lone stalled viewer is paced as before', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { hub, phone, frame, encoder } = testHub(t, { ackTimeoutMs: 30 });
  const b = phone();
  await hub.handlers['view.start'](b, { tabId: '1', viewport: vpA, codec: 'h264' });
  frame();
  const enc = encoder()!;
  enc.unit(enc.pushes[0]!, true);
  await ack(hub, b, 1, 1);
  enc.keyRequests = [];
  // It stops acking: per timeout period the encoder gets one window (2) of captures, no more.
  for (let period = 0; period < 3; period++) {
    const n = enc.pushes.length;
    for (let i = 0; i < 6; i++) {
      frame();
      if (enc.pushes.length > n + i) enc.unit(enc.pushes.at(-1)!, false);
    }
    assert.equal(enc.pushes.length - n, 2, `period ${period}`);
    t.mock.timers.tick(40);
  }
  assert.deepEqual(enc.keyRequests, []);
  assert.equal(b.pump.needKey, false, 'the gate kept its chain whole');
});

test('a new encoder epoch makes every H.264 viewer wait for its keyframe', async (t) => {
  const { hub, phone, frame, encoder } = testHub(t, { window: 10 });
  const b = phone();
  await hub.handlers['view.start'](b, { tabId: '1', viewport: vpA, codec: 'h264' });
  for (let i = 0; i < 3; i++) frame();
  const enc = encoder()!;
  enc.unit(enc.pushes[0]!, true);
  // ffmpeg restarted, and its IDR was lost on the way: the delta after it must not be decoded on top of seq 1.
  enc.unit(enc.pushes[2]!, false, true);
  assert.deepEqual(decoded(b).map((f) => f.header.seq), [1]);
});

test('the encoder runs only while an H.264 socket views', async (t) => {
  const { hub, phone, frame, encoder } = testHub(t);
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  frame();
  assert.equal(encoder(), null, 'JPEG-only: no encoder at all');

  assert.deepEqual(await hub.handlers['view.codec'](b, { codec: 'h264' }), { streamId: 1, codec: 'h264' });
  frame();
  assert.equal(encoder(), null, 'a socket that does not view does not start it');
  await hub.handlers['view.start'](b, { viewport: vpA, join: true });
  assert.equal(b.codec, 'h264', 'a start without codec keeps the socket codec');
  frame();
  const enc = encoder()!;
  assert.equal(enc.running, true);

  await hub.onEvent(b, { t: 'view.stop' });
  assert.equal(enc.running, false, 'stopped when the last H.264 viewer stops');
  await hub.handlers['view.start'](b, { viewport: vpA, join: true });
  frame();
  assert.equal(enc.running, true);
  hub.remove(b);
  assert.equal(enc.running, false, 'stopped when the last H.264 viewer disconnects');
  assert.equal(a.viewing, true);
});

test('view.codec switches one socket mid-stream; the stream and the other viewer stay', async (t) => {
  const { hub, phone, frame, encoder } = testHub(t, { window: 10 });
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  await hub.handlers['view.start'](b, { viewport: vpA, join: true });
  frame();
  const startedBefore = [a.sent.length, b.sent.length];

  assert.deepEqual(await hub.handlers['view.codec'](b, { codec: 'h264' }), { streamId: 1, codec: 'h264' });
  const enc = encoder()!;
  assert.deepEqual(enc.pushes.map((m) => m.seq), [1], 'the latest frame is encoded at once, without waiting for a capture');
  frame();
  assert.deepEqual(enc.pushes.map((m) => m.seq), [1, 2]);
  enc.unit(enc.pushes[0]!, true);
  enc.unit(enc.pushes[1]!, false, false);
  assert.deepEqual([a.sent.length, b.sent.length], startedBefore, 'no view.started for anyone');
  assert.deepEqual(decoded(a).map((f) => [f.header.streamId, f.header.seq, f.header.codec]), [[1, 1, 1], [1, 2, 1]]);
  assert.deepEqual(decoded(b).map((f) => [f.header.streamId, f.header.seq, f.header.codec]), [[1, 1, 1], [1, 1, 4], [1, 2, 4]]);

  // Back to JPEG: the latest frame comes at once, so the picture never waits for a capture.
  assert.deepEqual(await hub.handlers['view.codec'](b, { codec: 'jpeg' }), { streamId: 1, codec: 'jpeg' });
  assert.deepEqual(decoded(b).at(-1)!.header.codec, Codec.Jpeg);
  assert.equal(decoded(b).at(-1)!.header.seq, 2);
  assert.equal(enc.running, false);
  await assert.rejects(hub.handlers['view.codec'](b, { codec: 'vp9' as 'h264' }), { code: 'bad_request' });
});

test('a still page: an H.264 viewer that joins gets a keyframe of the latest frame without a new capture', async (t) => {
  const { hub, phone, frame, encoder } = testHub(t, { window: 10 });
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA, codec: 'h264' });
  frame();
  frame();
  const enc = encoder()!;
  enc.unit(enc.pushes[0]!, true);
  enc.unit(enc.pushes[1]!, false);
  // The page stops painting (CDP screencast sends nothing more). A second phone joins.
  const keysBefore = enc.keyRequests.length;
  await hub.handlers['view.start'](b, { viewport: vpA, join: true, codec: 'h264' });
  assert.deepEqual(enc.keyRequests.slice(keysBefore), ['now']);
  assert.deepEqual(enc.pushes.map((m) => m.seq), [1, 2, 2], 'seq 2 goes in again, under its own seq');
  enc.unit(enc.pushes[2]!, true, true);
  assert.deepEqual(decoded(b).map((f) => [f.header.seq, f.header.codec, !!(f.header.flags & FrameFlags.KeyFrame)]), [[2, 4, true]]);
  assert.deepEqual(decoded(a).map((f) => [f.header.seq, !!(f.header.flags & FrameFlags.KeyFrame)]), [[1, true], [2, false], [2, true]], 'the first phone takes the new IDR as well');
});

test('a new stream has no latest frame to re-encode until its first capture', async (t) => {
  const { hub, phone, frame, encoder } = testHub(t, { window: 10 });
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA, codec: 'h264' });
  frame();
  const enc = encoder()!;
  await hub.handlers['view.start'](a, { tabId: '2', viewport: vpA, codec: 'h264' });
  await hub.handlers['view.start'](b, { viewport: vpA, join: true, codec: 'h264' });
  assert.deepEqual(enc.pushes.map((m) => [m.streamId, m.seq]), [[1, 1]], 'nothing of stream 1 is pushed into stream 2');
});

test('without H.264 support: view.start falls back to JPEG, view.codec is refused', async (t) => {
  const { hub, phone } = testHub(t, { h264: 'none' });
  const a = phone();
  assert.deepEqual(await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA, codec: 'h264' }), { streamId: 1, tabId: '1', codec: 'jpeg' });
  await assert.rejects(hub.handlers['view.codec'](a, { codec: 'h264' }), { code: 'unsupported' });
  assert.equal(a.codec, 'jpeg');
});

test('access units of a stream that ended are dropped; a new stream asks for a keyframe', async (t) => {
  const { hub, phone, frame, encoder } = testHub(t, { window: 10 });
  const b = phone();
  await hub.handlers['view.start'](b, { tabId: '1', viewport: vpA, codec: 'h264' });
  frame();
  const enc = encoder()!;
  enc.keyRequests = [];
  await hub.onEvent(b, { t: 'view.resize', viewport: vpB });
  assert.deepEqual(enc.keyRequests, ['now']);
  enc.unit(enc.pushes[0]!, true); // encoded from stream 1, arrives during stream 2
  assert.deepEqual(b.frames, []);
  frame(undefined, { width: vpB.width, height: vpB.height });
  enc.unit(enc.pushes[1]!, true);
  assert.deepEqual(decoded(b).map((f) => [f.header.streamId, f.header.viewportWidth]), [[2, 360]]);
});

test('end to end with ffmpeg: keyframe first, restart on resize, no ffmpeg left after the last viewer', needsFfmpeg, async (t) => {
  const { hub, phone, frame, encoderInternal } = testHub(t, { h264: 'ffmpeg', window: 100 });
  const a = phone();
  const b = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA });
  await hub.handlers['view.start'](b, { viewport: vpA, join: true, codec: 'h264' });
  const until = async (cond: () => boolean, what: string) => {
    const end = Date.now() + 5000;
    while (!cond()) {
      assert.ok(Date.now() < end, what);
      await sleep(10, undefined, { signal: t.signal });
    }
  };
  for (const [i, jpeg] of testJpegs(780, 1400, 3).entries()) {
    frame(jpeg, { width: 390, height: 700 }, 1000 + i);
    await until(() => b.frames.length === i + 1, `access unit ${i + 1}`);
  }
  const first = decoded(b);
  assert.deepEqual(first.map((f) => [f.header.streamId, f.header.seq, f.header.flags]), [[1, 1, FrameFlags.StreamStart | FrameFlags.KeyFrame], [1, 2, 0], [1, 3, 0]]);
  assert.deepEqual(nalTypes(Buffer.from(first[0]!.payload)).slice(0, 2), [7, 8]);
  assert.equal(probeSize(first.map((f) => Buffer.from(f.payload))), '780,1400');
  assert.equal(a.frames.length, 3, 'the JPEG viewer got every frame too');
  const pidA = encoderInternal()!.pid;

  // b joined last, so it owns the viewport (G-020): its resize restarts the stream.
  await hub.onEvent(b, { t: 'view.resize', viewport: vpB });
  for (const [i, jpeg] of testJpegs(720, 1280, 2).entries()) {
    frame(jpeg, { width: 360, height: 640 }, 2000 + i);
    await until(() => b.frames.length === 4 + i, `access unit ${i + 1} after the resize`);
  }
  const after = decoded(b).slice(3);
  assert.deepEqual(after.map((f) => [f.header.streamId, f.header.viewportWidth, f.header.flags & FrameFlags.KeyFrame]), [[2, 360, 2], [2, 360, 0]]);
  assert.equal(probeSize(after.map((f) => Buffer.from(f.payload))), '720,1280');
  const pidB = encoderInternal()!.pid;
  assert.notEqual(pidB, pidA);
  await until(() => !alive(pidA), 'the old ffmpeg exits');

  hub.remove(b);
  await until(() => !alive(pidB), 'no ffmpeg left after the last H.264 viewer leaves');
  assert.equal(encoderInternal()!.running, false);
});

test('while the encoder keeps failing to start, H.264 viewers get the JPEG frames; once it works again they get H.264', async (t) => {
  const { hub, phone, frame, encoder } = testHub(t);
  const p = phone();
  const r = await hub.handlers['view.start'](p, { tabId: '1', viewport: vpA, codec: 'h264' });
  frame(Buffer.from([0xff, 0xd8, 1, 1]));
  assert.equal(decoded(p).length, 0, 'a working encoder: nothing until its unit comes out');
  const enc = encoder()!;
  enc.failing = true;
  enc.stop();
  frame(Buffer.from([0xff, 0xd8, 2, 2]));
  const got = decoded(p);
  assert.equal(got.length, 1, 'the phone is not left without a picture');
  assert.equal(got[0]!.header.codec, Codec.Jpeg);
  assert.equal(got[0]!.header.streamId, r.streamId);
  assert.deepEqual([...got[0]!.payload], [0xff, 0xd8, 2, 2]);
  assert.ok(enc.pushes.length >= 2, 'the encoder is still fed, so it can come back');
  ack(hub, p, r.streamId, got[0]!.header.seq);
  enc.failing = false;
  frame(Buffer.from([0xff, 0xd8, 3, 3]));
  const last = enc.pushes.at(-1)!;
  enc.unit(last, true);
  const after = decoded(p).slice(1);
  assert.deepEqual(after.map((f) => f.header.codec), [Codec.H264], 'back on H.264, no JPEG once it works');
});

/** One H.264 frame sent straight through the phone's pump and acked `ms` later (Date is mocked). */
function rttSample(t: TestContext, p: Phone, streamId: number, seq: number, ms: number): void {
  p.pump.offer(streamId, seq, new Uint8Array([seq & 0xff]), true);
  t.mock.timers.tick(ms);
  p.pump.ack(streamId, seq);
}

test('P-fps the H.264 window targets the stream effective fps (asked fps, lowered by the driver cap), also for a phone that joins', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { hub, driver, phone } = testHub(t, { adaptive: true });
  // Bridge cap 24 (cfg), REPL screenshot capture cap 15 (driver), the phone's pump starts at 60.
  const a = phone();
  const r = await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA, codec: 'h264' });
  rttSample(t, a, r.streamId, 100, 300);
  assert.equal(a.pump.maxInFlight, 6, 'ceil(15 fps x 0.3 s) + 1, not the 12 of 60 fps');
  const b = phone();
  const rb = await hub.handlers['view.start'](b, { tabId: '1', viewport: vpA, codec: 'h264', join: true });
  assert.equal(rb.joined, true, 'joined the running stream');
  rttSample(t, b, rb.streamId, 200, 300);
  assert.equal(b.pump.maxInFlight, 6, 'a joining phone gets the same stream fps');
  // A faster capture path (60 fps) and a phone that asks for 10 fps: 10 wins.
  driver.capabilities.maxFps = 60;
  const c = phone();
  await hub.handlers['view.start'](a, { tabId: '2', viewport: vpA, codec: 'h264', maxFps: 10 });
  const rc = await hub.handlers['view.start'](c, { tabId: '2', viewport: vpA, codec: 'h264', join: true });
  rttSample(t, c, rc.streamId, 300, 300);
  assert.equal(c.pump.maxInFlight, 4, 'ceil(10 fps x 0.3 s) + 1');
});

test('P-fps a grown H.264 window goes back to 3 for JPEG fallback frames, and their acks do not change it once H.264 is back', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { hub, driver, phone, frame, encoder } = testHub(t, { adaptive: true });
  driver.capabilities.maxFps = 60; // stream fps = cfg cap 24
  const p = phone();
  const r = await hub.handlers['view.start'](p, { tabId: '1', viewport: vpA, codec: 'h264' });
  frame(Buffer.from([0xff, 0xd8, 1, 1]));
  const enc = encoder()!;
  enc.unit(enc.pushes.at(-1)!, true);
  t.mock.timers.tick(300);
  ack(hub, p, r.streamId, decoded(p).at(-1)!.header.seq);
  assert.equal(p.pump.maxInFlight, 9, 'ceil(24 x 0.3) + 1');
  enc.failing = true;
  enc.stop();
  const before = decoded(p).length;
  for (let i = 0; i < 6; i++) frame(Buffer.from([0xff, 0xd8, 2, i]));
  const jpegs = decoded(p).slice(before);
  assert.ok(jpegs.every((f) => f.header.codec === Codec.Jpeg));
  assert.equal(jpegs.length, 3, 'fallback JPEG frames keep the old window of 3');
  t.mock.timers.tick(20);
  for (const f of jpegs) ack(hub, p, r.streamId, f.header.seq);
  enc.failing = false;
  frame(Buffer.from([0xff, 0xd8, 3, 3]));
  enc.unit(enc.pushes.at(-1)!, true);
  assert.equal(decoded(p).at(-1)!.header.codec, Codec.H264);
  assert.equal(p.pump.maxInFlight, 9, 'the 20 ms JPEG acks were not taken as H.264 round trips');
});
