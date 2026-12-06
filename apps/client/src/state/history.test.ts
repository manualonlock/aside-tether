import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentEvent, HistoryTurn } from '@aside-tether/protocol';
import { groupRuns, type Run } from './chat.ts';
import { applyPage, beginLoad, failLoad, reconcile, type HistoryRequest, type HistoryState, type TranscriptItem } from './history.ts';

/** Laptop clock: bridge event `ts` and Aside transcript `timestamp` both come from it. */
const T = 1_764_000_000_000;
const MIN = 60_000;

const turn = (index: number, startedAt = T - (100 - index) * MIN, extra: Partial<HistoryTurn> = {}): HistoryTurn => ({
  index,
  startedAt,
  user: `question ${index}`,
  attachments: [],
  notes: [],
  steps: 0,
  answer: `answer ${index}`,
  images: [],
  ...extra,
});
const turns = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => turn(from + i));

let seqNo = 0;
const ev = (kind: AgentEvent['kind'], ts: number, extra: Partial<AgentEvent> = {}): AgentEvent => ({ runId: 'r1', sessionId: 'S', seq: ++seqNo, ts, kind, ...extra });

/** Drives the pure module the way ChatSheet does: request → (await) → apply. */
function chat(sid = 'S') {
  let h: HistoryState | null = null;
  let seq = 0;
  const c = {
    current: sid as string | null,
    get state() {
      return h;
    },
    start(older: boolean, runs: Run[] = []): HistoryRequest {
      const req = { sessionId: c.current!, seq: ++seq, older };
      h = beginLoad(h, req, runs.filter((r) => r.done).map((r) => r.runId));
      return req;
    },
    reply(req: HistoryRequest, r: { turns: HistoryTurn[]; hasMore: boolean }) {
      h = applyPage(h, req, r);
    },
    fail(req: HistoryRequest) {
      h = failLoad(h, req);
    },
    load(older: boolean, r: { turns: HistoryTurn[]; hasMore: boolean }, runs: Run[] = []) {
      c.reply(c.start(older, runs), r);
    },
  };
  return c;
}

const kinds = (items: TranscriptItem[]) => items.map((i) => (i.kind === 'turn' ? `turn:${i.turn.index}` : `run:${i.run.runId}`));

/** Runs `fn` with the phone's Date.now() at `phoneNow` (the phone clock is not the laptop's). */
function atPhoneClock<R>(phoneNow: number, fn: () => R): R {
  const real = Date.now;
  Date.now = () => phoneNow;
  try {
    return fn();
  } finally {
    Date.now = real;
  }
}

// --- M1 / B-007: stale replies -------------------------------------------------------------

test('B-007: a late reply for session A after switching to B leaves B intact (initial load)', () => {
  const c = chat('A');
  const reqA = c.start(false);
  c.current = 'B';
  c.load(false, { turns: turns(0, 3), hasMore: false });
  const before = c.state;
  c.reply(reqA, { turns: turns(10, 17), hasMore: true });
  assert.equal(c.state, before);
  assert.equal(c.state!.sessionId, 'B');
  assert.deepEqual(c.state!.turns.map((t) => t.index), [0, 1, 2, 3]);
});

test('B-007: a late "Load earlier" reply for A after switching to B leaves B intact', () => {
  const c = chat('A');
  c.load(false, { turns: turns(10, 17), hasMore: true });
  const older = c.start(true);
  c.current = 'B';
  c.load(false, { turns: turns(0, 3), hasMore: false });
  const before = c.state;
  c.reply(older, { turns: turns(2, 9), hasMore: true });
  assert.equal(c.state, before);
  c.fail(older);
  assert.equal(c.state, before);
});

test('B-007: A → B → A, the first A reply arriving last does not overwrite the newer A load', () => {
  const c = chat('A');
  const first = c.start(false);
  c.current = 'B';
  c.start(false);
  c.current = 'A';
  const second = c.start(false);
  c.reply(second, { turns: turns(0, 9), hasMore: false });
  const fresh = c.state;
  c.reply(first, { turns: turns(0, 7), hasMore: false });
  assert.equal(c.state, fresh);
  assert.equal(c.state!.turns.length, 10);
});

test('B-007: A → New → A, a reply arriving while New is shown still completes A (no stuck loading)', () => {
  const c = chat('A');
  const reqA = c.start(false);
  c.current = null; // New: no session, no request
  c.reply(reqA, { turns: turns(0, 3), hasMore: true });
  c.current = 'A'; // reopening A does not reload: the cached state must be complete
  assert.equal(c.state!.sessionId, 'A');
  assert.equal(c.state!.loading, false);
  assert.deepEqual(c.state!.turns.map((t) => t.index), [0, 1, 2, 3]);
});

test('B-007: an abandoned "Load earlier" or a failed load does not leave A loading', () => {
  const c = chat('A');
  c.load(false, { turns: turns(10, 17), hasMore: true });
  const older = c.start(true);
  c.current = null;
  c.reply(older, { turns: turns(2, 9), hasMore: true });
  assert.equal(c.state!.loading, false);
  assert.equal(c.state!.turns[0]!.index, 2);
  const failed = c.start(true);
  c.current = null;
  c.fail(failed);
  assert.equal(c.state!.loading, false);
});

// --- M2 / B-006: hide logic ----------------------------------------------------------------

const failedRun = () =>
  groupRuns([
    ev('started', T, { text: 'p' }),
    ev('log', T + 500, { text: 'Reading fixture content' }),
    ev('error', T + 2900, { text: 'boom' }),
    ev('done', T + 3000, { exitCode: 1 }),
  ]);
const okRun = (done = true) =>
  groupRuns([ev('started', T, { text: 'p' }), ev('log', T + 500, { text: 'step' }), ...(done ? [ev('answer', T + 2900, { text: 'the answer' }), ev('done', T + 3000, { exitCode: 0 })] : [])]);

test('M2: a failed run keeps its error after the post-run reload', () => {
  const runs = failedRun();
  const c = chat();
  atPhoneClock(T + 3800, () =>
    c.load(false, { turns: [turn(0, T - 10 * MIN), turn(1, T + 100, { user: 'p', answer: 'Reading fixture content' })], hasMore: false }, runs),
  );
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['turn:0', 'run:r1']);
});

test('M2: a stopped run (exit code ≠ 0, no answer) stays visible after reload', () => {
  const runs = groupRuns([ev('started', T, { text: 'p' }), ev('log', T + 500, { text: 'step' }), ev('done', T + 3000, { exitCode: 130 })]);
  const c = chat();
  atPhoneClock(T + 3800, () => c.load(false, { turns: [turn(0, T + 100, { user: 'p', answer: null, notes: ['step'] })], hasMore: false }, runs));
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['run:r1']);
});

test('B-051: a stopped run (done.stopped) stays visible even when its transcript turn has an answer', () => {
  const runs = groupRuns([ev('started', T + 1000, { text: 'do it' }), ev('done', T + 3000, { exitCode: -1, stopped: true })]);
  assert.equal(runs[0]!.failed, false);
  const c = chat();
  atPhoneClock(T + 3800, () => c.load(false, { turns: [turn(0, T + 1100, { user: 'do it', answer: 'last note' })], hasMore: false }, runs));
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['run:r1']);
});

test('M2: a successful run is hidden exactly when its transcript turn with an answer arrives', () => {
  const runs = okRun();
  const c = chat();
  // Transcript not flushed yet: the turn has only the prompt.
  atPhoneClock(T + 3800, () => c.load(false, { turns: [turn(0, T - 10 * MIN), turn(1, T + 100, { user: 'p', answer: null })], hasMore: false }, runs));
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['turn:0', 'run:r1']);
  // No turn at all yet.
  atPhoneClock(T + 3900, () => c.load(false, { turns: [turn(0, T - 10 * MIN)], hasMore: false }, runs));
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['turn:0', 'run:r1']);
  // Flushed: the turn with its answer replaces the run.
  atPhoneClock(T + 5000, () => c.load(false, { turns: [turn(0, T - 10 * MIN), turn(1, T + 100, { user: 'p', answer: 'the answer' })], hasMore: false }, runs));
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['turn:0', 'turn:1']);
});

for (const skew of [-5 * MIN, 5 * MIN]) {
  test(`M2: phone clock ${skew > 0 ? 'ahead' : 'behind'} by 5 min neither duplicates nor hides`, () => {
    // Transcript loaded before the run (on open), then the run finishes.
    const c = chat();
    atPhoneClock(T - 1000 + skew, () => c.load(false, { turns: [turn(0, T - 10 * MIN)], hasMore: false }));
    const runs = okRun();
    assert.deepEqual(kinds(reconcile(c.state, runs)), ['turn:0', 'run:r1'], 'finished run hidden before its turn arrived');
    // Post-run reload brings the turn with the answer.
    atPhoneClock(T + 3800 + skew, () => c.load(false, { turns: [turn(0, T - 10 * MIN), turn(1, T + 100, { user: 'p', answer: 'the answer' })], hasMore: false }, runs));
    assert.deepEqual(kinds(reconcile(c.state, runs)), ['turn:0', 'turn:1'], 'run and its turn both shown');
  });
}

test('M2: a transcript loaded while the run was still going does not absorb it when it ends', () => {
  const c = chat();
  // Mid-run load: the turn already has an answer-looking value, but the run was not done then.
  atPhoneClock(T + 2000, () => c.load(false, { turns: [turn(0, T + 100, { user: 'p', answer: 'partial' })], hasMore: false }, okRun(false)));
  const runs = okRun();
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['run:r1']);
  // The post-run refresh is pending: the cached mid-run turn still does not count.
  const pending = c.start(false, runs);
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['run:r1'], 'pending refresh hid the live answer');
  // It fails: nothing changes.
  c.fail(pending);
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['run:r1'], 'rejected refresh hid the live answer');
  // A reply that does not contain the turn keeps the stale cached copy, which still does not count.
  c.load(false, { turns: [], hasMore: false }, runs);
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['run:r1'], 'stale turn replaced the live answer');
  // The fresh turn with its answer arrives: it replaces the run.
  c.load(false, { turns: [turn(0, T + 100, { user: 'p', answer: 'the answer' })], hasMore: false }, runs);
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['turn:0']);
  assert.equal(c.state!.turns[0]!.answer, 'the answer');
});

test('M2/M4: a turn that started just before the run (not from Aside Tether) is not taken as the run\'s turn', () => {
  const earlier = turn(0, T - 1000, { user: 'from elsewhere', answer: 'elsewhere answer' });
  const own = turn(1, T + 100, { user: 'p', answer: null });
  // Live run: its own turn is hidden (prompt once), the earlier turn stays.
  const c = chat();
  c.load(false, { turns: [earlier, own], hasMore: false });
  assert.deepEqual(kinds(reconcile(c.state, okRun(false))), ['turn:0', 'run:r1']);
  // Settled, own turn not flushed yet: the run stays next to the earlier turn.
  const runs = okRun();
  c.load(false, { turns: [earlier], hasMore: false }, runs);
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['turn:0', 'run:r1']);
  // Settled, own turn without its answer yet: the run stays, its turn is hidden.
  c.load(false, { turns: [earlier, own], hasMore: false }, runs);
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['turn:0', 'run:r1']);
  // Its answer arrives: both transcript turns, no run.
  c.load(false, { turns: [earlier, { ...own, answer: 'the answer' }], hasMore: false }, runs);
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['turn:0', 'turn:1']);
});

test('M2: a steered run owns both transcript turns of its lifecycle turn (prompt and steer)', () => {
  // groupTurns splits a steered Aside turn at the steer's `user` row: part 1 (the run's prompt, no
  // answer) and part 2 (the steer text with the final answer). Both belong to the run.
  const earlier = turn(0, T - 10 * MIN);
  const part1 = turn(1, T + 100, { user: 'p', answer: null, notes: ['Opening the site'] });
  const part2 = (answer: string | null) => turn(2, T + 1500, { user: 'for four people', answer, notes: ['Changing party size'] });
  const c = chat();
  // While the run is going: one run, neither part drawn.
  c.load(false, { turns: [earlier, part1, part2(null)], hasMore: false }, okRun(false));
  assert.deepEqual(kinds(reconcile(c.state, okRun(false))), ['turn:0', 'run:r1']);
  const runs = okRun();
  // Done, but the refreshed answer has not arrived: the run stays, both parts hidden.
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['turn:0', 'run:r1']);
  c.load(false, { turns: [earlier, part1, part2(null)], hasMore: false }, runs);
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['turn:0', 'run:r1']);
  // The refreshed answer arrives on the last part: both parts shown, the run (and its answer) once.
  c.load(false, { turns: [earlier, part1, part2('Booked for four.')], hasMore: false }, runs);
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['turn:0', 'turn:1', 'turn:2']);
});

test('M2: a stopped steered run keeps both parts hidden behind it', () => {
  const runs = groupRuns([ev('started', T, { text: 'p' }), ev('done', T + 3000, { exitCode: 1, stopped: true })]);
  const c = chat();
  c.load(false, { turns: [turn(0, T + 100, { user: 'p', answer: null }), turn(1, T + 1500, { user: 'steer', answer: null })], hasMore: false }, runs);
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['run:r1']);
});

test('M2: a finished run whose started event rolled out of the bridge replay buffer is not shown next to its turn', () => {
  // Replayed after the bridge's 500-event buffer dropped r1's `started`: r1 arrives headless.
  const t1 = T;
  const t2 = T + 2 * MIN;
  const events: AgentEvent[] = [
    ev('log', t1 + 30_000, { runId: 'r1', text: 'step 300' }),
    ev('answer', t1 + 60_200, { runId: 'r1', text: 'answer one' }),
    ev('done', t1 + 60_300, { runId: 'r1', exitCode: 0 }),
    ev('started', t2, { runId: 'r2', text: 'two' }),
    ev('log', t2 + 100, { runId: 'r2', text: 'step 0' }),
    ev('answer', t2 + 60_200, { runId: 'r2', text: 'answer two' }),
    ev('done', t2 + 60_300, { runId: 'r2', exitCode: 0 }),
  ];
  const runs = groupRuns(events);
  assert.equal(runs.find((r) => r.runId === 'r1')!.prompt, '', 'fixture: r1 lost its started event');
  const c = chat();
  c.load(false, { turns: [turn(0, t1 + 50, { user: 'one', answer: 'answer one' }), turn(1, t2 + 50, { user: 'two', answer: 'answer two' })], hasMore: false }, runs);
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['turn:0', 'turn:1']);
  // Before its turn has the answer, the trimmed run stays (with its answer) and its turn is hidden.
  c.load(false, { turns: [turn(0, t1 + 50, { user: 'one', answer: null }), turn(1, t2 + 50, { user: 'two', answer: 'answer two' })], hasMore: false }, runs);
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['run:r1', 'turn:1']);
});

test('M2: a rejected follow-up keeps its error, ordered after the earlier turn', () => {
  const runs = groupRuns([ev('started', T, { text: 'again' }), ev('error', T + 500, { text: 'Session is already running' }), ev('done', T + 600, { exitCode: 1 })]);
  const c = chat();
  atPhoneClock(T + 1400, () => c.load(false, { turns: [turn(0, T - 5000, { answer: 'earlier answer' })], hasMore: false }, runs));
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['turn:0', 'run:r1']);
});

// --- M3 / B-006: refresh merges -------------------------------------------------------------

test('M3: the post-run refresh keeps earlier pages already loaded, without duplicates', () => {
  const c = chat();
  c.load(false, { turns: turns(11, 18), hasMore: true });
  c.load(true, { turns: turns(3, 10), hasMore: true });
  c.load(false, { turns: turns(12, 19), hasMore: true });
  assert.deepEqual(c.state!.turns.map((t) => t.index), Array.from({ length: 17 }, (_, i) => 3 + i));
  assert.equal(c.state!.hasMore, true);
});

test('M3: refresh replaces the loaded turns when the new page leaves a hole', () => {
  const c = chat();
  c.load(false, { turns: turns(0, 7), hasMore: false });
  c.load(false, { turns: turns(12, 19), hasMore: true });
  assert.deepEqual(c.state!.turns.map((t) => t.index), turns(12, 19).map((t) => t.index));
  assert.equal(c.state!.hasMore, true);
});

test('M3: "Load earlier" prepends only older turns and stops when nothing new arrives', () => {
  const c = chat();
  c.load(false, { turns: turns(12, 19), hasMore: true });
  c.load(true, { turns: turns(4, 12), hasMore: true });
  assert.deepEqual(c.state!.turns.map((t) => t.index), Array.from({ length: 16 }, (_, i) => 4 + i));
  const before = c.state!.turns;
  c.load(true, { turns: turns(4, 12), hasMore: true });
  assert.deepEqual(c.state!.turns, before);
  assert.equal(c.state!.hasMore, false);
});

// --- M4 / B-006: prompt shown twice ----------------------------------------------------------

test('M4: while a run is live its prompt is not rendered a second time from the transcript', () => {
  const runs = okRun(false);
  const c = chat();
  atPhoneClock(T + 50 * MIN, () => c.load(false, { turns: [turn(0, T - 10 * MIN), turn(1, T + 100, { user: 'p', answer: null })], hasMore: false }));
  assert.deepEqual(kinds(reconcile(c.state, runs)), ['turn:0', 'run:r1']);
});

test('M7: applyPage stores session profile/model metadata and keeps it across Load earlier pages', () => {
  const c = chat('S');
  const session = { profileId: 'p-home', model: { provider: 'openai-codex', modelId: 'gpt-5.6-sol', thinkingLevel: 'high' } };
  c.reply(c.start(false), { turns: turns(4, 7), hasMore: true, session } as unknown as { turns: HistoryTurn[]; hasMore: boolean });
  assert.deepEqual(c.state!.session, session);
  c.reply(c.start(true), { turns: turns(0, 3), hasMore: false });
  assert.deepEqual(c.state!.session, session);
});

test('a failed load is marked failed for Retry; the next load clears it, and an empty reply is not a failure', () => {
  const req1: HistoryRequest = { sessionId: 'A', seq: 1, older: false };
  let h = failLoad(beginLoad(null, req1, []), req1);
  assert.equal(h?.failed, true);
  assert.equal(h?.loading, false);
  const req2: HistoryRequest = { sessionId: 'A', seq: 2, older: false };
  h = beginLoad(h, req2, []);
  assert.equal(h.failed, false);
  h = applyPage(h, req2, { turns: [], hasMore: false });
  assert.deepEqual({ failed: h?.failed, loading: h?.loading, turns: h?.turns.length }, { failed: false, loading: false, turns: 0 });
});

test('B-012: a run warning stays visible once the fresh transcript turn replaces the run (completion reload and reconnect)', () => {
  const runs = groupRuns([
    ev('started', T, { text: 'p' }),
    ev('answer', T + 2900, { text: 'the answer' }),
    ev('done', T + 3000, { exitCode: 0 }),
    ev('warning', T + 3001, { text: 'Files not attached: photo.jpg.' }),
  ]);
  assert.equal(runs[0]!.failed, false);
  const visible = (items: TranscriptItem[]) => items.flatMap((i) => (i.kind === 'turn' ? (i.warnings ?? []) : (i.run.warnings ?? [])));
  const page = { turns: [turn(0, T - 10 * MIN), turn(1, T + 100, { user: 'p', answer: 'the answer' })], hasMore: false };
  const c = chat();
  // Post-run reload, then the reload after a reconnect.
  for (const at of [T + 3800, T + 60_000]) {
    atPhoneClock(at, () => c.load(false, page, runs));
    const items = reconcile(c.state, runs);
    assert.deepEqual(kinds(items), ['turn:0', 'turn:1'], 'the transcript turn still replaces the run');
    assert.deepEqual(visible(items), ['Files not attached: photo.jpg.'], 'exactly one visible warning');
    const t1 = items[1]!;
    assert.ok(t1.kind === 'turn' && t1.turn.answer === 'the answer' && !(items[0] as { warnings?: string[] }).warnings);
  }
});
