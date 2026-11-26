import type { AgentEvent } from '@beside/protocol';

const EVENT_LIMIT = 1000;

export function appendAgentEvent(events: AgentEvent[], event: AgentEvent): AgentEvent[] {
  if (events.some((e) => e.runId === event.runId && e.seq === event.seq)) return events;
  const next = [...events, event];
  let excess = next.length - EVENT_LIMIT;
  if (excess <= 0) return next;

  const finished = new Set(next.filter((e) => e.kind === 'done').map((e) => e.runId));
  // Keep the prompt and metadata for unfinished runs when older events roll out.
  return next.filter((e) => {
    if (excess <= 0 || (e.kind === 'started' && !finished.has(e.runId))) return true;
    excess--;
    return false;
  });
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
}

/**
 * Apply an `agent.state` to the events received so far. Only runs already in `events` are judged: a
 * run that starts after this state was sampled is not in it yet and stays live until the next one.
 */
export function applyAgentState(prev: RunState | null, events: AgentEvent[], msg: { runningSessionIds: string[]; activeRunIds: string[] }, now: number): RunState {
  const active = new Set(msg.activeRunIds);
  const finished = new Set(events.filter((e) => e.kind === 'done').map((e) => e.runId));
  const detached = new Map<string, number>();
  for (const e of events) {
    if (finished.has(e.runId) || active.has(e.runId) || detached.has(e.runId)) continue;
    detached.set(e.runId, prev?.detached.get(e.runId) ?? now);
  }
  return { runningSessionIds: new Set(msg.runningSessionIds), activeRunIds: active, detached };
}

/**
 * A Sessions-list card's live dot and status chip. Once the bridge sent `agent.state`, its running set
 * is the truth (the list snapshot goes stale); before that, the snapshot and this phone's own runs.
 */
export function sessionBadge(s: { id: string; status: string }, state: RunState | null, localRunning: ReadonlySet<string>): { live: boolean; chip: string | null } {
  const live = state ? state.runningSessionIds.has(s.id) : localRunning.has(s.id) || s.status === 'running';
  const chip = live || s.status === 'idle' || (state && s.status === 'running') ? null : s.status;
  return { live, chip };
}
