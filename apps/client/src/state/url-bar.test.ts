import { test } from 'node:test';
import assert from 'node:assert/strict';
import { barLabel, settleNav, shownUrl, submitNav } from './url-bar.ts';

test('B-027: after Enter the URL bar keeps the submitted URL while navigation is pending', () => {
  const p = submitNav('https://example.org/?t5=1');
  assert.equal(shownUrl('https://example.com/', p), 'https://example.org/?t5=1');
});

test('B-027: the pending URL is dropped when its navigation completes or fails, not an older one', () => {
  const first = submitNav('https://a.test/');
  const second = submitNav('https://b.test/');
  assert.equal(settleNav(second, first), second, 'a late settle of an earlier submit keeps the newer one');
  assert.equal(shownUrl('https://old.test/', settleNav(second, first)), 'https://b.test/');
  assert.equal(settleNav(second, second), null);
  assert.equal(shownUrl('https://b.test/', settleNav(second, second)), 'https://b.test/');
});

test('G-009: Forward is offered next to Back and follows the page history', async () => {
  const { navButtons } = await import('./url-bar.ts');
  assert.deepEqual(navButtons({ canGoBack: true, canGoForward: true }), { back: true, forward: true });
  assert.deepEqual(navButtons({ canGoBack: true, canGoForward: false }), { back: true, forward: false });
  assert.deepEqual(navButtons(null), { back: false, forward: false }, 'no page yet: nothing to go to');
});

test('G-010: the top bar shows loading while any navigation request is pending or the page reports loading', async () => {
  const { navLoading, navStarted, navSettled } = await import('./url-bar.ts');
  let n = 0;
  assert.equal(navLoading(n, { loading: false }), false);
  n = navStarted(n); // Enter in the URL bar
  assert.equal(navLoading(n, { loading: false }), true, 'from submit, before any page.state');
  n = navStarted(n); // Reload while the goto is still pending
  n = navSettled(n);
  assert.equal(navLoading(n, { loading: false }), true, 'one request still pending');
  n = navSettled(n);
  assert.equal(navLoading(n, { loading: false }), false, 'nav result in: no indicator');
  assert.equal(navSettled(0), 0, 'never below zero');
  assert.equal(navLoading(0, { loading: true }), true, 'the page itself is loading (CDP frame events)');
  assert.equal(navLoading(0, null), false);
});

test('the address bar at rest shows just the site', () => {
  assert.equal(barLabel('https://www.github.com/nshift/aside/pull/12?tab=files'), 'github.com');
  assert.equal(barLabel('https://teams.cloud.microsoft/v2/'), 'teams.cloud.microsoft');
  assert.equal(barLabel('http://127.0.0.1:8793/x'), '127.0.0.1');
  assert.equal(barLabel('about:blank'), 'about:blank');
  assert.equal(barLabel('cats with hats'), 'cats with hats', 'a search on its way');
  assert.equal(barLabel(''), '');
});
