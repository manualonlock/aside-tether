import type { VideoCodec, ViewMode, Viewport } from '@aside-tether/protocol';
import { h264Offered, rtcOffered, statsLine, type Transport, type VideoStats } from './video.ts';

/**
 * The Settings sheet (pure logic plus its storage; no preact, no DOM imports).
 * "Show FPS" puts the stream's stats line over the page.
 */

const FPS_KEY = 'tether.fps.v1';

export function parseShowFps(raw: string | null): boolean {
  return raw === '1';
}

export function loadShowFps(): boolean {
  try {
    return parseShowFps(localStorage.getItem(FPS_KEY));
  } catch {
    return false;
  }
}

export function saveShowFps(on: boolean): void {
  try {
    localStorage.setItem(FPS_KEY, on ? '1' : '0');
  } catch {
    /* private mode: the choice lasts for this page only */
  }
}

const HOLD_KEY = 'tether.tabsHold.v1';

/** "Hold Tabs for bookmarks": off unless turned on (a hold on the tab count then opens the bookmarks). */
export function parseTabsHold(raw: string | null): boolean {
  return raw === '1';
}

export function loadTabsHold(): boolean {
  try {
    return parseTabsHold(localStorage.getItem(HOLD_KEY));
  } catch {
    return false;
  }
}

export function saveTabsHold(on: boolean): void {
  try {
    localStorage.setItem(HOLD_KEY, on ? '1' : '0');
  } catch {
    /* private mode: the choice lasts for this page only */
  }
}

const DISPLAY_KEY = 'tether.display.v1';

/**
 * How the laptop tab is shown. `phone`: the tab is resized to this phone's screen (mobile layout,
 * phone CSS). `desktop`: the tab keeps its laptop size and layout; the picture is scaled down to
 * fit (best in landscape).
 */
export type Display = 'phone' | 'desktop';

export function parseDisplay(raw: string | null): Display {
  return raw === 'desktop' ? 'desktop' : 'phone';
}

export function loadDisplay(): Display {
  try {
    return parseDisplay(localStorage.getItem(DISPLAY_KEY));
  } catch {
    return 'phone';
  }
}

export function saveDisplay(v: Display): void {
  try {
    localStorage.setItem(DISPLAY_KEY, v);
  } catch {
    /* private mode: the choice lasts for this page only */
  }
}

const VIEW_KEY = 'tether.view.v1';

/**
 * How the tab is shown (M16). `picture`: frames of the tab (JPEG/H.264). `html`: a read-only mirror
 * of the tab's DOM, rendered by this phone (crisp text, local scrolling and zoom).
 */
export type ViewPref = 'picture' | 'html';

export function parseView(raw: string | null): ViewPref {
  return raw === 'html' ? 'html' : 'picture';
}

export function loadView(): ViewPref {
  try {
    return parseView(localStorage.getItem(VIEW_KEY));
  } catch {
    return 'picture';
  }
}

export function saveView(v: ViewPref): void {
  try {
    localStorage.setItem(VIEW_KEY, v);
  } catch {
    /* private mode: the choice lasts for this page only */
  }
}

/** The View row in Settings: HTML is locked, with a hint, when this bridge or display cannot do it. */
export interface ViewSetting {
  /** What is shown now. */
  value: ViewPref;
  htmlEnabled: boolean;
  lockHint: string | null;
  /** HTML is chosen, but the bridge cannot mirror the tab on screen: why pictures are shown. */
  blockedNote: string | null;
}

/**
 * `blocked`: the bridge said the tab on screen cannot be mirrored. The row then shows what is on
 * screen (Picture) with a note; the stored choice is not changed.
 */
export function viewSetting(pref: ViewPref, bridgeDom: boolean | undefined, display: Display, blocked = false): ViewSetting {
  const lockHint = !bridgeDom
    ? 'HTML needs the bridge started with --dom (REPL driver).'
    : display === 'desktop'
      ? 'HTML works with Display: Phone for now.'
      : null;
  const htmlEnabled = lockHint === null;
  const value = htmlEnabled ? pref : 'picture';
  if (value === 'html' && blocked) return { value: 'picture', htmlEnabled, lockHint, blockedNote: "HTML mode can't show this tab — showing pictures." };
  return { value, htmlEnabled, lockHint, blockedNote: null };
}

/**
 * F1: a tab Aside refused to read (`dom.state unavailable blocked`: it held a frame of another site)
 * is tried in HTML again once it shows another address (the fragment does not count). `blockedUrl`
 * null: the block was for another reason, and stays.
 */
export function retryHtmlAt(blockedUrl: string | null, url: string | undefined): boolean {
  if (blockedUrl === null || url === undefined) return false;
  const bare = (u: string) => u.replace(/#.*$/, '');
  return bare(url) !== bare(blockedUrl);
}

/**
 * F1: the "protected frame" toast is shown at most once per tab; a retry on a new address that is
 * blocked again says nothing. Marks the tab as told and returns whether to toast now.
 */
export function toastBlockedOnce(told: Set<string>, tabId: string): boolean {
  if (told.has(tabId)) return false;
  told.add(tabId);
  return true;
}

/** Whether the HTML block (the tab it was set for; '' = before any tab streamed) is for the tab streamed now. */
export function htmlBlockedFor(blockedTab: string | null, streamTab: string | null): boolean {
  return blockedTab !== null && blockedTab === (streamTab ?? '');
}

/**
 * What this socket should receive. `blocked`: the bridge said the current tab cannot be mirrored
 * (too large, changing too fast, not answering): pictures for it, the choice stays.
 */
export function viewMode(pref: ViewPref, bridgeDom: boolean | undefined, display: Display, blocked: boolean): ViewMode {
  return viewSetting(pref, bridgeDom, display).value === 'html' && !blocked ? 'dom' : 'frames';
}

const SHARP_KEY = 'tether.sharpness.v1';

/**
 * Picture sharpness: the scale of the frames the screencast sends (viewport dpr). The laptop tab
 * renders at its own 2x (Retina), so "sharp" is 2x; "fast" is 1.3x (or less on a lower-density
 * screen): under half the pixels to encode, send and decode, a bit softer.
 */
export type Sharpness = 'sharp' | 'fast';

export function parseSharpness(raw: string | null): Sharpness {
  return raw === 'fast' ? 'fast' : 'sharp';
}

export function loadSharpness(): Sharpness {
  try {
    return parseSharpness(localStorage.getItem(SHARP_KEY));
  } catch {
    return 'sharp';
  }
}

export function saveSharpness(v: Sharpness): void {
  try {
    localStorage.setItem(SHARP_KEY, v);
  } catch {
    /* private mode: the choice lasts for this page only */
  }
}

/** Sharp frames are capped here: the laptop tab renders at 2x, a larger frame would only be upscaled. */
export const SHARP_MAX_DPR = 2;
/** Sharp is never below this, so it is above Fast on every screen. */
export const SHARP_MIN_DPR = 1.5;
export const FAST_DPR = 1.3;

/**
 * The viewport dpr for a sharpness on a screen of `deviceDpr`. Sharp is a class every phone on the
 * shared stream gets: it follows the screen's density, but a low-density screen asks for 1.5x, never
 * for a dpr the other phones would get, and read, as Fast (B-098). Not a flat 2x: a 1x screen, the
 * largest viewports, would send four times its pixels.
 */
export function streamDpr(v: Sharpness, deviceDpr: number): number {
  return v === 'sharp' ? Math.min(SHARP_MAX_DPR, Math.max(SHARP_MIN_DPR, deviceDpr || 1)) : Math.min(FAST_DPR, Math.max(1, deviceDpr || 1));
}

/** The Display and Sharp of a stream. Every phone that views the shared stream gets the same. */
export interface StreamChoice {
  display: Display;
  sharpness: Sharpness;
}

/** What a stream shows, read from its viewport (`view.started`). */
export function streamChoice(v: Viewport): StreamChoice {
  return { display: v.desktop ? 'desktop' : 'phone', sharpness: v.dpr <= FAST_DPR ? 'fast' : 'sharp' };
}

/**
 * Display and Sharp on this phone. `saved`: its own choice (what it tapped; stored). `stream`: what
 * the shared stream shows while this phone views it: the latest phone decides that for everyone,
 * so it can differ from `saved`. It is never stored: this phone's next start uses `saved` again.
 */
export interface ViewChoice {
  saved: StreamChoice;
  stream: StreamChoice | null;
  /** What the stream showed when this phone stopped viewing it: coming back to it unchanged is no news. */
  left?: StreamChoice;
  /**
   * A tap made while this phone viewed no stream (reconnecting, the tab had closed, a start not
   * answered yet): no bridge has heard it. Its next start takes the stream over with it instead of
   * rejoining, and the stream it then views is asked to show it (B-095).
   */
  untold?: true;
}

/** What Settings shows and what this phone's viewport reports: the stream's choice while it views one. */
export function effectiveChoice(c: ViewChoice): StreamChoice {
  return c.stream ?? c.saved;
}

const sameChoice = (a: StreamChoice, b: StreamChoice): boolean => a.display === b.display && a.sharpness === b.sharpness;

/**
 * `view.started`: the phone shows the stream's Display and Sharp. `notice` is set when that is not
 * what it showed before, so another phone chose it (this phone's own tap is shown at once by
 * `tapChoice`, and its own start reports what it shows). A phone that comes back to the stream it
 * left (reconnect, wake) and finds it as it was has seen that already: no notice.
 * `take`: this phone tapped while it viewed nothing (`untold`). That tap is the latest choice,
 * whatever the start that was answered carried (it may have left before the tap, or joined a start
 * in flight as it is): the phone keeps showing it, nothing is announced, and the caller sends it
 * as `view.resize` with `take`, which changes nothing on a stream that is this phone's already.
 */
export function adoptStream(c: ViewChoice, viewport: Viewport): { choice: ViewChoice; notice: string | null; take: boolean } {
  if (c.untold) return { choice: { saved: c.saved, stream: c.saved }, notice: null, take: true };
  const stream = streamChoice(viewport);
  const same = sameChoice(stream, effectiveChoice(c));
  if (same && c.stream) return { choice: c, notice: null, take: false };
  const known = same || (!c.stream && !!c.left && sameChoice(stream, c.left));
  const notice = known ? null : `Another phone changed the view to ${stream.display === 'desktop' ? 'Desktop' : 'Phone'}/${stream.sharpness === 'fast' ? 'Fast' : 'Sharp'}.`;
  return { choice: { saved: c.saved, stream }, notice, take: false };
}

/** The stream ended for this phone (`view.stopped`, connection lost): its own choice counts again. */
export function leaveStream(c: ViewChoice): ViewChoice {
  return c.stream ? { saved: c.saved, stream: null, left: c.stream } : c;
}

/**
 * The user tapped Display or Sharp: that is this phone's choice, and what the stream it views is
 * asked to show. While it views none the bridge cannot be told: the tap is kept as `untold`.
 */
export function tapChoice(c: ViewChoice, tap: Partial<StreamChoice>): ViewChoice {
  const saved = { ...c.saved, ...tap };
  return c.stream ? { saved, stream: { ...c.stream, ...tap } } : { saved, stream: null, untold: true };
}

/**
 * Whether a tap on these values changes nothing: they are shown and are this phone's saved choice
 * already. A value shown only because another phone chose it is not: a tap on it makes it this
 * phone's own choice and takes the stream over (G-026).
 */
export function isOwnChoice(c: ViewChoice, tap: Partial<StreamChoice>): boolean {
  const shown = effectiveChoice(c);
  return (Object.keys(tap) as (keyof StreamChoice)[]).every((k) => tap[k] === shown[k] && tap[k] === c.saved[k]);
}

export type H264LockReason = 'missing-ffmpeg' | 'browser-unsupported';
export type RtcLockReason = 'missing-ffmpeg' | 'bridge-disabled' | 'browser-unsupported';

/**
 * The video rows (Transport + Codec) in Settings.
 * Options that the bridge or browser does not support stay visible but locked/disabled with a hint
 * explaining what is required (e.g. `ffmpeg` on the Mac).
 */
export interface VideoSetting {
  /** The codec in use now. */
  codec: VideoCodec;
  /** Whether the user can select H.264. */
  h264Enabled: boolean;
  /** Why H.264 is disabled, or null when available. */
  h264LockReason: H264LockReason | null;
  /** Active transport ('ws' when WebRTC is unavailable or not selected). */
  transport: Transport;
  /** Whether the user can select WebRTC. */
  rtcEnabled: boolean;
  /** Why WebRTC is disabled, or null when available. */
  rtcLockReason: RtcLockReason | null;
  /** Clear user-facing hint when H.264 or WebRTC is locked; null when everything is available. */
  lockHint: string | null;
}

/**
 * Build the Settings sheet video controls state from bridge capabilities, device support,
 * active codec, and stored transport preference.
 */
export function videoSetting(
  bridgeCodecs: readonly VideoCodec[] | undefined,
  deviceH264: boolean,
  codec: VideoCodec,
  bridgeRtc: boolean | undefined = false,
  deviceRtc = true,
  transportPref: Transport = 'ws',
): VideoSetting {
  const bridgeH264 = !!bridgeCodecs?.includes('h264');
  const h264Enabled = h264Offered(bridgeCodecs, deviceH264);
  const h264LockReason: H264LockReason | null = !bridgeH264
    ? 'missing-ffmpeg'
    : !deviceH264
      ? 'browser-unsupported'
      : null;

  const rtcEnabled = rtcOffered(bridgeRtc, h264Enabled, deviceRtc);
  const rtcLockReason: RtcLockReason | null = !bridgeH264
    ? 'missing-ffmpeg'
    : !deviceH264
      ? 'browser-unsupported'
      : !bridgeRtc
        ? 'bridge-disabled'
        : !deviceRtc
          ? 'browser-unsupported'
          : null;

  const transport: Transport = rtcEnabled ? transportPref : 'ws';
  const activeCodec: VideoCodec = h264Enabled ? (transport === 'rtc' ? 'h264' : codec) : 'jpeg';

  let lockHint: string | null = null;
  if (!bridgeH264) {
    lockHint = 'H.264 and WebRTC require ffmpeg on your Mac (brew install ffmpeg).';
  } else if (!deviceH264) {
    lockHint = "H.264 and WebRTC aren't available in this browser (no WebCodecs H.264 decoder).";
  } else if (!bridgeRtc) {
    lockHint = 'WebRTC requires ffmpeg and starting the bridge with --rtc.';
  } else if (!deviceRtc) {
    lockHint = "WebRTC isn't available in this browser.";
  }

  return {
    codec: activeCodec,
    h264Enabled,
    h264LockReason,
    transport,
    rtcEnabled,
    rtcLockReason,
    lockHint,
  };
}

/** The live stats line, or null when nothing streams (offline, no tab). */
export function streamStats(online: boolean, streamTab: string | null, s: VideoStats): string | null {
  return online && streamTab ? statsLine(s) : null;
}

/** The FPS overlay's text: only with "Show FPS" on and a stream on screen. */
export function fpsOverlay(show: boolean, online: boolean, streamTab: string | null, s: VideoStats): string | null {
  return show ? streamStats(online, streamTab, s) : null;
}
