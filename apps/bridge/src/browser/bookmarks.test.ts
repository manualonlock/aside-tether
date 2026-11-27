import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { flattenBookmarks, parseBookmarkTree } from './bookmarks.ts';
import { UrlSuggester } from './suggest.ts';

const file = {
  version: 1,
  roots: {
    bookmark_bar: {
      id: '1',
      name: 'Bookmarks bar',
      type: 'folder',
      children: [
        { id: '5', type: 'url', name: 'Jira', url: 'https://jira.example.com/' },
        {
          id: '6',
          type: 'folder',
          name: 'Work',
          children: [
            { id: '7', type: 'url', name: 'Docs', url: 'https://docs.example.com/' },
            { id: '8', type: 'url', name: 'Bookmarklet', url: 'javascript:alert(1)' },
            { id: '9', type: 'folder', name: 'Empty', children: [] },
          ],
        },
        { id: '10', type: 'url', name: 'Settings', url: 'chrome://settings/' },
      ],
    },
    other: { id: '2', name: 'Other bookmarks', type: 'folder', children: [] },
    synced: { id: '3', name: 'Mobile bookmarks', type: 'folder', children: [{ id: '11', type: 'url', name: 'Phone', url: 'http://m.example.com/' }] },
  },
};

test('keeps Chromium’s root folders and order, dropping empty folders and links the phone cannot open', () => {
  assert.deepEqual(parseBookmarkTree(file), [
    {
      id: '1',
      title: 'Bookmarks bar',
      children: [
        { id: '5', title: 'Jira', url: 'https://jira.example.com/' },
        { id: '6', title: 'Work', children: [{ id: '7', title: 'Docs', url: 'https://docs.example.com/' }] },
      ],
    },
    { id: '3', title: 'Mobile bookmarks', children: [{ id: '11', title: 'Phone', url: 'http://m.example.com/' }] },
  ]);
  assert.deepEqual(
    flattenBookmarks(parseBookmarkTree(file)).map((b) => b.url),
    ['https://jira.example.com/', 'https://docs.example.com/', 'http://m.example.com/'],
  );
});

test('anything that is not Chromium’s format yields no roots', () => {
  for (const raw of [null, 5, 'x', {}, { roots: null }, { roots: { bookmark_bar: { children: 'x' } } }, { roots: { custom: { children: [] } } }]) {
    assert.deepEqual(parseBookmarkTree(raw), [], JSON.stringify(raw));
  }
});

test('a deeply nested or huge file is cut off instead of overflowing', () => {
  let deep: object = { type: 'url', name: 'bottom', url: 'https://deep.example.com/' };
  for (let i = 0; i < 100; i++) deep = { type: 'folder', name: `f${i}`, children: [deep] };
  assert.deepEqual(parseBookmarkTree({ roots: { bookmark_bar: { children: [deep] } } }), []);
  const many = Array.from({ length: 20_000 }, (_, i) => ({ type: 'url', name: `${i}`, url: `https://e.com/${i}` }));
  const links = flattenBookmarks(parseBookmarkTree({ roots: { bookmark_bar: { children: many } } }));
  assert.ok(links.length > 0 && links.length < 10_000);
});

test('reads each profile’s own Bookmarks file through Local State', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tether-bookmarks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const p of ['Default', 'Profile 1']) mkdirSync(join(dir, p));
  writeFileSync(
    join(dir, 'Local State'),
    JSON.stringify({
      profile: { last_used: 'Profile 1' },
      aside: { chromium_profiles: { Default: { chromiumProfileId: 'home' }, 'Profile 1': { chromiumProfileId: 'work' }, '..': { chromiumProfileId: 'up' } } },
    }),
  );
  writeFileSync(join(dir, 'Default', 'Bookmarks'), JSON.stringify(file));
  writeFileSync(join(dir, 'Profile 1', 'Bookmarks'), JSON.stringify({ roots: { other: { children: [{ id: '4', type: 'url', name: 'W', url: 'https://w.example.com/' }] } } }));
  const s = new UrlSuggester(dir);
  assert.equal(flattenBookmarks(s.bookmarkTree('home')).length, 3);
  assert.deepEqual(s.bookmarkTree('work'), [{ id: 'other', title: 'Other bookmarks', children: [{ id: '4', title: 'W', url: 'https://w.example.com/' }] }]);
  assert.equal(s.bookmarkTree(null)[0]?.title, 'Other bookmarks', 'null = the last used profile');
  assert.deepEqual(s.bookmarkTree('nope'), []);
  assert.equal(s.profileDir('up'), null, 'a `..` directory from Local State is not followed');
});
