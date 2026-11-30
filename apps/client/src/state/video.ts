import type { VideoCodec } from '@aside-tether/protocol';

/**
 * The video settings: a transport (WebSocket or WebRTC) and a codec (pure logic plus its storage;
 * no preact, no DOM imports). H.264 is used only when the user chose it, the bridge offers it and
 * this device can decode it. WebRTC carries H.264 over a track instead of the WebSocket: the
 * socket's codec is still `h264`, which is also the fallback when the track does not connect.
 */

/** How frames travel; `rtc` needs a bridge started with --rtc. */
export type Transport = 'ws' | 'rtc';

/**
 * The user's choice. `codec` is the WebSocket codec and is kept while WebRTC is on, so switching
 * back restores it; WebRTC itself always carries H.264.
 */
export interface VideoPref {
  transport: Transport;
  codec: VideoCodec;
}

const TRANSPORT_KEY = 'tether.transport.v1';
const CODEC_KEY = 'tether.codec.v1';
/** The single setting before transport and codec were split: jpeg | h264 | rtc. Read, never written. */
const LEGACY_KEY = 'tether.video.v1';

const defaultPref: VideoPref = { transport: 'ws', codec: 'jpeg' };

/** What our bridge's encoder produces (libx264 baseline, level 4.0). */
export const BRIDGE_AVC = 'avc1.42C028';

/**
 * The stored choice. Without the new keys the legacy value migrates: jpeg → WebSocket + JPEG,
 * h264 → WebSocket + H.264, rtc → WebRTC (+ H.264 for the WebSocket).
 */
export function parseVideoPref(transport: string | null, codec: string | null, legacy: string | null = null): VideoPref {
  if (transport === null && codec === null) {
    if (legacy === 'rtc') return { transport: 'rtc', codec: 'h264' };
    return { transport: 'ws', codec: legacy === 'h264' ? 'h264' : 'jpeg' };
  }
  return { transport: transport === 'rtc' ? 'rtc' : 'ws', codec: codec === 'h264' ? 'h264' : 'jpeg' };
}

export function loadVideoPref(): VideoPref {
  try {
    return parseVideoPref(localStorage.getItem(TRANSPORT_KEY), localStorage.getItem(CODEC_KEY), localStorage.getItem(LEGACY_KEY));
  } catch {
    return defaultPref;
  }
}

export function saveVideoPref(p: VideoPref): void {
  try {
    localStorage.setItem(TRANSPORT_KEY, p.transport);
    localStorage.setItem(CODEC_KEY, p.codec);
  } catch {
    /* private mode: the choice lasts for this page only */
  }
}

/** A Transport tap: the WebSocket codec is kept for later. */
export function chooseTransport(p: VideoPref, transport: Transport): VideoPref {
  return { ...p, transport };
}

/**
 * A Codec tap. With WebRTC shown and on, the codec is fixed (H.264) and the tap changes nothing.
 * With WebRTC not offered here, picking a codec also leaves a stored WebRTC choice (as picking
 * JPEG or H.264 did when WebRTC sat in the same row).
 */
export function chooseCodec(p: VideoPref, codec: VideoCodec, rtcOk: boolean): VideoPref {
  if (rtcOk && p.transport === 'rtc') return p;
  return { transport: 'ws', codec };
}

/** The setting is shown only when both ends can do H.264. */
export function h264Offered(bridgeCodecs: readonly VideoCodec[] | undefined, deviceOk: boolean): boolean {
  return deviceOk && !!bridgeCodecs?.includes('h264');
}

/** The codec this socket should receive now. */
export function effectiveCodec(pref: VideoPref, bridgeCodecs: readonly VideoCodec[] | undefined, deviceOk: boolean): VideoCodec {
  const want = pref.transport === 'rtc' ? 'h264' : pref.codec;
  return want === 'h264' && h264Offered(bridgeCodecs, deviceOk) ? 'h264' : 'jpeg';
}

/** This browser can take a WebRTC track and read each frame's rtpTimestamp (which stream it shows). */
export function deviceDoesRtc(g: { RTCPeerConnection?: unknown; HTMLVideoElement?: { prototype: object } } = globalThis as never): boolean {
  return typeof g.RTCPeerConnection === 'function' && !!g.HTMLVideoElement && 'requestVideoFrameCallback' in g.HTMLVideoElement.prototype;
}

/**
 * The Transport row (WebSocket | WebRTC) is offered: the bridge has it, and this device can take a track (`deviceOk`)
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
  /** What is on screen: `rtc` is H.264 over the WebRTC track, `html` the DOM mirror (fps = batches/s). */
  codec: VideoCodec | 'rtc' | 'html' | null;
  /** HTML mode: the last tap, from sending it to the first change on screen (ms). */
  tapMs?: number;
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
  return { fps: 0, latencyMs: 0, kbps: 0, codec: last.codec, ...(last.tapMs !== undefined ? { tapMs: last.tapMs } : {}) };
}

/** "H.264 · 15 fps · 55 ms · 714 kbit/s"; "H.264 · 0 fps" while the page is still; HTML adds "· tap 120 ms". */
export function statsLine(s: VideoStats): string {
  const name = s.codec === 'rtc' ? 'WebRTC' : s.codec === 'h264' ? 'H.264' : s.codec === 'jpeg' ? 'JPEG' : s.codec === 'html' ? 'HTML' : '—';
  const tap = s.tapMs !== undefined ? ` · tap ${s.tapMs} ms` : '';
  if (s.fps === 0) return `${name} · 0 fps${tap}`;
  const rate = s.kbps >= 10_000 ? `${(s.kbps / 1000).toFixed(1)} Mbit/s` : `${s.kbps} kbit/s`;
  return `${name} · ${s.fps} fps · ${s.latencyMs} ms · ${rate}${tap}`;
}
