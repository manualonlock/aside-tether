import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentEvent } from '@aside-tether/protocol';
import { applyAgentState, sessionBadge } from './agent-events.ts';
import { createSender, groupRuns, planSend, resolveChat, runOutcome, settleSend, type Composer } from './chat.ts';

let clock = 0;
const ev = (runId: string, kind: AgentEvent['kind'], sessionId?: string, extra: Partial<AgentEvent> = {}): AgentEvent => ({
  runId,
  sessionId,
  seq: ++clock,
  ts: ++clock,
  kind,
  text: kind === 'started' ? `prompt ${runId}` : undefined,
  ...extra,
});

const online = { online: true, busy: false };

test('P1b M1 B-001: after a bridge restart an un-done local run is finished-detached; its session, prompt and logs are kept', () => {
  const events = [ev('r1', 'started'), ev('r1', 'session', 'S1'), ev('r1', 'log', 'S1', { text: 'step 1' })];
  // Same bridge, run alive: nothing changes.
  const live = applyAgentState(null, events, { runningSessionIds: ['S1'], activeRunIds: ['r1'] }, 1000);
  assert.equal(resolveChat({ kind: 'session', id: 'S1' }, groupRuns(events, live.detached)).running, true);

  // Restarted bridge: empty replay, the run is no longer a live child.
  const after = applyAgentState(live, events, { runningSessionIds: [], activeRunIds: [] }, 2000);
  const runs = groupRuns(events, after.detached);
  const view = resolveChat({ kind: 'latest' }, runs);
  assert.equal(view.running, false);
  assert.equal(view.sessionId, 'S1');
  assert.equal(view.isNew, false);
  const [r] = runs;
  assert.equal(r!.prompt, 'prompt r1');
  assert.deepEqual(r!.logs, ['step 1']);
  assert.equal(r!.done, true);
  assert.equal(r!.detached, true);
  assert.equal(r!.doneAt, 2000, 'doneAt is when the client saw it end, so the history reload fires and hides the article');
  assert.notEqual(runOutcome(r!), 'failed');
  // The composer leaves Steer: a follow-up resumes the session.
  const c: Composer = { sel: { kind: 'session', id: 'S1' }, draft: 'next', refs: [] };
  assert.deepEqual(planSend(c, runs, online, 'steer'), { kind: 'resume', sessionId: 'S1', prompt: 'next', tabRefs: undefined });

  // A later state keeps the first detach time (no repeated history reloads).
  const later = applyAgentState(after, events, { runningSessionIds: ['other'], activeRunIds: [] }, 3000);
  assert.equal(later.detached.get('r1'), 2000);
});

test('P1b M1 B-001: a run that starts after the latest agent.state is not judged by it', () => {
  const state = applyAgentState(null, [], { runningSessionIds: [], activeRunIds: [] }, 1000);
  const events = [ev('r2', 'started')];
  const view = resolveChat({ kind: 'run', runId: 'r2' }, groupRuns(events, state.detached));
  assert.equal(view.starting, true);
  assert.equal(view.running, true);
  // A run that reappears in activeRunIds is live again.
  const gone = applyAgentState(state, events, { runningSessionIds: [], activeRunIds: [] }, 2000);
  assert.equal(gone.detached.has('r2'), true);
  const back = applyAgentState(gone, events, { runningSessionIds: [], activeRunIds: ['r2'] }, 3000);
  assert.equal(back.detached.has('r2'), false);
});

test('P1b M2 B-002: done.stopped (or the user\'s own Stop) renders Stopped., a real failure still fails', () => {
  const stopped = groupRuns([ev('a', 'started', 'S'), ev('a', 'done', 'S', { exitCode: 1, stopped: true })])[0]!;
  assert.equal(stopped.failed, false);
  assert.equal(runOutcome(stopped), 'stopped');

  const failed = groupRuns([ev('b', 'started', 'S'), ev('b', 'done', 'S', { exitCode: 1 })])[0]!;
  assert.equal(runOutcome(failed), 'failed');
  // This phone pressed Stop on it (an older bridge without `stopped`): neutral too.
  assert.equal(runOutcome(failed, new Set(['b'])), 'stopped');

  const ok = groupRuns([ev('c', 'started', 'S'), ev('c', 'answer', 'S', { text: 'hi' }), ev('c', 'done', 'S', { exitCode: 0 })])[0]!;
  assert.equal(runOutcome(ok), 'done');
  const live = groupRuns([ev('d', 'started', 'S')])[0]!;
  assert.equal(runOutcome(live, new Set(['d'])), 'running');
});

test('P1b M3 B-019: a rejected Steer keeps the draft and shows the bridge error; a not-running session offers plain send', async () => {
  const events = [ev('r', 'started'), ev('r', 'session', 'S')];
  const runs = groupRuns(events);
  const sent: Composer = { sel: { kind: 'session', id: 'S' }, draft: 'go left', refs: ['t1'] };
  const sender = createSender();
  const res = await sender.submit(sent, runs, true, 'steer', async () => {
    throw new Error('Session is not running — send it as a follow-up');
  });
  const after = settleSend(sent, sent, res, runs);
  assert.equal(after.draft, 'go left');
  assert.deepEqual(after.refs, ['t1']);
  assert.equal(after.error, 'Session is not running — send it as a follow-up');

  // The bridge says the run is gone: the composer sends a follow-up, not a Steer.
  const state = applyAgentState(null, events, { runningSessionIds: [], activeRunIds: [] }, 5);
  const plan = planSend(after, groupRuns(events, state.detached), online, 'steer');
  assert.equal(plan.kind, 'resume');
  // A successful send clears the error.
  const ok = settleSend(after, after, { status: 'sent', kind: 'resume', runId: 'x' }, runs);
  assert.equal(ok.error, undefined);
});

test('P1b M4 B-020: the Sessions list live dot follows agent.state, not the list snapshot', () => {
  const state = applyAgentState(null, [], { runningSessionIds: ['A'], activeRunIds: [] }, 1);
  assert.deepEqual(sessionBadge({ id: 'A', status: 'idle' }, state, new Set()), { live: true, chip: null });
  // Snapshot said running, the bridge says it is not any more.
  assert.deepEqual(sessionBadge({ id: 'B', status: 'running' }, state, new Set()), { live: false, chip: null });
  assert.deepEqual(sessionBadge({ id: 'C', status: 'interrupted' }, state, new Set()), { live: false, chip: 'interrupted' });
  // No agent.state yet (older bridge): today's derivation.
  assert.deepEqual(sessionBadge({ id: 'B', status: 'running' }, null, new Set()), { live: true, chip: null });
  assert.deepEqual(sessionBadge({ id: 'D', status: 'idle' }, null, new Set(['D'])), { live: true, chip: null });
});
