/**
 * HTML mode (M16): the in-page side of the DOM mirror.
 *
 * `tetherDomTake` runs INSIDE the page through `pg.evaluate(fn, arg)` (the REPL serialises it with
 * toString()), so it must stay self-contained: no imports, no closures over module scope, no
 * TypeScript that needs more than type stripping. Its state lives on the page's window and dies
 * with the document; a new document starts over with a new `doc` id and a snapshot. The state is
 * per bridge (`owner`, slot `__tetherDom:<owner>`): two bridges mirroring the same tab each keep
 * their own revs, ids and observer. With one shared state each take of one bridge made the other's
 * `ack` stale, so both sent a full snapshot every take, ~8 a second, and the phones rebuilt the page
 * each time (the Teams "shaking" of 2026-12-06). Slots are listed in `__tetherDomOwners` with the
 * time of their last take; a take reports `rv: 1` while another bridge took within RIVAL_MS and
 * drops a slot nobody took for STALE_MS (a bridge that went away without releasing). When nobody
 * mirrors the page any more (the last HTML viewer left, another tab, bridge shutdown)
 * `tetherDomRelease` takes the state, the observer and the scrollbar sheet out of the page again.
 *
 * The MutationObserver only fills dirty sets. A take reads the DOM as it is now and emits one `kids`
 * op per dirty parent (its ordered child ids plus the subtrees the phone does not have), so storms
 * coalesce and op ordering cannot go wrong. Phase 0 replay-checked this against fresh snapshots on
 * Wikipedia, MDN, Jira and Outlook (apps/bridge/scripts/dom-spike).
 *
 * Returns a JSON string, one of:
 *   {k:'snap', doc, rev, url, base, root, styles, scroll}   keyframe (DomSnapshot + `base`)
 *   {k:'patch', doc, rev, url, base, ops}                  delta on top of rev - 1 (DomPatch + `url`, `base`)
 *   {k:'none', doc, rev}                                   nothing changed
 * Any doubt (no state, another document, `snap`, `ack` that is not the last rev, `doc` that is not this
 * document's) gives a snapshot.
 * A patch names `url` and `base` as they are now: history.pushState and a new `<base href>` change
 * what the URLs in its ops resolve against, in the same document and so without a snapshot.
 *
 * Browser extensions change pages in ways the page cannot see: their UI (a host whose shadow root
 * loads `chrome-extension://` styles, or any element pointing at an extension URL) is left out, and
 * their CSS (a cookie-banner blocker hiding `#onetrust-consent-sdk`) is invisible to styleSheets.
 * So the children of `<html>` and `<body>` carry `data-tether-hidden` while the laptop does not
 * display them, re-checked on every take.
 *
 * Phase 2 (interaction): the state keeps id -> node (`byId`, weak) for `tetherDomTap` and
 * `tetherDomScroll`, which run the same way. Element scroll is tracked through a capture `scroll`
 * listener plus a poll of the elements known to scroll; form state that has no attribute (value,
 * checked, selected) and the focused element travel as `prop` ops.
 *
 * Phase 3 (frames, F1): an `<iframe>`/`<frame>` whose document this realm can read (same origin,
 * `srcdoc`, `about:blank`; at most 16 of them, 3 deep) is the host of one `#doc` child: that
 * document's `<html>`, in the same id space and under the same observer. A frame that loads another
 * document gets a `kids` op on its host with the new `#doc`; `{o:'scroll', i: <#doc id>}` is that
 * frame's window scroll. Other frames stay `box` placeholders, and every helper names the ones it
 * sent by their window path from the top (`fh`: path -> host id), so the bridge can pair the take
 * of a same-site cross-origin frame (`child: true`, run there through `frame.evaluate`) with its host.
 *
 * F2 (canvas and video): every take may carry `px`, pictures for the canvas and video placeholders
 * near the viewport, decided per element. One the page can read back (a 2D canvas, WebGL with
 * `preserveDrawingBuffer`, a same-origin video) is `{i, d: 'data:image/jpeg;base64,…', w, h}`: a
 * JPEG of its pixels, sent when its 16x16 hash changed (a video: when it played on), at most twice
 * a second per element and within a byte budget per still and per take (the rest waits). One it
 * cannot (tainted: SecurityError; WebGL without preserve or blank: all transparent) is
 * `{i, r: [x, y, w, h]}`, its box in the top viewport while visible, and the take ends with `ws: 1`
 * (`sv`: the viewport size): the driver may then take one viewport screenshot for all of them.
 * In a child helper that box is in the frame's own viewport; every helper names where the frames
 * it sent as placeholders show their documents (`fr`: host id -> content box in its viewport), and
 * the bridge moves a frame's boxes by that (dom-frames.ts `frameShots`).
 */

// The helper runs in a browser page; the bridge only type-checks against Node's globals.
declare const window: any;
declare const document: any;
declare const location: any;
declare const MutationObserver: any;
declare const FileReader: any;

export interface DomTakeArg {
  /** The rev of the last take the bridge received (-1: none). Anything else than the page's rev gives a snapshot. */
  ack: number;
  /**
   * B-108: the `doc` of that take. A page back from the back/forward cache keeps its window and with
   * it this helper's state, at a rev that can equal the one the bridge acked for the page it left:
   * the rev alone then answers "none" for a document the phones do not have.
   */
  doc?: number;
  /** Force a snapshot (a phone joined, a patch did not fit). */
  snap?: boolean;
  /**
   * F1: run in a cross-origin frame. A frame its parent can read is walked by the parent's helper
   * and answers `{k:'inline'}`; otherwise the take also names its window path (`path`) and the id
   * of its document (`di`, what the window's scroll and adopted styles belong to).
   */
  child?: boolean;
  /** F2: stills of canvases and videos (`px`); false turns them off. */
  pics?: boolean;
  /** F2: ids of pictures the bridge dropped (over its per-take budget): sent again at this take. */
  pr?: number[];
  /**
   * H4: placeholders of frames of another origin that the bridge does not mirror (no helper of
   * theirs placed, e.g. a frame of another site): while one is in the viewport it is a box for the
   * viewport shot, like an unreadable canvas.
   */
  xf?: number[];
  /** C2: the phone's device pixel ratio (1-3): read-back stills are scaled to it, not to 2. */
  dpr?: number;
  /** The bridge this take is for: its state slot on the page (missing: the shared legacy slot). */
  owner?: string;
}

/** The window property a bridge's helper state lives in (self-contained copies sit in each in-page function). */
export function domSlot(owner: unknown): string {
  return typeof owner === 'string' && /^[\w-]{1,40}$/.test(owner) ? `__tetherDom:${owner}` : '__tetherDom';
}

export function tetherDomTake(arg: DomTakeArg): string {
  const W = window;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MATH_NS = 'http://www.w3.org/1998/Math/MathML';
  const SKIP = new Set(['script', 'noscript', 'template']);
  const BOX = new Set(['canvas', 'video', 'audio', 'iframe', 'frame', 'object', 'embed']);
  const FRAME = new Set(['iframe', 'frame']);
  const MAX_FRAMES = 16;
  const MAX_DEPTH = 3;
  const OBSERVE = { childList: true, attributes: true, characterData: true, subtree: true };
  const t0 = performance.now();
  /** Window path from the top (`1.0`: top.frames[1].frames[0]; '' is the top); null when it cannot be told. */
  const pathOf = (w0: any): string | null => {
    const p: number[] = [];
    let w = w0;
    try {
      for (let k = 0; w && w !== w.top; k++) {
        if (k > 8) return null;
        const par = w.parent;
        let j = -1;
        for (let q = 0; q < par.length && q < 64; q++) {
          if (par[q] === w) {
            j = q;
            break;
          }
        }
        if (j < 0) return null;
        p.unshift(j);
        w = par;
      }
    } catch {
      return null;
    }
    return w ? p.join('.') : null;
  };
  if (arg.child) {
    // The parent's helper walks this document itself when it can read it.
    try {
      if (W.parent !== W && W.parent.document) return '{"k":"inline"}';
    } catch {}
  }

  // The state outlives a bridge restart (it lives on the page's window): a helper whose state
  // shape changed must not reuse an older one. Bump STATE on every such change (3: Phase 2's
  // byId, scrollers, props and focus; 4: elements the laptop hides, `marked`; 5: frames; 6: pictures).
  const STATE = 6;
  // Per bridge (see the file comment); same rule as domSlot(), inlined (the helper is self-contained).
  const SLOT = typeof arg.owner === 'string' && /^[\w-]{1,40}$/.test(arg.owner) ? `__tetherDom:${arg.owner}` : '__tetherDom';
  /** Another bridge took within this long: both mirror this tab (reported as `rv`). */
  const RIVAL_MS = 3000;
  /** A slot nobody took for this long belongs to a bridge that is gone: its observer comes off. */
  const STALE_MS = 60000;
  let S = W[SLOT];
  let snap = !!arg.snap || typeof arg.ack !== 'number';
  let rival = false;
  {
    const now = Date.now();
    let reg = W.__tetherDomOwners;
    if (!reg || typeof reg !== 'object') reg = W.__tetherDomOwners = {};
    reg[SLOT] = now;
    for (const k of Object.keys(reg)) {
      if (k === SLOT) continue;
      const at = Number(reg[k]) || 0;
      if (now - at < RIVAL_MS) rival = true;
      else if (now - at > STALE_MS) {
        const o = W[k];
        try {
          o?.mo?.disconnect();
          o?.d?.removeEventListener('scroll', o.onScroll, true);
          for (const r of o?.shadows ?? []) r.removeEventListener('scroll', o.onScroll, true);
          for (const d of o?.fdocs ?? []) d.removeEventListener('scroll', o.onScroll, true);
        } catch {}
        try {
          W[k] = undefined;
        } catch {}
        delete reg[k];
      }
    }
  }
  if (!S || S.v !== STATE || S.d !== document) {
    try {
      S?.mo?.disconnect();
      S?.d?.removeEventListener('scroll', S.onScroll, true);
      for (const d of S?.fdocs ?? []) d.removeEventListener('scroll', S.onScroll, true);
    } catch {}
    S = W[SLOT] = {
      v: STATE,
      d: document,
      doc: (Math.random() * 2 ** 31) | 0,
      ids: new WeakMap(),
      sent: new WeakMap(),
      removed: new WeakSet(),
      next: 1,
      gen: 0,
      rev: 0,
      kids: new Set(),
      attrs: new Map(),
      texts: new Set(),
      styles: new Set(),
      shadows: new Set(),
      hosts: new Set(),
      hidden: new WeakMap(),
      sig: new WeakMap(),
      adopted: '',
      scroll: null,
      mo: null,
      // Phase 2: id -> WeakRef(element or shadow root) for taps and scrolls (rebuilt by each snapshot).
      byId: new Map(),
      pruneAt: 20000,
      // Elements that scrolled (listener) or were scrolled at a snapshot, and what the phone has.
      scrollers: new Set(),
      spos: new WeakMap(),
      // Form state the phone has (a signature per control) and the element it shows focused.
      props: new WeakMap(),
      focus: null,
      // Elements sent with data-tether-hidden because the laptop does not display them.
      marked: new Set(),
      // Frames (F1): host -> the document sent as its #doc, and back; documents observed and their
      // window scroll as sent; hosts sent as placeholders (another origin); the no-scrollbar sheets.
      frames: new Map(),
      docHost: new WeakMap(),
      fdocs: new Set(),
      fscroll: new WeakMap(),
      xhosts: new Set(),
      bars: new Set(),
      // Pictures (F2): canvases and videos sent as placeholders, and per element what was sent.
      media: new Set(),
      pics: new WeakMap(),
      picGen: 0,
      rr: 0,
      hc: null,
      enc: null,
    };
    S.onScroll = (e: any) => {
      const t = e.target;
      const od = t?.ownerDocument;
      if (t?.nodeType === 1 && t !== od?.documentElement && t !== od?.scrollingElement && S.scrollers.size < 2000) S.scrollers.add(t);
    };
    try {
      document.addEventListener('scroll', S.onScroll, { capture: true, passive: true });
    } catch {}
    S.onRecs = (recs: any[]) => {
      for (const r of recs) {
        if (r.type === 'childList') {
          S.kids.add(r.target);
          // Mutations inside a detached subtree are not observed: a node that comes back is sent again.
          for (const n of r.removedNodes) S.removed.add(n);
        } else if (r.type === 'attributes') {
          let set = S.attrs.get(r.target);
          if (!set) S.attrs.set(r.target, (set = new Set()));
          set.add(r.attributeName);
        } else S.texts.add(r.target);
      }
    };
    S.mo = new MutationObserver(S.onRecs);
    S.mo.observe(document, OBSERVE);
    snap = true;
  }
  // Records queued since the last microtask have not reached the callback yet.
  S.onRecs(S.mo.takeRecords());
  // The laptop draws classic scrollbars (15 px each) where the phone's overlay ones take no room. JS
  // that measures the page (a virtual list placing its rows) would then lay out for another width
  // than the phone shows: while mirroring, the laptop draws none. This sheet is not mirrored. Each
  // frame document gets one made in its own realm (a sheet cannot be adopted across documents).
  const noBars = (d: any, v: any) => {
    try {
      let bars = v.__tetherNoScrollbars;
      if (!bars) {
        bars = v.__tetherNoScrollbars = new v.CSSStyleSheet();
        bars.replaceSync('*{scrollbar-width:none!important}');
      }
      S.bars.add(bars);
      if (!d.adoptedStyleSheets.includes(bars)) d.adoptedStyleSheets = [...d.adoptedStyleSheets, bars];
    } catch {}
  };
  noBars(document, W);
  const ownSheet = (sh: any): boolean => sh === W.__tetherNoScrollbars || S.bars.has(sh);
  /** The window an element's styles are computed in (the top one for the top document). */
  const viewOf = (el: any): any => {
    const d = el.ownerDocument;
    return d && d !== document ? (d.defaultView ?? W) : W;
  };
  /** The document of a frame element when this realm may read it (same origin), else null. */
  const frameDoc = (el: any): any => {
    try {
      const d = el.contentDocument;
      return d && d.nodeType === 9 ? d : null;
    } catch {
      return null;
    }
  };
  /** How many frames deep a document is (0: this window's document). */
  const depthOf = (d: any): number => {
    let k = 0;
    try {
      for (let w = d?.defaultView; w && w.frameElement && k < 8; w = w.frameElement.ownerDocument?.defaultView) k++;
    } catch {}
    return k;
  };
  /** A document whose nodes the phone shows now: this one, or a frame document still in its host. */
  const docLive = (d: any, k = 0): boolean => {
    if (d === document) return true;
    const h = S.docHost.get(d);
    return !!h && k < 8 && S.frames.get(h) === d && h.isConnected && frameDoc(h) === d && docLive(h.ownerDocument, k + 1);
  };

  const gen = ++S.gen;
  /** B-022: the focused element serialised (p.focus) in this take, if any. */
  let serFocus: any = null;
  const idOf = (n: any): number => {
    let i = S.ids.get(n);
    if (!i) S.ids.set(n, (i = S.next++));
    return i;
  };
  /** An element or shadow root a tap or scroll may name later. */
  const reg = (n: any): number => {
    const i = idOf(n);
    S.byId.set(i, new WeakRef(n));
    return i;
  };
  /** Sent in an earlier take and not detached since (the phone has it as it is). */
  const has = (n: any): boolean => {
    const g = S.sent.get(n);
    return g !== undefined && g < gen && !S.removed.has(n);
  };
  /** Sent in this take or an earlier one, and not detached since. */
  const known = (n: any): boolean => S.sent.get(n) !== undefined && !S.removed.has(n);
  const connected = (n: any): boolean => {
    if (n.nodeType === 9) return docLive(n);
    const x = n.nodeType === 11 ? n.host : n;
    if (!x?.isConnected) return false;
    const d = x.ownerDocument;
    return !d || d === document || docLive(d);
  };
  const nameOf = (el: any): string => {
    const ln = String(el.localName);
    if (el.namespaceURI === SVG_NS) return 'svg:' + ln;
    if (el.namespaceURI === MATH_NS) return 'math:' + ln;
    return ln.toLowerCase();
  };
  const hidden = (el: any): boolean => el.localName === 'input' && String(el.type).toLowerCase() === 'hidden';
  const EXT = /(?:chrome|moz|safari-web)-extension:\/\//i;
  /** Extension UI: an element pointing at an extension URL, or a shadow root styled from one. */
  const extension = (el: any): boolean => {
    for (const at of el.attributes) if (EXT.test(at.value)) return true;
    const sr = el.shadowRoot;
    if (!sr) return false;
    try {
      for (const x of sr.querySelectorAll('link[href], style')) if (EXT.test(x.localName === 'link' ? x.getAttribute('href') : x.textContent)) return true;
      for (const sh of sr.adoptedStyleSheets ?? []) {
        let n = 0;
        for (const r of sh.cssRules) {
          if (EXT.test(r.cssText)) return true;
          if (++n > 50) break;
        }
      }
    } catch {}
    return false;
  };
  const TOP_SKIP = new Set(['head', 'body', 'style', 'link', 'meta', 'title', 'base']);
  const HTML_NS = 'http://www.w3.org/1999/xhtml';
  /** Never displayed, or not meaningfully: no point in asking. */
  const NO_MARK = new Set(['head', 'style', 'link', 'meta', 'title', 'base', 'option', 'optgroup', 'source', 'track', 'area', 'param', 'br', 'wbr', 'datalist']);
  const MAX_MARKED = 5000;
  /**
   * An HTML element the laptop does not display. Browsers hide ads with CSS the page cannot read
   * (Aside's own ad blocking, extensions): X keeps a promoted row in its list with display:none and
   * places the next rows as if it took no room, so the mirror must not show it either. Elements the
   * page hides itself are marked too, which changes nothing (the mirror hides them the same way).
   * SVG is left alone: display:none on a <symbol> or a gradient would break what refers to it.
   */
  const laptopHidden = (el: any): boolean => {
    if (el.namespaceURI !== HTML_NS || NO_MARK.has(String(el.localName).toLowerCase())) return false;
    try {
      return viewOf(el).getComputedStyle(el).display === 'none';
    } catch {
      return false;
    }
  };
  /** A child of <html> or <body> the laptop does not display (also when an extension's CSS hides it). */
  const topHidden = (el: any): boolean | null => {
    const p = el.parentNode;
    const d = el.ownerDocument ?? document;
    if ((p !== d.body && p !== d.documentElement) || TOP_SKIP.has(String(el.localName).toLowerCase())) return null;
    try {
      return viewOf(el).getComputedStyle(el).display === 'none';
    } catch {
      return false;
    }
  };
  const secret = (el: any): boolean => el.localName === 'input' && String(el.type).toLowerCase() === 'password';
  /** The focused element, inside open shadow roots and readable frames too; null when nothing (or a body) has focus. */
  const deepActive = (): any => {
    let a = document.activeElement;
    for (let k = 0; a && k < 32; k++) {
      if (a.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
      else if (FRAME.has(String(a.localName).toLowerCase()) && frameDoc(a)?.activeElement) a = frameDoc(a).activeElement;
      else break;
    }
    const d = a?.ownerDocument ?? document;
    return a && a !== d.body && a !== d.documentElement ? a : null;
  };
  const active = deepActive();
  /** Form state of a control, without focus (never a password's value). */
  const formProps = (el: any): any => {
    const ln = String(el.localName).toLowerCase();
    if (ln === 'select') {
      const sel: number[] = [];
      const opts = el.options ?? [];
      for (let k = 0; k < opts.length && sel.length < 64; k++) if (opts[k].selected) sel.push(k);
      return { selected: sel };
    }
    const type = String(el.type).toLowerCase();
    if (ln === 'input' && (type === 'checkbox' || type === 'radio')) return { checked: !!el.checked };
    if (secret(el)) return {};
    // A button-type input's empty value is the browser's own label ("Submit"): an empty value would blank it.
    const value = String(el.value ?? '');
    if (ln === 'input' && !value && (type === 'submit' || type === 'reset' || type === 'button')) return {};
    return { value };
  };
  const SCROLL_SKIP = (el: any) => el === (el.ownerDocument ?? document).documentElement || el === (el.ownerDocument ?? document).scrollingElement;
  /** Element scroll positions found while serialising (a snapshot's `scrolls`, or ops after a patch's kids). */
  const scrolled: any[] = [];
  const noteScroll = (el: any, i: number) => {
    if (!el.firstElementChild || SCROLL_SKIP(el)) return;
    const x = Math.round(el.scrollLeft || 0);
    const y = Math.round(el.scrollTop || 0);
    if (!x && !y && !S.scrollers.has(el)) return;
    S.scrollers.add(el);
    S.spos.set(el, x + ',' + y);
    if (x || y) scrolled.push({ i, x, y });
  };
  const sheetText = (sheet: any): string | null => {
    try {
      let s = '';
      for (const r of sheet.cssRules) s += r.cssText + '\n';
      return s;
    } catch {
      return null; // a cross-origin sheet: its rules cannot be read
    }
  };
  const ruleCount = (sheet: any): number => {
    try {
      return sheet.cssRules.length;
    } catch {
      return -1;
    }
  };
  const adoptedOf = (root: any): string[] => {
    const out: string[] = [];
    for (const sh of root.adoptedStyleSheets ?? []) {
      if (ownSheet(sh)) continue;
      const t = sheetText(sh);
      if (t) out.push(t);
    }
    return out;
  };
  const adoptedSig = (root: any): string => {
    let s = '';
    for (const sh of root.adoptedStyleSheets ?? []) if (!ownSheet(sh)) s += ruleCount(sh) + ',';
    return s;
  };
  const styleText = (st: any): string => {
    const t = st.sheet ? sheetText(st.sheet) : null;
    S.sig.set(st, st.sheet ? ruleCount(st.sheet) : -1);
    return t ?? st.textContent ?? '';
  };
  const attrsOf = (el: any): Record<string, string> | undefined => {
    const a: Record<string, string> = {};
    let any = false;
    for (const at of el.attributes) {
      const k = at.name;
      if (/^on/i.test(k) || (k === 'value' && secret(el))) continue;
      a[k] = at.value;
      any = true;
    }
    return any ? a : undefined;
  };

  const serShadow = (sr: any, shown = true): any => {
    S.sent.set(sr, gen);
    S.removed.delete(sr);
    S.shadows.add(sr);
    S.sig.set(sr, adoptedSig(sr));
    try {
      S.mo.observe(sr, OBSERVE);
      // Scroll events do not leave a shadow root.
      sr.addEventListener('scroll', S.onScroll, { capture: true, passive: true });
    } catch {}
    const out: any = { i: reg(sr), n: '#shadow' };
    const css = adoptedOf(sr).join('\n');
    if (css) out.v = css;
    const c = kidsOf(sr, shown);
    if (c.length) out.c = c;
    return out;
  };
  /** `shown`: no ancestor in this serialisation is hidden on the laptop (below one, nothing is asked). */
  const kidsOf = (p: any, shown: boolean): any[] => {
    const c: any[] = [];
    for (let k = p.firstChild; k; k = k.nextSibling) {
      const s = ser(k, shown);
      if (s) c.push(s);
    }
    return c;
  };
  /** Observe a frame document like this one (mutations, element scroll, no scrollbars). */
  const watchDoc = (d: any) => {
    if (S.fdocs.has(d)) return;
    S.fdocs.add(d);
    try {
      S.mo.observe(d, OBSERVE);
      d.addEventListener('scroll', S.onScroll, { capture: true, passive: true });
    } catch {}
    if (d.defaultView) noBars(d, d.defaultView);
  };
  const unwatchDoc = (d: any) => {
    S.fdocs.delete(d);
    try {
      d.removeEventListener('scroll', S.onScroll, true);
    } catch {}
  };
  /** The window scroll of a frame document as `x,y`. */
  const winScroll = (d: any): { x: number; y: number } => {
    const v = d.defaultView;
    return { x: Math.round(v?.scrollX || 0), y: Math.round(v?.scrollY || 0) };
  };
  /** A frame's document as its host's only child. */
  const serDoc = (host: any, d: any, shown: boolean): any => {
    S.sent.set(d, gen);
    S.removed.delete(d);
    S.frames.set(host, d);
    S.docHost.set(d, host);
    watchDoc(d);
    S.sig.set(d, adoptedSig(d));
    const out: any = { i: reg(d), n: '#doc', u: String(d.URL ?? ''), b: String(d.baseURI ?? '') };
    const css = adoptedOf(d).join('\n');
    if (css) out.v = css;
    const de = d.documentElement;
    const r = de ? ser(de, shown) : null;
    if (r) out.c = [r];
    const ws = winScroll(d);
    S.fscroll.set(d, ws.x + ',' + ws.y);
    if (ws.x || ws.y) scrolled.push({ i: out.i, ...ws });
    return out;
  };
  /** A frame whose document may go along (readable, and within the count and depth limits). */
  const inlineDoc = (host: any): any => {
    const d = frameDoc(host);
    if (!d || (!S.frames.has(host) && S.frames.size >= MAX_FRAMES) || depthOf(host.ownerDocument) >= MAX_DEPTH) return null;
    return d;
  };
  const ser = (n: any, shown = true): any => {
    if (n.nodeType === 3 || n.nodeType === 4) {
      S.sent.set(n, gen);
      S.removed.delete(n);
      return { i: idOf(n), n: '#t', v: n.data };
    }
    if (n.nodeType !== 1) return null;
    const ln = String(n.localName).toLowerCase();
    if (SKIP.has(ln) || hidden(n) || extension(n)) return null;
    S.sent.set(n, gen);
    S.removed.delete(n);
    const out: any = { i: reg(n), n: nameOf(n) };
    const a = attrsOf(n);
    if (a) out.a = a;
    const off = topHidden(n);
    let hiddenHere = false;
    if (off !== null) {
      S.hidden.set(n, off);
      if (off) out.a = { ...out.a, 'data-tether-hidden': '' };
      hiddenHere = off;
    } else if (shown && S.marked.size < MAX_MARKED && laptopHidden(n)) {
      S.marked.add(n);
      out.a = { ...out.a, 'data-tether-hidden': '' };
      hiddenHere = true;
    }
    if (FRAME.has(ln)) {
      const d = inlineDoc(n);
      if (d) {
        out.c = [serDoc(n, d, shown && !hiddenHere)];
        return out;
      }
      // Another origin: a placeholder, which a child helper's take may fill (fh).
      if (S.xhosts.size < 64) S.xhosts.add(n);
    }
    if (BOX.has(ln)) {
      const r = n.getBoundingClientRect();
      out.box = [Math.round(r.width), Math.round(r.height)];
      if ((ln === 'canvas' || ln === 'video') && S.media.size < 64) S.media.add(n);
      return out;
    }
    if (ln === 'style') {
      S.styles.add(n);
      out.v = styleText(n);
      return out;
    }
    if (ln === 'input' || ln === 'textarea' || ln === 'select') {
      const fp = formProps(n);
      S.props.set(n, JSON.stringify(fp));
      // B-021: an empty value or selection goes too (else the mirror shows the default attribute or text).
      if (Object.keys(fp).length) out.p = fp;
    }
    if (n === active) {
      out.p = { ...out.p, focus: true };
      // B-022: the focus this take carries in a built node; S.focus (the last take's) moves below.
      serFocus = n;
    }
    const c = kidsOf(n, shown && !hiddenHere);
    if (n.shadowRoot) c.unshift(serShadow(n.shadowRoot, shown && !hiddenHere));
    else if (ln.includes('-') && S.hosts.size < 5000) S.hosts.add(n); // may attach a shadow root when it upgrades
    if (c.length) out.c = c;
    noteScroll(n, out.i);
    return out;
  };

  /** F2: an element's border box in the top viewport (through readable frames), or null. */
  const topRect = (el: any): { x: number; y: number; w: number; h: number } | null => {
    const r = el.getBoundingClientRect();
    let x = r.left;
    let y = r.top;
    try {
      for (let d = el.ownerDocument, k = 0; d && d !== document; k++) {
        const host = k < 8 ? d.defaultView?.frameElement : null;
        if (!host) return null;
        const hr = host.getBoundingClientRect();
        const cs = viewOf(host).getComputedStyle(host);
        x += hr.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
        y += hr.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
        d = host.ownerDocument;
      }
    } catch {
      return null;
    }
    return { x, y, w: r.width, h: r.height };
  };
  /**
   * F2: pictures for the canvas and video placeholders near the viewport (see the header). Returns
   * whether a box needs the viewport screenshot. Budgets keep a take cheap: at most HASHES
   * hashes (NEW_HASHES of them first ones, ~40 ms each) and TAKE_BYTES of JPEG per take, round-robin.
   */
  const pictures = (out: any): boolean => {
    const GAP = 450; // ≤ 2 fps per element (the driver comes back 500 ms after a take with pictures)
    const STILL_BYTES = 96 * 1024;
    const TAKE_BYTES = 256 * 1024;
    const HASHES = 4;
    const NEW_HASHES = 2;
    const REPROBE = 3000; // a `shot` canvas is asked again whether it became readable
    const QUIET = 5000; // unchanged this long: hashed less often
    const LONG = 1024;
    const now = Date.now();
    const vw = W.innerWidth || 0;
    const vh = W.innerHeight || 0;
    const px: any[] = [];
    // What the bridge could not take is sent again, whatever the hash and the gap say.
    for (const id of Array.isArray(arg.pr) ? arg.pr.slice(0, 256) : []) {
      const el = S.byId.get(id)?.deref();
      const st = el && S.pics.get(el);
      if (st) {
        st.gen = -1;
        st.hash = null;
        st.big = 0;
      }
    }
    let bytes = 0;
    let hashes = 0;
    let fresh = 0;
    let shots = false;
    const cands: any[] = [];
    for (const el of S.media) {
      if (!el.isConnected) {
        S.media.delete(el);
        continue;
      }
      if (!known(el) || !connected(el)) continue;
      const r = topRect(el);
      if (!r || r.w < 2 || r.h < 2) continue;
      if (r.y + r.h < -vh || r.y > 2 * vh || r.x + r.w < -vw || r.x > 2 * vw) continue;
      cands.push({ el, r });
    }
    // Round-robin: another start each take when there are more than a take can afford.
    const start = cands.length > HASHES ? S.rr++ % cands.length : 0;
    const ctx2d = (c: any, read: boolean) => c.getContext('2d', read ? { willReadFrequently: true } : undefined);
    /** 'taint' (SecurityError), 'blank' (all transparent: WebGL without preserve, nothing drawn) or a hash. */
    const hashOf = (el: any): number | 'taint' | 'blank' => {
      if (!S.hc) {
        S.hc = document.createElement('canvas');
        S.hc.width = 16;
        S.hc.height = 16;
      }
      const c = ctx2d(S.hc, true);
      c.clearRect(0, 0, 16, 16);
      c.drawImage(el, 0, 0, 16, 16);
      let d: any;
      try {
        d = c.getImageData(0, 0, 16, 16).data;
      } catch {
        // Drawing a tainted source taints the hash canvas for good: the next one gets a new one.
        S.hc = null;
        return 'taint';
      }
      let h = 0;
      let alpha = 0;
      for (let k = 0; k < d.length; k++) {
        h = (Math.imul(h, 31) + d[k]) | 0;
        if ((k & 3) === 3) alpha += d[k];
      }
      return alpha ? h : 'blank';
    };
    /** The colour behind a transparent canvas (JPEG has no alpha). */
    const bgOf = (el: any): string => {
      try {
        for (let n = el.parentElement, k = 0; n && k < 32; n = n.parentElement, k++) {
          const c = String(viewOf(n).getComputedStyle(n).backgroundColor || '');
          if (c && c !== 'transparent' && !/^rgba\(.*,\s*0\)$/.test(c)) return c;
        }
      } catch {}
      return '#fff';
    };
    // C2: as sharp as the phone shows it (its dpr), within LONG px and STILL_BYTES.
    const dpr = typeof arg.dpr === 'number' && arg.dpr >= 1 && arg.dpr <= 3 ? arg.dpr : 2;
    /** A JPEG data URL of el's pixels, scaled to at most dpr times its box and LONG px; null when too big. */
    const encode = (el: any, sw: number, sh: number, r: any, st: any): string | null => {
      if (!S.enc) S.enc = document.createElement('canvas');
      for (const [q, f] of [[0.8, 1], [0.6, 0.8], [0.45, 0.6]] as [number, number][]) {
        const s = Math.min(1, (dpr * r.w) / sw, (dpr * r.h) / sh, LONG / Math.max(sw, sh)) * f;
        const w = Math.max(1, Math.round(sw * s));
        const h = Math.max(1, Math.round(sh * s));
        if (S.enc.width !== w) S.enc.width = w;
        if (S.enc.height !== h) S.enc.height = h;
        const c = ctx2d(S.enc, false);
        c.fillStyle = st.bg ?? (st.bg = bgOf(el));
        c.fillRect(0, 0, w, h);
        c.drawImage(el, 0, 0, w, h);
        let d: string;
        try {
          d = S.enc.toDataURL('image/jpeg', q);
        } catch (e) {
          S.enc = null; // tainted for good (a cross-origin video): a new one next time
          throw e;
        }
        if (((d.length - 23) * 3) / 4 <= STILL_BYTES) return d;
      }
      return null;
    };
    const visible = (r: any) => {
      const iw = Math.min(r.x + r.w, vw) - Math.max(r.x, 0);
      const ih = Math.min(r.y + r.h, vh) - Math.max(r.y, 0);
      return iw > 0 && ih > 0 && iw * ih >= 0.3 * Math.min(r.w * r.h, vw * vh);
    };
    // H4: a frame the bridge does not mirror would be blank: a crop of the viewport shot while it is in view.
    if (!arg.child && Array.isArray(arg.xf) && arg.xf.length) {
      const want = new Set(arg.xf.slice(0, 64));
      for (const h of S.xhosts) {
        if (!h.isConnected || !known(h) || !connected(h) || !want.has(idOf(h))) continue;
        const r = topRect(h);
        if (!r || r.w < 2 || r.h < 2 || !visible(r)) continue;
        px.push({ i: idOf(h), r: [Math.round(r.x), Math.round(r.y), Math.round(r.w), Math.round(r.h)] });
        shots = true;
      }
    }
    for (let k = 0; k < cands.length; k++) {
      const { el, r } = cands[(start + k) % cands.length];
      let st = S.pics.get(el);
      if (!st) S.pics.set(el, (st = { mode: null, taint: false, hash: null, at: 0, hashAt: 0, changedAt: now, probeAt: 0, t: -1, gen: -1, w: 0, h: 0, big: 0, bg: null }));
      const resend = st.gen !== S.picGen || Math.round(r.w) !== st.w || Math.round(r.h) !== st.h;
      const shot = () => {
        // The bridge crops a viewport screenshot (Aside's clip screenshots are wrong). A frame helper
        // names the box in its own viewport: the bridge moves it by the frame's offset (`fr` of the
        // helper that sent the frame's placeholder) and keeps it only while it shows in the top one.
        if (visible(r)) {
          px.push({ i: idOf(el), r: [Math.round(r.x), Math.round(r.y), Math.round(r.w), Math.round(r.h)] });
          shots = true;
        }
      };
      if (now < st.big) continue;
      const video = String(el.localName).toLowerCase() === 'video';
      // Tainted stays tainted (a canvas's origin-clean flag never comes back); blank may get drawn on.
      if (st.mode === 'shot' && (video || st.taint || now - st.probeAt < REPROBE)) {
        shot();
        continue;
      }
      if (!resend && now - st.at < GAP) continue;
      let sw: number;
      let sh: number;
      if (video) {
        if (!(el.readyState >= 2) || !(el.videoWidth > 0)) continue;
        // Playing on, or seeked while paused; else the still the phone has is right.
        if (!resend && el.currentTime === st.t) continue;
        sw = el.videoWidth;
        sh = el.videoHeight;
      } else {
        sw = el.width;
        sh = el.height;
        if (!(sw > 0 && sh > 0)) continue;
        if (!resend && now - st.changedAt > QUIET && now - st.hashAt < 4 * GAP) continue;
        if (hashes >= HASHES || (st.hash === null && fresh >= NEW_HASHES)) continue;
        hashes++;
        if (st.hash === null) fresh++;
        st.hashAt = now;
        let h: number | 'taint' | 'blank';
        try {
          h = hashOf(el);
        } catch {
          continue; // drawImage refused this one (a size it cannot draw): try it again later
        }
        st.probeAt = now;
        if (h === 'taint' || h === 'blank') {
          st.mode = 'shot';
          st.taint = h === 'taint';
          shot();
          continue;
        }
        st.mode = 'pic';
        if (h !== st.hash) st.changedAt = now;
        if (!resend && h === st.hash) continue;
        st.hash = h;
      }
      if (bytes >= TAKE_BYTES) {
        if (!video) st.hash = null; // not sent: next take
        continue;
      }
      let d: string | null;
      try {
        d = encode(el, sw, sh, r, st);
      } catch {
        st.mode = 'shot';
        shot();
        continue;
      }
      if (!d) {
        st.big = now + 5000;
        st.hash = null;
        continue;
      }
      const n = ((d.length - 23) * 3) / 4;
      if (bytes + n > TAKE_BYTES && bytes > 0) {
        if (!video) st.hash = null;
        continue;
      }
      bytes += n;
      st.mode = 'pic';
      st.at = now;
      st.t = video ? el.currentTime : -1;
      st.gen = S.picGen;
      st.w = Math.round(r.w);
      st.h = Math.round(r.h);
      px.push({ i: idOf(el), d, w: st.w, h: st.h });
    }
    if (px.length) out.px = px;
    return shots;
  };

  const scroll = { x: Math.round(W.scrollX), y: Math.round(W.scrollY) };
  const clearDirty = () => {
    S.kids.clear();
    S.attrs.clear();
    S.texts.clear();
  };
  /** F1: what goes with every result: the placeholders of other-origin frames by window path, and in a child its own path. */
  const extra = (out: any): string => {
    const fh: Record<string, number> = {};
    let any = false;
    const fz: string[] = [];
    const shown: any[] = [];
    for (const h of S.xhosts) {
      if (!h.isConnected) S.xhosts.delete(h);
      else if (known(h) && connected(h)) {
        const p = pathOf(h.contentWindow);
        if (p) {
          fh[p] = idOf(h);
          shown.push(h);
          any = true;
          // Not displayed on the laptop (a display:none ancestor, or no size): nothing of it shows
          // on the phone either, so the driver leaves that frame alone until it is displayed. A
          // hidden frame taken every 120 ms never idles: a preloaded Outlook calendar in Teams
          // redraws its "now" line at each take (2026-12-06).
          try {
            const r = h.getBoundingClientRect();
            if (!h.getClientRects().length || (r.width < 1 && r.height < 1)) {
              fz.push(p);
              shown.pop();
            }
          } catch {}
        }
      }
    }
    if (any) out.fh = fh;
    if (fz.length) out.fz = fz;
    // P-html-framecanvas: where those frames show their documents (content box, this viewport), so
    // the bridge can place a crop of the viewport shot for an unreadable canvas inside one.
    if (any && arg.pics !== false) {
      const fr: Record<number, number[]> = {};
      let n = 0;
      for (const h of shown) {
        if (n >= 64) break;
        let r: any = null;
        try {
          r = topRect(h);
        } catch {}
        if (!r || r.w < 2 || r.h < 2) continue;
        let bl = 0, bt = 0, br = 0, bb = 0;
        try {
          const cs = viewOf(h).getComputedStyle(h);
          bl = (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
          bt = (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
          br = (parseFloat(cs.borderRightWidth) || 0) + (parseFloat(cs.paddingRight) || 0);
          bb = (parseFloat(cs.borderBottomWidth) || 0) + (parseFloat(cs.paddingBottom) || 0);
        } catch {}
        fr[idOf(h)] = [Math.round(r.x + bl), Math.round(r.y + bt), Math.round(Math.max(0, r.w - bl - br)), Math.round(Math.max(0, r.h - bt - bb))];
        n++;
      }
      if (n) out.fr = fr;
    }
    if (rival) out.rv = 1;
    if (arg.child) {
      out.path = pathOf(W);
      out.di = idOf(document);
    }
    let shots = false;
    const pics = arg.pics !== false && (S.media.size > 0 || (!arg.child && Array.isArray(arg.xf) && arg.xf.length > 0 && S.xhosts.size > 0));
    if (pics) {
      try {
        shots = pictures(out);
      } catch {}
    }
    // A page with canvases or videos always says (TETHER_DOM_STATS compares takes with and without pictures).
    if (out.k !== 'none' || S.media.size) out.ms = Math.round(performance.now() - t0);
    // Last, so that the REPL can tell without parsing (`endsWith`).
    if (shots) {
      out.sv = [Math.round(W.innerWidth), Math.round(W.innerHeight)];
      out.ws = 1;
    }
    return JSON.stringify(out);
  };

  // The document element itself was replaced: no parent the phone has can carry that.
  const rootGone = S.kids.has(document) || !has(document.documentElement);
  if (snap || arg.ack !== S.rev || (typeof arg.doc === 'number' && arg.doc !== S.doc) || rootGone) {
    clearDirty();
    S.removed = new WeakSet();
    S.styles.clear();
    // Roots still on the page get the listener back when the snapshot walks them.
    for (const sr of S.shadows) {
      try {
        sr.removeEventListener('scroll', S.onScroll, true);
      } catch {}
    }
    S.shadows.clear();
    S.hosts.clear();
    // Frame documents get their observer and listener back when the snapshot walks them (a frame
    // gone since then is no longer observed: an observer cannot drop a single target).
    if (S.fdocs.size) {
      for (const d of [...S.fdocs]) unwatchDoc(d);
      try {
        S.mo.disconnect();
        S.mo.observe(document, OBSERVE);
      } catch {}
    }
    S.frames.clear();
    S.xhosts.clear();
    // The phone builds every placeholder again: every picture goes again (as the budget allows).
    S.media.clear();
    S.picGen++;
    S.rev++;
    S.scroll = scroll;
    S.byId = new Map();
    S.focus = null;
    S.marked = new Set();
    const root = ser(document.documentElement);
    S.focus = serFocus;
    S.adopted = adoptedSig(document);
    const styles = adoptedOf(document);
    const out: any = { k: 'snap', doc: S.doc, rev: S.rev, url: location.href, base: document.baseURI, root, styles, scroll };
    if (scrolled.length) out.scrolls = scrolled;
    return extra(out);
  }
  // Ids of nodes that left the page pile up between snapshots: drop the dead ones now and then.
  if (S.byId.size > S.pruneAt) {
    for (const [k, w] of S.byId) {
      const n = w.deref();
      if (!n || !connected(n)) S.byId.delete(k);
    }
    S.pruneAt = Math.max(20000, S.byId.size * 2);
  }

  const ops: any[] = [];
  const kidsOp = (p: any) => {
    const ids: number[] = [];
    const add: any[] = [];
    if (p.nodeType === 1 && p.shadowRoot && !extension(p)) {
      const sr = p.shadowRoot;
      if (has(sr)) ids.push(idOf(sr));
      else {
        ids.push(idOf(sr));
        add.push(serShadow(sr));
      }
    }
    const shown = !S.marked.has(p);
    for (let k = p.firstChild; k; k = k.nextSibling) {
      if (has(k)) ids.push(idOf(k));
      else {
        const s = ser(k, shown);
        if (!s) continue;
        ids.push(s.i);
        add.push(s);
      }
    }
    ops.push(add.length ? { o: 'kids', i: idOf(p), ids, add } : { o: 'kids', i: idOf(p), ids });
    // B-059: new options arrive with their default (attribute) selection, and an unchanged index list
    // would skip the select below: forget what was sent so its live selection follows this op.
    if (p.nodeType === 1) {
      const ln = String(p.localName).toLowerCase();
      const sel = ln === 'select' ? p : ln === 'optgroup' && p.parentNode?.localName?.toLowerCase() === 'select' ? p.parentNode : null;
      if (sel) S.props.delete(sel);
    }
  };
  const cssOp = (st: any) => ops.push({ o: 'css', i: idOf(st), v: styleText(st) });
  /** A frame host's #doc again: another document loaded in it (or its document element was replaced). */
  const frameKids = (host: any) => {
    const prev = S.frames.get(host);
    if (prev) {
      S.frames.delete(host);
      unwatchDoc(prev);
    }
    const d = inlineDoc(host);
    if (d) {
      const s = serDoc(host, d, !S.marked.has(host));
      ops.push({ o: 'kids', i: idOf(host), ids: [s.i], add: [s] });
    } else {
      if (S.xhosts.size < 64) S.xhosts.add(host);
      ops.push({ o: 'kids', i: idOf(host), ids: [] });
    }
  };
  // Frames that navigated since the last take (no mutation record for that).
  for (const [host, d] of S.frames) {
    if (!host.isConnected) {
      S.frames.delete(host);
      unwatchDoc(d);
    } else if (has(host) && connected(host) && frameDoc(host) !== d) frameKids(host);
  }

  for (const p of S.kids) {
    if (p.nodeType === 9) {
      // A frame document's own children changed (its document element was replaced).
      const host = p !== document ? S.docHost.get(p) : null;
      if (host && connected(p) && has(host)) frameKids(host);
      continue;
    }
    if (!connected(p) || !has(p)) continue;
    if (p.nodeType === 1) {
      const ln = String(p.localName).toLowerCase();
      if (ln === 'style') {
        cssOp(p);
        continue;
      }
      if (BOX.has(ln)) continue;
    }
    kidsOp(p);
  }
  // Custom elements that attached a shadow root after they were sent (no mutation record for that).
  for (const h of S.hosts) {
    if (!h.isConnected) S.hosts.delete(h);
    else if (h.shadowRoot) {
      S.hosts.delete(h);
      if (has(h) && !extension(h)) kidsOp(h);
    }
  }
  // Children of <html> and <body> shown or hidden on the laptop since the last take.
  for (const parent of [document.documentElement, document.body]) {
    if (!parent) continue;
    for (let el = parent.firstElementChild; el; el = el.nextElementSibling) {
      if (!has(el)) continue;
      const off = topHidden(el);
      if (off === null || off === !!S.hidden.get(el)) continue;
      S.hidden.set(el, off);
      ops.push({ o: 'attr', i: idOf(el), k: 'data-tether-hidden', v: off ? '' : null });
    }
  }
  // Marked elements the laptop shows again (a menu the page opens by a class on an ancestor).
  for (const el of S.marked) {
    if (!el.isConnected) S.marked.delete(el);
    else if (has(el) && !laptopHidden(el)) {
      S.marked.delete(el);
      ops.push({ o: 'attr', i: idOf(el), k: 'data-tether-hidden', v: null });
    }
  }
  // Elements whose attributes or content changed may be hidden now: an ad row whose label rendered
  // after the row (a :has() rule), so the parents of new content and a few of their ancestors too.
  const recheck = new Set<any>();
  for (const el of S.attrs.keys()) recheck.add(el);
  for (const p of S.kids) for (let n = p, k = 0; n && n.nodeType === 1 && k < 4; n = n.parentNode, k++) recheck.add(n);
  for (const el of recheck) {
    if (el.nodeType !== 1 || S.marked.has(el) || S.marked.size >= MAX_MARKED || !connected(el) || !has(el) || topHidden(el) !== null) continue;
    if (laptopHidden(el)) {
      S.marked.add(el);
      ops.push({ o: 'attr', i: idOf(el), k: 'data-tether-hidden', v: '' });
    }
  }
  for (const [el, names] of S.attrs) {
    if (!connected(el) || !has(el)) continue;
    for (const k of names) {
      if (/^on/i.test(k) || (k === 'value' && secret(el))) continue;
      ops.push({ o: 'attr', i: idOf(el), k, v: el.getAttribute(k) });
    }
  }
  for (const t of S.texts) {
    if (!connected(t) || !has(t)) continue;
    const st = t.parentNode;
    if (st?.nodeType === 1 && String(st.localName).toLowerCase() === 'style') {
      if (has(st)) cssOp(st);
    } else ops.push({ o: 'text', i: idOf(t), v: t.data });
  }
  // CSSOM-only changes (insertRule, adoptedStyleSheets) fire no mutations: compare rule counts.
  for (const st of S.styles) {
    if (!st.isConnected) S.styles.delete(st);
    else if (has(st) && connected(st) && st.sheet && ruleCount(st.sheet) !== S.sig.get(st)) cssOp(st);
  }
  for (const sr of S.shadows) {
    if (!connected(sr)) {
      S.shadows.delete(sr);
      try {
        sr.removeEventListener('scroll', S.onScroll, true);
      } catch {}
    } else if (has(sr)) {
      const sig = adoptedSig(sr);
      if (sig !== S.sig.get(sr)) {
        S.sig.set(sr, sig);
        ops.push({ o: 'css', i: idOf(sr), v: adoptedOf(sr).join('\n') });
      }
    }
  }
  const docSig = adoptedSig(document);
  if (docSig !== S.adopted) {
    S.adopted = docSig;
    ops.push({ o: 'styles', v: adoptedOf(document) });
  }
  // A frame document's adopted styles travel as its #doc's CSS.
  const liveDocs: any[] = [];
  for (const d of S.fdocs) {
    if (!has(d) || !connected(d)) continue;
    liveDocs.push(d);
    const sig = adoptedSig(d);
    if (sig !== S.sig.get(d)) {
      S.sig.set(d, sig);
      ops.push({ o: 'css', i: idOf(d), v: adoptedOf(d).join('\n') });
    }
  }
  clearDirty();
  // Form state has no mutation records (typing, a click on a checkbox, a script setting .value):
  // compare every control the phone has with what it was sent.
  const roots: any[] = [document, ...liveDocs];
  for (const sr of S.shadows) roots.push(sr);
  let seen = 0;
  for (const r of roots) {
    let list: any;
    try {
      list = r.querySelectorAll('input, textarea, select');
    } catch {
      continue;
    }
    for (const el of list) {
      if (++seen > 3000) break;
      if (!known(el)) continue;
      const fp = formProps(el);
      const sig = JSON.stringify(fp);
      if (sig === S.props.get(el)) continue;
      S.props.set(el, sig);
      ops.push({ o: 'prop', i: idOf(el), p: fp });
    }
  }
  // Focus moved on the laptop (a tap, Tab, the page itself).
  const f = active && known(active) ? active : null;
  if (f !== S.focus) {
    if (S.focus && known(S.focus) && connected(S.focus)) ops.push({ o: 'prop', i: idOf(S.focus), p: { focus: false } });
    // Built in this take (a kids op) with its focus already: no second true.
    if (f && f !== serFocus) ops.push({ o: 'prop', i: idOf(f), p: { focus: true } });
    S.focus = f;
  }
  const moved = !S.scroll || S.scroll.x !== scroll.x || S.scroll.y !== scroll.y;
  S.scroll = scroll;
  if (moved) ops.push({ o: 'scroll', i: 0, x: scroll.x, y: scroll.y });
  // Frame windows (their #doc id).
  for (const d of liveDocs) {
    const ws = winScroll(d);
    const key = ws.x + ',' + ws.y;
    if (S.fscroll.get(d) === key) continue;
    S.fscroll.set(d, key);
    ops.push({ o: 'scroll', i: idOf(d), ...ws });
  }
  // Element scroll: subtrees sent in this take, then every element known to scroll.
  for (const sc of scrolled) ops.push({ o: 'scroll', i: sc.i, x: sc.x, y: sc.y });
  for (const el of S.scrollers) {
    if (!el.isConnected) {
      S.scrollers.delete(el);
      continue;
    }
    if (!has(el) || !connected(el)) continue;
    const x = Math.round(el.scrollLeft || 0);
    const y = Math.round(el.scrollTop || 0);
    const key = x + ',' + y;
    if (S.spos.get(el) === key) continue;
    S.spos.set(el, key);
    ops.push({ o: 'scroll', i: idOf(el), x, y });
  }
  if (!ops.length) return extra({ k: 'none', doc: S.doc, rev: S.rev });
  S.rev++;
  return extra({ k: 'patch', doc: S.doc, rev: S.rev, url: location.href, base: document.baseURI, ops });
}

export interface DomTapArg {
  doc: number;
  /** The bridge whose helper state names the ids (DomTakeArg.owner). */
  owner?: string;
  node: number;
  /** Where on the node, as fractions of its box (0..1). */
  fx: number;
  fy: number;
  /** The node's text as the phone shows it (protocol `domTextKey`); missing: not checked. */
  text?: string;
  /**
   * F1: the node is the host of a frame of another origin, and the click goes to this point of
   * that frame's document (CSS px, its own viewport). fx, fy and text are not used then.
   */
  at?: { x: number; y: number };
}

/** Where to click (viewport CSS px), or why not. */
export type DomTapPlace = { ok: true; x: number; y: number } | { ok: false; why: 'stale' | 'gone' | 'changed' | 'covered'; by?: string };

/**
 * HTML mode is over for this page: give it back as it was (in the page, self-contained like the
 * take). The observer and the capture scroll listeners (document and shadow roots) come off, the
 * dirty sets are emptied, the state is dropped and the scrollbar sheet is taken out of
 * `adoptedStyleSheets` (the site's own sheets stay). Safe to call twice or on a page that was never
 * mirrored; the next take starts over with a new `doc` id and a snapshot. Only this bridge's state
 * (`owner`) goes; the scrollbar sheet stays while another bridge still mirrors the page.
 */
export function tetherDomRelease(arg?: { owner?: string }): boolean {
  const W = window;
  const SLOT = typeof arg?.owner === 'string' && /^[\w-]{1,40}$/.test(arg.owner) ? `__tetherDom:${arg.owner}` : '__tetherDom';
  const S = W[SLOT];
  if (S) {
    try {
      S.mo?.disconnect();
    } catch {}
    try {
      S.d?.removeEventListener('scroll', S.onScroll, true);
      for (const sr of S.shadows ?? []) sr.removeEventListener('scroll', S.onScroll, true);
    } catch {}
    // Frame documents (F1): their listener and their own no-scrollbar sheet.
    for (const d of S.fdocs ?? []) {
      try {
        d.removeEventListener('scroll', S.onScroll, true);
        const bars = d.defaultView?.__tetherNoScrollbars;
        if (bars && d.adoptedStyleSheets.includes(bars)) d.adoptedStyleSheets = d.adoptedStyleSheets.filter((x: any) => x !== bars);
      } catch {}
    }
    // Whatever still holds the old state (a listener on a detached root) must not hold the nodes.
    for (const k of ['kids', 'attrs', 'texts', 'styles', 'shadows', 'hosts', 'scrollers', 'marked', 'byId', 'frames', 'fdocs', 'xhosts', 'bars', 'media']) {
      try {
        S[k]?.clear?.();
      } catch {}
    }
    S.focus = null;
  }
  W[SLOT] = undefined;
  // Another bridge that took recently still mirrors this page: its no-scrollbar sheets stay.
  const reg = W.__tetherDomOwners;
  if (reg && typeof reg === 'object') {
    delete reg[SLOT];
    const now = Date.now();
    if (Object.keys(reg).some((k) => now - (Number(reg[k]) || 0) < 60000 && W[k])) return true;
  }
  try {
    const bars = W.__tetherNoScrollbars;
    if (bars && document.adoptedStyleSheets.includes(bars)) document.adoptedStyleSheets = document.adoptedStyleSheets.filter((x: any) => x !== bars);
  } catch {}
  return true;
}

/**
 * HTML mode: find the point to click for a phone tap, in the page (like `tetherDomTake`, it runs
 * through `pg.evaluate` and must stay self-contained). Checked when the click is about to happen,
 * not when the tap arrived: the document is the one the phone mirrors, the node is still on the page
 * and the phone has it as it is, its text is what the phone showed (a virtual list may have reused
 * the node for another row), and at the point the laptop would click there is the node or one of
 * its descendants (no overlay on top). The node is scrolled into view only when the point is not.
 */
export function tetherDomTap(arg: DomTapArg): DomTapPlace {
  const S = window[typeof arg.owner === 'string' && /^[\w-]{1,40}$/.test(arg.owner) ? `__tetherDom:${arg.owner}` : '__tetherDom'];
  if (!S || S.d !== document || S.doc !== arg.doc) return { ok: false, why: 'stale' };
  const tapped = S.byId?.get(arg.node)?.deref();
  if (!tapped || tapped.nodeType !== 1 || !tapped.isConnected || S.removed.has(tapped) || S.sent.get(tapped) === undefined) return { ok: false, why: 'gone' };
  const W = window;
  // F1: a node in a frame document. Its frame must still show that document, all the way up.
  const d0 = tapped.ownerDocument ?? document;
  for (let d = d0, k = 0; d !== document; k++) {
    const host = k < 8 ? d.defaultView?.frameElement : null;
    if (!host || host.contentDocument !== d) return { ok: false, why: 'gone' };
    d = host.ownerDocument;
  }
  // A canvas, video or frame is a placeholder on the phone (no text there); its fallback content is not shown.
  if (typeof arg.text === 'string' && !arg.at && !/^(?:canvas|video|iframe|frame)$/i.test(String(tapped.localName))) {
    // Same walk as the protocol's domTextKey (the mirror's side).
    const SKIP = /^(?:script|style|noscript|template|canvas|video|audio|iframe|frame|object|embed)$/i;
    let out = '';
    const walk = (n: any): boolean => {
      for (let c = n.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3 || c.nodeType === 4) {
          out += c.data;
          if (out.length > 200) {
            out = out.replace(/\s+/g, ' ').trimStart();
            if (out.length > 41) return false;
          }
        } else if (c.nodeType === 1 && !SKIP.test(String(c.localName)) && !c.hasAttribute?.('data-tether-box') && !walk(c)) return false;
      }
      return true;
    };
    walk(tapped);
    if (out.replace(/\s+/g, ' ').trim().slice(0, 40).trimEnd() !== arg.text) return { ok: false, why: 'changed' };
  }
  // A node the laptop does not lay out has no box to click: the phone may show it where the laptop
  // does not (a touch leaves \`:hover\` on in the mirror, and Fluent swaps a button's icon for a
  // \`display:none\` one on hover). The nearest ancestor that has a box is clicked instead, an
  // interactive one (a button, a link, a role or a tabindex) first; its centre, for an interactive one.
  let el = tapped;
  let centre = false;
  if (!arg.at) {
    const boxed = (n: any) => {
      try {
        const r = n.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      } catch {
        return false;
      }
    };
    const interactive = (n: any) =>
      /^(?:a|button|summary|label|select|input|textarea)$/i.test(String(n.localName)) ||
      /^(?:button|link|menuitem|menuitemcheckbox|menuitemradio|tab|checkbox|radio|switch|option|treeitem)$/i.test(String(n.getAttribute?.('role') ?? '').trim()) ||
      !!n.hasAttribute?.('tabindex');
    if (!boxed(tapped)) {
      let near: any = null;
      let inter: any = null;
      for (let n = tapped.parentNode, k = 0; n && k < 16; k++) {
        if (n.nodeType === 11) n = n.host; // out of a shadow root
        if (!n || n.nodeType !== 1 || n === d0.documentElement || n === d0.body) break;
        if (boxed(n)) {
          near ??= n;
          if (interactive(n)) {
            inter = n;
            break;
          }
        }
        n = n.parentNode;
      }
      if (inter || near) {
        el = inter ?? near;
        centre = !!inter;
      }
    }
  }
  const clamp01 = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.5);
  /** The layout viewport of a document without scrollbars: a point on a scrollbar clicks the scrollbar. */
  const size = (d: any) => (d === document ? { w: d.documentElement?.clientWidth || W.innerWidth, h: d.documentElement?.clientHeight || W.innerHeight } : { w: d.documentElement?.clientWidth || d.defaultView?.innerWidth || 0, h: d.documentElement?.clientHeight || d.defaultView?.innerHeight || 0 });
  const inView = (d: any, x: number, y: number) => {
    const s = size(d);
    return x >= 0 && y >= 0 && x < s.w && y < s.h;
  };
  /** What a click at x, y of document d reaches (open shadow roots included). */
  const at = (d: any, x: number, y: number): any => {
    if (!inView(d, x, y)) return null;
    let h = d.elementFromPoint(x, y);
    for (let k = 0; h?.shadowRoot && k < 32; k++) {
      const e = h.shadowRoot.elementFromPoint(x, y);
      if (!e || e === h) break;
      h = e;
    }
    return h;
  };
  const within = (h: any, target: any): boolean => {
    for (let n = h; n; n = n.parentNode ?? n.host) if (n === target) return true;
    return false;
  };
  const num = (v: string) => parseFloat(v) || 0;
  /** Where a frame element's document starts in its own document's viewport (inside border and padding). */
  const content = (host: any) => {
    const r = host.getBoundingClientRect();
    let cs: any = null;
    try {
      const od = host.ownerDocument;
      cs = (od && od !== document ? (od.defaultView ?? W) : W).getComputedStyle(host);
    } catch {}
    return { x: r.left + (cs ? num(cs.borderLeftWidth) + num(cs.paddingLeft) : 0), y: r.top + (cs ? num(cs.borderTopWidth) + num(cs.paddingTop) : 0) };
  };
  /**
   * A point of document d in the top viewport; at every frame on the way up, that frame must be what a
   * click there reaches (`by`: what is there instead).
   */
  const toTop = (d: any, x: number, y: number): { x: number; y: number } | { by: any; d: any; x: number; y: number } => {
    for (let k = 0; d !== document && k < 8; k++) {
      const host = d.defaultView?.frameElement;
      if (!host) return { by: null, d, x, y };
      const o = content(host);
      x += o.x;
      y += o.y;
      d = host.ownerDocument;
      const h = at(d, x, y);
      if (!within(h, host)) return { by: h, d, x, y };
    }
    return { x, y };
  };
  const point = () => {
    // F1: el is a frame of another origin and the point is inside its document (arg.at).
    if (arg.at) {
      const o = content(el);
      return { x: o.x + (Number(arg.at.x) || 0), y: o.y + (Number(arg.at.y) || 0) };
    }
    const r = el.getBoundingClientRect();
    // One pixel inside the box: its very edge may belong to a neighbour.
    const inset = (lo: number, size: number, f: number) => (size > 2 ? Math.min(lo + size - 1, Math.max(lo + 1, lo + f * size)) : lo + size / 2);
    return { x: inset(r.left, r.width, centre ? 0.5 : clamp01(arg.fx)), y: inset(r.top, r.height, centre ? 0.5 : clamp01(arg.fy)) };
  };
  /** The top-level point of a click at q (d0's viewport) that reaches el, or null. */
  const reach = (q: { x: number; y: number }): { x: number; y: number } | null => {
    if (!within(at(d0, q.x, q.y), el)) return null;
    const t = toTop(d0, q.x, q.y);
    return 'by' in t || !inView(document, t.x, t.y) ? null : t;
  };
  const visible = (q: { x: number; y: number }) => {
    if (!inView(d0, q.x, q.y)) return false;
    const t = toTop(d0, q.x, q.y);
    return 'by' in t ? !!t.by : inView(document, t.x, t.y);
  };
  let p = point();
  if (!visible(p)) {
    try {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } catch {}
    p = point();
  }
  const round = (q: { x: number; y: number }) => ({ ok: true as const, x: Math.round(q.x * 10) / 10, y: Math.round(q.y * 10) / 10 });
  const hit = reach(p);
  if (hit) return round(hit);
  // A link that wraps: the same fraction of its whole box can fall between its lines. Try each line.
  if (!arg.at) {
    for (const r of el.getClientRects()) {
      if (!(r.width > 0 && r.height > 0)) continue;
      const c = reach({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
      if (c) return round(c);
    }
  }
  // For the bridge log: what the laptop shows at that point instead (an overlay, an extension's pop-up).
  let by = 'off screen';
  try {
    let h: any = null;
    if (inView(d0, p.x, p.y)) {
      h = at(d0, p.x, p.y);
      if (within(h, el)) {
        const t = toTop(d0, p.x, p.y);
        h = 'by' in t ? t.by : null;
      }
      by = 'nothing';
    }
    if (h) by = String(h.localName) + (h.id ? '#' + h.id : '') + (typeof h.className === 'string' && h.className.trim() ? '.' + h.className.trim().split(/\s+/).slice(0, 2).join('.') : '');
  } catch {}
  return { ok: false, why: 'covered', by: by.slice(0, 80) };
}

export interface DomScrollArg {
  doc: number;
  /** The bridge whose helper state names the ids (DomTakeArg.owner). */
  owner?: string;
  /** Node 0 is the window; a frame's #doc id is that frame's window. Absolute CSS px. */
  items: { node: number; x: number; y: number }[];
}

/**
 * HTML mode: scroll the page where the phone scrolled the mirror (in the page, self-contained).
 * What the phone asked for is recorded as what it has, so the next take does not echo it back;
 * a position the laptop cannot reach (shorter content) is reported by the next take instead.
 */
export function tetherDomScroll(arg: DomScrollArg): 'ok' | 'stale' {
  const S = window[typeof arg.owner === 'string' && /^[\w-]{1,40}$/.test(arg.owner) ? `__tetherDom:${arg.owner}` : '__tetherDom'];
  if (!S || S.d !== document || S.doc !== arg.doc) return 'stale';
  const W = window;
  for (const it of arg.items) {
    const x = Math.max(0, Math.round(it.x));
    const y = Math.max(0, Math.round(it.y));
    if (it.node === 0) {
      W.scrollTo({ left: x, top: y, behavior: 'instant' });
      S.scroll = { x, y };
      continue;
    }
    const el = S.byId?.get(it.node)?.deref();
    if (el?.nodeType === 9 && el !== document) {
      // A frame's window (F1).
      try {
        el.defaultView?.scrollTo({ left: x, top: y, behavior: 'instant' });
      } catch {}
      S.fscroll?.set(el, x + ',' + y);
      continue;
    }
    if (!el || el.nodeType !== 1 || !el.isConnected) continue;
    if (typeof el.scrollTo === 'function') el.scrollTo({ left: x, top: y, behavior: 'instant' });
    else {
      el.scrollLeft = x;
      el.scrollTop = y;
    }
    S.scrollers.add(el);
    S.spos.set(el, x + ',' + y);
  }
  return 'ok';
}

export interface PageFetchArg {
  url: string;
  max: number;
  ms: number;
}
export type PageFetched = { status: number; type: string; url: string; b64: string } | { err: string };

/**
 * Runs in the page (injected with `toString()`): reads one URL with the page's own fetch, so a
 * service worker, a bearer token held by page script, or a `blob:` URL the page made are all in
 * reach (Teams loads avatars and chat images that way). Self-contained; never throws.
 */
export async function tetherPageFetch(arg: PageFetchArg): Promise<PageFetched> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), arg.ms);
  try {
    const r = await fetch(arg.url, { signal: ctl.signal });
    const b = await r.blob();
    if (b.size > arg.max) return { err: 'resource too large' };
    const b64 = await new Promise<string>((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result).split(',')[1] ?? '');
      fr.onerror = () => reject(fr.error);
      fr.readAsDataURL(b);
    });
    return { status: r.status, type: r.headers.get('content-type') || b.type || '', url: r.url || arg.url, b64 };
  } catch (e) {
    return { err: String((e as Error | undefined)?.message ?? e).slice(0, 120) };
  } finally {
    clearTimeout(timer);
  }
}

export type PageFetchJobArg =
  | { op: 'start'; id: number; url: string; max: number; ms: number; owner?: string; keep?: number }
  | { op: 'collect'; ids: number[]; drop: number[]; owner?: string };
/**
 * `start` answers 'ok' at once; `collect` answers the finished jobs of `ids` (and forgets them), and an
 * error for each one the page does not know (it navigated or reloaded: a new window has no jobs).
 */
export type PageFetchJobOut = 'ok' | { id: number; res: PageFetched }[];

/**
 * Runs in the page (injected with `toString()`), like `tetherPageFetch`, but without holding the REPL:
 * `start` begins the page's own fetch and returns at once (page script keeps running after the REPL
 * call ends, the REPL's own fetch does not), `collect` hands over the finished ones. Jobs are kept per
 * bridge (`owner`: several bridges may mirror one tab, each counting its job ids from 1). Each job is
 * aborted by its own deadline, and one nobody collects is forgotten by the page's own timer `keep` ms
 * after it started (a minute), whether or not the helper is called again. Self-contained.
 */
export function tetherPageFetchJob(arg: PageFetchJobArg): PageFetchJobOut {
  type Job = { res?: PageFetched; gone: ReturnType<typeof setTimeout> };
  const w = window as unknown as { __tetherFetchJobs?: Map<string, Job> };
  const jobs = (w.__tetherFetchJobs ??= new Map<string, Job>());
  const keyOf = (id: number) => (arg.owner ?? '') + '#' + id;
  const forget = (k: string) => {
    const job = jobs.get(k);
    if (!job) return;
    clearTimeout(job.gone);
    jobs.delete(k);
  };
  if (arg.op === 'collect') {
    for (const id of arg.drop) forget(keyOf(id));
    const out: { id: number; res: PageFetched }[] = [];
    for (const id of arg.ids) {
      const k = keyOf(id);
      const job = jobs.get(k);
      if (!job) out.push({ id, res: { err: 'page navigated' } });
      else if (job.res) {
        out.push({ id, res: job.res });
        forget(k);
      }
    }
    return out;
  }
  const k = keyOf(arg.id);
  forget(k);
  const job: Job = { gone: setTimeout(() => { if (jobs.get(k) === job) jobs.delete(k); }, arg.keep ?? 60_000) };
  jobs.set(k, job);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), arg.ms);
  void (async (): Promise<PageFetched> => {
    try {
      const r = await fetch(arg.url, { signal: ctl.signal });
      const b = await r.blob();
      if (b.size > arg.max) return { err: 'resource too large' };
      const b64 = await new Promise<string>((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result).split(',')[1] ?? '');
        fr.onerror = () => reject(fr.error);
        fr.readAsDataURL(b);
      });
      return { status: r.status, type: r.headers.get('content-type') || b.type || '', url: r.url || arg.url, b64 };
    } catch (e) {
      if (ctl.signal.aborted) return { err: 'timed out' };
      return { err: String((e as Error | undefined)?.message ?? e).slice(0, 120) };
    } finally {
      clearTimeout(timer);
    }
  })().then((res) => {
    // Dropped (given up by the bridge) or expired while it ran: nothing to keep.
    if (jobs.get(k) === job) job.res = res;
  });
  return 'ok';
}
