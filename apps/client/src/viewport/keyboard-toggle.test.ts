import assert from 'node:assert/strict';
import { test } from 'node:test';
import { preserveKeyboardFocus } from './keyboard-toggle.ts';

test('pressing the keyboard toggle preserves proxy focus until click can close it', () => {
  let open = true;
  let prevented = false;
  preserveKeyboardFocus(open, { preventDefault: () => { prevented = true; } });
  if (!prevented) open = false; // Button focus would blur the proxy before click.
  open = !open;
  assert.equal(open, false);
});

test('the toggle allows ordinary pointer focus while the proxy is closed', () => {
  preserveKeyboardFocus(false, { preventDefault: () => assert.fail('button focus was prevented') });
});
