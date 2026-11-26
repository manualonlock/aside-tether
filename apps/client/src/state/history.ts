import type { HistoryTurn } from '@beside/protocol';
import type { Run } from './chat.ts';

/**
 * Pure transcript state for ChatSheet (type-only imports: `node --test` runs it): loading pages of
 * `agent.history`, and reconciling them with the live runs of the same session.
 *
 * Every comparison uses the laptop clock only (bridge event `ts`, Aside row `timestamp`); the
 * phone's clock is never involved.
 */

export interface HistoryState {
  sessionId: string;
  turns: HistoryTurn[];
  hasMore: boolean;
  loading: boolean;
  /** Seq of the latest request for this session; replies to earlier requests are dropped. */
  seq: number;
  /** Runs that were already done when the newest page was requested: only these can be absorbed. */
  settled: string[];
}

export interface HistoryRequest {
  sessionId: string;
  /** Increases with every request ChatSheet sends. */
  seq: number;
  /** "Load earlier" (a page before the first loaded turn), else the newest page. */
  older: boolean;
}

type Page = { turns: HistoryTurn[]; hasMore: boolean };

/** A transcript turn may start this long before the run that produced it (laptop clock, ms). */
export const RUN_SLACK_MS = 2000;

/** State while `req` is in flight. `settled`: ids of this session's runs that are done now. */
export function beginLoad(h: HistoryState | null, req: HistoryRequest, settled: string[]): HistoryState {
  if (h?.sessionId !== req.sessionId) return { sessionId: req.sessionId, turns: [], hasMore: false, loading: true, seq: req.seq, settled };
  return { ...h, loading: true, seq: req.seq, settled: req.older ? h.settled : settled };
}

/** Whether a reply to `req` still belongs on screen: same selected session, latest request. */
function current(h: HistoryState | null, req: HistoryRequest, shown: string | null): h is HistoryState {
  return shown === req.sessionId && h?.sessionId === req.sessionId && h.seq === req.seq;
}

/**
 * Applies a reply. Dropped (returns `h`) when the chat shows another session now or a newer request
 * was sent. A newest-page refresh merges into the loaded turns, keeping earlier pages.
 */
export function applyPage(h: HistoryState | null, req: HistoryRequest, reply: Page, shown: string | null): HistoryState | null {
  if (!current(h, req, shown)) return h;
  if (req.older) {
    const first = h.turns[0]?.index ?? Infinity;
    const add = reply.turns.filter((t) => t.index < first);
    return { ...h, turns: add.length ? [...add, ...h.turns] : h.turns, hasMore: add.length ? reply.hasMore : false, loading: false };
  }
  const first = reply.turns[0]?.index ?? Infinity;
  const keep = h.turns.filter((t) => t.index < first);
  // The page does not join the loaded turns (more than a page arrived meanwhile): start over from it.
  if (keep.length && reply.turns.length && keep[keep.length - 1]!.index < first - 1) return { ...h, turns: reply.turns, hasMore: reply.hasMore, loading: false };
  return { ...h, turns: [...keep, ...reply.turns], hasMore: keep.length ? h.hasMore : reply.hasMore, loading: false };
}

/** A request failed: clear `loading` only if it is still the latest one for the shown session. */
export function failLoad(h: HistoryState | null, req: HistoryRequest): HistoryState | null {
  return h?.sessionId === req.sessionId && h.seq === req.seq ? { ...h, loading: false } : h;
}

export type TranscriptItem = { kind: 'turn'; turn: HistoryTurn } | { kind: 'run'; run: Run };

/**
 * One list of transcript turns and live runs, each shown once, in laptop-clock order.
 *
 * A run claims the first unclaimed turn that started within `[startedAt - slack, doneAt ?? ∞]`.
 * The transcript wins (run hidden, turn shown) only when the run finished successfully, was already
 * done when this transcript was requested, and the turn has its answer. Otherwise the run is shown
 * and its turn hidden: a running run (its prompt is not drawn twice), a failed or stopped run (its
 * error stays), or an answer Aside has not flushed yet.
 */
export function reconcile(hist: HistoryState | null, runs: Run[], slack = RUN_SLACK_MS): TranscriptItem[] {
  const turns = hist?.turns ?? [];
  const settled = new Set(hist?.settled ?? []);
  const hidden = new Set<number>();
  const shownRuns: Run[] = [];
  const claimed = new Set<number>();
  for (const run of [...runs].sort((a, b) => a.startedAt - b.startedAt)) {
    const end = run.doneAt ?? Infinity;
    const t = turns.find((t) => !claimed.has(t.index) && t.startedAt >= run.startedAt - slack && t.startedAt <= end);
    if (t) claimed.add(t.index);
    if (t && run.done && !run.failed && settled.has(run.runId) && t.answer !== null) continue;
    if (t) hidden.add(t.index);
    shownRuns.push(run);
  }
  const items: TranscriptItem[] = turns.filter((t) => !hidden.has(t.index)).map((turn) => ({ kind: 'turn', turn }));
  for (const run of shownRuns) {
    // Before the first turn that started after it (turns and runs share the laptop clock).
    const at = items.findIndex((i) => i.kind === 'turn' && i.turn.startedAt > run.startedAt);
    if (at === -1) items.push({ kind: 'run', run });
    else items.splice(at, 0, { kind: 'run', run });
  }
  return items;
}
