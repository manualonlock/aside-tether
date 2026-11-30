import { test } from 'node:test';
import assert from 'node:assert/strict';

test('G-011: ✕ on a tab the bridge cannot close explains instead of sending a close that does nothing', async () => {
  const { closeAction, CLOSE_HINT } = await import('./tab-sheet.ts');
  assert.equal(closeAction({ closeable: false }), 'hint');
  assert.equal(closeAction({}), 'close', 'missing = closeable (CDP, tabs Aside Tether opened)');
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

test('G-015: while an agent run is live in this profile the sheet offers the tab it works in', async () => {
  const { agentTab } = await import('./tab-sheet.ts');
  const tab = (id: string) => ({ id, title: id, url: `https://${id}.test/`, active: false });
  const tabs = [tab('t1'), tab('t2'), tab('t3')];
  const s = (id: string, anchorTargetId: string | undefined, updatedAt: string, profileId = 'home') => ({ id, title: id, status: 'running', createdAt: '', updatedAt, profileId, anchorTargetId });
  const running = new Set(['run1', 'run2']);
  const sessions = [s('idle1', 't1', '2026-11-27T10:05:00Z'), s('run1', 't2', '2026-11-27T10:01:00Z'), s('run2', 't3', '2026-11-27T10:03:00Z')];

  assert.equal(agentTab(sessions, running, tabs, 'home'), 't3', 'the most recently active live run; idle sessions never count');
  assert.equal(agentTab(sessions, new Set(), tabs, 'home'), null, 'no live run: no offer');
  assert.equal(agentTab(sessions, null, tabs, 'home'), null, 'run state not known yet');
  assert.equal(agentTab([s('run1', 'gone', '2026-11-27T10:01:00Z')], running, tabs, 'home'), null, 'its tab is not open in this profile');
  assert.equal(agentTab([s('run1', undefined, '2026-11-27T10:01:00Z')], running, tabs, 'home'), null, 'no anchor tab known');
  assert.equal(agentTab([s('run1', 't2', '2026-11-27T10:01:00Z', 'work')], running, tabs, 'home'), null, 'a run in another profile');
  assert.equal(agentTab([s('run1', 't2', '2026-11-27T10:01:00Z', 'work')], running, tabs, null), 't2', 'no profile notion (CDP)');
});

test('M12: new-tab address input trims values and ignores blank submits', async () => {
  const { newTabTarget } = await import('./tab-sheet.ts');
  assert.equal(newTabTarget(''), null);
  assert.equal(newTabTarget('   \t\n '), null);
  assert.equal(newTabTarget('  github.com/openai  '), 'github.com/openai');
  assert.equal(newTabTarget('weather berlin'), 'weather berlin');
});
