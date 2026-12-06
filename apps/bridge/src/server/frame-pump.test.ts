import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { FramePump } from './frame-pump.ts';

function sink() {
  const sent: number[] = [];
  return { sent, send: (b: Uint8Array) => sent.push(b[0]!), bufferedAmount: () => 0 };
}

test('caps in-flight frames and keeps only the newest parked frame', () => {
  const s = sink();
  const p = new FramePump(s, { maxInFlight: 2 });
  for (let i = 1; i <= 5; i++) p.offer(1, i, new Uint8Array([i]));
  assert.deepEqual(s.sent, [1, 2]);
  assert.equal(p.dropped, 2); // 3 and 4 were superseded by 5
  p.ack(1, 1);
  assert.deepEqual(s.sent, [1, 2, 5]);
});

test('acks from an old stream are ignored and a new stream resets the window', () => {
  const s = sink();
  const p = new FramePump(s, { maxInFlight: 1 });
  p.offer(1, 1, new Uint8Array([1]));
  p.offer(2, 1, new Uint8Array([9]));
  assert.deepEqual(s.sent, [1, 9]);
  p.ack(1, 1);
  p.offer(2, 2, new Uint8Array([10]));
  assert.deepEqual(s.sent, [1, 9]);
});

test('keyed mode: a full window drops the delta and every delta after it until a keyframe', () => {
  const s = sink();
  const p = new FramePump(s, { maxInFlight: 2 });
  p.setKeyed(true);
  p.reset(1);
  p.offer(1, 1, new Uint8Array([1])); // a delta before any keyframe: nothing to decode it against
  assert.deepEqual(s.sent, []);
  assert.equal(p.needKey, true);
  p.offer(1, 2, new Uint8Array([2]), true);
  p.offer(1, 3, new Uint8Array([3]));
  assert.deepEqual(s.sent, [2, 3]);
  assert.equal(p.needKey, false);
  p.offer(1, 4, new Uint8Array([4])); // window full: never parked, the chain is broken
  assert.equal(p.needKey, true);
  p.ack(1, 3);
  p.offer(1, 5, new Uint8Array([5])); // room again, but 5 needs 4
  assert.deepEqual(s.sent, [2, 3]);
  p.offer(1, 6, new Uint8Array([6]), true);
  p.offer(1, 7, new Uint8Array([7]));
  assert.deepEqual(s.sent, [2, 3, 6, 7]);
  assert.equal(p.needKey, false);
});

test('keyed mode: a keyframe that does not fit is parked latest-wins and sent on ack', () => {
  const s = sink();
  const p = new FramePump(s, { maxInFlight: 1 });
  p.setKeyed(true);
  p.reset(1);
  p.offer(1, 1, new Uint8Array([1]), true);
  p.offer(1, 2, new Uint8Array([2]), true);
  p.offer(1, 3, new Uint8Array([3]), true);
  assert.deepEqual(s.sent, [1]);
  assert.equal(p.needKey, false, 'a parked keyframe keeps the chain');
  p.offer(1, 4, new Uint8Array([4])); // follows the parked 3, but the window is full
  assert.equal(p.needKey, true);
  p.ack(1, 1);
  assert.deepEqual(s.sent, [1, 3], 'the newest keyframe still goes out');
  p.offer(1, 5, new Uint8Array([5]));
  assert.deepEqual(s.sent, [1, 3], '5 needs the dropped 4');
});

test('keyed mode: a new stream and requireKey both wait for a keyframe', () => {
  const s = sink();
  const p = new FramePump(s, { maxInFlight: 4 });
  p.setKeyed(true);
  p.reset(1);
  p.offer(1, 1, new Uint8Array([1]), true);
  p.requireKey();
  p.offer(1, 2, new Uint8Array([2]));
  p.offer(2, 1, new Uint8Array([9]));
  assert.deepEqual(s.sent, [1]);
  p.offer(2, 2, new Uint8Array([10]), true);
  assert.deepEqual(s.sent, [1, 10]);
});

test('keyed mode can use a larger window than latest-wins mode', () => {
  const s = sink();
  const p = new FramePump(s, { maxInFlight: 2, keyedMaxInFlight: 3 });
  p.reset(1);
  for (let i = 1; i <= 3; i++) p.offer(1, i, new Uint8Array([i]));
  assert.deepEqual(s.sent, [1, 2], 'JPEG: 2 in flight');
  p.setKeyed(true);
  p.reset(2);
  assert.equal(p.maxInFlight, 3);
  p.offer(2, 1, new Uint8Array([11]), true);
  p.offer(2, 2, new Uint8Array([12]));
  p.offer(2, 3, new Uint8Array([13]));
  p.offer(2, 4, new Uint8Array([14]));
  assert.deepEqual(s.sent, [1, 2, 11, 12, 13], 'H.264: 3 in flight, the 4th breaks the chain');
  assert.equal(p.needKey, true);
});

test('a lost-ack timeout marks the pump stalled until the next ack', () => {
  const s = sink();
  const p = new FramePump(s, { maxInFlight: 2, ackTimeoutMs: 20 });
  p.setKeyed(true);
  p.reset(1);
  p.offer(1, 1, new Uint8Array([1]), true);
  p.offer(1, 2, new Uint8Array([2]));
  const now = Date.now();
  assert.equal(p.slots(now), 0);
  assert.equal(p.stalled, false, 'a full window alone is a slow viewer, not a stalled one');
  assert.equal(p.slots(now + 21), 2, 'the lost-ack timeout empties the window');
  assert.equal(p.stalled, true);
  p.reset(2);
  assert.equal(p.stalled, true, 'a new stream does not bring a silent peer back');
  p.offer(2, 1, new Uint8Array([3]), true);
  p.ack(2, 1);
  assert.equal(p.stalled, false);
});

test('B-037 an ack for an old stream clears stalled and nothing else', () => {
  const s = sink();
  const p = new FramePump(s, { maxInFlight: 1, ackTimeoutMs: 20 });
  p.setKeyed(true);
  p.reset(1);
  p.offer(1, 1, new Uint8Array([1]), true);
  assert.equal(p.slots(Date.now() + 21), 1);
  assert.equal(p.stalled, true);
  p.reset(2);
  p.offer(2, 1, new Uint8Array([2]), true);
  p.offer(2, 2, new Uint8Array([3]), true); // parked behind the unacked 1
  p.ack(1, 1);
  assert.equal(p.stalled, false, 'the peer is alive');
  assert.deepEqual(s.sent, [1, 2], 'the window of stream 2 is untouched: its seq 1 is still unacked');
  assert.equal(p.slots(), 0);
  p.ack(2, 1);
  assert.deepEqual(s.sent, [1, 2, 3]);
});

test('B-038 a socket buffer that stays full with nothing in flight latches stalled after the ack timeout', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let buffered = 0;
  const sent: number[] = [];
  const p = new FramePump({ send: (b) => sent.push(b[0]!), bufferedAmount: () => buffered }, { maxInFlight: 2, ackTimeoutMs: 20, maxBuffered: 100 });
  p.setKeyed(true);
  p.reset(1);
  p.offer(1, 1, new Uint8Array([1]), true);
  p.offer(1, 2, new Uint8Array([2]));
  t.mock.timers.tick(21);
  assert.equal(p.slots(), 2);
  assert.equal(p.stalled, true, 'the lost-ack timeout emptied the window');
  // A late ack for the first frame while the socket is full; the second is still unacked.
  buffered = 100;
  p.ack(1, 1);
  assert.equal(p.stalled, false);
  t.mock.timers.tick(20);
  assert.equal(p.slots(), 0);
  assert.equal(p.stalled, false, 'a full buffer inside the timeout is a slow viewer');
  t.mock.timers.tick(1);
  assert.equal(p.slots(), 0);
  assert.equal(p.stalled, true, 'no ack and no room for a whole timeout: the peer may be gone');
  // Any ack clears it and starts the timeout again, also one for a stream that ended.
  p.ack(0, 7);
  assert.equal(p.stalled, false);
  t.mock.timers.tick(20);
  assert.equal(p.slots(), 0);
  assert.equal(p.stalled, false);
  t.mock.timers.tick(1);
  assert.equal(p.slots(), 0);
  assert.equal(p.stalled, true);
  // It acks the last frame it was sent: what fills the socket now is not video, and it has no
  // ack left to send, so it is never latched.
  p.ack(1, 2);
  assert.equal(p.stalled, false);
  t.mock.timers.tick(1000);
  assert.equal(p.slots(), 0);
  assert.equal(p.stalled, false, 'nothing left to ack: slow, not silent');
  buffered = 0;
  assert.equal(p.slots(), 2, 'drained: room again');
  assert.deepEqual(sent, [1, 2]);
});

test('B-038 a pump that never sent a frame is not latched by a full socket buffer', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const p = new FramePump({ send: () => {}, bufferedAmount: () => 100 }, { maxInFlight: 2, ackTimeoutMs: 20, maxBuffered: 100 });
  p.setKeyed(true);
  p.reset(1);
  t.mock.timers.tick(1000);
  assert.equal(p.slots(), 0);
  assert.equal(p.stalled, false, 'a viewer that joins with a full socket has nothing to ack yet');
});

test('B-038 the timeout counts from the last send when that is later than the last ack', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let buffered = 0;
  const p = new FramePump({ send: () => {}, bufferedAmount: () => buffered }, { maxInFlight: 2, ackTimeoutMs: 20, maxBuffered: 100 });
  p.offer(1, 1, new Uint8Array([1]));
  p.ack(1, 1);
  t.mock.timers.tick(15);
  p.offer(1, 2, new Uint8Array([2]));
  p.reset(2); // a new stream: nothing in flight, and the frame of the old one is still unacked
  buffered = 100;
  t.mock.timers.tick(15);
  assert.equal(p.slots(), 0);
  assert.equal(p.stalled, false, '30 ms after the ack, but 15 ms after the send');
  t.mock.timers.tick(6);
  assert.equal(p.slots(), 0);
  assert.equal(p.stalled, true);
});

/**
 * An H.264 viewer on a fake clock: frames at `fps`, each acked `rtt` ms after it was sent, in order
 * (a late ack holds back the ones after it, as on a WebSocket). A broken chain gets a keyframe next,
 * as the encoder does after `requireKey`.
 */
function h264Link(t: TestContext, opts: { targetFps?: number } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const acks: { at: number; seq: number }[] = [];
  let rtt = 0;
  let buffered = 0;
  let sends = 0;
  const p = new FramePump(
    {
      send: (b) => {
        sends++;
        const at = Math.max(Date.now() + rtt, acks.at(-1)?.at ?? 0);
        acks.push({ at, seq: new DataView(b.buffer).getUint32(0) });
      },
      bufferedAmount: () => buffered,
    },
    { maxInFlight: 2, keyedMaxInFlight: 3, keyedMaxInFlightCap: 12, keyedTargetFps: opts.targetFps ?? 60 },
  );
  p.setKeyed(true);
  p.reset(1);
  let seq = 0;
  let clock = 0;
  let nextFrame = 0;
  return {
    p,
    sends: () => sends,
    setBuffered: (n: number) => (buffered = n),
    /** Runs `ms` of stream; returns the most frames in flight and the largest window seen. */
    /** `fallback`: JPEG frames sent while the encoder fails (each one a keyframe, fixed window). */
    run(ms: number, rttMs: number, fps = 60, fallback = false): { peakInFlight: number; peakWindow: number } {
      rtt = rttMs;
      let peakInFlight = 0;
      let peakWindow = 0;
      for (let i = 0; i < ms; i++) {
        while (acks.length && acks[0]!.at <= Date.now()) p.ack(1, acks.shift()!.seq);
        if (clock >= nextFrame) {
          nextFrame += 1000 / fps;
          const b = new Uint8Array(4);
          new DataView(b.buffer).setUint32(0, ++seq);
          if (fallback) p.offer(1, seq, b, true, true);
          else p.offer(1, seq, b, p.needKey);
        }
        peakInFlight = Math.max(peakInFlight, p.state.inFlight);
        peakWindow = Math.max(peakWindow, p.maxInFlight);
        t.mock.timers.tick(1);
        clock++;
      }
      return { peakInFlight, peakWindow };
    },
  };
}

test('P-fps keyed window grows from the ack round trip: 100 ms at 60 fps allows 7 in flight', (t) => {
  const link = h264Link(t);
  assert.equal(link.p.maxInFlight, 3, 'no ack measured yet: the old window');
  const { peakInFlight } = link.run(3000, 100);
  assert.equal(link.p.maxInFlight, 7, 'ceil(60 fps x 0.1 s) + 1');
  assert.ok(peakInFlight >= 6, `at least 6 frames in flight (got ${peakInFlight})`);
  link.p.setKeyed(false);
  assert.equal(link.p.maxInFlight, 2, 'the JPEG window does not change');
});

test('P-fps keyed window stays at 3 when acks come back in 10 ms', (t) => {
  const link = h264Link(t);
  const { peakWindow } = link.run(3000, 10);
  assert.equal(peakWindow, 3);
  assert.equal(link.p.maxInFlight, 3);
});

test('P-fps a round-trip spike does not raise the window above the one the minimum gives', (t) => {
  const link = h264Link(t);
  link.run(2000, 100);
  assert.equal(link.p.maxInFlight, 7);
  const spike = link.run(400, 400);
  assert.equal(spike.peakWindow, 7, 'queueing on a choked link must not grow the window');
  const after = link.run(1000, 100);
  assert.equal(after.peakWindow, 7);
  assert.equal(link.p.maxInFlight, 7);
});

test('P-fps the window follows the target fps and forgets round trips older than ~10 s', (t) => {
  const link = h264Link(t, { targetFps: 24 });
  link.run(2000, 100, 24);
  assert.equal(link.p.maxInFlight, 4, 'ceil(24 fps x 0.1 s) + 1');
  link.run(1000, 10, 24);
  assert.equal(link.p.maxInFlight, 3, 'a faster round trip lowers it at once');
  link.run(11_000, 300, 24);
  assert.equal(link.p.maxInFlight, 9, 'the 10 ms samples expired: ceil(24 x 0.3) + 1');
});

test('P-fps the keyed window is capped at 12', (t) => {
  const fast = h264Link(t, { targetFps: 60 });
  fast.run(11_000, 300);
  assert.equal(fast.p.maxInFlight, 12, 'ceil(60 x 0.3) + 1 = 19, capped at 12');
});

test('P-fps a grown window still sends nothing while the socket buffer is full', (t) => {
  const link = h264Link(t);
  link.run(2000, 100);
  assert.equal(link.p.maxInFlight, 7);
  link.setBuffered(512 * 1024);
  link.run(200, 100); // lets every ack in flight arrive
  const before = link.sends();
  link.run(500, 100);
  assert.equal(link.sends(), before, 'no frame goes out over a full socket buffer');
  assert.equal(link.p.slots(), 0);
  link.setBuffered(0);
  link.run(200, 100);
  assert.ok(link.sends() > before, 'drained: frames flow again');
});

test('P-fps JPEG fallback in keyed mode keeps the fixed window of 3 and its acks never train the H.264 window', (t) => {
  const link = h264Link(t);
  link.run(2000, 100);
  assert.equal(link.p.maxInFlight, 7, 'grown H.264 window');
  link.run(200, 20, 60, true); // the H.264 frames still in flight are acked
  const jpeg = link.run(2000, 20, 60, true);
  assert.equal(jpeg.peakWindow, 3, 'fallback JPEG frames get the old fixed window');
  assert.ok(jpeg.peakInFlight <= 3);
  const back = link.run(1000, 100);
  assert.equal(link.p.maxInFlight, 7, 'back on H.264: the 20 ms JPEG acks did not lower the base round trip');
  assert.equal(back.peakWindow, 7);
});

test('P-fps setTargetFps resizes the keyed window for the stream fps', (t) => {
  const link = h264Link(t);
  link.run(2000, 100);
  assert.equal(link.p.maxInFlight, 7);
  link.p.setTargetFps(15);
  assert.equal(link.p.maxInFlight, 3, 'ceil(15 x 0.1) + 1 = 3');
  link.p.setTargetFps(24);
  assert.equal(link.p.maxInFlight, 4);
});
