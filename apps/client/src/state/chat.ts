import type { AgentEvent, RunMeta } from '@aside-tether/protocol';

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
  /** Ended by a stop request or interruption (`done.stopped`): not a failure. */
  stopped: boolean;
  /** Ended without a `done` this phone saw: the bridge no longer runs it (see `applyAgentState`). */
  detached: boolean;
  /** Its `started` event rolled out of the event buffer: `prompt` is empty, `startedAt` is a later event's. */
  headless?: true;
  /** `warning` events: shown with the run, its outcome unchanged (e.g. files that were not attached). */
  warnings?: string[];
}

/** `detached`: runs the bridge's `agent.state` shows have ended without a `done`, with when that was seen. */
export function groupRuns(events: AgentEvent[], detached?: ReadonlyMap<string, number>): Run[] {
  const byId = new Map<string, Run>();
  for (const ev of events) {
    let r = byId.get(ev.runId);
    if (!r) byId.set(ev.runId, (r = { runId: ev.runId, prompt: '', logs: [], done: false, failed: false, stopped: false, detached: false, startedAt: ev.ts, ...(ev.kind === 'started' ? {} : { headless: true as const }) }));
    if (ev.sessionId) r.sessionId = ev.sessionId;
    switch (ev.kind) {
      case 'started':
        r.prompt = ev.text ?? '';
        r.meta = ev.meta;
        r.startedAt = ev.ts;
        delete r.headless;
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
      case 'warning':
        (r.warnings ??= []).push(ev.text ?? '');
        break;
      case 'done':
        r.done = true;
        r.doneAt = ev.ts;
        r.stopped = !!ev.stopped;
        r.failed ||= ev.exitCode !== 0 && !ev.stopped;
        break;
    }
  }
  if (detached?.size)
    for (const r of byId.values()) {
      const at = detached.get(r.runId);
      if (r.done || at === undefined) continue;
      r.done = r.detached = true;
      r.doneAt = at;
    }
  return [...byId.values()];
}

export type RunOutcome = 'running' | 'stopped' | 'failed' | 'done';

/** How a run's end reads. `userStopped`: runs this phone pressed Stop on (older bridges send no `stopped`). */
export function runOutcome(r: Pick<Run, 'runId' | 'done' | 'failed' | 'stopped' | 'answer'>, userStopped?: ReadonlySet<string>): RunOutcome {
  if (!r.done) return 'running';
  if (r.stopped || userStopped?.has(r.runId)) return 'stopped';
  return r.failed && !r.answer ? 'failed' : 'done';
}

/**
 * Snapshot recorded when `agent.stop` succeeds on a session with no live local run on this phone
 * (e.g. a run started outside this bridge). Drives the neutral "Stopped." bubble until a new run
 * starts or the transcript brings an answer for the stopped turn.
 */
export interface UntrackedStop {
  lastRunId: string | null;
  /**
   * Id of the latest local run only when it was detached (no `done` event yet, and not already
   * showing "Stopped.") when Stop was sent. Only that run later receiving a real stopped `done`
   * represents this Stop; an older already-stopped run never suppresses the new feedback.
   */
  detachedRunId: string | null;
  lastTurnIndex: number | null;
  lastTurnAnswered: boolean;
  /** True once the session was seen not running, so a later `running: true` means a new run. */
  seenIdle: boolean;
}

export interface UntrackedStopSnap {
  lastRunId: string | null;
  lastTurn: { index: number; answer: string | null; startedAt: number } | null;
  running: boolean;
}

export function recordUntrackedStop(
  stops: ReadonlyMap<string, UntrackedStop>,
  sessionId: string,
  snap: UntrackedStopSnap & { detachedRunId?: string | null },
): ReadonlyMap<string, UntrackedStop> {
  const next = new Map(stops);
  next.set(sessionId, {
    lastRunId: snap.lastRunId,
    detachedRunId: snap.detachedRunId ?? null,
    lastTurnIndex: snap.lastTurn?.index ?? null,
    lastTurnAnswered: snap.lastTurn !== null && snap.lastTurn.answer !== null,
    seenIdle: !snap.running,
  });
  return next;
}

/** Reconcile an untracked-stop record against new session state; returns `null` once superseded. */
export function syncUntrackedStop(entry: UntrackedStop, snap: UntrackedStopSnap): UntrackedStop | null {
  if (snap.lastRunId !== entry.lastRunId) return null;
  if (snap.running) return entry.seenIdle ? null : entry;
  if (snap.lastTurn && snap.lastTurn.answer !== null) {
    const newerTurn = entry.lastTurnIndex === null || snap.lastTurn.index > entry.lastTurnIndex;
    const newlyAnswered = snap.lastTurn.index === entry.lastTurnIndex && !entry.lastTurnAnswered;
    if (newerTurn || newlyAnswered) return null;
  }
  return entry.seenIdle ? entry : { ...entry, seenIdle: true };
}

/** Whether to render the standalone "Stopped." bubble for an untracked session stopped by this phone. */
export function showUntrackedStopped(
  entry: UntrackedStop | undefined,
  ctx: UntrackedStopSnap & {
    sessionRuns: readonly Pick<Run, 'runId' | 'done' | 'failed' | 'stopped' | 'detached' | 'answer' | 'startedAt' | 'doneAt'>[];
    userStopped?: ReadonlySet<string>;
  },
): boolean {
  if (!entry || ctx.running) return false;
  if (syncUntrackedStop(entry, ctx) === null) return false;
  if (entry.detachedRunId) {
    const own = ctx.sessionRuns.find((r) => r.runId === entry.detachedRunId);
    if (own && !own.detached && own.done && (runOutcome(own, ctx.userStopped) === 'stopped' || !!own.answer)) {
      return false;
    }
  }
  return true;
}

/**
 * What the open chat talks to.
 * `latest`: nothing chosen yet; adopts the newest run once, then stays on it (see `pinFor`, `compose`).
 * `new`: composing a new session. `session`: a session id.
 * `run`: a run whose session id is not known yet (started here, or adopted), bound by its runId. It is
 * pending until its session id or its end was seen (`ended`), whether or not its events are still in
 * the rolling event buffer.
 */
export type ChatSel = { kind: 'latest' } | { kind: 'new' } | { kind: 'session'; id: string } | { kind: 'run'; runId: string; ended?: true };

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

/** `live`: sessions the bridge reports running (`agent.state.runningSessionIds`), started here or not. */
export function resolveChat<R extends RunLike>(sel: ChatSel, runs: R[], live?: ReadonlySet<string>): ChatView<R> {
  if (sel.kind === 'latest') return resolveChat(latestTarget(runs), runs, live);
  if (sel.kind === 'new') return { sessionId: null, shown: [], running: false, starting: false, isNew: true };
  if (sel.kind === 'run') {
    const own = runs.find((r) => r.runId === sel.runId);
    // Its events fell out of the buffer: still starting, unless it was seen to end without a session.
    if (!own) return sel.ended ? resolveChat({ kind: 'new' }, runs) : { sessionId: null, shown: [], running: true, starting: true, isNew: false };
    if (own.sessionId) return resolveChat({ kind: 'session', id: own.sessionId }, runs, live);
    return { sessionId: null, shown: [own], running: !own.done, starting: !own.done, isNew: own.done };
  }
  const shown = runs.filter((r) => r.sessionId === sel.id);
  return { sessionId: sel.id, shown, running: shown.some((r) => !r.done) || !!live?.has(sel.id), starting: false, isNew: false };
}

/**
 * What the chat header's Stop stops: its running session (a local run, or Aside per agent.state),
 * or, while the run is Starting (no session id yet), that run. `sel` names a run whose started
 * event has not arrived yet.
 */
export function stopTarget(v: Pick<ChatView<RunLike>, 'sessionId' | 'running' | 'starting' | 'shown'>, sel?: ChatSel): { sessionId: string } | { runId: string } | null {
  if (!v.running) return null;
  if (v.sessionId !== null) return { sessionId: v.sessionId };
  if (!v.starting) return null;
  const runId = v.shown.find((r) => !r.done)?.runId ?? (sel?.kind === 'run' ? sel.runId : undefined);
  return runId ? { runId } : null;
}

/** The chat header offers Stop: see `stopTarget`. */
export function canStop(v: Pick<ChatView<RunLike>, 'sessionId' | 'running' | 'starting' | 'shown'>, sel?: ChatSel): boolean {
  return stopTarget(v, sel) !== null;
}

/** What follow-latest shows: the newest run (its session once known), or a new session when there is none. */
function latestTarget(runs: RunLike[]): ChatSel {
  const last = runs[runs.length - 1];
  if (!last) return { kind: 'new' };
  return last.sessionId ? { kind: 'session', id: last.sessionId } : { kind: 'run', runId: last.runId };
}

/** A file picked in the composer: uploading to the bridge, uploaded (`uploadId`), or failed. */
export interface AttachedFile {
  key: string;
  name: string;
  size: number;
  mime: string;
  status: 'uploading' | 'ready' | 'failed';
  uploadId?: string;
  /** 0..1 while uploading. */
  progress?: number;
  error?: string;
}

export interface Composer {
  sel: ChatSel;
  draft: string;
  refs: string[];
  /** Files picked for this message (see `AttachedFile`). */
  files?: AttachedFile[];
  /** The bridge rejected the last send (shown inline; the draft stays). */
  error?: string;
  /** The send whose reply was lost with this unchanged draft (B-034, B-048): a retry replays it with the same key. */
  retry?: RunRetry;
  /** Unsent drafts of the chats that were left (see `openChat`). In memory only. */
  stash?: readonly Stashed[];
}

/**
 * A send whose outcome is unknown (its reply was lost): `key` is its idempotency key, `kind` what was
 * sent, `sessionId` the session it went to (null: it started a new one). Its retry is that same request,
 * even when the session shows running by now (the run it may have started), never a steer of the same
 * prompt (B-034); a lost steer or queue is resent as that steer or queue (B-048).
 */
export interface RunRetry {
  key: string;
  kind: Sendable['kind'];
  sessionId: string | null;
  /** A new session that carried on this one (see `Sendable`). */
  from?: string;
}

/** An unsent draft and its @tab refs, with the selection they were typed for. */
export interface Stashed {
  sel: ChatSel;
  draft: string;
  refs: string[];
  files?: AttachedFile[];
  /** Its send's reply was lost (see `Composer.retry`): kept while the chat is left (B-046). */
  retry?: RunRetry;
}

const hasInput = (e: { draft: string; refs: string[]; files?: AttachedFile[] }) => !!(e.draft || e.refs.length || e.files?.length);

/** Which chat a draft belongs to: its session, a run still waiting for its session id, or the new-session composer. */
function draftKey(sel: ChatSel, runs: RunLike[]): string {
  if (sel.kind === 'latest') return draftKey(latestTarget(runs), runs);
  if (sel.kind === 'new') return 'new';
  if (sel.kind === 'session') return `s:${sel.id}`;
  const own = runs.find((r) => r.runId === sel.runId);
  if (own?.sessionId) return `s:${own.sessionId}`;
  return sel.ended || own?.done ? 'new' : `r:${sel.runId}`;
}

/**
 * The user explicitly opened another chat (a session from the list, New session). The draft and
 * @tab refs belong to the chat they were typed for: they are put aside for it, and the opened chat
 * shows its own (or an empty composer). Opening the chat that is already open keeps them.
 */
export function openChat(c: Composer, to: ChatSel, runs: RunLike[]): Composer {
  const from = draftKey(c.sel, runs);
  const key = draftKey(to, runs);
  if (from === key) return { ...c, sel: to, error: undefined };
  // Keys are read now: a draft typed for a run is found under the session it has become since.
  const kept = (c.stash ?? []).filter((e) => draftKey(e.sel, runs) !== from);
  if (hasInput(c)) kept.push({ sel: c.sel, draft: c.draft, refs: c.refs, ...(c.files?.length ? { files: c.files } : {}), ...(c.retry ? { retry: c.retry } : {}) });
  const own = kept.findLast((e) => draftKey(e.sel, runs) === key);
  return {
    sel: to,
    draft: own?.draft ?? '',
    refs: own?.refs ?? [],
    ...(own?.files?.length ? { files: own.files } : {}),
    ...(own?.retry ? { retry: own.retry } : {}),
    stash: kept.filter((e) => draftKey(e.sel, runs) !== key),
  };
}

/**
 * The selection this chat should move to by itself, if any. Only ever narrows towards its own target:
 * follow-latest adopts the newest run (after `LATEST_SETTLE_MS`, so a replay burst lands on the last
 * run, not the first), a run becomes its session once the id is known, and a run that ended without
 * one is remembered as ended.
 */
export function pinFor(c: Composer, runs: RunLike[]): { to: ChatSel; settle: boolean } | null {
  if (c.sel.kind === 'latest') return runs.length ? { to: latestTarget(runs), settle: true } : null;
  if (c.sel.kind === 'run') {
    const runId = c.sel.runId;
    const own = runs.find((r) => r.runId === runId);
    if (own?.sessionId) return { to: { kind: 'session', id: own.sessionId }, settle: false };
    return own?.done && !c.sel.ended ? { to: { kind: 'run', runId, ended: true }, settle: false } : null;
  }
  return null;
}

/**
 * The composer after a compose gesture (typing, changing the @tab references, opening the tab picker).
 * In follow-latest the gesture itself pins the chat to what `seen` (the runs it was rendered from)
 * shows, in the same update as the input: the newest run, or a new session when there is none. A run
 * that arrives afterwards, even inside the settle window, cannot take the draft.
 */
export function compose(c: Composer, seen: RunLike[], patch: { draft?: string; refs?: string[]; files?: AttachedFile[] } = {}): Composer {
  const files = patch.files ?? c.files;
  // An edited message is a new message: its send gets a new key (B-034).
  const same = (patch.draft ?? c.draft) === c.draft && (patch.refs ?? c.refs) === c.refs && files === c.files;
  return {
    sel: c.sel.kind === 'latest' ? latestTarget(seen) : c.sel,
    draft: patch.draft ?? c.draft,
    refs: patch.refs ?? c.refs,
    ...(files?.length ? { files } : {}),
    error: c.error,
    ...(same && c.retry ? { retry: c.retry } : {}),
    stash: c.stash,
  };
}

/** An upload finished, failed or progressed: update that file wherever it is now (on screen or put aside). */
export function patchFile(c: Composer, key: string, patch: Partial<AttachedFile>): Composer {
  const map = (files?: AttachedFile[]) => (files?.some((f) => f.key === key) ? files.map((f) => (f.key === key ? { ...f, ...patch } : f)) : files);
  const files = map(c.files);
  const stash = c.stash?.some((e) => e.files?.some((f) => f.key === key)) ? c.stash.map((e) => ({ ...e, files: map(e.files) })) : c.stash;
  return files === c.files && stash === c.stash ? c : { ...c, files, stash };
}

/** The text sent when the message is only files. */
export function filesOnlyPrompt(n: number): string {
  return n === 1 ? 'See the attached file.' : 'See the attached files.';
}

/** Bind to the run this chat started, unless the user moved to another conversation meanwhile. */
export function afterRunStarted(cur: ChatSel, atSend: ChatSel, runId: string): ChatSel {
  return cur === atSend ? { kind: 'run', runId } : cur;
}

export type SendMode = 'run' | 'steer' | 'queue';

export type Sendable =
  /** `from`: the session it carries on, on another model (the bridge puts its conversation into the prompt). */
  | { kind: 'new'; prompt: string; tabRefs: string[] | undefined; uploads?: string[]; from?: string }
  | { kind: 'resume' | 'steer' | 'queue'; sessionId: string; prompt: string; tabRefs: string[] | undefined; uploads?: string[] };

/** `files`: a picked file is still uploading or failed (remove or retry it first). */
export type BlockReason = 'offline' | 'busy' | 'starting' | 'files';

export type SendPlan = { kind: 'none' } | { kind: 'blocked'; reason: BlockReason } | Sendable;

/**
 * What a submit would send. `none` and `blocked` send nothing and must leave the draft alone.
 * `ctx.move`: the user picked another model for this chat, so its next message starts a new session from it.
 */
export function planSend(c: Composer, runs: RunLike[], ctx: { online: boolean; busy: boolean; live?: ReadonlySet<string>; move?: boolean }, mode: SendMode): SendPlan {
  const files = c.files ?? [];
  const prompt = c.draft.trim() || (files.length ? filesOnlyPrompt(files.length) : '');
  if (!prompt) return { kind: 'none' };
  if (!ctx.online) return { kind: 'blocked', reason: 'offline' };
  if (ctx.busy) return { kind: 'blocked', reason: 'busy' };
  const v = resolveChat(c.sel, runs, ctx.live);
  if (v.starting) return { kind: 'blocked', reason: 'starting' };
  if (files.some((f) => f.status !== 'ready' || !f.uploadId)) return { kind: 'blocked', reason: 'files' };
  const tabRefs = c.refs.length ? c.refs : undefined;
  const up = files.length ? { uploads: files.map((f) => f.uploadId!) } : {};
  if (v.sessionId === null) return { kind: 'new', prompt, tabRefs, ...up };
  if (ctx.move && !v.running) return { kind: 'new', prompt, tabRefs, ...up, from: v.sessionId };
  return { kind: v.running ? (mode === 'queue' ? 'queue' : 'steer') : 'resume', sessionId: v.sessionId, prompt, tabRefs, ...up };
}

export type SendResult =
  | { status: 'none' }
  | { status: 'blocked'; reason: BlockReason }
  /** `error.uploadIds`: the bridge no longer has these staged uploads (see `settleSend`). `retry`: the request sent, when its reply was lost. */
  | { status: 'failed'; error: Error & { uploadIds?: string[] }; retry?: RunRetry }
  | { status: 'sent'; kind: Sendable['kind']; runId: string | undefined };

/** A fresh idempotency key (randomUUID needs a secure context; a LAN http page has none). */
export function newRunKey(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  return uuid ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

/** The unchanged draft's retry: the same request as the send whose reply was lost (B-034, B-048). */
function replay(plan: Sendable, retry: RunRetry): Sendable {
  const { prompt, tabRefs, uploads } = plan;
  const up = uploads ? { uploads } : {};
  if (retry.kind === 'new' || retry.sessionId === null) return { kind: 'new', prompt, tabRefs, ...up, ...(retry.from ? { from: retry.from } : {}) };
  return { kind: retry.kind, sessionId: retry.sessionId, prompt, tabRefs, ...up };
}

/**
 * The request may have reached the bridge (timed out, connection lost), so its resend must be the same
 * request with the same key. A refusal from the bridge (`RequestFailed` carries its code) is definite:
 * nothing was started, unless it is the bridge's own " timed out" (Aside may have taken it) (B-047).
 */
function outcomeUnknown(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code !== 'string') return true;
  const msg = (e as { message?: unknown }).message;
  return typeof msg === 'string' && / timed out$/.test(msg);
}

/** Single-flight sender: while one request is in flight every other submit is `blocked: busy`. */
export function createSender() {
  let busy = false;
  return {
    get busy() {
      return busy;
    },
    /** `live`: sessions running per agent.state (see `resolveChat`). */
    /** `runKey`: the request's idempotency key; a send of the same draft whose reply was lost is replayed as is (B-034, B-048). */
    async submit(c: Composer, runs: RunLike[], online: boolean, mode: SendMode, request: (plan: Sendable, runKey: string | undefined) => Promise<{ runId?: string }>, live?: ReadonlySet<string>, move?: boolean): Promise<SendResult> {
      const planned = planSend(c, runs, { online, busy, live, move }, mode);
      if (planned.kind === 'none') return { status: 'none' };
      if (planned.kind === 'blocked') return { status: 'blocked', reason: planned.reason };
      const plan = c.retry ? replay(planned, c.retry) : planned;
      busy = true; // before the first await: a second submit in the same tick is refused
      const retry: RunRetry = { key: c.retry?.key ?? newRunKey(), kind: plan.kind, sessionId: plan.kind === 'new' ? null : plan.sessionId, ...(plan.kind === 'new' && plan.from ? { from: plan.from } : {}) };
      try {
        const r = await request(plan, retry.key);
        return { status: 'sent', kind: plan.kind, runId: r.runId };
      } catch (e) {
        // Only a lost reply arms the retry: after a refusal the next tap sends what its button says (B-047).
        return { status: 'failed', error: e as Error, ...(outcomeUnknown(e) ? { retry } : {}) };
      } finally {
        busy = false;
      }
    },
  };
}

/**
 * Composer state after a submit. A request that succeeded clears the draft and refs that were sent
 * (unless edited meanwhile) and binds a new-session chat to its run; one the bridge rejected keeps
 * them and records its error for the chat it was sent from. The sent draft is cleared wherever the
 * chat it was sent from keeps it by now (`draftKey`; every open makes a new selection object): on
 * screen when that chat is open, also after it was left and reopened before the reply, or put aside
 * when another chat is open, whose own draft is left alone.
 */
export function settleSend(cur: Composer, sent: Composer, res: SendResult, runs: RunLike[]): Composer {
  if (res.status === 'failed') {
    // Cards stay Ready for the retry, except the ones whose upload the bridge no longer has.
    let next = cur;
    for (const f of sent.files ?? []) {
      if (f.uploadId && res.error.uploadIds?.includes(f.uploadId)) next = patchFile(next, f.key, { status: 'failed', uploadId: undefined, error: res.error.message });
    }
    // The same draft (text, refs and files) sent again replays the same request with the same key:
    // if the bridge got the first one, it answers with its outcome (B-034). Edited input is a new message.
    // A refusal drops an older retry: the bridge never had it (B-047).
    const same = (e: { draft: string; refs: string[]; files?: AttachedFile[] }) => e.draft === sent.draft && e.refs === sent.refs && e.files === sent.files;
    const key = draftKey(sent.sel, runs);
    // The chat it was sent from, by its key: leaving and reopening it makes a new selection object (B-046).
    if (draftKey(cur.sel, runs) === key) {
      const { retry: _old, ...rest } = next;
      return { ...rest, error: res.error.message, ...(res.retry && same(cur) ? { retry: res.retry } : {}) };
    }
    // Left meanwhile: the retry goes with its put-aside draft.
    if (!next.stash?.some((e) => draftKey(e.sel, runs) === key)) return next;
    const stash = next.stash.map((e) => {
      if (draftKey(e.sel, runs) !== key) return e;
      const { retry: _old, ...rest } = e;
      return res.retry && same(e) ? { ...rest, retry: res.retry } : rest;
    });
    return { ...next, stash };
  }
  if (res.status !== 'sent') return cur;
  const key = draftKey(sent.sel, runs);
  const here = draftKey(cur.sel, runs) === key;
  const files = (fs?: AttachedFile[]) => withoutSent(fs, sent.files);
  const stash = cur.stash
    ?.map((e) => (draftKey(e.sel, runs) === key ? { sel: e.sel, draft: e.draft === sent.draft ? '' : e.draft, refs: e.refs === sent.refs ? [] : e.refs, files: files(e.files) } : e))
    .filter(hasInput);
  const left = here ? files(cur.files) : cur.files;
  return {
    sel: res.kind === 'new' && res.runId ? afterRunStarted(cur.sel, sent.sel, res.runId) : cur.sel,
    draft: here && cur.draft === sent.draft ? '' : cur.draft,
    refs: here && cur.refs === sent.refs ? [] : cur.refs,
    ...(left?.length ? { files: left } : {}),
    // Another chat's send leaves the open chat's lost-reply key alone (B-046).
    ...(!here && cur.retry ? { retry: cur.retry } : {}),
    stash,
  };
}

/** The cards a send did not submit (by key: upload progress replaces the array, so compare what was sent). */
function withoutSent(files: AttachedFile[] | undefined, sent: AttachedFile[] | undefined): AttachedFile[] | undefined {
  if (!files?.length || !sent?.length) return files;
  const keys = new Set(sent.map((f) => f.key));
  const left = files.filter((f) => !keys.has(f.key));
  return left.length ? left : undefined;
}
