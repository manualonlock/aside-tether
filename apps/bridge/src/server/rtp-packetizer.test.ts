import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Depacketizer } from './h264-encoder.ts';
import { RtpClock, packetizeH264, splitAnnexB } from './rtp-packetizer.ts';

const sc4 = Buffer.from([0, 0, 0, 1]);
const sc3 = Buffer.from([0, 0, 1]);
const nal = (type: number, len: number, fill = 7) => Buffer.concat([Buffer.from([0x60 | type]), Buffer.alloc(len - 1, fill)]);

/** Payloads -> RTP packets -> the bridge's own depacketizer: the access unit comes back unchanged. */
function roundTrip(au: Buffer, maxPayload?: number): { data: Buffer; key: boolean } | 'lost' | null {
  const d = new Depacketizer();
  const payloads = packetizeH264(au, maxPayload);
  let out: ReturnType<Depacketizer['push']> = null;
  payloads.forEach((payload, i) => {
    out = d.push({ payloadType: 96, marker: i === payloads.length - 1, seq: (65534 + i) & 0xffff, timestamp: 1, payload });
  });
  return out;
}

test('splitAnnexB: 3- and 4-byte start codes, no trailing zeros of the next start code', () => {
  const sps = nal(7, 10);
  const pps = nal(8, 4);
  const idr = nal(5, 30);
  assert.deepEqual(splitAnnexB(Buffer.concat([sc4, sps, sc3, pps, sc4, idr])), [sps, pps, idr]);
  assert.deepEqual(splitAnnexB(Buffer.alloc(0)), []);
});

test('small NAL units go as single-NAL packets, in order', () => {
  const au = Buffer.concat([sc4, nal(7, 10), sc4, nal(8, 4), sc4, nal(5, 200)]);
  assert.equal(packetizeH264(au).length, 3);
  const back = roundTrip(au);
  assert.ok(back && back !== 'lost');
  assert.deepEqual(back.data, au);
  assert.equal(back.key, true);
});

test('a large NAL unit is split into FU-A fragments within the payload size, and reassembles exactly', () => {
  const big = Buffer.concat([Buffer.from([0x65]), Buffer.from(Array.from({ length: 5000 }, (_, i) => i & 0xff))]);
  const au = Buffer.concat([sc4, nal(7, 10), sc4, nal(8, 4), sc4, big]);
  const payloads = packetizeH264(au, 1100);
  assert.ok(payloads.every((p) => p.length <= 1100));
  const fus = payloads.filter((p) => (p[0]! & 0x1f) === 28);
  assert.equal(fus.length, Math.ceil(5000 / 1098));
  assert.equal(fus[0]![1]! & 0xc0, 0x80, 'start bit on the first fragment');
  assert.equal(fus.at(-1)![1]! & 0xc0, 0x40, 'end bit on the last fragment');
  assert.ok(fus.every((p) => (p[1]! & 0x1f) === 5), 'original NAL type in every FU header');
  const back = roundTrip(au, 1100);
  assert.ok(back && back !== 'lost');
  assert.deepEqual(back.data, au);
  assert.equal(back.key, true);

  const delta = Buffer.concat([sc4, Buffer.concat([Buffer.from([0x41]), Buffer.alloc(3000, 9)])]);
  const d = roundTrip(delta, 500);
  assert.ok(d && d !== 'lost');
  assert.deepEqual(d.data, delta);
  assert.equal(d.key, false);
});

test('RtpClock: 90 kHz from capture time, strictly increasing, 32-bit wrap', () => {
  const c = new RtpClock(1000, 0);
  assert.equal(c.stamp(0), 1000);
  assert.equal(c.stamp(100), 1000 + 9000);
  assert.equal(c.stamp(100), 1000 + 9001, 'same capture time: next tick');
  assert.equal(c.stamp(50), 1000 + 9002, 'older capture time: never goes back');
  const w = new RtpClock(0xffffffff - 89, 0);
  assert.equal(w.stamp(0), 0xffffffff - 89);
  assert.equal(w.stamp(2), 90, 'wraps past 2^32');
  assert.equal(w.stamp(2), 91);
  const idle = new RtpClock(0, 0);
  idle.stamp(0);
  const hours = 7 * 3600_000; // past 2^31 ticks: the wrapped difference looks negative
  assert.equal(idle.stamp(hours), (hours * 90) >>> 0, 'a long idle gap still follows the capture clock');
  assert.equal(idle.stamp(hours + 100), ((hours + 100) * 90) >>> 0);
});
