/**
 * Rate limit for a screencast: at most one frame per `minGapMs`, latest wins, and the last frame
 * of a burst always goes out (after the gap) so a page that stops changing shows its final state.
 * Chromium's own `everyNthFrame` cannot do this: with it above 1, a still page's single frame after
 * startScreencast or a resize is skipped and nothing is shown at all.
 */
export class FrameThrottle<F> {
  private emit: (f: F) => void;
  private minGapMs: () => number;
  private lastAt = -Infinity;
  private held: F | null = null;
  private timer: NodeJS.Timeout | undefined;

  constructor(emit: (f: F) => void, minGapMs: () => number) {
    this.emit = emit;
    this.minGapMs = minGapMs;
  }

  offer(f: F, now = Date.now()): void {
    const gap = this.minGapMs();
    if (!this.timer && now - this.lastAt >= gap) {
      this.lastAt = now;
      this.emit(f);
      return;
    }
    this.held = f;
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      const h = this.held;
      this.held = null;
      if (h === null) return;
      this.lastAt = Date.now();
      this.emit(h);
    }, Math.min(gap, Math.max(0, gap - (now - this.lastAt)))); // capped: a clock step back must not stall frames
  }

  /** A new screencast (tab, size): forget the held frame and start at once. */
  reset(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.held = null;
    this.lastAt = -Infinity;
  }
}
