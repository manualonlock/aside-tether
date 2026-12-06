import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Viewport } from '@aside-tether/protocol';
import { FAST_DPR, SHARP_MAX_DPR, adoptStream, effectiveChoice, fpsOverlay, htmlBlockedFor, retryHtmlAt, toastBlockedOnce, isOwnChoice, leaveStream, parseDisplay, parseSharpness, parseShowFps, parseTabsHold, parseView, saveDisplay, saveSharpness, streamChoice, streamDpr, streamStats, tapChoice, videoSetting, viewMode, viewSetting, type ViewChoice } from './settings.ts';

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

test("sharpness: sharp is the screen's dpr between 1.5x and the laptop's 2x, fast is 1.3x (less on a low-density screen)", () => {
  assert.equal(parseSharpness(null), 'sharp');
  assert.equal(parseSharpness('fast'), 'fast');
  assert.equal(parseSharpness('junk'), 'sharp');
  assert.equal(streamDpr('sharp', 2.625), 2);
  assert.equal(streamDpr('fast', 2.625), 1.3);
  assert.equal(streamDpr('sharp', 2), 2);
  assert.equal(streamDpr('sharp', 1.75), 1.75);
  assert.equal(streamDpr('sharp', 1.5), 1.5);
  // The floor (B-098): a 1x screen sends 1.5x, above Fast, not the 4x pixels of a flat 2x.
  assert.equal(streamDpr('sharp', 1.3), 1.5);
  assert.equal(streamDpr('sharp', 1), 1.5);
  assert.equal(streamDpr('sharp', 0), 1.5);
  assert.equal(streamDpr('fast', 2), 1.3);
  assert.equal(streamDpr('fast', 1.5), 1.3);
  assert.equal(streamDpr('fast', 1), 1);
  assert.equal(streamDpr('fast', 0), 1);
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

const phoneVp = (dpr: number): Viewport => ({ width: 390, height: 700, dpr, mobile: true });
const deskVp = (dpr: number): Viewport => ({ width: 390, height: 700, dpr, mobile: false, desktop: true });
const own = (display: 'phone' | 'desktop', sharpness: 'sharp' | 'fast'): ViewChoice => ({ saved: { display, sharpness }, stream: null });

test('B-098 Sharp is a class, not the screen density: on a 1x screen it is never at or below Fast, and every phone reads it as Sharp', () => {
  for (const deviceDpr of [0, 1, 1.25, 1.3, 1.5, 2, 3]) {
    const sharp = streamDpr('sharp', deviceDpr);
    const fast = streamDpr('fast', deviceDpr);
    assert.ok(sharp > FAST_DPR && sharp <= SHARP_MAX_DPR, `sharp on a ${deviceDpr}x screen: ${sharp}`);
    assert.ok(fast <= FAST_DPR && fast >= 1, `fast on a ${deviceDpr}x screen: ${fast}`);
    assert.equal(streamChoice(phoneVp(sharp)).sharpness, 'sharp', `${deviceDpr}x`);
    assert.equal(streamChoice(phoneVp(fast)).sharpness, 'fast', `${deviceDpr}x`);
  }
  // A 1x device joins with Sharp (1.5x): a 2x phone that shows Sharp gets no "Fast" notice and keeps Sharp.
  assert.equal(streamDpr('sharp', 1), 1.5);
  const joined = adoptStream(adoptStream(own('phone', 'sharp'), phoneVp(2)).choice, { ...phoneVp(streamDpr('sharp', 1)), width: 800, height: 882 });
  assert.equal(joined.notice, null);
  assert.deepEqual(effectiveChoice(joined.choice), { display: 'phone', sharpness: 'sharp' });
  // And a phone on Fast is told the class that was chosen.
  assert.equal(adoptStream(own('phone', 'fast'), phoneVp(streamDpr('sharp', 1))).notice, 'Another phone changed the view to Phone/Sharp.');
});

test("G-020 streamChoice: a stream's Display and Sharp, read from its viewport", () => {
  for (const [vp, display, sharpness] of [
    [phoneVp(2), 'phone', 'sharp'],
    [phoneVp(1.5), 'phone', 'sharp'],
    [phoneVp(3), 'phone', 'sharp'],
    [phoneVp(1.3), 'phone', 'fast'],
    [phoneVp(1), 'phone', 'fast'],
    [deskVp(2), 'desktop', 'sharp'],
    [deskVp(1.5), 'desktop', 'sharp'],
    [deskVp(1.3), 'desktop', 'fast'],
    [deskVp(1), 'desktop', 'fast'],
  ] as const) {
    assert.deepEqual(streamChoice(vp), { display, sharpness }, JSON.stringify(vp));
  }
});

test('G-020 view.started: the phone shows the Display and Sharp of the stream, its saved choice stays', (t) => {
  const writes: string[] = [];
  const had = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem: (k: string, v: string) => void writes.push(`${k}=${v}`) } });
  t.after(() => (had ? Object.defineProperty(globalThis, 'localStorage', had) : delete (globalThis as { localStorage?: unknown }).localStorage));

  const mine = own('phone', 'sharp');
  const a = adoptStream(mine, deskVp(1.3));
  assert.deepEqual(effectiveChoice(a.choice), { display: 'desktop', sharpness: 'fast' }, 'what Settings shows and the next resize reports');
  assert.deepEqual(a.choice.saved, { display: 'phone', sharpness: 'sharp' });
  assert.equal(a.notice, 'Another phone changed the view to Desktop/Fast.');

  const b = adoptStream(a.choice, phoneVp(1.3));
  assert.deepEqual(effectiveChoice(b.choice), { display: 'phone', sharpness: 'fast' });
  assert.equal(b.notice, 'Another phone changed the view to Phone/Fast.');

  // The stream ended for this phone (view.stopped, connection lost): its own choice counts again.
  const left = leaveStream(b.choice);
  assert.deepEqual(effectiveChoice(left), { display: 'phone', sharpness: 'sharp' });
  assert.equal(leaveStream(left), left);
  assert.deepEqual(writes, [], 'what another phone chose is never saved here');

  // Only this phone's own taps are saved.
  saveDisplay('desktop');
  saveSharpness('fast');
  assert.deepEqual(writes, ['tether.display.v1=desktop', 'tether.sharpness.v1=fast']);
});

test('G-020 view.started without a change of Display or Sharp gives no notice', () => {
  // The stream this phone started or joined with its own choice.
  assert.equal(adoptStream(own('phone', 'sharp'), phoneVp(2)).notice, null);
  assert.equal(adoptStream(own('desktop', 'fast'), deskVp(1.3)).notice, null);
  // Only the size changed (the owner rotated, or the viewport was handed over).
  const viewing = adoptStream(own('phone', 'sharp'), deskVp(2)).choice;
  const again = adoptStream(viewing, { ...deskVp(2), width: 700, height: 390 });
  assert.equal(again.notice, null);
  assert.deepEqual(again.choice, viewing);
});

test("G-020 a tap is this phone's choice: saved, shown at once, and its own echo gives no notice", () => {
  // While it shows another phone's Desktop/Fast, the user taps Sharp.
  const viewing = adoptStream(own('phone', 'sharp'), deskVp(1.3)).choice;
  const tapped = tapChoice(viewing, { sharpness: 'sharp' });
  assert.deepEqual(effectiveChoice(tapped), { display: 'desktop', sharpness: 'sharp' }, "the other phone's Display stays");
  assert.deepEqual(tapped.saved, { display: 'phone', sharpness: 'sharp' }, 'Display was not tapped: the saved one stays');
  const echo = adoptStream(tapped, deskVp(2));
  assert.equal(echo.notice, null);
  assert.deepEqual(echo.choice, tapped);

  const display = tapChoice(tapped, { display: 'phone' });
  assert.deepEqual(effectiveChoice(display), { display: 'phone', sharpness: 'sharp' });
  assert.equal(adoptStream(display, phoneVp(2)).notice, null);

  // Not viewing (offline, no tab): the tap changes the saved choice, and no bridge has heard it.
  assert.deepEqual(tapChoice(own('phone', 'sharp'), { display: 'desktop' }), { ...own('desktop', 'sharp'), untold: true });
});

test('B-095 a tap made while the phone views nothing is not lost: the next stream it views is asked to show it, and nothing is announced', () => {
  // Saved Phone/Sharp; another phone chose Desktop/Sharp. Then the stream ends for this phone
  // (reconnecting, the tab closed) or its start is not answered yet, and the user taps Fast.
  const away = leaveStream(adoptStream(adoptStream(own('phone', 'sharp'), phoneVp(2)).choice, deskVp(2)).choice);
  const tapped = tapChoice(away, { sharpness: 'fast' });
  assert.equal(tapped.untold, true);
  assert.deepEqual(effectiveChoice(tapped), { display: 'phone', sharpness: 'fast' });
  assert.equal(leaveStream(tapped), tapped, 'still untold while it views nothing');
  assert.equal(tapChoice(tapped, { display: 'desktop' }).untold, true);

  // The stream it comes back to still shows Desktop/Sharp (a rejoin that left before the tap): that
  // is not news from another phone. The phone keeps showing its tap and takes the stream over with it.
  const back = adoptStream(tapped, deskVp(2));
  assert.deepEqual([back.notice, back.take], [null, true]);
  assert.deepEqual(effectiveChoice(back.choice), { display: 'phone', sharpness: 'fast' });
  assert.deepEqual(back.choice.saved, { display: 'phone', sharpness: 'fast' });
  assert.equal(back.choice.untold, undefined, 'told once');
  // The stream its own takeover start made: the same, and the bridge is told once more who chose it.
  assert.deepEqual([adoptStream(tapped, phoneVp(1.3)).notice, adoptStream(tapped, phoneVp(1.3)).take], [null, true]);
  // The echo of the take, and what another phone chooses later, are read as usual.
  const echo = adoptStream(back.choice, phoneVp(1.3));
  assert.deepEqual([echo.notice, echo.take], [null, false]);
  assert.deepEqual(echo.choice, back.choice);
  const later = adoptStream(back.choice, deskVp(2));
  assert.deepEqual([later.notice, later.take], ['Another phone changed the view to Desktop/Sharp.', false]);

  // A tap while it views a stream is sent at once (`view.resize`): nothing is owed.
  const viewing = adoptStream(own('phone', 'sharp'), deskVp(2)).choice;
  assert.equal(tapChoice(viewing, { sharpness: 'fast' }).untold, undefined);
  assert.equal(adoptStream(tapChoice(viewing, { sharpness: 'fast' }), deskVp(1.3)).take, false);
  // And a rejoin without a tap takes nothing.
  assert.equal(adoptStream(away, deskVp(2)).take, false);
});

test('B-098 on a 1x screen the stream is read like on any other: its own Sharp is 1.5x, a 1x stream is Fast', () => {
  // deviceDpr 1: the phone's own Sharp stream is not announced.
  const mine = adoptStream(own('phone', 'sharp'), phoneVp(streamDpr('sharp', 1)));
  assert.equal(mine.notice, null);
  assert.deepEqual(effectiveChoice(mine.choice), { display: 'phone', sharpness: 'sharp' });
  assert.equal(adoptStream(own('phone', 'fast'), phoneVp(streamDpr('fast', 1))).notice, null);
  // Another phone's Sharp (2x, or 1.5x from a 1x screen) or Fast (1.3x, or 1x from a 1x screen) is read from the viewport.
  assert.equal(adoptStream(own('phone', 'fast'), phoneVp(1.5)).notice, 'Another phone changed the view to Phone/Sharp.');
  assert.equal(adoptStream(own('phone', 'fast'), phoneVp(2)).notice, 'Another phone changed the view to Phone/Sharp.');
  assert.equal(adoptStream(own('phone', 'sharp'), phoneVp(1.3)).notice, 'Another phone changed the view to Phone/Fast.');
  assert.equal(adoptStream(own('phone', 'sharp'), phoneVp(1)).notice, 'Another phone changed the view to Phone/Fast.');
});

test('B-095 a phone that comes back to the stream it left (wake, reconnect) shows it without a notice; a change made meanwhile is announced', () => {
  // Saved Desktop/Sharp; another phone chose Phone/Fast, announced once.
  const first = adoptStream(adoptStream(own('desktop', 'sharp'), deskVp(2)).choice, phoneVp(1.3));
  assert.equal(first.notice, 'Another phone changed the view to Phone/Fast.');
  // The stream ends for this phone (background, connection lost): Settings shows its own choice again.
  const away = leaveStream(first.choice);
  assert.deepEqual(effectiveChoice(away), { display: 'desktop', sharpness: 'sharp' });
  assert.deepEqual(away.saved, { display: 'desktop', sharpness: 'sharp' });
  // It rejoins the stream as it is: nothing new to announce, and the stream's choice is shown again.
  const back = adoptStream(away, { ...phoneVp(1.3), width: 360, height: 640 });
  assert.equal(back.notice, null);
  assert.deepEqual(effectiveChoice(back.choice), { display: 'phone', sharpness: 'fast' });
  assert.deepEqual(back.choice.saved, { display: 'desktop', sharpness: 'sharp' });
  // Nobody else was viewing any more: its own start, with its saved choice, is no news either.
  assert.equal(adoptStream(away, deskVp(2)).notice, null);
  // Somebody changed the view while it was away: that is announced.
  assert.equal(adoptStream(away, deskVp(1.3)).notice, 'Another phone changed the view to Desktop/Fast.');
  // What it left is forgotten once it views again: a later change back to it is announced as usual.
  assert.equal(adoptStream(adoptStream(away, deskVp(2)).choice, phoneVp(1.3)).notice, 'Another phone changed the view to Phone/Fast.');
});

test('G-026 a tap on the value shown is a choice of its own only when it is not the saved one', () => {
  const adopted = adoptStream(own('phone', 'sharp'), deskVp(1.3)).choice;
  assert.equal(isOwnChoice(adopted, { display: 'desktop' }), false, 'shown, but chosen by another phone');
  assert.equal(isOwnChoice(adopted, { sharpness: 'fast' }), false);
  assert.equal(isOwnChoice(adopted, { display: 'phone' }), false, 'saved, but not what is shown');
  const tapped = tapChoice(adopted, { display: 'desktop' });
  assert.deepEqual(tapped.saved, { display: 'desktop', sharpness: 'sharp' });
  assert.deepEqual(effectiveChoice(tapped), { display: 'desktop', sharpness: 'fast' }, 'the stream is unchanged');
  assert.equal(isOwnChoice(tapped, { display: 'desktop' }), true, 'now it is: a second tap does nothing');
  assert.equal(isOwnChoice(own('phone', 'sharp'), { sharpness: 'sharp' }), true, 'not viewing: the saved value is the one shown');
  assert.equal(isOwnChoice(own('phone', 'sharp'), { sharpness: 'fast' }), false);
});

test("G-020 HTML mode follows the Display shown: another phone's Desktop gives pictures, back to Phone gives HTML again", () => {
  const mine = own('phone', 'sharp');
  assert.equal(viewMode('html', true, effectiveChoice(mine).display, false), 'dom');
  const desktop = adoptStream(mine, deskVp(2)).choice;
  assert.equal(viewMode('html', true, effectiveChoice(desktop).display, false), 'frames');
  assert.match(viewSetting('html', true, effectiveChoice(desktop).display).lockHint ?? '', /Display: Phone/);
  const phone = adoptStream(desktop, phoneVp(2)).choice;
  assert.equal(viewMode('html', true, effectiveChoice(phone).display, false), 'dom');
  assert.equal(viewMode('html', true, effectiveChoice(leaveStream(desktop)).display, false), 'dom');
});

test('F1 a tab Aside refused to read is tried in HTML again at its next address, not at the same one or a fragment', () => {
  assert.equal(retryHtmlAt('https://mdn.test/a', 'https://mdn.test/a'), false);
  assert.equal(retryHtmlAt('https://mdn.test/a', 'https://mdn.test/a#part'), false);
  assert.equal(retryHtmlAt('https://mdn.test/a', 'https://mdn.test/b'), true);
  assert.equal(retryHtmlAt(null, 'https://mdn.test/b'), false, 'blocked for another reason: stays');
  assert.equal(retryHtmlAt('https://mdn.test/a', undefined), false);
});

test('F1 the protected-frame toast is shown once per tab; a retry on a new address that is blocked again is silent', () => {
  const told = new Set<string>();
  assert.equal(toastBlockedOnce(told, 'a'), true);
  assert.equal(toastBlockedOnce(told, 'a'), false);
  assert.equal(toastBlockedOnce(told, 'b'), true);
});

test('"Hold Tabs for bookmarks" is off unless stored as on', () => {
  assert.equal(parseTabsHold('1'), true);
  assert.equal(parseTabsHold(null), false);
  assert.equal(parseTabsHold('0'), false);
});
