import type { Run, Sendable } from './chat.ts';

/**
 * In-chat receipts for Steer and Queue (pure, `node --test` runs it). The bridge answers both with
 * an empty success, so the chat echoes what was sent as a small user bubble in the live run card,
 * marked "steered" or "queued", until that run ends (the transcript then has the steer; a queued
 * message becomes Aside's next turn). Local only: nothing is cancelled or persisted.
 */
export interface Receipt {
  id: number;
  sessionId: string;
  /** The session's live local run when it was sent; null when the run is Aside's own (untracked). */
  runId: string | null;
  kind: 'steered' | 'queued';
  text: string;
  at: number;
}

type RunLike = Pick<Run, 'runId' | 'sessionId' | 'done'>;

let seq = 0;

/** The list after a successful send of `plan`: steer and queue leave a receipt, other sends none. */
export function addReceipt(list: readonly Receipt[], plan: Sendable, runId: string | null, at: number): readonly Receipt[] {
  if (plan.kind !== 'steer' && plan.kind !== 'queue') return list;
  return [...list, { id: ++seq, sessionId: plan.sessionId, runId, kind: plan.kind === 'steer' ? 'steered' : 'queued', text: plan.prompt, at }];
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
export function receiptsFor(list: readonly Receipt[], of: { runId: string } | { sessionId: string }, kind?: Receipt['kind']): Receipt[] {
  return list.filter((x) => ('runId' in of ? x.runId === of.runId : x.runId === null && x.sessionId === of.sessionId) && (!kind || x.kind === kind));
}
