import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { scheduleError, type RoutineDraft, type RoutineRun } from '@aside-tether/protocol';

/** Runs kept per routine, newest last in the file. */
export const MAX_RUNS = 50;
export const SUMMARY_MAX = 200;

/** A Tether routine as stored in `<tether home>/routines.json`. */
export interface Routine extends RoutineDraft {
  id: string;
  enabled: boolean;
  /** Session the last run worked in (resumed when `continueSession`). */
  lastSessionId?: string;
  /** Scheduled runs that failed in a row (manual runs are not counted); 3 pause the routine. Cleared by an ok run or by switching it on. */
  failStreak?: number;
  /** Why the bridge switched the routine off ("Paused after 3 failed runs: ..."); switching it on clears it. */
  pausedReason?: string;
  /** ISO: when the schedule was set or the routine switched on (the `every` grid starts here). */
  anchorAt: string;
  /** ISO: the run the scheduler waits for; null when off or nothing is left. Kept so a restart can tell a missed run. */
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Oldest first, at most MAX_RUNS. */
  runs: RoutineRun[];
}

interface FileShape {
  version: 1;
  routines: Routine[];
}

/**
 * Tether's routines in one JSON file, written atomically (temp file + rename) so a crash mid-write
 * never leaves half a file. `path: null` keeps them in memory only (tests, a bridge without a home).
 * A file that cannot be parsed is set aside as `routines.json.bad` instead of being overwritten.
 */
export class RoutineStore {
  readonly path: string | null;
  private routines: Routine[] = [];

  constructor(path: string | null, log: (m: string) => void = () => {}) {
    this.path = path;
    if (!path || !existsSync(path)) return;
    try {
      const data = JSON.parse(readFileSync(path, 'utf8')) as Partial<FileShape>;
      if (!Array.isArray(data.routines)) throw new Error('no routines array');
      this.routines = data.routines.flatMap((raw) => {
        const r = repair(raw);
        if (!r) log(`routines: dropped an unreadable routine from ${path}`);
        return r ? [r] : [];
      });
    } catch (e) {
      log(`routines: ${path} could not be read (${(e as Error).message}); kept as routines.json.bad, starting empty`);
      try {
        renameSync(path, `${path}.bad`);
      } catch {
        /* the next save overwrites it */
      }
    }
  }

  list(): Routine[] {
    return this.routines;
  }

  get(id: string): Routine | undefined {
    return this.routines.find((r) => r.id === id);
  }

  /** Insert or replace by id. Does not save: the caller commits (and survives a failed write). */
  put(r: Routine): void {
    const i = this.routines.findIndex((x) => x.id === r.id);
    if (i === -1) this.routines.push(r);
    else this.routines[i] = r;
  }

  /** Remove by id (no save, see `put`); false when there was none. */
  delete(id: string): boolean {
    const before = this.routines.length;
    this.routines = this.routines.filter((r) => r.id !== id);
    return this.routines.length !== before;
  }

  /** Append a run (trims to MAX_RUNS) without saving: the caller saves once it is done changing. */
  addRun(r: Routine, run: RoutineRun): void {
    r.runs.push(run);
    if (r.runs.length > MAX_RUNS) r.runs.splice(0, r.runs.length - MAX_RUNS);
  }

  save(): void {
    if (!this.path) return;
    const body: FileShape = { version: 1, routines: this.routines };
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

const validIso = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));

/**
 * A routine read from the file, made safe for the scheduler: dropped when it has no id/name/prompt or a
 * schedule that cannot run; a bad timestamp is repaired (anchor → created time → now, next run → recomputed).
 */
function repair(raw: unknown): Routine | null {
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.id !== 'string' || typeof v.name !== 'string' || typeof v.prompt !== 'string' || scheduleError(v.schedule) !== null) return null;
  const nowIso = new Date().toISOString();
  const createdAt = validIso(v.createdAt) ? v.createdAt : nowIso;
  const r = v as unknown as Routine;
  return {
    ...r,
    enabled: typeof v.enabled === 'boolean' ? v.enabled : true,
    createdAt,
    updatedAt: validIso(v.updatedAt) ? v.updatedAt : createdAt,
    anchorAt: validIso(v.anchorAt) ? v.anchorAt : createdAt,
    nextRunAt: validIso(v.nextRunAt) ? v.nextRunAt : null,
    runs: Array.isArray(v.runs) ? (v.runs as RoutineRun[]).filter((x) => x && typeof x === 'object' && typeof (x as RoutineRun).id === 'string').slice(-MAX_RUNS) : [],
  };
}
