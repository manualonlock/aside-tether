// M16 Phase 0 prototype of the in-page DOM helper. Runs INSIDE the page via pg.evaluate(fn, arg),
// so it must stay self-contained (no imports, no closures over module scope).
//
// take({ ack, snap }) returns a JSON string:
//   { k: 'snap', doc, rev, url, root, styles, scroll, stats }   full keyframe
//   { k: 'patch', doc, rev, ops, scroll }                          delta since the last take
// A missing helper (new document), snap=true or ack !== last rev all produce a snapshot.
export function tetherDomTake(arg) {
  // verify: a patch and then a fresh snapshot in one synchronous call (nothing can mutate between).
  if (arg.verify) {
    const patch = tetherDomTake({ ack: arg.ack });
    const snap = tetherDomTake({ snap: true });
    return '{"k":"verify","patch":' + patch + ',"snap":' + snap + '}';
  }
  const W = window;
  const SVG = 'http://www.w3.org/2000/svg';
  const SKIP = new Set(['SCRIPT', 'NOSCRIPT', 'TEMPLATE']);
  const BOX = new Set(['CANVAS', 'VIDEO', 'IFRAME', 'OBJECT', 'EMBED', 'AUDIO']);
  const t0 = performance.now();

  let S = W.__tetherDom;
  if (!S || S.v !== 1) {
    S = W.__tetherDom = {
      v: 1,
      doc: (Math.random() * 2 ** 31) | 0,
      ids: new WeakMap(),
      sentGen: new WeakMap(),
      next: 1,
      gen: 0,
      rev: 0,
      kids: new Set(),
      attrs: new Map(),
      texts: new Set(),
      sheetCounts: new WeakMap(),
      scroll: null,
      mo: null,
    };
    S.onRecs = (recs) => {
      for (const r of recs) {
        if (r.type === 'childList') S.kids.add(r.target);
        else if (r.type === 'attributes') {
          let set = S.attrs.get(r.target);
          if (!set) S.attrs.set(r.target, (set = new Set()));
          set.add(r.attributeName);
        } else S.texts.add(r.target);
      }
    };
    S.mo = new MutationObserver(S.onRecs);
    S.mo.observe(document, { childList: true, attributes: true, characterData: true, subtree: true });
    arg = { ...arg, snap: true };
  }
  // Records queued since the last microtask have not reached the callback yet.
  S.onRecs(S.mo.takeRecords());

  const stats = { nodes: 0, text: 0, svg: 0, boxes: 0, shadow: 0, styleBytes: 0, linkSheets: 0, unreadableSheets: 0, skippedAttrs: 0 };
  const gen = ++S.gen;
  const idOf = (n) => {
    let i = S.ids.get(n);
    if (!i) S.ids.set(n, (i = S.next++));
    return i;
  };
  const wasSent = (n) => {
    const g = S.sentGen.get(n);
    return g !== undefined && g < gen;
  };
  const sheetText = (sheet) => {
    try {
      const rules = sheet.cssRules;
      S.sheetCounts.set(sheet, rules.length);
      let s = '';
      for (const r of rules) s += r.cssText + '\n';
      stats.styleBytes += s.length;
      return s;
    } catch {
      stats.unreadableSheets++;
      return null;
    }
  };
  const attrsOf = (el) => {
    const a = {};
    let any = false;
    for (const at of el.attributes) {
      const k = at.name;
      if (k.startsWith('on') || (k === 'value' && el.type === 'password')) {
        stats.skippedAttrs++;
        continue;
      }
      a[k] = at.value;
      any = true;
    }
    return any ? a : undefined;
  };

  const ser = (n) => {
    if (n.nodeType === 3) {
      stats.text++;
      S.sentGen.set(n, gen);
      return { i: idOf(n), n: '#t', v: n.data };
    }
    if (n.nodeType !== 1) return null;
    const tag = n.tagName;
    if (SKIP.has(tag)) return null;
    stats.nodes++;
    S.sentGen.set(n, gen);
    const isSvg = n.namespaceURI === SVG;
    if (isSvg) stats.svg++;
    const out = { i: idOf(n), n: isSvg ? 'svg:' + n.localName : n.localName };
    const a = attrsOf(n);
    if (a) out.a = a;
    if (n.shadowRoot) stats.shadow++;
    if (BOX.has(tag)) {
      stats.boxes++;
      const r = n.getBoundingClientRect();
      out.box = [Math.round(r.width), Math.round(r.height)];
      return out;
    }
    if (tag === 'STYLE') {
      const t = n.sheet ? sheetText(n.sheet) : null;
      out.v = t ?? n.textContent;
      return out;
    }
    if (tag === 'LINK' && n.sheet) stats.linkSheets++;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      const p = {};
      if (n.type === 'checkbox' || n.type === 'radio') p.checked = n.checked;
      else if (n.type !== 'password' && n.type !== 'hidden' && n.value) p.value = n.value;
      if (Object.keys(p).length) out.p = p;
    }
    const c = [];
    for (let k = n.firstChild; k; k = k.nextSibling) {
      const s = ser(k);
      if (s) c.push(s);
    }
    if (c.length) out.c = c;
    return out;
  };

  const scroll = { x: Math.round(W.scrollX), y: Math.round(W.scrollY) };
  const adopted = () => {
    const out = [];
    for (const sh of document.adoptedStyleSheets ?? []) {
      const t = sheetText(sh);
      if (t) out.push(t);
    }
    return out;
  };

  if (arg.snap || arg.ack !== S.rev) {
    S.kids.clear();
    S.attrs.clear();
    S.texts.clear();
    S.rev++;
    S.scroll = scroll;
    const root = ser(document.documentElement);
    const styles = adopted();
    stats.ms = Math.round(performance.now() - t0);
    return JSON.stringify({ k: 'snap', doc: S.doc, rev: S.rev, url: location.href, root, styles, scroll, stats });
  }

  // Patch: emit current state of every dirty node the phone already has.
  const ops = [];
  for (const p of S.kids) {
    if (!p.isConnected || !wasSent(p)) continue;
    if (p.nodeType === 1 && SKIP.has(p.tagName)) continue;
    if (p.nodeType === 1 && p.tagName === 'STYLE') {
      ops.push({ o: 'css', i: idOf(p), v: (p.sheet && sheetText(p.sheet)) ?? p.textContent });
      continue;
    }
    const ids = [];
    const add = [];
    for (let k = p.firstChild; k; k = k.nextSibling) {
      if (wasSent(k)) ids.push(idOf(k));
      else {
        const s = ser(k);
        if (!s) continue;
        ids.push(s.i);
        add.push(s);
      }
    }
    ops.push(add.length ? { o: 'kids', i: idOf(p), ids, add } : { o: 'kids', i: idOf(p), ids });
  }
  for (const [el, names] of S.attrs) {
    if (!el.isConnected || !wasSent(el)) continue;
    for (const k of names) {
      if (k.startsWith('on')) continue;
      ops.push({ o: 'attr', i: idOf(el), k, v: el.getAttribute(k) });
    }
  }
  for (const t of S.texts) {
    if (!t.isConnected || !wasSent(t)) continue;
    if (t.parentNode?.nodeType === 1 && t.parentNode.tagName === 'STYLE') {
      const st = t.parentNode;
      ops.push({ o: 'css', i: idOf(st), v: (st.sheet && sheetText(st.sheet)) ?? st.textContent });
    } else ops.push({ o: 'text', i: idOf(t), v: t.data });
  }
  // CSSOM-only changes (insertRule) do not fire mutations: compare rule counts.
  for (const st of document.querySelectorAll('style')) {
    if (!st.sheet || !wasSent(st)) continue;
    let n;
    try {
      n = st.sheet.cssRules.length;
    } catch {
      continue;
    }
    if (n !== S.sheetCounts.get(st.sheet)) ops.push({ o: 'css', i: idOf(st), v: sheetText(st.sheet) });
  }
  S.kids.clear();
  S.attrs.clear();
  S.texts.clear();
  const moved = !S.scroll || S.scroll.x !== scroll.x || S.scroll.y !== scroll.y;
  S.scroll = scroll;
  if (!ops.length && !moved) return JSON.stringify({ k: 'none', doc: S.doc, rev: S.rev });
  S.rev++;
  if (moved) ops.push({ o: 'scroll', i: 0, x: scroll.x, y: scroll.y });
  return JSON.stringify({ k: 'patch', doc: S.doc, rev: S.rev, ops, ms: Math.round(performance.now() - t0) });
}
