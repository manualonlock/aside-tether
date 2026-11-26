import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentEvent } from '@beside/protocol';
import { appendAgentEvent } from './agent-events.ts';

const event = (runId: string, seq: number, kind: AgentEvent['kind']): AgentEvent => ({ runId, seq, kind, ts: seq });

test('the event buffer keeps live starts and evicts a start after done', () => {
  const first = { ...event('first', 1, 'started'), text: 'first prompt', meta: { effort: 'high' } };
  const second = { ...event('second', 1, 'started'), text: 'second prompt' };
  let events = [first, second];
  for (let seq = 2; seq <= 1001; seq++) events = appendAgentEvent(events, event('first', seq, 'log'));
  assert.equal(events.length, 1000);
  assert.deepEqual(events.slice(0, 2), [first, second]);
  assert.equal(events.at(-1)?.seq, 1001);
  assert.strictEqual(appendAgentEvent(events, first), events);

  const done = event('first', 1002, 'done');
  events = appendAgentEvent(events, done);
  assert.equal(events.length, 1000);
  assert.equal(events[0], second);
  assert.equal(events.at(-1), done);
  assert.ok(!events.includes(first));
});
