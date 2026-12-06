import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HOLD_MS, longPress } from './long-press.ts';

test('tabs button: a tap opens tabs, the hold does not fire', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let holds = 0;
  const lp = longPress(() => holds++);
  lp.down(10, 10);
  t.mock.timers.tick(HOLD_MS - 100);
  lp.cancel(); // finger up
  assert.equal(lp.click(), true, 'the click opens tabs');
  t.mock.timers.tick(1000);
  assert.equal(holds, 0);
});

test('tabs button: holding opens bookmarks once, and the click after it does nothing', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let holds = 0;
  const lp = longPress(() => holds++);
  lp.down(10, 10);
  t.mock.timers.tick(HOLD_MS);
  assert.equal(holds, 1);
  lp.cancel();
  assert.equal(lp.click(), false, 'the click after a hold is swallowed');
  assert.equal(lp.click(), true, 'the next tap is a tap again');
});

test('tabs button: a finger that slides away is no hold', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let holds = 0;
  const lp = longPress(() => holds++);
  lp.down(10, 10);
  lp.move(14, 12); // a little jitter is fine
  lp.move(40, 10);
  t.mock.timers.tick(HOLD_MS * 2);
  assert.equal(holds, 0);
});
