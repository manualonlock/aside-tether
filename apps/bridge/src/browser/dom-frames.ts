/**
 * HTML mode, F1 (M7): frames of another origin on the same site (a consent banner on a sibling
 * subdomain) have their own copy of the in-page helper, run through `frame.evaluate` in the same
 * REPL call as the page's take (`child: true`, dom-helper.ts). This merges their takes into the
 * page's, so the hub and the phone see one document, one id space and one chain of batches:
 *
 * - Each frame (by Aside's `frameId`) gets a small key for this stream; its node ids become
 *   `key * FRAME_ID_BASE + id` (below 2^53 for any key under 2^21).
 * - A frame is paired with the placeholder of its `<iframe>` through its window path from the top
 *   (`path`); every helper names the placeholders it sent by that path (`fh`).
 * - A frame's snapshot is a `kids` op on its host that adds a `#doc` (or, when the page's take is a
 *   snapshot itself, that `#doc` is put into the snapshot's tree); its patches become plain ops.
 *   Its window scroll (`i: 0` in its own take) and its adopted styles go to its `#doc` id.
 * - A page snapshot makes every frame take a snapshot (the phone rebuilds everything); a frame
 *   whose host is not known (yet) is not acked, so it sends a snapshot again next time.
 *
 * - A child take is untrusted (it comes from a page's main world): it is checked before anything of
 *   it is used (`checkTake`): ids integers in [1, 2^32), placeholders (`fh`) and ops only on nodes
 *   that frame owns, its window path unique and below nothing but its own. A take that fails the
 *   check counts as an error of that frame, never touches a node of the page or of another frame.
 * - A frame that errs (or is rejected) 3 times in a row is dropped to a placeholder and left alone for
 *   an exponentially growing time (max 10 s) before it is asked for a snapshot again.
 *
 * Pure: no REPL, no timers (a clock is injected); the driver feeds it the take lines and asks it for
 * the next acks and the frames to leave alone.
 */
import { FRAME_ID_BASE, type DomNode, type DomOp } from '@aside-tether/protocol';
import { rawPics, type HelperPic } from './dom-pics.ts';
import type { RawPic } from './driver.ts';

/** One take as the helper returns it (dom-helper.ts), with the F1 extras. */
export interface HelperTake {
  k: 'snap' | 'patch' | 'none' | 'err' | 'inline' | 'rest';
  doc?: number;
  rev?: number;
  why?: string;
  url?: string;
  base?: string;
  root?: DomNode;
  styles?: string[];
  scroll?: { x: number; y: number };
  scrolls?: { i: number; x: number; y: number }[];
  ops?: DomOp[];
  ms?: number;
  /** Placeholders of other-origin frames this helper sent: window path -> host id. */
  fh?: Record<string, number>;
  /** Window paths of those placeholders the laptop does not display (no box): their frames rest. */
  fz?: string[];
  /** Where the frames named in `fh` show their documents: host id -> content box [x, y, w, h] in this helper's viewport. */
  fr?: Record<string, number[]>;
  /** Child takes: the frame's own window path and the id of its document. */
  path?: string | null;
  di?: number;
  /** F2: pictures (dom-pics.ts); `ws`: a box wants the viewport screenshot, `sv`: the viewport size. */
  px?: HelperPic[];
  ws?: number;
  sv?: [number, number];
  /** Another bridge took this page within the last seconds (dom-helper.ts, per-bridge state). */
  rv?: number;
}

interface Kid {
  key: number;
  /** The rev of its last take that reached the phone (-1: a snapshot is due). */
  ack: number;
  doc: number;
  di: number;
  path: string | null;
  /** The ids (its own space) of the nodes this frame has sent: the only ones its ops may name. */
  owned: Set<number>;
  /** Its document is on the phone (under its host). */
  placed: boolean;
  /** Errors or rejected takes in a row; from FAIL_AFTER on the frame is left alone until `until`. */
  errs: number;
  until: number;
  /** Its document is on the phone but the frame failed: the host goes back to a placeholder. */
  clear: boolean;
}

/** The node a frame id stands for, and the frame (null: the page's own helper). */
export interface FrameNode {
  frameId: string | null;
  /** The helper's document id in that frame. */
  doc: number;
  /** The id in that helper's own space; 0 for a frame's window (its `#doc`). */
  node: number;
}

const MAX_KEY = 2 ** 20;
/** Consecutive failed takes of a frame before it is left alone, and how long at first / at most (ms). */
export const FRAME_FAIL_AFTER = 3;
export const FRAME_BACKOFF_MS = 1000;
export const FRAME_BACKOFF_MAX_MS = 10_000;
/** The ids a helper may use (its own space; a frame's global ids are `key * FRAME_ID_BASE + id`). */
const MAX_LOCAL_ID = FRAME_ID_BASE;
/** Nodes one frame may have sent since its last snapshot (removed ones stay counted until it is). */
const MAX_OWNED = 400_000;
const PATH = /^\d{1,6}(?:\.\d{1,6}){0,15}$/;
const OPS = new Set(['kids', 'attr', 'text', 'css', 'styles', 'scroll', 'prop', 'pic']);

const validId = (i: unknown): i is number => typeof i === 'number' && Number.isInteger(i) && i >= 1 && i < MAX_LOCAL_ID;

/**
 * Check a child take. Returns the ids it owns after it (`snap`: a fresh set; a patch: only what it
 * adds, on top of `owned`), or null for a take that is not a take of that frame (see the header).
 */
export function checkTake(t: HelperTake, owned: ReadonlySet<number>): Set<number> | null {
  const mine = new Set<number>();
  let count = 0;
  const walk = (root: DomNode): boolean => {
    const stack: unknown[] = [root];
    while (stack.length) {
      const n = stack.pop() as DomNode | undefined;
      if (!n || typeof n !== 'object' || !validId(n.i) || typeof n.n !== 'string' || ++count > MAX_OWNED) return false;
      mine.add(n.i);
      if (n.c !== undefined) {
        if (!Array.isArray(n.c)) return false;
        for (const c of n.c) stack.push(c);
      }
    }
    return true;
  };
  if (t.k === 'snap') {
    if (!t.root || !walk(t.root)) return null;
    // Its document's id: its own, and not one of its elements'.
    if (!validId(t.di) || mine.has(t.di)) return null;
    mine.add(t.di);
  } else if (t.k === 'patch') {
    if (t.ops !== undefined && !Array.isArray(t.ops)) return null;
    // What the patch adds first: its ops may name those too, in any order.
    for (const op of t.ops ?? []) {
      if (!op || typeof op !== 'object' || !OPS.has(op.o)) return null;
      if (op.o === 'kids') {
        if (!Array.isArray(op.ids) || (op.add !== undefined && !Array.isArray(op.add))) return null;
        for (const n of op.add ?? []) if (!walk(n)) return null;
      }
    }
    if (owned.size + mine.size > MAX_OWNED) return null;
  } else if (t.k !== 'none') return null;
  const has = (i: unknown): boolean => validId(i) && (t.k === 'snap' ? mine.has(i) : owned.has(i) || mine.has(i));
  const hasDoc = (i: unknown): boolean => i === 0 || has(i) || (validId(i) && i === t.di);
  if (t.k === 'snap') {
    for (const sc of t.scrolls ?? []) if (!sc || !has(sc.i)) return null;
  }
  if (t.k === 'patch') {
    for (const op of t.ops ?? []) {
      switch (op.o) {
        case 'styles':
          if (!Array.isArray(op.v)) return null;
          break;
        case 'kids':
          if (!has(op.i) || !op.ids.every(has)) return null;
          break;
        case 'scroll':
          if (!hasDoc(op.i)) return null;
          break;
        default:
          if (!has((op as { i: unknown }).i)) return null;
      }
    }
  }
  // Its window path and the placeholders it names: those of its own subtree, on its own nodes.
  if (t.path !== undefined && t.path !== null && (typeof t.path !== 'string' || !PATH.test(t.path))) return null;
  for (const [p, id] of Object.entries(t.fh ?? {})) {
    if (!PATH.test(p) || !t.path || !p.startsWith(t.path + '.') || !has(id)) return null;
  }
  return mine;
}

export class FrameMerger {
  private kids = new Map<string, Kid>();
  private byKey = new Map<number, string>();
  private nextKey = 1;
  /** Placeholders per helper (key 0: the page), in global ids. */
  private hosts = new Map<number, Record<string, number>>();
  /** Window paths of hosts not displayed, per helper (key 0: the page), from their last take. */
  private hidden = new Map<number, string[]>();
  /** The frame that owns each window path (the first to claim it keeps it until it is gone). */
  private owners = new Map<string, string>();
  private now: () => number;
  /** F2: the read-back pictures of the frames placed by the last merge, in global ids (no shots: their viewport is not the page's). */
  pics: RawPic[] = [];
  /** Frame boxes per helper (key 0: the page), global host id -> content box in that helper's viewport. */
  private rects = new Map<number, Map<number, [number, number, number, number]>>();
  /** P-html-framecanvas: unreadable boxes of the placed frames from the last merge (global id, box in its frame's viewport). */
  private crops: { key: number; i: number; r: [number, number, number, number] }[] = [];

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
  }

  /** F2: pictures the hub dropped, by global id, as the local ids each frame helper knows (the page's are `page`). */
  splitRefused(ids: number[]): { page: number[]; frames: Record<string, number[]> } {
    const page: number[] = [];
    const frames: Record<string, number[]> = {};
    for (const id of ids) {
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      if (id < FRAME_ID_BASE) {
        page.push(id);
        continue;
      }
      const key = Math.floor(id / FRAME_ID_BASE);
      const f = this.byKey.get(key);
      if (f !== undefined) (frames[f] ??= []).push(id - key * FRAME_ID_BASE);
    }
    return { page, frames };
  }

  /** Forget every frame (a new stream, a REPL that lost its helper). */
  reset(): void {
    this.kids.clear();
    this.byKey.clear();
    this.hosts.clear();
    this.owners.clear();
    this.hidden.clear();
    this.nextKey = 1;
  }

  /** Every frame must take a snapshot next time (the page's chain was lost). */
  invalidate(): void {
    for (const k of this.kids.values()) {
      k.ack = -1;
      k.placed = false;
      k.clear = false;
    }
  }

  /**
   * Frames whose host the laptop does not display (named by the last takes' `fz`, or under such a
   * frame): the driver does not take them. Their helper keeps its state and observer, so the first
   * take once the host is displayed again is a patch of everything that changed meanwhile.
   */
  resting(): string[] {
    const hidden = new Set<string>();
    for (const [key, list] of this.hidden) {
      if (key === 0 || this.byKey.has(key)) for (const p of list) hidden.add(p);
    }
    if (!hidden.size) return [];
    const out: string[] = [];
    for (const [f, k] of this.kids) {
      if (k.path === null) continue;
      for (const p of hidden) {
        if (k.path === p || k.path.startsWith(p + '.')) {
          out.push(f);
          break;
        }
      }
    }
    return out;
  }

  /** The frames to leave alone now (they failed again and again): the driver does not ask them. */
  backedOff(): string[] {
    const t = this.now();
    const out: string[] = [];
    for (const [f, k] of this.kids) if (k.until > t) out.push(f);
    return out;
  }

  /** A failed take of a frame: a snapshot is due; from FAIL_AFTER in a row, a placeholder and a wait. */
  private fail(kid: Kid): void {
    kid.ack = -1;
    this.hosts.delete(kid.key);
    kid.errs++;
    if (kid.errs >= FRAME_FAIL_AFTER) {
      kid.until = this.now() + Math.min(FRAME_BACKOFF_MAX_MS, FRAME_BACKOFF_MS * 2 ** (kid.errs - FRAME_FAIL_AFTER));
      if (kid.placed) {
        kid.clear = true;
        kid.placed = false;
      }
    }
  }

  /** What each frame's helper is asked for next: frameId -> ack. */
  acks(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [f, k] of this.kids) out[f] = k.ack;
    return out;
  }

  /**
   * Merge the frames' takes into the page's. `main` is the page's take (snap, patch or none);
   * returns the snapshot (its root and scrolls changed in place) or the ops to send (page ops first),
   * or null when nothing changed.
   */
  merge(main: HelperTake, frames: { f: string; r: string }[]): { kind: 'snap'; take: HelperTake } | { kind: 'patch'; ops: DomOp[] } | null {
    const snap = main.k === 'snap';
    this.pics = [];
    this.crops = [];
    if (snap) {
      this.hosts.clear();
      for (const k of this.kids.values()) {
        k.placed = false;
        k.clear = false;
      }
    }
    this.hosts.set(0, main.fh ?? {});
    this.rects.set(0, rectsOf(main.fr, (id) => id));
    this.hidden.set(0, Array.isArray(main.fz) ? main.fz.filter((p) => typeof p === 'string') : []);
    const seen = new Set<string>();
    const takes: { f: string; kid: Kid; t: HelperTake; mine: Set<number>; depth: number }[] = [];
    for (const { f, r } of frames) {
      let t: HelperTake;
      try {
        t = JSON.parse(r) as HelperTake;
      } catch {
        continue;
      }
      if (!t || typeof t !== 'object' || t.k === 'inline') continue;
      seen.add(f);
      // Resting (its host is not displayed): what the phone has of it stays as it is. A page
      // snapshot shows its host as a placeholder again: a snapshot of it is due once it is displayed.
      if (t.k === 'rest') {
        const kid = this.kids.get(f);
        if (kid && snap) {
          kid.ack = -1;
          this.hosts.delete(kid.key);
        }
        continue;
      }
      let kid = this.kids.get(f);
      if (!kid) {
        if (this.nextKey >= MAX_KEY) continue;
        kid = { key: this.nextKey++, ack: -1, doc: 0, di: 0, path: null, owned: new Set(), placed: false, errs: 0, until: 0, clear: false };
        this.kids.set(f, kid);
        this.byKey.set(kid.key, f);
      }
      if (t.k === 'err') {
        // 'skipped': the driver left it alone (backed off); not a new failure.
        if (t.why === 'skipped') {
          kid.ack = -1;
          this.hosts.delete(kid.key);
        } else this.fail(kid);
        continue;
      }
      const mine = checkTake(t, kid.owned);
      if (!mine) {
        this.fail(kid);
        continue;
      }
      kid.errs = 0;
      kid.until = 0;
      takes.push({ f, kid, t, mine, depth: !t.path ? 99 : t.path.split('.').length });
    }
    // Frames that are gone (or that their parent now reads itself).
    for (const [f, kid] of this.kids) {
      if (seen.has(f)) continue;
      this.kids.delete(f);
      this.byKey.delete(kid.key);
      this.hosts.delete(kid.key);
      this.hidden.delete(kid.key);
      this.rects.delete(kid.key);
    }
    for (const [p, f] of this.owners) if (!this.kids.has(f)) this.owners.delete(p);
    // A window path belongs to one frame (the first to claim it): a take that names another's is not trusted.
    const claimed: typeof takes = [];
    for (const take of takes) {
      const { f, kid, t } = take;
      const path = t.path ?? null;
      const owner = path === null ? undefined : this.owners.get(path);
      if (owner !== undefined && owner !== f) {
        this.fail(kid);
        continue;
      }
      if (kid.path !== null && kid.path !== path && this.owners.get(kid.path) === f) this.owners.delete(kid.path);
      if (path !== null) this.owners.set(path, f);
      kid.path = path;
      const base = kid.key * FRAME_ID_BASE;
      const fh: Record<string, number> = {};
      for (const [p, id] of Object.entries(t.fh ?? {})) fh[p] = base + id;
      this.hosts.set(kid.key, fh);
      this.rects.set(kid.key, rectsOf(t.fr, (id) => base + id));
      this.hidden.set(kid.key, Array.isArray(t.fz) ? t.fz.filter((p) => typeof p === 'string') : []);
      claimed.push(take);
    }
    // Parents before their frames: a host inside a frame's document is in the tree once that frame is.
    claimed.sort((a, b) => a.depth - b.depth);
    const ops: DomOp[] = snap ? [] : [...(main.ops ?? [])];
    for (const { kid, t, mine } of claimed) {
      const ref = kid.path ? this.hostOf(kid.path) : undefined;
      // Not placed: its host is not known (yet), or sits in a frame the phone does not have (a frame
      // below one that was not placed gets nothing either). Again as a snapshot once its host is there.
      if (ref === undefined || (ref.owner !== 0 && !this.isPlaced(ref.owner))) {
        kid.ack = -1;
        kid.placed = false;
        this.hosts.delete(kid.key);
        continue;
      }
      const host = ref.id;
      const base = kid.key * FRAME_ID_BASE;
      const g = (id: number) => base + id;
      const px = Array.isArray(t.px) ? t.px.filter((p) => !!p && (mine.has(p.i) || (t.k !== 'snap' && kid.owned.has(p.i)))) : t.px;
      const pics = rawPics(px, null, g);
      // Its unreadable boxes, in its own viewport: cropped from the page's viewport shot (frameShots).
      const crops: typeof this.crops = [];
      for (const p of Array.isArray(px) ? px.slice(0, 64) : []) {
        const r = box(p?.r);
        if (r && Number.isSafeInteger(p.i) && p.i > 0 && p.i < FRAME_ID_BASE) crops.push({ key: kid.key, i: g(p.i), r });
      }
      const keep = () => {
        this.pics.push(...pics);
        if (this.crops.length < 64) this.crops.push(...crops.slice(0, 64 - this.crops.length));
      };
      if (t.k === 'snap') {
        const di = g(t.di ?? 0);
        const doc: DomNode = { i: di, n: '#doc', ...(t.url ? { u: t.url } : {}), ...(t.base ? { b: t.base } : {}) };
        const css = (t.styles ?? []).join('\n');
        if (css) doc.v = css;
        if (t.root) doc.c = [remapNode(t.root, base)];
        const scrolls = (t.scrolls ?? []).map((s) => ({ i: g(s.i), x: s.x, y: s.y }));
        if (t.scroll && (t.scroll.x || t.scroll.y)) scrolls.unshift({ i: di, x: t.scroll.x, y: t.scroll.y });
        if (snap) {
          const node = main.root ? findNode(main.root, host) : undefined;
          if (!node) {
            kid.ack = -1;
            kid.placed = false;
            this.hosts.delete(kid.key);
            continue;
          }
          node.c = [doc];
          delete node.box;
          if (scrolls.length) main.scrolls = [...(main.scrolls ?? []), ...scrolls];
        } else {
          ops.push({ o: 'kids', i: host, ids: [di], add: [doc] });
          for (const s of scrolls) ops.push({ o: 'scroll', ...s });
        }
        kid.doc = t.doc ?? 0;
        kid.di = t.di ?? 0;
        kid.owned = mine;
        kid.placed = true;
        kid.ack = t.rev ?? -1;
        keep();
      } else if (t.k === 'patch') {
        if (snap || t.doc !== kid.doc) {
          kid.ack = -1;
          continue;
        }
        for (const op of t.ops ?? []) ops.push(remapOp(op, base, g(kid.di)));
        for (const i of mine) kid.owned.add(i);
        kid.ack = t.rev ?? -1;
        keep();
      } else if (t.k === 'none') {
        if (snap || t.doc !== kid.doc) kid.ack = -1;
        else {
          kid.ack = t.rev ?? -1;
          keep();
        }
      }
    }
    // Frames that failed for good: their host is a placeholder again, and so is everything below.
    for (const kid of this.kids.values()) {
      if (!kid.clear) continue;
      kid.clear = false;
      const ref = kid.path ? this.hostOf(kid.path) : undefined;
      if (!snap && ref !== undefined && (ref.owner === 0 || this.isPlaced(ref.owner))) ops.push({ o: 'kids', i: ref.id, ids: [] });
      for (const k of this.kids.values()) {
        if (kid.path && k.path?.startsWith(kid.path + '.')) {
          k.ack = -1;
          k.placed = false;
          this.hosts.delete(k.key);
        }
      }
    }
    if (snap) return { kind: 'snap', take: main };
    return ops.length ? { kind: 'patch', ops } : null;
  }

  /** Where a (global) node id lives; null for an id of a frame that is gone. */
  resolve(id: number): FrameNode | null {
    if (id < FRAME_ID_BASE) return { frameId: null, doc: 0, node: id };
    const key = Math.floor(id / FRAME_ID_BASE);
    const f = this.byKey.get(key);
    const kid = f !== undefined ? this.kids.get(f) : undefined;
    if (f === undefined || !kid) return null;
    const local = id - key * FRAME_ID_BASE;
    return { frameId: f, doc: kid.doc, node: local === kid.di ? 0 : local };
  }

  /**
   * H4: the page's placeholders of frames of another origin whose document is not on the phone
   * (no helper of theirs placed: a frame of another site, one that fails, one not paired yet).
   * The page's helper offers them for the viewport shot.
   */
  unplacedHosts(): number[] {
    const placed = new Set<string>();
    for (const k of this.kids.values()) if (k.placed && k.path) placed.add(k.path);
    const out: number[] = [];
    for (const [p, id] of Object.entries(this.hosts.get(0) ?? {})) if (!placed.has(p) && id < FRAME_ID_BASE) out.push(id);
    return out.slice(0, 64);
  }

  /**
   * P-html-framecanvas: the unreadable canvases of mirrored frames as crops of the page's viewport
   * shot (`sv`: its size; null: no shot, nothing). A frame's box is moved by where its frame shows
   * its document (`fr` of the helper that sent the frame's placeholder, up to the page) and kept
   * while at least as much of it shows through every frame up the chain and the viewport as the
   * helper asks of a page canvas (30% of the box, or of that frame's effective viewport when the box
   * is bigger). `clip` (in the box) is the part that shows: the phone paints the shot only there, so
   * no pixel of the page around the frame ends up in the canvas (the mirrored frame may scroll).
   */
  frameShots(sv: { vw: number; vh: number } | null): RawPic[] {
    if (!sv || !(sv.vw > 0) || !(sv.vh > 0)) return [];
    const out: RawPic[] = [];
    for (const c of this.crops) {
      const f = this.byKey.get(c.key);
      let kid = f !== undefined ? this.kids.get(f) : undefined;
      if (!kid?.placed) continue;
      let [x, y] = c.r;
      const [, , w, h] = c.r;
      // The part of the frame's viewport that shows, in the current helper's coordinates.
      let clip: [number, number, number, number] = [-Infinity, -Infinity, Infinity, Infinity];
      let ok = false;
      for (let k = 0; k < 8 && kid?.path; k++) {
        const ref = this.hostOf(kid.path);
        const fr = ref && this.rects.get(ref.owner)?.get(ref.id);
        if (!ref || !fr) break;
        x += fr[0];
        y += fr[1];
        clip = [Math.max(clip[0] + fr[0], fr[0]), Math.max(clip[1] + fr[1], fr[1]), Math.min(clip[2] + fr[0], fr[0] + fr[2]), Math.min(clip[3] + fr[1], fr[1] + fr[3])];
        if (ref.owner === 0) {
          ok = true;
          break;
        }
        const of = this.byKey.get(ref.owner);
        kid = of !== undefined ? this.kids.get(of) : undefined;
        if (!kid?.placed) break;
      }
      if (!ok) continue;
      // The frame's effective viewport: what of it shows through every frame up the chain and the page's.
      const vx0 = Math.max(clip[0], 0);
      const vy0 = Math.max(clip[1], 0);
      const vx1 = Math.min(clip[2], sv.vw);
      const vy1 = Math.min(clip[3], sv.vh);
      const ev = Math.max(0, vx1 - vx0) * Math.max(0, vy1 - vy0);
      const x0 = Math.max(x, vx0);
      const y0 = Math.max(y, vy0);
      const iw = Math.min(x + w, vx1) - x0;
      const ih = Math.min(y + h, vy1) - y0;
      if (!(ev > 0 && iw > 0 && ih > 0 && iw * ih >= 0.3 * Math.min(w * h, ev))) continue;
      const r1 = (v: number) => Math.round(v * 10) / 10;
      const cl: [number, number, number, number] = [r1(x0 - x), r1(y0 - y), r1(iw), r1(ih)];
      const whole = cl[0] <= 0 && cl[1] <= 0 && cl[2] >= w && cl[3] >= h;
      out.push({ i: c.i, shot: true, w, h, crop: [x, y, sv.vw, sv.vh], ...(whole ? {} : { clip: cl }) });
    }
    return out;
  }

  /** The global id of the host a frame's take goes under (its `<iframe>` placeholder). */
  hostOfFrame(frameId: string): number | undefined {
    const kid = this.kids.get(frameId);
    return kid?.path ? this.hostOf(kid.path)?.id : undefined;
  }

  /** The placeholder a window path goes under, and whose take it came from (0: the page's own). */
  private hostOf(path: string): { id: number; owner: number } | undefined {
    for (const [owner, fh] of this.hosts) if (fh[path] !== undefined) return { id: fh[path]!, owner };
    return undefined;
  }

  private isPlaced(key: number): boolean {
    const f = this.byKey.get(key);
    return f !== undefined && !!this.kids.get(f)?.placed;
  }
}

function remapNode(n: DomNode, base: number): DomNode {
  const out: DomNode = { ...n, i: base + n.i };
  if (n.c) out.c = n.c.map((c) => remapNode(c, base));
  return out;
}

function remapOp(op: DomOp, base: number, di: number): DomOp {
  switch (op.o) {
    case 'kids':
      return { o: 'kids', i: base + op.i, ids: op.ids.map((i) => base + i), ...(op.add ? { add: op.add.map((n) => remapNode(n, base)) } : {}) };
    case 'scroll':
      return { ...op, i: op.i === 0 ? di : base + op.i };
    case 'styles':
      return { o: 'css', i: di, v: op.v.join('\n') };
    default:
      return { ...op, i: base + op.i } as DomOp;
  }
}

function findNode(n: DomNode, id: number): DomNode | undefined {
  const stack = [n];
  while (stack.length) {
    const x = stack.pop()!;
    if (x.i === id) return x;
    if (x.c) stack.push(...x.c);
  }
  return undefined;
}

/** A box [x, y, w, h] a helper sent: finite numbers in a sane range, rounded to 0.1 px, or null. */
function box(v: unknown): [number, number, number, number] | null {
  if (!Array.isArray(v) || v.length !== 4) return null;
  const r = v.map((n, k) => (typeof n === 'number' && Number.isFinite(n) && n >= (k < 2 ? -1e6 : 0) && n <= (k < 2 ? 1e6 : 100_000) ? Math.round(n * 10) / 10 : null));
  return r.every((n) => n !== null) ? (r as [number, number, number, number]) : null;
}

/** A helper's `fr` with its host ids made global (`g`); junk is dropped. */
function rectsOf(fr: unknown, g: (id: number) => number): Map<number, [number, number, number, number]> {
  const out = new Map<number, [number, number, number, number]>();
  if (!fr || typeof fr !== 'object') return out;
  for (const [k, v] of Object.entries(fr as Record<string, unknown>).slice(0, 64)) {
    const id = Number(k);
    const r = box(v);
    if (r && Number.isSafeInteger(id) && id > 0 && id < FRAME_ID_BASE) out.set(g(id), r);
  }
  return out;
}
