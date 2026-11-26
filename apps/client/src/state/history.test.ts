import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentEvent, HistoryTurn } from '@beside/protocol';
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
      h = applyPage(h, req, r, c.current);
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
