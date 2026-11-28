import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fpsOverlay, parseSharpness, parseShowFps, streamDpr, streamStats, videoSetting } from './settings.ts';

const s = { fps: 15, latencyMs: 55, kbps: 714, codec: 'h264' as const };

test('"Show FPS" is off unless stored as on', () => {
  assert.equal(parseShowFps('1'), true);
  assert.equal(parseShowFps('0'), false);
  assert.equal(parseShowFps(null), false);
  assert.equal(parseShowFps('true'), false);
});

test('the video rows show only when the bridge lists H.264', () => {
  assert.equal(videoSetting(undefined, true, 'jpeg'), null, 'older bridge');
  assert.equal(videoSetting(['jpeg'], true, 'jpeg'), null, 'bridge without H.264');
  assert.deepEqual(videoSetting(['jpeg', 'h264'], true, 'h264'), { codec: 'h264', supported: true });
  assert.deepEqual(videoSetting(['jpeg', 'h264'], false, 'jpeg'), { codec: 'jpeg', supported: false }, 'browser without a decoder: the note');
  assert.deepEqual(videoSetting(['jpeg', 'h264'], true, 'h264', 'rtc'), { codec: 'h264', supported: true, transport: 'rtc' }, 'WebRTC offered and on');
  assert.deepEqual(videoSetting(['jpeg', 'h264'], true, 'jpeg', 'ws'), { codec: 'jpeg', supported: true, transport: 'ws' }, 'WebRTC offered, WebSocket chosen');
  assert.deepEqual(videoSetting(['jpeg', 'h264'], true, 'h264', null), { codec: 'h264', supported: true }, 'WebRTC not offered here: no Transport row');
});

test('stats show only while a tab streams', () => {
  assert.equal(streamStats(true, 'tab-1', s), 'H.264 · 15 fps · 55 ms · 714 kbit/s');
  assert.equal(streamStats(false, 'tab-1', s), null, 'offline');
  assert.equal(streamStats(true, null, s), null, 'no tab');
});

test('the FPS overlay needs the setting on', () => {
  assert.equal(fpsOverlay(false, true, 'tab-1', s), null);
  assert.equal(fpsOverlay(true, true, 'tab-1', s), 'H.264 · 15 fps · 55 ms · 714 kbit/s');
  assert.equal(fpsOverlay(true, true, null, s), null);
});

test('sharpness: sharp is the laptop\'s 2x (less on a low-density phone), fast is 1.3x', () => {
  assert.equal(parseSharpness(null), 'sharp');
  assert.equal(parseSharpness('fast'), 'fast');
  assert.equal(parseSharpness('junk'), 'sharp');
  assert.equal(streamDpr('sharp', 2.625), 2);
  assert.equal(streamDpr('fast', 2.625), 1.3);
  assert.equal(streamDpr('sharp', 1.5), 1.5);
  assert.equal(streamDpr('fast', 1.5), 1.3);
  assert.equal(streamDpr('sharp', 1), 1);
  assert.equal(streamDpr('fast', 1), 1, 'never above sharp');
  assert.equal(streamDpr('sharp', 0), 1);
});
