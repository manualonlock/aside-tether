import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BookmarkNode } from '@aside-tether/protocol';
import { BookmarkMemory, bookmarkShortcuts, bookmarksProfile, linkCount, openFolder } from './bookmarks.ts';

const jira = { id: '5', title: 'Jira', url: 'https://jira.example.com/' };
const docs = { id: '7', title: 'Docs', url: 'https://docs.example.com/' };
const work: BookmarkNode = { id: '6', title: 'Work', children: [docs, { id: '8', title: 'Deep', children: [jira] }] };
const bar: BookmarkNode = { id: '1', title: 'Bookmarks bar', children: [jira, work] };
const mobile: BookmarkNode = { id: '3', title: 'Mobile bookmarks', children: [docs] };

test('a single root folder is listed by its contents, several roots as folders', () => {
  assert.deepEqual(openFolder([bar], []), { nodes: [jira, work], trail: [] });
  assert.deepEqual(openFolder([bar, mobile], []), { nodes: [bar, mobile], trail: [] });
  assert.deepEqual(openFolder([], []), { nodes: [], trail: [] });
});

test('a path of folder ids opens nested folders and builds the breadcrumb', () => {
  assert.deepEqual(openFolder([bar], ['6', '8']), {
    nodes: [jira],
    trail: [
      { id: '6', title: 'Work' },
      { id: '8', title: 'Deep' },
    ],
  });
  assert.deepEqual(openFolder([bar, mobile], ['3']).trail, [{ id: '3', title: 'Mobile bookmarks' }]);
});

test('a path whose folder is gone stops at the last folder that still exists', () => {
  assert.deepEqual(openFolder([bar], ['6', 'gone', '8']).trail, [{ id: '6', title: 'Work' }]);
  assert.deepEqual(openFolder([bar], ['5']).trail, [], 'a link id is not a folder');
});

test('a folder counts its links at any depth', () => {
  assert.equal(linkCount(bar), 3);
  assert.equal(linkCount(jira), 1);
  assert.equal(linkCount({ id: 'x', title: '', children: [] }), 0);
});

test('the open folder and the last tree are remembered per profile', () => {
  const m = new BookmarkMemory();
  assert.deepEqual(m.get('home'), { path: [], roots: null });
  m.setRoots('home', [bar]);
  m.setPath('home', ['6']);
  m.setPath('work', ['3']);
  m.setRoots(null, [mobile]);
  assert.deepEqual(m.get('home'), { path: ['6'], roots: [bar] });
  assert.deepEqual(m.get('work'), { path: ['3'], roots: null });
  assert.deepEqual(m.get(null), { path: [], roots: [mobile] });
});

test('bookmarks follow the profile being switched to, else the streamed one', () => {
  assert.equal(bookmarksProfile('home', null), 'home');
  assert.equal(bookmarksProfile('home', 'work'), 'work');
  assert.equal(bookmarksProfile(null, null), null);
});

test('tab panel: the shortcut strip lists the bookmarks bar, and a folder in it opens by its path', () => {
  const bar = { id: 'bar', title: 'Bookmarks bar', children: [{ id: 'l', title: 'Mail', url: 'https://mail.example/' }, { id: 'f', title: 'Travel', children: [] }] };
  const other = { id: 'o', title: 'Other bookmarks', children: [{ id: 'x', title: 'X', url: 'https://x.example/' }] };
  const two = bookmarkShortcuts([other, bar]);
  assert.deepEqual(two.items.map((n) => n.id), ['l', 'f']);
  assert.deepEqual(openFolder([other, bar], two.pathTo(bar.children[1]!)).nodes, []);
  assert.deepEqual(two.pathTo(bar.children[1]!), ['bar', 'f']);
  assert.deepEqual(bookmarkShortcuts([bar]).pathTo(bar.children[1]!), ['f'], 'a single root is skipped by openFolder');
  assert.deepEqual(bookmarkShortcuts([]).items, []);
});
