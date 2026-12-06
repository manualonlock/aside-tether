/**
 * HTML mode (M16 Phase 2): what a touch on the mirror means for the laptop tab. Taps name a mirrored
 * node (`dom.tap`), the bridge clicks it there; scrolling is native in the mirror and the laptop
 * follows (`dom.scroll`); the phone keyboard opens for editable nodes. Pure: no globals, so it runs
 * under `node --test` with linkedom.
 */
import { domTextKey } from '@aside-tether/protocol';
import { EDITABLE_ATTR, READONLY_ATTR } from './sanitize.ts';

/** How the mirror maps its nodes to the ids the laptop gave them. */
export interface NodeIds {
  idOf(n: Node): number | undefined;
}

export interface TapTarget {
  node: number;
  el: Element;
  /** Where on the node's box, as fractions (0..1). */
  fx: number;
  fy: number;
  /** domTextKey of the node as the phone shows it; the bridge refuses the tap if the laptop's differs. */
  text: string;
}

const clamp01 = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.5);

/**
 * The mirrored element a tap at (x, y) (the frame's CSS px) is for: the innermost element of the
 * event's composed path (open shadow roots included) that the laptop knows.
 */
export function tapTarget(path: readonly EventTarget[], ids: NodeIds, x: number, y: number): TapTarget | null {
  for (const t of path) {
    const n = t as Node;
    if (!n || n.nodeType !== 1) continue;
    const node = ids.idOf(n);
    if (node === undefined) continue;
    const el = n as Element;
    const r = el.getBoundingClientRect();
    return {
      node,
      el,
      fx: clamp01(r.width > 0 ? (x - r.left) / r.width : 0.5),
      fy: clamp01(r.height > 0 ? (y - r.top) / r.height : 0.5),
      text: domTextKey(el),
    };
  }
  return null;
}

/** F2: the corner of a canvas still (its badge) that switches to Picture; elsewhere a tap clicks the canvas. */
export const PIC_CORNER = 32;

/** H4: the "Show picture" badge of a frame's crop (its top-right corner). */
export const FRAME_BADGE = { w: 104, h: 30 };

/**
 * F2: what a tap on a placeholder (`[data-tether-box]`) does. A canvas that shows a still is clicked
 * on the laptop like any element (maps and charts react to clicks), except in its top-right corner
 * (the badge), which switches to Picture. H4: so is a frame that shows a crop of the viewport shot
 * (the click lands inside the frame on the laptop), except on its "Show picture" badge. A video
 * still, or any placeholder without a still, offers the picture as before.
 */
export function boxTapAction(box: Element, x: number, y: number): 'tap' | 'picture' {
  const kind = box.getAttribute('data-tether-box');
  const pic = box.getAttribute('data-tether-pic');
  const r = box.getBoundingClientRect();
  if ((kind === 'iframe' || kind === 'frame') && pic === 'shot') return x >= r.right - FRAME_BADGE.w && y < r.top + FRAME_BADGE.h ? 'picture' : 'tap';
  if (kind !== 'canvas' || pic === null) return 'picture';
  return x >= r.right - PIC_CORNER && y < r.top + PIC_CORNER ? 'picture' : 'tap';
}

const TEXT_TYPES = /^(?:|text|search|email|url|tel|password|number|date|datetime-local|month|time|week)$/;

/** The phone keyboard has a use there: a text field, a textarea or an editable region of the page. */
export function isEditable(el: Element): boolean {
  const ln = el.localName;
  if (ln === 'input' || ln === 'textarea') {
    if (el.hasAttribute('disabled') || el.hasAttribute(READONLY_ATTR)) return false;
    return ln === 'textarea' || TEXT_TYPES.test((el.getAttribute('type') ?? '').trim().toLowerCase());
  }
  for (let n: Element | null = el; n; n = n.parentElement) {
    const v = n.getAttribute(EDITABLE_ATTR);
    if (v !== null) return v.trim().toLowerCase() !== 'false';
  }
  return false;
}

/** A local scroll still counts as the user's this long after the last touch, wheel or local scroll (a fling). */
export const LOCAL_MS = 300;
/** Laptop scroll positions are held back this long after local activity (no echo loop, no yank). */
export const ECHO_MS = 500;

export interface ScrollPos {
  /** 0: the window. */
  i: number;
  x: number;
  y: number;
}

/**
 * Two-way scroll without a loop. A scroll of the mirror is the user's while a finger is down, or
 * within LOCAL_MS of the last touch, wheel or user scroll (a fling goes on after the finger
 * lifts); anything else is the mirror following the laptop, and is not sent back. Laptop positions
 * that arrive within ECHO_MS of local activity are held, latest per node, and applied once the
 * phone is quiet: they are either the laptop catching up or a real change (shorter content, the
 * page scrolling itself), and the latter must still win in the end.
 */
export class ScrollSync {
  private touching = false;
  private localAt = Number.NEGATIVE_INFINITY;
  private held = new Map<number, ScrollPos>();

  /** A touch, wheel or pointer on the mirror; `down` says whether a finger stays on it. */
  gesture(now: number, down?: boolean): void {
    if (down !== undefined) this.touching = down;
    this.localAt = now;
  }

  /** A scroll event of the mirror: true when it is the user's (send it to the laptop). */
  scrolled(now: number): boolean {
    if (!this.touching && now - this.localAt >= LOCAL_MS) return false;
    this.localAt = now;
    return true;
  }

  private quiet(now: number): boolean {
    return !this.touching && now - this.localAt >= ECHO_MS;
  }

  /** Laptop positions: the ones to apply now. The others are held for `release`. */
  incoming(items: readonly ScrollPos[], now: number): ScrollPos[] {
    if (this.quiet(now)) {
      for (const it of items) this.held.delete(it.i);
      return [...items];
    }
    for (const it of items) this.held.set(it.i, it);
    return [];
  }

  /** Ms until held positions may be applied; null when nothing is held. */
  dueIn(now: number): number | null {
    if (!this.held.size) return null;
    return this.touching ? ECHO_MS : Math.max(0, this.localAt + ECHO_MS - now);
  }

  /** Held positions, once the phone is quiet (empty before). */
  release(now: number): ScrollPos[] {
    if (!this.quiet(now)) return [];
    const out = [...this.held.values()];
    this.held.clear();
    return out;
  }

  reset(): void {
    this.held.clear();
    this.touching = false;
    this.localAt = Number.NEGATIVE_INFINITY;
  }
}

/** H2: a laptop position put on the mirror is put there again, frame by frame, at most this long. */
export const PIN_MS = 8000;
/** H2: ...and no longer once it has held this many frames in a row. */
export const PIN_HOLD_FRAMES = 60;

/**
 * H2: a laptop scroll position that sticks. A position applied right after a snapshot is often
 * lost: the scroller has no overflow yet (its stylesheets and images are still on their way, a
 * virtual list has not grown), so the browser clamps it to 0 and nothing says so. Each pinned
 * position is checked every frame and applied again while it does not hold, until it held
 * PIN_HOLD_FRAMES frames in a row, PIN_MS passed, a newer laptop position replaced it, or the user
 * touched the mirror (`clear`). Pure: the caller reads and writes the positions.
 */
export class ScrollPins {
  private pins = new Map<number, { x: number; y: number; until: number; held: number }>();

  /** Laptop positions that were just applied (node 0: the window). */
  set(items: readonly ScrollPos[], now: number): void {
    for (const it of items) this.pins.set(it.i, { x: it.x, y: it.y, until: now + PIN_MS, held: 0 });
  }

  /** The user scrolls (or the mirror starts over): their place wins. */
  clear(): void {
    this.pins.clear();
  }

  get size(): number {
    return this.pins.size;
  }

  /**
   * One frame: positions that do not hold are written again. `read` gives a node's position now
   * (null: not in the mirror). Returns whether any pin is left (ask for another frame).
   */
  tick(now: number, read: (i: number) => { x: number; y: number } | null, write: (p: ScrollPos) => void): boolean {
    for (const [i, p] of this.pins) {
      if (now > p.until) {
        this.pins.delete(i);
        continue;
      }
      const at = read(i);
      if (!at) continue;
      if (Math.abs(at.x - p.x) <= 1 && Math.abs(at.y - p.y) <= 1) {
        if (++p.held >= PIN_HOLD_FRAMES) this.pins.delete(i);
        continue;
      }
      p.held = 0;
      write({ i, x: p.x, y: p.y });
    }
    return this.pins.size > 0;
  }
}

/** What the phone says when the bridge did not click a tap. */
export function refusalText(reason: string | undefined): string {
  switch (reason) {
    case 'gone':
      return 'That part of the page is gone. Tap again.';
    case 'changed':
      return 'That part of the page changed. Tap again.';
    case 'covered':
      return 'Something on the laptop covers that spot (a pop-up or an extension).';
    case 'busy':
      return 'The page is busy. Tap again.';
    default:
      return 'The page moved on before that tap. Tap again.';
  }
}

/**
 * Which tap an answer of the bridge is for. Every `dom.tap` carries an id that `dom.tapped` echoes:
 * answers can overtake each other (a tap refused on arrival is answered at once, one that waits for
 * the page later), and a refusal of an older tap says nothing about the field tapped after it.
 */
export class TapLedger {
  private last = 0;
  /** The tap that opened the phone keyboard, while it is the last tap. */
  private opener: number | null = null;

  /** A tap goes out (`editable`: on a field, the phone keyboard opens). Its id for `dom.tap`. */
  sent(editable: boolean): number {
    const id = ++this.last;
    this.opener = editable ? id : null;
    return id;
  }

  /**
   * The bridge refused tap `id` (undefined: a bridge that names no tap; taken for the last one).
   * `keyboard`: that tap opened the keyboard, close it (its field is not focused on the laptop).
   * `latest`: it is the last tap, the one whose answer on screen is being timed.
   */
  refused(id: number | undefined): { keyboard: boolean; latest: boolean } {
    const keyboard = this.opener !== null && (id === undefined || id === this.opener);
    if (keyboard) this.opener = null;
    return { keyboard, latest: id === undefined || id === this.last };
  }
}
