import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BinKind, Codec, FRAME_HEADER_BYTES, FrameFlags, decodeFrame, encodeFrame } from './frame.ts';

test('frame header round-trips', () => {
  const payload = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const header = {
    kind: BinKind.VideoFrame,
    codec: Codec.Jpeg,
    streamId: 7,
    seq: 4_000_000_001,
    viewportWidth: 390,
    viewportHeight: 844,
    flags: FrameFlags.StreamStart,
    captureTs: 1_764_182_400_123.5,
  };
  const bytes = encodeFrame(header, payload);
  assert.equal(bytes.byteLength, FRAME_HEADER_BYTES + payload.byteLength);
  const out = decodeFrame(bytes.buffer as ArrayBuffer);
  assert.deepEqual(out.header, header);
  assert.deepEqual([...out.payload], [...payload]);
});

test('rejects truncated frames', () => {
  assert.throws(() => decodeFrame(new Uint8Array(10)), RangeError);
});
