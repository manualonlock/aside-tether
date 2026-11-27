import type { AgentEvent, PendingApproval } from '@aside-tether/protocol';

const EVENT_LIMIT = 1000;

export function appendAgentEvent(events: AgentEvent[], event: AgentEvent): AgentEvent[] {
  if (events.some((e) => e.runId === event.runId && e.seq === event.seq)) return events;
  const next = [...events, event];
  let excess = next.length - EVENT_LIMIT;
  if (excess <= 0) return next;

  const finished = new Set<string>();
  const startedCount = new Map<string, number>();
  const nonStartedCount = new Map<string, number>();
  for (const e of next) {
    if (e.kind === 'done') finished.add(e.runId);
    if (e.kind === 'started') startedCount.set(e.runId, (startedCount.get(e.runId) ?? 0) + 1);
    else nonStartedCount.set(e.runId, (nonStartedCount.get(e.runId) ?? 0) + 1);
  }

  // Keep a run's `started` (prompt and caption) while any later event of that run remains in the
  // buffer, including after `done`. Once a finished run's last later event rolls out, drop its
  // `started` too so it never resurrects without `done`.
  const dropIndex = new Set<number>();
  const dropStartedOf = new Set<string>();
  const lastIndex = next.length - 1;
  for (let i = 0; i < lastIndex && excess > 0; i++) {
    const e = next[i]!;
    if (e.kind === 'started') continue;
    dropIndex.add(i);
    excess--;
    const left = (nonStartedCount.get(e.runId) ?? 0) - 1;
    nonStartedCount.set(e.runId, left);
    if (left === 0 && finished.has(e.runId)) {
      dropStartedOf.add(e.runId);
      excess -= startedCount.get(e.runId) ?? 0;
    }
  }
  // Enforce the hard cap when non-started eviction was not enough: evict older start-only entries
  // first so runs with retained later events keep their `started`.
  for (let i = 0; i < lastIndex && excess > 0; i++) {
    const e = next[i]!;
    if (e.kind !== 'started' || dropIndex.has(i) || dropStartedOf.has(e.runId)) continue;
    if ((nonStartedCount.get(e.runId) ?? 0) > 0) continue;
    dropIndex.add(i);
    excess--;
  }
  for (let i = 0; i < next.length && excess > 0; i++) {
    const e = next[i]!;
    if (dropIndex.has(i) || (e.kind === 'started' && dropStartedOf.has(e.runId))) continue;
    dropIndex.add(i);
    excess--;
  }
  return next.filter((e, i) => !dropIndex.has(i) && !(e.kind === 'started' && dropStartedOf.has(e.runId)));
}

/** The bridge's last `agent.state`, plus the local runs it shows have ended without a `done`. */
export interface RunState {
  runningSessionIds: ReadonlySet<string>;
  activeRunIds: ReadonlySet<string>;
  /**
   * Runs in the event buffer without `done` that this bridge no longer runs (it restarted, or the run
   * ended while this phone was offline), with the client time that was first seen.
   */
  detached: ReadonlyMap<string, number>;
  /** Sessions paused on an Aside prompt that only the Mac can answer. */
  pendingApprovals: readonly PendingApproval[];
}

/**
 * Apply an `agent.state` to the events received so far. Only runs already in `events` are judged: a
 * run that starts after this state was sampled is not in it yet and stays live until the next one.
 */
export function applyAgentState(
  prev: RunState | null,
  events: AgentEvent[],
  msg: { runningSessionIds: string[]; activeRunIds: string[]; pendingApprovals?: PendingApproval[] },
  now: number,
): RunState {
  const active = new Set(msg.activeRunIds);
  const finished = new Set(events.filter((e) => e.kind === 'done').map((e) => e.runId));
  const detached = new Map<string, number>();
  for (const e of events) {
    if (finished.has(e.runId) || active.has(e.runId) || detached.has(e.runId)) continue;
    detached.set(e.runId, prev?.detached.get(e.runId) ?? now);
  }
  return { runningSessionIds: new Set(msg.runningSessionIds), activeRunIds: active, detached, pendingApprovals: msg.pendingApprovals ?? [] };
}

/**
 * A Sessions-list card's live dot and status chip. Once the bridge sent `agent.state`, its running set
 * is the truth (the list snapshot goes stale); before that, the snapshot and this phone's own runs.
 */
export function sessionBadge(s: { id: string; status: string }, state: RunState | null, localRunning: ReadonlySet<string>): { live: boolean; chip: string | null } {
  const liveStatus = s.status === 'running' || s.status === 'suspended';
  const live = state ? state.runningSessionIds.has(s.id) : localRunning.has(s.id) || liveStatus;
  const chip = live || s.status === 'idle' || (state && liveStatus) ? null : s.status;
  return { live, chip };
}

/** Banner text for prompts waiting on the Mac, or null when none. */
export function approvalBanner(pending: readonly PendingApproval[] | undefined): string | null {
  if (!pending?.length) return null;
  const p = pending[0]!;
  const what =
    p.kind === 'approval'
      ? p.app
        ? `Aside wants to use ${p.app}`
        : 'Aside is waiting for approval'
      : p.kind === 'ask-user-question'
        ? 'Aside asked a question'
        : 'Aside is waiting for confirmation';
  const more = pending.length > 1 ? ` (+${pending.length - 1} more)` : '';
  return `${what}${more}. Answer it on the Mac.`;
}

/** Stable key of the prompts shown: a dismissed banner comes back when a new prompt arrives. */
export const approvalKey = (pending: readonly PendingApproval[] | undefined): string => (pending ?? []).map((p) => p.id).join(',');
