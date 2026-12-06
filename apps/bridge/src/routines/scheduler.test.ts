import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AgentEvent, RoutineDraft } from '@aside-tether/protocol';
import { REARM_MS, RoutineError, RoutineScheduler, RoutineSkipped, validateDraft } from './scheduler.ts';
import { RoutineStore, type Routine } from './store.ts';

/** A fake clock with one timer slot, as the scheduler uses it. */
function clock(start: number) {
  const c = {
    now: start,
    timer: null as { fn: () => void; at: number } | null,
    setTimer: (fn: () => void, ms: number) => (c.timer = { fn, at: c.now + ms }),
    clearTimer: () => (c.timer = null),
    /** Advance, firing the timer each time it falls due. */
    advance(ms: number) {
      const end = c.now + ms;
      while (c.timer && c.timer.at <= end) {
        const t = c.timer;
        c.timer = null;
        c.now = t.at;
        t.fn();
      }
      c.now = end;
    },
  };
  return c;
}

function setup(t: TestContext, opts: { path?: string | null; start?: number; runMaxMs?: number; startImpl?: (r: Routine) => void } = {}) {
  const c = clock(opts.start ?? Date.parse('2026-12-05T10:00:00Z'));
  const started: Routine[] = [];
  const stopped: string[] = [];
  let n = 0;
  const store = new RoutineStore(opts.path ?? null);
  const s = new RoutineScheduler(store, {
    start: (r) => {
      opts.startImpl?.(r);
      started.push(r);
      return `run-${++n}`;
    },
    stop: (id) => stopped.push(id),
    ...(opts.runMaxMs ? { runMaxMs: opts.runMaxMs } : {}),
    now: () => c.now,
    setTimer: c.setTimer,
    clearTimer: c.clearTimer,
  });
  t.after(() => s.stop());
  return { c, s, store, started, stopped };
}

const every5: RoutineDraft = { name: 'Every 5 min', prompt: 'Say hi in one word', schedule: { kind: 'every', minutes: 5 } };
const ev = (runId: string, kind: AgentEvent['kind'], extra: Partial<AgentEvent> = {}): AgentEvent => ({ runId, seq: 1, ts: 0, kind, ...extra });

test('an every-5-min routine fires on its grid, records the session and answer, and ends ok', (t) => {
  const { c, s, started } = setup(t);
  s.start();
  const r = s.save(every5);
  assert.equal(r.nextRunAt, new Date(c.now + 5 * 60_000).toISOString());
  c.advance(5 * 60_000);
  assert.equal(started.length, 1);
  const runId = s.summary(r).runningRunId!;
  s.onAgentEvent(ev(runId, 'session', { sessionId: 'sess1234567' }));
  s.onAgentEvent(ev(runId, 'answer', { text: 'Hi!\n' }));
  s.onAgentEvent(ev(runId, 'done', { exitCode: 0 }));
  const sum = s.summary(s.get(r.id)!);
  assert.equal(sum.lastRun?.status, 'ok');
  assert.equal(sum.lastRun?.summary, 'Hi!');
  assert.equal(sum.lastRun?.sessionId, 'sess1234567');
  assert.equal(sum.runningRunId, null);
  assert.equal(sum.nextRunAt, new Date(c.now + 5 * 60_000).toISOString());
});

test('a run still going when the next one falls due is skipped, not doubled', (t) => {
  const { c, s, started } = setup(t);
  s.start();
  const r = s.save(every5);
  c.advance(10 * 60_000);
  assert.equal(started.length, 1);
  const runs = s.runs(r.id);
  assert.deepEqual(runs.map((x) => x.status), ['skipped', 'running']);
  // The card keeps showing the live run, not the skip.
  assert.equal(s.summary(s.get(r.id)!).lastRun?.status, 'running');
});

test('the timer is re-armed at least every minute (sleep, clock jumps)', (t) => {
  const { c, s } = setup(t);
  s.start();
  s.save({ ...every5, schedule: { kind: 'daily', time: '23:59' } });
  assert.ok(c.timer && c.timer.at - c.now <= REARM_MS);
});

test('a switched-off routine never fires; switching on restarts its grid', (t) => {
  const { c, s, started } = setup(t);
  s.start();
  const r = s.save(every5);
  s.toggle(r.id, false);
  assert.equal(s.summary(s.get(r.id)!).nextRunAt, null);
  c.advance(30 * 60_000);
  assert.equal(started.length, 0);
  s.toggle(r.id, true);
  assert.equal(s.get(r.id)!.nextRunAt, new Date(c.now + 5 * 60_000).toISOString());
});

test('a once routine switches itself off after its run', (t) => {
  const { c, s, started } = setup(t, { start: new Date(2026, 11, 5, 10, 0).getTime() });
  s.start();
  const r = s.save({ ...every5, schedule: { kind: 'once', at: '2026-12-05T10:30' } });
  c.advance(31 * 60_000);
  assert.equal(started.length, 1);
  assert.equal(s.get(r.id)!.enabled, false);
  assert.equal(s.get(r.id)!.nextRunAt, null);
  assert.throws(() => s.toggle(r.id, true), RoutineError);
});

test('restart: a run due while the bridge was off is one missed row, no catch-up; a run left running is closed', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tether-routines-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'routines.json');
  const first = setup(t, { path });
  first.s.start();
  const r = first.s.save(every5);
  first.c.advance(5 * 60_000); // one run starts
  first.s.stop();

  // An hour later (12 runs' worth), a new bridge.
  const second = setup(t, { path, start: first.c.now + 60 * 60_000 });
  second.s.start();
  const runs = second.s.runs(r.id);
  assert.deepEqual(runs.map((x) => x.status), ['missed', 'failed']);
  assert.equal(second.started.length, 0);
  assert.ok(Date.parse(second.s.get(r.id)!.nextRunAt!) > second.c.now);
});

test('runNow refuses while a run is live; delete removes it from the file', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tether-routines-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'routines.json');
  const { s } = setup(t, { path });
  s.start();
  const r = s.save(every5);
  const runId = s.runNow(r.id);
  assert.throws(() => s.runNow(r.id), { code: 'agent_failed' });
  s.onAgentEvent(ev(runId, 'done', { exitCode: 1, stopped: true }));
  assert.equal(s.runs(r.id)[0]!.status, 'stopped');
  s.delete(r.id);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).routines, []);
});

test('store: round-trips through the file, writes atomically, and sets an unreadable file aside', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tether-routines-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'routines.json');
  const { s } = setup(t, { path });
  const r = s.save({ ...every5, profileId: 'p1', continueSession: true });
  assert.deepEqual(readdirSync(dir), ['routines.json'], 'no temp file is left behind');
  const again = new RoutineStore(path);
  assert.deepEqual(again.get(r.id), r);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).version, 1);

  writeFileSync(path, '{ not json');
  const broken = new RoutineStore(path);
  assert.deepEqual(broken.list(), []);
  assert.ok(existsSync(`${path}.bad`));
});

test('validateDraft trims, checks lengths, schedule and run options', () => {
  const now = new Date(2026, 11, 5, 10, 0);
  assert.deepEqual(validateDraft({ ...every5, name: '  Hi  ', profileId: '', continueSession: false }, now), { ...every5, name: 'Hi' });
  for (const bad of [
    { ...every5, name: '' },
    { ...every5, name: 'x'.repeat(81) },
    { ...every5, prompt: '   ' },
    { ...every5, prompt: 'x'.repeat(10_001) },
    { ...every5, schedule: { kind: 'every', minutes: 4 } },
    { ...every5, schedule: { kind: 'weekly', days: [], time: '09:00' } },
    { ...every5, schedule: { kind: 'once', at: '2026-12-05T09:00' } },
    { ...every5, profileId: '--help' },
    { ...every5, model: 'not a model' },
    { ...every5, continueSession: 'yes' },
  ]) {
    assert.throws(() => validateDraft(bad, now), { code: 'bad_request' }, JSON.stringify(bad));
  }
});

test('skips collapse into one row, so a long run never pushes real history out', (t) => {
  const { c, s } = setup(t);
  s.start();
  const r = s.save(every5);
  c.advance(35 * 60_000);
  const runs = s.runs(r.id);
  assert.deepEqual(runs.map((x) => x.status), ['skipped', 'running']);
  assert.equal(runs[0]!.count, 6);
  assert.equal(runs[0]!.endedAt, new Date(c.now).toISOString());
});

test('a run past the maximum is stopped and recorded failed (timed out); its late done changes nothing', (t) => {
  const { c, s, stopped, started } = setup(t, { runMaxMs: 30 * 60_000 });
  s.start();
  const r = s.save(every5);
  c.advance(5 * 60_000);
  const runId = s.summary(s.get(r.id)!).runningRunId!;
  c.advance(31 * 60_000);
  assert.deepEqual(stopped, [runId]);
  const row = s.runs(r.id).find((x) => x.status === 'failed')!;
  assert.match(row.summary!, /Timed out/);
  s.onAgentEvent(ev(runId, 'done', { exitCode: 1, stopped: true }));
  assert.equal(s.runs(r.id).filter((x) => x.status === 'stopped').length, 0);
  c.advance(5 * 60_000);
  assert.ok(started.length >= 2, 'the routine runs again');
});

test('a routine file with a bad anchor, next run or schedule never stops the bridge booting', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tether-routines-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'routines.json');
  const base = { prompt: 'p', enabled: true, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', runs: [] };
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      routines: [
        { ...base, id: 'a', name: 'bad anchor', schedule: { kind: 'every', minutes: 5 }, anchorAt: 'garbage', nextRunAt: 'nope' },
        { ...base, id: 'b', name: 'no anchor', schedule: { kind: 'daily', time: '09:00' }, nextRunAt: null },
        { ...base, id: 'c', name: 'bad schedule', schedule: { kind: 'every', minutes: 'x' }, anchorAt: base.createdAt, nextRunAt: null },
      ],
    }),
  );
  const { s, store } = setup(t, { path });
  s.start();
  assert.deepEqual(store.list().map((r) => r.id), ['a', 'b']);
  for (const r of store.list()) assert.ok(Number.isFinite(Date.parse(r.nextRunAt!)), r.id);
});

test('a failed write on save/delete does not undo the change or hide it', (t) => {
  const { s, store } = setup(t);
  s.start();
  store.save = () => {
    throw new Error('disk full');
  };
  let changes = 0;
  s.on('changed', () => changes++);
  const r = s.save(every5);
  assert.ok(s.get(r.id));
  s.delete(r.id);
  assert.equal(s.get(r.id), undefined);
  assert.equal(changes, 2);
});

test('a once routine in the past can be renamed unchanged, but not moved to another past time', () => {
  const now = new Date(2026, 11, 5, 10, 0);
  const past = { kind: 'once', at: '2026-12-05T09:00' } as const;
  assert.equal(validateDraft({ ...every5, name: 'Renamed', schedule: past }, now, past).schedule.kind, 'once');
  assert.throws(() => validateDraft({ ...every5, schedule: { kind: 'once', at: '2026-12-05T08:00' } }, now, past), { code: 'bad_request' });
  assert.throws(() => validateDraft({ ...every5, schedule: past }, now), { code: 'bad_request' });
});

test('continueSession: a busy session skips; a resumed run shows its session at once; a failed resume forgets it', (t) => {
  let busy = false;
  const { c, s } = setup(t, {
    startImpl: () => {
      if (busy) throw new RoutineSkipped('its session is still running');
    },
  });
  s.start();
  const r = s.save({ ...every5, continueSession: true });
  c.advance(5 * 60_000);
  let runId = s.summary(s.get(r.id)!).runningRunId!;
  s.onAgentEvent(ev(runId, 'session', { sessionId: 'sess-A' }));
  s.onAgentEvent(ev(runId, 'done', { exitCode: 0 }));
  assert.equal(s.get(r.id)!.lastSessionId, 'sess-A');

  busy = true;
  c.advance(5 * 60_000);
  assert.equal(s.runs(r.id)[0]!.status, 'skipped');
  assert.equal(s.get(r.id)!.lastSessionId, 'sess-A');

  busy = false;
  c.advance(5 * 60_000);
  assert.equal(s.runs(r.id)[0]!.status, 'running');
  assert.equal(s.runs(r.id)[0]!.sessionId, 'sess-A');
  runId = s.summary(s.get(r.id)!).runningRunId!;
  s.onAgentEvent(ev(runId, 'log', { text: 'Error: Session not found' }));
  s.onAgentEvent(ev(runId, 'done', { exitCode: 1 }));
  assert.equal(s.get(r.id)!.lastSessionId, undefined);
});

test('a Mac that slept past a run: one missed row and the grid moves on, no late run', (t) => {
  const { c, s, started } = setup(t);
  s.start();
  const r = s.save({ ...every5, schedule: { kind: 'every', minutes: 60 } });
  c.now += 3 * 60 * 60_000; // asleep
  c.timer!.fn();
  assert.equal(started.length, 0);
  assert.deepEqual(s.runs(r.id).map((x) => x.status), ['missed']);
  assert.ok(Date.parse(s.get(r.id)!.nextRunAt!) > c.now);
});

test('a failed run shows the CLI reason from its stderr, not the exit code', (t) => {
  const { s } = setup(t);
  s.start();
  const r = s.save(every5);
  const runId = s.runNow(r.id);
  s.onAgentEvent(ev(runId, 'log', { text: '• Thinking about the page' }));
  s.onAgentEvent(ev(runId, 'log', { text: '\u001b[31m• Error The claude-code sign-in has expired here. Add this device to Aside Vault.\u001b[0m' }));
  s.onAgentEvent(ev(runId, 'done', { exitCode: 1 }));
  assert.equal(s.runs(r.id)[0]!.summary, 'The claude-code sign-in has expired here. Add this device to Aside Vault.');
  // No reason on stderr: the exit code is all there is.
  const id2 = s.runNow(r.id);
  s.onAgentEvent(ev(id2, 'log', { text: 'Error handling is next' }));
  s.onAgentEvent(ev(id2, 'done', { exitCode: 2 }));
  assert.equal(s.runs(r.id)[0]!.summary, 'The run ended with exit code 2.');
});

test('three scheduled failures in a row pause the routine with the reason; manual failures do not count; switching on clears it', (t) => {
  const { c, s, started } = setup(t);
  s.start();
  const r = s.save(every5);
  const fail = (runId: string, why = 'Error The sign-in has expired') => {
    s.onAgentEvent(ev(runId, 'log', { text: `• ${why}` }));
    s.onAgentEvent(ev(runId, 'done', { exitCode: 1 }));
  };
  const scheduled = () => {
    c.advance(5 * 60_000);
    fail(s.summary(s.get(r.id)!).runningRunId ?? 'none');
  };
  scheduled();
  fail(s.runNow(r.id)); // a manual failure in between
  scheduled();
  assert.equal(s.get(r.id)!.enabled, true, 'two scheduled failures are not enough');
  scheduled();
  const paused = s.summary(s.get(r.id)!);
  assert.equal(paused.enabled, false);
  assert.equal(paused.nextRunAt, null);
  assert.equal(paused.pausedReason, 'Paused after 3 failed runs: The sign-in has expired');
  const count = started.length;
  c.advance(30 * 60_000);
  assert.equal(started.length, count, 'a paused routine does not fire');

  s.toggle(r.id, true);
  const back = s.summary(s.get(r.id)!);
  assert.equal(back.enabled, true);
  assert.equal(back.pausedReason, undefined);
  scheduled(); // the count started over: one failure does not pause again
  assert.equal(s.get(r.id)!.enabled, true);
});

test('an ok run starts the failure count again', (t) => {
  const { c, s } = setup(t);
  s.start();
  const r = s.save(every5);
  const end = (code: number) => {
    c.advance(5 * 60_000);
    s.onAgentEvent(ev(s.summary(s.get(r.id)!).runningRunId!, 'done', { exitCode: code }));
  };
  end(1);
  end(1);
  end(0);
  end(1);
  end(1);
  assert.equal(s.get(r.id)!.enabled, true);
  assert.equal(s.get(r.id)!.pausedReason, undefined);
});

test('deleting a routine stops its live run', (t) => {
  const { s, stopped } = setup(t);
  s.start();
  const r = s.save(every5);
  const runId = s.runNow(r.id);
  s.delete(r.id);
  assert.deepEqual(stopped, [runId]);
  assert.equal(s.get(r.id), undefined);
  // The run's late `done` finds no routine and changes nothing.
  s.onAgentEvent(ev(runId, 'done', { exitCode: 1, stopped: true }));
});

test('a save made from a stale form is refused; a current one goes through, even in the same millisecond', (t) => {
  const { s } = setup(t);
  s.start();
  const r = s.save(every5);
  const loaded = r.updatedAt;
  const a = s.save({ ...every5, name: 'Renamed on phone A' }, r.id, loaded);
  assert.notEqual(a.updatedAt, loaded);
  assert.throws(() => s.save({ ...every5, prompt: 'Phone B edit' }, r.id, loaded), { code: 'conflict' });
  assert.equal(s.get(r.id)!.name, 'Renamed on phone A');
  assert.equal(s.get(r.id)!.prompt, every5.prompt);
  // Saves without the field (an older PWA) still work.
  s.save({ ...every5, name: 'Old client' }, r.id);
  // A toggle on another phone is no edit of the form.
  const now = s.get(r.id)!.updatedAt;
  s.toggle(r.id, false);
  assert.equal(s.get(r.id)!.updatedAt, now);
});

test('Run now on a routine whose session is busy answers with a message and writes no Skipped row', (t) => {
  const { s } = setup(t, {
    startImpl: () => {
      throw new RoutineSkipped('its session is still running');
    },
  });
  s.start();
  const r = s.save({ ...every5, name: 'Inbox', continueSession: true });
  assert.throws(() => s.runNow(r.id), { code: 'agent_failed', message: '"Inbox" can\'t run now: its session is still running.' });
  assert.deepEqual(s.runs(r.id), []);
});

test('a save that lands between the due time and the timer keeps the due run: it fires once, under the new name', (t) => {
  for (const schedule of [{ kind: 'every', minutes: 5 }, { kind: 'once', at: '2026-12-05T11:01' }] as const) {
    for (const late of [0, 400]) {
      const { c, s, started } = setup(t, { start: Date.parse('2026-12-05T10:00:00Z') });
      s.start();
      const r = s.save({ ...every5, name: 'Before', schedule });
      const due = Date.parse(r.nextRunAt!);
      c.now = due + late; // the clock passed the due time; the timer has not run yet
      const renamed = s.save({ ...every5, name: 'After', schedule }, r.id, r.updatedAt);
      assert.equal(renamed.nextRunAt, new Date(due).toISOString(), `${schedule.kind} +${late}ms keeps the due time`);
      c.advance(0);
      assert.equal(started.length, 1, `${schedule.kind} +${late}ms runs once`);
      assert.equal(started[0]!.name, 'After');
      const runs = s.runs(r.id);
      assert.equal(runs.length, 1);
      assert.equal(runs[0]!.status, 'running');
      const after = s.get(r.id)!;
      if (schedule.kind === 'once') assert.equal(after.enabled, false);
      else assert.equal(after.nextRunAt, new Date(due + 5 * 60_000).toISOString(), 'every stays on its grid');
      s.stop();
    }
  }
});

test('B-067 continueSession: a failed turn keeps the session; only a session that cannot be resumed is dropped', (t) => {
  const { c, s } = setup(t);
  s.start();
  const r = s.save({ ...every5, continueSession: true });
  c.advance(5 * 60_000);
  let runId = s.summary(s.get(r.id)!).runningRunId!;
  s.onAgentEvent(ev(runId, 'session', { sessionId: 'sess-A' }));
  s.onAgentEvent(ev(runId, 'done', { exitCode: 0 }));
  // A turn error, a stop, a run over its time: the session is still there.
  for (const end of [
    () => {
      s.onAgentEvent(ev(runId, 'log', { text: 'Error: Simulated Aside failure ([[fail]]).' }));
      s.onAgentEvent(ev(runId, 'done', { exitCode: 1 }));
    },
    () => s.onAgentEvent(ev(runId, 'done', { exitCode: 1 })),
    () => s.onAgentEvent(ev(runId, 'done', { exitCode: 1, stopped: true })),
  ]) {
    c.advance(5 * 60_000);
    runId = s.summary(s.get(r.id)!).runningRunId!;
    assert.equal(s.runs(r.id)[0]!.sessionId, 'sess-A', 'the run resumed sess-A');
    end();
    assert.equal(s.get(r.id)!.lastSessionId, 'sess-A', 'kept after a failure that is not about the session');
  }
  // Only the CLI's own failure headline for the resume (`Error: Session not found…`, its last stderr
  // line) says the session is gone. An answer that mentions it, a tool call's error, an unrelated
  // "not found" and a headline followed by more output all keep the session.
  for (const end of [
    () => {
      s.onAgentEvent(ev(runId, 'answer', { text: 'The page said: Session not found. I could not finish.' }));
      s.onAgentEvent(ev(runId, 'done', { exitCode: 1 }));
    },
    () => {
      s.onAgentEvent(ev(runId, 'error', { text: 'session not found' }));
      s.onAgentEvent(ev(runId, 'done', { exitCode: 1 }));
    },
    () => {
      s.onAgentEvent(ev(runId, 'log', { text: '• Error Session not found: tab-7' }));
      s.onAgentEvent(ev(runId, 'done', { exitCode: 1 }));
    },
    () => {
      s.onAgentEvent(ev(runId, 'log', { text: 'Error: Session sess-A: file report.pdf not found' }));
      s.onAgentEvent(ev(runId, 'done', { exitCode: 1 }));
    },
    () => {
      s.onAgentEvent(ev(runId, 'log', { text: 'Error: REPL session not found' }));
      s.onAgentEvent(ev(runId, 'done', { exitCode: 1 }));
    },
    () => {
      s.onAgentEvent(ev(runId, 'log', { text: 'Error: Session not found' }));
      s.onAgentEvent(ev(runId, 'log', { text: '• Tool call: browser.open' }));
      s.onAgentEvent(ev(runId, 'done', { exitCode: 1 }));
    },
  ]) {
    c.advance(5 * 60_000);
    runId = s.summary(s.get(r.id)!).runningRunId!;
    end();
    assert.equal(s.get(r.id)!.lastSessionId, 'sess-A', 'kept: not the resume failing on a missing session');
    // A good run in between, so repeated failures do not pause the routine.
    c.advance(5 * 60_000);
    s.onAgentEvent(ev(s.summary(s.get(r.id)!).runningRunId!, 'done', { exitCode: 0 }));
  }
  // The session is gone: the next run starts a new one.
  c.advance(5 * 60_000);
  runId = s.summary(s.get(r.id)!).runningRunId!;
  s.onAgentEvent(ev(runId, 'log', { text: 'Error: Session not found: sess-A' }));
  s.onAgentEvent(ev(runId, 'done', { exitCode: 1 }));
  assert.equal(s.get(r.id)!.lastSessionId, undefined);
});

test('B-066 on start, a run due within the lateness allowance runs; an older one is missed', (t) => {
  const due = Date.parse('2026-12-05T08:00:00Z');
  const store = new RoutineStore(null);
  const mk = (id: string, schedule: RoutineDraft['schedule'], nextRunAt: string): Routine => ({
    ...every5,
    id,
    name: id,
    schedule,
    enabled: true,
    anchorAt: '2026-12-01T08:00:00.000Z',
    nextRunAt,
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-01T08:00:00.000Z',
    runs: [],
  });
  store.put(mk('once', { kind: 'once', at: '2026-12-05T09:00' }, new Date(due).toISOString()));
  store.put(mk('daily', { kind: 'daily', time: '09:00' }, new Date(due).toISOString()));
  store.put(mk('hourly', { kind: 'every', minutes: 60 }, new Date(due - 3 * 60 * 60_000).toISOString()));
  const c = clock(due + 2_000); // the bridge comes back 2 s after the due time
  const started: string[] = [];
  const s = new RoutineScheduler(store, { start: (r) => (started.push(r.id), `run-${r.id}`), now: () => c.now, setTimer: c.setTimer, clearTimer: c.clearTimer });
  t.after(() => s.stop());
  s.start();
  c.advance(0);
  assert.deepEqual(started.sort(), ['daily', 'once'], 'the runs due 2 s ago start');
  assert.deepEqual(s.runs('once').map((x) => x.status), ['running']);
  assert.deepEqual(s.runs('daily').map((x) => x.status), ['running']);
  assert.equal(s.get('once')!.enabled, false, 'a one-off runs once and switches off');
  assert.ok(Date.parse(s.get('daily')!.nextRunAt!) > c.now);
  // Due 3 h ago, beyond the 30 min allowance of an hourly routine: missed, as before.
  assert.deepEqual(s.runs('hourly').map((x) => x.status), ['missed']);
  assert.ok(Date.parse(s.get('hourly')!.nextRunAt!) > c.now);
});
