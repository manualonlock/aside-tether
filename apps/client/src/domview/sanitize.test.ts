import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SVG_NS, XLINK_NS, allowElement, parseTag, safeAttr, safeSrcset, safeUrl, sanitizeCss } from './sanitize.ts';

test('M16 tags: HTML lower-cased, SVG keeps its case, scripts and plugins are never built', () => {
  assert.deepEqual(parseTag('DIV'), { ns: null, local: 'div', name: 'DIV' });
  assert.deepEqual(parseTag('svg:linearGradient'), { ns: SVG_NS, local: 'linearGradient', name: 'svg:linearGradient' });
  assert.equal(parseTag('my-element')?.local, 'my-element');
  for (const bad of ['script', 'SCRIPT', 'svg:script', 'noscript', 'template', 'base', 'meta', 'object', 'embed', 'iframe', 'frame', 'applet', 'bad name', '<img', 'img/', '', 'o:script', 'st1:iframe', ':p', 'o:']) {
    assert.equal(parseTag(bad), null, bad);
  }
});

test('M16 SVG animations that target href or a handler are dropped whole', () => {
  const set = parseTag('svg:set')!;
  assert.equal(allowElement(set, { attributeName: 'href', to: 'javascript:alert(1)' }), false);
  assert.equal(allowElement(parseTag('svg:animate')!, { attributeName: 'xlink:href' }), false);
  assert.equal(allowElement(parseTag('svg:animate')!, { attributeName: 'onbegin' }), false);
  assert.equal(allowElement(parseTag('svg:animate')!, { attributeName: 'opacity' }), true);
});

test('M16 URLs: only capability URLs, data: images and fonts, and fragments', () => {
  for (const ok of ['/res/AbC_-9/1z', '/res/k/7#icon', '#frag', 'data:image/png;base64,AAAA', 'data:image/svg+xml,%3Csvg%3E', 'data:font/woff2;base64,AA', 'data:,']) {
    assert.equal(safeUrl(ok), true, ok);
  }
  for (const bad of ['javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'https://evil.test/x.png', '//evil.test/x', '/res/../ws', '/media/a/b/c', 'data:text/html,<script>', 'vbscript:x', '/res/k/1?x=1', '/res/k/1 onerror']) {
    assert.equal(safeUrl(bad), false, bad);
  }
  assert.equal(safeSrcset('/res/k/1 1x, https://evil.test/a.png 2x, /res/k/2 3x'), '/res/k/1 1x, /res/k/2 3x');
  assert.equal(safeSrcset('https://evil.test/a.png 2x'), null);
});

test('M16 attributes: no handlers, no navigation, no foreign URLs', () => {
  for (const name of ['onclick', 'ONERROR', 'onLoad', 'formaction', 'action', 'target', 'srcdoc', 'http-equiv', 'xmlns', 'xmlns:xlink', 'integrity', 'nonce', 'ping', 'autofocus', 'bad name', 'a"b']) {
    assert.equal(safeAttr('div', name, 'x'), null, name);
  }
  // The mirror is never editable; what the page makes editable is kept under the mirror's own names.
  assert.deepEqual(safeAttr('div', 'contenteditable', 'true'), { ns: null, name: 'data-tether-editable', value: 'true' });
  assert.deepEqual(safeAttr('input', 'readonly', ''), { ns: null, name: 'data-tether-readonly', value: '' });
  assert.deepEqual(safeAttr('div', 'readonly', ''), { ns: null, name: 'readonly', value: '' });
  assert.equal(safeAttr('a', 'href', '/res/k/1'), null, 'links are inert');
  assert.equal(safeAttr('svg:a', 'href', '#x'), null);
  assert.equal(safeAttr('img', 'src', 'javascript:alert(1)'), null);
  assert.equal(safeAttr('img', 'src', 'https://evil.test/p.png'), null);
  assert.deepEqual(safeAttr('img', 'src', '/res/k/1'), { ns: null, name: 'src', value: '/res/k/1' });
  assert.deepEqual(safeAttr('svg:use', 'xlink:href', '#icon'), { ns: XLINK_NS, name: 'xlink:href', value: '#icon' });
  assert.equal(safeAttr('svg:use', 'xlink:href', 'javascript:alert(1)'), null);
  assert.equal(safeAttr('link', 'rel', 'preload'), null);
  assert.deepEqual(safeAttr('link', 'rel', 'stylesheet preload'), { ns: null, name: 'rel', value: 'stylesheet' });
  assert.deepEqual(safeAttr('div', 'class', 'a b'), { ns: null, name: 'class', value: 'a b' });
  assert.deepEqual(safeAttr('svg:svg', 'viewBox', '0 0 1 1'), { ns: null, name: 'viewBox', value: '0 0 1 1' });
  assert.equal(safeAttr('div', 'style', 'background:url(https://evil.test/t.gif)')?.value, 'background:url("data:,")');
});

test('M16 CSS: foreign url() and @import never load', () => {
  const css = sanitizeCss(`@import "https://evil.test/a.css"; @import url("/res/k/2"); .a{background:url(https://evil.test/x.png)} .b{background:url("/res/k/1")} .c{width:expression(alert(1))} .d{-moz-binding:url(x.xml#b)}`);
  assert.doesNotMatch(css, /evil\.test/);
  assert.match(css, /@import url\("\/res\/k\/2"\)/);
  assert.match(css, /url\("\/res\/k\/1"\)/);
  assert.doesNotMatch(css, /expression\(/i);
  assert.doesNotMatch(css, /-moz-binding/i);
});

test('B-024 a Word/Outlook prefixed element (o:p, st1:city) is an inert span; svg: and math: as before', () => {
  assert.deepEqual(parseTag('o:p'), { ns: null, local: 'span', name: 'span' });
  assert.deepEqual(parseTag('st1:City'), { ns: null, local: 'span', name: 'span' });
  assert.deepEqual(parseTag('x:div'), { ns: null, local: 'span', name: 'span' });
  assert.equal(parseTag('svg:path')?.ns, SVG_NS);
  assert.equal(parseTag('math:mi')?.local, 'mi');  // R2: the reserved prefixes only in their canonical case; any other case is an inert span.
  assert.deepEqual(parseTag('SVG:a'), { ns: null, local: 'span', name: 'span' });
  assert.deepEqual(parseTag('Math:foo'), { ns: null, local: 'span', name: 'span' });
  assert.deepEqual(parseTag('svg:a'), { ns: SVG_NS, local: 'a', name: 'svg:a' });
});
