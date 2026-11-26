import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settleNav, shownUrl, submitNav } from './url-bar.ts';

test('B-027: after Enter the URL bar keeps the submitted URL while navigation is pending', () => {
  const p = submitNav(null, 'https://example.org/?t5=1');
  assert.equal(shownUrl('https://example.com/', p), 'https://example.org/?t5=1');
});

test('B-027: the pending URL is dropped when its navigation completes or fails, not an older one', () => {
  const first = submitNav(null, 'https://a.test/');
  const second = submitNav(first, 'https://b.test/');
  assert.equal(settleNav(second, first), second, 'a late settle of an earlier submit keeps the newer one');
  assert.equal(shownUrl('https://old.test/', settleNav(second, first)), 'https://b.test/');
  assert.equal(settleNav(second, second), null);
  assert.equal(shownUrl('https://b.test/', settleNav(second, second)), 'https://b.test/');
});
