/**
 * HTML mode: a loud log line when the mirror churns instead of idling.
 *
 * A snapshot is a keyframe: the phone throws its mirror away and builds the page again (a flash, a
 * jump of every scroller). The bridge asks for one when a phone joins or a patch did not fit, and
 * the helper sends one by itself for a new document. Snapshots of the SAME document that nobody
 * asked for mean the helper's state was reset behind this bridge's back: that is a churn loop, and
 * it was invisible (2026-12-06: two bridges sharing one helper state sent ~8 full Teams snapshots
 * a second each, 4 Mbit/s, and the only trace was the rate line). The helper also reports `rv`
 * while another bridge takes the same tab (dom-helper.ts, per-bridge slots).
 */

/** Snapshots of one document nobody asked for, within CHURN_WINDOW_MS, that make a churn. */
export const CHURN_SNAPS = 5;
export const CHURN_WINDOW_MS = 10_000;

export class ChurnGuard {
  private unasked: number[] = [];
  private churning = false;
  private rival = false;
  private lastDoc: number | null = null;
  private log: ((m: string) => void) | null;

  constructor(log: ((m: string) => void) | null) {
    this.log = log;
  }

  /** A take that reached the bridge. `asked`: this bridge asked for a snapshot (ack -1 or snap). */
  take(r: { k: string; doc?: number; rv?: number }, asked: boolean, now: number): void {
    const rival = r.rv === 1;
    if (rival !== this.rival) {
      this.rival = rival;
      this.log?.(
        rival
          ? 'html: WARNING another bridge is mirroring this tab too (a second Aside Tether, e.g. a test bridge); each keeps its own mirror state, but the tab has one size: it follows whichever phone resized it last'
          : 'html: the other bridge stopped mirroring this tab',
      );
    }
    if (r.k !== 'snap') return this.settle(now);
    const sameDoc = this.lastDoc !== null && r.doc === this.lastDoc;
    this.lastDoc = r.doc ?? null;
    if (asked || !sameDoc) return this.settle(now);
    this.unasked.push(now);
    this.settle(now);
    if (!this.churning && this.unasked.length >= CHURN_SNAPS) {
      this.churning = true;
      this.log?.(
        `html: CHURN ${this.unasked.length} snapshots of the same page in ${CHURN_WINDOW_MS / 1000} s that the bridge did not ask for: the helper's state is reset behind its back${this.rival ? ' (another bridge mirrors this tab)' : ''}; every phone rebuilds the page each time`,
      );
    }
  }

  /** A new stream or tab: what came before says nothing about it. */
  reset(): void {
    this.unasked = [];
    this.churning = false;
    this.lastDoc = null;
  }

  private settle(now: number): void {
    while (this.unasked.length && now - this.unasked[0]! > CHURN_WINDOW_MS) this.unasked.shift();
    if (this.churning && !this.unasked.length) {
      this.churning = false;
      this.log?.('html: churn over (no unasked snapshots for 10 s)');
    }
  }
}
