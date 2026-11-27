import type { VideoCodec } from '@aside-tether/protocol';
import { h264Offered, statsLine, type VideoStats } from './video.ts';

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
 * Picture sharpness: the dpr the laptop tab renders and casts at. "sharp" = this phone's own
 * pixel density (2.6x on a Pixel), so a frame is shown 1:1; "fast" = half of it (1.3x), 4x fewer
 * pixels to paint, encode and decode, a bit softer.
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

/** The viewport dpr for a sharpness on a screen of `deviceDpr` (the bridge accepts 1-3). */
export function streamDpr(v: Sharpness, deviceDpr: number): number {
  const native = Math.min(3, Math.max(1, deviceDpr || 1));
  return Math.round((v === 'sharp' ? native : Math.max(1, native / 2)) * 100) / 100;
}

/** The Video row: null when the bridge has no H.264; `supported: false` when this browser cannot decode it. */
export interface VideoSetting {
  value: VideoCodec;
  supported: boolean;
}

export function videoSetting(bridgeCodecs: readonly VideoCodec[] | undefined, deviceOk: boolean, codec: VideoCodec): VideoSetting | null {
  if (!bridgeCodecs?.includes('h264')) return null;
  return { value: codec, supported: h264Offered(bridgeCodecs, deviceOk) };
}

/** The live stats line, or null when nothing streams (offline, no tab). */
export function streamStats(online: boolean, streamTab: string | null, s: VideoStats): string | null {
  return online && streamTab ? statsLine(s) : null;
}

/** The FPS overlay's text: only with "Show FPS" on and a stream on screen. */
export function fpsOverlay(show: boolean, online: boolean, streamTab: string | null, s: VideoStats): string | null {
  return show ? streamStats(online, streamTab, s) : null;
}
