import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COLLAPSE_ZONE, dragHeight, flickSpeed, openHeight, releaseHeight } from './sheet.ts';

const b = { peek: 100, max: 800 };

test('sheet follows the finger and stays inside its bounds', () => {
  assert.equal(dragHeight(300, -150, b), 450, 'drag up grows it');
  assert.equal(dragHeight(300, 100, b), 200, 'drag down shrinks it');
  assert.equal(dragHeight(300, -2000, b), 800, 'never taller than max');
  assert.equal(dragHeight(300, 2000, b), 100, 'never shorter than peek');
});

test('a drag keeps the exact height the finger left it at', () => {
  assert.equal(releaseHeight(300, -137, 300, 400, b), 437);
  assert.equal(releaseHeight(null, -333, 100, 400, b), 433, 'pulling a collapsed sheet up');
});

test('a drag that ends next to the bottom collapses the sheet', () => {
  assert.equal(releaseHeight(300, 300 - (b.peek + COLLAPSE_ZONE - 1), 300, 400, b), null);
  assert.equal(releaseHeight(300, 300 - (b.peek + COLLAPSE_ZONE), 300, 400, b), b.peek + COLLAPSE_ZONE);
});

test('a tap opens a collapsed sheet to the last height and leaves an open one alone', () => {
  assert.equal(releaseHeight(null, 3, 100, 520, b), 520);
  assert.equal(releaseHeight(450, -3, 450, 520, b), 450, 'no cycling through fixed sizes');
});

test('opening without a remembered height uses half the max', () => {
  assert.equal(openHeight(0, b), 400);
  assert.equal(openHeight(5000, b), 800);
});

test('a thrown sheet goes all the way; a finger that rests first leaves it in place', () => {
  const fast = [0, 16, 32, 48].map((t) => ({ t, d: t * 2 }));
  assert.equal(flickSpeed(fast, 50), 2);
  assert.equal(flickSpeed(fast, 400), 0, 'held still before lifting');
  assert.equal(flickSpeed([{ t: 0, d: 0 }], 1), 0);
  assert.equal(releaseHeight(600, 96, 600, 400, b, true, 2), null, 'thrown down');
  assert.equal(releaseHeight(300, -96, 300, 400, b, true, -2), b.max, 'thrown up');
  assert.equal(releaseHeight(600, 96, 600, 400, b, true, 0.3), 504, 'a slow drag stays where it was let go');
  assert.equal(releaseHeight(450, 2, 450, 400, b, false, 2), 450, 'a tap is never a throw');
});
