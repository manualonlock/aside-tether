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
