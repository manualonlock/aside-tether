import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KeyboardStream } from './keyboard-stream.ts';

test('keyboard keeps its stream across a same-tab restart and drops it on a tab switch', () => {
  const kb = new KeyboardStream();
  assert.equal(kb.id, null);
  kb.started(1, 'left');
  assert.equal(kb.id, null, 'nothing painted yet');
  kb.painted(1);
  assert.equal(kb.id, 1);

  kb.started(2, 'left');
  assert.equal(kb.id, 1, 'a resize (keyboard opening) must not stop typing');
  kb.painted(2);
  assert.equal(kb.id, 2);

  kb.started(3, 'right');
  assert.equal(kb.id, null, 'a tab switch unbinds the keyboard until the new tab paints');
  kb.painted(3);
  assert.equal(kb.id, 3);

  kb.stopped();
  kb.started(4, 'right');
  assert.equal(kb.id, null, 'a stopped view starts over');
});
