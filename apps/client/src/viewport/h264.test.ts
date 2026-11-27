import assert from 'node:assert/strict';
import { test } from 'node:test';
import { H264Sink, avcCodec, findNal, type DecoderLike } from './h264.ts';

const SPS = [0x67, 0x42, 0xc0, 0x28, 0xda, 0x01];
const PPS = [0x68, 0xce, 0x3c, 0x80];
const key = (sps = SPS) => new Uint8Array([0, 0, 0, 1, ...sps, 0, 0, 0, 1, ...PPS, 0, 0, 0, 1, 0x65, 0x88, 0x84]);
const delta = (n: number) => new Uint8Array([0, 0, 0, 1, 0x41, 0x9a, n]);

type Frame = { timestamp: number; closed: boolean; close(): void };

/** A fake VideoDecoder: outputs on demand, records configs and chunks. */
function harness() {
  const log: string[] = [];
  const shown: number[] = [];
  const dropped: number[] = [];
  const errors: string[] = [];
  let decoders = 0;
  let current: (DecoderLike & { out: (ts: number) => Frame; fail: (m: string) => void; chunks: { type: string; timestamp: number }[] }) | null = null;
  const sink = new H264Sink<number, Frame>({
    createDecoder: ({ output, error }) => {
      decoders++;
      const d = {
        state: 'unconfigured',
        chunks: [] as { type: string; timestamp: number }[],
        configure(c: { codec: string }) {
          if (c.codec === 'avc1.640033') throw new Error('NotSupportedError');
          this.state = 'configured';
          log.push(`configure ${c.codec}`);
        },
        decode(c: { type: string; timestamp: number }) {
          this.chunks.push(c);
        },
        close() {
          this.state = 'closed';
          log.push('close');
        },
        out(ts: number) {
          const f: Frame = { timestamp: ts, closed: false, close: () => (f.closed = true) };
          output(f);
          return f;
        },
        fail(m: string) {
          this.state = 'closed';
          error(new Error(m));
        },
      };
      current = d;
      return d;
    },
    createChunk: (c) => c,
    onFrame: (f, seq) => {
      shown.push(seq);
      f.close();
    },
    onDrop: (seq) => dropped.push(seq),
    onError: (r) => errors.push(r),
  });
  return { sink, log, shown, dropped, errors, dec: () => current!, decoders: () => decoders };
}

test('builds the codec string from the SPS and finds NAL units behind 3- and 4-byte start codes', () => {
  assert.equal(avcCodec(new Uint8Array(SPS)), 'avc1.42C028');
  const au = new Uint8Array([0, 0, 1, ...SPS, 0, 0, 0, 1, ...PPS]);
  assert.deepEqual([...findNal(au, 7)!], SPS);
  assert.deepEqual([...findNal(au, 8)!], PPS);
  assert.equal(findNal(delta(1), 7), null);
});

test('drops deltas until the first keyframe, configures from its SPS and shows decoded frames', () => {
  const h = harness();
  h.sink.push(delta(1), false, 1);
  assert.equal(h.decoders(), 0, 'no decoder before a keyframe');
  h.sink.push(key(), true, 2);
  h.sink.push(delta(3), false, 3);
  assert.deepEqual(h.log, ['configure avc1.42C028']);
  assert.deepEqual(h.dec().chunks.map((c) => c.type), ['key', 'delta']);
  h.dec().out(h.dec().chunks[0]!.timestamp);
  h.dec().out(h.dec().chunks[1]!.timestamp);
  assert.deepEqual(h.shown, [2, 3]);
  assert.deepEqual(h.dropped, [1]);
});

test('reconfigures only when the SPS changes; a new stream waits for its keyframe', () => {
  const h = harness();
  h.sink.push(key(), true, 1);
  h.sink.push(key(), true, 2);
  assert.deepEqual(h.log, ['configure avc1.42C028'], 'same SPS: no reconfigure');
  h.sink.reset();
  h.sink.push(delta(3), false, 3);
  h.sink.push(key([0x67, 0x42, 0xc0, 0x1f, 0x01]), true, 4);
  assert.deepEqual(h.log, ['configure avc1.42C028', 'configure avc1.42C01F']);
  assert.deepEqual(h.dropped, [3]);
  // An output of the old stream that arrives after the reset is not shown.
  const stale = h.dec().out(h.dec().chunks[1]!.timestamp);
  assert.equal(stale.closed, true);
  assert.deepEqual(h.shown, []);
});

test('a decoder error ends H.264: pending and later units are dropped (acked) until revive', () => {
  const h = harness();
  h.sink.push(key(), true, 1);
  h.sink.push(delta(2), false, 2);
  h.dec().fail('EncodingError: decode failed');
  assert.deepEqual(h.errors, ['EncodingError: decode failed']);
  assert.deepEqual(h.dropped, [1, 2]);
  h.sink.push(key(), true, 3);
  assert.deepEqual(h.dropped, [1, 2, 3]);
  assert.equal(h.sink.broken, true);
  h.sink.revive();
  h.sink.push(key(), true, 4);
  assert.equal(h.decoders(), 2, 'a fresh decoder after the failure');
  h.dec().out(h.dec().chunks[0]!.timestamp);
  assert.deepEqual(h.shown, [4]);
});

test('a configuration the device refuses is a failure, reported once', () => {
  const h = harness();
  h.sink.push(key([0x67, 0x64, 0x00, 0x33, 0x01]), true, 1);
  h.sink.push(delta(2), false, 2);
  assert.deepEqual(h.errors, ['NotSupportedError']);
  assert.deepEqual(h.dropped, [1, 2]);
});

test('an output covers older units the decoder skipped', () => {
  const h = harness();
  h.sink.push(key(), true, 1);
  h.sink.push(delta(2), false, 2);
  h.sink.push(delta(3), false, 3);
  h.dec().out(h.dec().chunks[2]!.timestamp);
  h.dec().out(h.dec().chunks[1]!.timestamp).closed;
  assert.deepEqual(h.shown, [3], 'a late output for an older unit is not shown after a newer one');
});
