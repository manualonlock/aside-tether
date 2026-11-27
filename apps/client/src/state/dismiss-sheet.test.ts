import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closesOnRelease, pullOffset, shadeLeft } from './dismiss-sheet.ts';

test('the sheet follows the finger downwards only', () => {
  assert.equal(pullOffset(500, 560), 60);
  assert.equal(pullOffset(500, 440), 0, 'pulled up: stays open');
  assert.equal(pullOffset(500, 500.4), 0);
});

test('a long enough pull closes it, a short one springs back', () => {
  assert.equal(closesOnRelease(90, 0.1, 300), true, '30 % of 300 px');
  assert.equal(closesOnRelease(80, 0.1, 300), false);
  assert.equal(closesOnRelease(140, 0.1, 800), true, 'a tall sheet needs at most 140 px');
  assert.equal(closesOnRelease(130, 0.1, 800), false);
});

test('a flick closes it after a short pull, a wobble does not', () => {
  assert.equal(closesOnRelease(40, 0.8, 300), true);
  assert.equal(closesOnRelease(10, 2, 300), false, 'too short');
  assert.equal(closesOnRelease(40, 0.2, 300), false, 'too slow');
});

test('the scrim fades with the pull', () => {
  assert.equal(shadeLeft(0, 300), 1);
  assert.equal(shadeLeft(150, 300), 0.5);
  assert.equal(shadeLeft(400, 300), 0);
  assert.equal(shadeLeft(10, 0), 1, 'not measured yet');
});
