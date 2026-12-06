import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { describe, nextRun, scheduleError, type AgentEvent, type RoutineDraft, type RoutineRun, type RoutineSchedule, type RoutineSummary } from '@aside-tether/protocol';
import { OptionError, validateRunOptions } from '../agent/prompt.ts';
import { SUMMARY_MAX, type Routine, type RoutineStore } from './store.ts';

/** The timer is re-armed at least this often, so a sleeping Mac or a clock jump never delays a run by more. */
export const REARM_MS = 60_000;
/** A routine's run is stopped (and recorded `failed`, "timed out") after this long: a hung CLI child must not hold the routine forever. */
export const RUN_MAX_MS = 2 * 60 * 60_000;
/** A run found due this much later than planned (a Mac that slept) is `missed`, not run late: at least this, or half the interval. */
export const LATE_MIN_MS = 5 * 60_000;
/** This many scheduled runs failing in a row switch the routine off, with the last reason on it. */
export const FAIL_LIMIT = 3;
export const NAME_MAX = 80;
export const PROMPT_MAX = 10_000;

export class RoutineError extends Error {
  readonly code: 'bad_request' | 'not_found' | 'agent_failed' | 'conflict';
  constructor(code: 'bad_request' | 'not_found' | 'agent_failed' | 'conflict', message: string) {
    super(message);
    this.code = code;
  }
}

/** `start` throws this when the run must not happen now but is no failure (its session is busy): recorded as `skipped`. */
export class RoutineSkipped extends Error {}

export interface SchedulerDeps {
  /** Start an agent run for the routine (the `agent.run` path); returns its runId, throws when it cannot start. */
  start: (r: Routine) => string;
  /** Stop a live run (by its bridge runId) that outlived `runMaxMs`. */
  stop?: (runId: string) => void;
  runMaxMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: (m: string) => void;
}

/**
 * Validate what the phone sends to `routines.save` and return a clean draft. `now`: a `once` must be
 * in the future, unless it is the `current` schedule of the routine being edited (a past `once` can be renamed). Throws RoutineError('bad_request').
 */
export function validateDraft(p: unknown, now: Date, current?: RoutineSchedule): RoutineDraft {
  if (!p || typeof p !== 'object') throw new RoutineError('bad_request', 'routine expected');
  const v = p as Record<string, unknown>;
  const name = typeof v.name === 'string' ? v.name.trim() : '';
  if (!name || name.length > NAME_MAX) throw new RoutineError('bad_request', `name must be 1–${NAME_MAX} characters`);
  const prompt = typeof v.prompt === 'string' ? v.prompt.trim() : '';
  if (!prompt || prompt.length > PROMPT_MAX) throw new RoutineError('bad_request', `prompt must be 1–${PROMPT_MAX} characters`);
  const shape = scheduleError(v.schedule);
  const err = shape ?? (current && JSON.stringify(normalizeSchedule(v.schedule as RoutineSchedule)) === JSON.stringify(current) ? null : scheduleError(v.schedule, now));
  if (err) throw new RoutineError('bad_request', `schedule: ${err}`);
  const opt = (k: string) => (v[k] === undefined || v[k] === null || v[k] === '' ? undefined : v[k]);
  const run = { profileId: opt('profileId'), model: opt('model'), effort: opt('effort'), speed: opt('speed') } as Record<string, unknown>;
  for (const [k, x] of Object.entries(run)) if (x !== undefined && typeof x !== 'string') throw new RoutineError('bad_request', `${k} must be a string`);
  try {
    validateRunOptions(run as { profileId?: string; model?: string; effort?: string; speed?: string });
  } catch (e) {
    throw new RoutineError('bad_request', (e as OptionError).message);
  }
  if (v.continueSession !== undefined && typeof v.continueSession !== 'boolean') throw new RoutineError('bad_request', 'continueSession must be a boolean');
  const schedule = normalizeSchedule(v.schedule as RoutineSchedule);
  return {
    name,
    prompt,
    schedule,
    ...(run.profileId ? { profileId: run.profileId as string } : {}),
    ...(run.model ? { model: run.model as string } : {}),
    ...(run.effort ? { effort: run.effort as string } : {}),
    ...(run.speed ? { speed: run.speed as 'default' | 'fast' } : {}),
    ...(v.continueSession ? { continueSession: true } : {}),
  };
}

function normalizeSchedule(s: RoutineSchedule): RoutineSchedule {
  return s.kind === 'once' ? { kind: 'once', at: s.at } : s.kind === 'every' ? { kind: 'every', minutes: s.minutes } : s.kind === 'daily' ? { kind: 'daily', time: s.time } : { kind: 'weekly', days: [...s.days].sort((a, b) => a - b), time: s.time };
}

/**
 * The CLI's reason in a stderr line, or undefined: Aside prints failures as `• Error <message>` (or
 * `Error: <message>`) among its tool-call lines. A plain line that merely starts with the word does not count.
 */
export function errorReason(line: string | undefined): string | undefined {
  // eslint-disable-next-line no-control-regex
  const t = line?.replace(/\u001b\[[0-9;]*m/g, '').trim();
  const m = t && /^(?:[•·*>–—-]\s*error\b\s*[:\-]?|error\s*:)\s*(\S.*)$/i.exec(t);
  return m ? excerpt(m[1]) : undefined;
}

/**
 * The CLI's own failure headline in a stderr line, or undefined: when a command fails, Aside prints
 * `Error: <Message>` (NO_COLOR) as its last line and exits. A tool call's `• Error …` line is not one.
 */
export function cliError(line: string | undefined): string | undefined {
  // eslint-disable-next-line no-control-regex
  const t = line?.replace(/\u001b\[[0-9;]*m/g, '').trim();
  const m = t && /^Error:\s*(\S.*)$/.exec(t);
  return m ? m[1] : undefined;
}

/** The CLI's headline says the session to resume is missing (`Session not found` / `Session not found: <id>`). */
export function sessionGone(headline: string | undefined): boolean {
  return !!headline && /^session not found(?:\s*[:.].*)?$/i.test(headline.trim());
}

/** First 200 characters of an answer, whitespace collapsed. */
export function excerpt(text: string | undefined): string | undefined {
  const t = text?.replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, SUMMARY_MAX) : undefined;
}

/**
 * Fires Tether routines. One timer, to the earliest next run, re-armed at least every minute. A due
 * routine whose last run still goes gets a `skipped` row (consecutive skips share one row); a run that
 * outlives `runMaxMs` is stopped and recorded `failed`; a run found due long after its time (the Mac
 * slept) is one `missed` row, not run late. On start, a run that fell due while the
 * bridge was off runs at once if it is within that same lateness, else gets one `missed` row. A `once` routine switches itself off after
 * its run. Emits `changed` whenever a routine or run changes.
 */
export class RoutineScheduler extends EventEmitter<{ changed: [] }> {
  private store: RoutineStore;
  private deps: Required<Omit<SchedulerDeps, 'start' | 'stop'>> & Pick<SchedulerDeps, 'start' | 'stop'>;
  private timer: unknown = null;
  private running = false;
  /** Live bridge runs → the routine and run row they belong to. */
  private live = new Map<string, { routineId: string; rowId: string; resumed: boolean; manual: boolean; reason?: string; cliError?: string }>();

  constructor(store: RoutineStore, deps: SchedulerDeps) {
    super();
    this.store = store;
    this.deps = {
      start: deps.start,
      stop: deps.stop,
      runMaxMs: deps.runMaxMs ?? RUN_MAX_MS,
      now: deps.now ?? Date.now,
      setTimer: deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms).unref()),
      clearTimer: deps.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout)),
      log: deps.log ?? (() => {}),
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const now = this.deps.now();
    const iso = new Date(now).toISOString();
    let changed = false;
    for (const r of this.store.list()) {
      for (const run of r.runs) {
        if (run.status !== 'running') continue;
        // Left by a bridge that died mid-run: its CLI child is gone, so its outcome is unknown here.
        run.status = 'failed';
        run.endedAt ??= iso;
        run.summary ??= 'The bridge stopped during this run.';
        delete run.runId;
        changed = true;
      }
      if (!r.enabled) continue;
      const due = r.nextRunAt ? Date.parse(r.nextRunAt) : NaN;
      // A run due within the lateness tick() allows (a short restart) is left for the first tick,
      // which starts it at once; only an older one is missed (B-066).
      if (Number.isFinite(due) && due <= now) {
        if (now - due <= this.lateMs(r, due)) continue;
        this.store.addRun(r, { id: randomUUID(), startedAt: r.nextRunAt!, status: 'missed' });
        this.advance(r, now);
        changed = true;
      } else if (!r.nextRunAt) {
        this.advance(r, now);
        changed = true;
      }
    }
    if (changed) this.commit();
    this.arm();
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = null;
  }

  summaries(): RoutineSummary[] {
    return [...this.store.list()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((r) => this.summary(r));
  }

  get(id: string): Routine | undefined {
    return this.store.get(id);
  }

  summary(r: Routine): RoutineSummary {
    const live = [...r.runs].reverse().find((x) => x.status === 'running');
    const last = [...r.runs].reverse().find((x) => x.status !== 'skipped') ?? null;
    return {
      source: 'tether',
      id: r.id,
      name: r.name,
      prompt: r.prompt,
      schedule: r.schedule,
      ...(r.profileId ? { profileId: r.profileId } : {}),
      ...(r.model ? { model: r.model } : {}),
      ...(r.effort ? { effort: r.effort } : {}),
      ...(r.speed ? { speed: r.speed } : {}),
      ...(r.continueSession ? { continueSession: true } : {}),
      ...(r.pausedReason ? { pausedReason: r.pausedReason } : {}),
      enabled: r.enabled,
      scheduleText: describe(r.schedule),
      nextRunAt: r.enabled ? r.nextRunAt : null,
      lastRun: last,
      runningRunId: live?.runId ?? null,
      runningSessionId: live?.sessionId ?? null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  /** Session id → routine, for the Sessions list's "Routine · name" chip (every session a run or a resume ever used). */
  sessionRoutines(): Map<string, { id: string; name: string }> {
    const out = new Map<string, { id: string; name: string }>();
    for (const r of this.store.list()) {
      const ref = { id: r.id, name: r.name };
      if (r.lastSessionId) out.set(r.lastSessionId, ref);
      for (const run of r.runs) if (run.sessionId) out.set(run.sessionId, ref);
    }
    return out;
  }

  /** Runs newest first. */
  runs(id: string): RoutineRun[] {
    return [...(this.store.get(id)?.runs ?? [])].reverse();
  }

  /** Create (no id) or replace. A new routine starts switched on; a new schedule restarts the `every` grid. */
  save(draft: RoutineDraft, id?: string, expectedUpdatedAt?: string): Routine {
    const now = this.deps.now();
    const old = id ? this.store.get(id) : undefined;
    if (id && !old) throw new RoutineError('not_found', 'no such routine');
    if (old && expectedUpdatedAt !== undefined && expectedUpdatedAt !== old.updatedAt) throw new RoutineError('conflict', 'This routine was changed on another device. Review it and save again.');
    // Strictly after the version being replaced, so two saves in one millisecond are still told apart.
    const iso = new Date(old && Date.parse(old.updatedAt) >= now ? Date.parse(old.updatedAt) + 1 : now).toISOString();
    const scheduleChanged = !old || JSON.stringify(old.schedule) !== JSON.stringify(draft.schedule);
    // A `once` that already ran (off) and gets a new time is meant to run again.
    const enabled = old ? old.enabled || (scheduleChanged && draft.schedule.kind === 'once') : true;
    const reenabled = !!old && !old.enabled && enabled;
    const r: Routine = {
      ...draft,
      id: old?.id ?? randomUUID(),
      enabled,
      ...(old?.failStreak && !reenabled ? { failStreak: old.failStreak } : {}),
      ...(old?.pausedReason && !reenabled ? { pausedReason: old.pausedReason } : {}),
      ...(old?.lastSessionId ? { lastSessionId: old.lastSessionId } : {}),
      anchorAt: scheduleChanged || !old ? iso : old.anchorAt,
      nextRunAt: null,
      createdAt: old?.createdAt ?? iso,
      updatedAt: iso,
      runs: old?.runs ?? [],
    };
    // A run already due (the timer has not fired yet) still happens once, with this version: recomputing
    // from now would skip it without a row.
    const due = old && !scheduleChanged && old.enabled && enabled && old.nextRunAt ? Date.parse(old.nextRunAt) : NaN;
    r.nextRunAt = enabled ? (Number.isFinite(due) && due <= now ? old!.nextRunAt : this.next(r, now)) : null;
    if (!r.nextRunAt) r.enabled = false; // a `once` left in the past stays off
    this.store.put(r);
    this.commit();
    return r;
  }

  /** Delete the routine and stop its live run: a session must not keep going with no routine left to stop it from. */
  delete(id: string): void {
    const r = this.store.get(id);
    if (!r) throw new RoutineError('not_found', 'no such routine');
    for (const row of r.runs) {
      if (row.status !== 'running' || !row.runId || !this.live.has(row.runId)) continue;
      this.live.delete(row.runId); // its `done` finds no routine and is dropped
      try {
        this.deps.stop?.(row.runId);
      } catch (e) {
        this.deps.log(`routine "${r.name}": could not stop the run: ${(e as Error).message}`);
      }
    }
    this.store.delete(id);
    this.commit();
  }

  toggle(id: string, enabled: boolean): Routine {
    const r = this.store.get(id);
    if (!r) throw new RoutineError('not_found', 'no such routine');
    if (r.enabled === enabled) return r;
    const now = this.deps.now();
    if (enabled) {
      const anchorAt = new Date(now).toISOString();
      const next = this.next({ ...r, anchorAt }, now);
      if (!next) throw new RoutineError('bad_request', 'This time has passed. Edit the routine to pick a new one.');
      r.anchorAt = anchorAt;
      r.nextRunAt = next;
      delete r.pausedReason;
      delete r.failStreak;
    } else r.nextRunAt = null;
    r.enabled = enabled;
    this.commit();
    return r;
  }

  /** Run now, outside the schedule (the schedule is unchanged). */
  runNow(id: string): string {
    const r = this.store.get(id);
    if (!r) throw new RoutineError('not_found', 'no such routine');
    if (this.liveRow(r)) throw new RoutineError('agent_failed', 'This routine is already running.');
    const run = this.launch(r, this.deps.now(), true);
    this.commit();
    if (run.status === 'failed' || run.status === 'skipped') throw new RoutineError('agent_failed', run.summary ?? 'could not start the run');
    return run.runId!;
  }

  /** Follow the bridge's agent events for runs this scheduler started. */
  onAgentEvent(ev: AgentEvent): void {
    const ref = this.live.get(ev.runId);
    if (!ref) return;
    const r = this.store.get(ref.routineId);
    const row = r?.runs.find((x) => x.id === ref.rowId);
    if (!r || !row) {
      if (ev.kind === 'done') this.live.delete(ev.runId);
      return;
    }
    switch (ev.kind) {
      case 'session':
        if (!ev.sessionId) return;
        row.sessionId = ev.sessionId;
        r.lastSessionId = ev.sessionId;
        this.commit();
        return;
      case 'answer':
        row.summary = excerpt(ev.text) ?? row.summary;
        return;
      case 'error':
        if (!row.summary) row.summary = excerpt(ev.text);
        return;
      case 'log': {
        // The CLI's own reason for a failure is on stderr, among the tool-call lines: keep the last one.
        const reason = errorReason(ev.text);
        if (reason) ref.reason = reason;
        // Only while it is the last stderr line: the CLI exits right after its headline.
        ref.cliError = cliError(ev.text);
        return;
      }
      case 'done':
        this.live.delete(ev.runId);
        row.status = ev.stopped ? 'stopped' : ev.exitCode === 0 ? 'ok' : 'failed';
        row.endedAt = new Date(this.deps.now()).toISOString();
        if (row.status === 'failed') row.summary = ref.reason ?? row.summary ?? `The run ended with exit code ${ev.exitCode ?? '?'}.`;
        this.outcome(r, row.status, ref.manual, row.summary);
        if (ev.sessionId && !row.sessionId) row.sessionId = ev.sessionId;
        // The resume itself failed on a missing session (the CLI's headline, not answer text): next time
        // starts a new one instead of failing forever. Any other failure (a turn error, a time-out, an
        // answer that mentions a missing session) keeps it for the next run (B-067).
        if (row.status === 'failed' && ref.resumed && sessionGone(ref.cliError)) delete r.lastSessionId;
        delete row.runId;
        this.commit();
        return;
    }
  }

  private liveRow(r: Routine): RoutineRun | undefined {
    return r.runs.find((x) => x.status === 'running' && x.runId && this.live.has(x.runId));
  }

  /**
   * What a finished run means for the routine's failure streak. Scheduled failures count and the
   * third in a row switches the routine off with the reason; an ok run (also a manual one) or a Stop
   * of a scheduled run starts the count again; a manual failure is the user's own try and not counted.
   */
  private outcome(r: Routine, status: RoutineRun['status'], manual: boolean, reason: string | undefined): void {
    if (status === 'failed') {
      if (manual) return;
      r.failStreak = (r.failStreak ?? 0) + 1;
      if (r.failStreak >= FAIL_LIMIT && r.enabled) {
        r.enabled = false;
        r.nextRunAt = null;
        r.pausedReason = `Paused after ${FAIL_LIMIT} failed runs: ${reason ?? 'the run failed'}`;
        this.deps.log(`routine "${r.name}": ${r.pausedReason}`);
      }
    } else if (status === 'ok' || !manual) delete r.failStreak;
  }

  private launch(r: Routine, now: number, manual = false): RoutineRun {
    const row: RoutineRun = { id: randomUUID(), startedAt: new Date(now).toISOString(), status: 'running' };
    const resume = r.continueSession ? r.lastSessionId : undefined;
    try {
      row.runId = this.deps.start(r);
      this.live.set(row.runId, { routineId: r.id, rowId: row.id, resumed: !!resume, manual });
      // A resumed run emits no `session` event: the row is tappable from the start.
      if (resume) row.sessionId = resume;
    } catch (e) {
      if (e instanceof RoutineSkipped) {
        // A tap on Run now is answered with a message; only the schedule leaves a Skipped row.
        if (manual) throw new RoutineError('agent_failed', `"${r.name}" can't run now: ${e.message}.`);
        return this.skip(r, now, e.message);
      }
      row.status = 'failed';
      row.endedAt = row.startedAt;
      row.summary = excerpt((e as Error).message) ?? 'could not start the run';
      this.outcome(r, 'failed', manual, row.summary);
      this.deps.log(`routine "${r.name}": run did not start: ${(e as Error).message}`);
    }
    this.store.addRun(r, row);
    return row;
  }

  /** A skipped fire: consecutive skips are one row (count, first start, last time), so they never push real runs out of the history. */
  private skip(r: Routine, now: number, why: string): RoutineRun {
    const iso = new Date(now).toISOString();
    const last = r.runs[r.runs.length - 1];
    if (last?.status === 'skipped') {
      last.count = (last.count ?? 1) + 1;
      last.endedAt = iso;
      last.summary = why;
      return last;
    }
    const row: RoutineRun = { id: randomUUID(), startedAt: iso, endedAt: iso, status: 'skipped', summary: why, count: 1 };
    this.store.addRun(r, row);
    return row;
  }

  /** Stop and close runs that outlived the maximum. */
  private expire(now: number): boolean {
    let changed = false;
    for (const r of this.store.list()) {
      for (const row of r.runs) {
        if (row.status !== 'running' || !row.runId || !this.live.has(row.runId) || now - Date.parse(row.startedAt) < this.deps.runMaxMs) continue;
        const runId = row.runId;
        const manual = this.live.get(runId)?.manual ?? false;
        this.live.delete(runId); // its `done` (stopped) must not overwrite the reason
        try {
          this.deps.stop?.(runId);
        } catch (e) {
          this.deps.log(`routine "${r.name}": could not stop the run: ${(e as Error).message}`);
        }
        row.status = 'failed';
        row.endedAt = new Date(now).toISOString();
        row.summary = `Timed out after ${Math.round(this.deps.runMaxMs / 60_000)} min and was stopped.`;
        this.outcome(r, 'failed', manual, row.summary);
        delete row.runId;
        changed = true;
      }
    }
    return changed;
  }

  /** How late a due run may still start: a timer that drifted is fine, a Mac that slept for hours is not. */
  private lateMs(r: Routine, due: number): number {
    const after = this.next(r, due);
    const interval = after ? Date.parse(after) - due : 0;
    return Math.max(LATE_MIN_MS, interval / 2);
  }

  private tick(): void {
    this.timer = null;
    if (!this.running) return;
    const now = this.deps.now();
    let changed = this.expire(now);
    for (const r of this.store.list()) {
      if (!r.enabled || !r.nextRunAt || Date.parse(r.nextRunAt) > now) continue;
      if (now - Date.parse(r.nextRunAt) > this.lateMs(r, Date.parse(r.nextRunAt))) this.store.addRun(r, { id: randomUUID(), startedAt: r.nextRunAt, status: 'missed' });
      else if (this.liveRow(r)) this.skip(r, now, 'previous run still going');
      else this.launch(r, now);
      this.advance(r, now);
      changed = true;
    }
    if (changed) this.commit();
    else this.arm();
  }

  /** After a fire (or a miss): the next run, or off for a `once`. */
  private advance(r: Routine, now: number): void {
    if (!r.enabled) {
      r.nextRunAt = null; // switched off by this very run (three failures in a row)
      return;
    }
    r.nextRunAt = r.schedule.kind === 'once' ? null : this.next(r, now);
    if (!r.nextRunAt) r.enabled = false;
  }

  private next(r: Routine, now: number): string | null {
    try {
      const d = nextRun(r.schedule, new Date(now), new Date(r.anchorAt));
      return d && Number.isFinite(d.getTime()) ? d.toISOString() : null;
    } catch {
      return null;
    }
  }

  private arm(): void {
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = null;
    if (!this.running) return;
    let earliest = Infinity;
    for (const r of this.store.list()) {
      for (const row of r.runs) if (row.status === 'running' && row.runId) earliest = Math.min(earliest, Date.parse(row.startedAt) + this.deps.runMaxMs);
      if (!r.enabled || !r.nextRunAt) continue;
      earliest = Math.min(earliest, Date.parse(r.nextRunAt));
    }
    if (!Number.isFinite(earliest)) return;
    const delay = Math.max(0, Math.min(REARM_MS, earliest - this.deps.now()));
    this.timer = this.deps.setTimer(() => this.tick(), delay);
  }

  private commit(): void {
    try {
      this.store.save();
    } catch (e) {
      this.deps.log(`routines: could not save (${(e as Error).message})`);
    }
    this.changed();
  }

  private changed(): void {
    this.arm();
    this.emit('changed');
  }
}
