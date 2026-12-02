import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fpsOverlay, htmlBlockedFor, parseDisplay, parseSharpness, parseShowFps, parseView, streamDpr, streamStats, videoSetting, viewMode, viewSetting } from './settings.ts';

const s = { fps: 15, latencyMs: 55, kbps: 714, codec: 'h264' as const };

test('"Show FPS" is off unless stored as on', () => {
  assert.equal(parseShowFps('1'), true);
  assert.equal(parseShowFps('0'), false);
  assert.equal(parseShowFps(null), false);
  assert.equal(parseShowFps('true'), false);
});

test('M8: locks H.264 and WebRTC with an ffmpeg hint when bridge omits H.264', () => {
  for (const codecs of [undefined, ['jpeg'] as const]) {
    const v = videoSetting(codecs, true, 'h264', false, true, 'rtc');
    assert.equal(v.codec, 'jpeg');
    assert.equal(v.transport, 'ws');
    assert.equal(v.h264Enabled, false);
    assert.equal(v.h264LockReason, 'missing-ffmpeg');
    assert.equal(v.rtcEnabled, false);
    assert.equal(v.rtcLockReason, 'missing-ffmpeg');
    assert.match(v.lockHint ?? '', /ffmpeg/i);
  }
});

test('M8: locks H.264 and WebRTC when browser lacks WebCodecs H.264 decoder', () => {
  const v = videoSetting(['jpeg', 'h264'], false, 'jpeg', true, true, 'rtc');
  assert.equal(v.codec, 'jpeg');
  assert.equal(v.transport, 'ws');
  assert.equal(v.h264Enabled, false);
  assert.equal(v.h264LockReason, 'browser-unsupported');
  assert.equal(v.rtcEnabled, false);
  assert.equal(v.rtcLockReason, 'browser-unsupported');
  assert.match(v.lockHint ?? '', /WebCodecs H\.264 decoder/);
});

test('M8: enables H.264 and locks WebRTC when bridge has H.264 without WebRTC', () => {
  const v = videoSetting(['jpeg', 'h264'], true, 'h264', false, true, 'rtc');
  assert.equal(v.codec, 'h264');
  assert.equal(v.transport, 'ws');
  assert.equal(v.h264Enabled, true);
  assert.equal(v.h264LockReason, null);
  assert.equal(v.rtcEnabled, false);
  assert.equal(v.rtcLockReason, 'bridge-disabled');
  assert.match(v.lockHint ?? '', /WebRTC.*--rtc/i);
});

test('M8: enables H.264 and locks WebRTC when browser lacks WebRTC frame callback', () => {
  const v = videoSetting(['jpeg', 'h264'], true, 'jpeg', true, false, 'rtc');
  assert.equal(v.codec, 'jpeg');
  assert.equal(v.transport, 'ws');
  assert.equal(v.h264Enabled, true);
  assert.equal(v.rtcEnabled, false);
  assert.equal(v.rtcLockReason, 'browser-unsupported');
  assert.match(v.lockHint ?? '', /WebRTC isn't available in this browser/);
});

test('M8: enables both H.264 and WebRTC with no lock hint when fully supported', () => {
  const rtcOn = videoSetting(['jpeg', 'h264'], true, 'jpeg', true, true, 'rtc');
  assert.deepEqual(rtcOn, {
    codec: 'h264',
    h264Enabled: true,
    h264LockReason: null,
    transport: 'rtc',
    rtcEnabled: true,
    rtcLockReason: null,
    lockHint: null,
  });

  const wsOn = videoSetting(['jpeg', 'h264'], true, 'jpeg', true, true, 'ws');
  assert.deepEqual(wsOn, {
    codec: 'jpeg',
    h264Enabled: true,
    h264LockReason: null,
    transport: 'ws',
    rtcEnabled: true,
    rtcLockReason: null,
    lockHint: null,
  });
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

test("sharpness: sharp is the laptop's 2x (less on a low-density phone), fast is 1.3x", () => {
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

test('M15 display: phone unless desktop was chosen', () => {
  assert.equal(parseDisplay(null), 'phone');
  assert.equal(parseDisplay('desktop'), 'desktop');
  assert.equal(parseDisplay('junk'), 'phone');
});

test('M16 View: Picture unless stored as HTML', () => {
  assert.equal(parseView('html'), 'html');
  assert.equal(parseView('picture'), 'picture');
  assert.equal(parseView(null), 'picture');
  assert.equal(parseView('dom'), 'picture');
});

test('M16 View: HTML is locked with a hint without --dom, and in Desktop display', () => {
  assert.deepEqual(viewSetting('html', true, 'phone'), { value: 'html', htmlEnabled: true, lockHint: null, blockedNote: null });
  const noBridge = viewSetting('html', undefined, 'phone');
  assert.equal(noBridge.value, 'picture');
  assert.equal(noBridge.htmlEnabled, false);
  assert.match(noBridge.lockHint ?? '', /--dom/);
  const desktop = viewSetting('html', true, 'desktop');
  assert.equal(desktop.value, 'picture');
  assert.match(desktop.lockHint ?? '', /Display: Phone/);
});

test('M16 View: the socket mode is dom only for HTML that can be shown and is not blocked for this tab', () => {
  assert.equal(viewMode('html', true, 'phone', false), 'dom');
  assert.equal(viewMode('html', true, 'phone', true), 'frames');
  assert.equal(viewMode('html', false, 'phone', false), 'frames');
  assert.equal(viewMode('html', true, 'desktop', false), 'frames');
  assert.equal(viewMode('picture', true, 'phone', false), 'frames');
});

test('G-012 View: HTML blocked for the streamed tab shows Picture as active, with a note; the choice is not changed', () => {
  const open = viewSetting('html', true, 'phone');
  const blocked = viewSetting('html', true, 'phone', htmlBlockedFor('tab-a', 'tab-a'));
  assert.equal(blocked.value, 'picture', 'what is on screen');
  assert.equal(blocked.blockedNote, "HTML mode can't show this tab — showing pictures.");
  assert.equal(blocked.htmlEnabled, true, 'HTML can be asked for again');
  assert.equal(blocked.lockHint, null);

  // Blocked for another tab: nothing changes for the one on screen.
  assert.equal(htmlBlockedFor('tab-a', 'tab-b'), false);
  assert.deepEqual(viewSetting('html', true, 'phone', htmlBlockedFor('tab-a', 'tab-b')), open);
  assert.deepEqual(open, { value: 'html', htmlEnabled: true, lockHint: null, blockedNote: null });
  // No block at all, and a block set before any tab streamed (kept under '').
  assert.equal(htmlBlockedFor(null, 'tab-a'), false);
  assert.equal(htmlBlockedFor(null, null), false);
  assert.equal(htmlBlockedFor('', null), true);
});

test('G-012 View: the blocked note is only for HTML that was chosen and can be shown', () => {
  assert.deepEqual(viewSetting('picture', true, 'phone', true), { value: 'picture', htmlEnabled: true, lockHint: null, blockedNote: null });
  const noBridge = viewSetting('html', undefined, 'phone', true);
  assert.match(noBridge.lockHint ?? '', /--dom/);
  assert.equal(noBridge.blockedNote, null, 'the lock hint explains the pictures');
  assert.equal(viewSetting('html', true, 'desktop', true).blockedNote, null);
});

test('M16 the stats line names HTML', async () => {
  const { statsLine } = await import('./video.ts');
  assert.equal(statsLine({ fps: 4, latencyMs: 90, kbps: 12, codec: 'html' }), 'HTML · 4 fps · 90 ms · 12 kbit/s');
});
