import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FULL_CLIP, MIN_CROP, adjustClip, clipFromDrag, clipPixelRect, commitDragClip, isCropped, screenshotFilename, truncationNotice } from './screenshot.ts';

test('isCropped detects meaningful crops and ignores full-frame bounds', () => {
  assert.equal(isCropped(FULL_CLIP), false);
  assert.equal(isCropped({ x: 0.001, y: 0, width: 0.999, height: 1 }), false);
  assert.equal(isCropped({ x: 0.1, y: 0.1, width: 0.8, height: 0.8 }), true);
});

test('clipFromDrag normalizes reversed drags and commitDragClip resets tiny taps', () => {
  const dragged = clipFromDrag({ x: 0.8, y: 0.7 }, { x: 0.2, y: 0.1 });
  assert.ok(Math.abs(dragged.x - 0.2) < 1e-9);
  assert.ok(Math.abs(dragged.y - 0.1) < 1e-9);
  assert.ok(Math.abs(dragged.width - 0.6) < 1e-9);
  assert.ok(Math.abs(dragged.height - 0.6) < 1e-9);
  assert.deepEqual(commitDragClip(dragged), dragged);

  const tiny = clipFromDrag({ x: 0.5, y: 0.5 }, { x: 0.51, y: 0.52 });
  assert.deepEqual(commitDragClip(tiny), FULL_CLIP);
});

test('adjustClip resizes corners with MIN_CROP floor and moves within [0, 1]', () => {
  const base = { x: 0.2, y: 0.2, width: 0.4, height: 0.4 };

  // Moving clamps cleanly at the edges without changing dimensions.
  const moved = adjustClip(base, 'move', 0.8, -0.5);
  assert.ok(Math.abs(moved.x - 0.6) < 1e-9);
  assert.equal(moved.y, 0);
  assert.equal(moved.width, 0.4);
  assert.equal(moved.height, 0.4);

  // Corner resize enforces MIN_CROP and cannot invert.
  const squished = adjustClip(base, 'nw', 0.9, 0.9);
  assert.ok(Math.abs(squished.width - MIN_CROP) < 1e-9);
  assert.ok(Math.abs(squished.height - MIN_CROP) < 1e-9);
  assert.ok(Math.abs(squished.x - (0.6 - MIN_CROP)) < 1e-9);
  assert.ok(Math.abs(squished.y - (0.6 - MIN_CROP)) < 1e-9);

  // SE handle expands to frame boundary and clamps at 1.
  const expanded = adjustClip(base, 'se', 1, 1);
  assert.equal(expanded.x, 0.2);
  assert.equal(expanded.y, 0.2);
  assert.ok(Math.abs(expanded.width - 0.8) < 1e-9);
  assert.ok(Math.abs(expanded.height - 0.8) < 1e-9);
});

test('clipPixelRect maps normalized clips to natural PNG pixel bounds', () => {
  assert.deepEqual(clipPixelRect({ x: 0.25, y: 0.5, width: 0.5, height: 0.25 }, 1200, 2000), {
    x: 300,
    y: 1000,
    width: 600,
    height: 500,
  });
});

test('screenshotFilename produces clean filenames from host, viewport, fullPage, and timestamp', () => {
  const ts = new Date(2026, 10, 30, 14, 5, 9);
  assert.equal(screenshotFilename('https://www.github.com/owner/repo', 'desktop', false, ts), 'aside-tether-github-com-desktop-20261130-140509.png');
  assert.equal(screenshotFilename('https://example.org/docs', 'phone', true, ts), 'aside-tether-example-org-phone-full-20261130-140509.png');
  assert.equal(screenshotFilename(undefined, 'phone', false, ts), 'aside-tether-page-phone-20261130-140509.png');
});

test('B-042 a cut full-page screenshot gets a notice with how much of the page it holds; a whole one gets none', () => {
  assert.equal(truncationNotice({ height: 16384, truncated: true, capturedHeight: 16384, totalHeight: 60000 }), 'Page too tall — saved the top 16384 of 60000 px');
  // A bridge that only sends the flag: the picture's own height says how much was saved.
  assert.equal(truncationNotice({ height: 16384, truncated: true }), 'Page too tall — saved the top 16384 px');
  assert.equal(truncationNotice({ height: 16384, truncated: true, capturedHeight: 16384, totalHeight: 0 }), 'Page too tall — saved the top 16384 px');
  // An older bridge, or a page that fits: no notice.
  assert.equal(truncationNotice({ height: 6000 }), null);
  assert.equal(truncationNotice({ height: 6000, capturedHeight: 6000, totalHeight: 6000 }), null);
});
