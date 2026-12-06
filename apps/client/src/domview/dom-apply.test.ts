import assert from 'node:assert/strict';
import { test } from 'node:test';
import { domTextKey, type DomNode, type DomSnapshot } from '@aside-tether/protocol';
import { parseHTML } from 'linkedom';
import { DomMirror } from './dom-apply.ts';

const SHELL = '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"></head><body></body></html>';

function mirror() {
  const { document } = parseHTML(SHELL);
  return { doc: document as unknown as Document, m: new DomMirror(document as unknown as Document) };
}

const snapshot = (body: DomNode[], extra: Partial<DomSnapshot> = {}): DomSnapshot => ({
  doc: 1,
  url: 'https://site.test/',
  root: { i: 1, n: 'html', a: { lang: 'en' }, c: [{ i: 2, n: 'head', c: [{ i: 3, n: 'title', c: [{ i: 4, n: '#t', v: 'T' }] }] }, { i: 5, n: 'body', c: body }] },
  styles: [],
  scroll: { x: 0, y: 120 },
  ...extra,
});

/** The page part of the mirror (the mirror's own adopted-styles element left out). */
const pageHtml = (doc: Document) => {
  const clone = doc.documentElement.cloneNode(true) as Element;
  for (const own of [...clone.querySelectorAll('[data-tether]')]) own.remove();
  return clone.outerHTML;
};

const EVIL: DomNode[] = [
  { i: 10, n: 'script', c: [{ i: 11, n: '#t', v: 'alert(1)' }] },
  { i: 12, n: 'img', a: { src: 'javascript:alert(1)', onerror: 'alert(1)', alt: 'x' } },
  { i: 13, n: 'a', a: { href: 'javascript:alert(1)', onclick: 'alert(1)' }, c: [{ i: 14, n: '#t', v: 'link' }] },
  { i: 15, n: 'base', a: { href: 'https://evil.test/' } },
  { i: 16, n: 'meta', a: { 'http-equiv': 'refresh', content: '0;url=https://evil.test' } },
  { i: 17, n: 'object', a: { data: 'https://evil.test/x.swf' } },
  { i: 18, n: 'form', a: { action: 'https://evil.test/steal', target: '_top' }, c: [{ i: 19, n: 'button', a: { formaction: 'javascript:alert(1)' } }] },
  { i: 20, n: 'svg:svg', c: [{ i: 21, n: 'svg:script', c: [{ i: 22, n: '#t', v: 'alert(1)' }] }, { i: 23, n: 'svg:set', a: { attributeName: 'href', to: 'javascript:alert(1)' } }] },
  { i: 24, n: 'div', a: { style: 'background:url(https://evil.test/beacon.gif)', 'data-x': '1' } },
  { i: 25, n: 'style', v: '@import "https://evil.test/a.css"; p { background: url(https://evil.test/b.png) }' },
  { i: 26, n: 'iframe', a: { srcdoc: '<script>alert(1)</script>' } },
];

function assertClean(html: string) {
  assert.doesNotMatch(html, /<script|<base|<meta|<object|<iframe|<set/i);
  assert.doesNotMatch(html, /javascript:/i);
  assert.doesNotMatch(html, /\son[a-z]+=/i);
  assert.doesNotMatch(html, /evil\.test/);
  assert.doesNotMatch(html, /formaction|action=|target=|srcdoc/i);
}

test('M16 a snapshot is built with DOM calls only, sanitised, and its scroll is returned', () => {
  const { doc, m } = mirror();
  const scroll = m.load(snapshot([{ i: 30, n: 'p', a: { class: 'lead' }, c: [{ i: 31, n: '#t', v: '<b>not markup</b>' }] }, ...EVIL], { styles: ['.lead { color: red }'] }));
  assert.deepEqual(scroll, { x: 0, y: 120 });
  assert.equal(doc.documentElement.getAttribute('lang'), 'en');
  const p = m.node(30) as Element;
  assert.equal(p.getAttribute('class'), 'lead');
  assert.equal(p.textContent, '<b>not markup</b>', 'text stays text');
  assert.equal(p.querySelector('b'), null);
  assertClean(doc.documentElement.outerHTML);
  assert.equal(m.node(10), undefined);
  assert.equal((m.node(12) as Element).getAttribute('alt'), 'x');
  assert.equal((m.node(20) as Element).namespaceURI, 'http://www.w3.org/2000/svg');
  const adopted = doc.documentElement.lastElementChild!;
  assert.equal(adopted.getAttribute('data-tether'), 'adopted');
  assert.match(adopted.textContent!, /\.lead \{ color: red \}/);
  assert.equal(doc.querySelector('head title')?.textContent, 'T');
});

test('M16 canvas, video and iframes become placeholders of their size', () => {
  const { m } = mirror();
  m.load(snapshot([{ i: 40, n: 'video', a: { class: 'v', src: '/res/k/1', autoplay: '' }, box: [320, 180] }, { i: 41, n: 'canvas', box: [100, 50] }]));
  const v = m.node(40) as Element;
  assert.equal(v.localName, 'div');
  assert.equal(v.getAttribute('data-tether-box'), 'video');
  assert.equal(v.getAttribute('class'), 'v');
  assert.equal(v.getAttribute('src'), null);
  assert.match(v.getAttribute('style')!, /width:320px;height:180px/);
  assert.equal((m.node(41) as Element).getAttribute('data-tether-box'), 'canvas');
});

test('M16 an open shadow root is attached, with its adopted CSS, and patched like any parent', () => {
  const { m } = mirror();
  m.load(snapshot([{ i: 50, n: 'mdn-header', c: [{ i: 51, n: '#shadow', v: ':host { display: block }', c: [{ i: 52, n: 'nav', c: [{ i: 53, n: '#t', v: 'menu' }] }] }, { i: 54, n: 'span', c: [{ i: 55, n: '#t', v: 'light' }] }] }]));
  const host = m.node(50) as Element;
  const root = host.shadowRoot!;
  assert.ok(root, 'shadow root attached');
  assert.equal(m.node(51), root);
  assert.equal(root.querySelector('nav')?.textContent, 'menu');
  assert.match(root.querySelector('style')!.textContent!, /:host/);
  assert.equal(host.children.length, 1, 'the light child stays a child');
  const r = m.apply({ doc: 1, ops: [{ o: 'kids', i: 51, ids: [52, 56], add: [{ i: 56, n: 'p', c: [{ i: 57, n: '#t', v: 'new' }] }] }, { o: 'css', i: 51, v: ':host { color: red }' }] });
  assert.equal(r.ok, true);
  assert.deepEqual([...root.children].map((e) => e.localName), ['style', 'nav', 'p']);
  assert.match(root.querySelector('style')!.textContent!, /color: red/);
  // A kids op on the host lists the shadow first; the shadow is not inserted as a child.
  assert.equal(m.apply({ doc: 1, ops: [{ o: 'kids', i: 50, ids: [51, 54] }] }).ok, true);
  assert.equal(host.children.length, 1);
});

test('M16 kids ops insert, move and remove; the adopted styles stay last', () => {
  const { doc, m } = mirror();
  m.load(snapshot([{ i: 60, n: 'ul', c: [1, 2, 3].map((k) => ({ i: 60 + k, n: 'li', c: [{ i: 70 + k, n: '#t', v: `item ${k}` }] })) }]));
  const ul = m.node(60) as Element;
  const r = m.apply({ doc: 1, ops: [{ o: 'kids', i: 60, ids: [63, 64, 61], add: [{ i: 64, n: 'li', c: [{ i: 74, n: '#t', v: 'item 4' }] }] }] });
  assert.equal(r.ok, true);
  assert.deepEqual([...ul.children].map((li) => li.textContent), ['item 3', 'item 4', 'item 1']);
  assert.equal(m.node(62), undefined, 'a removed node is forgotten');
  assert.equal(m.node(72), undefined, 'with its subtree');
  // A new body: the html element's children change, the mirror's own styles stay at the end.
  m.apply({ doc: 1, ops: [{ o: 'kids', i: 1, ids: [2, 80], add: [{ i: 80, n: 'body', c: [{ i: 81, n: '#t', v: 'next' }] }] }] });
  assert.equal(doc.body?.textContent, 'next');
  assert.equal(doc.documentElement.lastElementChild!.getAttribute('data-tether'), 'adopted');
});

test('M16 attr, text, css, styles and scroll ops', () => {
  const { doc, m } = mirror();
  m.load(snapshot([{ i: 90, n: 'p', a: { class: 'a' }, c: [{ i: 91, n: '#t', v: 'one' }] }, { i: 92, n: 'style', v: 'p{}' }]));
  const r = m.apply({
    doc: 1,
    ops: [
      { o: 'attr', i: 90, k: 'class', v: 'b' },
      { o: 'attr', i: 90, k: 'title', v: 'hi' },
      { o: 'text', i: 91, v: 'two' },
      { o: 'css', i: 92, v: 'p { color: blue }' },
      { o: 'styles', v: ['.z{}'] },
      { o: 'scroll', i: 0, x: 0, y: 10 },
      { o: 'scroll', i: 0, x: 0, y: 30 },
    ],
  });
  assert.deepEqual(r, { ok: true, scroll: { x: 0, y: 30 }, scrolls: [], focused: [] });
  const p = m.node(90) as Element;
  assert.equal(p.getAttribute('class'), 'b');
  assert.equal(p.getAttribute('title'), 'hi');
  assert.equal(p.textContent, 'two');
  assert.equal((m.node(92) as Element).textContent, 'p { color: blue }');
  assert.match(doc.documentElement.lastElementChild!.textContent!, /\.z\{\}/);
  m.apply({ doc: 1, ops: [{ o: 'attr', i: 90, k: 'title', v: null }] });
  assert.equal(p.hasAttribute('title'), false);
});

test('M16 injection through patches is sanitised like snapshots', () => {
  const { doc, m } = mirror();
  m.load(snapshot([{ i: 100, n: 'div' }, { i: 101, n: 'img', a: { src: '/res/k/1' } }, { i: 102, n: 'style', v: '' }]));
  const r = m.apply({
    doc: 1,
    ops: [
      { o: 'kids', i: 100, ids: EVIL.map((n) => n.i), add: EVIL },
      { o: 'attr', i: 101, k: 'onerror', v: 'alert(1)' },
      { o: 'attr', i: 101, k: 'src', v: 'javascript:alert(1)' },
      { o: 'attr', i: 100, k: 'style', v: 'background:url(https://evil.test/x)' },
      { o: 'css', i: 102, v: '@import "https://evil.test/a.css";' },
      { o: 'styles', v: ['body{background:url(https://evil.test/y)}'] },
    ],
  });
  assert.equal(r.ok, true, 'ids the sanitiser dropped are not an error');
  assertClean(doc.documentElement.outerHTML);
  const img = m.node(101) as Element;
  assert.equal(img.hasAttribute('onerror'), false);
  assert.equal(img.hasAttribute('src'), false, 'an unsafe new value removes the old one');
});

test('M16 a patch for another document, or an unknown node, does not fit: the view waits for a snapshot', () => {
  const { m } = mirror();
  assert.equal(m.apply({ doc: 1, ops: [] }).ok, false, 'nothing loaded yet');
  m.load(snapshot([{ i: 110, n: 'p' }]));
  assert.equal(m.apply({ doc: 2, ops: [{ o: 'text', i: 4, v: 'x' }] }).ok, false);
  assert.equal(m.apply({ doc: 1, ops: [{ o: 'text', i: 999, v: 'x' }] }).ok, false);
  assert.equal(m.apply({ doc: 1, ops: [{ o: 'kids', i: 110, ids: [998] }] }).ok, false);
});

test('M16 form controls show the laptop values and are read-only', () => {
  const { m } = mirror();
  m.load(snapshot([{ i: 120, n: 'input', a: { type: 'text' }, p: { value: 'typed' } }, { i: 121, n: 'input', a: { type: 'checkbox' }, p: { checked: true } }]));
  const input = m.node(120) as HTMLInputElement;
  assert.equal(input.getAttribute('value'), 'typed');
  assert.equal(input.hasAttribute('readonly'), true);
  assert.equal((m.node(121) as Element).hasAttribute('checked'), true);
});

test('M16 a snapshot replaces what was shown; clear() empties the mirror', () => {
  const { doc, m } = mirror();
  m.load(snapshot([{ i: 130, n: 'p', c: [{ i: 131, n: '#t', v: 'first' }] }]));
  m.load({ ...snapshot([{ i: 5, n: 'p', c: [{ i: 6, n: '#t', v: 'second' }] }]), doc: 2 });
  assert.equal(m.node(130), undefined);
  assert.equal(m.docId, 2);
  assert.match(pageHtml(doc), /second/);
  assert.doesNotMatch(pageHtml(doc), /first/);
  m.clear();
  assert.equal(m.docId, null);
  assert.equal(doc.documentElement.childNodes.length, 0);
});

test('M16 what the laptop does not display stays hidden in the mirror', () => {
  const { doc, m } = mirror();
  m.load(snapshot([{ i: 140, n: 'div', a: { id: 'onetrust-consent-sdk', 'data-tether-hidden': '' } }]));
  assert.equal((m.node(140) as Element).hasAttribute('data-tether-hidden'), true);
  assert.match(doc.documentElement.lastElementChild!.textContent!, /\[data-tether-hidden\]\{display:none!important\}/);
  m.apply({ doc: 1, ops: [{ o: 'attr', i: 140, k: 'data-tether-hidden', v: null }] });
  assert.equal((m.node(140) as Element).hasAttribute('data-tether-hidden'), false);
});

// ---------------------------------------------------------------- Phase 2: interaction

test('M16b prop ops: typed values, checkboxes, selects and the laptop focus ring', () => {
  const { m } = mirror();
  m.load(
    snapshot([
      { i: 140, n: 'input', a: { type: 'text' }, p: { value: 'a', focus: true } },
      { i: 141, n: 'input', a: { type: 'checkbox' } },
      { i: 142, n: 'select', c: [{ i: 143, n: 'option', c: [{ i: 144, n: '#t', v: 'x' }] }, { i: 145, n: 'option', c: [{ i: 146, n: '#t', v: 'y' }] }] },
      { i: 147, n: 'textarea' },
    ]),
  );
  const input = m.node(140) as HTMLInputElement;
  assert.equal(input.hasAttribute('data-tether-focus'), true, 'focus from the snapshot');
  const r = m.apply({
    doc: 1,
    ops: [
      { o: 'prop', i: 140, p: { value: 'ab' } },
      { o: 'prop', i: 141, p: { checked: true } },
      { o: 'prop', i: 142, p: { selected: [1] } },
      { o: 'prop', i: 140, p: { focus: false } },
      { o: 'prop', i: 147, p: { value: 'note', focus: true } },
    ],
  });
  assert.equal(r.ok, true);
  assert.equal(input.getAttribute('value'), 'ab');
  assert.equal(input.hasAttribute('data-tether-focus'), false);
  assert.equal((m.node(141) as Element).hasAttribute('checked'), true);
  assert.equal((m.node(145) as Element).hasAttribute('selected'), true);
  assert.equal((m.node(143) as Element).hasAttribute('selected'), false);
  assert.deepEqual(r.focused, [m.node(147)]);
  assert.equal(m.apply({ doc: 1, ops: [{ o: 'prop', i: 999, p: { value: 'x' } }] }).ok, false, 'an unknown node breaks the chain');
});

test('M16b the page cannot make the mirror editable: readonly stays, contenteditable is only a marker', () => {
  const { m } = mirror();
  m.load(snapshot([{ i: 150, n: 'input', a: { type: 'text', readonly: '' } }, { i: 151, n: 'div', a: { contenteditable: 'true' } }, { i: 152, n: 'textarea' }]));
  const input = m.node(150) as Element;
  assert.equal(input.hasAttribute('readonly'), true);
  assert.equal(input.hasAttribute('data-tether-readonly'), true, "the page's own readonly");
  m.apply({ doc: 1, ops: [{ o: 'attr', i: 150, k: 'readonly', v: null }, { o: 'attr', i: 152, k: 'readonly', v: null }, { o: 'attr', i: 151, k: 'contenteditable', v: 'plaintext-only' }] });
  assert.equal(input.hasAttribute('readonly'), true, 'still read-only in the mirror');
  assert.equal(input.hasAttribute('data-tether-readonly'), false, 'but no longer on the laptop');
  assert.equal((m.node(152) as Element).hasAttribute('readonly'), true);
  const div = m.node(151) as Element;
  assert.equal(div.hasAttribute('contenteditable'), false);
  assert.equal(div.getAttribute('data-tether-editable'), 'plaintext-only');
  m.apply({ doc: 1, ops: [{ o: 'attr', i: 151, k: 'contenteditable', v: null }] });
  assert.equal(div.hasAttribute('data-tether-editable'), false);
});

test('M16b element scroll ops come back in order for the view to apply; ids map both ways', () => {
  const { m } = mirror();
  m.load(snapshot([{ i: 160, n: 'div', c: [{ i: 161, n: 'p' }] }], { scrolls: [{ i: 160, x: 0, y: 40 }] }));
  const r = m.apply({ doc: 1, ops: [{ o: 'scroll', i: 160, x: 0, y: 90 }, { o: 'scroll', i: 0, x: 0, y: 5 }, { o: 'scroll', i: 160, x: 0, y: 95 }] });
  assert.deepEqual(r.scroll, { x: 0, y: 5 });
  assert.deepEqual(r.scrolls, [{ i: 160, x: 0, y: 90 }, { i: 160, x: 0, y: 95 }]);
  const div = m.node(160) as Element;
  assert.equal(m.setScroll(160, 0, 95), true);
  assert.equal(div.scrollTop, 95);
  assert.equal(m.idOf(div), 160);
  assert.equal(m.idOf(m.doc.querySelector('[data-tether]')!), undefined, "the mirror's own nodes have no id");
});

/** F1: a mirror whose frame elements get their own (linkedom) documents, as about:blank frames do in a browser. */
function framedMirror() {
  const t = mirror();
  const docs = new Map<Element, Document>();
  t.m.frameDocOf = (host) => {
    let d = docs.get(host);
    if (!d) docs.set(host, (d = parseHTML('<!doctype html><html><head></head><body></body></html>').document as unknown as Document));
    return d;
  };
  const docIn = (host: Element) => docs.get(host)!;
  return { ...t, docs, docIn };
}

const frameDoc = (i: number, body: DomNode[]): DomNode => ({ i, n: '#doc', u: 'about:srcdoc', b: 'https://site.test/', v: 'p{color:red}', c: [{ i: i + 1, n: 'html', c: [{ i: i + 2, n: 'head' }, { i: i + 3, n: 'body', c: body }] }] });

test('F1 a frame host is the mirror\'s own sandboxed iframe (no src, srcdoc, allow, name); its #doc is built in the frame document, scripts and handlers dead there too', () => {
  const { doc, m, docIn } = framedMirror();
  const host: DomNode = {
    i: 30,
    n: 'iframe',
    a: { class: 'consent', id: 'f', src: '/res/k/1', srcdoc: '<script>alert(1)</script>', sandbox: 'allow-scripts allow-same-origin', allow: 'camera', name: 'x', onload: 'alert(1)', style: 'border:0;background:url(https://evil.test/x.png)', width: '300', height: 'javascript:1' },
    c: [frameDoc(40, [{ i: 50, n: 'p', a: { id: 'inside', onclick: 'alert(1)' }, c: [{ i: 51, n: '#t', v: 'Accept' }] }, ...EVIL.map((n) => ({ ...n, i: n.i + 1000 }))])],
  };
  m.load(snapshot([host]));
  const el = doc.querySelector('iframe')!;
  assert.ok(el, 'a real frame element');
  assert.equal(el.getAttribute('sandbox'), 'allow-same-origin', 'the mirror sandbox, never the page one');
  for (const k of ['src', 'srcdoc', 'allow', 'name', 'onload']) assert.equal(el.getAttribute(k), null, k);
  assert.equal(el.getAttribute('class'), 'consent');
  assert.equal(el.getAttribute('width'), '300');
  assert.equal(el.getAttribute('height'), null, 'only numbers for a size');
  assert.doesNotMatch(el.getAttribute('style') ?? '', /evil/);
  const fd = docIn(el);
  const p = fd.getElementById('inside')!;
  assert.equal(p.textContent, 'Accept');
  assert.equal(p.getAttribute('onclick'), null);
  assert.equal(m.node(50), p, 'one id space with the page');
  assert.equal(m.node(40), fd, 'the #doc id is the frame document');
  assert.equal(m.idOf(fd), 40);
  const html = fd.documentElement.outerHTML;
  assert.doesNotMatch(html, /<script|onerror|onclick|javascript:|evil\.test|<base|http-equiv|<object/i);
  assert.match(fd.querySelector('style[data-tether]')!.textContent!, /p\{color:red\}/, 'its adopted CSS');
  // A later op cannot give the host a source or another sandbox, nor take the sandbox off.
  const r = m.apply({ doc: 1, ops: [
    { o: 'attr', i: 30, k: 'src', v: '/res/k/2' },
    { o: 'attr', i: 30, k: 'sandbox', v: 'allow-scripts' },
    { o: 'attr', i: 30, k: 'sandbox', v: null },
    { o: 'attr', i: 30, k: 'srcdoc', v: '<script>alert(1)</script>' },
    { o: 'attr', i: 30, k: 'class', v: 'shown' },
    { o: 'attr', i: 50, k: 'onclick', v: 'alert(2)' },
    { o: 'kids', i: 43, ids: [50, 60], add: [{ i: 60, n: 'script', c: [{ i: 61, n: '#t', v: 'alert(3)' }] }] },
  ] });
  assert.equal(r.ok, true);
  assert.equal(el.getAttribute('src'), null);
  assert.equal(el.getAttribute('srcdoc'), null);
  assert.equal(el.getAttribute('sandbox'), 'allow-same-origin');
  assert.equal(el.getAttribute('class'), 'shown');
  assert.equal(p.getAttribute('onclick'), null);
  assert.equal(fd.querySelector('script'), null);
});

test('F1 a frame that loads another document, a placeholder that gets a #doc, a #doc anywhere else, and a removed host', () => {
  const { doc, m, docIn } = framedMirror();
  m.load(snapshot([
    { i: 30, n: 'iframe', c: [frameDoc(40, [{ i: 50, n: 'p', c: [{ i: 51, n: '#t', v: 'one' }] }])] },
    { i: 31, n: 'iframe', a: { class: 'xo', src: 'https://other.test/' }, box: [300, 150] },
    { i: 32, n: 'div' },
  ]));
  const el = doc.querySelector('iframe')!;
  // Navigation inside the frame: a new #doc replaces the old one; the old ids are gone.
  let r = m.apply({ doc: 1, ops: [{ o: 'kids', i: 30, ids: [70], add: [frameDoc(70, [{ i: 80, n: 'p', c: [{ i: 81, n: '#t', v: 'two' }] }])] }, { o: 'text', i: 81, v: 'two!' }] });
  assert.equal(r.ok, true);
  assert.equal(docIn(el).body.textContent, 'two!');
  assert.equal(m.node(50), undefined);
  // The placeholder of a frame of another origin becomes a frame when its document arrives.
  assert.ok(doc.querySelector('[data-tether-box]'));
  r = m.apply({ doc: 1, ops: [{ o: 'kids', i: 31, ids: [2 ** 32 + 9], add: [frameDoc(2 ** 32 + 9, [{ i: 2 ** 32 + 20, n: 'b', c: [{ i: 2 ** 32 + 21, n: '#t', v: 'consent' }] }])] }] });
  assert.equal(r.ok, true);
  const up = doc.querySelectorAll('iframe')[1]!;
  assert.equal(up.getAttribute('class'), 'xo');
  assert.equal(up.getAttribute('src'), null);
  assert.equal(up.getAttribute('sandbox'), 'allow-same-origin');
  assert.equal(docIn(up).body.textContent, 'consent');
  assert.equal(doc.querySelector('[data-tether-box]'), null);
  // A #doc under anything but a frame host is never built.
  r = m.apply({ doc: 1, ops: [{ o: 'kids', i: 32, ids: [90], add: [frameDoc(90, [{ i: 95, n: 'p' }])] }] });
  assert.equal(m.node(90), undefined);
  // The host leaves: its document's ids go with it.
  r = m.apply({ doc: 1, ops: [{ o: 'kids', i: 5, ids: [31, 32] }] });
  assert.equal(r.ok, true);
  assert.equal(m.node(80), undefined);
  assert.equal(m.node(70), undefined);
  assert.equal(m.node(2 ** 32 + 20)?.textContent, 'consent');
});

test('F1 #4 removing (or invalidating) a size on a frame host takes it off; a placeholder\'s attributes follow too', () => {
  const { doc, m, docIn } = framedMirror();
  m.load(snapshot([
    { i: 30, n: 'iframe', a: { width: '300', height: '200', frameborder: '0', class: 'c' }, c: [frameDoc(40, [{ i: 50, n: 'p' }])] },
    { i: 31, n: 'iframe', a: { width: '120', class: 'xo' }, box: [120, 60] },
  ]));
  const el = doc.querySelector('iframe')!;
  assert.equal(el.getAttribute('width'), '300');
  assert.ok(m.apply({ doc: 1, ops: [{ o: 'attr', i: 30, k: 'width', v: null }, { o: 'attr', i: 30, k: 'height', v: 'auto' }, { o: 'attr', i: 30, k: 'frameborder', v: null }, { o: 'attr', i: 30, k: 'src', v: 'https://evil.test/' }] }).ok);
  assert.equal(el.hasAttribute('width'), false, 'removed on the host');
  assert.equal(el.hasAttribute('height'), false, 'a value the mirror cannot read is not left at the old size');
  assert.equal(el.hasAttribute('frameborder'), false);
  assert.equal(el.getAttribute('class'), 'c');
  assert.equal(el.hasAttribute('src'), false);
  assert.equal(el.getAttribute('sandbox'), 'allow-same-origin');
  // The placeholder of a frame of another origin: its latest attributes are what the frame gets when its document arrives.
  m.apply({ doc: 1, ops: [{ o: 'attr', i: 31, k: 'width', v: null }, { o: 'attr', i: 31, k: 'height', v: '90' }] });
  m.apply({ doc: 1, ops: [{ o: 'kids', i: 31, ids: [2 ** 32 + 9], add: [frameDoc(2 ** 32 + 9, [{ i: 2 ** 32 + 20, n: 'b' }])] }] });
  const up = doc.querySelectorAll('iframe')[1]!;
  assert.equal(up.hasAttribute('width'), false);
  assert.equal(up.getAttribute('height'), '90');
  assert.equal(up.getAttribute('class'), 'xo');
  assert.ok(docIn(up));
});

// ---------------------------------------------------------------- F2 canvas/video pictures

const SRC = '/res/k3y_-AB/S1f';

test('F2 a pic op paints a canvas still into its placeholder; a crop is a background offset by the box in the viewport shot', () => {
  const { doc, m } = mirror();
  m.load(snapshot([
    { i: 30, n: 'canvas', a: { class: 'chart', style: 'margin:4px' }, box: [360, 180] },
    { i: 31, n: 'canvas', box: [200, 100], pic: { src: SRC, w: 200, h: 100, crop: [10, 400, 411, 800] } },
    { i: 32, n: 'video', box: [360, 200] },
  ]));
  const c = m.node(30) as Element;
  assert.equal(c.getAttribute('data-tether-box'), 'canvas');
  assert.ok(m.apply({ doc: 1, ops: [{ o: 'pic', i: 30, pic: { src: SRC, w: 300, h: 150 } }] }).ok);
  assert.equal(c.getAttribute('style'), `margin:4px;width:300px;height:150px;background:url("${SRC}") 0 0/100% 100% no-repeat border-box`);
  assert.equal(c.getAttribute('data-tether-pic'), '');
  assert.equal(c.getAttribute('class'), 'chart');
  // A snapshot's pic (a shot crop).
  const s = m.node(31) as Element;
  assert.match(s.getAttribute('style')!, /background:#eef0f3 url\("\/res\/k3y_-AB\/S1f"\) -10px -400px\/411px 800px no-repeat border-box$/);
  assert.equal(s.getAttribute('data-tether-pic'), 'shot');
  // A video still is fitted, on black; the ▶ badge is CSS on [data-tether-box=video][data-tether-pic].
  m.apply({ doc: 1, ops: [{ o: 'pic', i: 32, pic: { src: SRC, w: 360, h: 200 } }] });
  assert.match((m.node(32) as Element).getAttribute('style')!, /background:#000 url\(".*"\) center\/contain/);
  // null: the plain placeholder again, at the last size.
  m.apply({ doc: 1, ops: [{ o: 'pic', i: 30, pic: null }] });
  assert.equal(c.getAttribute('style'), 'margin:4px;width:300px;height:150px');
  assert.equal(c.hasAttribute('data-tether-pic'), false);
  assert.ok(!doc.documentElement.outerHTML.includes('<img'), 'no image element: the placeholder itself shows it');
});

test('P-html-framecanvas a crop with a clip shows the shot only inside the clip; the rest of the box is the placeholder colour', () => {
  const { m } = mirror();
  m.load(snapshot([{ i: 30, n: 'canvas', box: [374, 240] }]));
  const c = m.node(30) as Element;
  m.apply({ doc: 1, ops: [{ o: 'pic', i: 30, pic: { src: SRC, w: 374, h: 240, crop: [8, 240, 400, 800], clip: [0, 60, 374, 180] } as never }] });
  const g = 'linear-gradient(#eef0f3,#eef0f3)';
  assert.equal(
    c.getAttribute('style'),
    `width:374px;height:240px;background:${g} 0px 0px/374px 60px no-repeat border-box,#eef0f3 url("${SRC}") -8px -240px/400px 800px no-repeat border-box`,
    'the 60 px above the frame (the page around it) are covered; size and alignment as without a clip',
  );
  m.apply({ doc: 1, ops: [{ o: 'pic', i: 30, pic: { src: SRC, w: 374, h: 240, crop: [8, 240, 400, 800], clip: [10, 20, 300, 200] } as never }] });
  const bands = c.getAttribute('style')!.match(/linear-gradient\([^)]*\) [^,]*/g);
  assert.deepEqual(bands, [`${g} 0px 0px/374px 20px no-repeat border-box`, `${g} 0px 220px/374px 20px no-repeat border-box`, `${g} 0px 20px/10px 200px no-repeat border-box`, `${g} 310px 20px/64px 200px no-repeat border-box`]);
});

test('F2 pic injection: only /res URLs and numbers reach the style; pics on anything but a canvas/video placeholder (or a frame\'s crop) do nothing', () => {
  const { doc, m } = mirror();
  m.load(snapshot([
    { i: 30, n: 'canvas', box: [100, 100] },
    { i: 33, n: 'div', a: { style: 'color:red' }, c: [{ i: 34, n: '#t', v: 'x' }] },
    { i: 35, n: 'iframe', box: [100, 100] },
    { i: 36, n: 'canvas', box: [10, 10], pic: { src: 'javascript:alert(1)', w: 1, h: 1 } },
  ]));
  const c = m.node(30) as Element;
  const before = c.getAttribute('style');
  const bad: unknown[] = [
    { src: 'javascript:alert(1)', w: 1, h: 1 },
    { src: 'https://evil.test/a.jpg', w: 1, h: 1 },
    { src: 'data:image/svg+xml,<svg onload=alert(1)>', w: 1, h: 1 },
    { src: '/res/k/S1"),url(https://evil.test/b', w: 1, h: 1 },
    { src: '/res/k/S1#x', w: 1, h: 1 },
    { src: '/res/k/../../ws', w: 1, h: 1 },
    { src: '//evil.test/res/k/S1', w: 1, h: 1 },
    { src: SRC, w: '1;background:url(https://evil.test/c)', h: 1 },
    { src: SRC, w: 1, h: 1, crop: ['0px;behavior:url(x)', 0, 1, 1] },
    { src: SRC, w: 1, h: 1, crop: [0, 0, 1] },
    { src: SRC, w: 1, h: 1, crop: 'x' },
    { src: SRC, w: 1, h: 1, crop: [0, 0, 1, 1], clip: [0, 0, 1] },
    { src: SRC, w: 1, h: 1, crop: [0, 0, 1, 1], clip: ['0;background:url(x)', 0, 1, 1] },
    { src: SRC, w: NaN, h: 1 },
    'string',
    42,
  ];
  for (const pic of bad) {
    assert.ok(m.apply({ doc: 1, ops: [{ o: 'pic', i: 30, pic: pic as never }] }).ok);
    assert.equal(c.getAttribute('style'), before, JSON.stringify(pic));
    assert.equal(c.hasAttribute('data-tether-pic'), false);
  }
  assert.equal((m.node(36) as Element).hasAttribute('data-tether-pic'), false, 'a bad pic in a snapshot is dropped');
  m.apply({ doc: 1, ops: [{ o: 'pic', i: 33, pic: { src: SRC, w: 1, h: 1 } }, { o: 'pic', i: 35, pic: { src: SRC, w: 1, h: 1 } }, { o: 'pic', i: 34, pic: { src: SRC, w: 1, h: 1 } }] });
  assert.equal((m.node(33) as Element).getAttribute('style'), 'color:red');
  assert.equal((m.node(35) as Element).hasAttribute('data-tether-pic'), false);
  assert.ok(!doc.documentElement.outerHTML.includes('evil'));
  assert.ok(!doc.documentElement.outerHTML.includes('javascript'));
  // Huge numbers are clamped, not passed on as written.
  m.apply({ doc: 1, ops: [{ o: 'pic', i: 30, pic: { src: SRC, w: 1e300, h: 2, crop: [1e300, -1e300, 0, 5] } }] });
  assert.match(c.getAttribute('style')!, /width:100000px;height:2px;background:#eef0f3 url\("\/res\/k3y_-AB\/S1f"\) -1000000px 1000000px\/1px 5px/);
});

test('H4 a frame host whose document went away is a placeholder again (never a blank frame), shows a shot crop with a badge, and becomes a frame when a #doc comes', () => {
  const { doc, m, docIn } = framedMirror();
  m.load(snapshot([{ i: 30, n: 'iframe', a: { class: 'cal', title: 'Calendar', width: '400', height: '700' }, c: [frameDoc(40, [{ i: 50, n: 'p', c: [{ i: 51, n: '#t', v: 'loading' }] }])] }]));
  assert.ok(docIn(doc.querySelector('iframe')!));
  // The frame went to another site: the helper sends a kids op with no document.
  assert.ok(m.apply({ doc: 1, ops: [{ o: 'kids', i: 30, ids: [] }] }).ok);
  assert.equal(doc.querySelector('iframe'), null, 'no blank frame');
  const ph = m.node(30) as Element;
  assert.equal(ph.getAttribute('data-tether-box'), 'iframe');
  assert.equal(ph.getAttribute('class'), 'cal');
  assert.match(ph.getAttribute('style')!, /width:400px;height:700px$/);
  assert.equal(m.node(50), undefined, 'the old document\'s ids are gone');
  // A crop of the viewport shot; a crop is all a frame takes.
  m.apply({ doc: 1, ops: [{ o: 'pic', i: 30, pic: { src: SRC, w: 400, h: 700 } }] });
  assert.equal(ph.hasAttribute('data-tether-pic'), false, 'not a crop: nothing');
  m.apply({ doc: 1, ops: [{ o: 'pic', i: 30, pic: { src: SRC, w: 400, h: 700, crop: [0, 60, 412, 797] } }] });
  assert.equal(ph.getAttribute('data-tether-pic'), 'shot');
  assert.match(ph.getAttribute('style')!, /background:#eef0f3 url\("\/res\/k3y_-AB\/S1f"\) 0px -60px\/412px 797px/);
  // Its attributes follow, and a document that arrives later makes it a frame again.
  m.apply({ doc: 1, ops: [{ o: 'attr', i: 30, k: 'title', v: 'Day' }, { o: 'kids', i: 30, ids: [2 ** 32 + 9], add: [frameDoc(2 ** 32 + 9, [{ i: 2 ** 32 + 20, n: 'b', c: [{ i: 2 ** 32 + 21, n: '#t', v: 'agenda' }] }])] }] });
  const up = doc.querySelector('iframe')!;
  assert.equal(up.getAttribute('title'), 'Day');
  assert.equal(up.getAttribute('sandbox'), 'allow-same-origin');
  assert.equal(docIn(up).body.textContent, 'agenda');
});

test('M3 a video with no still yet shows its poster (a /res URL only); its still replaces it, and null brings the poster back', () => {
  const { m } = mirror();
  m.load(snapshot([
    { i: 30, n: 'video', a: { poster: SRC, class: 'v' }, box: [360, 200] },
    { i: 31, n: 'video', a: { poster: 'https://evil.test/p.jpg' }, box: [100, 50] },
    { i: 32, n: 'video', a: { poster: '/res/k/1"),url(https://evil.test/x' }, box: [100, 50] },
  ]));
  const v = m.node(30) as Element;
  assert.equal(v.getAttribute('style'), `width:360px;height:200px;background:#000 url("${SRC}") center/contain no-repeat border-box`);
  assert.equal(v.getAttribute('data-tether-pic'), 'poster', 'the ▶ badge, no hatching');
  for (const id of [31, 32]) {
    assert.equal((m.node(id) as Element).getAttribute('style'), 'width:100px;height:50px');
    assert.equal((m.node(id) as Element).hasAttribute('data-tether-pic'), false);
  }
  m.apply({ doc: 1, ops: [{ o: 'pic', i: 30, pic: { src: '/res/k3y_-AB/S2a', w: 360, h: 200 } }] });
  assert.match(v.getAttribute('style')!, /S2a/);
  assert.equal(v.getAttribute('data-tether-pic'), '');
  m.apply({ doc: 1, ops: [{ o: 'pic', i: 30, pic: null }] });
  assert.match(v.getAttribute('style')!, /S1f/);
  // A new poster from the page; a removed one takes it off.
  m.apply({ doc: 1, ops: [{ o: 'attr', i: 30, k: 'poster', v: '/res/k3y_-AB/7' }] });
  assert.match(v.getAttribute('style')!, /\/res\/k3y_-AB\/7/);
  m.apply({ doc: 1, ops: [{ o: 'attr', i: 30, k: 'poster', v: null }] });
  assert.equal(v.getAttribute('style'), 'width:360px;height:200px');
  assert.equal(v.hasAttribute('data-tether-pic'), false);
});

test('Teams calendar flicker: a new still replaces the old one only once its image has loaded (no blank box between shots); the latest wins; a failed load keeps the old one', async () => {
  const { doc, m } = mirror();
  const SRC2 = '/res/k3y_-AB/S2f';
  const SRC3 = '/res/k3y_-AB/S3f';
  m.load(snapshot([{ i: 31, n: 'iframe', box: [411, 600], pic: { src: SRC, w: 411, h: 600, crop: [0, 50, 411, 690] } }]));
  const el = m.node(31) as Element;
  const style = () => el.getAttribute('style') ?? '';
  assert.match(style(), /S1f/, 'the first picture is shown at once');
  // Images the mirror preloads: each decode is settled by the test.
  const loads: { src: string; ok: () => void; fail: () => void }[] = [];
  const create = doc.createElement.bind(doc);
  (doc as unknown as { createElement: (t: string) => unknown }).createElement = (t: string) => {
    if (t !== 'img') return create(t);
    const img = { src: '', decode: () => new Promise<void>((ok, fail) => loads.push({ get src() { return img.src; }, ok, fail })) };
    return img;
  };
  const next = (src: string) => m.apply({ doc: 1, ops: [{ o: 'pic', i: 31, pic: { src, w: 411, h: 600, crop: [0, 50, 411, 690] } }] });
  next(SRC2);
  assert.match(style(), /S1f/, 'the old shot stays while the new one loads');
  assert.equal(loads[0]!.src, SRC2);
  loads[0]!.ok();
  await new Promise((r) => setTimeout(r, 0));
  assert.match(style(), /S2f/, 'swapped once loaded');
  // Two quick shots: the older one loading late does not overwrite the newer.
  next(SRC3);
  next(SRC);
  loads[2]!.ok();
  await new Promise((r) => setTimeout(r, 0));
  assert.match(style(), /S1f/);
  loads[1]!.ok();
  await new Promise((r) => setTimeout(r, 0));
  assert.match(style(), /S1f/, 'a stale load is ignored');
  // A shot that does not load: the last good one stays.
  next(SRC2);
  loads[3]!.fail();
  await new Promise((r) => setTimeout(r, 0));
  assert.match(style(), /S1f/);
  // Back to the plain placeholder: at once.
  m.apply({ doc: 1, ops: [{ o: 'pic', i: 31, pic: null }] });
  assert.equal(el.hasAttribute('data-tether-pic'), false);
});

// ---------------------------------------------------------------- harden w1 HTML mode

test('B-020 a select shows the live selection from a snapshot and from an added subtree (options built first)', () => {
  const { m } = mirror();
  const sel = (i: number, selected: number[], multiple = false): DomNode => ({
    i,
    n: 'select',
    ...(multiple ? { a: { multiple: '' } } : {}),
    p: { selected },
    c: [
      { i: i + 1, n: 'option', c: [{ i: i + 2, n: '#t', v: 'a' }] },
      { i: i + 3, n: 'optgroup', c: [{ i: i + 4, n: 'option', c: [{ i: i + 5, n: '#t', v: 'b' }] }, { i: i + 6, n: 'option', c: [{ i: i + 7, n: '#t', v: 'c' }] }] },
    ],
  });
  m.load(snapshot([sel(200, [1]), sel(210, [0, 2], true)]));
  const marked = (ids: number[]) => ids.map((i) => (m.node(i) as Element).hasAttribute('selected'));
  assert.deepEqual(marked([201, 204, 206]), [false, true, false], 'option 2 (in an optgroup) is the selected one');
  assert.equal((m.node(204) as HTMLOptionElement).selected, true);
  assert.deepEqual(marked([211, 214, 216]), [true, false, true], 'a multi-select keeps each selected option');
  assert.ok(m.apply({ doc: 1, ops: [{ o: 'kids', i: 5, ids: [200, 210, 220], add: [sel(220, [2])] }] }).ok);
  assert.deepEqual(marked([221, 224, 226]), [false, false, true], 'an inserted select too');
});

test('B-059 a select whose options were replaced shows the laptop selection the patch carries, like a fresh snapshot', () => {
  const opt = (i: number, text: string, selected = false): DomNode => ({ i, n: 'option', ...(selected ? { a: { selected: '' } } : {}), c: [{ i: i + 1, n: '#t', v: text }] });
  const shown = (m: DomMirror, id: number) => {
    const s = m.node(id) as HTMLSelectElement;
    const opts = [...s.querySelectorAll('option')];
    return opts.find((o) => o.hasAttribute('selected'))?.textContent ?? null;
  };
  // a: A1..A3 at index 1, replaced by B1..B3, index 1 again → B2.
  const a = mirror().m;
  a.load(snapshot([{ i: 300, n: 'select', p: { selected: [1] }, c: [opt(301, 'A1'), opt(303, 'A2'), opt(305, 'A3')] }]));
  assert.equal(shown(a, 300), 'A2');
  assert.ok(a.apply({ doc: 1, ops: [{ o: 'kids', i: 300, ids: [311, 313, 315], add: [opt(311, 'B1'), opt(313, 'B2'), opt(315, 'B3')] }, { o: 'prop', i: 300, p: { selected: [1] } }] }).ok);
  assert.equal(shown(a, 300), 'B2');
  // b: options replaced by C and a pre-selected D, then index 0 → C.
  const b = mirror().m;
  b.load(snapshot([{ i: 320, n: 'select', p: { selected: [0] }, c: [opt(321, 'A1'), opt(323, 'A2')] }]));
  assert.ok(b.apply({ doc: 1, ops: [{ o: 'kids', i: 320, ids: [331, 333], add: [opt(331, 'C'), opt(333, 'D', true)] }, { o: 'prop', i: 320, p: { selected: [0] } }] }).ok);
  assert.equal(shown(b, 320), 'C');
});

test('B-021 a cleared input or textarea shows empty, not its default value or text', () => {
  const { m } = mirror();
  m.load(snapshot([
    { i: 230, n: 'input', a: { type: 'text', value: 'abc' }, p: { value: '' } },
    { i: 231, n: 'textarea', p: { value: '' }, c: [{ i: 232, n: '#t', v: 'default text' }] },
  ]));
  const input = m.node(230) as HTMLInputElement;
  assert.equal(input.getAttribute('value'), '');
  assert.equal(input.value, '');
  assert.equal((m.node(231) as HTMLTextAreaElement).value, '', 'the live value, set after the default text is in');
});

test('B-022 a focused field built by a kids op is reported focused; the old one loses its mark; a removed one is not reported', () => {
  const { m } = mirror();
  m.load(snapshot([{ i: 240, n: 'input', a: { type: 'text' }, p: { value: '', focus: true } }, { i: 241, n: 'div' }]));
  const r = m.apply({
    doc: 1,
    ops: [
      { o: 'kids', i: 241, ids: [242], add: [{ i: 242, n: 'p', c: [{ i: 243, n: 'textarea', p: { value: '', focus: true } }] }] },
      { o: 'prop', i: 240, p: { focus: false } },
    ],
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.focused.map((el) => m.idOf(el)), [243], 'the new textarea is the newly focused element');
  assert.equal((m.node(240) as Element).hasAttribute('data-tether-focus'), false);
  assert.equal((m.node(243) as Element).hasAttribute('data-tether-focus'), true);
  const gone = m.apply({
    doc: 1,
    ops: [
      { o: 'kids', i: 241, ids: [244], add: [{ i: 244, n: 'input', a: { type: 'text' }, p: { focus: true } }] },
      { o: 'kids', i: 241, ids: [] },
    ],
  });
  assert.deepEqual(gone.focused.map((el) => m.idOf(el)), [], 'focused, then removed in the same patch: nothing to open the keyboard on');
});

test('B-023 canvas and frame placeholders follow the page hiding and showing the element', () => {
  const { m } = mirror();
  m.load(snapshot([
    { i: 250, n: 'canvas', a: { class: 'chart', style: 'margin:4px' }, box: [200, 100] },
    { i: 251, n: 'iframe', a: { class: 'xo' }, box: [300, 150] },
    { i: 252, n: 'canvas', a: { style: 'display:none', 'data-tether-hidden': '' }, box: [0, 0] },
  ]));
  const canvas = m.node(250) as Element;
  const frame = m.node(251) as Element;
  const hiddenOne = m.node(252) as Element;
  assert.equal(hiddenOne.hasAttribute('data-tether-hidden'), true, 'built hidden when the laptop hides it');
  m.apply({ doc: 1, ops: [{ o: 'attr', i: 250, k: 'style', v: 'display:none' }, { o: 'attr', i: 250, k: 'data-tether-hidden', v: '' }, { o: 'attr', i: 251, k: 'data-tether-hidden', v: '' }, { o: 'attr', i: 251, k: 'class', v: 'xo off' }] });
  assert.match(canvas.getAttribute('style')!, /display:\s*none/);
  assert.match(canvas.getAttribute('style')!, /width:200px;height:100px/, 'its size stays');
  assert.equal(canvas.hasAttribute('data-tether-hidden'), true);
  assert.equal(frame.hasAttribute('data-tether-hidden'), true);
  assert.equal(frame.getAttribute('class'), 'xo off');
  m.apply({ doc: 1, ops: [{ o: 'attr', i: 250, k: 'style', v: null }, { o: 'attr', i: 250, k: 'data-tether-hidden', v: null }, { o: 'attr', i: 251, k: 'data-tether-hidden', v: null }, { o: 'attr', i: 252, k: 'style', v: null }, { o: 'attr', i: 252, k: 'data-tether-hidden', v: null }] });
  assert.doesNotMatch(canvas.getAttribute('style')!, /display/);
  assert.match(canvas.getAttribute('style')!, /width:200px;height:100px/);
  assert.equal(canvas.hasAttribute('data-tether-hidden'), false);
  assert.equal(frame.hasAttribute('data-tether-hidden'), false);
  assert.equal(hiddenOne.hasAttribute('data-tether-hidden'), false);
  assert.doesNotMatch(hiddenOne.getAttribute('style')!, /display/);
});

/** Whether the mirror's own stylesheet hides `el` outright (a `display:none!important` rule matches it). */
function cssHides(doc: Document, el: Element): boolean {
  const css = doc.documentElement.lastElementChild!.textContent!;
  const sels = [...css.matchAll(/([^{}]+)\{display:none!important\}/g)].flatMap((r) => r[1]!.split(','));
  return sels.some((sel) => el.matches(sel.trim()));
}

test('B-023 R1 the native hidden attribute alone hides canvas and frame placeholders, and a frame keeps it when its document comes', () => {
  const { m, doc } = mirror();
  m.load(snapshot([
    { i: 270, n: 'canvas', a: { hidden: '', style: 'margin:4px' }, box: [200, 100] },
    { i: 271, n: 'iframe', a: { hidden: '', class: 'xo' }, box: [300, 150] },
    { i: 272, n: 'canvas', box: [50, 50] },
  ]));
  const canvas = m.node(270) as Element;
  const frame = m.node(271) as Element;
  const shown = m.node(272) as Element;
  for (const el of [canvas, frame]) {
    assert.doesNotMatch(el.getAttribute('style')!, /display/, 'no inline display:none masks the attribute');
    assert.equal(cssHides(doc, el), true, `${el.getAttribute('data-tether-box')} built hidden`);
  }
  assert.equal(cssHides(doc, shown), false, 'a shown placeholder stays shown');
  m.apply({ doc: 1, ops: [{ o: 'attr', i: 270, k: 'hidden', v: null }, { o: 'attr', i: 271, k: 'hidden', v: null }, { o: 'attr', i: 272, k: 'hidden', v: '' }] });
  assert.equal(cssHides(doc, canvas), false, 'canvas revealed');
  assert.equal(cssHides(doc, frame), false, 'frame revealed');
  assert.equal(cssHides(doc, shown), true, 'hidden by an attr patch');
  assert.match(canvas.getAttribute('style')!, /margin:4px/, 'its page style is back on reveal');
  m.apply({ doc: 1, ops: [{ o: 'pic', i: 272, pic: { src: '/res/k/1', w: 50, h: 50 } }] });
  assert.equal(cssHides(doc, shown), true, 'a new picture keeps it hidden');
  m.apply({ doc: 1, ops: [{ o: 'attr', i: 271, k: 'hidden', v: '' }] });
  assert.equal(cssHides(doc, frame), true);
  m.apply({ doc: 1, ops: [{ o: 'kids', i: 271, ids: [275], add: [frameDoc(275, [{ i: 280, n: 'p' }])] }] });
  const host = m.node(271) as Element;
  assert.equal(host.localName, 'iframe');
  assert.equal(host.hasAttribute('hidden'), true, 'the frame keeps hidden when its document comes');
});

test('B-024 R2 a case variant of svg:/math: is an inert span, never an SVG link', () => {
  const { m } = mirror();
  m.load(snapshot([
    { i: 290, n: 'p', c: [
      { i: 291, n: 'SVG:a', a: { href: 'javascript:alert(1)', 'xlink:href': 'javascript:alert(2)' }, c: [{ i: 292, n: '#t', v: 'x' }] },
      { i: 293, n: 'Math:foo', a: { href: 'javascript:alert(3)' } },
    ] },
  ]));
  for (const i of [291, 293]) {
    const el = m.node(i) as Element;
    assert.equal(el.localName, 'span');
    assert.equal(el.namespaceURI, 'http://www.w3.org/1999/xhtml');
    assert.equal(el.attributes.length, 0, 'no href of any kind');
  }
});

test('B-021 R3 a button-type input keeps the label the browser gives it (no empty value applied)', () => {
  const { m } = mirror();
  m.load(snapshot([{ i: 296, n: 'input', a: { type: 'submit' }, p: { value: '' } }, { i: 297, n: 'input', a: { type: 'reset' } }]));
  const sub = m.node(296) as HTMLInputElement;
  assert.equal(sub.hasAttribute('value'), false);
  m.apply({ doc: 1, ops: [{ o: 'prop', i: 297, p: { value: '' } }] });
  assert.equal((m.node(297) as Element).hasAttribute('value'), false);
});

test('B-024 Word/Outlook prefixed elements keep their text and ids, so the text key matches the laptop', () => {
  const { m } = mirror();
  m.load(snapshot([
    { i: 260, n: 'p', c: [{ i: 261, n: '#t', v: 'Hi' }, { i: 262, n: 'o:p', a: { onclick: 'alert(1)', class: 'w' } }, { i: 263, n: '#t', v: ' ' }, { i: 264, n: 'st1:city', c: [{ i: 265, n: '#t', v: 'Oslo' }] }] },
  ]));
  const p = m.node(260) as Element;
  assert.equal(p.textContent, 'Hi Oslo');
  assert.equal(domTextKey(p), 'Hi Oslo');
  assert.equal((m.node(264) as Element).localName, 'span');
  assert.equal((m.node(262) as Element).hasAttribute('onclick'), false);
  assert.ok(m.apply({ doc: 1, ops: [{ o: 'text', i: 265, v: 'Bergen' }] }).ok, 'its text node takes patches');
  assert.equal(domTextKey(p), 'Hi Bergen');
});
