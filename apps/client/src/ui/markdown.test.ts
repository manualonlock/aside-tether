import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inlineImageNames, renderMarkdown, stripCitations } from './markdown.ts';

const imagePath = '/sessions/2026-11-26_session123/artifacts/shot.png';

function imageButton(escapedAlt: string): string {
  return `<button type="button" class="inline-img" data-media="session123/artifacts/shot.png" aria-label="Open image ${escapedAlt}"><span class="muted small">${escapedAlt}</span></button>`;
}

test('inline image alt text keeps a bare URL literal', () => {
  const alt = 'shot https://example.com/preview';
  assert.equal(renderMarkdown(`![${alt}](${imagePath})`), `<p>${imageButton(alt)}</p>`);
});

test('inline image alt text cannot add an event handler', () => {
  const alt = 'shot https://e.example/onclick=alert(1)//';
  const html = renderMarkdown(`![${alt}](${imagePath})`);
  assert.equal(html, `<p>${imageButton(alt)}</p>`);
  assert.equal([...html.matchAll(/<button\b/g)].length, 1);
  assert.doesNotMatch(html.replace(/ aria-label="[^"]*"/g, ''), /\son\w+=/);
});

test('inline image alt text keeps bold markers and URLs literal', () => {
  const alt = '**bold** https://example.com';
  assert.equal(renderMarkdown(`![${alt}](${imagePath})`), `<p>${imageButton(alt)}</p>`);
});

test('inline image alt text escapes HTML attribute characters exactly once', () => {
  const alt = `O'Reilly & <docs> "v2" &quot;`;
  const escapedAlt = 'O&#39;Reilly &amp; &lt;docs&gt; &quot;v2&quot; &amp;quot;';
  assert.equal(renderMarkdown(`![${alt}](${imagePath})`), `<p>${imageButton(escapedAlt)}</p>`);
});

test('inline image alt text keeps backticks literal', () => {
  const alt = 'shot `x & y`';
  assert.equal(renderMarkdown(`![${alt}](${imagePath})`), `<p>${imageButton('shot `x &amp; y`')}</p>`);
});

test('Markdown still renders links, bold, code and plain images', () => {
  const image = `![shot](${imagePath})`;
  const markdown = `[docs](https://example.com) https://example.com **bold** ${image} \`${image}\``;
  const expected = '<p><a href="https://example.com" target="_blank" rel="noopener noreferrer">docs</a> ' +
    '<a href="https://example.com" target="_blank" rel="noopener noreferrer">example.com</a> ' +
    `<strong>bold</strong> ${imageButton('shot')} <code>![shot](${imagePath})</code></p>`;
  assert.equal(renderMarkdown(markdown), expected);
});

test('a bare URL next to an inline image keeps both fragments', () => {
  const markdown = `https://example.com![shot](${imagePath})`;
  const link = '<a href="https://example.com" target="_blank" rel="noopener noreferrer">example.com</a>';
  assert.equal(renderMarkdown(markdown), `<p>${link}${imageButton('shot')}</p>`);
});

test('a linked inline image renders the image button inside the link', () => {
  const markdown = `[![shot](${imagePath})](https://example.com)`;
  assert.equal(renderMarkdown(markdown),
    `<p><a href="https://example.com" target="_blank" rel="noopener noreferrer">${imageButton('shot')}</a></p>`);
});

test('NUL-delimited text stays literal instead of copying rendered fragments', () => {
  const markdown = '[docs](https://example.com) [\u00000\u0000\u00000\u0000](https://example.com)';
  const expected = '[docs](https://example.com) [00](https://example.com)';
  const repeated = Array(32).fill(markdown).join('\n\n');
  assert.equal(renderMarkdown(repeated), renderMarkdown(expected).repeat(32));
});

test('B-067 a blank line between list items does not end the list', () => {
  assert.equal(renderMarkdown('1. one\n\n2. two\n\n3. three'), '<ol><li>one</li><li>two</li><li>three</li></ol>');
  assert.equal(renderMarkdown('- a\n\n- b'), '<ul><li>a</li><li>b</li></ul>');
});

test('B-067 a paragraph or another kind of list still ends a list after a blank line', () => {
  assert.equal(renderMarkdown('1. one\n\ntext\n\n- a'), '<ol><li>one</li></ol><p>text</p><ul><li>a</li></ul>');
  assert.equal(renderMarkdown('intro\n\n1. one\n\n- a'), '<p>intro</p><ol><li>one</li></ol><ul><li>a</li></ul>');
});

const noSvg = (html: string) => html.replace(/<div class="block-bar">.*?<\/div>/g, '').replace(/<button type="button" class="block-act"[^>]*>.*?<\/button>/g, '');

test('a GitHub table renders as a table with alignment and inline formatting', () => {
  const html = noSvg(renderMarkdown('| Time | Runs | Why |\n|---|:---:|---:|\n| 0–8 | **P1** | a `x\\|y` |\n| 8–9 |'));
  assert.equal(
    html,
    '<div class="md-table"><div class="table-scroll"><table><thead><tr><th>Time</th><th style="text-align:center">Runs</th><th style="text-align:right">Why</th></tr></thead>' +
      '<tbody><tr><td>0–8</td><td style="text-align:center"><strong>P1</strong></td><td style="text-align:right">a <code>x|y</code></td></tr>' +
      '<tr><td>8–9</td><td style="text-align:center"></td><td style="text-align:right"></td></tr></tbody></table></div></div>',
  );
});

test('a table right after a paragraph line still renders, and a lone pipe line stays text', () => {
  assert.match(renderMarkdown('Here:\n| a | b |\n|---|---|\n| 1 | 2 |'), /^<p>Here:<\/p><div class="md-table">/);
  assert.equal(renderMarkdown('a | b'), '<p>a | b</p>');
});

test('fenced code keeps its text escaped and literal, with a language label and buttons', () => {
  const html = renderMarkdown('```ts\nconst x = a < b && **y**;\n  indented\n```\nafter');
  assert.match(html, /^<div class="code-block" data-lang="ts"><div class="code-head"><span class="code-lang">ts<\/span>/);
  assert.match(html, /<pre><code>const x = a &lt; b &amp;&amp; \*\*y\*\*;\n  indented<\/code><\/pre><\/div><p>after<\/p>$/);
  assert.match(html, /data-act="copy"/);
  assert.match(html, /data-act="open"/);
});

test('an unclosed fence runs to the end; the language cannot inject attributes', () => {
  const html = renderMarkdown('```"><img src=x onerror=1>\ncode');
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /<pre><code>code<\/code><\/pre>/);
});

test('headings, rules, quotes, italic and strike', () => {
  assert.equal(renderMarkdown('# Title\n## Sub'), '<h3>Title</h3><h4>Sub</h4>');
  assert.equal(renderMarkdown('a\n\n---\n\nb'), '<p>a</p><hr><p>b</p>');
  assert.equal(renderMarkdown('> quoted **b**\n> more'), '<blockquote><p>quoted <strong>b</strong><br>more</p></blockquote>');
  assert.equal(renderMarkdown('*it* _too_ ~~gone~~ snake_case 2*3*4'), '<p><em>it</em> <em>too</em> <del>gone</del> snake_case 2*3*4</p>');
});

test('nested lists and indented continuation lines', () => {
  assert.equal(renderMarkdown('- a\n  - b\n    more\n- c'), '<ul><li>a<ul><li>b<br>more</li></ul></li><li>c</li></ul>');
  assert.equal(renderMarkdown('3. three\n4. four'), '<ol start="3"><li>three</li><li>four</li></ol>');
});

test('B-005 a link whose URL holds balanced parentheses keeps the whole URL', () => {
  const href = 'https://en.wikipedia.org/wiki/Foo_(bar)';
  assert.equal(renderMarkdown(`See [Foo](${href}) now`), `<p>See <a href="${href}" target="_blank" rel="noopener noreferrer">Foo</a> now</p>`);
  assert.equal(renderMarkdown(`See ${href} now`), `<p>See <a href="${href}" target="_blank" rel="noopener noreferrer">en.wikipedia.org/wiki/Foo_(bar)</a> now</p>`);
  const ms = 'https://learn.microsoft.com/en-us/previous-versions/ms123(v=vs.85)';
  assert.match(renderMarkdown(`[doc](${ms})`), new RegExp(`href="${ms.replace(/[()?.]/g, '\\$&')}"`));
});

test('B-005 an unbalanced trailing parenthesis is still not part of the URL', () => {
  assert.equal(
    renderMarkdown('(see https://example.com/a/b)'),
    '<p>(see <a href="https://example.com/a/b" target="_blank" rel="noopener noreferrer">example.com/a/b</a>)</p>',
  );
  assert.equal(
    renderMarkdown('([x](https://example.com/a?b=1))'),
    '<p>(<a href="https://example.com/a?b=1" target="_blank" rel="noopener noreferrer">x</a>)</p>',
  );
  assert.equal(
    renderMarkdown('(see https://en.wikipedia.org/wiki/Foo_(bar))'),
    '<p>(see <a href="https://en.wikipedia.org/wiki/Foo_(bar)" target="_blank" rel="noopener noreferrer">en.wikipedia.org/wiki/Foo_(bar)</a>)</p>',
  );
});

test('B-006 citation tags inside fenced and inline code stay literal; in prose they are still stripped', () => {
  const fenced = renderMarkdown('```xml\n<citation refs="1">hello</citation>\n```');
  assert.match(fenced, /<pre><code>&lt;citation refs=&quot;1&quot;&gt;hello&lt;\/citation&gt;<\/code><\/pre>/);
  assert.equal(renderMarkdown('Use `<citation refs="1">x</citation>` here'), '<p>Use <code>&lt;citation refs=&quot;1&quot;&gt;x&lt;/citation&gt;</code> here</p>');
  assert.equal(renderMarkdown('Prices <citation refs="2">went up</citation>.'), '<p>Prices went up.</p>');
});

test('B-007 a fence indented 4 spaces under a list item renders as a code block inside the list', () => {
  const html = renderMarkdown('1. step\n    ```sh\n    echo hi\n    ```\n2. next');
  assert.match(html, /<pre><code>echo hi<\/code><\/pre>/);
  assert.doesNotMatch(html, /```/);
  assert.match(html, /data-act="copy"/);
  assert.match(html, /^<ol><li>step<div class="code-block" data-lang="sh">/);
  assert.match(html, /<\/div><\/li><li>next<\/li><\/ol>$/);
  // With a blank line before the fence, and under a nested bullet.
  assert.match(renderMarkdown('1. step one\n\n    ```sh\n    npm ci\n    ```\n2. step two'), /<li>step one<div class="code-block"[^]*<pre><code>npm ci<\/code><\/pre>[^]*<li>step two<\/li>/);
  assert.match(renderMarkdown('- a\n  - b\n    ```\n    x\n    ```'), /<li>b<div class="code-block"><div class="code-head">[^]*<pre><code>x<\/code><\/pre><\/div><\/li>/);
});

test('B-007 a closing fence at a different allowed indent closes the nested block; the next item stays an item', () => {
  const html = renderMarkdown('1. step\n    ```sh\n    echo hi\n     ```\n2. next');
  assert.match(html, /<pre><code>echo hi<\/code><\/pre>/);
  assert.doesNotMatch(html, /```/);
  assert.match(html, /<\/div><\/li><li>next<\/li><\/ol>$/);
});

test('B-007 an unclosed nested fence ends at the next dedented list item', () => {
  const html = renderMarkdown('1. step\n    ```sh\n    echo hi\n2. next\n3. last');
  assert.match(html, /<pre><code>echo hi<\/code><\/pre>/);
  assert.match(html, /<\/div><\/li><li>next<\/li><li>last<\/li><\/ol>$/);
});

test('B-007 a tab-indented line inside a nested fence stays in the code block (tab = next 4-column stop)', () => {
  const html = renderMarkdown('1. step\n    ```sh\n\techo hi\n    ```\n2. next');
  // The fence's 4-column indent is stripped by columns (B-051), so the tab that fills it goes too.
  assert.match(html, /<pre><code>echo hi<\/code><\/pre>/);
  assert.doesNotMatch(html, /```/);
  assert.match(html, /<\/div><\/li><li>next<\/li><\/ol>$/);
  // A tab-indented closer also closes the block.
  assert.match(renderMarkdown('1. step\n    ```\n    x\n\t```\n2. next'), /<pre><code>x<\/code><\/pre><\/div><\/li><li>next<\/li><\/ol>$/);
});

test('B-027 a tab-indented top-level fence closes on its tab-indented closer; text after it is prose', () => {
  const html = renderMarkdown('\t```\nx\n\t```\nafter');
  assert.match(html, /<pre><code>x<\/code><\/pre><\/div><p>after<\/p>$/);
  assert.doesNotMatch(html, /```/);
  // A tab-indented fence under a list item is nested in the item, like a 4-space one (tab = 4 columns).
  // Its code loses the fence's own tab (B-051), as a 4-space fence's code loses 4 spaces.
  assert.match(renderMarkdown('1. step\n\t```\n\tx\n\t```\n2. next'), /<li>step<div class="code-block"[^]*<pre><code>x<\/code><\/pre><\/div><\/li><li>next<\/li><\/ol>$/);
});

test('B-007 outside a list a 4-space fence line is not a code block', () => {
  assert.doesNotMatch(renderMarkdown('text\n    ```sh\n    echo hi\n    ```'), /code-block/);
});

test('B-049 after an unclosed fence nested in a list item, citations in the dedented prose are stripped (same fence ends as the renderer)', () => {
  const src = ['- item', '    ```js', '    const t = "<citation refs="1">lit</citation>";', '', 'After the list <citation refs="2">cited words</citation> end.'].join('\n');
  const plain = stripCitations(src);
  assert.match(plain, /\nAfter the list cited words end\.$/);
  assert.match(plain, /const t = "<citation refs="1">lit<\/citation>";/, 'the code keeps its literal tag');
  const html = renderMarkdown(src);
  assert.match(html, /<p>After the list cited words end\.<\/p>$/);
  assert.match(html, /<pre><code>const t = &quot;&lt;citation refs=&quot;1&quot;&gt;lit&lt;\/citation&gt;&quot;;/);
  // A fence inside a block quote is code for both passes: its literal tag stays.
  assert.match(renderMarkdown('> ```\n> <citation refs="1">x</citation>\n> ```'), /<pre><code>&lt;citation refs=&quot;1&quot;&gt;x&lt;\/citation&gt;<\/code><\/pre>/);
});

test('B-050 a line starting with an inline ```code``` span is a paragraph with inline code, not a fence that swallows the answer', () => {
  const html = renderMarkdown('```const x = 1``` is inline code.\n\nProse with <citation refs="1">cited</citation> here.');
  assert.equal(html, '<p><code>const x = 1</code> is inline code.</p><p>Prose with cited here.</p>');
  assert.equal(stripCitations('```a``` b <citation refs="1">c</citation>'), '```a``` b c');
});

test('B-051 a tab-indented fence under a list item strips its indent by columns: no extra leading tab in the code', () => {
  const tabs = renderMarkdown('1. step one\n\t```py\n\tif x:\n\t\ty()\n\t```\n2. step two');
  const spaces = renderMarkdown('1. step one\n    ```py\n    if x:\n        y()\n    ```\n2. step two');
  assert.match(tabs, /<pre><code>if x:\n\ty\(\)<\/code><\/pre>/);
  assert.match(spaces, /<pre><code>if x:\n    y\(\)<\/code><\/pre>/);
  assert.match(tabs, /^<ol><li>step one<div class="code-block" data-lang="py">[^]*<\/div><\/li><li>step two<\/li><\/ol>$/);
  // The item's content column counts a tab as columns: a 7-space fence under a tab-indented bullet is code.
  const nested = renderMarkdown('\t- item\n       ```js\n       code7\n       ```\nafter');
  assert.match(nested, /<li>item<div class="code-block" data-lang="js">[^]*<pre><code>code7<\/code><\/pre><\/div><\/li><\/ul><p>after<\/p>$/);
});

test('B-052 a bare URL wrapped in emphasis links to the URL without the markers, and the emphasis renders', () => {
  const a = (href: string) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${href.replace('https://', '')}</a>`;
  assert.equal(
    renderMarkdown('Links: **https://example.com/docs** and *https://example.com/a*'),
    `<p>Links: <strong>${a('https://example.com/docs')}</strong> and <em>${a('https://example.com/a')}</em></p>`,
  );
  assert.equal(renderMarkdown('_https://example.com/u_ ~~https://example.com/s~~.'), `<p><em>${a('https://example.com/u')}</em> <del>${a('https://example.com/s')}</del>.</p>`);
  // A URL that really ends in an underscore keeps it.
  assert.match(renderMarkdown('see https://example.com/Foo_'), /href="https:\/\/example\.com\/Foo_"/);
  assert.equal(renderMarkdown('__https://example.com/b__'), `<p><strong>${a('https://example.com/b')}</strong></p>`);
  // Only a marker run that opened right before the URL closes it; other URL characters stay in the link.
  assert.match(renderMarkdown('~https://example.com/~'), /href="https:\/\/example\.com\/~"/);
  assert.equal(
    renderMarkdown('_https://example.com/Foo__'),
    '<p><em><a href="https://example.com/Foo_" target="_blank" rel="noopener noreferrer">example.com/Foo_</a></em></p>',
  );
  assert.match(renderMarkdown('plain https://example.com/a_b_'), /href="https:\/\/example\.com\/a_b_"/);
  // B-072: emphasis opened earlier in the line, with words before the URL, is closed after the URL too.
  const x = (href: string) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${href.replace('https://', '')}</a>`;
  assert.equal(renderMarkdown('**see https://x.example/g**'), `<p><strong>see ${x('https://x.example/g')}</strong></p>`);
  assert.equal(renderMarkdown('*go to https://x.example/h*'), `<p><em>go to ${x('https://x.example/h')}</em></p>`);
  assert.equal(renderMarkdown('***https://x.example/d***'), `<p><em><strong>${x('https://x.example/d')}</strong></em></p>`);
  assert.equal(renderMarkdown('**a** and **see https://x.example/g**.'), `<p><strong>a</strong> and <strong>see ${x('https://x.example/g')}</strong>.</p>`);
  // An emphasis already closed before the URL does not take the URL's own characters.
  assert.match(renderMarkdown('**a** then https://x.example/k**'), /href="https:\/\/x\.example\/k\*\*"/);
  assert.match(renderMarkdown('word_ then https://x.example/k_'), /href="https:\/\/x\.example\/k_"/);
});

test('B-053 an image path quoted only inside code is not counted as shown inline', () => {
  const img = `![shot](${imagePath})`;
  assert.deepEqual([...inlineImageNames(`Code:\n\n\`\`\`md\n${img}\n\`\`\``)], []);
  assert.deepEqual([...inlineImageNames(`Use \`${img}\` to embed`)], []);
  assert.deepEqual([...inlineImageNames(`Here: ${img}`)], ['shot.png']);
});
