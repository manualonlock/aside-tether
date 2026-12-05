/**
 * HTML mode, F2: canvas and video pictures, the driver's side (pure: no REPL, no timers).
 *
 * The in-page helper (dom-helper.ts `pictures`) reads back what it can (`{i, d, w, h}`: a JPEG data
 * URL) and names the boxes it cannot read while they are visible (`{i, r: [x, y, w, h]}`, plus
 * `ws: 1` and the viewport size `sv`). For those the frame call may take ONE full-viewport
 * screenshot right after the take; the phone crops it with CSS. Aside's `page.screenshot({clip})`
 * and `locator.screenshot()` ignore the clip's x/y, so a clipped shot is never used.
 *
 * Screenshots cost 30-280 ms of the REPL's single lane, so `ShotPacer` keeps them rare: at most one
 * per SHOT_GAP_MS, none within SHOT_INPUT_MS of phone input or while mirrored scrolling is pending
 * (the boxes measured by the take would not match the picture), and one per SHOT_IDLE_GAP_MS once
 * the viewport looked the same for SHOT_IDLE_AFTER_MS.
 */
import { createHash } from 'node:crypto';
import { FRAME_ID_BASE } from '@aside-tether/protocol';
import type { RawPic } from './driver.ts';

export const SHOT_GAP_MS = 3000;
export const SHOT_INPUT_MS = 1000;
export const SHOT_IDLE_AFTER_MS = 10_000;
export const SHOT_IDLE_GAP_MS = 10_000;
/** After a take that sent pictures the next one comes this soon (≤ 2 fps per element in the page). */
export const PIC_TAKE_MS = 500;
/** The most the bridge keeps of one viewport shot; a bigger one is taken again smaller, and then given up for SHOT_BACKOFF_MS. */
export const MAX_SHOT_BYTES = 320 * 1024;
export const SHOT_BACKOFF_MS = 30_000;

/** One entry of a take's `px` as the helper returns it. */
export interface HelperPic {
  i: number;
  /** A data URL of the element's pixels. */
  d?: string;
  w?: number;
  h?: number;
  /** A box to crop from the viewport screenshot (top viewport CSS px). */
  r?: [number, number, number, number];
}

export class ShotPacer {
  private lastShotAt = Number.NEGATIVE_INFINITY;
  private lastInputAt = Number.NEGATIVE_INFINITY;
  private stillSince = Number.NEGATIVE_INFINITY;
  private lastKey: string | null = null;
  private holdUntil = Number.NEGATIVE_INFINITY;

  /** Phone input (a tap, a key, a scroll): no shot for a while, then shots at the full rate again. */
  input(now: number): void {
    this.lastInputAt = now;
    this.stillSince = now;
  }

  /** May the frame call take a viewport screenshot now (if the take asks for one)? */
  due(now: number, scrollPending: boolean): boolean {
    if (scrollPending || now - this.lastInputAt < SHOT_INPUT_MS || now < this.holdUntil) return false;
    const gap = now - this.stillSince >= SHOT_IDLE_AFTER_MS ? SHOT_IDLE_GAP_MS : SHOT_GAP_MS;
    return now - this.lastShotAt >= gap;
  }

  /** A shot was taken; true when it (or the boxes in it) differs from the last one, so its pictures go out. */
  taken(now: number, shotB64: string, boxes: string): boolean {
    this.lastShotAt = now;
    const key = createHash('sha1').update(shotB64).update('|' + boxes).digest('base64');
    if (key === this.lastKey) return false;
    this.stillSince = now;
    this.lastKey = key;
    return true;
  }

  /** A shot was asked for and did not come (a timeout, a navigation): it counts against the budget all the same. */
  attempted(now: number): void {
    this.lastShotAt = now;
  }

  /** A shot that cannot be used (still over the size cap after a retake): no new attempt for SHOT_BACKOFF_MS. */
  backoff(now: number): void {
    this.lastShotAt = now;
    this.holdUntil = now + SHOT_BACKOFF_MS;
  }

  /** The hub refused the last shot: it is not "the same as before", so its pictures go out again at the next one. */
  forget(): void {
    this.lastKey = null;
  }

  /** A new stream or document: the next shot's pictures go out whatever they show. */
  reset(): void {
    this.lastKey = null;
    this.holdUntil = Number.NEGATIVE_INFINITY;
    this.lastShotAt = Number.NEGATIVE_INFINITY;
    this.stillSince = Number.NEGATIVE_INFINITY;
  }
}

/** Finite, in a sane range, rounded to 0.1 px. */
const num = (v: unknown, lo: number, hi: number): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? Math.round(v * 10) / 10 : null);

/**
 * A take's `px` as raw pictures for the hub: data pictures as they are, and the screenshot boxes
 * (only when a shot was taken) as crops of it. `ids` remaps a frame helper's ids (F1).
 */
export function rawPics(px: unknown, shot: { vw: number; vh: number } | null, ids: (i: number) => number = (i) => i): RawPic[] {
  if (!Array.isArray(px)) return [];
  const out: RawPic[] = [];
  for (const p of px.slice(0, 64) as HelperPic[]) {
    // A helper's ids are its own, below FRAME_ID_BASE: a frame's must not reach the page's or another frame's (`ids` remaps them).
    if (!p || !Number.isSafeInteger(p.i) || p.i <= 0 || p.i >= FRAME_ID_BASE) continue;
    if (typeof p.d === 'string') {
      const w = num(p.w, 0, 100_000);
      const h = num(p.h, 0, 100_000);
      if (w !== null && h !== null) out.push({ i: ids(p.i), data: p.d, w, h });
    } else if (shot && Array.isArray(p.r) && p.r.length === 4) {
      const [x, y, w, h] = [num(p.r[0], -1e6, 1e6), num(p.r[1], -1e6, 1e6), num(p.r[2], 0, 100_000), num(p.r[3], 0, 100_000)];
      if (x === null || y === null || w === null || h === null) continue;
      out.push({ i: ids(p.i), shot: true, w, h, crop: [x, y, shot.vw, shot.vh] });
    }
  }
  return out;
}
