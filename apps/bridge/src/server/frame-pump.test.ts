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
