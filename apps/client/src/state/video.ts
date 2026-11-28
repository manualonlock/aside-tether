import type { VideoCodec } from '@aside-tether/protocol';

/**
 * The "Video: JPEG / H.264 / WebRTC" setting (pure logic plus its storage; no preact, no DOM imports).
 * H.264 is used only when the user chose it, the bridge offers it and this device can decode it.
 * WebRTC is H.264 over a track instead of the WebSocket: the socket's codec is still `h264`, which
 * is also the fallback when the track does not connect.
 */

/** The user's choice; `rtc` is experimental (bridge started with --rtc). */
export type VideoPref = VideoCodec | 'rtc';

const KEY = 'tether.video.v1';

/** What our bridge's encoder produces (libx264 baseline, level 4.0). */
export const BRIDGE_AVC = 'avc1.42C028';

export function parseVideoPref(raw: string | null): VideoPref {
  return raw === 'h264' || raw === 'rtc' ? raw : 'jpeg';
}

export function loadVideoPref(): VideoPref {
  try {
    return parseVideoPref(localStorage.getItem(KEY));
  } catch {
    return 'jpeg';
  }
}

export function saveVideoPref(c: VideoPref): void {
  try {
    localStorage.setItem(KEY, c);
  } catch {
    /* private mode: the choice lasts for this page only */
  }
}

/** The setting is shown only when both ends can do H.264. */
export function h264Offered(bridgeCodecs: readonly VideoCodec[] | undefined, deviceOk: boolean): boolean {
  return deviceOk && !!bridgeCodecs?.includes('h264');
}

/** The codec this socket should receive now. */
export function effectiveCodec(pref: VideoPref, bridgeCodecs: readonly VideoCodec[] | undefined, deviceOk: boolean): VideoCodec {
  return (pref === 'h264' || pref === 'rtc') && h264Offered(bridgeCodecs, deviceOk) ? 'h264' : 'jpeg';
}

/** This browser can take a WebRTC track and read each frame's rtpTimestamp (which stream it shows). */
export function deviceDoesRtc(g: { RTCPeerConnection?: unknown; HTMLVideoElement?: { prototype: object } } = globalThis as never): boolean {
  return typeof g.RTCPeerConnection === 'function' && !!g.HTMLVideoElement && 'requestVideoFrameCallback' in g.HTMLVideoElement.prototype;
}

/**
 * The WebRTC option is offered: the bridge has it, and this device can take a track (`deviceOk`)
 * and decode H.264 over the WebSocket, its fallback (`h264Ok` = `h264Offered`). Shown whatever
 * the current choice is.
 */
export function rtcOffered(bridgeRtc: boolean | undefined, h264Ok: boolean, deviceOk: boolean): boolean {
  return !!bridgeRtc && h264Ok && deviceOk;
}

/**
 * The codec to name in `view.start`: none for an older bridge (no `codecs` in its capabilities),
 * which knows only JPEG.
 */
export function startCodec(want: VideoCodec, bridgeCodecs: readonly VideoCodec[] | undefined): VideoCodec | undefined {
  return bridgeCodecs ? want : undefined;
}

/** WebCodecs can decode the bridge's H.264 here (hardware or software). */
export async function deviceDecodesH264(vd: unknown = (globalThis as { VideoDecoder?: unknown }).VideoDecoder): Promise<boolean> {
  const check = (vd as { isConfigSupported?: (c: object) => Promise<{ supported?: boolean }> } | undefined)?.isConfigSupported;
  if (typeof check !== 'function') return false;
  try {
    return (await check.call(vd, { codec: BRIDGE_AVC, optimizeForLatency: true })).supported === true;
  } catch {
    return false;
  }
}

export interface VideoStats {
  fps: number;
  latencyMs: number;
  kbps: number;
  /** What is on screen: `rtc` is H.264 over the WebRTC track. */
  codec: VideoCodec | 'rtc' | null;
}

export const noStats: VideoStats = { fps: 0, latencyMs: 0, kbps: 0, codec: null };

/** No frame for this long: the stats drop to 0 fps (a still page sends no frames). */
export const STATS_IDLE_MS = 1500;

/**
 * Stats for a stretch without frames, or null when nothing needs reporting: the last report already
 * said 0 fps, or the last frame is too recent.
 */
export function idleStats(last: VideoStats, sinceMs: number): VideoStats | null {
  if (sinceMs < STATS_IDLE_MS || last.fps === 0) return null;
  return { fps: 0, latencyMs: 0, kbps: 0, codec: last.codec };
}

/** "H.264 · 15 fps · 55 ms · 714 kbit/s"; "H.264 · 0 fps" while the page is still. */
export function statsLine(s: VideoStats): string {
  const name = s.codec === 'rtc' ? 'WebRTC' : s.codec === 'h264' ? 'H.264' : s.codec === 'jpeg' ? 'JPEG' : '—';
  if (s.fps === 0) return `${name} · 0 fps`;
  const rate = s.kbps >= 10_000 ? `${(s.kbps / 1000).toFixed(1)} Mbit/s` : `${s.kbps} kbit/s`;
  return `${name} · ${s.fps} fps · ${s.latencyMs} ms · ${rate}`;
}
