import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DomNode } from '@aside-tether/protocol';
import { parseHTML } from 'linkedom';
import { tetherDomTake } from './dom-helper.ts';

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
