import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FrameThrottle } from './frame-throttle.ts';

test('at most one frame per gap, latest wins, and the last frame of a burst always goes out', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const out: number[] = [];
  const th = new FrameThrottle<number>((f) => out.push(f), () => 100);
  th.offer(1);
  assert.deepEqual(out, [1], 'the first frame (a still page has only this one) goes out at once');
  t.mock.timers.tick(10);
  th.offer(2);
  t.mock.timers.tick(10);
  th.offer(3);
  assert.deepEqual(out, [1], 'within the gap: held');
  t.mock.timers.tick(80);
  assert.deepEqual(out, [1, 3], 'the latest held frame goes out when the gap ends');
  t.mock.timers.tick(500);
  th.offer(4);
  assert.deepEqual(out, [1, 3, 4], 'after a quiet spell: at once');
});

test('reset drops a held frame and lets the next one out at once', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const out: number[] = [];
  const th = new FrameThrottle<number>((f) => out.push(f), () => 100);
  th.offer(1);
  th.offer(2);
  th.reset();
  th.offer(3);
  t.mock.timers.tick(200);
  assert.deepEqual(out, [1, 3]);
});
