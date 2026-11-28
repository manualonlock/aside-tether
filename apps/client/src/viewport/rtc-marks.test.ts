import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RtcMarks } from './rtc-marks.ts';

test('a frame belongs to the newest marker at or before its rtpTimestamp', () => {
  const m = new RtcMarks();
  assert.equal(m.find(1000), null, 'no marker yet');
  m.add({ streamId: 1, rtpTs: 1000, captureTs: 50_000 });
  assert.deepEqual(m.find(1000), { streamId: 1, captureTs: 50_000 });
  assert.deepEqual(m.find(1000 + 900), { streamId: 1, captureTs: 50_010 }, '90 kHz: 900 ticks = 10 ms');
  assert.equal(m.find(999), null, 'before the first marker');
  m.add({ streamId: 2, rtpTs: 5000, captureTs: 60_000 });
  assert.equal(m.find(4999)!.streamId, 1, 'still the old stream');
  assert.equal(m.find(5000)!.streamId, 2);
});

test('a late marker: frames of the new stream count as the old one until it arrives (dropped, never mislabelled)', () => {
  const m = new RtcMarks();
  m.add({ streamId: 1, rtpTs: 100, captureTs: 0 });
  assert.equal(m.find(9000)!.streamId, 1, 'the new stream\'s frame before its marker');
  m.add({ streamId: 2, rtpTs: 9000, captureTs: 100 });
  assert.equal(m.find(9000)!.streamId, 2);
});

test('32-bit wrap', () => {
  const m = new RtcMarks();
  m.add({ streamId: 3, rtpTs: 0xffffff00, captureTs: 0 });
  assert.equal(m.find(0x10)!.streamId, 3, 'after the wrap');
  m.add({ streamId: 4, rtpTs: 0x20, captureTs: 1 });
  assert.equal(m.find(0x10)!.streamId, 3);
  assert.equal(m.find(0x20)!.streamId, 4);
  assert.equal(m.find(0xffffff10)!.streamId, 3, 'before the wrap');
});

test('keeps a bounded history; clear forgets all', () => {
  const m = new RtcMarks();
  for (let i = 0; i < 20; i++) m.add({ streamId: i, rtpTs: i * 1000, captureTs: 0 });
  assert.equal(m.find(19_500)!.streamId, 19);
  assert.equal(m.find(500), null, 'old markers dropped');
  m.clear();
  assert.equal(m.find(19_500), null);
});
