/**
 * HTML mode (M16): builds and updates the mirror of the laptop tab's DOM inside a `Document` (the
 * script-less sandboxed frame of DomView, or a linkedom document in tests).
 *
 * Only createElement / setAttribute / text nodes: never innerHTML, so nothing is ever parsed as
 * markup, and everything goes through sanitize.ts first. Node ids (DomNode.i) map to the nodes
 * built for them; a `kids` op puts exactly the listed ids, in order, under their parent.
 *
 * F1: a frame host with a `#doc` child becomes an `<iframe sandbox="allow-same-origin">` the mirror
 * makes itself: no src, no srcdoc, only the host attributes `frameHostAttr` allows. Its document
 * (about:blank, inheriting the mirror's origin, sandbox and CSP) is filled with the same builder once
 * the host is connected. A host that is moved gets a new document; its content is adopted into it.
 *
 * F2: a canvas or video placeholder shows its still (`DomNode.pic`, `pic` op) as its background: the
 * element's own pixels stretched to the box (a video's fitted, with a ▶ badge), or a crop of the
 * laptop's viewport screenshot. Only `/res/…` URLs and numbers get there (sanitize.ts `safePic`).
 * A video with no still yet shows its poster (a `/res/…` URL too). H4: a frame the bridge cannot
 * mirror is a placeholder (also a host whose document went away: never a blank frame) and shows a
 * crop of the viewport screenshot with a "Show picture" badge.
 */
import type { DomNode, DomOp, DomPatch, DomProps, DomSnapshot } from '@aside-tether/protocol';
import { BOX_TAGS, allowElement, frameHostAttr, isFrameHostAttr, mirrorAttrName, parseTag, safeAttr, safePic, safeResSrc, sanitizeCss } from './sanitize.ts';

/** Marks the mirror's own nodes (adopted styles, placeholders): never part of the page. */
export const OWN = 'data-tether';
/** B-023: what a placeholder takes over to show or hide as its element does on the laptop. */
const BOX_VISIBILITY = new Set(['hidden', 'data-tether-hidden']);
/** Placeholder look for canvas, video, iframe…, images the bridge could not offer, and what the laptop does not display. */
export const BASE_CSS = `
[data-tether-box]{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;max-width:100%;
  background:repeating-linear-gradient(135deg,#eef0f3 0 10px,#e3e6eb 10px 20px);color:#5b6472;font:12px/1.3 system-ui,sans-serif;
  border-radius:6px;overflow:hidden;vertical-align:middle;cursor:pointer}
[data-tether-box]::after{content:attr(data-tether-box) " — tap for picture";padding:4px 8px}
[data-tether-box][data-tether-pic]{position:relative;background-color:transparent;border-radius:0;cursor:default}
[data-tether-box][data-tether-pic]::after{content:none}
[data-tether-box=video][data-tether-pic]::after{content:"▶";position:absolute;left:6px;bottom:6px;padding:0 7px;border-radius:9px;background:rgba(0,0,0,.5);color:#fff;font:10px/18px system-ui,sans-serif;pointer-events:none}
[data-tether-box=canvas][data-tether-pic]::after{content:"⤢";position:absolute;right:4px;top:4px;width:20px;height:20px;padding:0;border-radius:10px;background:rgba(0,0,0,.3);color:#fff;font:12px/20px system-ui,sans-serif;text-align:center;pointer-events:none}
[data-tether-box=iframe][data-tether-pic]::after,[data-tether-box=frame][data-tether-pic]::after{content:"Show picture";position:absolute;right:4px;top:4px;height:22px;padding:0 9px;border-radius:11px;background:rgba(0,0,0,.55);color:#fff;font:11px/22px system-ui,sans-serif;pointer-events:none}
img[data-tether-placeholder]{background:#e3e6eb}
[data-tether-hidden]{display:none!important}
[data-tether-box][hidden]{display:none!important}
textarea[data-tether-focus],input[data-tether-focus]:not([type=checkbox],[type=radio],[type=button],[type=submit],[type=reset],[type=range],[type=color],[type=file],[type=image]),
[data-tether-editable][data-tether-focus]:not([data-tether-editable=false]){outline:2px solid #1a73e8!important;outline-offset:1px!important}
select{pointer-events:none!important}
`;
/**
 * The element that has focus on the laptop (prop focus). Only fields get the outline (where typing
 * goes): a tapped button or link keeps focus on the laptop, and an outline there looks like a press
 * that never ended.
 */
export const FOCUS_ATTR = 'data-tether-focus';
/** Input types whose shown label is their value (the browser's own label when it has none). */
const BUTTON_INPUTS = new Set(['submit', 'reset', 'button']);
/** F2: on a canvas or video placeholder that shows a still. */
export const PIC_ATTR = 'data-tether-pic';

export interface ApplyResult {
  /** false: the patch did not fit this mirror (other document, unknown node); wait for a snapshot. */
  ok: boolean;
  /** Latest window scroll in the batch, if any. */
  scroll: { x: number; y: number } | null;
  /** Element scroll positions in the batch, in order (apply after the batch is in place). */
  scrolls: { i: number; x: number; y: number }[];
  /** Elements that got focus on the laptop in this batch. */
  focused: Element[];
}

type Container = Element | ShadowRoot;
/** A placeholder's look: the page's style, its size, its still and (a video) its poster. */
type BoxLook = { css: string; w: number; h: number; pic?: ReturnType<typeof safePic>; poster?: string | null };
/** Placeholders that show stills. */
const PIC_KINDS = new Set(['canvas', 'video', 'iframe', 'frame']);

/** A frame host of the mirror and the `#doc` it shows. */
interface MirrorFrame {
  /** Its `#doc` id (-1: none). */
  docId: number;
  /** A `#doc` still to build (the host was not connected yet). */
  pending: DomNode | null;
  /** The document it was filled in (another one after a move). */
  doc: Document | null;
}

const isFrameName = (n: string) => n === 'iframe' || n === 'frame';

export class DomMirror {
  readonly doc: Document;
  /** Document id of the snapshot on display; null: none yet. */
  docId: number | null = null;
  private byId = new Map<number, Node>();
  private idMap = new WeakMap<Node, number>();
  /** Ids the sanitizer left out (their subtree too): a kids op that lists one is fine. */
  private dropped = new Set<number>();
  /** The document's adopted stylesheets, plus the mirror's own rules first. */
  private adoptedEl: HTMLStyleElement | null = null;
  /** A shadow root's adopted CSS (`#shadow` v), by shadow id. */
  private shadowCss = new Map<number, HTMLStyleElement>();

  /** F1: the mirror's frame hosts. */
  private frames = new Map<Element, MirrorFrame>();
  /** F1: the adopted-styles element of each frame document. */
  private docStyle = new WeakMap<Document, HTMLStyleElement>();
  /** F1: frame documents onFrameDoc was called for (a frame that shows another #doc keeps its document). */
  private announced = new WeakSet<Document>();
  /** F1: placeholders of frames whose document is not mirrored (yet), with the host's attributes as sent. */
  private boxAttrs = new Map<number, Record<string, string> | undefined>();
  /** F2: a placeholder's page style (sanitized) and size, which its picture's style goes after. */
  private boxStyle = new WeakMap<Element, BoxLook>();
  /** The latest picture asked for per placeholder while its image loads (a newer one replaces it). */
  private picWanted = new WeakMap<Element, unknown>();
  /** B-022: while a patch applies, every element it marks focused (prop ops and fields built focused). */
  private focusSink: Element[] | null = null;

  /** Called for every shadow root the mirror attaches (scroll events do not leave one). */
  onShadow: ((root: ShadowRoot) => void) | null = null;
  /** F1: called for every frame document the mirror fills (events do not leave a frame either). */
  onFrameDoc: ((doc: Document) => void) | null = null;
  /** The document of a frame element of the mirror (tests: linkedom has none). */
  frameDocOf: (host: Element) => Document | null = (host) => {
    try {
      return (host as HTMLIFrameElement).contentDocument;
    } catch {
      return null;
    }
  };

  constructor(doc: Document) {
    this.doc = doc;
  }

  /** The id of a node of the mirror (undefined: the mirror's own, or not mapped). */
  idOf(n: Node): number | undefined {
    const id = this.idMap.get(n);
    return id !== undefined && this.byId.get(id) === n ? id : undefined;
  }

  /** Scroll a mirrored element or frame window (a `#doc` id) (CSS px); false when the id is unknown or neither. */
  setScroll(id: number, x: number, y: number): boolean {
    const el = this.byId.get(id);
    if (el?.nodeType === 9) {
      (el as Document).defaultView?.scrollTo(x, y);
      return true;
    }
    if (!el || el.nodeType !== 1) return false;
    (el as Element).scrollLeft = x;
    (el as Element).scrollTop = y;
    return true;
  }

  /** Where a mirrored element or frame window (a `#doc` id) is scrolled now; null when the id is unknown or neither. */
  scrollOf(id: number): { x: number; y: number } | null {
    const el = this.byId.get(id);
    if (el?.nodeType === 9) {
      const w = (el as Document).defaultView;
      return w ? { x: w.scrollX, y: w.scrollY } : null;
    }
    if (!el || el.nodeType !== 1) return null;
    return { x: (el as Element).scrollLeft, y: (el as Element).scrollTop };
  }

  /** Nodes currently mapped (tests, stats). */
  get size(): number {
    return this.byId.size;
  }

  node(id: number): Node | undefined {
    return this.byId.get(id);
  }

  /** Show nothing (a new tab is on its way, or the view ended). */
  clear(): void {
    this.byId.clear();
    this.idMap = new WeakMap();
    this.dropped.clear();
    this.shadowCss.clear();
    this.frames.clear();
    this.boxAttrs.clear();
    this.docId = null;
    this.adoptedEl = null;
    const html = this.doc.documentElement;
    for (const a of [...html.attributes]) html.removeAttribute(a.name);
    while (html.firstChild) html.removeChild(html.firstChild);
  }

  /** Replace everything with a snapshot. Returns its scroll position. */
  load(s: DomSnapshot): { x: number; y: number } {
    this.byId.clear();
    this.idMap = new WeakMap();
    this.dropped.clear();
    this.shadowCss.clear();
    this.frames.clear();
    this.boxAttrs.clear();
    this.docId = s.doc;
    const html = this.doc.documentElement;
    for (const a of [...html.attributes]) html.removeAttribute(a.name);
    while (html.firstChild) html.removeChild(html.firstChild);
    this.register(s.root.i, html);
    this.setAttrs(html, 'html', s.root.a);
    for (const c of s.root.c ?? []) {
      const n = this.build(c, this.doc);
      if (n) html.appendChild(n);
    }
    this.adoptedEl = this.doc.createElement('style');
    this.adoptedEl.setAttribute(OWN, 'adopted');
    this.setAdopted(s.styles);
    html.appendChild(this.adoptedEl);
    this.syncFrames();
    return s.scroll;
  }

  /** Apply one patch on top of what is shown. */
  apply(p: DomPatch): ApplyResult {
    if (this.docId === null || p.doc !== this.docId) return { ok: false, scroll: null, scrolls: [], focused: [] };
    let ok = true;
    let scroll: ApplyResult['scroll'] = null;
    const scrolls: ApplyResult['scrolls'] = [];
    const marked: Element[] = [];
    this.focusSink = marked;
    const removed: Node[] = [];
    try {
      for (const op of p.ops) {
        if (op.o === 'scroll') {
          if (op.i === 0) scroll = { x: op.x, y: op.y };
          else scrolls.push({ i: op.i, x: op.x, y: op.y });
          continue;
        }
        if (op.o === 'prop') {
          if (this.dropped.has(op.i)) continue;
          const el = this.byId.get(op.i);
          if (!el) ok = false;
          else if (el.nodeType === 1) this.setProps(el as Element, op.p);
          continue;
        }
        if (op.o === 'styles') {
          this.setAdopted(op.v);
          continue;
        }
        if (!this.applyOp(op, removed)) ok = false;
      }
      this.forget(removed);
      this.syncFrames();
    } finally {
      this.focusSink = null;
    }
    // Still shown and still focused at the end of the patch (a field focused, then removed or blurred, is not).
    const focused = [...new Set(marked)].filter((el) => el.isConnected && el.hasAttribute(FOCUS_ATTR) && this.idOf(el) !== undefined);
    return { ok, scroll, scrolls, focused };
  }

  /**
   * F1: fill the frames whose host is connected now, and give a moved host (a new, empty document)
   * its content back. Hosts built while filling are handled in the same pass.
   */
  private syncFrames(): void {
    for (const [host, f] of this.frames) {
      if (!host.isConnected) continue;
      const fd = this.frameDocOf(host);
      if (!fd) continue;
      if (f.pending) this.fillFrame(f, fd);
      else if (f.doc && f.doc !== fd) this.readopt(f, fd);
    }
  }

  private fillFrame(f: MirrorFrame, fd: Document): void {
    const node = f.pending!;
    f.pending = null;
    if (f.doc) this.forgetDoc(f);
    let html = fd.documentElement;
    if (!html) html = fd.appendChild(fd.createElement('html'));
    for (const a of [...html.attributes]) html.removeAttribute(a.name);
    while (html.firstChild) html.removeChild(html.firstChild);
    f.doc = fd;
    f.docId = node.i;
    this.register(node.i, fd);
    const root = (node.c ?? []).find((c) => c.n === 'html');
    if (root) {
      this.register(root.i, html);
      this.setAttrs(html, 'html', root.a);
      for (const c of root.c ?? []) {
        const k = this.build(c, fd);
        if (k) html.appendChild(k);
      }
    }
    const st = fd.createElement('style');
    st.setAttribute(OWN, 'adopted');
    st.textContent = BASE_CSS + sanitizeCss(node.v ?? '');
    html.appendChild(st);
    this.docStyle.set(fd, st);
    if (!this.announced.has(fd)) {
      this.announced.add(fd);
      this.onFrameDoc?.(fd);
    }
  }

  /** A moved host has a new browsing context: its old document's content goes into the new one. */
  private readopt(f: MirrorFrame, fd: Document): void {
    const old = f.doc!;
    const html = old.documentElement;
    f.doc = fd;
    if (!html) return;
    const moved = fd.adoptNode(html);
    if (fd.documentElement) fd.replaceChild(moved, fd.documentElement);
    else fd.appendChild(moved);
    this.register(f.docId, fd);
    const st = this.docStyle.get(old);
    if (st) this.docStyle.set(fd, st);
    if (!this.announced.has(fd)) {
      this.announced.add(fd);
      this.onFrameDoc?.(fd);
    }
  }

  /** The ids of what a frame showed (another document comes, or the host goes). */
  private forgetDoc(f: MirrorFrame): void {
    if (f.docId >= 0 && f.doc && this.byId.get(f.docId) === f.doc) this.byId.delete(f.docId);
    const html = f.doc?.documentElement;
    if (html) this.forgetTree(html);
  }

  /** A `kids` op on a frame host: a new `#doc`, none (the frame went to another origin), or the same. */
  private setFrameKids(host: Element, ids: number[], add: DomNode[], removed: Node[]): boolean {
    const f = this.frames.get(host)!;
    const doc = add.find((n) => n.n === '#doc');
    if (doc) {
      f.pending = doc;
      if (host.isConnected) this.syncFrames();
      return true;
    }
    if (ids.length) return ids.length === 1 && ids[0] === f.docId;
    if (f.doc) {
      this.forgetDoc(f);
      const html = f.doc.documentElement;
      if (html) while (html.firstChild) removed.push(html.removeChild(html.firstChild));
    }
    f.docId = -1;
    f.pending = null;
    this.downgradeHost(host);
    return true;
  }

  /**
   * H4: a frame host with no document on the phone any more (it went to another origin, or its
   * helper failed) becomes a placeholder again: never a blank frame. It keeps the host's size and
   * attributes, so a `#doc` that comes later makes it a frame again (upgradeBox), and it can show a
   * crop of the viewport shot.
   */
  private downgradeHost(host: Element): void {
    const id = this.idMap.get(host);
    if (id === undefined || this.byId.get(id) !== host) return;
    let w = 0;
    let h = 0;
    try {
      const r = host.getBoundingClientRect();
      w = r.width;
      h = r.height;
    } catch {}
    if (!(w > 0)) w = parseFloat(host.getAttribute('width') ?? '') || 0;
    if (!(h > 0)) h = parseFloat(host.getAttribute('height') ?? '') || 0;
    const attrs: Record<string, string> = {};
    for (const a of [...host.attributes]) if (a.name !== 'sandbox') attrs[a.name] = a.value;
    this.frames.delete(host);
    this.boxAttrs.set(id, attrs);
    const ph = this.placeholder({ i: id, n: host.localName === 'frame' ? 'frame' : 'iframe', a: attrs, box: [w, h] }, host.ownerDocument);
    host.parentNode?.replaceChild(ph, host);
  }

  /** A placeholder of a frame gets a `#doc` (a frame of another origin was paired with it): it becomes a frame. */
  private upgradeBox(ph: Element, id: number, doc: DomNode): boolean {
    const host = this.buildHost({ i: id, n: 'iframe', ...(this.boxAttrs.get(id) ? { a: this.boxAttrs.get(id)! } : {}), c: [doc] }, ph.ownerDocument);
    this.boxAttrs.delete(id);
    ph.parentNode?.replaceChild(host, ph);
    this.syncFrames();
    return true;
  }

  /** The mirror's own frame element for a frame host (filled later, see syncFrames). */
  private buildHost(n: DomNode, d: Document): Element {
    const el = d.createElement('iframe');
    // Before anything else and before it is connected: its document never gets scripts.
    el.setAttribute('sandbox', 'allow-same-origin');
    for (const [k, v] of Object.entries(n.a ?? {})) {
      const a = frameHostAttr(k, v);
      if (a) el.setAttribute(a.name, a.value);
    }
    this.register(n.i, el);
    const doc = (n.c ?? []).find((c) => c.n === '#doc') ?? null;
    this.frames.set(el, { docId: doc?.i ?? -1, pending: doc, doc: null });
    return el;
  }

  // -------------------------------------------------------------------------

  private applyOp(op: Exclude<DomOp, { o: 'scroll' } | { o: 'styles' } | { o: 'prop' }>, removed: Node[]): boolean {
    if (this.dropped.has(op.i)) return true; // a node the sanitizer left out: its changes go nowhere
    const target = this.byId.get(op.i);
    if (!target) return false;
    switch (op.o) {
      case 'pic':
        // Only on a canvas or video placeholder; a picture that is not safe changes nothing.
        if (target.nodeType === 1 && (op.pic === null || safePic(op.pic))) this.setPic(target as Element, op.pic);
        return true;
      case 'kids': {
        if (target.nodeType === 9) return true; // a frame document itself: the helper sends its host instead
        if (this.frames.has(target as Element)) return this.setFrameKids(target as Element, op.ids, op.add ?? [], removed);
        const doc = (op.add ?? []).find((n) => n.n === '#doc');
        if (doc && this.boxAttrs.has(op.i)) return this.upgradeBox(target as Element, op.i, doc);
        if (doc) return true; // a #doc goes only under a frame host
        return this.setKids(target as Container, op.ids, op.add ?? [], removed);
      }
      case 'attr': {
        if (target.nodeType !== 1) return true;
        const el = target as Element;
        if (this.frames.has(el)) {
          // A frame host keeps the mirror's sandbox and never gets a src, srcdoc, allow or name.
          // Removed, or no longer a value the mirror accepts (a size it cannot read): off it goes,
          // never left at its stale value.
          const a = op.v === null ? null : frameHostAttr(op.k, op.v);
          if (a) el.setAttribute(a.name, a.value);
          else if (isFrameHostAttr(op.k)) el.removeAttribute(String(op.k).toLowerCase());
          return true;
        }
        if (this.boxAttrs.has(op.i) && el.hasAttribute(OWN + '-box')) {
          // A placeholder of a frame: what it becomes when its document arrives carries the latest attributes.
          const next = { ...(this.boxAttrs.get(op.i) ?? {}) };
          if (op.v === null) delete next[op.k];
          else next[op.k] = op.v;
          this.boxAttrs.set(op.i, next);
          this.boxAttr(el, op.k, op.v);
          return true;
        }
        if (el.hasAttribute(OWN + '-box')) {
          this.boxAttr(el, op.k, op.v);
          return true;
        }
        const tag = this.tagName(el);
        // A page's readonly and contenteditable live under the mirror's own names (sanitize.ts), so
        // the page can never make the mirror editable by removing them.
        if (op.v === null) {
          el.removeAttribute(mirrorAttrName(tag, op.k));
          return true;
        }
        const a = safeAttr(tag, op.k, op.v);
        if (!a) el.removeAttribute(mirrorAttrName(tag, op.k));
        else this.setAttr(el, a.ns, a.name, a.value);
        return true;
      }
      case 'text':
        if (target.nodeType === 3) (target as Text).data = op.v;
        return true;
      case 'css': {
        const css = sanitizeCss(op.v);
        if (target.nodeType === 11) this.shadowStyle(op.i, target as ShadowRoot).textContent = css;
        else if (target.nodeType === 9) {
          const st = this.docStyle.get(target as Document);
          if (st) st.textContent = BASE_CSS + css;
        } else target.textContent = css;
        return true;
      }
    }
  }

  /** The container's children become exactly `ids` (the `#shadow` among them is attached, not inserted). */
  private setKids(parent: Container, ids: number[], add: DomNode[], removed: Node[]): boolean {
    let ok = true;
    const d = parent.ownerDocument ?? this.doc;
    for (const n of add) {
      if (n.n === '#shadow') {
        if (parent.nodeType === 1) this.attachShadow(parent as Element, n);
        continue;
      }
      // Built now, inserted below in the order of `ids`.
      this.build(n, d);
    }
    const want: Node[] = [];
    for (const id of ids) {
      const n = this.byId.get(id);
      if (!n) {
        if (!this.dropped.has(id)) ok = false;
        continue;
      }
      if (n.nodeType === 11) continue; // the shadow root: attached, never a child
      want.push(n);
    }
    let ref = this.nextPageNode(parent.firstChild);
    for (const n of want) {
      if (n === ref) ref = this.nextPageNode(ref.nextSibling);
      else parent.insertBefore(n, ref);
    }
    while (ref) {
      const next = this.nextPageNode(ref.nextSibling);
      removed.push(ref);
      parent.removeChild(ref);
      ref = next;
    }
    // The document's adopted styles stay last, after whatever the page put in <html>.
    if (parent === this.doc.documentElement && this.adoptedEl) parent.appendChild(this.adoptedEl);
    else if (parent === d.documentElement && d !== this.doc) {
      const st = this.docStyle.get(d);
      if (st) parent.appendChild(st);
    }
    // Frame hosts that were just inserted (or moved: a new document) get their content.
    if (this.frames.size) this.syncFrames();
    return ok;
  }

  /** Skips the mirror's own nodes (adopted styles), which are not page children. */
  private nextPageNode(n: Node | null): Node | null {
    while (n && n.nodeType === 1 && (n as Element).hasAttribute(OWN)) n = n.nextSibling;
    return n;
  }

  /** Ids of nodes that left the mirror in this patch and did not come back. */
  private forget(removed: Node[]): void {
    for (const n of removed) if (!n.parentNode) this.forgetTree(n);
  }

  private forgetTree(n: Node): void {
    const stack: Node[] = [n];
    while (stack.length) {
      const x = stack.pop()!;
      const id = this.idMap.get(x);
      if (id !== undefined && this.byId.get(id) === x) {
        this.byId.delete(id);
        this.boxAttrs.delete(id);
      }
      for (let c = x.firstChild; c; c = c.nextSibling) stack.push(c);
      const sr = (x as Element).shadowRoot;
      if (sr) stack.push(sr);
      // A frame host takes its document's ids along.
      const f = x.nodeType === 1 ? this.frames.get(x as Element) : undefined;
      if (f) {
        this.frames.delete(x as Element);
        if (f.doc && this.byId.get(f.docId) === f.doc) this.byId.delete(f.docId);
        const html = f.doc?.documentElement;
        if (html) stack.push(html);
      }
    }
  }

  private build(n: DomNode, d: Document): Node | null {
    if (n.n === '#t') {
      const t = d.createTextNode(n.v ?? '');
      this.register(n.i, t);
      return t;
    }
    if (n.n === '#shadow' || n.n === '#doc') return null;
    if (isFrameName(n.n) && !n.box && (n.c ?? []).some((c) => c.n === '#doc')) return this.buildHost(n, d);
    if (n.box) {
      if (isFrameName(n.n)) this.boxAttrs.set(n.i, n.a);
      return this.placeholder(n, d);
    }
    const tag = parseTag(n.n);
    if (!tag || !allowElement(tag, n.a)) {
      this.drop(n);
      return null;
    }
    if (tag.ns === null && BOX_TAGS.has(tag.local)) return this.placeholder({ ...n, box: [0, 0] }, d);
    let el: Element;
    try {
      el = tag.ns ? d.createElementNS(tag.ns, tag.local) : d.createElement(tag.local);
    } catch {
      this.drop(n);
      return null;
    }
    this.register(n.i, el);
    this.setAttrs(el, tag.name, n.a);
    if (tag.local === 'style') {
      el.textContent = sanitizeCss(n.v ?? '');
      return el;
    }
    for (const c of n.c ?? []) {
      if (c.n === '#shadow') {
        this.attachShadow(el, c);
        continue;
      }
      const k = this.build(c, d);
      if (k) el.appendChild(k);
    }
    // B-020/B-021: after the children, so a select's options and a textarea's default text are there
    // (building them afterwards put the defaults back over the laptop's live state).
    this.formState(el, tag.local, n.p);
    return el;
  }

  private attachShadow(host: Element, n: DomNode): void {
    let root: ShadowRoot | null = host.shadowRoot;
    if (!root) {
      try {
        root = host.attachShadow({ mode: 'open' });
      } catch {
        root = null; // this element cannot host one: its shadow content is not shown
      }
    }
    if (!root) {
      this.drop(n);
      return;
    }
    while (root.firstChild) root.removeChild(root.firstChild);
    this.register(n.i, root);
    this.onShadow?.(root);
    if (n.v) this.shadowStyle(n.i, root).textContent = sanitizeCss(n.v);
    for (const c of n.c ?? []) {
      const k = this.build(c, host.ownerDocument);
      if (k) root.appendChild(k);
    }
  }

  private shadowStyle(id: number, root: ShadowRoot): HTMLStyleElement {
    let st = this.shadowCss.get(id);
    if (!st || st.parentNode !== root) {
      st = (root.ownerDocument ?? this.doc).createElement('style');
      st.setAttribute(OWN, 'adopted');
      root.insertBefore(st, root.firstChild);
      this.shadowCss.set(id, st);
    }
    return st;
  }

  /**
   * An attribute change on a placeholder's element: its size stays; its page style, class, id and
   * visibility follow (B-023), and a video its poster (M3). Nothing else reaches it.
   */
  private boxAttr(el: Element, k: string, v: string | null): void {
    const key = String(k).toLowerCase();
    const look = this.boxStyle.get(el);
    if (key === 'class' || key === 'id' || BOX_VISIBILITY.has(key)) {
      if (v === null) el.removeAttribute(key);
      else el.setAttribute(key, key === 'data-tether-hidden' ? '' : v);
    } else if (key === 'style' && look) {
      look.css = v ? sanitizeCss(v) + ';' : '';
      this.paintBox(el, look);
    } else if (look && key === 'poster' && el.getAttribute(OWN + '-box') === 'video') {
      look.poster = v === null ? null : safeResSrc(v);
      this.paintBox(el, look);
    }
  }

  /** A box the size the element had on the laptop; tapping it offers the picture. */
  private placeholder(n: DomNode, d: Document): Element {
    const el = d.createElement('div');
    this.register(n.i, el);
    const label = (parseTag(n.n)?.local ?? n.n).replace(/^(svg|math):/, '');
    el.setAttribute(OWN + '-box', label);
    for (const k of ['class', 'id']) if (n.a?.[k]) el.setAttribute(k, n.a[k]!);
    // B-023: hidden on the laptop, hidden here (the bridge's marker and the native attribute).
    for (const k of BOX_VISIBILITY) if (n.a?.[k] !== undefined) el.setAttribute(k, k === 'hidden' ? n.a[k]! : '');
    const [w, h] = n.box ?? [0, 0];
    const style = n.a?.style ? sanitizeCss(n.a.style) + ';' : '';
    const look: BoxLook = { css: style, w: Math.max(0, Math.round(w)), h: Math.max(0, Math.round(h)), poster: label === 'video' ? safeResSrc(n.a?.poster) : null };
    this.boxStyle.set(el, look);
    if (n.pic) this.setPic(el, n.pic);
    else this.paintBox(el, look);
    return el;
  }

  /**
   * F2: a canvas or video placeholder shows `pic` (null: the plain placeholder again). Its size follows
   * the picture's box. The style is built here from checked numbers and a `/res/…` path only.
   */
  private setPic(el: Element, raw: unknown): void {
    const kind = el.getAttribute(OWN + '-box');
    const box = this.boxStyle.get(el);
    if (!kind || !PIC_KINDS.has(kind) || !box) return;
    const p = raw === null ? null : safePic(raw);
    if (raw !== null && !p) return;
    // A frame only ever shows a crop of the viewport shot (H4).
    if (p && !p.crop && (kind === 'iframe' || kind === 'frame')) return;
    const show = () => {
      if (this.picWanted.get(el) !== raw) return;
      this.picWanted.delete(el);
      if (p) {
        box.w = Math.round(p.w);
        box.h = Math.round(p.h);
      }
      box.pic = p;
      this.paintBox(el, box);
    };
    this.picWanted.set(el, raw);
    // A picture that replaces another is loaded first: a new background URL paints nothing until its
    // image is there, so swapping at once blanked the placeholder at every new still (the calendar's
    // shot crop flashed grey every few seconds). The first picture and a clear go on at once.
    const img = p && box.pic && box.pic.src !== p.src ? (el.ownerDocument.createElement('img') as HTMLImageElement) : null;
    if (!img || typeof img.decode !== 'function') return show();
    img.src = p!.src;
    // Not loadable: the old picture stays (better than an empty box) until the next one.
    img.decode().then(show, () => {
      if (this.picWanted.get(el) === raw) this.picWanted.delete(el);
    });
  }

  /** A placeholder's style from checked parts only: the page's sanitized style, numbers and `/res/…` paths. */
  private paintBox(el: Element, box: BoxLook): void {
    const kind = el.getAttribute(OWN + '-box');
    const p = box.pic ?? null;
    let bg = '';
    if (p) {
      const url = `url("${p.src}")`;
      const r = (v: number) => Math.round(v * 10) / 10;
      bg = p.crop
        ? `;background:${p.clip ? clipCovers(p.clip, box.w, box.h) : ''}#eef0f3 ${url} ${r(-p.crop[0])}px ${r(-p.crop[1])}px/${r(p.crop[2])}px ${r(p.crop[3])}px no-repeat border-box`
        : kind === 'video'
          ? `;background:#000 ${url} center/contain no-repeat border-box`
          : `;background:${url} 0 0/100% 100% no-repeat border-box`;
    } else if (kind === 'video' && box.poster) bg = `;background:#000 url("${box.poster}") center/contain no-repeat border-box`;
    el.setAttribute('style', `${box.css}width:${box.w}px;height:${box.h}px${bg}`);
    if (p) el.setAttribute(PIC_ATTR, p.crop ? 'shot' : '');
    else if (bg) el.setAttribute(PIC_ATTR, 'poster');
    else el.removeAttribute(PIC_ATTR);
  }

  private drop(n: DomNode): void {
    this.dropped.add(n.i);
    for (const c of n.c ?? []) this.drop(c);
  }

  private register(id: number, n: Node): void {
    this.byId.set(id, n);
    this.idMap.set(n, id);
  }

  private setAdopted(styles: string[]): void {
    if (!this.adoptedEl) return;
    this.adoptedEl.textContent = BASE_CSS + styles.map(sanitizeCss).join('\n');
  }

  private setAttrs(el: Element, tag: string, attrs: Record<string, string> | undefined): void {
    for (const [k, v] of Object.entries(attrs ?? {})) {
      const a = safeAttr(tag, k, v);
      if (a) this.setAttr(el, a.ns, a.name, a.value);
    }
  }

  private setAttr(el: Element, ns: string | null, name: string, value: string): void {
    try {
      if (ns) el.setAttributeNS(ns, name, value);
      else el.setAttribute(name, value);
    } catch {
      /* a name this engine refuses: leave it off */
    }
  }

  /** Values typed on the laptop when the snapshot was taken. The mirror is read-only. */
  private formState(el: Element, local: string, p: DomNode['p']): void {
    if (local === 'input' || local === 'textarea') el.setAttribute('readonly', '');
    if (p) this.setProps(el, p);
  }

  /** Form state and focus from the laptop (snapshot `p`, prop ops). */
  private setProps(el: Element, p: DomProps): void {
    const local = el.localName;
    if (p.focus !== undefined) {
      if (p.focus) el.setAttribute(FOCUS_ATTR, '');
      else el.removeAttribute(FOCUS_ATTR);
      // B-022: a field built in this patch (a kids op) is focused as much as one named by a prop op.
      if (p.focus) this.focusSink?.push(el);
    }
    if (local !== 'input' && local !== 'textarea' && local !== 'select') return;
    const f = el as HTMLInputElement;
    if (p.checked !== undefined) {
      f.checked = p.checked;
      if (p.checked) el.setAttribute('checked', '');
      else el.removeAttribute('checked');
    }
    // B-021: an empty value never blanks a button-type input (its label is then the browser's).
    if (p.value !== undefined && local !== 'select' && !(p.value === '' && local === 'input' && BUTTON_INPUTS.has(String(el.getAttribute('type')).toLowerCase()))) {
      f.value = p.value;
      if (local === 'input') el.setAttribute('value', p.value);
    }
    if (p.selected && local === 'select') {
      const s = el as HTMLSelectElement;
      const sel = new Set(p.selected);
      const opts = s.options ?? el.querySelectorAll('option');
      // All off first, then the selected ones on: no option's change can undo another's.
      for (let k = 0; k < opts.length; k++) {
        const o = opts[k] as HTMLOptionElement;
        if (sel.has(k)) continue;
        o.selected = false;
        o.removeAttribute('selected');
      }
      for (const k of sel) {
        const o = opts[k] as HTMLOptionElement | undefined;
        if (!o) continue;
        o.selected = true;
        o.setAttribute('selected', '');
      }
      // B-020: a single select with no option selected would fall back to its first; -1 keeps it empty.
      if (!s.multiple && 'selectedIndex' in s) s.selectedIndex = p.selected[0] ?? -1;
    }
  }

  /** DomNode.n of an element built here. */
  private tagName(el: Element): string {
    const local = el.localName;
    if (el.namespaceURI === 'http://www.w3.org/2000/svg') return 'svg:' + local;
    if (el.namespaceURI === 'http://www.w3.org/1998/Math/MathML') return 'math:' + local;
    return local.toLowerCase();
  }
}

/**
 * P-html-framecanvas: placeholder-coloured layers over the shot outside `clip` (in the box): a canvas a
 * frame clips shows only what the frame showed, never the page around the frame. Numbers only.
 */
function clipCovers(clip: [number, number, number, number], w: number, h: number): string {
  const r = (v: number) => Math.round(v * 10) / 10;
  const x0 = Math.min(Math.max(0, clip[0]), w);
  const y0 = Math.min(Math.max(0, clip[1]), h);
  const x1 = Math.min(Math.max(x0, clip[0] + clip[2]), w);
  const y1 = Math.min(Math.max(y0, clip[1] + clip[3]), h);
  const out: string[] = [];
  const band = (x: number, y: number, bw: number, bh: number) => {
    if (bw > 0 && bh > 0) out.push(`linear-gradient(#eef0f3,#eef0f3) ${r(x)}px ${r(y)}px/${r(bw)}px ${r(bh)}px no-repeat border-box`);
  };
  band(0, 0, w, y0);
  band(0, y1, w, h - y1);
  band(0, y0, x0, y1 - y0);
  band(x1, y0, w - x1, y1 - y0);
  return out.length ? out.join(',') + ',' : '';
}
