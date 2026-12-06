/**
 * Tap vs. press-and-hold on one button (the tab count: tap = tabs, hold = bookmarks). Pure: timers
 * are the global ones, so `node --test` drives it with mock timers.
 */

/** Long enough not to fire on a slow tap, short enough to feel like Android's own long press. */
export const HOLD_MS = 550;
/** A finger that moves this far is scrolling or sliding off: no hold. */
const SLOP_PX = 12;

export interface LongPress {
  down: (x: number, y: number) => void;
  move: (x: number, y: number) => void;
  /** Finger up, cancel, or left the button: a pending hold is dropped. */
  cancel: () => void;
  /** The click that follows the touch: false when the hold already fired (the click must do nothing). */
  click: () => boolean;
}

export function longPress(onHold: () => void, ms = HOLD_MS): LongPress {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let start: [number, number] | null = null;
  let held = false;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
    start = null;
  };
  return {
    down(x, y) {
      cancel();
      held = false;
      start = [x, y];
      timer = setTimeout(() => {
        timer = undefined;
        held = true;
        onHold();
      }, ms);
    },
    move(x, y) {
      if (start && Math.hypot(x - start[0], y - start[1]) > SLOP_PX) cancel();
    },
    cancel,
    click() {
      cancel();
      const wasHeld = held;
      held = false;
      return !wasHeld;
    },
  };
}
