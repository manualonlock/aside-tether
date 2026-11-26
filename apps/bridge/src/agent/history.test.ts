import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupTurns } from './history.ts';

test('transcript rows group into turns with notes, steps and final answer', () => {
  const turns = groupTurns([
    { role: 'turn-lifecycle', event: 'started', timestamp: 1000 },
    { role: 'user-message-metadata', attachments: [{ type: 'tab', name: 'Cart', url: 'https://shop' }], timestamp: 999 },
    { role: 'user', content: 'buy it', timestamp: 1001 },
    { role: 'assistant', content: [{ type: 'thinking' }, { type: 'text', text: 'Checking the cart' }, { type: 'toolCall' }, { type: 'toolCall' }] },
    { role: 'toolResult', content: [{ type: 'text', text: 'ok' }] },
    { role: 'turn-lifecycle', event: 'final-started' },
    { role: 'assistant', content: [{ type: 'text', text: 'Done **now**' }] },
    { role: 'turn-lifecycle', event: 'finished' },
    { role: 'turn-lifecycle', event: 'started', timestamp: 2000 },
    { role: 'user', content: 'interrupted one' },
    { role: 'assistant', content: [{ type: 'text', text: 'partial' }] },
  ]);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[0], {
    index: 0,
    startedAt: 1000,
    user: 'buy it',
    attachments: [{ title: 'Cart', url: 'https://shop' }],
    notes: ['Checking the cart'],
    steps: 2,
    answer: 'Done **now**',
    images: [],
  });
  assert.equal(turns[1]!.answer, 'partial');
  assert.deepEqual(turns[1]!.notes, []);
});

test('old transcripts without lifecycle rows split on user messages', () => {
  const turns = groupTurns([
    { role: 'user', content: 'a', timestamp: 1 },
    { role: 'assistant', content: [{ type: 'text', text: 'A' }] },
    { role: 'user', content: [{ type: 'text', text: 'b' }], timestamp: 2 },
    { role: 'assistant', content: [{ type: 'text', text: 'B' }] },
  ]);
  assert.deepEqual(turns.map((t) => [t.user, t.answer]), [['a', 'A'], ['b', 'B']]);
});
