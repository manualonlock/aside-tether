/**
 * HTML mode (M16): builds and updates the mirror of the laptop tab's DOM inside a `Document` (the
 * script-less sandboxed frame of DomView, or a linkedom document in tests).
 *
 * Only createElement / setAttribute / text nodes: never innerHTML, so nothing is ever parsed as
 * markup, and everything goes through sanitize.ts first. Node ids (DomNode.i) map to the nodes
 * built for them; a `kids` op puts exactly the listed ids, in order, under their parent.
 */
import type { DomNode, DomOp, DomPatch, DomProps, DomSnapshot } from '@aside-tether/protocol';
import { BOX_TAGS, allowElement, mirrorAttrName, parseTag, safeAttr, sanitizeCss } from './sanitize.ts';

/** Marks the mirror's own nodes (adopted styles, placeholders): never part of the page. */
export const OWN = 'data-tether';
/** Placeholder look for canvas, video, iframe…, images the bridge could not offer, and what the laptop does not display. */
export const BASE_CSS = `
[data-tether-box]{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;max-width:100%;
  background:repeating-linear-gradient(135deg,#eef0f3 0 10px,#e3e6eb 10px 20px);color:#5b6472;font:12px/1.3 system-ui,sans-serif;
  border-radius:6px;overflow:hidden;vertical-align:middle;cursor:pointer}
[data-tether-box]::after{content:attr(data-tether-box) " — tap for picture";padding:4px 8px}
img[data-tether-placeholder]{background:#e3e6eb}
[data-tether-hidden]{display:none!important}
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

  /** Called for every shadow root the mirror attaches (scroll events do not leave one). */
  onShadow: ((root: ShadowRoot) => void) | null = null;

  constructor(doc: Document) {
    this.doc = doc;
  }

  /** The id of a node of the mirror (undefined: the mirror's own, or not mapped). */
  idOf(n: Node): number | undefined {
    const id = this.idMap.get(n);
    return id !== undefined && this.byId.get(id) === n ? id : undefined;
  }

  /** Scroll a mirrored element (CSS px); false when the id is unknown or not an element. */
  setScroll(id: number, x: number, y: number): boolean {
    const el = this.byId.get(id);
    if (!el || el.nodeType !== 1) return false;
    (el as Element).scrollLeft = x;
    (el as Element).scrollTop = y;
    return true;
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
    this.docId = s.doc;
    const html = this.doc.documentElement;
    for (const a of [...html.attributes]) html.removeAttribute(a.name);
    while (html.firstChild) html.removeChild(html.firstChild);
    this.register(s.root.i, html);
    this.setAttrs(html, 'html', s.root.a);
    for (const c of s.root.c ?? []) {
      const n = this.build(c, html);
      if (n) html.appendChild(n);
    }
    this.adoptedEl = this.doc.createElement('style');
    this.adoptedEl.setAttribute(OWN, 'adopted');
    this.setAdopted(s.styles);
    html.appendChild(this.adoptedEl);
    return s.scroll;
  }

  /** Apply one patch on top of what is shown. */
  apply(p: DomPatch): ApplyResult {
    if (this.docId === null || p.doc !== this.docId) return { ok: false, scroll: null, scrolls: [], focused: [] };
    let ok = true;
    let scroll: ApplyResult['scroll'] = null;
    const scrolls: ApplyResult['scrolls'] = [];
    const focused: Element[] = [];
    const removed: Node[] = [];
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
        else if (el.nodeType === 1) {
          this.setProps(el as Element, op.p);
          if (op.p.focus) focused.push(el as Element);
        }
        continue;
      }
      if (op.o === 'styles') {
        this.setAdopted(op.v);
        continue;
      }
      if (!this.applyOp(op, removed)) ok = false;
    }
    this.forget(removed);
    return { ok, scroll, scrolls, focused };
  }

  // -------------------------------------------------------------------------

  private applyOp(op: Exclude<DomOp, { o: 'scroll' } | { o: 'styles' } | { o: 'prop' }>, removed: Node[]): boolean {
    if (this.dropped.has(op.i)) return true; // a node the sanitizer left out: its changes go nowhere
    const target = this.byId.get(op.i);
    if (!target) return false;
    switch (op.o) {
      case 'kids':
        return this.setKids(target as Container, op.ids, op.add ?? [], removed);
      case 'attr': {
        if (target.nodeType !== 1) return true;
        const el = target as Element;
        if (el.hasAttribute(OWN + '-box')) return true; // placeholders keep only their size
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
        else target.textContent = css;
        return true;
      }
    }
  }

  /** The container's children become exactly `ids` (the `#shadow` among them is attached, not inserted). */
  private setKids(parent: Container, ids: number[], add: DomNode[], removed: Node[]): boolean {
    let ok = true;
    for (const n of add) {
      if (n.n === '#shadow') {
        if (parent.nodeType === 1) this.attachShadow(parent as Element, n);
        continue;
      }
      // Built now, inserted below in the order of `ids`.
      this.build(n, parent);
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
    return ok;
  }

  /** Skips the mirror's own nodes (adopted styles), which are not page children. */
  private nextPageNode(n: Node | null): Node | null {
    while (n && n.nodeType === 1 && (n as Element).hasAttribute(OWN)) n = n.nextSibling;
    return n;
  }

  /** Ids of nodes that left the mirror in this patch and did not come back. */
  private forget(removed: Node[]): void {
    for (const n of removed) {
      if (n.parentNode) continue;
      const stack: Node[] = [n];
      while (stack.length) {
        const x = stack.pop()!;
        const id = this.idMap.get(x);
        if (id !== undefined && this.byId.get(id) === x) this.byId.delete(id);
        for (let c = x.firstChild; c; c = c.nextSibling) stack.push(c);
        const sr = (x as Element).shadowRoot;
        if (sr) stack.push(sr);
      }
    }
  }

  private build(n: DomNode, _parent?: Container): Node | null {
    if (n.n === '#t') {
      const t = this.doc.createTextNode(n.v ?? '');
      this.register(n.i, t);
      return t;
    }
    if (n.n === '#shadow') return null;
    if (n.box) return this.placeholder(n);
    const tag = parseTag(n.n);
    if (!tag || !allowElement(tag, n.a)) {
      this.drop(n);
      return null;
    }
    if (tag.ns === null && BOX_TAGS.has(tag.local)) return this.placeholder({ ...n, box: [0, 0] });
    let el: Element;
    try {
      el = tag.ns ? this.doc.createElementNS(tag.ns, tag.local) : this.doc.createElement(tag.local);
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
    this.formState(el, tag.local, n.p);
    for (const c of n.c ?? []) {
      if (c.n === '#shadow') {
        this.attachShadow(el, c);
        continue;
      }
      const k = this.build(c, el);
      if (k) el.appendChild(k);
    }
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
      const k = this.build(c, root);
      if (k) root.appendChild(k);
    }
  }

  private shadowStyle(id: number, root: ShadowRoot): HTMLStyleElement {
    let st = this.shadowCss.get(id);
    if (!st || st.parentNode !== root) {
      st = this.doc.createElement('style');
      st.setAttribute(OWN, 'adopted');
      root.insertBefore(st, root.firstChild);
      this.shadowCss.set(id, st);
    }
    return st;
  }

  /** A box the size the element had on the laptop; tapping it offers the picture. */
  private placeholder(n: DomNode): Element {
    const el = this.doc.createElement('div');
    this.register(n.i, el);
    const label = (parseTag(n.n)?.local ?? n.n).replace(/^(svg|math):/, '');
    el.setAttribute(OWN + '-box', label);
    for (const k of ['class', 'id']) if (n.a?.[k]) el.setAttribute(k, n.a[k]!);
    const [w, h] = n.box ?? [0, 0];
    const style = n.a?.style ? sanitizeCss(n.a.style) + ';' : '';
    el.setAttribute('style', `${style}width:${Math.max(0, Math.round(w))}px;height:${Math.max(0, Math.round(h))}px`);
    return el;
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
    }
    if (local !== 'input' && local !== 'textarea' && local !== 'select') return;
    const f = el as HTMLInputElement;
    if (p.checked !== undefined) {
      f.checked = p.checked;
      if (p.checked) el.setAttribute('checked', '');
      else el.removeAttribute('checked');
    }
    if (p.value !== undefined && local !== 'select') {
      f.value = p.value;
      if (local === 'input') el.setAttribute('value', p.value);
    }
    if (p.selected && local === 'select') {
      const sel = new Set(p.selected);
      const opts = (el as HTMLSelectElement).options ?? el.querySelectorAll('option');
      for (let k = 0; k < opts.length; k++) {
        const o = opts[k] as HTMLOptionElement;
        o.selected = sel.has(k);
        if (sel.has(k)) o.setAttribute('selected', '');
        else o.removeAttribute('selected');
      }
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
