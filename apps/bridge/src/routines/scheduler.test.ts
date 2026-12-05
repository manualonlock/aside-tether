import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AgentEvent, RoutineDraft } from '@aside-tether/protocol';
import { REARM_MS, RoutineError, RoutineScheduler, validateDraft } from './scheduler.ts';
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

function setup(t: TestContext, opts: { path?: string | null; start?: number } = {}) {
  const c = clock(opts.start ?? Date.parse('2026-12-05T10:00:00Z'));
  const started: Routine[] = [];
  let n = 0;
  const store = new RoutineStore(opts.path ?? null);
  const s = new RoutineScheduler(store, {
    start: (r) => {
      started.push(r);
      return `run-${++n}`;
    },
    now: () => c.now,
    setTimer: c.setTimer,
    clearTimer: c.clearTimer,
  });
  t.after(() => s.stop());
  return { c, s, store, started };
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
