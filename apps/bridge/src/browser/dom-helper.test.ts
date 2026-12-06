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
  const take = (arg: { ack: number; snap?: boolean; doc?: number }) => JSON.parse(tetherDomTake(arg));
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

test('B-108 helper: an ack for another document is a snapshot even when the revs match (a page back from the back/forward cache)', () => {
  const p = page('<!doctype html><html><head></head><body><p id="x">hi</p></body></html>');
  try {
    const s = p.take({ ack: -1 });
    assert.deepEqual(p.take({ ack: s.rev, doc: s.doc }), { k: 'none', doc: s.doc, rev: s.rev }, 'the same document at the same rev: nothing to send');
    // The bridge last took another document that happened to reach the same rev; this window kept its state.
    const back = p.take({ ack: s.rev, doc: s.doc + 1 });
    assert.equal(back.k, 'snap');
    assert.equal(back.doc, s.doc);
    assert.equal(back.rev, s.rev + 1);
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
    assert.deepEqual(t.p, { value: '', focus: true }, 'a snapshot says which element has focus (and its empty value)');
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

test('H1 tetherDomTap: a node the laptop does not lay out (a hover-only icon) is clicked through its nearest boxed ancestor, an interactive one first', () => {
  const p = page('<!doctype html><html><head></head><body><div id="bar"><button id="back"><span id="icon"><svg id="reg"><path id="p1"></path></svg><svg id="filled"><path id="p2"></path></svg></span></button><div id="wrap"><i id="ghost"></i></div></div></body></html>');
  try {
    const d = p.doc as unknown as { getElementById(id: string): El };
    const doc = (globalThis as any).document;
    Object.assign(p.win, { innerWidth: 390, innerHeight: 700 });
    const box = (id: string, r: { left: number; top: number; width: number; height: number }) => {
      d.getElementById(id).getBoundingClientRect = () => ({ ...r, right: r.left + r.width, bottom: r.top + r.height });
    };
    const zero = { left: 0, top: 0, width: 0, height: 0 };
    box('bar', { left: 0, top: 0, width: 390, height: 48 });
    box('back', { left: 300, top: 60, width: 40, height: 40 });
    box('icon', { left: 310, top: 70, width: 20, height: 20 });
    box('reg', { left: 310, top: 70, width: 20, height: 20 });
    box('p1', { left: 312, top: 72, width: 16, height: 16 });
    box('filled', zero); // display:none on the laptop, shown on the phone by its sticky :hover
    box('p2', zero);
    box('wrap', { left: 0, top: 200, width: 100, height: 50 });
    box('ghost', zero);
    // A real elementFromPoint at (0, 0) finds a badge in the corner: what the old check clicked against.
    doc.elementFromPoint = (x: number, y: number) =>
      x >= 300 && x < 340 && y >= 60 && y < 100 ? d.getElementById('p1') : x < 100 && y >= 200 && y < 250 ? d.getElementById('wrap') : d.getElementById('bar');
    const s = p.take({ ack: -1 });
    const idOf = (id: string) => all(s.root).find((n) => n.a?.id === id)!.i;
    assert.deepEqual(tetherDomTap({ doc: s.doc, node: idOf('p2'), fx: 0.9, fy: 0.1, text: '' }), { ok: true, x: 320, y: 80 }, 'the button, at its centre');
    assert.deepEqual(tetherDomTap({ doc: s.doc, node: idOf('p1'), fx: 0.5, fy: 0.5, text: '' }), { ok: true, x: 320, y: 80 }, 'a laid-out node is clicked as before');
    // No interactive ancestor: the nearest one with a box, at the phone's fractions.
    assert.deepEqual(tetherDomTap({ doc: s.doc, node: idOf('ghost'), fx: 0.5, fy: 0.5, text: '' }), { ok: true, x: 50, y: 225 });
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

/** F1: an <iframe id="f"> whose document is `child` (same origin as far as the helper can tell). */
function withFrame(p: ReturnType<typeof page>, html: string) {
  const host = (p.doc as any).getElementById('f');
  const child = parseHTML(html).document as any;
  let cd = child;
  Object.defineProperty(child, 'URL', { value: 'about:srcdoc', configurable: true });
  Object.defineProperty(child, 'baseURI', { value: 'https://site.test/frames/', configurable: true });
  Object.defineProperty(host, 'contentDocument', { get: () => cd, configurable: true });
  // Its own window (linkedom's documents share one).
  const win: Record<string, unknown> = { scrollX: 0, scrollY: 0, frameElement: host };
  Object.defineProperty(child, 'defaultView', { value: win, configurable: true });
  return { host, child, win, set: (d: unknown) => void (cd = d) };
}

test('F1 helper: a same-origin frame is its host plus one #doc child, in one id space; a frame that loads another document is a host kids op', () => {
  const p = page('<!doctype html><html><head></head><body><p>top</p><iframe id="f" class="ad" src="https://site.test/inner" srcdoc="<b>x</b>" sandbox="allow-scripts"></iframe></body></html>');
  try {
    const f = withFrame(p, '<!doctype html><html><head><style>b{color:red}</style></head><body><button id="go">Go</button></body></html>');
    const s = p.take({ ack: -1 });
    assert.equal(s.k, 'snap');
    const host = find(s.root, (n) => n.n === 'iframe')!;
    assert.equal(host.box, undefined, 'a readable frame is not a placeholder');
    assert.equal(host.c?.length, 1);
    const doc = host.c![0]!;
    assert.equal(doc.n, '#doc');
    assert.equal(doc.u, 'about:srcdoc');
    assert.equal(doc.b, 'https://site.test/frames/');
    assert.equal(doc.c?.[0]?.n, 'html');
    assert.ok(find(doc, (n) => n.a?.id === 'go'), 'the frame content goes along');
    const ids = all(s.root).map((n) => n.i);
    assert.equal(new Set(ids).size, ids.length, 'one id space across documents');
    assert.deepEqual(p.take({ ack: s.rev }), { k: 'none', doc: s.doc, rev: s.rev });
    // Another document in the frame (a navigation): its host's #doc, not a snapshot.
    f.set(parseHTML('<!doctype html><html><head></head><body><i id="next">next</i></body></html>').document);
    const nav = p.take({ ack: s.rev });
    assert.equal(nav.k, 'patch');
    const op = nav.ops.find((o: any) => o.o === 'kids' && o.i === host.i);
    assert.ok(op, 'a kids op on the host');
    assert.equal(op.add[0].n, '#doc');
    assert.notEqual(op.add[0].i, doc.i, 'a new #doc id');
    assert.deepEqual(op.ids, [op.add[0].i]);
    assert.ok(find(op.add[0], (n) => n.a?.id === 'next'));
    assert.deepEqual(p.take({ ack: nav.rev }).k, 'none', 'and then nothing');
    // Another origin now: no document to read, the host is emptied (and named in fh once it has a window path).
    f.set(null);
    const gone = p.take({ ack: nav.rev });
    assert.deepEqual(gone.ops.find((o: any) => o.o === 'kids' && o.i === host.i), { o: 'kids', i: host.i, ids: [] });
  } finally {
    p.restore();
  }
});

test('F1 helper: a frame that cannot be read stays a placeholder; frame window scroll is a #doc scroll op, echo-free after tetherDomScroll', () => {
  const p = page('<!doctype html><html><head></head><body><iframe id="f"></iframe><iframe id="x"></iframe></body></html>');
  try {
    const f = withFrame(p, '<!doctype html><html><head></head><body><p>long</p></body></html>');
    const x = (p.doc as any).getElementById('x');
    Object.defineProperty(x, 'contentDocument', { get: () => null, configurable: true });
    const win = f.win as any;
    let sy = 0;
    Object.defineProperty(win, 'scrollY', { get: () => sy, configurable: true });
    Object.defineProperty(win, 'scrollX', { get: () => 0, configurable: true });
    const asked: unknown[] = [];
    win.scrollTo = (o: { top: number }) => {
      asked.push(o);
      sy = o.top;
    };
    const s = p.take({ ack: -1 });
    const xs = all(s.root).filter((n) => n.n === 'iframe');
    assert.ok(xs[1]!.box, 'another origin: a placeholder');
    const docId = xs[0]!.c![0]!.i;
    sy = 120;
    const pt = p.take({ ack: s.rev });
    assert.deepEqual(pt.ops, [{ o: 'scroll', i: docId, x: 0, y: 120 }]);
    assert.equal(tetherDomScroll({ doc: s.doc, items: [{ node: docId, x: 0, y: 300 }] }), 'ok');
    assert.equal(asked.length, 1, 'the frame window was scrolled');
    assert.equal(p.take({ ack: pt.rev }).k, 'none', 'no echo of what the phone asked for');
  } finally {
    p.restore();
  }
});

test('F1 tetherDomTap: a node in a frame is clicked at its point plus the frame content box, checked at both levels; at:{x,y} names a point inside a host', () => {
  const p = page('<!doctype html><html><head></head><body><iframe id="f"></iframe><div id="overlay"></div></body></html>');
  try {
    const g = globalThis as any;
    const f = withFrame(p, '<!doctype html><html><head></head><body><button id="go">Go</button></body></html>');
    Object.assign(p.win, { innerWidth: 390, innerHeight: 700, getComputedStyle: () => ({ display: 'block', borderLeftWidth: '2px', borderTopWidth: '2px', paddingLeft: '3px', paddingTop: '0px' }) });
    const btn = f.child.getElementById('go');
    btn.getBoundingClientRect = () => ({ left: 10, top: 10, width: 100, height: 20, right: 110, bottom: 30 });
    btn.getClientRects = () => [];
    f.host.getBoundingClientRect = () => ({ left: 50, top: 200, width: 300, height: 150, right: 350, bottom: 350 });
    Object.defineProperty(f.child.documentElement, 'clientWidth', { value: 295 });
    Object.defineProperty(f.child.documentElement, 'clientHeight', { value: 146 });
    f.child.elementFromPoint = (x: number, y: number) => (x >= 10 && x < 110 && y >= 10 && y < 30 ? btn : f.child.body);
    let covered = false;
    g.document.elementFromPoint = () => (covered ? (p.doc as any).getElementById('overlay') : f.host);
    const s = p.take({ ack: -1 });
    const id = all(s.root).find((n) => n.a?.id === 'go')!.i;
    const hostId = all(s.root).find((n) => n.n === 'iframe')!.i;
    // 50 + 2 + 3 = 55 across, 200 + 2 down.
    assert.deepEqual(tetherDomTap({ doc: s.doc, node: id, fx: 0.5, fy: 0.5, text: 'Go' }), { ok: true, x: 115, y: 222 });
    assert.deepEqual(tetherDomTap({ doc: s.doc, node: hostId, fx: 0, fy: 0, at: { x: 7, y: 8 } }), { ok: true, x: 62, y: 210 }, 'a point inside a frame of another origin');
    covered = true;
    assert.deepEqual(tetherDomTap({ doc: s.doc, node: id, fx: 0.5, fy: 0.5 }), { ok: false, why: 'covered', by: 'div#overlay' }, 'an overlay over the frame');
    covered = false;
    // The frame shows another document now: the node is gone with its document.
    f.set(parseHTML('<html><body></body></html>').document);
    assert.deepEqual(tetherDomTap({ doc: s.doc, node: id, fx: 0.5, fy: 0.5 }), { ok: false, why: 'gone' });
  } finally {
    delete (globalThis as any).document?.elementFromPoint;
    p.restore();
  }
});

test('Teams churn: two bridges taking one page each keep their own state (patches, not a snapshot per take), see each other (rv) and release only their own', () => {
  const p = page('<!doctype html><html><head></head><body><p id="x" class="a">hi</p></body></html>');
  try {
    const a = p.take({ ack: -1, owner: 'bridgeA' } as never);
    const b = p.take({ ack: -1, owner: 'bridgeB' } as never);
    assert.equal(a.k, 'snap');
    assert.equal(b.k, 'snap');
    assert.notEqual(a.doc, b.doc, 'each bridge has its own document id');
    assert.equal(b.rv, 1, 'B sees that A took a moment ago');
    // Interleaved takes: with one shared state each take made the other's ack stale (a snapshot every take).
    let ra = a.rev;
    let rb = b.rev;
    for (let k = 0; k < 4; k++) {
      const ta = p.take({ ack: ra, owner: 'bridgeA' } as never);
      const tb = p.take({ ack: rb, owner: 'bridgeB' } as never);
      assert.equal(ta.k, 'none', `A take ${k}`);
      assert.equal(tb.k, 'none', `B take ${k}`);
      assert.equal(ta.rv, 1);
      ra = ta.rev;
      rb = tb.rev;
    }
    p.doc.getElementById('x')!.setAttribute('class', 'b');
    const pa = p.take({ ack: ra, owner: 'bridgeA' } as never);
    const pb = p.take({ ack: rb, owner: 'bridgeB' } as never);
    assert.equal(pa.k, 'patch');
    assert.equal(pb.k, 'patch', 'both observers saw the change');
    assert.ok(p.win['__tetherDom:bridgeA'] && p.win['__tetherDom:bridgeB'], 'one slot per bridge');
    // A's taps and scrolls use A's ids; B's release leaves A's state and the scrollbar sheet alone.
    const pid = find(a.root, (n) => n.n === 'p')!.i;
    p.win.scrollTo = () => {};
    assert.equal(tetherDomScroll({ doc: a.doc, owner: 'bridgeA', items: [{ node: 0, x: 0, y: 0 }] }), 'ok');
    assert.equal(tetherDomScroll({ doc: a.doc, owner: 'bridgeB', items: [{ node: 0, x: 0, y: 0 }] }), 'stale');
    assert.deepEqual(tetherDomTap({ doc: a.doc, node: pid, fx: 0.5, fy: 0.5, owner: 'bridgeB' }), { ok: false, why: 'stale' }, "B's slot does not know A's document");
    assert.equal(tetherDomRelease({ owner: 'bridgeB' }), true);
    assert.equal(p.win['__tetherDom:bridgeB'], undefined);
    assert.ok(p.win['__tetherDom:bridgeA'], "A's state stays");
    assert.equal(p.take({ ack: pa.rev, owner: 'bridgeA' } as never).k, 'none', 'A goes on with patches');
  } finally {
    p.restore();
  }
});

test('Teams churn: a slot nobody took for a minute (a bridge that went away) is dropped, its observer disconnected', async () => {
  const p = page('<!doctype html><html><head></head><body><p id="x">hi</p></body></html>');
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    p.take({ ack: -1, owner: 'gone' } as never);
    const old = p.win['__tetherDom:gone'] as { attrs: Map<unknown, unknown> };
    now += 61_000;
    const t = p.take({ ack: -1, owner: 'live' } as never);
    assert.equal(t.rv, undefined, 'a bridge silent for a minute is no rival');
    assert.equal(p.win['__tetherDom:gone'], undefined, 'its slot is dropped');
    assert.deepEqual(Object.keys(p.win.__tetherDomOwners as object), ['__tetherDom:live']);
    p.doc.getElementById('x')!.setAttribute('class', 'b');
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(old.attrs.size, 0, 'its observer no longer collects mutations');
    assert.ok((p.win['__tetherDom:live'] as { attrs: Map<unknown, unknown> }).attrs.size > 0, 'the live one does');
  } finally {
    Date.now = realNow;
    p.restore();
  }
});

test('B-021 helper: a cleared field and an empty select go as empty in a snapshot, not left to their defaults', () => {
  const p = page(`<!doctype html><html><head></head><body>
    <input id="a" type="text" value="abc"><textarea id="t">default text</textarea>
    <select id="s"><option>a</option><option>b</option></select><input id="pw" type="password" value="hunter2">
  </body></html>`);
  try {
    const d = p.doc as unknown as { getElementById(id: string): El };
    Object.defineProperty(d.getElementById('a'), 'value', { value: '', configurable: true, writable: true });
    Object.defineProperty(d.getElementById('t'), 'value', { value: '', configurable: true, writable: true });
    Object.defineProperty(d.getElementById('s'), 'options', { value: [{ selected: false }, { selected: false }], configurable: true });
    const s = p.take({ ack: -1 });
    const byId = (id: string) => all(s.root).find((n) => n.a?.id === id)!;
    assert.deepEqual(byId('a').p, { value: '' });
    assert.deepEqual(byId('t').p, { value: '' });
    assert.deepEqual(byId('s').p, { selected: [] });
    assert.equal(byId('pw').p, undefined, 'a password still has no value');
    assert.doesNotMatch(JSON.stringify(s), /hunter2/);
    assert.deepEqual(p.take({ ack: s.rev }), { k: 'none', doc: s.doc, rev: s.rev });
  } finally {
    p.restore();
  }
});

test('B-059 helper: a select whose options are replaced sends its selection again, even when the selected index is unchanged', () => {
  for (const v of [
    { name: 'a: same index, new options', before: 1, html: '<option>B1</option><option>B2</option><option>B3</option>', after: 1 },
    { name: 'b: new options, one pre-selected by attribute', before: 0, html: '<option>C</option><option selected>D</option>', after: 0 },
  ]) {
    const p = page('<!doctype html><html><head></head><body><select id="s"><option>A1</option><option>A2</option><option>A3</option></select></body></html>');
    // linkedom's observer reports childList on the wrong target: queue the record the browser would send.
    const queued: unknown[] = [];
    const g = globalThis as Record<string, unknown>;
    g.MutationObserver = class {
      observe() {}
      disconnect() {}
      takeRecords() {
        return queued.splice(0);
      }
    };
    try {
      const sel = (p.doc as unknown as { getElementById(id: string): El }).getElementById('s');
      let chosen = v.before;
      Object.defineProperty(sel, 'options', { get: () => [...sel.querySelectorAll('option')].map((_: unknown, k: number) => ({ selected: k === chosen })), configurable: true });
      const s = p.take({ ack: -1 });
      const sid = all(s.root).find((n) => n.a?.id === 's')!.i;
      assert.deepEqual(all(s.root).find((n) => n.i === sid)!.p, { selected: [v.before] }, v.name);
      const old = [...sel.childNodes];
      sel.innerHTML = v.html;
      chosen = v.after;
      queued.push({ type: 'childList', target: sel, addedNodes: [...sel.childNodes], removedNodes: old });
      const patch = p.take({ ack: s.rev });
      assert.equal(patch.k, 'patch', v.name);
      const kids = patch.ops.findIndex((o: any) => o.o === 'kids' && o.i === sid);
      const prop = patch.ops.findIndex((o: any) => o.o === 'prop' && o.i === sid);
      assert.ok(kids >= 0, `${v.name}: the new options go as a kids op`);
      assert.ok(prop > kids, `${v.name}: the select's selection follows its kids op`);
      assert.deepEqual(patch.ops[prop].p, { selected: [v.after] }, v.name);
      assert.deepEqual(p.take({ ack: patch.rev }), { k: 'none', doc: patch.doc, rev: patch.rev }, `${v.name}: then nothing`);
    } finally {
      p.restore();
    }
  }
});

test('B-021 R3 helper: a button-type input without a value attribute sends no value (its label is the browser\'s)', () => {
  const p = page('<!doctype html><html><head></head><body><input id="s" type="submit"><input id="r" type="reset"><input id="b" type="button"><input id="v" type="submit" value="Go"></body></html>');
  try {
    const s = p.take({ ack: -1 });
    const byId = (id: string) => all(s.root).find((n) => n.a?.id === id)!;
    for (const id of ['s', 'r', 'b']) assert.equal(byId(id).p, undefined, `${id}: no value prop`);
    assert.deepEqual(byId('v').p, { value: 'Go' });
  } finally {
    p.restore();
  }
});

test('B-024 R2 a parent tap with the mirrored Word/Outlook text key is accepted', () => {
  const p = page('<!doctype html><html><head></head><body><p id="w">Hi<o:p></o:p> <st1:city>Oslo</st1:city></p></body></html>');
  try {
    const d = p.doc as unknown as { getElementById(id: string): El };
    const w = d.getElementById('w');
    w.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 20 });
    (globalThis as any).document.elementFromPoint = () => w;
    Object.assign(p.win, { innerWidth: 390, innerHeight: 700 });
    const s = p.take({ ack: -1 });
    const id = all(s.root).find((n) => n.a?.id === 'w')!.i;
    assert.equal(tetherDomTap({ doc: s.doc, node: id, fx: 0.5, fy: 0.5, text: 'Hi Oslo' }).ok, true);
  } finally {
    delete (globalThis as any).document?.elementFromPoint;
    p.restore();
  }
});

test('B-022 helper: focus on a field built in this take goes with it; the old field gets focus false', () => {
  const p = page('<!doctype html><html><head></head><body><input id="q" type="text"><iframe id="f"></iframe></body></html>');
  const doc = (globalThis as any).document;
  try {
    const f = withFrame(p, '<!doctype html><html><head></head><body><p>one</p></body></html>');
    const q = (p.doc as any).getElementById('q');
    Object.defineProperty(doc, 'activeElement', { value: q, configurable: true });
    const s = p.take({ ack: -1 });
    const qi = all(s.root).find((n) => n.a?.id === 'q')!.i;
    assert.deepEqual(p.take({ ack: s.rev }).k, 'none');
    // The page puts a new document with a focused field in the frame (a sign-in step).
    const next = parseHTML('<!doctype html><html><head></head><body><input id="code" type="text"></body></html>').document as any;
    Object.defineProperty(next, 'activeElement', { value: next.getElementById('code'), configurable: true });
    f.set(next);
    Object.defineProperty(doc, 'activeElement', { value: f.host, configurable: true });
    const patch = p.take({ ack: s.rev });
    assert.equal(patch.k, 'patch');
    const kids = patch.ops.find((o: any) => o.o === 'kids');
    const code = find(kids.add[0], (n) => n.a?.id === 'code')!;
    assert.deepEqual(code.p, { value: '', focus: true }, 'the new field carries its focus');
    const focusOps = patch.ops.filter((o: any) => o.o === 'prop' && o.p.focus !== undefined);
    assert.deepEqual(focusOps, [{ o: 'prop', i: qi, p: { focus: false } }], 'the old field loses its mark; no second true');
    assert.deepEqual(p.take({ ack: patch.rev }).k, 'none', 'and then nothing');
  } finally {
    delete doc?.activeElement;
    p.restore();
  }
});
