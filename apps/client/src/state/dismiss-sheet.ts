/**
 * A modal bottom sheet the user can pull down to close (Settings). Pure logic: the sheet follows
 * the finger downwards only, and on release either closes or springs back.
 */

/** Pulled at least this share of its height: closes. */
export const DISMISS_SHARE = 0.3;
/** Never needs more than this to close, however tall the sheet is. */
export const DISMISS_MAX_PX = 140;
/** A flick: this fast downwards (px/ms) closes after a short pull too. */
export const FLICK_SPEED = 0.5;
/** ...but not a pull shorter than this (a tap that wobbled). */
export const FLICK_MIN_PX = 24;

/** How far the sheet is pulled down: never up, past its open position. */
export const pullOffset = (startY: number, y: number): number => Math.max(0, Math.round(y - startY));

/** Released after a pull of `dy` px at `speed` px/ms (positive = downwards): close or spring back. */
export function closesOnRelease(dy: number, speed: number, height: number): boolean {
  if (dy >= Math.min(DISMISS_MAX_PX, height * DISMISS_SHARE)) return true;
  return dy >= FLICK_MIN_PX && speed >= FLICK_SPEED;
}

/** How much of the scrim's shade is left while pulled (1 = open, 0 = gone). */
export const shadeLeft = (dy: number, height: number): number => (height > 0 ? Math.max(0, Math.min(1, 1 - dy / height)) : 1);
