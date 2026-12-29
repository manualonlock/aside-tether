import type { Run, Sendable } from './chat.ts';

/**
 * In-chat receipts for Steer (pure, `node --test` runs it). The bridge answers it with an empty
 * success, so the chat echoes what was sent as a small user bubble in the live run card, marked
 * "steered", until that run ends (the transcript then has it). Local only: nothing is persisted.
 * Queued messages need none: the bridge lists them (`agent.queued`).
 */
export interface Receipt {
  id: number;
  sessionId: string;
  /** The session's live local run when it was sent; null when the run is Aside's own (untracked). */
  runId: string | null;
  text: string;
  at: number;
}

type RunLike = Pick<Run, 'runId' | 'sessionId' | 'done'>;

let seq = 0;

/** The list after a successful send of `plan`: a steer leaves a receipt, other sends none. */
export function addReceipt(list: readonly Receipt[], plan: Sendable, runId: string | null, at: number): readonly Receipt[] {
  if (plan.kind !== 'steer') return list;
  return [...list, { id: ++seq, sessionId: plan.sessionId, runId, text: plan.prompt, at }];
}

/** The session's live local run (the newest one not done), or null when only Aside runs it. */
export function liveRunOf(runs: RunLike[], sessionId: string): string | null {
  return runs.findLast((r) => r.sessionId === sessionId && !r.done)?.runId ?? null;
}

/** Receipts whose run is still going (`live`: sessions running per agent.state). Unchanged → same list. */
export function liveReceipts(list: readonly Receipt[], runs: RunLike[], live?: ReadonlySet<string>): readonly Receipt[] {
  const kept = list.filter((x) => (x.runId ? runs.some((r) => r.runId === x.runId && !r.done) : !!live?.has(x.sessionId)));
  return kept.length === list.length ? list : kept;
}

/** Receipts of one run card, or the untracked ones of a session (shown under its log). */
export function receiptsFor(list: readonly Receipt[], of: { runId: string } | { sessionId: string }): Receipt[] {
  return list.filter((x) => ('runId' in of ? x.runId === of.runId : x.runId === null && x.sessionId === of.sessionId));
}
