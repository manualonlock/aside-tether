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
 * Pure: no REPL, no timers; the driver feeds it the take lines and asks it for the next acks.
 */
import { FRAME_ID_BASE, type DomNode, type DomOp } from '@aside-tether/protocol';
import { rawPics, type HelperPic } from './dom-pics.ts';
import type { RawPic } from './driver.ts';

/** One take as the helper returns it (dom-helper.ts), with the F1 extras. */
export interface HelperTake {
  k: 'snap' | 'patch' | 'none' | 'err' | 'inline';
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
  /** Child takes: the frame's own window path and the id of its document. */
  path?: string | null;
  di?: number;
  /** F2: pictures (dom-pics.ts); `ws`: a box wants the viewport screenshot, `sv`: the viewport size. */
  px?: HelperPic[];
  ws?: number;
  sv?: [number, number];
}

interface Kid {
  key: number;
  /** The rev of its last take that reached the phone (-1: a snapshot is due). */
  ack: number;
  doc: number;
  di: number;
  path: string | null;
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

export class FrameMerger {
  private kids = new Map<string, Kid>();
  private byKey = new Map<number, string>();
  private nextKey = 1;
  /** Placeholders per helper (key 0: the page), in global ids. */
  private hosts = new Map<number, Record<string, number>>();
  /** F2: the read-back pictures of the frames placed by the last merge, in global ids (no shots: their viewport is not the page's). */
  pics: RawPic[] = [];

  /** Forget every frame (a new stream, a REPL that lost its helper). */
  reset(): void {
    this.kids.clear();
    this.byKey.clear();
    this.hosts.clear();
    this.nextKey = 1;
  }

  /** Every frame must take a snapshot next time (the page's chain was lost). */
  invalidate(): void {
    for (const k of this.kids.values()) k.ack = -1;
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
    if (snap) this.hosts.clear();
    this.hosts.set(0, main.fh ?? {});
    const seen = new Set<string>();
    const takes: { kid: Kid; t: HelperTake; depth: number }[] = [];
    for (const { f, r } of frames) {
      let t: HelperTake;
      try {
        t = JSON.parse(r) as HelperTake;
      } catch {
        continue;
      }
      if (t.k === 'inline') continue;
      seen.add(f);
      let kid = this.kids.get(f);
      if (!kid) {
        if (this.nextKey >= MAX_KEY) continue;
        kid = { key: this.nextKey++, ack: -1, doc: 0, di: 0, path: null };
        this.kids.set(f, kid);
        this.byKey.set(kid.key, f);
      }
      if (t.k === 'err') {
        kid.ack = -1;
        continue;
      }
      kid.path = t.path ?? null;
      const base = kid.key * FRAME_ID_BASE;
      const fh: Record<string, number> = {};
      for (const [p, id] of Object.entries(t.fh ?? {})) fh[p] = base + id;
      this.hosts.set(kid.key, fh);
      takes.push({ kid, t, depth: kid.path === null ? 99 : kid.path.split('.').length });
    }
    // Frames that are gone (or that their parent now reads itself).
    for (const [f, kid] of this.kids) {
      if (seen.has(f)) continue;
      this.kids.delete(f);
      this.byKey.delete(kid.key);
      this.hosts.delete(kid.key);
    }
    // Parents before their frames: a host inside a frame's document is in the tree once that frame is.
    takes.sort((a, b) => a.depth - b.depth);
    const ops: DomOp[] = snap ? [] : [...(main.ops ?? [])];
    for (const { kid, t } of takes) {
      const host = kid.path ? this.hostOf(kid.path) : undefined;
      if (host === undefined) {
        kid.ack = -1; // not placed: again as a snapshot once its host is known
        continue;
      }
      const base = kid.key * FRAME_ID_BASE;
      const g = (id: number) => base + id;
      const pics = rawPics(t.px, null, g);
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
        kid.ack = t.rev ?? -1;
        this.pics.push(...pics);
      } else if (t.k === 'patch') {
        if (snap || t.doc !== kid.doc) {
          kid.ack = -1;
          continue;
        }
        for (const op of t.ops ?? []) ops.push(remapOp(op, base, g(kid.di)));
        kid.ack = t.rev ?? -1;
        this.pics.push(...pics);
      } else if (t.k === 'none') {
        if (snap || t.doc !== kid.doc) kid.ack = -1;
        else {
          kid.ack = t.rev ?? -1;
          this.pics.push(...pics);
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

  /** The global id of the host a frame's take goes under (its `<iframe>` placeholder). */
  hostOfFrame(frameId: string): number | undefined {
    const kid = this.kids.get(frameId);
    return kid?.path ? this.hostOf(kid.path) : undefined;
  }

  private hostOf(path: string): number | undefined {
    for (const fh of this.hosts.values()) if (fh[path] !== undefined) return fh[path];
    return undefined;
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
