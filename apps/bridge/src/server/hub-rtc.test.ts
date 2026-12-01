import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Codec, decodeFrame, type ServerMessage, type Viewport } from '@aside-tether/protocol';
import type { BrowserDriver, DriverEvents, RawFrame, StreamOptions } from '../browser/driver.ts';
import type { Config } from '../config.ts';
import type { ClientSession } from './client-session.ts';
import { Depacketizer, type EncodedUnit, type FrameEncoder } from './h264-encoder.ts';
import { FramePump } from './frame-pump.ts';
import { Hub, type HubDeps } from './hub.ts';
import type { RtcFactory, RtcPeer, RtcPeerEvents } from './rtc-peer.ts';

const vpA: Viewport = { width: 390, height: 700, dpr: 2, mobile: true };

class FakeDriver extends EventEmitter<DriverEvents> {
  kind: 'repl' | 'cdp';
  capabilities;
  demand: boolean[] = [];
  constructor(kind: 'repl' | 'cdp') {
    super();
    this.kind = kind;
    this.capabilities = { driver: kind, touch: kind === 'cdp', dialogs: kind === 'cdp', mobileEmulation: kind === 'cdp', maxFps: 15, agent: true };
  }
  async startStream(opts: StreamOptions): Promise<{ tabId: string }> {
    return { tabId: opts.tabId ?? '1' };
  }
  async updateViewport(): Promise<void> {}
  async stopStream(): Promise<void> {}
  async close(): Promise<void> {}
  setFrameDemand(on: boolean): void {
    this.demand.push(on);
  }
}

type Meta = { streamId: number; seq: number; viewport: { width: number; height: number }; captureTs: number; flags: number };

class FakeEncoder implements FrameEncoder<Meta> {
  pushes: Meta[] = [];
  keyRequests: string[] = [];
  running = false;
  private emitted = 0;
  private onUnit: (u: EncodedUnit<Meta>) => void;
  constructor(onUnit: (u: EncodedUnit<Meta>) => void) {
    this.onUnit = onUnit;
  }
  push(_jpeg: Buffer, meta: Meta): void {
    this.running = true;
    this.pushes.push(meta);
  }
  requestKeyframe(throttled = false, reason = ''): void {
    this.keyRequests.push(`${throttled ? 'throttled' : 'now'} ${reason}`);
  }
  async stop(): Promise<void> {
    this.running = false;
    this.emitted = this.pushes.length;
  }
  get inside(): number {
    return Math.max(0, this.pushes.length - this.emitted);
  }
  /** ffmpeg's output for a push: a large IDR (FU-A on the track) or a small delta. */
  unit(meta: Meta, key: boolean, epochStart = key): void {
    this.emitted++;
    const nal = key ? Buffer.concat([Buffer.from([0x65]), Buffer.alloc(2500, meta.seq)]) : Buffer.from([0x41, meta.seq]);
    const data = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x67, 0x42]), Buffer.from([0, 0, 0, 1]), nal]);
    this.onUnit({ data: key ? data : Buffer.concat([Buffer.from([0, 0, 0, 1]), nal]), key, epochStart, epoch: 1, size: { width: 780, height: 1400 }, meta });
  }
}

class FakePeer implements RtcPeer {
  readonly pcId: string;
  events: RtcPeerEvents;
  answer: string | null = null;
  /** Access units as the phone's depacketizer sees them. */
  units: { key: boolean; rtpTs: number; seq: number }[] = [];
  closed = 0;
  private depack = new Depacketizer();
  private seq = 100;
  constructor(pcId: string, events: RtcPeerEvents) {
    this.pcId = pcId;
    this.events = events;
  }
  async setAnswer(sdp: string): Promise<void> {
    this.answer = sdp;
  }
  send(payloads: Buffer[], rtpTs: number): void {
    payloads.forEach((payload, i) => {
      const out = this.depack.push({ payloadType: 96, marker: i === payloads.length - 1, seq: this.seq++ & 0xffff, timestamp: rtpTs, payload });
      if (out && out !== 'lost') this.units.push({ key: out.key, rtpTs, seq: out.data.at(-1)! });
    });
  }
  async close(): Promise<void> {
    this.closed++;
  }
}

type Phone = ClientSession & { sent: ServerMessage[]; frames: Uint8Array[] };

function testHub(t: TestContext, opts: { rtc?: boolean; driver?: 'repl' | 'cdp' } = {}) {
  const asideHome = mkdtempSync(join(tmpdir(), 'tether-test-hub-rtc-'));
  let enc: FakeEncoder | null = null;
  const peers: FakePeer[] = [];
  const factory: RtcFactory = async (events) => {
    const peer = new FakePeer(`pc${peers.length + 1}`, events);
    peers.push(peer);
    return { peer, sdp: `offer ${peer.pcId}` };
  };
  const deps: HubDeps = { h264Encoder: (onUnit) => (enc = new FakeEncoder(onUnit)), rtc: factory };
  const cfg = { asideBin: join(asideHome, 'unused'), asideHome, asideProfile: null, jpegQuality: 60, maxFps: 24, h264: true, rtc: opts.rtc ?? true } as Config;
  const hub = new Hub(cfg, () => {}, deps);
  const driver = new FakeDriver(opts.driver ?? 'repl');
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
    const pump = new FramePump({ send: (bytes) => frames.push(bytes), bufferedAmount: () => 0 }, { maxInFlight: 2, keyedMaxInFlight: 3 });
    const s = { authed: true, viewing: false, viewport: null, codec: 'jpeg', rtc: null, sent, frames, pump, send: (m: ServerMessage) => sent.push(m), close: () => {} };
    hub.add(s as unknown as ClientSession);
    return s as unknown as Phone;
  };
  let ts = 1000;
  const frame = () => {
    const f: RawFrame = { data: Buffer.from([0xff, 0xd8, 1, 2]), codec: Codec.Jpeg, viewport: { width: vpA.width, height: vpA.height }, ts: (ts += 66) };
    driver.emit('frame', f);
  };
  /** A phone that views H.264 and has a live track. */
  const livePhone = async () => {
    const p = phone();
    await hub.handlers['view.start'](p, { tabId: '1', viewport: vpA, codec: 'h264' });
    const { pcId, sdp } = await hub.handlers['rtc.start'](p, {});
    assert.equal(sdp, `offer ${pcId}`);
    await hub.handlers['rtc.answer'](p, { pcId, sdp: 'answer' });
    const peer = peers.find((x) => x.pcId === pcId)!;
    peer.events.onState('connected');
    return { p, peer };
  };
  return { hub, driver, phone, frame, livePhone, peers, encoder: () => enc! };
}

const msgs = <T extends ServerMessage['t']>(p: Phone, t: T) => p.sent.filter((m): m is Extract<ServerMessage, { t: T }> => m.t === t);

test('flag off: no rtc capability, rtc.start is unsupported, welcome capabilities unchanged', async (t) => {
  const { hub, phone } = testHub(t, { rtc: false });
  assert.equal('rtc' in hub.capabilities, false);
  assert.deepEqual(Object.keys(hub.capabilities).sort(), ['agent', 'codecs', 'dialogs', 'driver', 'maxFps', 'mobileEmulation', 'touch']);
  const p = phone();
  await hub.handlers['view.start'](p, { tabId: '1', viewport: vpA, codec: 'h264' });
  await assert.rejects(hub.handlers['rtc.start'](p, {}), { code: 'unsupported' });
});

test('flag on: capability advertised; rtc.start needs a viewing H.264 socket', async (t) => {
  const { hub, phone } = testHub(t);
  assert.equal(hub.capabilities.rtc, true);
  const p = phone();
  await assert.rejects(hub.handlers['rtc.start'](p, {}), { code: 'bad_request' });
  await hub.handlers['view.start'](p, { tabId: '1', viewport: vpA });
  await assert.rejects(hub.handlers['rtc.start'](p, {}), { code: 'bad_request' }, 'JPEG socket');
  await assert.rejects(hub.handlers['rtc.answer'](p, { pcId: 'nope', sdp: 'x' }), { code: 'not_found' });
});

for (const kind of ['repl', 'cdp'] as const) {
  test(`${kind} driver: H.264 stays on the WebSocket until live, then goes over the track only, from a keyframe`, async (t) => {
    const { hub, driver, phone, frame, peers, encoder } = testHub(t, { driver: kind });
    const p = phone();
    await hub.handlers['view.start'](p, { tabId: '1', viewport: vpA, codec: 'h264' });
    const { pcId } = await hub.handlers['rtc.start'](p, {});
    await hub.handlers['rtc.answer'](p, { pcId, sdp: 'answer' });
    const peer = peers[0]!;
    assert.equal(peer.answer, 'answer');
    frame();
    const enc = encoder();
    enc.unit(enc.pushes[0]!, true);
    assert.equal(p.frames.length, 1, 'still on the WebSocket while connecting');
    assert.equal(peer.units.length, 0);

    peer.events.onState('connected');
    assert.deepEqual(msgs(p, 'rtc.state').at(-1), { t: 'rtc.state', pcId, state: 'live' });
    // Going live asks for a keyframe and re-encodes the latest frame (a still page sends no more).
    assert.ok(enc.keyRequests.at(-1)!.includes('rtc connected'));
    assert.equal(enc.pushes.at(-1)!.seq, 1);
    frame();
    enc.unit(enc.pushes[1]!, false, false); // not a keyframe (the encoder had not restarted yet): not decodable on the track
    enc.unit(enc.pushes[2]!, true);
    frame();
    enc.unit(enc.pushes.at(-1)!, false, false);
    assert.equal(p.frames.length, 1, 'nothing more over the WebSocket');
    assert.deepEqual(peer.units.map((u) => [u.key, u.seq]), [[true, 2], [false, 3]]);
    const mark = msgs(p, 'rtc.stream');
    assert.deepEqual(mark, [{ t: 'rtc.stream', pcId, streamId: 1, rtpTs: peer.units[0]!.rtpTs, captureTs: 1066 + 66 }], 'one marker, before the first track frame');
    assert.ok(((peer.units[1]!.rtpTs - peer.units[0]!.rtpTs) | 0) > 0, 'RTP time goes forward');
    assert.equal(driver.demand.at(-1), true, 'a track viewer never blocks capture');
  });
}

test('a new stream (tab switch) gets its own marker on the track', async (t) => {
  const { hub, frame, livePhone, encoder } = testHub(t);
  const { p, peer } = await livePhone();
  frame();
  const enc = encoder();
  enc.unit(enc.pushes.at(-1)!, true);
  await hub.handlers['view.start'](p, { tabId: '2', viewport: vpA, codec: 'h264' });
  frame();
  enc.unit(enc.pushes.at(-1)!, true);
  const marks = msgs(p, 'rtc.stream');
  assert.deepEqual(marks.map((m) => m.streamId), [1, 2]);
  assert.equal(marks[1]!.rtpTs, peer.units.at(-1)!.rtpTs);
  assert.equal(p.rtc!.live, true, 'the peer survives the tab switch');
});

test('a stalled WebSocket viewer does not hold back the track viewer: every new capture reaches the track', async (t) => {
  const { hub, phone, frame, livePhone, encoder } = testHub(t);
  const { peer } = await livePhone();
  const ws = phone();
  await hub.handlers['view.start'](ws, { viewport: vpA, join: true, codec: 'h264' });
  // The WebSocket phone never acks, and the encoder emits each push as it comes.
  for (let i = 0; i < 8; i++) {
    frame();
    const enc = encoder();
    const last = enc.pushes.at(-1)!;
    enc.unit(last, i === 0);
  }
  const enc = encoder();
  const seqs = enc.pushes.map((m) => m.seq);
  assert.ok(seqs.includes(8), `the latest capture was encoded (pushed seqs ${seqs})`);
  assert.deepEqual(peer.units.map((u) => u.seq).slice(-3), [6, 7, 8], 'the track shows the latest captures');
  assert.ok(ws.frames.length <= 4, 'the stalled phone got no more than its window (and a keyframe)');
  hub.remove(ws);
  frame();
  assert.equal(enc.pushes.at(-1)!.seq, 9, 'with only the track viewer left, every capture goes in');
});

test('PLI/FIR from the phone: throttled keyframe and the latest frame re-encoded', async (t) => {
  const { frame, livePhone, encoder } = testHub(t, { driver: 'cdp' });
  const { peer } = await livePhone();
  frame();
  const enc = encoder();
  enc.unit(enc.pushes.at(-1)!, true);
  const n = enc.pushes.length;
  peer.events.onKeyFrameRequest('pli');
  assert.ok(enc.keyRequests.at(-1)!.startsWith('throttled rtc pli'));
  assert.equal(enc.pushes.length, n + 1, 'a still page gets its keyframe without a new capture');
});

test('peer failure: back to H.264 over the WebSocket, from a keyframe', async (t) => {
  const { frame, livePhone, encoder } = testHub(t);
  const { p, peer } = await livePhone();
  frame();
  const enc = encoder();
  enc.unit(enc.pushes.at(-1)!, true);
  const wsBefore = p.frames.length;
  peer.events.onState('failed');
  assert.equal(peer.closed, 1);
  assert.equal(p.rtc, null);
  assert.deepEqual(msgs(p, 'rtc.state').at(-1), { t: 'rtc.state', pcId: peer.pcId, state: 'closed', reason: 'failed' });
  assert.ok(enc.keyRequests.at(-1)!.includes('back from rtc'));
  enc.unit(enc.pushes.at(-1)!, false, false);
  assert.equal(p.frames.length, wsBefore, 'a delta is not sent: the WebSocket chain starts at a keyframe');
  enc.unit(enc.pushes.at(-1)!, true);
  assert.equal(decodeFrame(p.frames.at(-1)!).header.codec, Codec.H264);
  assert.equal(p.frames.length, wsBefore + 1);
});

test('disconnected: closed after a grace period unless it reconnects', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { livePhone } = testHub(t);
  const a = await livePhone();
  a.peer.events.onState('disconnected');
  t.mock.timers.tick(1500);
  a.peer.events.onState('connected');
  t.mock.timers.tick(5000);
  assert.equal(a.p.rtc?.live, true, 'came back in time');
  a.peer.events.onState('disconnected');
  t.mock.timers.tick(2001);
  assert.equal(a.p.rtc, null);
  assert.equal(msgs(a.p, 'rtc.state').at(-1)!.reason, 'disconnected');
});

test('not connected within 6 s of the answer: closed, the WebSocket never stopped', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { hub, phone, peers } = testHub(t);
  const p = phone();
  await hub.handlers['view.start'](p, { tabId: '1', viewport: vpA, codec: 'h264' });
  const { pcId } = await hub.handlers['rtc.start'](p, {});
  await hub.handlers['rtc.answer'](p, { pcId, sdp: 'a' });
  t.mock.timers.tick(6001);
  assert.equal(p.rtc, null);
  assert.equal(peers[0]!.closed, 1);
  assert.match(msgs(p, 'rtc.state').at(-1)!.reason!, /not connected/);
});

test('an offer that never gets an answer: closed after 6 s, its slot freed, one closed event, the WebSocket never stopped', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { hub, phone, frame, peers, encoder } = testHub(t);
  const slots = () => [...(hub as unknown as { sessions: Set<ClientSession> }).sessions].filter((x) => x.rtc).length;
  const offered: { p: Phone; pcId: string }[] = [];
  for (let i = 0; i < 4; i++) {
    const p = phone();
    await hub.handlers['view.start'](p, i === 0 ? { tabId: '1', viewport: vpA, codec: 'h264' } : { viewport: vpA, join: true, codec: 'h264' });
    offered.push({ p, pcId: (await hub.handlers['rtc.start'](p, {})).pcId });
  }
  assert.equal(slots(), 4);
  const late = phone();
  await hub.handlers['view.start'](late, { viewport: vpA, join: true, codec: 'h264' });
  await assert.rejects(hub.handlers['rtc.start'](late, {}), { code: 'unsupported' }, 'the unanswered offers hold every slot');

  t.mock.timers.tick(5999);
  assert.equal(slots(), 4, 'not before the deadline');
  assert.deepEqual(peers.map((x) => x.closed), [0, 0, 0, 0]);
  t.mock.timers.tick(2);
  assert.equal(slots(), 0);
  assert.deepEqual(peers.map((x) => x.closed), [1, 1, 1, 1], 'every peer (and its UDP socket) is closed');
  for (const { p, pcId } of offered) {
    assert.equal(p.rtc, null);
    assert.deepEqual(msgs(p, 'rtc.state'), [{ t: 'rtc.state', pcId, state: 'closed', reason: 'not connected within 6 s' }]);
  }
  await assert.rejects(hub.handlers['rtc.answer'](offered[0]!.p, { pcId: offered[0]!.pcId, sdp: 'late' }), { code: 'not_found' });

  // The phone never left the WebSocket: its H.264 goes on, and nothing asks for a "back from rtc" keyframe.
  const first = offered[0]!.p;
  frame();
  const enc = encoder();
  enc.unit(enc.pushes.at(-1)!, true);
  assert.equal(decodeFrame(first.frames.at(-1)!).header.codec, Codec.H264);
  assert.equal(enc.keyRequests.some((r) => r.includes('back from rtc')), false);

  t.mock.timers.tick(20_000);
  assert.equal(msgs(first, 'rtc.state').length, 1, 'closed once');
  assert.equal(peers[0]!.closed, 1);
  const again = await hub.handlers['rtc.start'](late, {});
  assert.equal(again.pcId, 'pc5', 'the freed slots take new peers');
});

test('an answer before the offer deadline: the 6 s run from the answer, and a connected peer stays', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { hub, phone, peers } = testHub(t);
  const a = phone();
  await hub.handlers['view.start'](a, { tabId: '1', viewport: vpA, codec: 'h264' });
  const first = await hub.handlers['rtc.start'](a, {});
  t.mock.timers.tick(4000);
  await hub.handlers['rtc.answer'](a, { pcId: first.pcId, sdp: 'a' });
  t.mock.timers.tick(5999); // 9999 ms after the offer, 5999 ms after the answer
  assert.ok(a.rtc, 'the offer deadline does not cut a peer that was answered');
  assert.equal(peers[0]!.closed, 0);
  t.mock.timers.tick(2);
  assert.equal(a.rtc, null);
  assert.equal(peers[0]!.closed, 1);
  assert.deepEqual(msgs(a, 'rtc.state'), [{ t: 'rtc.state', pcId: first.pcId, state: 'closed', reason: 'not connected within 6 s' }]);

  const b = phone();
  await hub.handlers['view.start'](b, { viewport: vpA, join: true, codec: 'h264' });
  const second = await hub.handlers['rtc.start'](b, {});
  t.mock.timers.tick(4000);
  await hub.handlers['rtc.answer'](b, { pcId: second.pcId, sdp: 'a' });
  t.mock.timers.tick(1000);
  peers[1]!.events.onState('connected');
  t.mock.timers.tick(60_000);
  assert.equal(b.rtc?.live, true);
  assert.equal(peers[1]!.closed, 0);
  assert.deepEqual(msgs(b, 'rtc.state'), [{ t: 'rtc.state', pcId: second.pcId, state: 'live' }]);
});

test('an offer replaced or stopped before its deadline leaves no timer behind', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { hub, phone, peers } = testHub(t);
  const p = phone();
  await hub.handlers['view.start'](p, { tabId: '1', viewport: vpA, codec: 'h264' });
  await hub.handlers['rtc.start'](p, {});
  t.mock.timers.tick(4000);
  const second = await hub.handlers['rtc.start'](p, {}); // replaces the first offer
  assert.equal(peers[0]!.closed, 1);
  t.mock.timers.tick(3000); // the first offer's deadline has passed: it must not close the second peer
  assert.equal(p.rtc?.peer?.pcId, second.pcId);
  assert.equal(peers[1]!.closed, 0);
  await hub.handlers['rtc.stop'](p, {});
  assert.equal(peers[1]!.closed, 1);
  const closed = msgs(p, 'rtc.state').length;
  t.mock.timers.tick(10_000);
  assert.equal(msgs(p, 'rtc.state').length, closed, 'no late close for a stopped peer');
  assert.equal(peers[1]!.closed, 1);
});

test('bridge candidates trickled after the offer go to the phone with their pcId', async (t) => {
  const { livePhone } = testHub(t);
  const { p, peer } = await livePhone();
  peer.events.onCandidate({ candidate: 'candidate:9 1 udp 1 100.64.0.9 6000 typ host', sdpMid: '0', sdpMLineIndex: 0 });
  assert.deepEqual(msgs(p, 'rtc.ice').at(-1), { t: 'rtc.ice', pcId: peer.pcId, candidate: { candidate: 'candidate:9 1 udp 1 100.64.0.9 6000 typ host', sdpMid: '0', sdpMLineIndex: 0 } });
});

test('a second rtc.start replaces the peer; rtc.stop, view.stop, codec jpeg, disconnect and shutdown close it', async (t) => {
  const { hub, livePhone, peers } = testHub(t);
  const { p, peer } = await livePhone();
  const second = await hub.handlers['rtc.start'](p, {});
  assert.equal(peer.closed, 1);
  assert.notEqual(second.pcId, peer.pcId);
  await hub.handlers['rtc.stop'](p, { pcId: 'stale' });
  assert.ok(p.rtc, 'a stale pcId does not stop the current peer');
  await hub.handlers['rtc.stop'](p, {});
  assert.equal(p.rtc, null);
  assert.equal(peers[1]!.closed, 1);

  const b = await livePhone();
  await hub.onEvent(b.p, { t: 'view.stop' });
  assert.equal(b.p.rtc, null);
  assert.equal(b.peer.closed, 1);

  const c = await livePhone();
  await hub.handlers['view.codec'](c.p, { codec: 'jpeg' });
  assert.equal(c.p.rtc, null);
  assert.equal(c.peer.closed, 1);

  const d = await livePhone();
  hub.remove(d.p);
  assert.equal(d.peer.closed, 1);

  const e = await livePhone();
  await hub.shutdown();
  assert.equal(e.peer.closed, 1);
});

test('at most 4 peers per bridge', async (t) => {
  const { hub, livePhone, phone } = testHub(t);
  for (let i = 0; i < 4; i++) await livePhone();
  const p = phone();
  await hub.handlers['view.start'](p, { viewport: vpA, join: true, codec: 'h264' });
  await assert.rejects(hub.handlers['rtc.start'](p, {}), { code: 'unsupported' });
});

test('going live while a frame is held for a full WebSocket window: the held frame goes in at once', async (t) => {
  const { hub, phone, frame, encoder, peers } = testHub(t, { driver: 'cdp' });
  const p = phone();
  await hub.handlers['view.start'](p, { tabId: '1', viewport: vpA, codec: 'h264' });
  for (let i = 0; i < 5; i++) frame(); // window 3, nothing acked, nothing emitted: frames wait
  const enc = encoder();
  const before = enc.pushes.length;
  const { pcId } = await hub.handlers['rtc.start'](p, {});
  await hub.handlers['rtc.answer'](p, { pcId, sdp: 'a' });
  peers[0]!.events.onState('connected'); // a still page: no capture follows
  assert.equal(enc.pushes.length, before + 1, 'the cut-over keyframe does not wait for an ack or a capture');
  assert.equal(enc.pushes.at(-1)!.seq, 5);
});

test('a new stream on the track starts at a keyframe, and asks for one (at most once a second)', async (t) => {
  const { hub, frame, livePhone, encoder } = testHub(t);
  const { p, peer } = await livePhone();
  frame();
  const enc = encoder();
  enc.unit(enc.pushes.at(-1)!, true);
  await hub.handlers['view.start'](p, { tabId: '2', viewport: vpA, codec: 'h264' });
  frame();
  const keys = enc.keyRequests.length;
  enc.unit(enc.pushes.at(-1)!, false, false); // the stream's IDR went to an old-stream frame
  assert.equal(peer.units.length, 1, 'no delta of the new stream on top of the old picture');
  assert.ok(enc.keyRequests.slice(keys).some((r) => r.includes('track waits for a keyframe')));
  frame();
  enc.unit(enc.pushes.at(-1)!, false, false);
  assert.equal(enc.keyRequests.filter((r) => r.includes('track waits')).length, 1, 'throttled');
  enc.unit(enc.pushes.at(-1)!, true);
  assert.equal(peer.units.length, 2);
  assert.deepEqual(msgs(p, 'rtc.stream').map((m) => m.streamId), [1, 2]);
});

test('a failed offer leaves no slot behind; an answer after going live arms no timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { hub, phone, peers, livePhone } = testHub(t);
  const internals = hub as unknown as { rtcFactory: RtcFactory };
  const good = internals.rtcFactory;
  internals.rtcFactory = async () => {
    throw new Error('no port in 41000-41001');
  };
  const p = phone();
  await hub.handlers['view.start'](p, { tabId: '1', viewport: vpA, codec: 'h264' });
  await assert.rejects(hub.handlers['rtc.start'](p, {}), /no port/);
  assert.equal(p.rtc, null);
  internals.rtcFactory = good;
  // Live before the answer request finished (ICE starts on the phone's setLocalDescription).
  const q = phone();
  await hub.handlers['view.start'](q, { viewport: vpA, join: true, codec: 'h264' });
  const { pcId } = await hub.handlers['rtc.start'](q, {});
  peers.at(-1)!.events.onState('connected');
  await hub.handlers['rtc.answer'](q, { pcId, sdp: 'a' });
  t.mock.timers.tick(7000);
  assert.equal(q.rtc?.live, true, 'still live: no connect deadline after going live');
  void livePhone;
});

test('after a long still spell the stream marker is renewed (the phone compares 32-bit RTP times)', async (t) => {
  const { driver, frame, livePhone, encoder } = testHub(t);
  const { p } = await livePhone();
  frame();
  const enc = encoder();
  enc.unit(enc.pushes.at(-1)!, true);
  const later = (ms: number) => driver.emit('frame', { data: Buffer.from([0xff, 0xd8, 9]), codec: Codec.Jpeg, viewport: { width: vpA.width, height: vpA.height }, ts: 1000 + ms });
  later(3600_000);
  enc.unit(enc.pushes.at(-1)!, false, false);
  assert.equal(msgs(p, 'rtc.stream').length, 1, 'an hour later: same marker');
  later(4 * 3600_000);
  enc.unit(enc.pushes.at(-1)!, false, false);
  const marks = msgs(p, 'rtc.stream');
  assert.equal(marks.length, 2, 'four hours later: renewed');
  assert.equal(marks[1]!.streamId, marks[0]!.streamId);
});

test('a track waiting for a keyframe asks for one outside the encoder key gap', async (t) => {
  const { hub, frame, livePhone, encoder } = testHub(t);
  const { p } = await livePhone();
  frame();
  const enc = encoder();
  enc.unit(enc.pushes.at(-1)!, true);
  await hub.handlers['view.start'](p, { tabId: '2', viewport: vpA, codec: 'h264' });
  frame();
  enc.unit(enc.pushes.at(-1)!, false, false);
  assert.ok(enc.keyRequests.includes('now track waits for a keyframe'), enc.keyRequests.join(' | '));
});

test('a re-encoded still frame is stamped with the time it is sent, so RTP time keeps up with real time', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { frame, livePhone, encoder } = testHub(t, { driver: 'cdp' });
  const { peer } = await livePhone();
  frame(); // capture time 1066 (bridge clock in this test)
  const enc = encoder();
  enc.unit(enc.pushes.at(-1)!, true);
  t.mock.timers.tick(3000); // a still page; the phone asks for a keyframe 3 s later
  peer.events.onKeyFrameRequest('pli');
  const repeat = enc.pushes.at(-1)!;
  assert.equal(repeat.seq, 1, 'the same frame');
  assert.equal(repeat.captureTs, enc.pushes[0]!.captureTs + 3000, 'its capture time plus the time passed since (bridge clock)');
  enc.unit(repeat, true);
  const [a, b] = peer.units.slice(-2);
  assert.ok(((b!.rtpTs - a!.rtpTs) | 0) > 90 * 1000, 'RTP time moved on with real time, not by one tick');
});

test('a JPEG viewer next to a track viewer gets its frames byte for byte as before', async (t) => {
  const { hub, phone, frame, livePhone } = testHub(t);
  await livePhone();
  const j = phone();
  await hub.handlers['view.start'](j, { viewport: vpA, join: true });
  const n = j.frames.length;
  frame();
  const f = decodeFrame(j.frames.at(-1)!);
  assert.equal(j.frames.length, n + 1);
  assert.equal(f.header.codec, Codec.Jpeg);
  assert.deepEqual(Buffer.from(f.payload), Buffer.from([0xff, 0xd8, 1, 2]));
});
