import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientEvent } from '@beside/protocol';
import { handBackOffered, isPageInput, singleFlight } from './handback.ts';

test('B-014: only input sent to the page counts as interaction', () => {
  assert.equal(isPageInput({ t: 'input.touch', streamId: 1, phase: 'start', points: [] }), true);
  assert.equal(isPageInput({ t: 'input.touch', streamId: 1, phase: 'move', points: [] }), false, 'moves ride on their start');
  assert.equal(isPageInput({ t: 'input.scroll', streamId: 1, x: 0, y: 0, dx: 0, dy: 3 }), true);
  assert.equal(isPageInput({ t: 'input.text', streamId: 1, text: 'a' }), true);
  assert.equal(isPageInput({ t: 'input.key', streamId: 1, key: 'Enter' }), true);
  assert.equal(isPageInput({ t: 'frame.ack', streamId: 1, seq: 1 } as ClientEvent), false);
  assert.equal(isPageInput({ t: 'view.stop' } as ClientEvent), false);
});

test('B-014: Hand back needs page input after the session last started or was opened', () => {
  const base = { sessionId: 's', running: false, lastActivity: 100 };
  assert.equal(handBackOffered({ ...base, lastInputAt: 0 }), false, 'plain answer, no input');
  assert.equal(handBackOffered({ ...base, lastInputAt: 50 }), false, 'input before the run');
  assert.equal(handBackOffered({ ...base, lastInputAt: 150 }), true, 'input during/after the run');
  assert.equal(handBackOffered({ ...base, running: true, lastInputAt: 150 }), false);
  assert.equal(handBackOffered({ ...base, sessionId: null, lastInputAt: 150 }), false);
  assert.equal(handBackOffered({ ...base, lastActivity: 0, lastInputAt: 150 }), false);
});

test('B-014: a double tap on Hand back sends one request', async () => {
  let calls = 0;
  let release!: () => void;
  const once = singleFlight(() => {
    calls++;
    return new Promise<void>((r) => (release = r));
  });
  const a = once();
  const b = once();
  assert.equal(calls, 1);
  release();
  await Promise.all([a, b]);
  const c = once();
  assert.equal(calls, 2, 'a later tap after the first settled sends again');
  release();
  await c;
});

test('B-014: a failed request frees the single-flight guard', async () => {
  let calls = 0;
  const once = singleFlight(async () => {
    calls++;
    throw new Error('x');
  });
  await assert.rejects(once());
  await assert.rejects(once());
  assert.equal(calls, 2);
});
