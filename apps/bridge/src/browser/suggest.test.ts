import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { matchScore, rankCandidates, UrlSuggester, type Candidate } from './suggest.ts';

const NOW = Date.UTC(2026, 10, 27);
const DAY = 86_400_000;
const toChromium = (ms: number) => BigInt(ms + 11_644_473_600_000) * 1000n;

function cand(url: string, over: Partial<Candidate> = {}): Candidate {
  return { url, title: '', visits: 1, typed: 0, lastVisitMs: NOW - DAY, bookmarked: false, ...over };
}

test('a page whose address starts with the query beats one that only mentions it', () => {
  assert.equal(matchScore('git', { url: 'https://github.com/x', title: '' }), 100);
  assert.equal(matchScore('ycomb', { url: 'https://news.ycombinator.com/', title: '' }), 60, 'host label');
  assert.equal(matchScore('pull requests', { url: 'https://example.com/', title: 'Open pull requests' }), 40, 'title words');
  assert.equal(matchScore('ull', { url: 'https://example.com/', title: 'Pulls' }), 15, 'substring');
  assert.equal(matchScore('zzz', { url: 'https://example.com/', title: 'Pulls' }), 0);
  assert.equal(matchScore('git', { url: 'https://www.GitHub.com/', title: '' }), 100, 'www. and case are ignored');
  assert.equal(matchScore('github.com/ma', { url: 'https://github.com/manualonlock', title: '' }), 100, 'with a path');
});

test('typing a host suggests its root first, standing for all its pages', () => {
  const r = rankCandidates('git', [cand('https://github.com/a/b', { visits: 3 }), cand('https://github.com/c', { visits: 2 })], NOW, 5);
  assert.equal(r[0]!.url, 'https://github.com/');
  assert.equal(r.length, 3);
  assert.equal(rankCandidates('github pulls', [cand('https://github.com/pulls', { title: 'Pulls' })], NOW, 5).length, 1, 'no root for a phrase');
});

test('typed and frequently visited pages rank above a one-off visit, and recent above stale', () => {
  const r = rankCandidates('exa', [
    cand('https://example.com/once'),
    cand('https://example.com/often', { visits: 40, typed: 5 }),
    cand('https://example.com/stale', { visits: 40, typed: 5, lastVisitMs: NOW - 400 * DAY }),
  ], NOW, 5);
  assert.deepEqual(r.slice(1).map((s) => s.url), ['https://example.com/often', 'https://example.com/stale', 'https://example.com/once']);
});

test('the same page is listed once and non-web schemes are never suggested', () => {
  const r = rankCandidates('exa', [
    cand('http://example.com/'),
    cand('https://www.example.com/', { title: 'Example' }),
    cand('chrome://example/'),
    cand('javascript:example()'),
  ], NOW, 5);
  assert.equal(r.length, 1);
  assert.equal(r[0]!.title, 'Example');
});

test('an empty query suggests nothing', () => {
  assert.deepEqual(rankCandidates('  ', [cand('https://example.com/')], NOW, 5), []);
  assert.deepEqual(rankCandidates('https://', [cand('https://example.com/')], NOW, 5), []);
});

function fakeUserData(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'tether-suggest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const p of ['Default', 'Profile 2']) mkdirSync(join(dir, p));
  writeFileSync(join(dir, 'Local State'), JSON.stringify({
    profile: { last_used: 'Default' },
    aside: { chromium_profiles: { 'Profile 2': { chromiumProfileId: 'work-id' }, '../evil': { chromiumProfileId: 'evil-id' } } },
  }));
  const db = new DatabaseSync(join(dir, 'Profile 2', 'History'));
  db.exec('CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, typed_count INTEGER, last_visit_time INTEGER, hidden INTEGER)');
  const ins = db.prepare('INSERT INTO urls (url, title, visit_count, typed_count, last_visit_time, hidden) VALUES (?, ?, ?, ?, ?, ?)');
  ins.run('https://jira.example.com/browse/CART-1', 'CART-1 Fix it', 12, 3, toChromium(NOW - DAY), 0);
  ins.run('https://jira.example.com/secret', 'hidden page', 50, 50, toChromium(NOW), 1);
  ins.run('https://example.com/100%_done', 'Percent', 1, 0, toChromium(NOW), 0);
  db.close();
  writeFileSync(join(dir, 'Profile 2', 'Bookmarks'), JSON.stringify({
    roots: { bookmark_bar: { children: [{ type: 'folder', children: [{ type: 'url', url: 'https://jiradocs.example.org/', name: 'Jira docs' }] }] } },
  }));
  return dir;
}

test('reads the profile’s History and Bookmarks through Local State, skipping hidden rows', (t) => {
  const s = new UrlSuggester(fakeUserData(t));
  const items = s.suggest('work-id', 'jira', 8, NOW);
  assert.deepEqual(items.map((i) => [i.source, i.url]), [
    ['history', 'https://jira.example.com/'],
    ['history', 'https://jira.example.com/browse/CART-1'],
    ['bookmark', 'https://jiradocs.example.org/'],
  ]);
  assert.equal(s.suggest('work-id', '100%', 8, NOW)[0]?.url, 'https://example.com/100%_done', 'LIKE wildcards are matched literally');
  assert.equal(s.suggest('work-id', '10_', 8, NOW).length, 0);
});

test('an unknown profile, a missing database or a bad directory suggests nothing', (t) => {
  const dir = fakeUserData(t);
  const s = new UrlSuggester(dir);
  assert.deepEqual(s.suggest('nope', 'jira', 8, NOW), []);
  assert.deepEqual(s.suggest('evil-id', 'jira', 8, NOW), [], 'directory names from Local State are checked');
  assert.deepEqual(s.suggest(null, 'jira', 8, NOW), [], 'last used profile (Default) has no History');
  assert.deepEqual(new UrlSuggester(join(dir, 'missing')).suggest('work-id', 'jira'), []);
  assert.deepEqual(new UrlSuggester('').suggest('work-id', 'jira'), []);
});

test('history titles and addresses match case-insensitively beyond ASCII (Cyrillic, accented)', (t) => {
  const dir = fakeUserData(t);
  const db = new DatabaseSync(join(dir, 'Profile 2', 'History'));
  const ins = db.prepare('INSERT INTO urls (url, title, visit_count, typed_count, last_visit_time, hidden) VALUES (?, ?, ?, ?, ?, ?)');
  ins.run('https://market.example.ru/', 'Яндекс Маркет', 5, 0, toChromium(NOW - DAY), 0);
  ins.run('https://lower.example.ru/', 'яндекс нижний', 1, 0, toChromium(NOW - 30 * DAY), 0);
  ins.run('https://school.example.fr/', 'École Café', 2, 0, toChromium(NOW - DAY), 0);
  ins.run('https://hidden.example.ru/', 'Яндекс скрытый', 99, 99, toChromium(NOW), 1);
  ins.run('https://xn--e1afmkfd.example/ПУТЬ', null, 1, 0, toChromium(NOW - DAY), 0);
  db.close();
  const s = new UrlSuggester(dir);
  for (const q of ['яндекс', 'Яндекс', 'ЯНДЕКС']) {
    assert.deepEqual(s.suggest('work-id', q, 8, NOW).map((i) => i.url), ['https://market.example.ru/', 'https://lower.example.ru/'], q);
  }
  assert.deepEqual(s.suggest('work-id', 'маркет', 8, NOW).map((i) => i.url), ['https://market.example.ru/']);
  for (const q of ['école', 'École', 'café']) assert.deepEqual(s.suggest('work-id', q, 8, NOW).map((i) => i.url), ['https://school.example.fr/'], q);
  assert.deepEqual(s.suggest('work-id', 'путь', 8, NOW).map((i) => i.url), ['https://xn--e1afmkfd.example/ПУТЬ'], 'a null-title page matches by its address');
  assert.ok(!s.suggest('work-id', 'скрытый', 8, NOW).length, 'hidden rows stay out');
});

test('B-058: titles and queries match whichever Unicode normalization form (NFC/NFD) each uses', (t) => {
  const dir = fakeUserData(t);
  const db = new DatabaseSync(join(dir, 'Profile 2', 'History'));
  const ins = db.prepare('INSERT INTO urls (url, title, visit_count, typed_count, last_visit_time, hidden) VALUES (?, ?, ?, ?, ?, ?)');
  ins.run('https://docs.example/d/1', 'Résumé 2026'.normalize('NFD'), 3, 0, toChromium(NOW - DAY), 0);
  ins.run('https://docs.example/d/2', 'Café menu'.normalize('NFC'), 2, 0, toChromium(NOW - DAY), 0);
  ins.run('https://docs.example/d/3', 'Йога утром'.normalize('NFD'), 1, 0, toChromium(NOW - DAY), 0);
  db.close();
  const s = new UrlSuggester(dir);
  const urls = (q: string) => s.suggest('work-id', q, 8, NOW).map((i) => i.url);
  assert.deepEqual(urls('résumé'.normalize('NFC')), ['https://docs.example/d/1'], 'NFC query, NFD title');
  assert.deepEqual(urls('résumé'.normalize('NFD')), ['https://docs.example/d/1'], 'NFD query, NFD title (control)');
  assert.deepEqual(urls('café'.normalize('NFD')), ['https://docs.example/d/2'], 'NFD query, NFC title');
  assert.deepEqual(urls('café'.normalize('NFC')), ['https://docs.example/d/2'], 'NFC query, NFC title (control)');
  assert.deepEqual(urls('йога'.normalize('NFC')), ['https://docs.example/d/3'], 'NFC query, NFD Cyrillic title');
  assert.deepEqual(urls('РЕЗЮМЕ'), [], 'unrelated words still match nothing');
  assert.deepEqual(urls('2026'), ['https://docs.example/d/1'], 'ASCII control');
  assert.equal(matchScore('résumé'.normalize('NFC'), { url: 'https://a.example/', title: 'Résumé'.normalize('NFD') }), 40);
  assert.equal(matchScore('RÉSUMÉ'.normalize('NFD').toLowerCase(), { url: 'https://a.example/', title: 'résumé'.normalize('NFC') }), 40);
});

test('a word after a non-ASCII letter is not at a word start; after a space it is', () => {
  assert.equal(matchScore('маркет', { url: 'https://a.example/', title: 'Яндекс Маркет' }), 40);
  assert.equal(matchScore('ркет', { url: 'https://a.example/', title: 'Яндекс Маркет' }), 15);
});
