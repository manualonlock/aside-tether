/**
 * Free-drag chat sheet: the user drags the handle to any height. `null` means collapsed (only the
 * header shows, the canvas underneath is fully interactive); a number is the open height in px.
 */
export type SheetHeight = number | null;

/** Releasing this close to the collapsed height collapses the sheet instead of leaving a sliver. */
export const COLLAPSE_ZONE = 72;
/** A pointer that moved less than this is a tap, not a drag. */
export const TAP_SLOP = 8;
/** The smallest open height worth restoring (below that a tap opens to half the screen). */
export const MIN_OPEN = 160;

export interface Bounds {
  /** Height of the collapsed sheet (header + safe area). */
  peek: number;
  /** Tallest the sheet may get. */
  max: number;
}

export const clampHeight = (h: number, b: Bounds) => Math.round(Math.max(b.peek, Math.min(b.max, h)));

/** Height while the finger is down: the sheet follows it 1:1. */
export const dragHeight = (startH: number, dy: number, b: Bounds) => clampHeight(startH - dy, b);

/**
 * Where the sheet settles when the finger lifts. A tap on a collapsed sheet opens it to the last
 * height the user chose; a tap on an open one leaves it alone. A drag keeps exactly the height the
 * finger left it at, unless it ends next to the bottom, which collapses it, or was thrown (`speed`).
 */
export function releaseHeight(startH: SheetHeight, dy: number, startPx: number, lastOpen: number, b: Bounds, moved = Math.abs(dy) >= TAP_SLOP, speed = 0): SheetHeight {
  if (!moved) return startH === null ? openHeight(lastOpen, b) : startH;
  if (speed >= FLICK) return null;
  if (speed <= -FLICK) return b.max;
  const h = dragHeight(startPx, dy, b);
  return h < b.peek + COLLAPSE_ZONE ? null : h;
}

/** A finger that leaves the sheet faster than this (px/ms) throws it: down collapses it, up opens it fully. */
export const FLICK = 0.9;
/** Only the last moments of a drag count as its throw: a finger that rests before it lifts does not flick. */
const FLICK_WINDOW_MS = 90;

/** Speed of the finger as it lifts (px/ms, positive = down), from its last samples. */
export function flickSpeed(samples: readonly { t: number; d: number }[], now: number): number {
  const recent = samples.filter((s) => now - s.t <= FLICK_WINDOW_MS);
  const a = recent[0];
  const b = recent[recent.length - 1];
  return a && b && b.t - a.t >= 8 ? (b.d - a.d) / (b.t - a.t) : 0;
}

/** The height to open a collapsed sheet to. */
export const openHeight = (lastOpen: number, b: Bounds) => clampHeight(lastOpen >= MIN_OPEN ? lastOpen : b.max / 2, b);
