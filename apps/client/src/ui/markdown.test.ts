import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderMarkdown } from './markdown.ts';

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
