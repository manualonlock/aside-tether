import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DomNode, DomOp } from '@aside-tether/protocol';
import { rewriteCss, rewriteNode, rewriteOps, rewriteSrcset, type RewriteCtx, type ResourceKind } from './dom-rewrite.ts';

function ctx(base = 'https://site.test/dir/page') {
  const registered: [string, ResourceKind][] = [];
  const tags = new Map<number, string>();
  const c: RewriteCtx = {
    base,
    register: (url, kind) => (registered.push([url, kind]), `/res/K/${registered.length}`),
    tagOf: (id) => tags.get(id),
    noteTag: (id, tag) => void tags.set(id, tag),
    maxDataUrl: 64,
  };
  return { c, registered, tags };
}

test('M16 rewrite: resource attributes become /res paths, links and URL-only attributes go', () => {
  const { c, registered, tags } = ctx();
  const root: DomNode = {
    i: 1,
    n: 'body',
    c: [
      { i: 2, n: 'img', a: { src: 'a.png', srcset: 'a.png 1x, /b.png 2x', alt: 'x' } },
      { i: 3, n: 'link', a: { rel: 'stylesheet', href: '//cdn.test/s.css', integrity: 'sha', crossorigin: '' } },
      { i: 4, n: 'a', a: { href: 'https://other.test/', target: '_blank' } },
      { i: 5, n: 'svg:use', a: { href: '#icon', 'xlink:href': 'sprite.svg#i' } },
      { i: 6, n: 'img', a: { src: 'blob:https://site.test/123' } },
      { i: 7, n: 'img', a: { src: 'data:image/png;base64,' + 'A'.repeat(100) } },
      { i: 8, n: 'img', a: { src: 'data:image/png;base64,AA' } },
      { i: 9, n: 'div', a: { style: 'background:url(bg.png)', onclick: 'x()' } },
      { i: 10, n: 'form', a: { action: '/post' } },
      { i: 11, n: 'style', v: 'p{background:url(../p.png)}' },
    ],
  };
  rewriteNode(root, c);
  const a = (i: number) => root.c!.find((n) => n.i === i)!.a;
  assert.deepEqual(a(2), { src: '/res/K/1', srcset: '/res/K/2 1x, /res/K/3 2x', alt: 'x' });
  assert.deepEqual(a(3), { rel: 'stylesheet', href: '/res/K/4' });
  assert.equal(a(4), undefined);
  assert.deepEqual(a(5), { href: '#icon', 'xlink:href': '/res/K/5#i' });
  assert.deepEqual(a(6), { src: '/res/K/6' }, 'a blob: image is read inside the laptop page when /res serves it');
  assert.deepEqual(a(7), { 'data-tether-placeholder': '' }, 'data: over the cap');
  assert.deepEqual(a(8), { src: 'data:image/png;base64,AA' });
  assert.deepEqual(a(9), { style: 'background:url("/res/K/7")' });
  assert.equal(a(10), undefined);
  assert.equal(root.c!.find((n) => n.i === 11)!.v, 'p{background:url("/res/K/8")}');
  assert.deepEqual(registered, [
    ['https://site.test/dir/a.png', 'asset'],
    ['https://site.test/dir/a.png', 'asset'],
    ['https://site.test/b.png', 'asset'],
    ['https://cdn.test/s.css', 'css'],
    ['https://site.test/dir/sprite.svg', 'asset'],
    ['blob:https://site.test/123', 'asset'],
    ['https://site.test/dir/bg.png', 'asset'],
    ['https://site.test/p.png', 'asset'],
  ]);
  assert.equal(tags.get(4), 'a');
});

test('M16 rewrite: patches use the tag the phone has for the node', () => {
  const { c, tags } = ctx();
  tags.set(20, 'a');
  tags.set(21, 'img');
  const ops: DomOp[] = [
    { o: 'attr', i: 20, k: 'href', v: '/next' },
    { o: 'attr', i: 21, k: 'src', v: 'x.png' },
    { o: 'attr', i: 21, k: 'onload', v: 'x()' },
    { o: 'attr', i: 21, k: 'alt', v: 'ok' },
    { o: 'kids', i: 22, ids: [23], add: [{ i: 23, n: 'img', a: { src: 'y.png' } }] },
    { o: 'css', i: 24, v: '@import "z.css";' },
    { o: 'styles', v: ['b{background:url(w.png)}'] },
  ];
  rewriteOps(ops, c);
  assert.deepEqual(ops, [
    { o: 'attr', i: 20, k: 'href', v: null },
    { o: 'attr', i: 21, k: 'src', v: '/res/K/1' },
    { o: 'attr', i: 21, k: 'onload', v: null },
    { o: 'attr', i: 21, k: 'alt', v: 'ok' },
    { o: 'kids', i: 22, ids: [23], add: [{ i: 23, n: 'img', a: { src: '/res/K/2' } }] },
    { o: 'css', i: 24, v: '@import url("/res/K/3");' },
    { o: 'styles', v: ['b{background:url("/res/K/4")}'] },
  ]);
  assert.equal(tags.get(23), 'img');
});

test('M16 rewrite: CSS url(), @import and srcset edge cases', () => {
  const { c, registered } = ctx();
  assert.equal(rewriteCss('a{b:url( "x y.png" )} c{d:url(javascript:alert(1))} e{f:url(#g)}', 'https://s.test/', c), 'a{b:url("/res/K/1")} c{d:url("data:,"))} e{f:url("#g")}', 'an unquoted url with a ")" is a bad-url token in CSS anyway: it stays invalid');
  assert.equal(registered[0]![0], 'https://s.test/x%20y.png');
  assert.equal(rewriteCss('@import url(a.css) screen;', 'https://s.test/', c), '@import url("/res/K/2") screen;');
  assert.equal(registered[1]![1], 'css');
  assert.equal(rewriteSrcset('data:image/png;base64,AA== 1x, z.png 2x', c), 'data:image/png;base64,AA== 1x, /res/K/3 2x');
  assert.equal(rewriteSrcset('javascript:x 1x', c), null);
});

test('F1 rewrite: a #doc subtree resolves against the frame base, and so do later ops on its nodes; a host keeps no src', () => {
  const { c, registered } = ctx('https://site.test/top/');
  const bases = new Map<number, string>();
  c.baseOf = (id) => bases.get(id);
  c.noteBase = (id, b) => void bases.set(id, b);
  const host: DomNode = {
    i: 1,
    n: 'iframe',
    a: { src: 'https://cdn.test/frame.html', srcdoc: '<p>x</p>', sandbox: 'allow-scripts', name: 'n', class: 'f' },
    c: [{ i: 2, n: '#doc', b: 'https://cmp.site.test/f/', v: 'a{background:url(bg.png)}', c: [{ i: 3, n: 'html', c: [{ i: 4, n: 'body', c: [{ i: 5, n: 'img', a: { src: 'logo.png' } }] }] }] }],
  };
  rewriteNode(host, c);
  assert.deepEqual(host.a, { class: 'f' }, 'nothing that loads or names a frame');
  const urls = registered.map(([u]) => u);
  assert.deepEqual(urls, ['https://cmp.site.test/f/bg.png', 'https://cmp.site.test/f/logo.png']);
  const ops: DomOp[] = [
    { o: 'attr', i: 5, k: 'src', v: 'next.png' },
    { o: 'kids', i: 4, ids: [5, 6], add: [{ i: 6, n: 'img', a: { src: 'more.png' } }] },
    { o: 'css', i: 2, v: 'b{background:url(b2.png)}' },
  ];
  rewriteOps(ops, c);
  assert.deepEqual(registered.slice(2).map(([u]) => u), ['https://cmp.site.test/f/next.png', 'https://cmp.site.test/f/more.png', 'https://cmp.site.test/f/b2.png']);
  // about:srcdoc has its parent's base.
  const srcdoc: DomNode = { i: 10, n: '#doc', b: 'about:srcdoc', c: [{ i: 11, n: 'img', a: { src: 'x.png' } }] };
  rewriteNode(srcdoc, c);
  assert.equal(registered.at(-1)![0], 'https://site.test/top/x.png');
});

test('P-cache-res M4 only <link rel=stylesheet> and @import ask for a warm fetch', () => {
  const warmed: [string, boolean][] = [];
  const tags = new Map<number, string>();
  const c: RewriteCtx = {
    base: 'https://site.test/',
    register: (url, _kind, warm) => (warmed.push([url, !!warm]), `/res/K/${warmed.length}`),
    tagOf: (id) => tags.get(id),
    noteTag: (id, tag) => void tags.set(id, tag),
  };
  rewriteNode({
    i: 1,
    n: 'head',
    c: [
      { i: 2, n: 'link', a: { rel: 'stylesheet', href: '/main.css' } },
      { i: 3, n: 'link', a: { rel: 'preconnect', href: 'https://fonts.test/' } },
      { i: 4, n: 'link', a: { rel: 'icon', href: '/favicon.ico' } },
      { i: 5, n: 'link', a: { rel: 'manifest', href: '/app.webmanifest' } },
      { i: 6, n: 'link', a: { REL: 'Alternate StyleSheet', href: '/alt.css' } },
      { i: 7, n: 'style', v: '@import "imp.css"; @import url(imp2.css); p{background:url(bg.png)}' },
      { i: 8, n: 'img', a: { src: '/a.png' } },
    ],
  }, c);
  assert.deepEqual(warmed, [
    ['https://site.test/main.css', true],
    ['https://fonts.test/', false],
    ['https://site.test/favicon.ico', false],
    ['https://site.test/app.webmanifest', false],
    ['https://site.test/alt.css', true],
    ['https://site.test/imp2.css', true],
    ['https://site.test/bg.png', false],
    ['https://site.test/imp.css', true],
    ['https://site.test/a.png', false],
  ]);
});

test('P-cache-res a2 item 6: @import text inside a CSS comment or string is not warmed; a real @import after it is', () => {
  const warmed: [string, boolean][] = [];
  const register = (url: string, _kind: unknown, warm?: boolean) => (warmed.push([url, !!warm]), `/res/K/${warmed.length}`);
  const out = rewriteCss(
    '/* @import "c1.css"; @import url(c2.css); */ @import "real.css"; .x::before{content:"@import \'s1.css\'"} .y{content:\'@import url(s2.css)\'}',
    'https://site.test/',
    { register },
  );
  const warm = warmed.filter(([, w]) => w).map(([u]) => u);
  assert.deepEqual(warm, ['https://site.test/real.css']);
  assert.match(out, /\*\/ @import url\("\/res\/K\/\d+"\);/);
});

test('P-cache-res a3 item 4: only @import rules at the top of a stylesheet (after @charset and @layer statements) are warmed', () => {
  const warmed: [string, boolean][] = [];
  const register = (url: string, _kind: unknown, warm?: boolean) => (warmed.push([url, !!warm]), `/res/K/${warmed.length}`);
  const ctx = { register };
  rewriteCss('@charset "utf-8"; @layer base, theme; /* x */ @import "ok.css"; @import url("ok2.css") layer(base); p{color:red} @import "late.css";', 'https://site.test/', ctx);
  rewriteCss('.x { --example: @import "custom.css"; }', 'https://site.test/', ctx);
  rewriteCss('@media print { @import "nested.css"; } @layer a { @import "inlayer.css"; }', 'https://site.test/', ctx);
  rewriteCss('@layer a { p{} } @import "afterblock.css";', 'https://site.test/', ctx);
  const c: RewriteCtx = { base: 'https://site.test/', register: (url, _k, warm) => (warmed.push([url, !!warm]), `/res/K/${warmed.length}`), tagOf: () => undefined, noteTag: () => {} };
  rewriteNode({ i: 1, n: 'div', a: { style: '@import "attr.css"; color: red' } }, c);
  const warm = warmed.filter(([, w]) => w).map(([u]) => u);
  assert.deepEqual(warm, ['https://site.test/ok2.css', 'https://site.test/ok.css']);
  assert.ok(warmed.some(([u]) => u === 'https://site.test/late.css'), 'a late @import is still rewritten, just not warmed');
});
