import { test } from 'node:test';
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
