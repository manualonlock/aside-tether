import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DomNode, DomSnapshot } from '@aside-tether/protocol';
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
  assert.deepEqual(r, { ok: true, scroll: { x: 0, y: 30 } });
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
