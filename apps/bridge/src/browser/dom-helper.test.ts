import assert from 'node:assert/strict';
import { test } from 'node:test';
import { domTextKey, type DomNode } from '@aside-tether/protocol';
import { parseHTML } from 'linkedom';
import { tetherDomRelease, tetherDomScroll, tetherDomTake, tetherDomTap } from './dom-helper.ts';

/**
 * The in-page helper against linkedom. Its MutationObserver reports childList records on the wrong
 * target and no characterData, so only snapshots and attribute patches are checked here; Phase 0
 * replay-checked childList and text patches on real pages (scripts/dom-spike).
 */
function page(html: string) {
  const w = parseHTML(html);
  const g = globalThis as Record<string, unknown>;
  const saved = { window: g.window, document: g.document, location: g.location, MutationObserver: g.MutationObserver };
  const win = { scrollX: 0, scrollY: 0 } as Record<string, unknown> & { getComputedStyle?: (el: { id?: string }) => { display: string } };
  Object.assign(g, { window: win, document: w.document, location: { href: 'https://site.test/a' }, MutationObserver: w.MutationObserver });
  const take = (arg: { ack: number; snap?: boolean }) => JSON.parse(tetherDomTake(arg));
  return { doc: w.document as unknown as { getElementById(id: string): { setAttribute(k: string, v: string): void } | null }, win, take, restore: () => Object.assign(g, saved) };
}

const find = (n: DomNode, pred: (n: DomNode) => boolean): DomNode | undefined => (pred(n) ? n : (n.c ?? []).map((c) => find(c, pred)).find(Boolean));
const all = (n: DomNode): DomNode[] => [n, ...(n.c ?? []).flatMap(all)];

test('M16 helper snapshot: no scripts, handlers, hidden inputs or passwords; boxes and styles', () => {
  const p = page(`<!doctype html><html lang="en"><head><style>p { color: red }</style><script>alert(1)</script></head><body>
    <p class="a" onclick="alert(1)">Hello <b>world</b></p><noscript>no</noscript><template><i>t</i></template>
    <input type="hidden" name="csrf" value="secret"><input type="password" value="hunter2"><input type="text" value="typed">
    <canvas width="10" height="10"></canvas><video src="v.mp4"><source src="v.webm"></video><svg viewBox="0 0 1 1"><path d="M0 0"/></svg>
  </body></html>`);
  try {
    const s = p.take({ ack: -1 });
    assert.equal(s.k, 'snap');
    assert.equal(s.rev, 1);
    assert.equal(s.url, 'https://site.test/a');
    assert.equal(s.root.n, 'html');
    assert.deepEqual(s.root.a, { lang: 'en' });
    const nodes = all(s.root);
    const names = nodes.map((n) => n.n);
    for (const gone of ['script', 'noscript', 'template']) assert.ok(!names.includes(gone), gone);
    assert.equal(new Set(nodes.map((n) => n.i)).size, nodes.length, 'ids are unique');
    const json = JSON.stringify(s);
    assert.doesNotMatch(json, /alert|secret|hunter2|csrf/);
    assert.deepEqual(find(s.root, (n) => n.n === 'p')!.a, { class: 'a' });
    const inputs = nodes.filter((n) => n.n === 'input');
    assert.equal(inputs.length, 2, 'hidden inputs are left out');
    assert.equal(inputs[0]!.a?.value, undefined, 'no password value');
    assert.equal(inputs[0]!.p, undefined);
    assert.equal(inputs[1]!.p?.value, 'typed');
    const video = find(s.root, (n) => n.n === 'video')!;
    assert.ok(Array.isArray(video.box));
    assert.equal(video.c, undefined, 'a box has no children');
    assert.ok(find(s.root, (n) => n.n === 'canvas')!.box);
    assert.ok(find(s.root, (n) => n.n === 'svg:path'), 'SVG elements are prefixed');
    assert.match(find(s.root, (n) => n.n === 'style')!.v!, /color: red/);
  } finally {
    p.restore();
  }
});

test('B-031 helper: a patch names the base and URL the document has now (pushState, <base>), a snapshot as before', () => {
  const p = page('<!doctype html><html><head></head><body><p id="x" class="a">hi</p></body></html>');
  let base = 'https://site.test/one/';
  Object.defineProperty(p.doc, 'baseURI', { get: () => base, configurable: true });
  const loc = (globalThis as unknown as { location: { href: string } }).location;
  try {
    const s = p.take({ ack: -1 });
    assert.equal(s.k, 'snap');
    assert.equal(s.base, 'https://site.test/one/');
    // history.pushState or a new <base href>: same document, so no snapshot follows.
    base = 'https://site.test/two/';
    loc.href = 'https://site.test/two/x';
    assert.deepEqual(p.take({ ack: s.rev }), { k: 'none', doc: s.doc, rev: s.rev }, 'a new base alone is no change');
    p.doc.getElementById('x')!.setAttribute('class', 'b');
    const patch = p.take({ ack: s.rev });
    assert.equal(patch.k, 'patch');
    assert.equal(patch.base, 'https://site.test/two/');
    assert.equal(patch.url, 'https://site.test/two/x');
    const again = p.take({ ack: patch.rev, snap: true });
    assert.equal(again.k, 'snap');
    assert.equal(again.base, 'https://site.test/two/');
    assert.equal(again.url, 'https://site.test/two/x');
  } finally {
    p.restore();
  }
});

test('M16 helper: nothing changed is "none"; an attribute change is a patch; a stale ack or a new document is a snapshot', () => {
  const p = page('<!doctype html><html><head></head><body><p id="x" class="a">hi</p></body></html>');
  try {
    const s = p.take({ ack: -1 });
    assert.deepEqual(p.take({ ack: s.rev }), { k: 'none', doc: s.doc, rev: s.rev });
    const pid = find(s.root, (n) => n.n === 'p')!.i;
    p.doc.getElementById('x')!.setAttribute('class', 'b');
    p.doc.getElementById('x')!.setAttribute('onclick', 'alert(1)');
    const patch = p.take({ ack: s.rev });
    assert.equal(patch.k, 'patch');
    assert.equal(patch.rev, s.rev + 1);
    assert.deepEqual(patch.ops, [{ o: 'attr', i: pid, k: 'class', v: 'b' }], 'handlers never travel, also in patches');
    p.win.scrollY = 300;
    const scrolled = p.take({ ack: patch.rev });
    assert.deepEqual(scrolled.ops, [{ o: 'scroll', i: 0, x: 0, y: 300 }]);
    const again = p.take({ ack: 1 });
    assert.equal(again.k, 'snap', 'the bridge missed a take: start over');
    assert.equal(again.doc, s.doc);
    assert.equal(find(again.root, (n) => n.n === 'p')!.i, pid, 'ids are stable within a document');
    assert.equal(p.take({ ack: again.rev, snap: true }).k, 'snap');
    // Another document in the same window (document.open, the initial about:blank): a new doc id.
    const next = parseHTML('<!doctype html><html><body>new</body></html>');
    (globalThis as Record<string, unknown>).document = next.document;
    const fresh = p.take({ ack: again.rev + 1 });
    assert.equal(fresh.k, 'snap');
    assert.notEqual(fresh.doc, s.doc);
  } finally {
    p.restore();
  }
});

test('M16 helper: extension UI is left out; top-level elements the laptop hides carry data-tether-hidden', () => {
  const p = page(`<!doctype html><html><head></head><body>
    <div id="banner">cookies</div><main id="main">page</main>
    <img id="ext-img" src="chrome-extension://abc/icon.png"><deepl-input-controller id="deepl"></deepl-input-controller>
  </body></html>`);
  try {
    const sr = p.doc.getElementById('deepl') as unknown as { attachShadow(o: object): { appendChild(n: unknown): void } };
    const link = (p.doc as unknown as { createElement(t: string): { setAttribute(k: string, v: string): void } }).createElement('link');
    link.setAttribute('rel', 'stylesheet');
    link.setAttribute('href', 'chrome-extension://cofd/build/content.css');
    sr.attachShadow({ mode: 'open' }).appendChild(link);
    // An extension's cookie-banner CSS: the page cannot see the rule, only its effect.
    const hiddenIds = new Set(['banner']);
    p.win.getComputedStyle = (el: { id?: string }) => ({ display: hiddenIds.has(el.id ?? '') ? 'none' : 'block' });
    const s = p.take({ ack: -1 });
    const nodes = all(s.root);
    assert.ok(!nodes.some((n) => n.a?.id === 'ext-img' || n.a?.id === 'deepl'), 'extension UI is not mirrored');
    const banner = nodes.find((n) => n.a?.id === 'banner')!;
    assert.equal(banner.a!['data-tether-hidden'], '');
    assert.equal(nodes.find((n) => n.a?.id === 'main')!.a!['data-tether-hidden'], undefined);
    // The laptop shows the banner again, and hides the main part: one attribute op each.
    hiddenIds.clear();
    hiddenIds.add('main');
    const patch = p.take({ ack: s.rev });
    const mainId = nodes.find((n) => n.a?.id === 'main')!.i;
    assert.deepEqual(patch.ops, [
      { o: 'attr', i: banner.i, k: 'data-tether-hidden', v: null },
      { o: 'attr', i: mainId, k: 'data-tether-hidden', v: '' },
    ]);
    assert.equal(p.take({ ack: patch.rev }).k, 'none', 'reported once');
  } finally {
    p.restore();
  }
});

// ---------------------------------------------------------------- Phase 2: interaction

type El = Record<string, any>;

test('M16b helper: element scroll is a snapshot field and then scroll ops (nested scrollers), echo-free after tetherDomScroll', () => {
  const p = page('<!doctype html><html><head></head><body><div id="outer"><div id="inner"><p>a</p></div><p>b</p></div></body></html>');
  try {
    const d = p.doc as unknown as { getElementById(id: string): El; dispatch?: unknown };
    const outer = d.getElementById('outer');
    const inner = d.getElementById('inner');
    outer.scrollTop = 120;
    const s = p.take({ ack: -1 });
    const ids = Object.fromEntries(all(s.root).filter((n) => n.a?.id).map((n) => [n.a!.id, n.i]));
    assert.deepEqual(s.scrolls, [{ i: ids.outer, x: 0, y: 120 }], 'only elements away from 0,0');
    // The inner box scrolls on the laptop: the capture listener notes it, the next take reports it.
    inner.scrollTop = 40;
    (globalThis as any).window.__tetherDom.onScroll({ target: inner });
    outer.scrollTop = 150;
    const patch = p.take({ ack: s.rev });
    assert.deepEqual(patch.ops, [
      { o: 'scroll', i: ids.outer, x: 0, y: 150 },
      { o: 'scroll', i: ids.inner, x: 0, y: 40 },
    ]);
    assert.equal(p.take({ ack: patch.rev }).k, 'none', 'reported once');
    p.win.scrollTo = (o: { left: number; top: number }) => Object.assign(p.win, { scrollX: o.left, scrollY: o.top });
    // The phone scrolls both: the page follows and the next take has nothing to echo back.
    const scrolled = tetherDomScroll({ doc: s.doc, items: [{ node: ids.inner, x: 0, y: 300 }, { node: 0, x: 0, y: 500 }] });
    assert.equal(scrolled, 'ok');
    assert.equal(inner.scrollTop, 300);
    assert.equal(p.take({ ack: patch.rev }).k, 'none', 'no echo of what the phone asked for');
    // The laptop could not go that far (shorter content): the truth goes back to the phone.
    inner.scrollTop = 260;
    assert.deepEqual(p.take({ ack: patch.rev }).ops, [{ o: 'scroll', i: ids.inner, x: 0, y: 260 }]);
    assert.equal(tetherDomScroll({ doc: s.doc + 1, items: [{ node: 0, x: 0, y: 1 }] }), 'stale');
  } finally {
    p.restore();
  }
});

test('M16b helper: typed values, checkboxes, selects and focus travel as prop ops (never a password)', () => {
  const p = page(`<!doctype html><html><head></head><body>
    <input id="q" type="text"><input id="c" type="checkbox"><input id="pw" type="password">
    <select id="s"><option>a</option><option>b</option></select><textarea id="t"></textarea>
  </body></html>`);
  try {
    const d = p.doc as unknown as { getElementById(id: string): El };
    const q = d.getElementById('q');
    const s = p.take({ ack: -1 });
    const ids = Object.fromEntries(all(s.root).filter((n) => n.a?.id).map((n) => [n.a!.id, n.i]));
    const doc = (globalThis as any).document;
    // Typing on the laptop changes no attribute: only the value.
    Object.defineProperty(q, 'value', { value: 'hello', configurable: true, writable: true });
    Object.defineProperty(d.getElementById('pw'), 'value', { value: 'hunter2', configurable: true, writable: true });
    Object.defineProperty(d.getElementById('c'), 'checked', { value: true, configurable: true, writable: true });
    Object.defineProperty(doc, 'activeElement', { value: q, configurable: true });
    const patch = p.take({ ack: s.rev });
    assert.doesNotMatch(JSON.stringify(patch), /hunter2/);
    assert.deepEqual(patch.ops, [
      { o: 'prop', i: ids.q, p: { value: 'hello' } },
      { o: 'prop', i: ids.c, p: { checked: true } },
      { o: 'prop', i: ids.q, p: { focus: true } },
    ]);
    Object.defineProperty(doc, 'activeElement', { value: d.getElementById('t'), configurable: true });
    assert.deepEqual(p.take({ ack: patch.rev }).ops, [
      { o: 'prop', i: ids.q, p: { focus: false } },
      { o: 'prop', i: ids.t, p: { focus: true } },
    ]);
    const again = p.take({ ack: -1 });
    const t = all(again.root).find((n) => n.a?.id === 't')!;
    assert.deepEqual(t.p, { focus: true }, 'a snapshot says which element has focus');
    assert.deepEqual(all(again.root).find((n) => n.a?.id === 'q')!.p, { value: 'hello' });
  } finally {
    delete (globalThis as any).document?.activeElement;
    p.restore();
  }
});

test('M16b tetherDomTap: point inside the box, hit test, text check, gone and stale nodes', () => {
  const p = page('<!doctype html><html><head></head><body><ul><li id="row"><a id="link">Open the report</a></li></ul><div id="overlay"></div></body></html>');
  try {
    const d = p.doc as unknown as { getElementById(id: string): El };
    const doc = (globalThis as any).document;
    Object.assign(p.win, { innerWidth: 390, innerHeight: 700 });
    const link = d.getElementById('link');
    const overlay = d.getElementById('overlay');
    let rect = { left: 20, top: 100, width: 200, height: 40 };
    link.getBoundingClientRect = () => ({ ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height });
    link.getClientRects = () => [{ left: 150, top: 100, width: 70, height: 20 }, { left: 20, top: 120, width: 60, height: 20 }];
    let covered = false;
    let scrolledIntoView = 0;
    link.scrollIntoView = () => {
      scrolledIntoView++;
      rect = { ...rect, top: 300 };
    };
    // The link's text node is what a real elementFromPoint returns the element of.
    doc.elementFromPoint = (x: number, y: number) => (covered ? overlay : x >= rect.left && x < rect.left + rect.width && y >= rect.top && y < rect.top + rect.height ? link : d.getElementById('row'));
    const s = p.take({ ack: -1 });
    const id = all(s.root).find((n) => n.a?.id === 'link')!.i;
    assert.deepEqual(tetherDomTap({ doc: s.doc, node: id, fx: 0.25, fy: 0.5, text: 'Open the report' }), { ok: true, x: 70, y: 120 });
    assert.equal(scrolledIntoView, 0, 'a visible point needs no scrolling');
    assert.deepEqual(tetherDomTap({ doc: s.doc, node: id, fx: 0, fy: 1 }), { ok: true, x: 21, y: 139 }, 'one pixel inside the box');
    assert.deepEqual(tetherDomTap({ doc: s.doc, node: id, fx: 0.5, fy: 0.5, text: 'Another row' }), { ok: false, why: 'changed' });
    assert.deepEqual(tetherDomTap({ doc: s.doc + 1, node: id, fx: 0.5, fy: 0.5 }), { ok: false, why: 'stale' });
    assert.deepEqual(tetherDomTap({ doc: s.doc, node: 99999, fx: 0.5, fy: 0.5 }), { ok: false, why: 'gone' });
    covered = true;
    assert.deepEqual(tetherDomTap({ doc: s.doc, node: id, fx: 0.5, fy: 0.5 }), { ok: false, why: 'covered', by: 'div#overlay' }, 'an overlay on top: no click, and the log says what covers it');
    covered = false;
    // Off screen on the laptop: scrolled into view, then clicked at the new place.
    rect = { ...rect, top: 900 };
    assert.deepEqual(tetherDomTap({ doc: s.doc, node: id, fx: 0.5, fy: 0.5 }), { ok: true, x: 120, y: 320 });
    assert.equal(scrolledIntoView, 1);
    // Detached since the phone got it.
    link.remove();
    assert.deepEqual(tetherDomTap({ doc: s.doc, node: id, fx: 0.5, fy: 0.5 }), { ok: false, why: 'gone' });
  } finally {
    delete (globalThis as any).document?.elementFromPoint;
    p.restore();
  }
});

test('M16b the in-page text key matches the protocol one the phone uses', () => {
  const p = page(`<!doctype html><html><head></head><body><div id="row">  Ticket <b>PYT-1</b>
     <style>.x{}</style><script>var a = 1</script><video>fallback</video>  — a very long summary that goes on and on beyond forty characters</div></body></html>`);
  try {
    const d = p.doc as unknown as { getElementById(id: string): El };
    const row = d.getElementById('row');
    const key = domTextKey(row);
    assert.equal(key, 'Ticket PYT-1 — a very long summary that');
    row.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 20 });
    (globalThis as any).document.elementFromPoint = () => row;
    Object.assign(p.win, { innerWidth: 390, innerHeight: 700 });
    const s = p.take({ ack: -1 });
    const id = all(s.root).find((n) => n.a?.id === 'row')!.i;
    assert.equal(tetherDomTap({ doc: s.doc, node: id, fx: 0.5, fy: 0.5, text: key }).ok, true);
  } finally {
    delete (globalThis as any).document?.elementFromPoint;
    p.restore();
  }
});

test('M16 helper: state left on the window by an older helper is not reused', () => {
  const p = page('<!doctype html><html><head></head><body><p>hi</p></body></html>');
  try {
    // What the first Phase 1 helper left behind: same document, older shape (no `hidden` map).
    (p.win as Record<string, unknown>).__tetherDom = { v: 1, d: (globalThis as Record<string, unknown>).document, doc: 42, rev: 7, ids: new WeakMap(), sent: new WeakMap() };
    const s = p.take({ ack: 7 });
    assert.equal(s.k, 'snap');
    assert.notEqual(s.doc, 42);
  } finally {
    p.restore();
  }
});

test('M16b helper: a row the laptop hides with CSS the page cannot read (an ad blocker) is hidden in the mirror too', () => {
  const p = page(`<!doctype html><html><head></head><body><main><ul style="height:900px">
    <li id="r1">one</li><li id="ad"><div id="ad-inner">Ad</div></li><li id="r2">two</li></ul>
    <div id="menu"><svg><symbol id="sym"></symbol></svg></div></main></body></html>`);
  try {
    // What the laptop computes: the ad row and the closed menu are not displayed; SVG is never asked.
    const off = new Set(['ad', 'menu', 'sym']);
    p.win.getComputedStyle = (el: { id?: string }) => ({ display: off.has(el.id ?? '') ? 'none' : 'block' });
    const s = p.take({ ack: -1 });
    const byId = (id: string) => all(s.root).find((n) => n.a?.id === id)!;
    assert.equal(byId('ad').a!['data-tether-hidden'], '', 'the hidden row');
    assert.equal(byId('ad-inner').a!['data-tether-hidden'], undefined, 'nothing is asked below a hidden element');
    assert.equal(byId('r1').a!['data-tether-hidden'], undefined);
    assert.equal(byId('menu').a!['data-tether-hidden'], '');
    assert.equal(byId('sym').a!['data-tether-hidden'], undefined, 'SVG is left alone');
    // The page opens the menu (a class on an ancestor, no mutation on the menu itself): unmarked.
    off.delete('menu');
    const opened = p.take({ ack: s.rev });
    assert.deepEqual(opened.ops, [{ o: 'attr', i: byId('menu').i, k: 'data-tether-hidden', v: null }]);
    // A row hidden after it was sent (its attributes changed): marked.
    off.add('r2');
    (p.doc.getElementById('r2') as unknown as { setAttribute(k: string, v: string): void }).setAttribute('data-x', '1');
    const later = p.take({ ack: opened.rev });
    assert.deepEqual(later.ops, [
      { o: 'attr', i: byId('r2').i, k: 'data-tether-hidden', v: '' },
      { o: 'attr', i: byId('r2').i, k: 'data-x', v: '1' },
    ]);
    assert.equal(p.take({ ack: later.rev }).k, 'none', 'reported once');
  } finally {
    p.restore();
  }
});

test('B-002 tetherDomRelease gives the page back: observer, scroll listeners, state and the scrollbar sheet are gone', () => {
  const p = page('<!doctype html><html><head></head><body><p id="x" class="a">hi</p><div id="host"></div></body></html>');
  try {
    const g = globalThis as Record<string, any>;
    const d = g.document;
    // linkedom has no constructed stylesheets: a stub, next to a sheet the site adopted itself.
    class Sheet { css = ''; replaceSync(css: string) { this.css = css; } }
    p.win.CSSStyleSheet = Sheet;
    const site = new Sheet();
    d.adoptedStyleSheets = [site];
    let disconnects = 0;
    const Real = g.MutationObserver;
    g.MutationObserver = class extends Real { disconnect() { disconnects++; super.disconnect(); } };
    const listeners = (target: any) => {
      const calls = { added: [] as unknown[], removed: [] as unknown[] };
      const add = target.addEventListener.bind(target);
      const remove = target.removeEventListener.bind(target);
      target.addEventListener = (type: string, fn: unknown, o: unknown) => { if (type === 'scroll') calls.added.push(fn); return add(type, fn, o); };
      target.removeEventListener = (type: string, fn: unknown, o: unknown) => { if (type === 'scroll' && o === true) calls.removed.push(fn); return remove(type, fn, o); };
      return calls;
    };
    const onDoc = listeners(d);
    const sr = d.getElementById('host').attachShadow({ mode: 'open' });
    const onShadow = listeners(sr);

    const s = p.take({ ack: -1 });
    assert.equal(s.k, 'snap');
    const old = p.win.__tetherDom as { attrs: Map<unknown, unknown>; onScroll: unknown; shadows: Set<unknown> };
    assert.ok(old, 'the take installs its state');
    assert.equal(d.adoptedStyleSheets.length, 2, 'the take hides the laptop scrollbars');
    assert.equal(onDoc.added.length, 1);
    assert.deepEqual(onShadow.added, [old.onScroll], 'the shadow root got the scroll listener');
    const pid = find(s.root, (n) => n.n === 'p')!.i;

    assert.equal(tetherDomRelease(), true);
    assert.equal(p.win.__tetherDom, undefined, 'the state is dropped');
    assert.deepEqual(d.adoptedStyleSheets, [site], 'only the helper sheet is taken out');
    assert.equal(disconnects, 1, 'the observer is disconnected');
    assert.deepEqual(onDoc.removed, [old.onScroll], 'document scroll listener removed');
    assert.deepEqual(onShadow.removed, [old.onScroll], 'shadow root scroll listener removed');
    assert.equal(old.shadows.size, 0);
    p.doc.getElementById('x')!.setAttribute('class', 'b');
    assert.equal(old.attrs.size, 0, 'the old state no longer collects mutations');
    assert.deepEqual(tetherDomTap({ doc: s.doc, node: pid, fx: 0.5, fy: 0.5 }), { ok: false, why: 'stale' });
    assert.equal(tetherDomRelease(), true, 'a second release is harmless');
    assert.deepEqual(d.adoptedStyleSheets, [site]);
    assert.equal(disconnects, 1);

    const again = p.take({ ack: s.rev });
    assert.equal(again.k, 'snap', 'the next take starts over');
    assert.notEqual(again.doc, s.doc);
    assert.equal(d.adoptedStyleSheets.length, 2);
  } finally {
    p.restore();
  }
});
