import type { HistoryTurn, SessionMeta } from '@aside-tether/protocol';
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
  /** The last load failed (offline, socket dropped, bridge error): the chat offers Retry. */
  failed?: boolean;
  /** Session profile and model from the bridge (used to caption turn 0). */
  session?: SessionMeta;
  /** Seq of the latest request for this session; replies to earlier requests are dropped. */
  seq: number;
  /** Run id → seq of the first request sent after that run was seen done. */
  doneBy: Record<string, number>;
  /** Turn index → seq of the request whose reply brought the turn as it is now. */
  fetched: Record<number, number>;
}

export interface HistoryRequest {
  sessionId: string;
  /** Increases with every request ChatSheet sends. */
  seq: number;
  /** "Load earlier" (a page before the first loaded turn), else the newest page. */
  older: boolean;
}

type Page = { turns: HistoryTurn[]; hasMore: boolean; session?: SessionMeta };

/** A transcript turn may start this long before the run that produced it (laptop clock, ms). */
export const RUN_SLACK_MS = 2000;

/** State while `req` is in flight. `done`: ids of this session's runs that are done now. */
export function beginLoad(h: HistoryState | null, req: HistoryRequest, done: string[]): HistoryState {
  const base: HistoryState = h?.sessionId === req.sessionId ? h : { sessionId: req.sessionId, turns: [], hasMore: false, loading: false, seq: 0, doneBy: {}, fetched: {} };
  const doneBy = { ...base.doneBy };
  for (const id of done) doneBy[id] ??= req.seq;
  return { ...base, loading: true, failed: false, seq: req.seq, doneBy };
}

/**
 * Whether a reply to `req` still belongs in `h`: the state is for its session and it is the latest
 * request. Decided from the state, not from what is on screen: a reply that arrives while another
 * chat is shown still completes its session's state (it is drawn only when that session is shown).
 */
function current(h: HistoryState | null, req: HistoryRequest): h is HistoryState {
  return h?.sessionId === req.sessionId && h.seq === req.seq;
}

function mark(fetched: Record<number, number>, turns: HistoryTurn[], seq: number): Record<number, number> {
  const out = { ...fetched };
  for (const t of turns) out[t.index] = seq;
  return out;
}

/**
 * Applies a reply. Dropped (returns `h`) when the state is for another session now or a newer
 * request was sent. A newest-page refresh merges into the loaded turns, keeping earlier pages.
 */
export function applyPage(h: HistoryState | null, req: HistoryRequest, reply: Page): HistoryState | null {
  if (!current(h, req)) return h;
  const session = reply.session ?? h.session;
  if (req.older) {
    const first = h.turns[0]?.index ?? Infinity;
    const add = reply.turns.filter((t) => t.index < first);
    if (!add.length) return { ...h, hasMore: false, loading: false, session };
    return { ...h, turns: [...add, ...h.turns], hasMore: reply.hasMore, loading: false, session, fetched: mark(h.fetched, add, req.seq) };
  }
  const first = reply.turns[0]?.index ?? Infinity;
  const keep = h.turns.filter((t) => t.index < first);
  // The page does not join the loaded turns (more than a page arrived meanwhile): start over from it.
  if (keep.length && reply.turns.length && keep[keep.length - 1]!.index < first - 1)
    return { ...h, turns: reply.turns, hasMore: reply.hasMore, loading: false, session, fetched: mark({}, reply.turns, req.seq) };
  return { ...h, turns: [...keep, ...reply.turns], hasMore: keep.length ? h.hasMore : reply.hasMore, loading: false, session, fetched: mark(h.fetched, reply.turns, req.seq) };
}

/** A request failed: clear `loading` if it is still the latest one for that session. */
export function failLoad(h: HistoryState | null, req: HistoryRequest): HistoryState | null {
  return current(h, req) ? { ...h, loading: false, failed: true } : h;
}

/** A turn's `warnings` come from the run it replaced (e.g. files that were not attached), so they stay visible. */
export type TranscriptItem = { kind: 'turn'; turn: HistoryTurn; warnings?: string[] } | { kind: 'run'; run: Run };

/**
 * The transcript turns a run produced, among the unclaimed ones. The bridge stamps `started` right
 * after spawning Aside, so the run's first turn is the first that started within `[startedAt, doneAt]`;
 * a turn up to `slack` earlier counts only when its prompt shows it is this run's (an earlier turn from
 * outside Aside Tether is not). A steer is written inside the same Aside turn, which the bridge splits at the
 * steer's message, so every further unclaimed turn that started before the run ended (and before the
 * next run started) is the run's too. A run whose `started` rolled out of the event buffer has no start
 * time: its turn is the last one that started before it ended.
 */
function ownTurns(turns: HistoryTurn[], claimed: Set<number>, run: Run, until: number, slack: number): HistoryTurn[] {
  const free = turns.filter((t) => !claimed.has(t.index) && t.startedAt <= (run.doneAt ?? Infinity));
  if (run.headless) return free.slice(-1);
  const prompt = run.prompt.trim();
  const first =
    free.find((t) => t.startedAt >= run.startedAt) ??
    (prompt ? free.find((t) => t.startedAt >= run.startedAt - slack && !!t.user?.includes(prompt)) : undefined);
  return first ? free.filter((t) => t === first || (t.index > first.index && t.startedAt < until)) : [];
}

/**
 * One list of transcript turns and live runs, each shown once, in laptop-clock order.
 *
 * The transcript wins (run hidden, its turn shown) only when the run finished successfully, its turn
 * has an answer, and that turn came from a reply to a request sent after the run was seen done (a turn
 * cached mid-run, or kept from an earlier page, does not count); a steered run's turns are all shown.
 * Otherwise the run is shown and its turns hidden: a running run (its prompt is not drawn twice), a
 * failed or stopped run (its error stays), or an answer Aside has not flushed yet.
 */
export function reconcile(hist: HistoryState | null, runs: Run[], slack = RUN_SLACK_MS): TranscriptItem[] {
  const turns = hist?.turns ?? [];
  const hidden = new Set<number>();
  const shownRuns: Run[] = [];
  const claimed = new Set<number>();
  const warnings = new Map<number, string[]>();
  const sorted = [...runs].sort((a, b) => a.startedAt - b.startedAt);
  sorted.forEach((run, i) => {
    const own = ownTurns(turns, claimed, run, sorted[i + 1]?.startedAt ?? Infinity, slack);
    for (const t of own) claimed.add(t.index);
    // The answer is on the last of them (a steered run's answer follows the steer).
    const t = own[own.length - 1];
    const doneBy = hist?.doneBy[run.runId];
    const fresh = !!t && doneBy !== undefined && (hist!.fetched[t.index] ?? 0) >= doneBy;
    if (t && run.done && !run.failed && !run.stopped && t.answer !== null && fresh) {
      if (run.warnings?.length) warnings.set(t.index, [...(warnings.get(t.index) ?? []), ...run.warnings]);
      return;
    }
    for (const o of own) hidden.add(o.index);
    shownRuns.push(run);
  });
  const items: TranscriptItem[] = turns
    .filter((t) => !hidden.has(t.index))
    .map((turn) => (warnings.has(turn.index) ? { kind: 'turn', turn, warnings: warnings.get(turn.index)! } : { kind: 'turn', turn }));
  for (const run of shownRuns) {
    // Before the first turn that started after it (turns and runs share the laptop clock).
    const at = items.findIndex((i) => i.kind === 'turn' && i.turn.startedAt > run.startedAt);
    if (at === -1) items.push({ kind: 'run', run });
    else items.splice(at, 0, { kind: 'run', run });
  }
  return items;
}
