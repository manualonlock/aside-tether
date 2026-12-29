import assert from 'node:assert/strict';
import { test } from 'node:test';
import { enterSends } from './enter-key.ts';

const press = (over: Partial<Parameters<typeof enterSends>[0]> = {}) => ({ key: 'Enter', shiftKey: false, metaKey: false, ctrlKey: false, isComposing: false, ...over });

test('on a touch screen Enter is a new line; only Cmd/Ctrl+Enter sends', () => {
  assert.equal(enterSends(press(), true), false);
  assert.equal(enterSends(press({ shiftKey: true }), true), false);
  assert.equal(enterSends(press({ metaKey: true }), true), true);
  assert.equal(enterSends(press({ ctrlKey: true }), true), true);
});

test('with a mouse Enter sends and Shift+Enter is a new line', () => {
  assert.equal(enterSends(press(), false), true);
  assert.equal(enterSends(press({ shiftKey: true }), false), false);
  assert.equal(enterSends(press({ isComposing: true }), false), false, 'Enter that picks an IME candidate');
  assert.equal(enterSends(press({ key: 'a' }), false), false);
});
