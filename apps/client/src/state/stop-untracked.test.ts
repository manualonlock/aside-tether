import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentEvent } from '@aside-tether/protocol';
import { applyAgentState } from './agent-events.ts';
import { canStop, createSender, groupRuns, planSend, recordUntrackedStop, resolveChat, showUntrackedStopped, syncUntrackedStop, type UntrackedStop } from './chat.ts';

const online = { online: true, busy: false };

test('G1 G-001: a selected session running per agent.state shows Stop without a local run', () => {
  const state = applyAgentState(null, [], { runningSessionIds: ['S'], activeRunIds: [] }, 1);
  const view = resolveChat({ kind: 'session', id: 'S' }, [], state.runningSessionIds);
  assert.equal(view.running, true);
  assert.equal(canStop(view), true);
  // The composer treats it as running: Enter steers, the bridge validates.
  const c = { sel: { kind: 'session', id: 'S' } as const, draft: 'hi', refs: [] };
  assert.equal(planSend(c, [], { ...online, live: state.runningSessionIds }, 'steer').kind, 'steer');
  assert.equal(planSend(c, [], { ...online, live: state.runningSessionIds }, 'queue').kind, 'queue');

  // It left runningSessionIds: Stop hides, Send is a follow-up.
  const idle = applyAgentState(state, [], { runningSessionIds: [], activeRunIds: [] }, 2);
  const after = resolveChat({ kind: 'session', id: 'S' }, [], idle.runningSessionIds);
  assert.equal(canStop(after), false);
  assert.equal(planSend(c, [], { ...online, live: idle.runningSessionIds }, 'steer').kind, 'resume');
  // Another session running elsewhere does not light this one up.
  assert.equal(canStop(resolveChat({ kind: 'session', id: 'T' }, [], state.runningSessionIds)), false);
});

test('G1 G-001: a detached local run on a session Aside still runs keeps Stop for that session', async () => {
  const events: AgentEvent[] = [
    { runId: 'r', seq: 1, ts: 1, kind: 'started', text: 'p' },
    { runId: 'r', seq: 2, ts: 2, kind: 'session', sessionId: 'S' },
  ];
  const state = applyAgentState(null, events, { runningSessionIds: ['S'], activeRunIds: [] }, 3);
  const runs = groupRuns(events, state.detached);
  const view = resolveChat({ kind: 'latest' }, runs, state.runningSessionIds);
  assert.equal(view.sessionId, 'S');
  assert.equal(canStop(view), true);
  const sender = createSender();
  const sent: string[] = [];
  await sender.submit({ sel: { kind: 'session', id: 'S' }, draft: 'x', refs: [] }, runs, true, 'steer', async (plan) => (sent.push(plan.kind), {}), state.runningSessionIds);
  assert.deepEqual(sent, ['steer']);
});

test('M2 B-052: acknowledged Stop on a session with no local run shows Stopped. once idle and across interrupted reload', () => {
  const interruptedTurn = { index: 0, answer: null, startedAt: 100 };
  let stops: ReadonlyMap<string, UntrackedStop> = new Map();

  // Ordering A: agent.stop acknowledged while agent.state still reports the session running.
  stops = recordUntrackedStop(stops, 'S', { lastRunId: null, lastTurn: interruptedTurn, running: true });
  assert.equal(showUntrackedStopped(stops.get('S'), { lastRunId: null, lastTurn: interruptedTurn, running: true, sessionRuns: [] }), false);
  assert.equal(showUntrackedStopped(stops.get('T'), { lastRunId: null, lastTurn: null, running: false, sessionRuns: [] }), false);

  // agent.state clears S -> Stopped. appears.
  const idleEntry = syncUntrackedStop(stops.get('S')!, { lastRunId: null, lastTurn: interruptedTurn, running: false });
  assert.ok(idleEntry);
  assert.equal(showUntrackedStopped(idleEntry, { lastRunId: null, lastTurn: interruptedTurn, running: false, sessionRuns: [] }), true);

  // 800 ms history reload returns the flushed interrupted turn (still no answer) -> Stopped. stays.
  const reloaded = syncUntrackedStop(idleEntry, { lastRunId: null, lastTurn: { index: 0, answer: null, startedAt: 100 }, running: false });
  assert.strictEqual(reloaded, idleEntry);
  assert.equal(showUntrackedStopped(reloaded, { lastRunId: null, lastTurn: { index: 0, answer: null, startedAt: 100 }, running: false, sessionRuns: [] }), true);

  // Follow-up starts a local run -> Stopped. clears.
  assert.equal(syncUntrackedStop(idleEntry, { lastRunId: 'r2', lastTurn: interruptedTurn, running: true }), null);
  assert.equal(showUntrackedStopped(idleEntry, { lastRunId: 'r2', lastTurn: interruptedTurn, running: false, sessionRuns: [] }), false);

  // If the transcript later brings a final answer for that turn -> Stopped. clears.
  const answered = { index: 0, answer: 'finished', startedAt: 100 };
  assert.equal(syncUntrackedStop(idleEntry, { lastRunId: null, lastTurn: answered, running: false }), null);
  assert.equal(showUntrackedStopped(idleEntry, { lastRunId: null, lastTurn: answered, running: false, sessionRuns: [] }), false);

  // If a new external run starts after going idle -> Stopped. clears so it will not reappear later.
  assert.equal(syncUntrackedStop(idleEntry, { lastRunId: null, lastTurn: interruptedTurn, running: true }), null);
});

test('M2 B-052: Stop acknowledged after agent.state already cleared running shows Stopped. immediately, and older answered turn is kept until a newer answered turn arrives', () => {
  const prevTurn = { index: 0, answer: 'earlier answer', startedAt: 50 };
  let stops: ReadonlyMap<string, UntrackedStop> = new Map();

  // Ordering B: agent.state cleared before agent.stop resolved; new turn not flushed yet.
  stops = recordUntrackedStop(stops, 'S', { lastRunId: null, lastTurn: prevTurn, running: false });
  assert.equal(showUntrackedStopped(stops.get('S'), { lastRunId: null, lastTurn: prevTurn, running: false, sessionRuns: [] }), true);

  // Reload brings the new interrupted turn (answer: null) -> stays shown.
  const nextInterrupted = { index: 1, answer: null, startedAt: 200 };
  const afterReload = syncUntrackedStop(stops.get('S')!, { lastRunId: null, lastTurn: nextInterrupted, running: false });
  assert.ok(afterReload);
  assert.equal(showUntrackedStopped(afterReload, { lastRunId: null, lastTurn: nextInterrupted, running: false, sessionRuns: [] }), true);

  // Reload brings a newer turn with a real answer -> clears.
  const nextAnswered = { index: 1, answer: 'real answer', startedAt: 200 };
  assert.equal(syncUntrackedStop(stops.get('S')!, { lastRunId: null, lastTurn: nextAnswered, running: false }), null);
});

test('M2 B-052: successful untracked Stop shows Stopped. even when an older stopped tracked run exists in the same chat', () => {
  // User previously stopped tracked run r1 in session S.
  const olderStopped = groupRuns([
    { runId: 'r1', sessionId: 'S', seq: 1, ts: 10, kind: 'started', text: 'first prompt' },
    { runId: 'r1', sessionId: 'S', seq: 2, ts: 20, kind: 'done', exitCode: 1, stopped: true },
  ]);
  const olderTurn = { index: 0, answer: null, startedAt: 15 };

  // External follow-up starts in S while chat stays open, and user stops it before its turn is loaded.
  const stops = recordUntrackedStop(new Map(), 'S', { lastRunId: 'r1', lastTurn: null, running: false });
  assert.equal(
    showUntrackedStopped(stops.get('S'), { lastRunId: 'r1', lastTurn: null, running: false, sessionRuns: olderStopped }),
    true,
    'older stopped run must not suppress feedback for a newly stopped external follow-up',
  );
  // Also stays shown when only the older turn (startedAt <= r1.doneAt) is loaded.
  const stopsWithOlderTurn = recordUntrackedStop(new Map(), 'S', { lastRunId: 'r1', lastTurn: olderTurn, running: false });
  assert.equal(
    showUntrackedStopped(stopsWithOlderTurn.get('S'), { lastRunId: 'r1', lastTurn: olderTurn, running: false, sessionRuns: olderStopped }),
    true,
  );
  // And stays shown once the 800 ms reload flushes the external follow-up as an interrupted turn.
  const followUpInterrupted = { index: 1, answer: null, startedAt: 100 };
  const afterReload = syncUntrackedStop(stopsWithOlderTurn.get('S')!, { lastRunId: 'r1', lastTurn: followUpInterrupted, running: false });
  assert.ok(afterReload);
  assert.equal(
    showUntrackedStopped(afterReload, { lastRunId: 'r1', lastTurn: followUpInterrupted, running: false, sessionRuns: olderStopped }),
    true,
  );
});

test('M2 B-052: deduplicates only when a detached run that was live at Stop later receives its own stopped done', () => {
  const detachedEvents: AgentEvent[] = [
    { runId: 'r1', sessionId: 'S', seq: 1, ts: 10, kind: 'started', text: 'p' },
  ];
  const state = applyAgentState(null, detachedEvents, { runningSessionIds: ['S'], activeRunIds: [] }, 15);
  const detachedRuns = groupRuns(detachedEvents, state.detached);
  assert.equal(detachedRuns[0]?.detached, true);

  // Stop sent while r1 was detached (no done event yet, not rendering Stopped.).
  const stops = recordUntrackedStop(new Map(), 'S', { lastRunId: 'r1', detachedRunId: 'r1', lastTurn: null, running: false });
  // While r1 stays detached (e.g. bridge restarted), r1 does not render Stopped. -> standalone Stopped. shows.
  assert.equal(
    showUntrackedStopped(stops.get('S'), { lastRunId: 'r1', lastTurn: null, running: false, sessionRuns: detachedRuns }),
    true,
  );

  // If r1 subsequently receives its real done { stopped: true }, r1 itself renders Stopped. -> deduplicate.
  const stoppedRuns = groupRuns([
    ...detachedEvents,
    { runId: 'r1', sessionId: 'S', seq: 2, ts: 25, kind: 'done', exitCode: 1, stopped: true },
  ]);
  assert.equal(
    showUntrackedStopped(stops.get('S'), { lastRunId: 'r1', lastTurn: null, running: false, sessionRuns: stoppedRuns }),
    false,
  );
});
