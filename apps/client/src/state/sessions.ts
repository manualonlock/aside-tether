import type { AgentSessionSummary } from '@aside-tether/protocol';

/**
 * Pure paging logic of the Sessions sheet (no preact, no DOM, type-only imports: `node --test` runs it).
 */

/**
 * The list after a page reply. Pages are offset-based and newest first, so a session that starts
 * or updates between two pages shifts rows down and the next page repeats cards already shown:
 * those are dropped (each session appears once, keeping its place).
 */
export function mergeSessionPage(cur: AgentSessionSummary[], page: AgentSessionSummary[], offset: number): AgentSessionSummary[] {
  if (offset === 0) return page;
  const seen = new Set(cur.map((s) => s.id));
  return [...cur, ...page.filter((s) => !seen.has(s.id) && seen.add(s.id))];
}

/** One `agent.sessions` request, stamped with the filter selection it was sent for. */
export interface SessionQuery {
  readonly gen: number;
  readonly filter: string | null;
}

/**
 * Latest-selection guard: every profile-filter choice starts a new generation, and a reply (or
 * error) of an earlier one is ignored, so a slow answer for Work never replaces the Lab cards.
 */
export class SessionQueries {
  private gen = 0;
  private filter: string | null = null;

  select(filter: string | null): void {
    this.filter = filter;
    this.gen++;
  }

  begin(): SessionQuery {
    return { gen: this.gen, filter: this.filter };
  }

  current(q: SessionQuery): boolean {
    return q.gen === this.gen;
  }
}
