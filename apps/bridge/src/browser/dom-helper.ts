/**
 * HTML mode (M16): the in-page side of the DOM mirror.
 *
 * `tetherDomTake` runs INSIDE the page through `pg.evaluate(fn, arg)` (the REPL serialises it with
 * toString()), so it must stay self-contained: no imports, no closures over module scope, no
 * TypeScript that needs more than type stripping. Its state lives on `window.__tetherDom` and dies
 * with the document; a new document starts over with a new `doc` id and a snapshot.
 *
 * The MutationObserver only fills dirty sets. A take reads the DOM as it is now and emits one `kids`
 * op per dirty parent (its ordered child ids plus the subtrees the phone does not have), so storms
 * coalesce and op ordering cannot go wrong. Phase 0 replay-checked this against fresh snapshots on
 * Wikipedia, MDN, Jira and Outlook (apps/bridge/scripts/dom-spike).
 *
 * Returns a JSON string, one of:
 *   {k:'snap', doc, rev, url, base, root, styles, scroll}   keyframe (DomSnapshot + `base`)
 *   {k:'patch', doc, rev, ops}                             delta on top of rev - 1 (DomPatch)
 *   {k:'none', doc, rev}                                   nothing changed
 * Any doubt (no state, another document, `snap`, `ack` that is not the last rev) gives a snapshot.
 *
 * Browser extensions change pages in ways the page cannot see: their UI (a host whose shadow root
 * loads `chrome-extension://` styles, or any element pointing at an extension URL) is left out, and
 * their CSS (a cookie-banner blocker hiding `#onetrust-consent-sdk`) is invisible to styleSheets.
 * So the children of `<html>` and `<body>` carry `data-tether-hidden` while the laptop does not
 * display them, re-checked on every take.
 */

// The helper runs in a browser page; the bridge only type-checks against Node's globals.
declare const window: any;
declare const document: any;
declare const location: any;
declare const MutationObserver: any;

export interface DomTakeArg {
  /** The rev of the last take the bridge received (-1: none). Anything else than the page's rev gives a snapshot. */
  ack: number;
  /** Force a snapshot (a phone joined, a patch did not fit). */
  snap?: boolean;
}

export function tetherDomTake(arg: DomTakeArg): string {
  const W = window;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MATH_NS = 'http://www.w3.org/1998/Math/MathML';
  const SKIP = new Set(['script', 'noscript', 'template']);
  const BOX = new Set(['canvas', 'video', 'audio', 'iframe', 'frame', 'object', 'embed']);
  const OBSERVE = { childList: true, attributes: true, characterData: true, subtree: true };
  const t0 = performance.now();

  // The state outlives a bridge restart (it lives on the page's window): a helper whose state
  // shape changed must not reuse an older one. Bump STATE on every such change.
  const STATE = 2;
  let S = W.__tetherDom;
  let snap = !!arg.snap || typeof arg.ack !== 'number';
  if (!S || S.v !== STATE || S.d !== document) {
    try {
      S?.mo?.disconnect();
    } catch {}
    S = W.__tetherDom = {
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
    };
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

  const gen = ++S.gen;
  const idOf = (n: any): number => {
    let i = S.ids.get(n);
    if (!i) S.ids.set(n, (i = S.next++));
    return i;
  };
  /** Sent in an earlier take and not detached since (the phone has it as it is). */
  const has = (n: any): boolean => {
    const g = S.sent.get(n);
    return g !== undefined && g < gen && !S.removed.has(n);
  };
  const connected = (n: any): boolean => (n.nodeType === 11 ? !!n.host?.isConnected : n.isConnected);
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
  /** A child of <html> or <body> the laptop does not display (also when an extension's CSS hides it). */
  const topHidden = (el: any): boolean | null => {
    const p = el.parentNode;
    if ((p !== document.body && p !== document.documentElement) || TOP_SKIP.has(String(el.localName).toLowerCase())) return null;
    try {
      return W.getComputedStyle(el).display === 'none';
    } catch {
      return false;
    }
  };
  const secret = (el: any): boolean => el.localName === 'input' && String(el.type).toLowerCase() === 'password';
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
      const t = sheetText(sh);
      if (t) out.push(t);
    }
    return out;
  };
  const adoptedSig = (root: any): string => {
    let s = '';
    for (const sh of root.adoptedStyleSheets ?? []) s += ruleCount(sh) + ',';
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

  const serShadow = (sr: any): any => {
    S.sent.set(sr, gen);
    S.removed.delete(sr);
    S.shadows.add(sr);
    S.sig.set(sr, adoptedSig(sr));
    try {
      S.mo.observe(sr, OBSERVE);
    } catch {}
    const out: any = { i: idOf(sr), n: '#shadow' };
    const css = adoptedOf(sr).join('\n');
    if (css) out.v = css;
    const c = kidsOf(sr);
    if (c.length) out.c = c;
    return out;
  };
  const kidsOf = (p: any): any[] => {
    const c: any[] = [];
    for (let k = p.firstChild; k; k = k.nextSibling) {
      const s = ser(k);
      if (s) c.push(s);
    }
    return c;
  };
  const ser = (n: any): any => {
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
    const out: any = { i: idOf(n), n: nameOf(n) };
    const a = attrsOf(n);
    if (a) out.a = a;
    const off = topHidden(n);
    if (off !== null) {
      S.hidden.set(n, off);
      if (off) out.a = { ...out.a, 'data-tether-hidden': '' };
    }
    if (BOX.has(ln)) {
      const r = n.getBoundingClientRect();
      out.box = [Math.round(r.width), Math.round(r.height)];
      return out;
    }
    if (ln === 'style') {
      S.styles.add(n);
      out.v = styleText(n);
      return out;
    }
    if ((ln === 'input' || ln === 'textarea' || ln === 'select') && !secret(n)) {
      if (n.type === 'checkbox' || n.type === 'radio') out.p = { checked: !!n.checked };
      else if (n.value) out.p = { value: String(n.value) };
    }
    const c = kidsOf(n);
    if (n.shadowRoot) c.unshift(serShadow(n.shadowRoot));
    else if (ln.includes('-') && S.hosts.size < 5000) S.hosts.add(n); // may attach a shadow root when it upgrades
    if (c.length) out.c = c;
    return out;
  };

  const scroll = { x: Math.round(W.scrollX), y: Math.round(W.scrollY) };
  const clearDirty = () => {
    S.kids.clear();
    S.attrs.clear();
    S.texts.clear();
  };

  // The document element itself was replaced: no parent the phone has can carry that.
  const rootGone = S.kids.has(document) || !has(document.documentElement);
  if (snap || arg.ack !== S.rev || rootGone) {
    clearDirty();
    S.removed = new WeakSet();
    S.styles.clear();
    S.shadows.clear();
    S.hosts.clear();
    S.rev++;
    S.scroll = scroll;
    const root = ser(document.documentElement);
    S.adopted = adoptedSig(document);
    const styles = adoptedOf(document);
    return JSON.stringify({ k: 'snap', doc: S.doc, rev: S.rev, url: location.href, base: document.baseURI, root, styles, scroll, ms: Math.round(performance.now() - t0) });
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
    for (let k = p.firstChild; k; k = k.nextSibling) {
      if (has(k)) ids.push(idOf(k));
      else {
        const s = ser(k);
        if (!s) continue;
        ids.push(s.i);
        add.push(s);
      }
    }
    ops.push(add.length ? { o: 'kids', i: idOf(p), ids, add } : { o: 'kids', i: idOf(p), ids });
  };
  const cssOp = (st: any) => ops.push({ o: 'css', i: idOf(st), v: styleText(st) });

  for (const p of S.kids) {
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
    else if (has(st) && st.sheet && ruleCount(st.sheet) !== S.sig.get(st)) cssOp(st);
  }
  for (const sr of S.shadows) {
    if (!connected(sr)) S.shadows.delete(sr);
    else if (has(sr)) {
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
  clearDirty();
  const moved = !S.scroll || S.scroll.x !== scroll.x || S.scroll.y !== scroll.y;
  S.scroll = scroll;
  if (moved) ops.push({ o: 'scroll', i: 0, x: scroll.x, y: scroll.y });
  if (!ops.length) return JSON.stringify({ k: 'none', doc: S.doc, rev: S.rev });
  S.rev++;
  return JSON.stringify({ k: 'patch', doc: S.doc, rev: S.rev, ops, ms: Math.round(performance.now() - t0) });
}
