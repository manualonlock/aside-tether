import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { flattenBookmarks, parseBookmarkTree, parsePinnedTabs } from './bookmarks.ts';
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

test('parsePinnedTabs: the account-synced pins Aside shows, else the local ones; only web pages', () => {
  const gmail = { title: 'Gmail', url: 'https://mail.google.com/mail/u/0/#inbox' };
  const synced = [gmail, { title: 'New Tab', url: 'chrome://newtab/' }, { title: 'x' }, null];
  assert.deepEqual(parsePinnedTabs({ account_values: { pinned_tabs: synced }, pinned_tabs: [{ title: 'Local', url: 'https://l.example/' }] }), [gmail], 'only web pages: no pinned New Tab');
  assert.deepEqual(parsePinnedTabs({ pinned_tabs: [{ url: 'https://l.example/' }] }), [{ title: '', url: 'https://l.example/' }]);
  assert.deepEqual(parsePinnedTabs({}), []);
  assert.deepEqual(parsePinnedTabs(null), []);
});

test('UrlSuggester.pinnedTabs reads the profile\'s Secure Preferences and follows changes', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tether-pins-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'Default'));
  writeFileSync(join(dir, 'Local State'), JSON.stringify({ profile: { last_used: 'Default' }, aside: { chromium_profiles: { Default: { chromiumProfileId: 'home' } } } }));
  const prefs = join(dir, 'Default', 'Secure Preferences');
  writeFileSync(prefs, JSON.stringify({ account_values: { pinned_tabs: [{ title: 'Gmail', url: 'https://mail.google.com/' }] } }));
  const s = new UrlSuggester(dir);
  assert.deepEqual(s.pinnedTabs('home'), [{ title: 'Gmail', url: 'https://mail.google.com/' }]);
  assert.deepEqual(s.pinnedTabs('nobody'), []);
  writeFileSync(prefs, JSON.stringify({ account_values: { pinned_tabs: [] } }));
  utimesSync(prefs, new Date(), new Date(Date.now() + 5000));
  assert.deepEqual(s.pinnedTabs('home'), []);
});

test('UrlSuggester.pinnedTabs: each pin carries its icon from the profile\'s Favicons store, the page\'s own else its site\'s', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tether-pin-icons-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'Default'));
  writeFileSync(join(dir, 'Local State'), JSON.stringify({ profile: { last_used: 'Default' }, aside: { chromium_profiles: { Default: { chromiumProfileId: 'home' } } } }));
  writeFileSync(
    join(dir, 'Default', 'Secure Preferences'),
    JSON.stringify({ account_values: { pinned_tabs: [{ title: 'Gmail', url: 'https://mail.google.com/mail/u/0/#inbox' }, { title: 'Docs', url: 'https://docs.example/a' }, { title: 'None', url: 'https://none.example/' }] } }),
  );
  const db = new DatabaseSync(join(dir, 'Default', 'Favicons'));
  db.exec(`CREATE TABLE icon_mapping (page_url TEXT, icon_id INTEGER);
    CREATE TABLE favicon_bitmaps (icon_id INTEGER, image_data BLOB, width INTEGER, last_updated INTEGER);
    INSERT INTO icon_mapping VALUES ('https://mail.google.com/mail/u/1/#sent', 1), ('https://docs.example/a', 2), ('https://docs.example/b', 3);
    INSERT INTO favicon_bitmaps VALUES (1, x'89504e47', 32, 5), (2, x'89504e4701', 16, 1), (2, x'89504e4702', 32, 2), (3, x'ffd8ff', 32, 9);`);
  db.close();
  const pins = new UrlSuggester(dir).pinnedTabs('home');
  assert.equal(pins[0]!.iconUrl, `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')}`, 'another page of the site');
  assert.equal(pins[1]!.iconUrl, `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x02]).toString('base64')}`, 'the page\'s own, the larger size');
  assert.equal(pins[2]!.iconUrl, undefined);
});
