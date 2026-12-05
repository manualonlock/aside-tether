import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { RoutineDraft, RoutineRun } from '@aside-tether/protocol';

/** Runs kept per routine, newest last in the file. */
export const MAX_RUNS = 50;
export const SUMMARY_MAX = 200;

/** A Tether routine as stored in `<tether home>/routines.json`. */
export interface Routine extends RoutineDraft {
  id: string;
  enabled: boolean;
  /** Session the last run worked in (resumed when `continueSession`). */
  lastSessionId?: string;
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
      this.routines = data.routines.filter(isRoutine).map((r) => ({ ...r, runs: Array.isArray(r.runs) ? r.runs.slice(-MAX_RUNS) : [] }));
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

  /** Insert or replace by id, then save. */
  put(r: Routine): void {
    const i = this.routines.findIndex((x) => x.id === r.id);
    if (i === -1) this.routines.push(r);
    else this.routines[i] = r;
    this.save();
  }

  delete(id: string): boolean {
    const before = this.routines.length;
    this.routines = this.routines.filter((r) => r.id !== id);
    if (this.routines.length === before) return false;
    this.save();
    return true;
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

function isRoutine(r: unknown): r is Routine {
  if (!r || typeof r !== 'object') return false;
  const v = r as Record<string, unknown>;
  return typeof v.id === 'string' && typeof v.name === 'string' && typeof v.prompt === 'string' && !!v.schedule && typeof v.schedule === 'object';
}
