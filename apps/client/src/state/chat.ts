import type { AgentEvent, RunMeta } from '@beside/protocol';

/**
 * Pure chat-target and send logic for ChatSheet (no preact, type-only imports: `node --test` runs it).
 */

export interface Run {
  runId: string;
  sessionId?: string;
  prompt: string;
  meta?: RunMeta;
  startedAt: number;
  doneAt?: number;
  logs: string[];
  answer?: string;
  done: boolean;
  failed: boolean;
}

export function groupRuns(events: AgentEvent[]): Run[] {
  const byId = new Map<string, Run>();
  for (const ev of events) {
    let r = byId.get(ev.runId);
    if (!r) byId.set(ev.runId, (r = { runId: ev.runId, prompt: '', logs: [], done: false, failed: false, startedAt: ev.ts }));
    if (ev.sessionId) r.sessionId = ev.sessionId;
    switch (ev.kind) {
      case 'started':
        r.prompt = ev.text ?? '';
        r.meta = ev.meta;
        r.startedAt = ev.ts;
        break;
      case 'log':
        r.logs.push(ev.text ?? '');
        break;
      case 'answer':
        r.answer = ev.text;
        break;
      case 'error':
        r.failed = true;
        r.logs.push(`error: ${ev.text ?? ''}`);
        break;
      case 'done':
        r.done = true;
        r.doneAt = ev.ts;
        r.failed ||= ev.exitCode !== 0;
        break;
    }
  }
  return [...byId.values()];
}

/**
 * What the open chat talks to.
 * `latest`: nothing chosen yet; adopts the newest run once, then stays on it (see `pinFor`).
 * `new`: composing a new session. `session`: a session id.
 * `run`: a run whose session id is not known yet (started here, or adopted), bound by its runId.
 */
export type ChatSel = { kind: 'latest' } | { kind: 'new' } | { kind: 'session'; id: string } | { kind: 'run'; runId: string };

export const LATEST: ChatSel = { kind: 'latest' };

/** A replayed event burst settles before follow-latest adopts its newest run. */
export const LATEST_SETTLE_MS = 300;

type RunLike = Pick<Run, 'runId' | 'sessionId' | 'done'>;

export interface ChatView<R> {
  sessionId: string | null;
  /** Live runs that belong to this chat. */
  shown: R[];
  running: boolean;
  /** The chat's run is going but has no session id yet: nothing can be steered or queued. */
  starting: boolean;
  /** Send starts a new session. */
  isNew: boolean;
}

export function resolveChat<R extends RunLike>(sel: ChatSel, runs: R[]): ChatView<R> {
  if (sel.kind === 'latest') {
    const last = runs[runs.length - 1];
    return last ? resolveChat({ kind: 'run', runId: last.runId }, runs) : resolveChat({ kind: 'new' }, runs);
  }
  if (sel.kind === 'new') return { sessionId: null, shown: [], running: false, starting: false, isNew: true };
  if (sel.kind === 'run') {
    const own = runs.find((r) => r.runId === sel.runId);
    if (!own) return resolveChat({ kind: 'new' }, runs);
    if (own.sessionId) return resolveChat({ kind: 'session', id: own.sessionId }, runs);
    return { sessionId: null, shown: [own], running: !own.done, starting: !own.done, isNew: own.done };
  }
  const shown = runs.filter((r) => r.sessionId === sel.id);
  return { sessionId: sel.id, shown, running: shown.some((r) => !r.done), starting: false, isNew: false };
}

export interface Composer {
  sel: ChatSel;
  draft: string;
  refs: string[];
}

/**
 * The selection this chat should move to by itself, if any. Only ever narrows towards its own target:
 * follow-latest adopts the newest run (after `LATEST_SETTLE_MS`, so a replay burst lands on the last
 * run, not the first), a run becomes its session once the id is known, and a draft typed before any
 * run exists is a new session.
 */
export function pinFor(c: Composer, runs: RunLike[]): { to: ChatSel; settle: boolean } | null {
  if (c.sel.kind === 'latest') {
    const last = runs[runs.length - 1];
    if (last) return { to: last.sessionId ? { kind: 'session', id: last.sessionId } : { kind: 'run', runId: last.runId }, settle: true };
    return c.draft.trim() || c.refs.length ? { to: { kind: 'new' }, settle: false } : null;
  }
  if (c.sel.kind === 'run') {
    const runId = c.sel.runId;
    const id = runs.find((r) => r.runId === runId)?.sessionId;
    return id ? { to: { kind: 'session', id }, settle: false } : null;
  }
  return null;
}

/** Bind to the run this chat started, unless the user moved to another conversation meanwhile. */
export function afterRunStarted(cur: ChatSel, atSend: ChatSel, runId: string): ChatSel {
  return cur === atSend ? { kind: 'run', runId } : cur;
}

export type SendMode = 'run' | 'steer' | 'queue';

export type Sendable =
  | { kind: 'new'; prompt: string; tabRefs: string[] | undefined }
  | { kind: 'resume' | 'steer' | 'queue'; sessionId: string; prompt: string; tabRefs: string[] | undefined };

export type SendPlan = { kind: 'none' } | { kind: 'blocked'; reason: 'offline' | 'busy' | 'starting' } | Sendable;

/** What a submit would send. `none` and `blocked` send nothing and must leave the draft alone. */
export function planSend(c: Composer, runs: RunLike[], ctx: { online: boolean; busy: boolean }, mode: SendMode): SendPlan {
  const prompt = c.draft.trim();
  if (!prompt) return { kind: 'none' };
  if (!ctx.online) return { kind: 'blocked', reason: 'offline' };
  if (ctx.busy) return { kind: 'blocked', reason: 'busy' };
  const v = resolveChat(c.sel, runs);
  if (v.starting) return { kind: 'blocked', reason: 'starting' };
  const tabRefs = c.refs.length ? c.refs : undefined;
  if (v.sessionId === null) return { kind: 'new', prompt, tabRefs };
  return { kind: v.running ? (mode === 'queue' ? 'queue' : 'steer') : 'resume', sessionId: v.sessionId, prompt, tabRefs };
}

export type SendResult =
  | { status: 'none' }
  | { status: 'blocked'; reason: 'offline' | 'busy' | 'starting' }
  | { status: 'failed'; error: Error }
  | { status: 'sent'; kind: Sendable['kind']; runId: string | undefined };

/** Single-flight sender: while one request is in flight every other submit is `blocked: busy`. */
export function createSender() {
  let busy = false;
  return {
    get busy() {
      return busy;
    },
    async submit(c: Composer, runs: RunLike[], online: boolean, mode: SendMode, request: (plan: Sendable) => Promise<{ runId?: string }>): Promise<SendResult> {
      const plan = planSend(c, runs, { online, busy }, mode);
      if (plan.kind === 'none') return { status: 'none' };
      if (plan.kind === 'blocked') return { status: 'blocked', reason: plan.reason };
      busy = true; // before the first await: a second submit in the same tick is refused
      try {
        const r = await request(plan);
        return { status: 'sent', kind: plan.kind, runId: r.runId };
      } catch (e) {
        return { status: 'failed', error: e as Error };
      } finally {
        busy = false;
      }
    },
  };
}

/**
 * Composer state after a submit. Only a request that succeeded changes anything: it clears the draft
 * and refs that were sent (unless edited meanwhile) and binds a new-session chat to its run.
 */
export function settleSend(cur: Composer, sent: Composer, res: SendResult): Composer {
  if (res.status !== 'sent') return cur;
  return {
    sel: res.kind === 'new' && res.runId ? afterRunStarted(cur.sel, sent.sel, res.runId) : cur.sel,
    draft: cur.draft === sent.draft ? '' : cur.draft,
    refs: cur.refs === sent.refs ? [] : cur.refs,
  };
}
