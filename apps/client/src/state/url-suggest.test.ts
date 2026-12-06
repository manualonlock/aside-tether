import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acceptedCompletion, inlineCompletion, rowLabel, suggestRows } from './url-bar.ts';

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

test('B-029: pages fetched for an earlier query are not offered once the text no longer matches them', () => {
  const alpha = [
    { url: 'https://alpha.example/', title: 'Alpha home', source: 'history' as const },
    { url: 'https://example.org/a', title: 'Alpha docs', source: 'bookmark' as const },
  ];
  assert.equal(suggestRows('alpha', alpha, [], null).length, 2);
  assert.equal(suggestRows('alp', alpha, [], null).length, 2, 'still matching while the text is a prefix');
  assert.deepEqual(suggestRows('bravo', alpha, [], null), [], 'the reply for "bravo" has not arrived: no alpha rows');
  const tab = { id: 't1', url: 'https://bravo.example/', title: 'Bravo' };
  assert.deepEqual(suggestRows('bravo', alpha, [tab], null).map((r) => r.kind), ['tab'], 'local tabs still offered');
  assert.equal(suggestRows('https://www.alpha.ex', alpha, [], null).length, 1, 'a typed scheme and www. are ignored, as on the bridge');
  const ru = [{ url: 'https://market.example.ru/', title: 'Яндекс Маркет', source: 'history' as const }];
  assert.equal(suggestRows('яндекс', ru, [], null).length, 1, 'titles compare case-insensitively beyond ASCII');
});

test('B-058: titles compare equal whichever Unicode normalization form (NFC/NFD) the title and the typed text use', () => {
  const pages = [{ url: 'https://docs.example/d/1', title: 'Résumé 2026'.normalize('NFD'), source: 'history' as const }];
  assert.equal(suggestRows('résumé'.normalize('NFC'), pages, [], null).length, 1, 'NFC typed, NFD page title');
  assert.equal(suggestRows('RÉSUMÉ'.normalize('NFC'), pages, [], null).length, 1, 'case still folded (B-028)');
  const tabs = [{ id: 't1', url: 'https://cafe.example/', title: 'Café menu'.normalize('NFC') }];
  assert.deepEqual(suggestRows('café'.normalize('NFD'), [], tabs, null).map((r) => r.kind), ['tab'], 'NFD typed, NFC tab title');
  assert.deepEqual(suggestRows('menu2', pages, tabs, null), [], 'control: unrelated text matches nothing');
});

test('row addresses drop scheme, www. and the trailing slash', () => {
  assert.equal(rowLabel('https://www.github.com/'), 'github.com');
  assert.equal(rowLabel('http://example.com/a/'), 'example.com/a');
});

test('B-065 inline completion keeps the suggestion\'s letter case, only the comparison ignores it', () => {
  assert.equal(inlineCompletion('youtube.com/w', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'atch?v=dQw4w9WgXcQ');
  assert.equal(inlineCompletion('docs.example.org/G', 'https://docs.example.org/Guide/GettingStarted'), 'uide/GettingStarted');
  assert.equal(inlineCompletion('bit.ly/', 'https://bit.ly/3XyZAbC'), '3XyZAbC');
  assert.equal(inlineCompletion('GITHUB.com/micro', 'https://github.com/Microsoft/TypeScript'), 'soft/TypeScript', 'a typed prefix in another case still matches');
  assert.equal(inlineCompletion('git', 'https://GitHub.com/'), 'Hub.com', 'the host keeps its case too');
  assert.equal(inlineCompletion('github.com/x', 'https://github.com/Y'), null);
});

test('B-075 accepting a completion opens the suggestion in its own letter case, a typed scheme or www. kept', () => {
  assert.equal(acceptedCompletion('docs.example.org/g', 'https://docs.example.org/Guide/GettingStarted'), 'docs.example.org/Guide/GettingStarted');
  assert.equal(acceptedCompletion('GitHub.com/m', 'https://github.com/microsoft/TypeScript'), 'github.com/microsoft/TypeScript');
  assert.equal(acceptedCompletion('https://www.GitHub.com/m', 'https://github.com/microsoft/TypeScript'), 'https://www.github.com/microsoft/TypeScript');
  assert.equal(acceptedCompletion('Git', 'https://github.com/a/b'), 'github.com', 'a host completion opens the host');
  assert.equal(acceptedCompletion('github.com', 'https://github.com/'), null, 'nothing to complete');
});
