import { test } from 'node:test';
import assert from 'node:assert/strict';

test('G-011: ✕ on a tab the bridge cannot close explains instead of sending a close that does nothing', async () => {
  const { closeAction, CLOSE_HINT } = await import('./tab-sheet.ts');
  assert.equal(closeAction({ closeable: false }), 'hint');
  assert.equal(closeAction({}), 'close', 'missing = closeable (CDP, tabs Beside opened)');
  assert.equal(closeAction({ closeable: true }), 'close');
  assert.match(CLOSE_HINT, /laptop/);
});
