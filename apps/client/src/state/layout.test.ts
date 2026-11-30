import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dragDelta, sheetKey } from './layout.ts';
import { releaseHeight } from './sheet.ts';

const b = { peek: 48, max: 500 };

test('bottom sheet: dragging up grows it, sideways moves are ignored', () => {
  assert.equal(dragDelta('bottom', { x: 0, y: 300 }, { x: 80, y: 200 }), -100);
});

test('side panel: dragging left grows it, vertical moves are ignored', () => {
  assert.equal(dragDelta('side', { x: 700, y: 100 }, { x: 600, y: 250 }), -100);
  // Pulled left from the collapsed strip: opens at the dragged width.
  assert.equal(releaseHeight(null, dragDelta('side', { x: 800, y: 0 }, { x: 500, y: 0 }), 48, 0, b), 348);
  // Pushed back to the right edge: collapses.
  assert.equal(releaseHeight(348, dragDelta('side', { x: 500, y: 0 }, { x: 760, y: 0 }), 348, 0, b), null);
});

test('open sizes are remembered per axis', () => {
  assert.notEqual(sheetKey('side'), sheetKey('bottom'));
  assert.equal(sheetKey('bottom'), 'aside-tether.sheet-height'); // the key portrait already used
});
