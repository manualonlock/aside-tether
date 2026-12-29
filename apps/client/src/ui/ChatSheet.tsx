import type { AgentEvent, AgentOptions, AgentSessionSummary, HistoryImage, QueuedMessage, SessionMeta, TabInfo } from '@aside-tether/protocol';
import { Fragment } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { BridgeConnection } from '../net/connection.ts';
import type { RunState } from '../state/agent-events.ts';
import { LATEST, LATEST_SETTLE_MS, compose, createSender, patchFile, type AttachedFile, groupRuns, openChat, pinFor, recordUntrackedStop, resolveChat, runOutcome, settleSend, showUntrackedStopped, stopTarget, syncUntrackedStop, type ChatSel, type Composer, type SendMode, type Sendable, type UntrackedStop } from '../state/chat.ts';
import { applyPage, beginLoad, failLoad, reconcile, type HistoryState } from '../state/history.ts';
import { HANDBACK_NOTE_MAX, handBackOffered, handBackParams, singleFlight } from '../state/handback.ts';
import { beginStop, isStopping, nextStopExpiry, pruneStops, settleStop, trackUserStop, type PendingStops } from '../state/stopping.ts';
import { enterSends, touchKeyboard } from '../state/enter-key.ts';
import { newRunParams, optionsForProfile, sessionToRunMeta, type RunPrefs } from '../state/options.ts';
import { addReceipt, liveReceipts, liveRunOf, receiptsFor, type Receipt } from '../state/receipts.ts';
import { HistoryTurns, ImageViewer, Markdown, Steps, UserMessage } from './History.tsx';
import { shortModelName, shownModel } from '../state/run-pickers.ts';
import { QueuedMessages } from './QueuedMessages.tsx';
import { NewSessionIntro, Portal, RunControls, type Suggestion } from './RunOptions.tsx';
import { SessionsList } from './SessionsList.tsx';
import { RoutinesView } from './RoutinesView.tsx';
import { editorBack, loadSessionsMode, routineSeed, saveSessionsMode, type RoutineNav, type SessionsMode } from '../state/routines.ts';
import { TabPicker } from './TabPicker.tsx';
import { IconArrowUp, IconBack, IconChat, IconClock, IconClose, IconHandBack, IconList, IconPaperclip, IconPlus, IconStop } from './icons.tsx';
import { FileCards, TabCards } from './tabs.tsx';
import { dragHeight, flickSpeed, openHeight, releaseHeight, clampHeight, TAP_SLOP, type Bounds, type SheetHeight } from '../state/sheet.ts';
import { dragDelta, sheetKey, type SheetAxis } from '../state/layout.ts';
import { useLandscape } from './use-landscape.ts';

const loadLastOpen = (axis: SheetAxis) => {
  try {
    return Number(localStorage.getItem(sheetKey(axis))) || 0;
  } catch {
    return 0;
  }
};
const saveLastOpen = (axis: SheetAxis, h: number) => {
  try {
    localStorage.setItem(sheetKey(axis), String(h));
  } catch {
    /* private mode: the height is just not remembered */
  }
};

interface Props {
  conn: BridgeConnection;
  events: AgentEvent[];
  /** The bridge's last agent.state (null until the first one). */
  runState: RunState | null;
  /** Messages the bridge holds until their session's run ends, of every session. */
  queued: readonly QueuedMessage[];
  online: boolean;
  opts: AgentOptions | null;
  prefs: RunPrefs;
  onPrefs: (patch: Partial<RunPrefs>) => void;
  tabs: TabInfo[];
  /** Last time input (tap, scroll, text, key) was sent to the page. */
  lastInputAt: number;
  /** A session was opened from the list: switch profile and stream its tab. */
  onOpenSession: (s: AgentSessionSummary) => void;
  onError: (msg: string) => void;
}

/**
 * Agent chat bottom sheet, dragged by its header to any height. Collapsing it is the "take control" gesture: the canvas
 * underneath is fully interactive. "Hand back" appears once the user actually took control, also
 * while a run is live, with an optional one-line note for the agent above the composer.
 *
 * What the chat talks to is `composer.sel` (see `ChatSel` in state/chat.ts).
 */
export function ChatSheet({ conn, events, runState, queued, online, opts, prefs, onPrefs, tabs, lastInputAt, onOpenSession, onError }: Props) {
  /** Sideways phone: the sheet is a panel on the right and `height` is its width (M16). */
  const axis: SheetAxis = useLandscape() ? 'side' : 'bottom';
  /** Open height in px, or null when collapsed (see state/sheet.ts). */
  const [height, setHeight] = useState<SheetHeight>(null);
  const [dragging, setDragging] = useState(false);
  const sheetEl = useRef<HTMLElement>(null);
  /** The last size the user dragged the sheet to, per axis: a tap or a send reopens it there. */
  const lastOpen = useRef({ bottom: loadLastOpen('bottom'), side: loadLastOpen('side') });
  const [view, setView] = useState<'chat' | 'sessions'>('chat');
  /** Sessions sheet: the session list or routines (remembered), and where in Routines (M17). */
  const [listMode, setListModeState] = useState<SessionsMode>(loadSessionsMode);
  const setListMode = (m: SessionsMode) => {
    setListModeState(m);
    saveSessionsMode(m);
  };
  const [routineNav, setRoutineNav] = useState<RoutineNav>({ kind: 'list' });
  const [composer, setComposer] = useState<Composer>({ sel: LATEST, draft: '', refs: [] });
  const { sel, draft, refs } = composer;
  // Compose gestures commit the chat target with the input itself (see `compose`); `runs` is what is on screen.
  const setDraft = (draft: string) => setComposer((c) => compose(c, runs, { draft }));
  const setRefs = (f: (refs: string[]) => string[]) => setComposer((c) => compose(c, runs, { refs: f(c.refs) }));
  const files = composer.files ?? [];
  const fileInput = useRef<HTMLInputElement>(null);
  /** Picked files by card key: the bytes (for Retry) and the upload in flight (for Remove). */
  const picked = useRef(new Map<string, { file: File; abort?: AbortController }>());
  const startUpload = (key: string) => {
    const entry = picked.current.get(key);
    if (!entry) return;
    entry.abort?.abort();
    const abort = new AbortController();
    entry.abort = abort;
    setComposer((c) => patchFile(c, key, { status: 'uploading', progress: 0, error: undefined, uploadId: undefined }));
    let last = 0;
    conn
      .upload(entry.file, (p) => {
        // A repaint per few percent is plenty on a phone.
        if (p - last < 0.03 && p < 1) return;
        last = p;
        setComposer((c) => patchFile(c, key, { progress: p }));
      }, abort.signal)
      .then(
        (info) => {
          if (abort.signal.aborted) return conn.dropUpload(info.id);
          entry.abort = undefined;
          setComposer((c) => patchFile(c, key, { status: 'ready', uploadId: info.id, name: info.name, progress: undefined }));
        },
        (e: Error) => {
          if (abort.signal.aborted) return;
          entry.abort = undefined;
          setComposer((c) => patchFile(c, key, { status: 'failed', error: e.message, progress: undefined }));
        },
      );
  };
  const addFiles = (list: FileList | null) => {
    if (!list?.length) return;
    const added: AttachedFile[] = [];
    for (const file of Array.from(list).slice(0, Math.max(0, MAX_FILES - files.length))) {
      const key = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      picked.current.set(key, { file });
      added.push({ key, name: file.name || 'file', size: file.size, mime: file.type || 'application/octet-stream', status: 'uploading', progress: 0 });
    }
    if (list.length + files.length > MAX_FILES) onError(`At most ${MAX_FILES} files per message.`);
    setComposer((c) => compose(c, runs, { files: [...(c.files ?? []), ...added] }));
    for (const f of added) startUpload(f.key);
    if (height === null) expand();
  };
  const removeFile = (key: string) => {
    const entry = picked.current.get(key);
    entry?.abort?.abort();
    picked.current.delete(key);
    const f = files.find((x) => x.key === key);
    if (f?.uploadId) conn.dropUpload(f.uploadId);
    setComposer((c) => compose(c, runs, { files: (c.files ?? []).filter((x) => x.key !== key) }));
  };
  const filesPending = files.some((f) => f.status !== 'ready');
  const canSend = !!draft.trim() || files.length > 0;
  const openPicker = () => {
    setComposer((c) => compose(c, runs));
    setPicking(true);
  };
  // Opening another chat puts the unsent draft and refs aside for the chat they were typed for (see `openChat`).
  const setSel = (sel: ChatSel) => setComposer((c) => openChat(c, sel, runs));
  const sender = useMemo(createSender, []);
  /** A send is in flight (mirrors `sender.busy` for rendering). */
  const [busy, setBusy] = useState(false);
  const [opened, setOpened] = useState<{ id: string; title: string; at: number; session?: SessionMeta } | null>(null);
  const [history, setHistory] = useState<HistoryState | null>(null);
  /** Sequence of `agent.history` requests: a reply is applied only if it answers the latest one. */
  const historySeq = useRef(0);
  const [viewing, setViewing] = useState<HistoryImage | null>(null);
  /** Runs this phone pressed Stop on: they end as "Stopped.", not as a failure. */
  const [userStopped, setUserStopped] = useState<ReadonlySet<string>>(new Set());
  /** Untracked sessions this phone stopped (no live local run): show "Stopped." until superseded. */
  const [stoppedSessions, setStoppedSessions] = useState<ReadonlyMap<string, UntrackedStop>>(() => new Map());
  /** Optional note sent with Hand back. */
  const [handBackNote, setHandBackNote] = useState('');
  /** When this phone last handed each session back: Hand back then waits for new page input. */
  const [handedBack, setHandedBack] = useState<ReadonlyMap<string, number>>(() => new Map());
  /** Chats whose next message goes to another model, in a new session: the choice, by session id. */
  const [moves, setMoves] = useState<ReadonlyMap<string, RunPrefs>>(() => new Map());
  /** Sent steers, echoed in their live run card until it ends. */
  const [receipts, setReceipts] = useState<readonly Receipt[]>([]);
  /** Stop presses waiting for the bridge to confirm: their button shows "Stopping…" (see state/stopping.ts). */
  const [stops, setStops] = useState<PendingStops>(() => new Map());
  /** Bumped when an acknowledged stop times out, to re-render its button. */
  const [stopTick, setStopTick] = useState(0);
  /** Keys in `stops` that are run ids (Stop pressed while the run was Starting). */
  const runStopKeys = useRef(new Set<string>());
  const logRef = useRef<HTMLDivElement>(null);
  /** Scroll anchoring: keep the view still when older turns are prepended, else stick to the bottom. */
  const scrollFix = useRef<{ mode: 'bottom' } | { mode: 'keep'; fromBottom: number } | null>(null);
  const [picking, setPicking] = useState(false);
  const drag = useRef<{ x: number; y: number; startH: SheetHeight; startPx: number; b: Bounds; moved: boolean; samples: { t: number; d: number }[]; toEnd: boolean } | null>(null);
  /** The size the finger asked for, written to the sheet once per frame. */
  const dragFrame = useRef<{ raf: number; h: number } | null>(null);
  const promptEl = useRef<HTMLTextAreaElement>(null);

  const runs = useMemo(() => groupRuns(events, runState?.detached), [events, runState]);
  const live = runState?.runningSessionIds;
  const chat = resolveChat(sel, runs, live);
  const { sessionId, shown: sessionRuns, running, starting, isNew } = chat;
  const hist = history && history.sessionId === sessionId ? history : null;
  /** The session on screen now, read after an `await` (late replies for another session are dropped). */
  const shownSession = useRef(sessionId);
  shownSession.current = sessionId;
  const stopSnap = useRef({ runs, live, history });
  stopSnap.current = { runs, live, history };
  // Each transcript turn or live run once: a finished run gives way to its transcript turn (see `reconcile`).
  const items = reconcile(hist, sessionRuns);
  const lastRunId = sessionRuns[sessionRuns.length - 1]?.runId ?? null;
  const lastTurn = hist?.turns[hist.turns.length - 1] ?? null;
  const untrackedStop = sessionId ? stoppedSessions.get(sessionId) : undefined;
  const showStopped = showUntrackedStopped(untrackedStop, { lastRunId, lastTurn, running, sessionRuns, userStopped });
  const runningIds = useMemo(() => new Set(runs.filter((r) => !r.done && r.sessionId).map((r) => r.sessionId!)), [runs]);
  const lastActivity = Math.max(opened?.id === sessionId ? opened.at : 0, ...sessionRuns.map((r) => r.startedAt));
  const stopFor = stopTarget(chat, sel);
  const stopNow = Date.now();
  /**
   * "Stopping…" for the header's Stop: its target is pending (a session id, or a run id while the run
   * is Starting), or a Stop pressed while Starting is still pending after the session id arrived.
   */
  const stopping =
    (!!stopFor && isStopping(stops, 'runId' in stopFor ? stopFor.runId : stopFor.sessionId, running, stopNow)) ||
    sessionRuns.some((r) => !r.done && isStopping(stops, r.runId, true, stopNow));
  const firstRunMeta = sessionRuns.find((r) => r.meta?.profileId || r.meta?.model)?.meta;
  const sessionMeta = sessionToRunMeta(hist?.session ?? (opened?.id === sessionId ? opened.session : undefined)) ?? firstRunMeta;
  /** The session's own model, or the one picked for its next message. Aside's CLI cannot change it in place. */
  const sessionPrefs: RunPrefs = { profileId: sessionMeta?.profileId ?? null, model: sessionMeta?.model ?? null, effort: sessionMeta?.effort ?? null, fast: sessionMeta?.speed === 'fast', skills: [] };
  const sessionOpts = optionsForProfile(opts, sessionPrefs.profileId);
  const canMove = !isNew && !!sessionId && !running && !!sessionPrefs.model && items.length > 0;
  const move = canMove ? moves.get(sessionId!) : undefined;
  const setMove = (sid: string, to: RunPrefs | null) => {
    setMoves((m) => {
      const next = new Map(m);
      if (to) next.set(sid, to);
      else next.delete(sid);
      return next;
    });
    // A send whose reply was lost is replayed as it was: with another model it is a new message.
    setComposer(({ retry: _old, ...c }) => c);
  };
  const pickForSession = (patch: Partial<RunPrefs>) => {
    const to = { ...(move ?? sessionPrefs), ...patch };
    const same = to.model === sessionPrefs.model && to.effort === sessionPrefs.effort && to.fast === sessionPrefs.fast;
    setMove(sessionId!, same ? null : to);
  };
  const lastItem = items[items.length - 1];
  const lastAnswer = lastItem ? (lastItem.kind === 'turn' ? lastItem.turn.answer : lastItem.run.answer) : null;
  const showHandBack = handBackOffered({ sessionId, running, lastInputAt, lastActivity, lastAnswer, handedBackAt: sessionId ? handedBack.get(sessionId) : undefined });
  const refTabs = refs.flatMap((id) => tabs.filter((t) => t.id === id));
  const shownReceipts = liveReceipts(receipts, runs, live);
  useEffect(() => setReceipts((l) => liveReceipts(l, runs, live)), [runs, live]);

  // The chat narrows to its own target and then stays there: runs started elsewhere never retarget it.
  const pin = pinFor(composer, runs);
  const pinKey = pin && JSON.stringify(pin);
  useEffect(() => {
    if (!pin || busy) return;
    const apply = () => {
      if (!sender.busy) setComposer((c) => (c.sel === sel ? { ...c, sel: pin.to } : c));
    };
    if (!pin.settle) return apply();
    const t = setTimeout(apply, LATEST_SETTLE_MS);
    return () => clearTimeout(t);
  }, [pinKey, busy, sel]);

  const loadHistory = async (sid: string, older: boolean) => {
    const cur = history?.sessionId === sid ? history : null;
    if (older && (!cur || !cur.hasMore || cur.loading)) return;
    if (shownSession.current !== sid) return;
    const req = { sessionId: sid, seq: ++historySeq.current, older };
    const done = sessionRuns.filter((r) => r.done).map((r) => r.runId);
    setHistory((h) => beginLoad(h, req, done));
    // Only the latest request with its session still on screen scrolls or reports. The reply is
    // applied either way, so a session left and reopened meanwhile is not stuck loading.
    const onScreen = () => shownSession.current === sid && historySeq.current === req.seq;
    try {
      const before = older ? cur!.turns[0]?.index : undefined;
      const r = await conn.request('agent.history', { sessionId: sid, before, limit: 8 });
      const el = logRef.current;
      if (onScreen()) {
        // Older turns keep the view still; a refresh sticks to the bottom only if the user was there.
        const nearBottom = !el || !cur?.turns.length || el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        scrollFix.current = older && el ? { mode: 'keep', fromBottom: el.scrollHeight - el.scrollTop } : nearBottom ? { mode: 'bottom' } : null;
      }
      setHistory((h) => applyPage(h, req, r));
    } catch (e) {
      setHistory((h) => failLoad(h, req));
      if (onScreen()) onError((e as Error).message);
    }
  };

  // Load the transcript whenever the chat shows a (different) session.
  useEffect(() => {
    if (sessionId && history?.sessionId !== sessionId) void loadHistory(sessionId, false);
  }, [sessionId]);

  // Back online: reload the shown session, so a load that failed while the link was down is not left blank.
  const wasOnline = useRef(online);
  useEffect(() => {
    const back = online && !wasOnline.current;
    wasOnline.current = online;
    if (back && sessionId) void loadHistory(sessionId, false);
  }, [online]);

  // When a run of this session finishes, reload so its steps and images come from the transcript.
  const lastDone = Math.max(0, ...sessionRuns.map((r) => r.doneAt ?? 0));
  useEffect(() => {
    if (!sessionId || !lastDone) return;
    const t = setTimeout(() => void loadHistory(sessionId, false), 800); // let Aside flush messages.jsonl
    return () => clearTimeout(t);
  }, [lastDone]);

  // A session running in Aside without a run of ours has no `done`: reload once it stops running.
  const untracked = !!sessionId && !!live?.has(sessionId) && !sessionRuns.some((r) => !r.done);
  const wasUntracked = useRef<string | null>(null);
  useEffect(() => {
    const prev = wasUntracked.current;
    wasUntracked.current = untracked ? sessionId : null;
    if (!prev || untracked || prev !== sessionId) return;
    const t = setTimeout(() => void loadHistory(prev, false), 800); // let Aside flush messages.jsonl
    return () => clearTimeout(t);
  }, [untracked, sessionId]);

  useEffect(() => {
    if (!sessionId || !untrackedStop) return;
    const next = syncUntrackedStop(untrackedStop, { lastRunId, lastTurn, running });
    if (next === untrackedStop) return;
    setStoppedSessions((m) => {
      const copy = new Map(m);
      if (next) copy.set(sessionId, next);
      else copy.delete(sessionId);
      return copy;
    });
  }, [sessionId, untrackedStop, lastRunId, lastTurn, running]);

  // A pending stop ends once its session (or Starting run) no longer runs (or it timed out after the bridge's ok).
  useEffect(() => {
    const now = Date.now();
    const runById = new Map(runs.map((r) => [r.runId, r]));
    // A run-id key runs until its `done`; before its started event arrives it counts as running.
    const runKeyRunning = (key: string) => {
      if (!runStopKeys.current.has(key)) return false;
      const r = runById.get(key);
      return r ? !r.done : true;
    };
    setStops((m) => pruneStops(m, (key) => !!live?.has(key) || runningIds.has(key) || runKeyRunning(key), now));
    const wait = nextStopExpiry(stops, now);
    if (wait === null) return;
    const t = setTimeout(() => setStopTick((n) => n + 1), wait + 1);
    return () => clearTimeout(t);
  }, [live, runningIds, runs, stops, stopTick]);

  useLayoutEffect(() => {
    const el = logRef.current;
    const fix = scrollFix.current;
    if (!el || !fix) return;
    el.scrollTop = fix.mode === 'bottom' ? el.scrollHeight : el.scrollHeight - fix.fromBottom;
    scrollFix.current = null;
  }, [history]);

  const call = async <T,>(p: Promise<T>) => {
    try {
      return await p;
    } catch (e) {
      onError((e as Error).message);
      return undefined;
    }
  };

  /**
   * Sends `agent.stop` for a session, or for a run that has no session id yet, and tracks it as
   * pending (keyed by that id) until the bridge confirms or rejects it.
   */
  const requestStop = (target: { sessionId: string } | { runId: string }) => {
    const key = 'runId' in target ? target.runId : target.sessionId;
    if ('runId' in target) runStopKeys.current.add(key);
    setStops((m) => beginStop(m, key, Date.now()));
    return call(conn.request('agent.stop', target)).then((ok) => {
      setStops((m) => settleStop(m, key, ok !== undefined, Date.now()));
      return ok;
    });
  };

  /** Stop a run that is still Starting (no session id yet): the bridge cancels the run itself. */
  const stopRun = (runId: string) => {
    setUserStopped((s) => new Set([...s, runId]));
    void requestStop({ runId }).then((ok) => {
      if (ok === undefined) setUserStopped((s) => new Set([...s].filter((id) => id !== runId)));
    });
  };

  /** Stop a session (chat header or Sessions list): its local runs end as "Stopped.", untracked ones get a "Stopped." note. */
  const stopSession = (sid: string) => {
    const ownRuns = runs.filter((r) => r.sessionId === sid);
    const liveLocal = ownRuns.filter((r) => !r.done).map((r) => r.runId);
    if (liveLocal.length) {
      void trackUserStop(setUserStopped, liveLocal, requestStop({ sessionId: sid }));
      return;
    }
    const beforeRun = ownRuns[ownRuns.length - 1] ?? null;
    const beforeLastRunId = beforeRun?.runId ?? null;
    const detachedRunId = beforeRun && beforeRun.detached && runOutcome(beforeRun, userStopped) !== 'stopped' ? beforeRun.runId : null;
    void requestStop({ sessionId: sid }).then((ok) => {
      if (ok === undefined) return;
      const snap = stopSnap.current;
      const sidRuns = snap.runs.filter((r) => r.sessionId === sid);
      const afterLastRunId = sidRuns[sidRuns.length - 1]?.runId ?? null;
      if (afterLastRunId !== beforeLastRunId) return;
      const sidRunning = sidRuns.some((r) => !r.done) || !!snap.live?.has(sid);
      const sidHist = snap.history?.sessionId === sid ? snap.history : null;
      setStoppedSessions((m) =>
        recordUntrackedStop(m, sid, {
          lastRunId: beforeLastRunId,
          detachedRunId,
          lastTurn: sidHist?.turns[sidHist.turns.length - 1] ?? null,
          running: sidRunning,
        }),
      );
    });
  };

  // A double tap on Hand back sends one request: the second tap joins the one in flight.
  const handBackReq = useRef<{ sessionId: string; note?: string } | null>(null);
  const handBackOnce = useMemo(() => singleFlight(() => conn.request('agent.handback', handBackReq.current!)), [conn]);
  const handBackSent = useRef<Promise<unknown> | null>(null);
  const handBack = (sid: string) => {
    const note = handBackNote;
    const at = Date.now();
    handBackReq.current = handBackParams(sid, note);
    const p = handBackOnce();
    if (p === handBackSent.current) return; // joined the request in flight: its outcome is reported once
    handBackSent.current = p;
    // A failed hand back keeps the note; a sent one clears it (unless edited meanwhile).
    void call(p).then((ok) => {
      if (ok === undefined) return;
      setHandedBack((m) => new Map(m).set(sid, at));
      setHandBackNote((n) => (n === note ? '' : n));
    });
  };
  // Browsers without `field-sizing` (Safari before 26.2): the prompt grows with its lines from here.
  useLayoutEffect(() => {
    const el = promptEl.current;
    if (!el || (typeof CSS !== 'undefined' && CSS.supports?.('field-sizing', 'content'))) return;
    el.style.height = 'auto';
    if (el.scrollHeight) el.style.height = `${el.scrollHeight}px`;
  }, [draft, view, height === null]);

  // The note is for the session it was typed for.
  useEffect(() => setHandBackNote(''), [sessionId]);

  const send = async (mode: SendMode) => {
    const sent = composer;
    const out: { plan: Sendable | null; runId: string | null } = { plan: null, runId: null };
    const pending = sender.submit(sent, runs, online, mode, (plan, runKey) => {
      out.plan = plan;
      if (plan.kind === 'steer' || plan.kind === 'queue') out.runId = liveRunOf(runs, plan.sessionId);
      if (plan.kind === 'new') {
        return conn.request('agent.run', {
          prompt: plan.prompt,
          ...(plan.from ? { ...newRunParams(move ?? sessionPrefs, sessionOpts), continueFrom: plan.from } : newRunParams(prefs, opts)),
          tabRefs: plan.tabRefs,
          uploads: plan.uploads,
          idempotencyKey: runKey,
        });
      }
      if (plan.kind === 'resume') return conn.request('agent.run', { prompt: plan.prompt, sessionId: plan.sessionId, tabRefs: plan.tabRefs, uploads: plan.uploads, idempotencyKey: runKey });
      return conn.request(plan.kind === 'steer' ? 'agent.steer' : 'agent.queue', { sessionId: plan.sessionId, prompt: plan.prompt, tabRefs: plan.tabRefs, uploads: plan.uploads, idempotencyKey: runKey }).then(() => ({}));
    }, live, !!move);
    setBusy(sender.busy);
    const res = await pending;
    setBusy(sender.busy);
    if (res.status === 'blocked' && res.reason === 'files') onError(files.some((f) => f.status === 'failed') ? 'A file failed to upload: retry or remove it.' : 'Wait for the files to finish uploading.');
    if (res.status === 'none' || res.status === 'blocked') return; // nothing was sent: the draft stays
    // Sent files are the bridge's now: forget their bytes here.
    if (res.status === 'sent') for (const f of sent.files ?? []) picked.current.delete(f.key);
    // A rejection keeps draft, refs and selection, and shows the bridge's error in the composer.
    setComposer((cur) => settleSend(cur, sent, res, runs));
    if (res.status === 'sent' && out.plan) setReceipts((l) => addReceipt(l, out.plan!, out.runId, Date.now()));
    if (res.status === 'sent' && out.plan?.kind === 'new' && out.plan.from) setMove(out.plan.from, null);
    if (height === null) expand();
  };

  /** "Send now" on a queued message: a running session is steered with it, an idle one goes on with it. */
  const sendQueued = async (m: QueuedMessage) => {
    const runId = liveRunOf(runs, m.sessionId);
    const r = await call(conn.request('agent.queueSend', { queuedId: m.id }));
    if (r?.runId === null) setReceipts((l) => addReceipt(l, { kind: 'steer', sessionId: m.sessionId, prompt: m.text, tabRefs: undefined }, runId, Date.now()));
  };

  const openSession = async (s: AgentSessionSummary) => {
    setSel({ kind: 'session', id: s.id });
    setView('chat');
    const session = s.profileId || s.model ? { ...(s.profileId ? { profileId: s.profileId } : {}), ...(s.model ? { model: s.model } : {}) } : undefined;
    setOpened({ id: s.id, title: s.title, at: Date.now(), session });
    onOpenSession(s);
  };

  const startNew = () => {
    setSel({ kind: 'new' });
    setView('chat');
    setOpened(null);
    toFull();
  };

  /** Collapsed size and the biggest allowed, read from the sheet's own CSS (safe areas included). */
  const bounds = (): Bounds => {
    const el = sheetEl.current;
    const cs = el ? getComputedStyle(el) : null;
    const peekVar = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--peek')) || 64;
    const side = axis === 'side';
    const peek = peekVar + (cs ? parseFloat(side ? cs.paddingRight : cs.paddingBottom) || 0 : 0);
    const max = (cs && parseFloat(side ? cs.maxWidth : cs.maxHeight)) || (side ? window.innerWidth - 100 : window.innerHeight - 56);
    return { peek, max: Math.max(peek, max) };
  };
  const expand = () => setHeight(openHeight(lastOpen.current[axis], bounds()));
  const toFull = () => setHeight(bounds().max);
  // Turning the phone: an open sheet reopens at the size last used on the new axis.
  const prevAxis = useRef(axis);
  useEffect(() => {
    if (prevAxis.current === axis) return;
    prevAxis.current = axis;
    drag.current = null;
    setDragging(false);
    setHeight((h) => (h === null ? null : openHeight(lastOpen.current[axis], bounds())));
  }, [axis]);

  // The sheet follows the finger 1:1 and stays wherever it is let go (see state/sheet.ts).
  const onHandleDown = (e: PointerEvent) => {
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const r = sheetEl.current?.getBoundingClientRect();
    const startPx = (axis === 'side' ? r?.width : r?.height) ?? 0;
    drag.current = { x: e.clientX, y: e.clientY, startH: height, startPx, b: bounds(), moved: false, samples: [], toEnd: false };
  };
  // Not through state: a render of the whole chat per finger move is what made the sheet lag behind it.
  const paintDrag = (h: number) => {
    const el = sheetEl.current;
    if (el) el.style[axis === 'side' ? 'width' : 'height'] = `${h}px`;
    // A chat read at its end stays at its end while the sheet shrinks.
    if (drag.current?.toEnd && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  };
  const endDragFrame = () => {
    if (dragFrame.current) cancelAnimationFrame(dragFrame.current.raf);
    dragFrame.current = null;
  };
  useEffect(() => endDragFrame, []);
  const onHandleMove = (e: PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dy = dragDelta(axis, d, { x: e.clientX, y: e.clientY });
    d.samples.push({ t: e.timeStamp, d: dy });
    if (d.samples.length > 12) d.samples.shift();
    if (!d.moved) {
      if (Math.abs(dy) < TAP_SLOP) return;
      // The drag starts here, so the sheet does not jump by the slop.
      Object.assign(d, { x: e.clientX, y: e.clientY, moved: true, samples: [{ t: e.timeStamp, d: 0 }] });
      const log = logRef.current;
      d.toEnd = !!log?.clientHeight && log.scrollHeight - log.scrollTop - log.clientHeight < 40;
      setDragging(true);
      setHeight(clampHeight(d.startPx, d.b));
      return;
    }
    const h = dragHeight(d.startPx, dy, d.b);
    if (dragFrame.current) dragFrame.current.h = h;
    else
      dragFrame.current = {
        h,
        raf: requestAnimationFrame(() => {
          const f = dragFrame.current;
          dragFrame.current = null;
          if (f) paintDrag(f.h);
        }),
      };
  };
  const onHandleUp = (e: PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    endDragFrame();
    if (!d) return;
    setDragging(false);
    const speed = e.type === 'pointercancel' ? 0 : flickSpeed(d.samples, e.timeStamp);
    const next = releaseHeight(d.startH, dragDelta(axis, d, { x: e.clientX, y: e.clientY }), d.startPx, lastOpen.current[axis], d.b, d.moved, speed);
    // The style was written past Preact: an unchanged state would leave the drag's last size on the sheet.
    if (d.moved && sheetEl.current) sheetEl.current.style[axis === 'side' ? 'width' : 'height'] = next === null ? '' : `${next}px`;
    if (d.moved && next !== null) {
      lastOpen.current[axis] = next;
      saveLastOpen(axis, next);
    }
    setHeight(next);
  };
  const stop = (e: Event) => e.stopPropagation();

  /** "Repeat as routine…": the editor, prefilled from this chat's session (its task, profile and model). */
  const repeatSeed = !isNew && sessionId ? routineSeed(items.map((i) => (i.kind === 'turn' ? i.turn.user : i.run.prompt)), !hist?.hasMore, sessionMeta) : null;
  /** What the Sessions sheet showed and where the chat was scrolled before "Repeat as routine…": Cancel puts it back (B-101). */
  const repeatFrom = useRef<{ mode: SessionsMode; nav: RoutineNav; scrollTop: number } | null>(null);
  const restoreScroll = useRef<number | null>(null);
  const repeatAsRoutine = (seed: NonNullable<typeof repeatSeed>) => {
    repeatFrom.current = { mode: listMode, nav: routineNav, scrollTop: logRef.current?.scrollTop ?? 0 };
    // Shown, not remembered: the user did not pick the Routines tab.
    setListModeState('routines');
    setRoutineNav({ kind: 'edit', seed, fromChat: true });
    setView('sessions');
    toFull();
  };
  /** Cancel or Back in an editor opened from the chat: the same chat again, as it was. */
  const leaveEditor = () => {
    const from = repeatFrom.current;
    repeatFrom.current = null;
    setListModeState(from?.mode ?? loadSessionsMode());
    setRoutineNav(from?.nav ?? { kind: 'list' });
    restoreScroll.current = from?.scrollTop ?? null;
    setView('chat');
  };
  const routineBack = () => {
    if (routineNav.kind !== 'edit') return setRoutineNav({ kind: 'list' });
    const back = editorBack(routineNav);
    if (back) setRoutineNav(back);
    else leaveEditor();
  };
  useLayoutEffect(() => {
    const top = restoreScroll.current;
    if (view !== 'chat' || top === null || !logRef.current) return;
    restoreScroll.current = null;
    logRef.current.scrollTop = top;
  }, [view]);

  /** New session starters: they fill the prompt (and the tab to use); nothing is sent until Send. */
  const activeTab = tabs.find((t) => t.active);
  const suggestions: Suggestion[] = [
    ...(activeTab
      ? [{ label: 'Summarize this page', icon: 'page' as const, onPick: () => { setDraft('Summarize this page'); setRefs((r) => (r.includes(activeTab.id) ? r : [...r, activeTab.id])); } }]
      : []),
    ...(tabs.length > 1 ? [{ label: 'Compare tabs…', icon: 'tabs' as const, onPick: () => { setDraft('Compare these tabs: '); openPicker(); } }] : []),
  ];

  const routinePushed = view === 'sessions' && listMode === 'routines' && routineNav.kind !== 'list';
  const routineTitle = routineNav.kind === 'detail' ? routineNav.name : routineNav.kind === 'edit' ? (routineNav.routine ? 'Edit routine' : 'New routine') : 'Routines';
  const title = view === 'sessions' ? (listMode === 'routines' ? routineTitle : 'Sessions') : starting ? 'Starting…' : running ? 'Agent working…' : isNew ? 'New session' : sessionId ? (opened?.id === sessionId ? opened.title : 'Agent') : 'Ask Aside';

  return (
    <section
      ref={sheetEl}
      class={`chat ${height === null ? 'peek' : 'open'}${dragging ? ' dragging' : ''}`}
      style={height === null ? undefined : axis === 'side' ? { width: `${height}px` } : { height: `${height}px` }}
      aria-label="Agent chat"
    >
      <div class="handle" onPointerDown={onHandleDown} onPointerMove={onHandleMove} onPointerUp={onHandleUp} onPointerCancel={onHandleUp}>
        <span class="grip" />
        {/* Each control has a word and an icon; the collapsed landscape strip shows only the icons (M16). */}
        <div class="chat-head">
          {routinePushed && (
            <button
              class="head-back"
              aria-label={routineNav.kind === 'edit' && routineNav.fromChat ? 'Back to the chat' : routineNav.kind === 'edit' && routineNav.routine ? 'Back to the routine' : 'Back to routines'}
              onPointerDown={stop}
              onClick={routineBack}
            >
              <IconBack size={20} />
            </button>
          )}
          {view === 'sessions' && !routinePushed ? (
            <div class="sheet-mode head-mode" role="tablist" aria-label="List">
              {(['sessions', 'routines'] as const).map((m) => (
                <button key={m} role="tab" aria-selected={listMode === m} class={listMode === m ? 'on' : ''} onPointerDown={stop} onClick={() => setListMode(m)}>
                  {m === 'sessions' ? 'Sessions' : 'Routines'}
                </button>
              ))}
            </div>
          ) : (
            <strong class="ellipsis">{title}</strong>
          )}
          <span class="strip-icon" title={title} aria-hidden="true">
            {view === 'sessions' ? <IconList size={20} /> : <IconChat size={20} />}
            {(running || starting) && <span class="live" />}
          </span>
          {view === 'chat' && showHandBack && (
            <button class="pill small" aria-label="Hand back" onPointerDown={stop} onClick={() => handBack(sessionId!)} title="Tell the agent you finished the manual step">
              <span class="lbl">Hand back</span>
              <span class="ico"><IconHandBack size={17} /></span>
            </button>
          )}
          {view === 'chat' && stopFor && (
            <button
              class={`pill small ${stopping ? 'ghost' : 'danger'}`}
              disabled={stopping}
              aria-busy={stopping}
              aria-label={stopping ? 'Stopping' : 'Stop'}
              onPointerDown={stop}
              onClick={() => ('runId' in stopFor ? stopRun(stopFor.runId) : stopSession(stopFor.sessionId))}
            >
              <span class="lbl">{stopping ? 'Stopping…' : 'Stop'}</span>
              <span class="ico">{stopping ? <span class="spinner" /> : <IconStop size={17} />}</span>
            </button>
          )}
          <button
            class="pill small ghost"
            aria-label={view === 'sessions' ? 'Chat' : 'Sessions'}
            onPointerDown={stop}
            onClick={() => {
              setView(view === 'sessions' ? 'chat' : 'sessions');
              toFull();
            }}
          >
            <span class="lbl">{view === 'sessions' ? 'Chat' : 'Sessions'}</span>
            <span class="ico">{view === 'sessions' ? <IconChat size={18} /> : <IconList size={18} />}</span>
          </button>
        </div>
      </div>

      {view === 'sessions' && listMode === 'routines' ? (
        <RoutinesView
          conn={conn}
          opts={opts}
          prefs={prefs}
          nav={routineNav}
          onNav={setRoutineNav}
          onLeave={leaveEditor}
          stopping={(key) => isStopping(stops, key, true, Date.now())}
          onStop={({ sessionId: sid, runId }) => (sid ? stopSession(sid) : runId ? stopRun(runId) : undefined)}
          onOpen={openSession}
          onError={onError}
        />
      ) : view === 'sessions' ? (
        <SessionsList
          conn={conn}
          opts={opts}
          runState={runState}
          runningIds={runningIds}
          stopping={(sid, live) => isStopping(stops, sid, live, Date.now())}
          onStop={stopSession}
          currentId={isNew ? null : sessionId}
          onOpen={openSession}
          onNew={startNew}
          onError={onError}
        />
      ) : (
        <div
          class="log"
          ref={logRef}
          onScroll={(e) => {
            if (sessionId && (e.currentTarget as HTMLElement).scrollTop < 80) void loadHistory(sessionId, true);
          }}
        >
          {hist?.hasMore && (
            <button class="pill small ghost more" disabled={hist.loading} onClick={() => loadHistory(sessionId!, true)}>
              {hist.loading ? 'Loading…' : 'Load earlier'}
            </button>
          )}
          {hist?.loading && !hist.turns.length && <p class="muted small center">Loading conversation…</p>}
          {hist && !hist.loading && hist.failed && !hist.turns.length && (
            <p class="muted small center">
              Couldn't load this conversation.{' '}
              <button class="pill small ghost" disabled={!online} onClick={() => loadHistory(sessionId!, false)}>
                {online ? 'Retry' : 'Offline'}
              </button>
            </p>
          )}
          {hist && !hist.loading && !hist.failed && !hist.turns.length && !sessionRuns.length && <p class="muted small center">No messages in this session.</p>}
          {items.map((item) => {
            if (item.kind === 'turn')
              return (
                <Fragment key={`turn-${item.turn.index}`}>
                  <HistoryTurns conn={conn} turns={[item.turn]} tabs={tabs} opts={opts} sessionMeta={sessionMeta} onImage={setViewing} />
                  {item.warnings?.map((w, i) => (
                    <p key={`warn-${i}`} class="bubble agent err">
                      {w}
                    </p>
                  ))}
                </Fragment>
              );
            const r = item.run;
            return (
              <article key={`run-${r.runId}`}>
                <UserMessage text={r.prompt} refs={r.meta?.tabRefs ?? []} files={r.meta?.files} open={tabs} captionMeta={r.meta} opts={opts} />
                {r.logs.length > 0 && (
                  <Steps defaultOpen={!r.done} summary={r.done ? `${r.logs.length} step${r.logs.length === 1 ? '' : 's'}` : r.logs[r.logs.length - 1]}>
                    <pre>{r.logs.slice(-80).join('\n')}</pre>
                  </Steps>
                )}
                <Receipts items={receiptsFor(shownReceipts, { runId: r.runId })} />
                {r.answer && <Markdown conn={conn} text={r.answer} class="bubble agent md" onImage={setViewing} actions={r.done} />}
                {runOutcome(r, userStopped) === 'stopped' && !r.answer && <p class="bubble agent muted">Stopped.</p>}
                {runOutcome(r, userStopped) === 'failed' && <p class="bubble agent err">Run failed. Check the steps above.</p>}
                {r.warnings?.map((w, i) => (
                  <p key={`warn-${i}`} class="bubble agent err">
                    {w}
                  </p>
                ))}
              </article>
            );
          })}
          {sessionId && <Receipts items={receiptsFor(shownReceipts, { sessionId })} />}
          {showStopped && <p class="bubble agent muted">Stopped.</p>}
          {isNew && <NewSessionIntro opts={opts} prefs={prefs} onChange={onPrefs} suggestions={draft.trim() ? [] : suggestions} />}
        </div>
      )}

      {view === 'chat' && (
        <form
          class="composer"
          onSubmit={(e) => {
            e.preventDefault();
            void send(running ? 'steer' : 'run');
          }}
        >
          {showHandBack && (
            <input
              class="handback-note"
              type="text"
              value={handBackNote}
              maxLength={HANDBACK_NOTE_MAX}
              enterKeyHint="send"
              aria-label="Note for Hand back"
              placeholder="Note for Hand back (optional)"
              onInput={(e) => setHandBackNote((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.isComposing) {
                  e.preventDefault();
                  handBack(sessionId!);
                }
              }}
            />
          )}
          {composer.error && (
            <p class="send-error small" role="alert">
              {composer.error}
            </p>
          )}
          <QueuedMessages items={sessionId ? queued.filter((m) => m.sessionId === sessionId) : []} disabled={!online} onSend={(m) => void sendQueued(m)} onRemove={(m) => void call(conn.request('agent.queueRemove', { queuedId: m.id }))} />
          {move && (
            <p class="move-note small" role="status">
              <span>
                The next message starts a new session on {shortModelName(shownModel(sessionOpts, move).name)} with this chat as context. Aside can't change the model of an existing session.
              </span>
              <button type="button" class="queued-x" aria-label="Keep this session and its model" onClick={() => setMove(sessionId!, null)}>
                <IconClose size={16} />
              </button>
            </p>
          )}
          <div class="composer-card">
            <TabCards tabs={refTabs} open={tabs} onRemove={(id) => setRefs((r) => r.filter((x) => x !== id))} />
            <FileCards files={files} onRemove={removeFile} onRetry={startUpload} />
            <textarea
              ref={promptEl}
              rows={1}
              {...{ enterKeyHint: touchKeyboard() ? 'enter' : 'send' /* not in preact's textarea types */ }}
              value={draft}
              placeholder={starting ? 'Starting…' : running ? 'Steer the agent…' : isNew ? 'What should Aside do?' : sessionId ? 'Follow up…' : 'Ask Aside to do something…'}
              onFocus={() => height === null && expand()}
              onInput={(e) => {
                const v = (e.target as HTMLTextAreaElement).value;
                // Typing "@" at a word start opens the tab picker, like mentioning a file.
                if (v.endsWith('@') && (v.length === 1 || /\s@$/.test(v))) {
                  setDraft(v.slice(0, -1));
                  openPicker();
                } else setDraft(v);
              }}
              onKeyDown={(e) => {
                if (enterSends(e, touchKeyboard())) {
                  e.preventDefault();
                  void send(running ? 'steer' : 'run');
                }
              }}
            />
            <div class="composer-tools">
              <button type="button" class="tool" aria-label="Reference a tab" title="Reference a tab (@)" onClick={openPicker}>
                <IconPlus size={18} />
              </button>
              <button type="button" class="tool" aria-label="Attach files" title="Attach files" disabled={files.length >= MAX_FILES} onClick={() => fileInput.current?.click()}>
                <IconPaperclip size={18} />
              </button>
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  const el = e.currentTarget as HTMLInputElement;
                  addFiles(el.files);
                  el.value = '';
                }}
              />
              {repeatSeed && (
                <button type="button" class="tool hit" aria-label="Repeat as routine…" title="Repeat as routine…" onClick={() => repeatAsRoutine(repeatSeed)}>
                  <IconClock size={18} />
                </button>
              )}
              {isNew && <RunControls opts={opts} prefs={prefs} onChange={onPrefs} />}
              {canMove && sessionOpts && <RunControls opts={sessionOpts} prefs={move ?? sessionPrefs} onChange={pickForSession} skills={false} compact />}
              <span class="spacer" />
              {running && (
                <button type="button" class="pill small ghost" disabled={!online || busy || starting || !canSend || filesPending} onClick={() => send('queue')}>
                  Queue
                </button>
              )}
              <button type="submit" class="send" aria-label={running ? 'Steer' : 'Send'} title={starting ? 'Starting…' : running ? 'Steer' : 'Send'} disabled={!online || busy || starting || !canSend || filesPending}>
                <IconArrowUp size={18} />
              </button>
            </div>
          </div>
        </form>
      )}

      {viewing && <ImageViewer conn={conn} img={viewing} onClose={() => setViewing(null)} />}
      {picking && (
        <Portal>
          <TabPicker tabs={tabs} selected={refs} onToggle={(id) => setRefs((r) => (r.includes(id) ? r.filter((x) => x !== id) : [...r, id]))} onDone={() => setPicking(false)} />
        </Portal>
      )}
    </section>
  );
}

/** Files per message (the bridge's limit too). */
const MAX_FILES = 10;

/** Sent steers: small user bubbles marked "steered". */
function Receipts({ items }: { items: Receipt[] }) {
  return (
    <>
      {items.map((x) => (
        <p key={x.id} class="bubble user receipt">
          <small class="receipt-tag">steered</small>
          {x.text}
        </p>
      ))}
    </>
  );
}
