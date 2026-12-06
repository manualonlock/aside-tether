import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionHistory, groupTurns, stepTitle } from './history.ts';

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
    trail: [
      { kind: 'note', text: 'Checking the cart' },
      { kind: 'step', text: 'Step' },
      { kind: 'step', text: 'Step' },
    ],
    answer: 'Done **now**',
    images: [],
  });
  // Interrupted / still running (no `finished`): the progress note is not presented as the answer.
  assert.equal(turns[1]!.answer, null);
  assert.deepEqual(turns[1]!.notes, ['partial']);
});

test('a lifecycle turn without final-started keeps its notes, even when finished; old transcripts promote the last note', () => {
  // Real Aside writes `finished` for every ended turn; only successful turns have `final-started`.
  const turns = groupTurns([
    { role: 'turn-lifecycle', event: 'started', timestamp: 1000 },
    { role: 'user', content: 'failed but finished' },
    { role: 'assistant', content: [{ type: 'text', text: 'Checking page' }, { type: 'toolCall' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Reading fixture content' }, { type: 'toolCall' }] },
    { role: 'turn-lifecycle', event: 'finished' },
    { role: 'turn-lifecycle', event: 'started', timestamp: 2000 },
    { role: 'user', content: 'will fail' },
    { role: 'assistant', content: [{ type: 'text', text: 'Checking page' }, { type: 'toolCall' }] },
    { role: 'turn-lifecycle', event: 'started', timestamp: 3000 },
    { role: 'user', content: 'ok' },
    { role: 'assistant', content: [{ type: 'text', text: 'Looking' }, { type: 'toolCall' }] },
    { role: 'turn-lifecycle', event: 'final-started' },
    { role: 'assistant', content: [{ type: 'text', text: 'All done' }] },
    { role: 'turn-lifecycle', event: 'finished' },
  ]);
  assert.deepEqual(turns.map((t) => [t.user, t.answer, t.notes]), [
    ['failed but finished', null, ['Checking page', 'Reading fixture content']],
    ['will fail', null, ['Checking page']],
    ['ok', 'All done', ['Looking']],
  ]);
  const old = groupTurns([{ role: 'user', content: 'a', timestamp: 1 }, { role: 'assistant', content: [{ type: 'text', text: 'note' }, { type: 'text', text: 'A' }] }]);
  assert.deepEqual(old.map((t) => [t.answer, t.notes]), [['A', ['note']]]);
});

test('a steer inside a lifecycle turn: the split-off turn keeps the lifecycle rule (no note promoted)', () => {
  // Real Aside shape: started … assistant… | steering | user | assistant… | [final-started | assistant] | finished
  const steered = (ok: boolean) =>
    groupTurns([
      { role: 'turn-lifecycle', event: 'started', timestamp: 1000 },
      { role: 'user', content: 'book a table', timestamp: 1001 },
      { role: 'assistant', content: [{ type: 'text', text: 'Opening the site' }, { type: 'toolCall' }] },
      { role: 'turn-lifecycle', event: 'steering', timestamp: 1500 },
      { role: 'user', content: 'for four people', timestamp: 1501 },
      { role: 'assistant', content: [{ type: 'text', text: 'Changing party size' }, { type: 'toolCall' }] },
      ...(ok
        ? [{ role: 'turn-lifecycle', event: 'final-started' }, { role: 'assistant', content: [{ type: 'text', text: 'Booked for four.' }] }]
        : []),
      { role: 'turn-lifecycle', event: 'finished' },
    ] as Parameters<typeof groupTurns>[0]);
  assert.deepEqual(steered(true).map((t) => [t.user, t.answer, t.notes]), [
    ['book a table', null, ['Opening the site']],
    ['for four people', 'Booked for four.', ['Changing party size']],
  ]);
  // Stopped or failed after the steer: neither part gets a progress note as its answer.
  assert.deepEqual(steered(false).map((t) => [t.user, t.answer, t.notes]), [
    ['book a table', null, ['Opening the site']],
    ['for four people', null, ['Changing party size']],
  ]);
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

function writeTranscript(home: string, sessionId: string, rows: unknown[]): string {
  const dir = join(home, 'sessions', `2026-11-26_${sessionId}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'messages.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return dir;
}

function makeRows(emptyCount: number, realCount: number) {
  const rows: unknown[] = [];
  let ts = 1_700_000_000_000;
  for (let i = 0; i < emptyCount; i++) {
    rows.push({ role: 'turn-lifecycle', event: 'started', timestamp: ts });
    ts += 1000;
  }
  for (let i = 1; i <= realCount; i++) {
    rows.push({ role: 'turn-lifecycle', event: 'started', timestamp: ts });
    rows.push({ role: 'user', content: `Question ${i}`, timestamp: ts + 10 });
    rows.push({ role: 'turn-lifecycle', event: 'final-started', timestamp: ts + 20 });
    rows.push({ role: 'assistant', content: [{ type: 'text', text: `Answer ${i}` }], timestamp: ts + 30 });
    rows.push({ role: 'turn-lifecycle', event: 'finished', timestamp: ts + 40 });
    ts += 1000;
  }
  return rows;
}

test('groupTurns renumbers indices contiguously after filtering empty turns', () => {
  const turns = groupTurns([
    { role: 'turn-lifecycle', event: 'started', timestamp: 1000 },
    { role: 'turn-lifecycle', event: 'started', timestamp: 2000 },
    { role: 'user', content: 'first', timestamp: 2001 },
    { role: 'turn-lifecycle', event: 'started', timestamp: 3000 },
    { role: 'turn-lifecycle', event: 'started', timestamp: 4000 },
    { role: 'user', content: 'second', timestamp: 4001 },
  ]);
  assert.deepEqual(turns.map((t) => [t.index, t.user]), [[0, 'first'], [1, 'second']]);
});

for (const emptyCount of [3, 10]) {
  test(`page() with ${emptyCount} empty lifecycle-only turns pages strictly backwards without duplicates`, () => {
    const home = mkdtempSync(join(tmpdir(), 'tether-hist-'));
    try {
      const sid = `sessPage${emptyCount}A`;
      writeTranscript(home, sid, makeRows(emptyCount, 19));
      const history = new SessionHistory(home);
      const seenUsers = new Set<string>();
      const collectedIndices: number[] = [];
      let before: number | undefined;
      let rounds = 0;
      let hasMore = true;

      while (hasMore) {
        rounds++;
        assert.ok(rounds <= 10, `paging did not terminate within 10 rounds (emptyCount=${emptyCount})`);
        const page = history.page(sid, { before, limit: 8 });
        assert.ok(page.turns.length > 0, 'expected non-empty page');
        if (before !== undefined) {
          assert.ok(
            page.turns.at(-1)!.index < before,
            `expected strictly older turns (< ${before}), got ${page.turns.at(-1)!.index}`,
          );
        }
        for (const t of page.turns) {
          assert.ok(!seenUsers.has(t.user!), `duplicate turn returned: ${t.user}`);
          seenUsers.add(t.user!);
        }
        collectedIndices.unshift(...page.turns.map((t) => t.index));
        before = page.turns[0]!.index;
        hasMore = page.hasMore;
      }

      assert.equal(seenUsers.size, 19);
      assert.equal(collectedIndices[0], 0);
      assert.equal(hasMore, false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

test('page() clamps negative and out-of-range before values', () => {
  const home = mkdtempSync(join(tmpdir(), 'tether-hist-'));
  try {
    const sid = 'sessClamp1';
    writeTranscript(home, sid, makeRows(0, 5));
    const history = new SessionHistory(home);
    assert.deepEqual(history.page(sid, { before: -3, limit: 8 }), { turns: [], hasMore: false });
    assert.deepEqual(history.page(sid, { before: 0, limit: 8 }), { turns: [], hasMore: false });
    const latest = history.page(sid, { before: 999, limit: 3 });
    assert.deepEqual(latest.turns.map((t) => t.index), [2, 3, 4]);
    assert.equal(latest.hasMore, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('SessionHistory invalidates cache when an image is added to artifacts/ or tmp/ without touching messages.jsonl', () => {
  const home = mkdtempSync(join(tmpdir(), 'tether-hist-'));
  try {
    const sid = 'sessMedia1';
    const dir = writeTranscript(home, sid, makeRows(0, 1));
    mkdirSync(join(dir, 'artifacts'), { recursive: true });
    mkdirSync(join(dir, 'tmp'), { recursive: true });

    const history = new SessionHistory(home);
    const first = history.page(sid, { limit: 8 });
    assert.equal(first.turns.length, 1);
    assert.deepEqual(first.turns[0]!.images, []);

    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    writeFileSync(join(dir, 'artifacts', 'late.png'), png);

    const second = history.page(sid, { limit: 8 });
    assert.deepEqual(second.turns[0]!.images, [{ path: `${sid}/artifacts/late.png`, name: 'late.png' }]);

    writeFileSync(join(dir, 'tmp', 'shot.png'), png);

    const third = history.page(sid, { limit: 8 });
    assert.deepEqual(
      third.turns[0]!.images.map((i) => i.path).sort(),
      [`${sid}/artifacts/late.png`, `${sid}/tmp/shot.png`],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('SessionHistory skips dangling symlinks in artifacts/ and tmp/ on cache invalidation', () => {
  const home = mkdtempSync(join(tmpdir(), 'tether-hist-'));
  try {
    const sid = 'sessDangle1';
    const dir = writeTranscript(home, sid, makeRows(0, 1));
    mkdirSync(join(dir, 'artifacts'), { recursive: true });
    mkdirSync(join(dir, 'tmp'), { recursive: true });

    const history = new SessionHistory(home);
    const first = history.page(sid, { limit: 8 });
    assert.equal(first.turns.length, 1);
    assert.deepEqual(first.turns[0]!.images, []);

    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    symlinkSync(join(dir, 'artifacts', 'missing.png'), join(dir, 'artifacts', 'dangling.png'));
    writeFileSync(join(dir, 'artifacts', 'valid.png'), png);
    symlinkSync(join(dir, 'tmp', 'missing.png'), join(dir, 'tmp', 'gone.png'));

    const second = history.page(sid, { limit: 8 });
    assert.equal(second.turns.length, 1);
    assert.equal(second.turns[0]!.user, first.turns[0]!.user);
    assert.equal(second.turns[0]!.answer, first.turns[0]!.answer);
    assert.deepEqual(second.turns[0]!.images, [{ path: `${sid}/artifacts/valid.png`, name: 'valid.png' }]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

/** A bayside.sqlite like Aside 2.26.1206 writes (transcripts as an event log). */
function seedBayside(home: string, session: string, events: [string, object][], views: Record<string, object> = {}): void {
  const db = new DatabaseSync(join(home, 'bayside.sqlite'));
  db.exec(`CREATE TABLE bayside_sessions (session TEXT PRIMARY KEY, tree TEXT NOT NULL, last_seq INTEGER NOT NULL, open INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE bayside_events (session TEXT NOT NULL, seq INTEGER NOT NULL, epoch INTEGER NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (session, seq)) WITHOUT ROWID;
    CREATE TABLE bayside_turns (session TEXT NOT NULL, turn_id TEXT NOT NULL, start_seq INTEGER NOT NULL, from_seq INTEGER NOT NULL, end_seq INTEGER, status TEXT, view TEXT, view_seq INTEGER, PRIMARY KEY (session, turn_id)) WITHOUT ROWID;`);
  const ins = db.prepare('INSERT INTO bayside_events VALUES (?, ?, 0, ?, ?, ?)');
  events.forEach(([kind, body], i) => ins.run(session, i + 1, 1000 + i, kind, JSON.stringify({ kind, ...body })));
  db.prepare('INSERT INTO bayside_sessions VALUES (?, ?, ?, 0)').run(session, '{}', events.length);
  for (const [turnId, view] of Object.entries(views)) db.prepare('INSERT INTO bayside_turns VALUES (?, ?, 0, 0, 0, ?, ?, 0)').run(session, turnId, 'done', JSON.stringify(view));
  db.close();
}

test('transcripts are read from bayside.sqlite when the session has no messages.jsonl (Aside 2.26.1206)', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tether-bayside-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = 'baysideSess01';
  mkdirSync(join(home, 'sessions', `2026-12-06_${id}`), { recursive: true });
  seedBayside(
    home,
    id,
    [
      ['profile', { id: 'aside.v1' }],
      ['input', { mode: 'prompt', message: { role: 'user', content: 'compare the jackets', timestamp: 900 } }],
      ['turnStart', { turnId: 't1' }],
      ['message', { turnId: 't1', message: { role: 'assistant', content: [{ type: 'text', text: 'Looking at both' }, { type: 'toolCall' }] } }],
      ['input', { mode: 'steer', message: { role: 'user', content: 'the pink ones' } }],
      ['message', { turnId: 't1', message: { role: 'toolResult', content: [] } }],
      ['message', { turnId: 't1', message: { role: 'assistant', content: [{ type: 'text', text: 'The pink ones are warmer.' }] } }],
      ['turnEnd', { turnId: 't1', status: 'done' }],
      ['input', { mode: 'notice', message: { role: 'system-message', content: 'tabs are gone' } }],
      ['input', { mode: 'prompt', message: { role: 'user', content: 'and the price?' } }],
      ['turnStart', { turnId: 't2' }],
      ['message', { turnId: 't2', message: { role: 'assistant', content: [{ type: 'text', text: 'Checking prices' }] } }],
      ['turnEnd', { turnId: 't2', status: 'failed' }],
    ],
    { t1: { turns: [{ id: 't1', input: [{ role: 'user-message-metadata', attachments: [{ type: 'tab', name: 'Shop', url: 'https://shop' }] }, { role: 'user', content: 'compare the jackets' }] }] } },
  );
  const h = new SessionHistory(home);
  t.after(() => h.close());
  const { turns } = h.page(id, {});
  assert.deepEqual(
    turns.map((x) => ({ user: x.user, notes: x.notes, steps: x.steps, answer: x.answer, tabs: x.attachments.length, at: x.startedAt })),
    [
      { user: 'compare the jackets', notes: ['Looking at both'], steps: 1, answer: null, tabs: 1, at: 900 },
      { user: 'the pink ones', notes: [], steps: 0, answer: 'The pink ones are warmer.', tabs: 0, at: 1004 },
      { user: 'and the price?', notes: ['Checking prices'], steps: 0, answer: null, tabs: 0, at: 1009 },
    ],
    'a steer splits its turn, a failed turn keeps its note as a note, notices are not shown',
  );
  assert.deepEqual(new SessionHistory(home).page('unknownSess01', {}), { turns: [], hasMore: false });
});

test('trail: steps carry the tool call title (string or object arguments), else the tool name, in order with notes', () => {
  const [t] = groupTurns([
    { role: 'user', content: 'go' },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Looking' },
        { type: 'toolCall', name: 'repl', arguments: JSON.stringify({ code: 'x', title: 'Verify sidebar checkmarks' }) },
        { type: 'toolCall', name: 'write_todos', arguments: { merge: true } },
      ],
    },
    { role: 'assistant', content: [{ type: 'text', text: 'All done' }] },
  ]);
  assert.equal(t!.answer, 'All done');
  assert.deepEqual(t!.trail, [
    { kind: 'note', text: 'Looking' },
    { kind: 'step', text: 'Verify sidebar checkmarks' },
    { kind: 'step', text: 'write_todos' },
  ]);
  assert.equal(stepTitle({ name: 'repl', arguments: '{not json' }), 'repl');
  assert.equal(stepTitle({ arguments: { title: 'x'.repeat(400) } }).length, 160);
});

const twoTurns: [string, object][] = [
  ['input', { mode: 'prompt', message: { role: 'user', content: 'q1' } }],
  ['turnStart', { turnId: 't1' }],
  ['message', { turnId: 't1', message: { role: 'assistant', content: [{ type: 'text', text: 'a1' }] } }],
  ['turnEnd', { turnId: 't1', status: 'done' }],
  ['input', { mode: 'prompt', message: { role: 'user', content: 'q2' } }],
  ['turnStart', { turnId: 't2' }],
  ['message', { turnId: 't2', message: { role: 'assistant', content: [{ type: 'text', text: 'a2' }] } }],
  ['turnEnd', { turnId: 't2', status: 'done' }],
];

test('B-003 a missing or changed bayside_turns table only loses tab cards: the transcript still loads, logged once', (t) => {
  for (const drop of ['DROP TABLE bayside_turns', 'ALTER TABLE bayside_turns DROP COLUMN view']) {
    const home = mkdtempSync(join(tmpdir(), 'tether-bayside-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const id = 'baysideMeta01';
    mkdirSync(join(home, 'sessions', `2026-12-06_${id}`), { recursive: true });
    seedBayside(home, id, twoTurns);
    const db = new DatabaseSync(join(home, 'bayside.sqlite'));
    db.exec(drop);
    db.close();
    const logged: string[] = [];
    const h = new SessionHistory(home, (m) => logged.push(m));
    t.after(() => h.close());
    assert.deepEqual(h.page(id, {}).turns.map((x) => `${x.user} -> ${x.answer}`), ['q1 -> a1', 'q2 -> a2'], drop);
    h.page(id, { before: 1 });
    assert.equal(logged.length, 1, `one log line for: ${drop}`);
    assert.match(logged[0]!, /bayside_turns/);
  }
});

test('B-003 an unreadable bayside_events table fails the history request instead of showing an empty session', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tether-bayside-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = 'baysideBad001';
  mkdirSync(join(home, 'sessions', `2026-12-06_${id}`), { recursive: true });
  seedBayside(home, id, twoTurns);
  const db = new DatabaseSync(join(home, 'bayside.sqlite'));
  db.exec('DROP TABLE bayside_events');
  db.close();
  const logged: string[] = [];
  const h = new SessionHistory(home, (m) => logged.push(m));
  t.after(() => h.close());
  assert.throws(() => h.page(id, {}), /transcript/i);
  assert.throws(() => h.page(id, {}), /transcript/i);
  assert.equal(logged.length, 1, 'the read error is logged once');
  assert.match(logged[0]!, /bayside_events/);
  // A session without a log is still simply empty.
  assert.deepEqual(h.page('unknownSess02', {}), { turns: [], hasMore: false });
});

test('B-003 a failing session lookup (bayside_sessions unreadable) fails the history request; once the db recovers it loads', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tether-bayside-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = 'baysideVer001';
  mkdirSync(join(home, 'sessions', `2026-12-06_${id}`), { recursive: true });
  seedBayside(home, id, twoTurns);
  const path = join(home, 'bayside.sqlite');
  const db = new DatabaseSync(path);
  db.exec('ALTER TABLE bayside_sessions RENAME TO bayside_sessions_moved');
  db.close();
  const logged: string[] = [];
  const h = new SessionHistory(home, (m) => logged.push(m));
  t.after(() => h.close());
  assert.throws(() => h.page(id, {}), /transcript/i);
  assert.throws(() => h.page(id, {}), /transcript/i);
  assert.equal(logged.length, 1, 'the read error is logged once');
  assert.match(logged[0]!, /bayside_sessions/);
  // Retry after the db is back: the handle was closed, so the fixed file is read.
  const fix = new DatabaseSync(path);
  fix.exec('ALTER TABLE bayside_sessions_moved RENAME TO bayside_sessions');
  fix.close();
  assert.deepEqual(h.page(id, {}).turns.map((x) => `${x.user} -> ${x.answer}`), ['q1 -> a1', 'q2 -> a2']);
  // A session the db does not know is still simply empty, and so is a home without a db.
  assert.deepEqual(h.page('unknownSess03', {}), { turns: [], hasMore: false });
  const empty = mkdtempSync(join(tmpdir(), 'tether-bayside-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const h2 = new SessionHistory(empty);
  t.after(() => h2.close());
  assert.deepEqual(h2.page(id, {}), { turns: [], hasMore: false });
});

test('B-056 a failed bayside_turns read is not cached: once the table is back the same instance shows the tab cards', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tether-bayside-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = 'baysideMeta02';
  mkdirSync(join(home, 'sessions', `2026-12-06_${id}`), { recursive: true });
  seedBayside(home, id, twoTurns.slice(0, 4), {
    t1: { turns: [{ id: 't1', input: [{ role: 'user-message-metadata', attachments: [{ type: 'tab', name: 'Shop', url: 'https://shop' }] }] }] },
  });
  const path = join(home, 'bayside.sqlite');
  const alter = (sql: string) => {
    const db = new DatabaseSync(path);
    db.exec(sql);
    db.close();
  };
  alter('ALTER TABLE bayside_turns RENAME TO bayside_turns_moved');
  const h = new SessionHistory(home);
  t.after(() => h.close());
  const tabs = () => h.page(id, {}).turns.map((x) => `${x.user} -> ${x.answer} tabs:${x.attachments.length}`);
  assert.deepEqual(tabs(), ['q1 -> a1 tabs:0'], 'without the side table the turn still loads');
  alter('ALTER TABLE bayside_turns_moved RENAME TO bayside_turns');
  assert.deepEqual(tabs(), ['q1 -> a1 tabs:1'], 'the next read retries the side table');
  assert.deepEqual(tabs(), ['q1 -> a1 tabs:1']);
});

/** Aside's state.db with the `session_turns` columns the history fallback reads (B-102). */
function seedStateTurns(home: string, turns: { session: string; user: unknown[]; final: unknown[] | null; at: number; aborted?: boolean }[]): void {
  const db = new DatabaseSync(join(home, 'state.db'));
  db.exec(`CREATE TABLE session_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, user_message TEXT NOT NULL,
    final_assistant_message TEXT, token_usage TEXT NOT NULL DEFAULT '{}', started_at INTEGER NOT NULL, finished_at INTEGER, aborted_at INTEGER)`);
  const ins = db.prepare('INSERT INTO session_turns (session_id, user_message, final_assistant_message, started_at, finished_at, aborted_at) VALUES (?, ?, ?, ?, ?, ?)');
  for (const t of turns) ins.run(t.session, JSON.stringify(t.user), t.final ? JSON.stringify(t.final) : null, t.at, t.aborted ? null : t.at + 5, t.aborted ? t.at + 5 : null);
  db.close();
}

test('B-102 a session whose transcript is only in state.db (an Aside routine run: no messages.jsonl, not in bayside.sqlite) shows its turns', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tether-stateturns-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = 'routineRun0001';
  const other = 'baysideSess02';
  mkdirSync(join(home, 'sessions', `2026-12-04_${id}`, 'artifacts'), { recursive: true });
  // Another session in bayside.sqlite: the routine run is not in it.
  seedBayside(home, other, [['input', { mode: 'prompt', message: { role: 'user', content: 'other', timestamp: 1 } }]]);
  seedStateTurns(home, [
    {
      session: id,
      at: 1796365812,
      user: [
        { role: 'system-message', content: 'Relevant skill docs are available.', timestamp: 1796365812000 },
        { role: 'user', content: 'Log in to the portal again', timestamp: 1796365812001 },
      ],
      final: [{ role: 'assistant', content: [{ type: 'text', text: 'Logged in.' }], timestamp: 1796366487000 }],
    },
    { session: id, at: 1796369000, user: [{ role: 'user', content: 'and once more' }], final: null, aborted: true },
    { session: 'someoneElse01', at: 1796365000, user: [{ role: 'user', content: 'not this one' }], final: null },
  ]);
  const h = new SessionHistory(home);
  t.after(() => h.close());
  const page = h.page(id, {});
  assert.deepEqual(
    page.turns.map((x) => ({ index: x.index, user: x.user, answer: x.answer, notes: x.notes, at: x.startedAt })),
    [
      { index: 0, user: 'Log in to the portal again', answer: 'Logged in.', notes: [], at: 1796365812000 },
      { index: 1, user: 'and once more', answer: null, notes: [], at: 1796369000000 },
    ],
    'each stored turn: its prompt and final answer; a turn without one shows the prompt only; system messages are not shown',
  );
  assert.equal(page.hasMore, false);
  assert.deepEqual(h.page('unknownSess01', {}), { turns: [], hasMore: false }, 'a session with no transcript anywhere is still empty');
});

test('B-102 without bayside.sqlite (older Aside) a state.db-only session still loads', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tether-stateturns-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = 'routineRun0002';
  seedStateTurns(home, [{ session: id, at: 100, user: [{ role: 'user', content: 'check the inbox' }], final: [{ role: 'assistant', content: [{ type: 'text', text: 'Inbox is empty.' }] }] }]);
  const h = new SessionHistory(home);
  t.after(() => h.close());
  assert.deepEqual(h.page(id, {}).turns.map((x) => [x.user, x.answer]), [['check the inbox', 'Inbox is empty.']]);
  assert.deepEqual(h.page('unknownSess03', {}), { turns: [], hasMore: false }, 'a session with no rows is empty');
});

test('B-102 a failed state.db read fails the history request (Retry), not an empty session; once the db recovers it loads', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tether-stateturns-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = 'routineRun0003';
  const path = join(home, 'state.db');
  writeFileSync(path, 'not a database');
  const logs: string[] = [];
  const h = new SessionHistory(home, (m) => logs.push(m));
  t.after(() => h.close());
  assert.throws(() => h.page(id, {}), /transcript/i);
  assert.throws(() => h.page(id, {}), /transcript/i);
  assert.equal(logs.length, 1, 'the read error is logged once');
  assert.match(logs[0]!, /session_turns/);
  // The handle was reset: once the file is a valid db the next read sees it.
  rmSync(path);
  seedStateTurns(home, [{ session: id, at: 100, user: [{ role: 'user', content: 'check the inbox' }], final: [{ role: 'assistant', content: [{ type: 'text', text: 'Inbox is empty.' }] }] }]);
  assert.deepEqual(h.page(id, {}).turns.map((x) => [x.user, x.answer]), [['check the inbox', 'Inbox is empty.']]);
});

test('B-102 a state.db without session_turns (another schema) or no state.db leaves a session empty', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tether-stateturns-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const none = new SessionHistory(home);
  t.after(() => none.close());
  assert.deepEqual(none.page('routineRun0004', {}), { turns: [], hasMore: false }, 'no state.db');
  const db = new DatabaseSync(join(home, 'state.db'));
  db.exec('CREATE TABLE other (x INTEGER)');
  db.close();
  const logs: string[] = [];
  const h = new SessionHistory(home, (m) => logs.push(m));
  t.after(() => h.close());
  assert.deepEqual(h.page('routineRun0004', {}), { turns: [], hasMore: false }, 'no session_turns table');
  assert.equal(logs.length, 0);
});
