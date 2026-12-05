import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describeRrule, formatDateTime, type AsideRoutineSummary, type ModelRef, type RoutineRun, type RoutineRunStatus } from '@aside-tether/protocol';

type Row = Record<string, unknown>;

const RUN_LIMIT = 50;

/**
 * Aside's own routines, read-only from its `state.db`. Two schemas exist (`routines`, older, and
 * `routines_v1`); each is read with `SELECT *` and mapped by column name, so a missing table or
 * column hides only what it would have given. Never writes: the database is opened read-only.
 */
export class AsideRoutines {
  private path: string;
  private db: DatabaseSync | null = null;
  private closed = false;

  constructor(asideHome: string) {
    this.path = join(asideHome, 'state.db');
  }

  private open(): DatabaseSync | null {
    if (this.closed || !existsSync(this.path)) return null;
    try {
      return (this.db ??= new DatabaseSync(this.path, { readOnly: true }));
    } catch {
      return null;
    }
  }

  /** Every routine of both tables, newest first. Never throws: an unreadable table gives nothing. */
  list(): AsideRoutineSummary[] {
    const db = this.open();
    if (!db) return [];
    const out: (AsideRoutineSummary & { createdAtMs?: number })[] = [];
    for (const table of ['routines_v1', 'routines']) {
      for (const row of rows(db, `SELECT * FROM ${table}`)) {
        const r = mapRoutine(row);
        if (r && !out.some((x) => x.id === r.id)) out.push({ ...r, ...this.liveInfo(db, r.id) });
      }
    }
    return out.sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0)).map(({ createdAtMs: _, ...r }) => r);
  }

  get(id: string): AsideRoutineSummary | null {
    return this.list().find((r) => r.id === id) ?? null;
  }

  /** Runs of a routine: Aside sessions with that `routine_id`, newest first. */
  runs(id: string): RoutineRun[] {
    const db = this.open();
    if (!db) return [];
    return rows(db, 'SELECT * FROM sessions WHERE routine_id = ? ORDER BY created_at DESC LIMIT ?', id, RUN_LIMIT).map(mapRun);
  }

  /** Which of these sessions were started by an Aside routine (`routine_id`): session id → the routine's id and name. */
  routinesOf(sessionIds: string[]): Map<string, { id: string; name: string }> {
    const out = new Map<string, { id: string; name: string }>();
    const db = this.open();
    if (!db || !sessionIds.length) return out;
    const marks = sessionIds.map(() => '?').join(',');
    const hits = rows(db, `SELECT id, routine_id FROM sessions WHERE routine_id IS NOT NULL AND id IN (${marks})`, ...sessionIds);
    if (!hits.length) return out;
    const names = new Map<string, string>();
    for (const table of ['routines_v1', 'routines']) for (const row of rows(db, `SELECT * FROM ${table}`)) {
      const r = mapRoutine(row);
      if (r && !names.has(r.id)) names.set(r.id, r.name);
    }
    for (const h of hits) {
      const rid = String(h.routine_id);
      out.set(String(h.id), { id: rid, name: names.get(rid) ?? 'Routine' });
    }
    return out;
  }

  close(): void {
    this.closed = true;
    this.db?.close();
    this.db = null;
  }

  private liveInfo(db: DatabaseSync, id: string): Pick<AsideRoutineSummary, 'lastRun' | 'runningSessionId'> {
    const last = rows(db, 'SELECT * FROM sessions WHERE routine_id = ? ORDER BY created_at DESC LIMIT 1', id)[0];
    const run = last ? mapRun(last) : null;
    return { lastRun: run, runningSessionId: run?.status === 'running' ? (run.sessionId ?? null) : null };
  }
}

function rows(db: DatabaseSync, sql: string, ...params: (string | number)[]): Row[] {
  try {
    return db.prepare(sql).all(...params) as Row[];
  } catch {
    return [];
  }
}

/** Both schemas to one shape (plus the creation time for sorting). */
export function mapRoutine(r: Row): (AsideRoutineSummary & { createdAtMs?: number }) | null {
  const id = str(r.id);
  if (!id) return null;
  const rrule = str(r.rrule) ?? null;
  const runAt = toMs(r.run_at);
  const scheduleText = rrule ? describeRrule(rrule) : runAt ? `Once · ${formatDateTime(new Date(runAt))}` : null;
  const sessionConfig = json<{ model?: ModelRef }>(r.session_config);
  const modelRaw = json<ModelRef>(r.model) ?? sessionConfig?.model;
  const binding = json<{ profileId?: string }>(r.browser_binding);
  const meta = json<{ origin?: { sessionId?: string } }>(r.metadata);
  const status = str(r.state) ?? str(r.status) ?? (r.deleted_at ? 'deleted' : 'active');
  const next = toMs(r.next_run_at);
  const created = toMs(r.created_at);
  const origin = str(r.created_by_session_id) ?? str(r.parent_session_id) ?? str(meta?.origin?.sessionId);
  return {
    source: 'aside',
    id,
    name: str(r.name) ?? 'Untitled routine',
    prompt: str(r.prompt) ?? '',
    status: r.deleted_at && status !== 'deleted' ? 'deleted' : status,
    scheduleText,
    rrule,
    nextRunAt: next ? new Date(next).toISOString() : null,
    ...(binding?.profileId ? { profileId: binding.profileId } : {}),
    ...(modelRaw?.provider && modelRaw.modelId ? { model: { provider: modelRaw.provider, modelId: modelRaw.modelId, ...(modelRaw.thinkingLevel ? { thinkingLevel: modelRaw.thinkingLevel } : {}) } } : {}),
    ...(origin ? { originSessionId: origin } : {}),
    lastRun: null,
    runningSessionId: null,
    ...(created ? { createdAtMs: created } : {}),
  };
}

const RUN_STATUS: Record<string, RoutineRunStatus> = {
  running: 'running',
  suspended: 'running',
  idle: 'ok',
  completed: 'ok',
  aborted: 'stopped',
  interrupted: 'stopped',
  error: 'failed',
  failed: 'failed',
};

export function mapRun(s: Row): RoutineRun {
  const id = str(s.id) ?? '';
  const started = toMs(s.created_at);
  const updated = toMs(s.updated_at);
  const status = RUN_STATUS[str(s.status) ?? ''] ?? 'ok';
  return {
    id,
    startedAt: new Date(started ?? 0).toISOString(),
    ...(status !== 'running' && updated ? { endedAt: new Date(updated).toISOString() } : {}),
    status,
    sessionId: id,
    ...(str(s.title) ? { summary: str(s.title)!.slice(0, 200) } : {}),
  };
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

/** Aside stores seconds; accept milliseconds and ISO text too. */
function toMs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v > 1e12 ? v : v * 1000;
  if (typeof v === 'bigint') return toMs(Number(v));
  if (typeof v === 'string' && v) {
    const n = Number(v);
    if (Number.isFinite(n)) return toMs(n);
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : undefined;
  }
  return undefined;
}

function json<T>(v: unknown): T | null {
  if (typeof v !== 'string' || !v) return null;
  try {
    const x = JSON.parse(v) as unknown;
    return x && typeof x === 'object' ? (x as T) : null;
  } catch {
    return null;
  }
}
