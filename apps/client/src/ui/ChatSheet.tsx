import type { AgentEvent, AgentOptions, AgentSessionSummary, HistoryImage, HistoryTurn, RunMeta, TabInfo } from '@beside/protocol';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { BridgeConnection } from '../net/connection.ts';
import { findModel, profileLabel, type RunPrefs } from '../state/options.ts';
import { HistoryTurns, ImageViewer, Markdown, UserMessage } from './History.tsx';
import { RunOptions, RunOptionsSummary } from './RunOptions.tsx';
import { SessionsList } from './SessionsList.tsx';
import { TabPicker } from './TabPicker.tsx';
import { IconArrowUp, IconPlus } from './icons.tsx';
import { TabCards } from './tabs.tsx';

type Snap = 'peek' | 'half' | 'full';

interface Run {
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

interface Props {
  conn: BridgeConnection;
  events: AgentEvent[];
  online: boolean;
  opts: AgentOptions | null;
  prefs: RunPrefs;
  onPrefs: (patch: Partial<RunPrefs>) => void;
  tabs: TabInfo[];
  /** Last time the user touched the canvas or typed into the page. */
  lastInputAt: number;
  /** A session was opened from the list: switch profile and stream its tab. */
  onOpenSession: (s: AgentSessionSummary) => void;
  onError: (msg: string) => void;
}

/**
 * Agent chat bottom sheet. Collapsing it to `peek` is the "take control" gesture: the canvas
 * underneath is fully interactive. "Hand back" appears once the user actually took control.
 *
 * `selected`: undefined = follow the latest run, null = composing a new session, string = session id.
 */
export function ChatSheet({ conn, events, online, opts, prefs, onPrefs, tabs, lastInputAt, onOpenSession, onError }: Props) {
  const [snap, setSnap] = useState<Snap>('peek');
  const [view, setView] = useState<'chat' | 'sessions'>('chat');
  const [draft, setDraft] = useState('');
  const [selected, setSelected] = useState<string | null | undefined>(undefined);
  const [opened, setOpened] = useState<{ id: string; title: string; at: number } | null>(null);
  const [history, setHistory] = useState<{ sessionId: string; turns: HistoryTurn[]; hasMore: boolean; loading: boolean; loadedAt: number } | null>(null);
  const [viewing, setViewing] = useState<HistoryImage | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  /** Scroll anchoring: keep the view still when older turns are prepended, else stick to the bottom. */
  const scrollFix = useRef<{ mode: 'bottom' } | { mode: 'keep'; fromBottom: number } | null>(null);
  const [optsOpen, setOptsOpen] = useState(false);
  const [refs, setRefs] = useState<string[]>([]);
  const [picking, setPicking] = useState(false);
  const drag = useRef<{ y: number; snap: Snap } | null>(null);

  const runs = useMemo(() => groupRuns(events), [events]);
  const latest = runs[runs.length - 1];
  const sessionId = selected === null ? null : (selected ?? latest?.sessionId ?? null);
  const sessionRuns = selected === null ? [] : sessionId ? runs.filter((r) => r.sessionId === sessionId || (!r.sessionId && r === latest && selected === undefined)) : runs;
  const hist = history && history.sessionId === sessionId ? history : null;
  // A finished run is part of the transcript once history was (re)loaded after it ended.
  const visible = sessionRuns.filter((r) => !(hist && r.done && r.doneAt !== undefined && r.doneAt <= hist.loadedAt));
  const running = sessionId ? runs.some((r) => !r.done && r.sessionId === sessionId) : !!latest && !latest.done && !latest.sessionId;
  const runningIds = useMemo(() => new Set(runs.filter((r) => !r.done && r.sessionId).map((r) => r.sessionId!)), [runs]);
  const isNew = sessionId === null;
  const lastActivity = Math.max(opened?.id === sessionId ? opened.at : 0, ...sessionRuns.map((r) => r.startedAt));
  const showHandBack = !!sessionId && !running && lastInputAt > lastActivity && lastActivity > 0;
  const refTabs = refs.flatMap((id) => tabs.filter((t) => t.id === id));

  const loadHistory = async (sid: string, older: boolean) => {
    const cur = history?.sessionId === sid ? history : null;
    if (older && (!cur || !cur.hasMore || cur.loading)) return;
    setHistory((h) => (h?.sessionId === sid ? { ...h, loading: true } : { sessionId: sid, turns: [], hasMore: false, loading: true, loadedAt: 0 }));
    try {
      const before = older ? cur!.turns[0]?.index : undefined;
      const r = await conn.request('agent.history', { sessionId: sid, before, limit: 8 });
      const el = logRef.current;
      scrollFix.current = older && el ? { mode: 'keep', fromBottom: el.scrollHeight - el.scrollTop } : { mode: 'bottom' };
      setHistory((h) => ({
        sessionId: sid,
        turns: older && h?.sessionId === sid ? [...r.turns, ...h.turns] : r.turns,
        hasMore: r.hasMore,
        loading: false,
        loadedAt: older && h?.sessionId === sid ? h.loadedAt : Date.now(),
      }));
    } catch (e) {
      setHistory((h) => (h?.sessionId === sid ? { ...h, loading: false } : h));
      onError((e as Error).message);
    }
  };

  // Load the transcript whenever the chat shows a (different) session.
  useEffect(() => {
    if (sessionId && history?.sessionId !== sessionId) void loadHistory(sessionId, false);
  }, [sessionId]);

  // When a run of this session finishes, reload so its steps and images come from the transcript.
  const lastDone = Math.max(0, ...sessionRuns.map((r) => r.doneAt ?? 0));
  useEffect(() => {
    if (!sessionId || !lastDone) return;
    const t = setTimeout(() => void loadHistory(sessionId, false), 800); // let Aside flush messages.jsonl
    return () => clearTimeout(t);
  }, [lastDone]);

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

  const send = async (mode: 'run' | 'steer' | 'queue') => {
    const prompt = draft.trim();
    if (!prompt) return;
    const tabRefs = refs.length ? refs : undefined;
    setDraft('');
    setRefs([]);
    setOptsOpen(false);
    if (mode === 'run' && isNew) {
      const model = findModel(opts?.models ?? [], prefs.model);
      await call(
        conn.request('agent.run', {
          prompt,
          profileId: prefs.profileId ?? undefined,
          model: prefs.model ?? undefined,
          effort: prefs.effort ?? undefined,
          speed: prefs.fast && model?.fastMode ? 'fast' : undefined,
          skills: prefs.skills.length ? prefs.skills : undefined,
          tabRefs,
        }),
      );
      setSelected(undefined); // follow the run we just started; its session id arrives shortly
    } else if (mode === 'run') {
      await call(conn.request('agent.run', { prompt, sessionId: sessionId!, tabRefs }));
    } else if (sessionId) {
      await call(conn.request(mode === 'steer' ? 'agent.steer' : 'agent.queue', { sessionId, prompt, tabRefs }));
    }
    if (snap === 'peek') setSnap('half');
  };

  const openSession = async (s: AgentSessionSummary) => {
    setSelected(s.id);
    setView('chat');
    setOpened({ id: s.id, title: s.title, at: Date.now() });
    onOpenSession(s);
  };

  const startNew = () => {
    setSelected(null);
    setView('chat');
    setOpened(null);
    setOptsOpen(true);
    setSnap('full');
  };

  const onHandleDown = (e: PointerEvent) => {
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { y: e.clientY, snap };
  };
  const onHandleUp = (e: PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    const dy = e.clientY - d.y;
    const order: Snap[] = ['peek', 'half', 'full'];
    const i = order.indexOf(d.snap);
    if (Math.abs(dy) < 10) setSnap(order[(i + 1) % 3]!);
    else setSnap(order[Math.max(0, Math.min(2, i + (dy < 0 ? 1 : -1)))]!);
  };
  const stop = (e: Event) => e.stopPropagation();

  const title = view === 'sessions' ? 'Sessions' : running ? 'Agent working…' : isNew ? 'New session' : sessionId ? (opened?.id === sessionId ? opened.title : 'Agent') : 'Ask Aside';

  return (
    <section class={`chat ${snap}`} aria-label="Agent chat">
      <div class="handle" onPointerDown={onHandleDown} onPointerUp={onHandleUp}>
        <span class="grip" />
        <div class="chat-head">
          <strong class="ellipsis">{title}</strong>
          {view === 'chat' && showHandBack && (
            <button class="pill small" onPointerDown={stop} onClick={() => call(conn.request('agent.handback', { sessionId: sessionId! }))} title="Tell the agent you finished the manual step">
              Hand back
            </button>
          )}
          {view === 'chat' && running && sessionId && (
            <button class="pill small danger" onPointerDown={stop} onClick={() => call(conn.request('agent.stop', { sessionId }))}>
              Stop
            </button>
          )}
          <button
            class="pill small ghost"
            onPointerDown={stop}
            onClick={() => {
              setView(view === 'sessions' ? 'chat' : 'sessions');
              setSnap('full');
            }}
          >
            {view === 'sessions' ? 'Chat' : 'Sessions'}
          </button>
        </div>
      </div>

      {view === 'sessions' ? (
        <SessionsList conn={conn} opts={opts} runningIds={runningIds} onOpen={openSession} onNew={startNew} onError={onError} />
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
          {hist && <HistoryTurns conn={conn} turns={hist.turns} tabs={tabs} onImage={setViewing} />}
          {visible.map((r) => (
            <article key={r.runId}>
              <UserMessage text={r.prompt} refs={r.meta?.tabRefs ?? []} open={tabs} />
              <RunCaption meta={r.meta} opts={opts} />
              {r.logs.length > 0 && (
                <details class="steps" open={!r.done}>
                  <summary>{r.done ? `${r.logs.length} step${r.logs.length === 1 ? '' : 's'}` : r.logs[r.logs.length - 1]}</summary>
                  <pre>{r.logs.slice(-80).join('\n')}</pre>
                </details>
              )}
              {r.answer && <Markdown conn={conn} text={r.answer} class="bubble agent md" onImage={setViewing} />}
              {r.failed && !r.answer && <p class="bubble agent err">Run failed. Check the steps above.</p>}
            </article>
          ))}
          {isNew && !optsOpen && <p class="muted small center">New session in {profileLabel(opts, prefs.profileId) || 'the default profile'}.</p>}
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
          {isNew && optsOpen && <RunOptions opts={opts} prefs={prefs} onChange={onPrefs} />}
          <div class="composer-card">
            <TabCards tabs={refTabs} open={tabs} onRemove={(id) => setRefs((r) => r.filter((x) => x !== id))} />
            <textarea
              rows={1}
              value={draft}
              placeholder={running ? 'Steer the agent…' : isNew ? 'What should Aside do?' : sessionId ? 'Follow up…' : 'Ask Aside to do something…'}
              onFocus={() => snap === 'peek' && setSnap('half')}
              onInput={(e) => {
                const v = (e.target as HTMLTextAreaElement).value;
                // Typing "@" at a word start opens the tab picker, like mentioning a file.
                if (v.endsWith('@') && (v.length === 1 || /\s@$/.test(v))) {
                  setDraft(v.slice(0, -1));
                  setPicking(true);
                } else setDraft(v);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                  e.preventDefault();
                  void send(running ? 'steer' : 'run');
                }
              }}
            />
            <div class="composer-tools">
              <button type="button" class="tool" aria-label="Reference a tab" title="Reference a tab (@)" onClick={() => setPicking(true)}>
                <IconPlus size={18} />
              </button>
              {isNew && !optsOpen && <RunOptionsSummary opts={opts} prefs={prefs} onClick={() => setOptsOpen(true)} />}
              <span class="spacer" />
              {running && (
                <button type="button" class="pill small ghost" disabled={!online || !draft.trim()} onClick={() => send('queue')}>
                  Queue
                </button>
              )}
              <button type="submit" class="send" aria-label={running ? 'Steer' : 'Send'} title={running ? 'Steer' : 'Send'} disabled={!online || !draft.trim()}>
                <IconArrowUp size={18} />
              </button>
            </div>
          </div>
        </form>
      )}

      {viewing && <ImageViewer conn={conn} img={viewing} onClose={() => setViewing(null)} />}
      {picking && (
        <TabPicker tabs={tabs} selected={refs} onToggle={(id) => setRefs((r) => (r.includes(id) ? r.filter((x) => x !== id) : [...r, id]))} onDone={() => setPicking(false)} />
      )}
    </section>
  );
}

function RunCaption({ meta, opts }: { meta?: RunMeta; opts: AgentOptions | null }) {
  if (!meta) return null;
  const model = meta.model ? (findModel(opts?.models ?? [], meta.model)?.name ?? meta.model.split('/')[1]) : null;
  const parts = [profileLabel(opts, meta.profileId), model, meta.effort, meta.speed === 'fast' ? 'fast' : null, meta.skills?.length ? `skills: ${meta.skills.join(', ')}` : null].filter(Boolean);
  if (!parts.length) return null;
  return (
    <div class="caption">
      <small>{parts.join(' · ')}</small>
    </div>
  );
}

function groupRuns(events: AgentEvent[]): Run[] {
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
