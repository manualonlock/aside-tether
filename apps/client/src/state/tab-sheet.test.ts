import { test } from 'node:test';
import assert from 'node:assert/strict';

test('G-011: ✕ on a tab the bridge cannot close explains instead of sending a close that does nothing', async () => {
  const { closeAction, CLOSE_HINT } = await import('./tab-sheet.ts');
  assert.equal(closeAction({ closeable: false }), 'hint');
  assert.equal(closeAction({}), 'close', 'missing = closeable (CDP, tabs Beside opened)');
  assert.equal(closeAction({ closeable: true }), 'close');
  assert.match(CLOSE_HINT, /laptop/);
});

test('G-012: a pending or failing profile switch never blocks picking another profile; the latest pick wins', async () => {
  const { profileButton } = await import('./tab-sheet.ts');
  const work = { id: 'work', connected: true };
  const home = { id: 'home', connected: true };
  // On home, a switch to work is pending (its driver keeps failing).
  assert.deepEqual(profileButton(home, 'home', 'work', 'profile'), { checked: false, disabled: false, sends: true }, 'back to the working profile');
  assert.deepEqual(profileButton(work, 'home', 'work', 'profile'), { checked: true, disabled: false, sends: false }, 'the pending pick is shown, not sent twice');
  assert.deepEqual(profileButton({ id: 'lab', connected: true }, 'home', 'work', 'profile').disabled, false);
  // Settled: the bridge's profile decides again.
  assert.deepEqual(profileButton(home, 'home', null, null), { checked: true, disabled: false, sends: false });
  assert.equal(profileButton({ id: 'off', connected: false }, 'home', null, null).disabled, true, 'a disconnected profile stays disabled');
  assert.equal(profileButton(work, 'home', null, 'new-tab').disabled, true, 'a new tab being opened still holds the sheet');
});
