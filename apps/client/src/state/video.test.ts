import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseCodec, chooseTransport, deviceDecodesH264, deviceDoesRtc, effectiveCodec, h264Offered, idleStats, parseVideoPref, rtcOffered, startCodec, statsLine } from './video.ts';

const ws = (codec: 'jpeg' | 'h264') => ({ transport: 'ws' as const, codec });
const rtc = (codec: 'jpeg' | 'h264' = 'h264') => ({ transport: 'rtc' as const, codec });

test('stored transport and codec: WebSocket and JPEG unless they say otherwise', () => {
  assert.deepEqual(parseVideoPref('ws', 'h264'), ws('h264'));
  assert.deepEqual(parseVideoPref('rtc', 'jpeg'), rtc('jpeg'), 'the WebSocket codec is kept under WebRTC');
  assert.deepEqual(parseVideoPref(null, null), ws('jpeg'));
  assert.deepEqual(parseVideoPref('carrier-pigeon', 'vp9'), ws('jpeg'));
  assert.deepEqual(parseVideoPref(null, 'h264'), ws('h264'), 'one key missing: no migration');
});

test('the old single setting (tether.video.v1) migrates once', () => {
  assert.deepEqual(parseVideoPref(null, null, 'jpeg'), ws('jpeg'));
  assert.deepEqual(parseVideoPref(null, null, 'h264'), ws('h264'));
  assert.deepEqual(parseVideoPref(null, null, 'rtc'), rtc('h264'));
  assert.deepEqual(parseVideoPref(null, null, 'vp9'), ws('jpeg'));
  assert.deepEqual(parseVideoPref('ws', 'jpeg', 'rtc'), ws('jpeg'), 'the new keys win once written');
});

test('taps: Transport keeps the WebSocket codec; Codec is fixed under WebRTC', () => {
  assert.deepEqual(chooseTransport(ws('jpeg'), 'rtc'), rtc('jpeg'));
  assert.deepEqual(chooseTransport(rtc('jpeg'), 'ws'), ws('jpeg'), 'back to WebSocket restores JPEG');
  assert.deepEqual(chooseCodec(ws('jpeg'), 'h264', true), ws('h264'));
  assert.deepEqual(chooseCodec(rtc('jpeg'), 'h264', true), rtc('jpeg'), 'WebRTC on: the row is informational');
  assert.deepEqual(chooseCodec(rtc('h264'), 'jpeg', false), ws('jpeg'), 'WebRTC stored but not offered here: a codec tap leaves it');
});

test('H.264 needs the choice, the bridge and the device', () => {
  assert.equal(effectiveCodec(ws('h264'), ['jpeg', 'h264'], true), 'h264');
  assert.equal(effectiveCodec(ws('h264'), ['jpeg'], true), 'jpeg', 'bridge without ffmpeg / TETHER_H264');
  assert.equal(effectiveCodec(ws('h264'), undefined, true), 'jpeg', 'older bridge');
  assert.equal(effectiveCodec(ws('h264'), ['jpeg', 'h264'], false), 'jpeg', 'device cannot decode');
  assert.equal(effectiveCodec(ws('jpeg'), ['jpeg', 'h264'], true), 'jpeg');
  assert.equal(h264Offered(['jpeg', 'h264'], true), true);
  assert.equal(h264Offered(['jpeg', 'h264'], false), false);
});

test('view.start names a codec only to a bridge that lists codecs', () => {
  assert.equal(startCodec('jpeg', undefined), undefined);
  assert.equal(startCodec('jpeg', ['jpeg']), 'jpeg');
  assert.equal(startCodec('h264', ['jpeg', 'h264']), 'h264');
});

test('device support comes from VideoDecoder.isConfigSupported for the bridge profile', async () => {
  assert.equal(await deviceDecodesH264(undefined), false, 'no WebCodecs');
  let asked: unknown;
  const vd = { isConfigSupported: async (c: unknown) => ((asked = c), { supported: true }) };
  assert.equal(await deviceDecodesH264(vd), true);
  assert.deepEqual(asked, { codec: 'avc1.42C028', optimizeForLatency: true });
  assert.equal(await deviceDecodesH264({ isConfigSupported: async () => ({ supported: false }) }), false);
  assert.equal(await deviceDecodesH264({ isConfigSupported: async () => Promise.reject(new TypeError('bad')) }), false);
});

test('the stats line names the codec and the bitrate', () => {
  assert.equal(statsLine({ fps: 15, latencyMs: 55, kbps: 714, codec: 'h264' }), 'H.264 · 15 fps · 55 ms · 714 kbit/s');
  assert.equal(statsLine({ fps: 15, latencyMs: 53, kbps: 16_707, codec: 'jpeg' }), 'JPEG · 15 fps · 53 ms · 16.7 Mbit/s');
});

test('a still page reads 0 fps, without a stale latency or bitrate', () => {
  assert.equal(statsLine({ fps: 0, latencyMs: 0, kbps: 0, codec: 'jpeg' }), 'JPEG · 0 fps');
  assert.equal(statsLine({ fps: 0, latencyMs: 0, kbps: 0, codec: null }), '— · 0 fps');
  assert.equal(statsLine({ fps: 3, latencyMs: 40, kbps: 12, codec: 'html', tapMs: 95 }), 'HTML · 3 fps · 40 ms · 12 kbit/s · tap 95 ms');
  assert.equal(statsLine({ fps: 0, latencyMs: 0, kbps: 0, codec: 'html', tapMs: 95 }), 'HTML · 0 fps · tap 95 ms');
});

test('no frames for a while: one 0 fps report, then nothing until frames come back', () => {
  const live = { fps: 15, latencyMs: 55, kbps: 714, codec: 'h264' as const };
  assert.equal(idleStats(live, 1000), null, 'a frame was painted recently');
  const idle = idleStats(live, 1600);
  assert.deepEqual(idle, { fps: 0, latencyMs: 0, kbps: 0, codec: 'h264' });
  assert.equal(idleStats(idle!, 5000), null, 'already reported');
});

test('WebRTC: stored, used as H.264 on the socket, offered only with the bridge flag and a capable browser', () => {
  assert.equal(effectiveCodec(rtc('jpeg'), ['jpeg', 'h264'], true), 'h264');
  assert.equal(effectiveCodec(rtc('jpeg'), ['jpeg'], true), 'jpeg', 'no H.264 on the bridge: JPEG');
  assert.equal(effectiveCodec(rtc('jpeg'), ['jpeg', 'h264'], false), 'jpeg', 'no decoder: JPEG');
  assert.equal(rtcOffered(true, true, true), true);
  assert.equal(rtcOffered(undefined, true, true), false, 'bridge without --rtc');
  assert.equal(rtcOffered(true, false, true), false, 'H.264 is its fallback');
  assert.equal(rtcOffered(true, true, false), false);
  class Video {}
  (Video.prototype as { requestVideoFrameCallback?: unknown }).requestVideoFrameCallback = () => 0;
  assert.equal(deviceDoesRtc({ RTCPeerConnection: class {}, HTMLVideoElement: Video }), true);
  assert.equal(deviceDoesRtc({ RTCPeerConnection: class {}, HTMLVideoElement: class {} }), false, 'no rVFC: no way to map frames to streams');
  assert.equal(deviceDoesRtc({ HTMLVideoElement: Video }), false);
  assert.equal(statsLine({ fps: 15, latencyMs: 86, kbps: 1946, codec: 'rtc' }), 'WebRTC · 15 fps · 86 ms · 1946 kbit/s');
});
