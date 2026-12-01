import { sessionBadge, type RunState } from './agent-events.ts';

/**
 * "Stopping…" feedback for Stop buttons. A Stop press is pending from the tap until the bridge
 * confirms it: the `agent.stop` reply came back and the run is no longer running (its `done`
 * arrived, or the session left `agent.state.runningSessionIds`). A failed request clears it at once
 * (the error is shown and the button is usable again). Keys are whatever the Stop targets (a
 * session id, or a run id before the session id is known).
 */
export interface PendingStop {
  /** When the stop was pressed, or when the bridge acknowledged it. */
  at: number;
  /** The `agent.stop` request succeeded. */
  acked: boolean;
}

export type PendingStops = ReadonlyMap<string, PendingStop>;

/**
 * An acknowledged stop whose run still has not ended after this long stops showing "Stopping…", so
 * Stop can be pressed again instead of staying disabled for good.
 */
export const STOP_PENDING_MAX_MS = 10_000;

/** Stop was pressed for `key`. A second press while one is pending changes nothing. */
export function beginStop(m: PendingStops, key: string, now: number): PendingStops {
  if (m.has(key)) return m;
  const next = new Map(m);
  next.set(key, { at: now, acked: false });
  return next;
}

/** The `agent.stop` request for `key` settled. A failure clears the pending state; a late reply for a cleared key is ignored. */
export function settleStop(m: PendingStops, key: string, ok: boolean, now: number): PendingStops {
  const cur = m.get(key);
  if (!cur) return m;
  const next = new Map(m);
  if (ok) next.set(key, { at: now, acked: true });
  else next.delete(key);
  return next;
}

/** Whether the Stop button for `key` shows "Stopping…" (disabled) now. */
export function isStopping(m: PendingStops, key: string | null | undefined, running: boolean, now: number): boolean {
  if (!key || !running) return false;
  const cur = m.get(key);
  if (!cur) return false;
  return !(cur.acked && now - cur.at >= STOP_PENDING_MAX_MS);
}

/**
 * Drop entries that are done: the key no longer runs (the stop took effect, or the run ended on its
 * own), or an acknowledged stop outlived `STOP_PENDING_MAX_MS`. Returns `m` itself when nothing changed.
 */
export function pruneStops(m: PendingStops, running: (key: string) => boolean, now: number): PendingStops {
  let next: Map<string, PendingStop> | null = null;
  for (const [key, cur] of m) {
    if (running(key) && isStopping(m, key, true, now)) continue;
    next ??= new Map(m);
    next.delete(key);
  }
  return next ?? m;
}

/** Milliseconds until the next acknowledged entry expires, or null when none can. */
export function nextStopExpiry(m: PendingStops, now: number): number | null {
  let min: number | null = null;
  for (const cur of m.values()) {
    if (!cur.acked) continue;
    const left = Math.max(0, cur.at + STOP_PENDING_MAX_MS - now);
    if (min === null || left < min) min = left;
  }
  return min;
}

/** A Sessions-list card offers Stop exactly when it shows the live dot (see `sessionBadge`). */
export function cardShowsStop(s: { id: string; status: string }, state: RunState | null, localRunning: ReadonlySet<string>): boolean {
  return sessionBadge(s, state, localRunning).live;
}

/**
 * A Stop press marks its live runs as stopped by this phone at once (see `runOutcome`), so their end
 * reads "Stopped." even on a bridge that sends no `stopped` flag. `stopReply` is the settled
 * `agent.stop` request: `undefined` when it was rejected or failed. Then the marks this press added
 * are taken back (the run goes on, and a later crash must read as failed); a mark that was already
 * there, from an earlier Stop, stays. `apply` is the state setter, called with an updater.
 */
export function trackUserStop(
  apply: (update: (s: ReadonlySet<string>) => ReadonlySet<string>) => void,
  runIds: readonly string[],
  stopReply: Promise<unknown>,
): Promise<void> {
  // Worked out inside the updater (it sees the current set) and read only by the rollback updater, which always runs after it.
  let added: string[] = [];
  apply((s) => {
    added = runIds.filter((id) => !s.has(id));
    return new Set([...s, ...added]);
  });
  return stopReply.then((ok) => {
    if (ok === undefined) apply((s) => new Set([...s].filter((id) => !added.includes(id))));
  });
}
