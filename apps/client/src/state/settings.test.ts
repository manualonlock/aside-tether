import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fpsOverlay, parseShowFps, streamStats, videoSetting } from './settings.ts';

const s = { fps: 15, latencyMs: 55, kbps: 714, codec: 'h264' as const };

test('"Show FPS" is off unless stored as on', () => {
  assert.equal(parseShowFps('1'), true);
  assert.equal(parseShowFps('0'), false);
  assert.equal(parseShowFps(null), false);
  assert.equal(parseShowFps('true'), false);
});

test('the Video row shows only when the bridge lists H.264', () => {
  assert.equal(videoSetting(undefined, true, 'jpeg'), null, 'older bridge');
  assert.equal(videoSetting(['jpeg'], true, 'jpeg'), null, 'bridge without H.264');
  assert.deepEqual(videoSetting(['jpeg', 'h264'], true, 'h264'), { value: 'h264', supported: true });
  assert.deepEqual(videoSetting(['jpeg', 'h264'], false, 'jpeg'), { value: 'jpeg', supported: false }, 'browser without a decoder: the note');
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
