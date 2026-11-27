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
