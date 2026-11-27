import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inlineCompletion, rowLabel, suggestRows } from './url-bar.ts';

test('inline completion finishes the host while no slash was typed, like Safari', () => {
  assert.equal(inlineCompletion('git', 'https://github.com/a/b'), 'hub.com');
  assert.equal(inlineCompletion('Git', 'https://www.github.com/'), 'hub.com', 'case and www. are ignored');
  assert.equal(inlineCompletion('www.git', 'https://github.com/'), 'hub.com', 'a typed www. is ignored too');
  assert.equal(inlineCompletion('https://git', 'https://github.com/'), 'hub.com');
  assert.equal(inlineCompletion('github.com/man', 'https://github.com/manualonlock/'), 'ualonlock', 'with a slash: the whole address');
});

test('no inline completion for a search phrase, a different site or an already complete host', () => {
  assert.equal(inlineCompletion('git hub', 'https://github.com/'), null);
  assert.equal(inlineCompletion('hub', 'https://github.com/'), null);
  assert.equal(inlineCompletion('github.com', 'https://github.com/x'), null);
  assert.equal(inlineCompletion('', 'https://github.com/'), null);
  assert.equal(inlineCompletion('https://', 'https://github.com/'), null);
});

test('open tabs that match come first as "switch to tab", without repeating them as pages', () => {
  const tabs = [
    { id: 't1', url: 'https://github.com/pulls', title: 'Pull requests' },
    { id: 't2', url: 'https://github.com/', title: 'GitHub' },
    { id: 't3', url: 'https://example.com/', title: 'Example' },
  ];
  const pages = [
    { url: 'https://github.com/', title: 'GitHub', source: 'history' as const },
    { url: 'https://github.com/pulls/', title: 'Pull requests', source: 'history' as const },
    { url: 'https://github.com/x', title: '', source: 'bookmark' as const },
  ];
  const rows = suggestRows('git', pages, tabs, 't2');
  assert.deepEqual(rows.map((r) => (r.kind === 'tab' ? `tab:${r.tabId}` : r.url)), ['tab:t1', 'https://github.com/', 'https://github.com/x'], 'the tab on screen is not offered');
  assert.deepEqual(suggestRows('pull req', [], tabs, null).map((r) => r.kind), ['tab'], 'every word, in title or address');
  assert.deepEqual(suggestRows('  ', pages, tabs, null), []);
  assert.equal(suggestRows('git', pages, tabs, null, 2).length, 2);
});

test('row addresses drop scheme, www. and the trailing slash', () => {
  assert.equal(rowLabel('https://www.github.com/'), 'github.com');
  assert.equal(rowLabel('http://example.com/a/'), 'example.com/a');
});
