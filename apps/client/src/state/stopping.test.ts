import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyAgentState, sessionBadge } from './agent-events.ts';
import { STOP_PENDING_MAX_MS, beginStop, cardShowsStop, isStopping, nextStopExpiry, pruneStops, settleStop, type PendingStops } from './stopping.ts';

const none: PendingStops = new Map();

test('G-004: Stop shows "Stopping…" from the tap until the run is no longer running', () => {
  const pressed = beginStop(none, 'S', 100);
  assert.equal(isStopping(none, 'S', true, 100), false);
  assert.equal(isStopping(pressed, 'S', true, 100), true);
  // A second tap while pending sends nothing new.
  assert.equal(beginStop(pressed, 'S', 150), pressed);
  // The bridge replied ok: still running until done / agent.state says otherwise.
  const acked = settleStop(pressed, 'S', true, 400);
  assert.equal(isStopping(acked, 'S', true, 500), true);
  // The run is still in runningSessionIds: the entry stays.
  assert.equal(pruneStops(acked, () => true, 600), acked);
  // It left runningSessionIds (or its done arrived): Stopping… ends, the entry is dropped.
  assert.equal(isStopping(acked, 'S', false, 700), false);
  const pruned = pruneStops(acked, () => false, 700);
  assert.equal(pruned.has('S'), false);
  // Another session is not affected.
  assert.equal(isStopping(acked, 'T', true, 500), false);
  assert.equal(isStopping(acked, null, true, 500), false);
});

test('G-004: a failed agent.stop clears Stopping… so Stop is usable again', () => {
  const pressed = beginStop(none, 'S', 100);
  const failed = settleStop(pressed, 'S', false, 300);
  assert.equal(isStopping(failed, 'S', true, 300), false);
  assert.equal(failed.has('S'), false);
  // A reply for an entry already cleared (the run ended first) does not bring it back.
  const ended = pruneStops(pressed, () => false, 200);
  assert.equal(settleStop(ended, 'S', true, 300), ended);
  assert.equal(isStopping(settleStop(ended, 'S', true, 300), 'S', true, 300), false);
});

test('G-004: an acknowledged stop whose run keeps going re-enables Stop after the timeout', () => {
  const acked = settleStop(beginStop(none, 'S', 0), 'S', true, 1000);
  assert.equal(nextStopExpiry(beginStop(none, 'S', 0), 0), null, 'an unanswered request never times out on its own');
  assert.equal(nextStopExpiry(acked, 1000), STOP_PENDING_MAX_MS);
  assert.equal(isStopping(acked, 'S', true, 1000 + STOP_PENDING_MAX_MS - 1), true);
  assert.equal(isStopping(acked, 'S', true, 1000 + STOP_PENDING_MAX_MS), false);
  assert.equal(pruneStops(acked, () => true, 1000 + STOP_PENDING_MAX_MS).has('S'), false);
});

test('G-004: keys are opaque, so a run id (Stop before the session id) works the same way', () => {
  const m = settleStop(beginStop(none, 'run-1', 0), 'run-1', true, 10);
  assert.equal(isStopping(m, 'run-1', true, 20), true);
  assert.equal(pruneStops(m, (k) => k !== 'run-1', 30).size, 0);
});

test('G-002: Sessions-list cards with the live dot offer Stop; the others do not', () => {
  const state = applyAgentState(null, [], { runningSessionIds: ['A'], activeRunIds: [] }, 1);
  const cards = [
    { id: 'A', status: 'idle' }, // running per agent.state although the list snapshot is stale
    { id: 'B', status: 'running' }, // stale snapshot: agent.state says it no longer runs
    { id: 'C', status: 'interrupted' },
  ];
  assert.deepEqual(cards.filter((s) => cardShowsStop(s, state, new Set())).map((s) => s.id), ['A']);
  // Same rule as the live dot.
  for (const s of cards) assert.equal(cardShowsStop(s, state, new Set()), sessionBadge(s, state, new Set()).live);
  // Before the first agent.state: this phone's own live runs and the snapshot.
  assert.deepEqual(cards.filter((s) => cardShowsStop(s, null, new Set(['C']))).map((s) => s.id), ['B', 'C']);
  // A card's Stop shares the chat's pending state for that session.
  const pending = beginStop(none, 'A', 5);
  assert.equal(isStopping(pending, 'A', cardShowsStop(cards[0]!, state, new Set()), 5), true);
  assert.equal(isStopping(pending, 'C', cardShowsStop(cards[2]!, state, new Set()), 5), false);
});
