import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentEvent } from '@aside-tether/protocol';
import { canStop, groupRuns, resolveChat, stopTarget } from './chat.ts';
import { beginStop, isStopping, pruneStops, settleStop, type PendingStops } from './stopping.ts';

const started: AgentEvent = { runId: 'r1', seq: 1, ts: 1, kind: 'started', text: 'p' };

test('GA-cancel-before-id: Stop is available while a run is Starting and targets the run', () => {
  const runs = groupRuns([started]);
  for (const sel of [{ kind: 'run', runId: 'r1' } as const, { kind: 'latest' } as const]) {
    const view = resolveChat(sel, runs);
    assert.equal(view.starting, true);
    assert.equal(canStop(view, sel), true);
    assert.deepEqual(stopTarget(view, sel), { runId: 'r1' });
  }
  // agent.run answered but its started event has not arrived yet.
  const early = { kind: 'run', runId: 'r1' } as const;
  assert.deepEqual(stopTarget(resolveChat(early, []), early), { runId: 'r1' });
});

test('GA-cancel-before-id: once the session id is known Stop targets the session; a finished run offers none', () => {
  const sel = { kind: 'run', runId: 'r1' } as const;
  const withId = groupRuns([started, { runId: 'r1', seq: 2, ts: 2, kind: 'session', sessionId: 'S' }]);
  assert.deepEqual(stopTarget(resolveChat(sel, withId), sel), { sessionId: 'S' });
  const ended = groupRuns([started, { runId: 'r1', seq: 2, ts: 2, kind: 'done', exitCode: 1, stopped: true }]);
  const view = resolveChat(sel, ended);
  assert.equal(canStop(view, sel), false);
  assert.equal(stopTarget(view, sel), null);
  assert.equal(stopTarget(resolveChat({ kind: 'new' }, []), { kind: 'new' }), null);
});

test('GA-cancel-before-id: a Stop pressed while Starting shows "Stopping…" via the pending-stop helper, keyed by run id', () => {
  const sel = { kind: 'run', runId: 'r1' } as const;
  const target = stopTarget(resolveChat(sel, groupRuns([started])), sel);
  assert.ok(target && 'runId' in target);
  let m: PendingStops = beginStop(new Map(), target.runId, 0);
  assert.equal(isStopping(m, target.runId, true, 0), true);
  m = settleStop(m, target.runId, true, 1);
  assert.equal(isStopping(m, target.runId, true, 2), true);
  // The run is still going once its session id arrives: the run-id key keeps it pending; its done clears it.
  assert.equal(pruneStops(m, () => true, 3), m);
  assert.equal(pruneStops(m, () => false, 3).size, 0);
  // A failed agent.stop {runId} clears it at once.
  assert.equal(isStopping(settleStop(beginStop(new Map(), 'r1', 0), 'r1', false, 1), 'r1', true, 2), false);
});
