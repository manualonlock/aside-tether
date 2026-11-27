import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentEvent } from '@aside-tether/protocol';
import { appendAgentEvent, applyAgentState, approvalBanner, approvalKey, sessionBadge } from './agent-events.ts';
import { groupRuns, runOutcome } from './chat.ts';

const event = (runId: string, seq: number, kind: AgentEvent['kind'], extra: Partial<AgentEvent> = {}): AgentEvent => ({ runId, seq, kind, ts: seq, ...extra });

test('the event buffer keeps live starts and evicts a finished run once its later events roll out', () => {
  const first = { ...event('first', 1, 'started'), text: 'first prompt', meta: { effort: 'high' } };
  const second = { ...event('second', 1, 'started'), text: 'second prompt' };
  let events = [first, second];
  for (let seq = 2; seq <= 1001; seq++) events = appendAgentEvent(events, event('first', seq, 'log'));
  assert.equal(events.length, 1000);
  assert.deepEqual(events.slice(0, 2), [first, second]);
  assert.equal(events.at(-1)?.seq, 1001);
  assert.strictEqual(appendAgentEvent(events, first), events);

  const done = event('first', 1002, 'done', { exitCode: 0 });
  events = appendAgentEvent(events, done);
  assert.equal(events.length, 1000);
  assert.equal(events[0], first);
  assert.equal(events[1], second);
  assert.equal(events.at(-1), done);
});

test('M1 B-046: a long run (>1000 events) keeps its started event, prompt and caption after done (stopped)', () => {
  const started = event('long', 1, 'started', { text: 'Long flooding run keeps prompt', meta: { profileId: 'p1', effort: 'high' } });
  let events: AgentEvent[] = [started, event('long', 2, 'session', { sessionId: 'S1' })];
  for (let seq = 3; seq <= 1202; seq++) events = appendAgentEvent(events, event('long', seq, 'log', { sessionId: 'S1', text: `line ${seq}` }));
  events = appendAgentEvent(events, event('long', 1203, 'done', { sessionId: 'S1', exitCode: 1, stopped: true }));

  assert.equal(events.length, 1000);
  assert.ok(events.includes(started), 'started event must stay while later events of the run remain');
  const [run] = groupRuns(events);
  assert.equal(run?.prompt, 'Long flooding run keeps prompt');
  assert.deepEqual(run?.meta, { profileId: 'p1', effort: 'high' });
  assert.equal(run?.headless, undefined);
  assert.equal(runOutcome(run!), 'stopped');
});

test('M1 B-046: a finished run drops its started event cleanly once its last later event is evicted (never resurrects)', () => {
  let events: AgentEvent[] = [
    event('r1', 1, 'started', { sessionId: 'S1', text: 'first prompt' }),
    event('r1', 2, 'log', { sessionId: 'S1', text: 'step' }),
    event('r1', 3, 'done', { sessionId: 'S1', exitCode: 0 }),
    event('r2', 1, 'started', { sessionId: 'S2', text: 'second prompt' }),
  ];
  // Fill until r1 only has [started, done] left (998 events of r2 + 2 of r1 = 1000).
  for (let seq = 2; seq <= 998; seq++) events = appendAgentEvent(events, event('r2', seq, 'log', { sessionId: 'S2', text: `step ${seq}` }));
  assert.equal(events.length, 1000);
  const before = groupRuns(events).find((r) => r.runId === 'r1');
  assert.equal(before?.prompt, 'first prompt');
  assert.equal(before?.done, true);

  // One more event evicts r1's done; r1's started must be dropped with it, not left behind as a live run.
  events = appendAgentEvent(events, event('r2', 999, 'log', { sessionId: 'S2', text: 'step 999' }));
  assert.ok(events.length <= 1000);
  assert.equal(events.some((e) => e.runId === 'r1'), false);
  const runs = groupRuns(events);
  assert.equal(runs.find((r) => r.runId === 'r1'), undefined);
  assert.equal(runs.find((r) => r.runId === 'r2')?.prompt, 'second prompt');
});

test('M1 B-046: hard 1000-event cap evicts older start-only entries while keeping starts of runs with retained later events', () => {
  let events: AgentEvent[] = [];
  for (let i = 1; i <= 1001; i++) {
    events = appendAgentEvent(events, event(`start-${i}`, 1, 'started', { text: `prompt ${i}` }));
  }
  assert.equal(events.length, 1000);
  assert.equal(events[0]?.runId, 'start-2');
  assert.equal(events.at(-1)?.runId, 'start-1001');

  // A later event for the oldest retained start keeps that run's started event and evicts the next start-only entry instead.
  events = appendAgentEvent(events, event('start-2', 2, 'log', { text: 'still alive' }));
  assert.equal(events.length, 1000);
  assert.equal(events.some((e) => e.runId === 'start-2' && e.kind === 'started'), true);
  assert.equal(events.some((e) => e.runId === 'start-2' && e.kind === 'log'), true);
  assert.equal(events.some((e) => e.runId === 'start-3'), false);
});

test('approvalBanner names the app a computer-use approval is for', () => {
  assert.equal(approvalBanner(undefined), null);
  assert.equal(approvalBanner([]), null);
  assert.equal(approvalBanner([{ id: 'a', sessionId: 's1', kind: 'approval', app: 'Company Portal' }]), 'Aside wants to use Company Portal. Answer it on the Mac.');
  assert.equal(approvalBanner([{ id: 'a', sessionId: 's1', kind: 'approval' }]), 'Aside is waiting for approval. Answer it on the Mac.');
  assert.equal(approvalBanner([{ id: 'a', sessionId: 's1', kind: 'action-confirmation' }]), 'Aside is waiting for confirmation. Answer it on the Mac.');
  assert.equal(
    approvalBanner([
      { id: 'a', sessionId: 's1', kind: 'ask-user-question' },
      { id: 'b', sessionId: 's2', kind: 'approval' },
    ]),
    'Aside asked a question (+1 more). Answer it on the Mac.',
  );
});

test('approvalKey changes when a new prompt replaces an old one', () => {
  assert.equal(approvalKey(undefined), '');
  assert.notEqual(approvalKey([{ id: 'a', sessionId: 's1', kind: 'approval' }]), approvalKey([{ id: 'b', sessionId: 's1', kind: 'approval' }]));
});

test('applyAgentState keeps pending approvals and defaults them to none', () => {
  const pending = [{ id: 'a', sessionId: 's1', kind: 'approval', app: 'Company Portal' }];
  assert.deepEqual(applyAgentState(null, [], { runningSessionIds: [], activeRunIds: [], pendingApprovals: pending }, 0).pendingApprovals, pending);
  assert.deepEqual(applyAgentState(null, [], { runningSessionIds: [], activeRunIds: [] }, 0).pendingApprovals, []);
});

test('sessionBadge: a suspended session in a stale list snapshot gets no stuck chip', () => {
  const state = applyAgentState(null, [], { runningSessionIds: [], activeRunIds: [] }, 0);
  assert.deepEqual(sessionBadge({ id: 's1', status: 'suspended' }, state, new Set()), { live: false, chip: null });
  assert.deepEqual(sessionBadge({ id: 's1', status: 'suspended' }, null, new Set()), { live: true, chip: null });
});
