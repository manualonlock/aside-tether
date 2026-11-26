import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentEvent } from '@beside/protocol';
import { applyAgentState } from './agent-events.ts';
import { canStop, createSender, groupRuns, planSend, resolveChat } from './chat.ts';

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
