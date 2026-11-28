import type { VideoCodec } from '@aside-tether/protocol';
import { h264Offered, statsLine, type Transport, type VideoStats } from './video.ts';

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

const SHARP_KEY = 'tether.sharpness.v1';

/**
 * Picture sharpness: the scale of the frames the screencast sends (viewport dpr). The laptop tab
 * renders at its own 2x (Retina), so "sharp" is 2x (or less on a lower-density phone); "fast" is
 * 1.3x: under half the pixels to encode, send and decode, a bit softer.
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
export const FAST_DPR = 1.3;

/** The viewport dpr for a sharpness on a screen of `deviceDpr`. */
export function streamDpr(v: Sharpness, deviceDpr: number): number {
  const sharp = Math.min(SHARP_MAX_DPR, Math.max(1, deviceDpr || 1));
  return v === 'sharp' ? sharp : Math.min(sharp, FAST_DPR);
}

/** The video rows: null when the bridge has no H.264; `supported: false` when this browser cannot decode it. */
export interface VideoSetting {
  /** The codec in use now. */
  codec: VideoCodec;
  supported: boolean;
  /** The experimental Transport row (WebSocket | WebRTC), only while WebRTC is offered. */
  transport?: Transport;
}

/** `codec`: what the socket uses now; `transport`: the stored choice, or null when WebRTC is not offered. */
export function videoSetting(bridgeCodecs: readonly VideoCodec[] | undefined, deviceOk: boolean, codec: VideoCodec, transport: Transport | null = null): VideoSetting | null {
  if (!bridgeCodecs?.includes('h264')) return null;
  return { codec, supported: h264Offered(bridgeCodecs, deviceOk), ...(transport ? { transport } : {}) };
}

/** The live stats line, or null when nothing streams (offline, no tab). */
export function streamStats(online: boolean, streamTab: string | null, s: VideoStats): string | null {
  return online && streamTab ? statsLine(s) : null;
}

/** The FPS overlay's text: only with "Show FPS" on and a stream on screen. */
export function fpsOverlay(show: boolean, online: boolean, streamTab: string | null, s: VideoStats): string | null {
  return show ? streamStats(online, streamTab, s) : null;
}
