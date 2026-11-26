import type { AgentEvent, AgentSessionSummary, DialogInfo, DriverKind, PageState, TabInfo, Viewport } from '@beside/protocol';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { BridgeConnection, type ConnState } from './net/connection.ts';
import { useAgentOptions, useRunPrefs } from './state/options.ts';
import { ChatSheet } from './ui/ChatSheet.tsx';
import { DialogModal } from './ui/DialogModal.tsx';
import { PairScreen } from './ui/PairScreen.tsx';
import { TabSheet } from './ui/TabSheet.tsx';
import { TopBar } from './ui/TopBar.tsx';
import { FrameCanvas } from './viewport/FrameCanvas.tsx';
import { KeyboardProxy } from './viewport/KeyboardProxy.tsx';

const TOKEN_KEY = 'beside.token';

function readToken(): string | null {
  const m = /[#&]token=([^&]+)/.exec(location.hash);
  if (m) {
    const t = decodeURIComponent(m[1]!);
    safe(() => localStorage.setItem(TOKEN_KEY, t));
    history.replaceState(null, '', location.pathname + location.search); // keep the secret out of history
    return t;
  }
  return safe(() => localStorage.getItem(TOKEN_KEY)) ?? null;
}

export function App() {
  const [token, setToken] = useState(readToken);
  const [pairError, setPairError] = useState<string>();
  if (!token) {
    return (
      <PairScreen
        error={pairError}
        onPair={(t) => {
          safe(() => localStorage.setItem(TOKEN_KEY, t));
          setToken(t);
        }}
      />
    );
  }
  return (
    <Remote
      token={token}
      onUnauthorized={() => {
        safe(() => localStorage.removeItem(TOKEN_KEY));
        setPairError('The bridge rejected this token.');
        setToken(null);
      }}
    />
  );
}

function Remote({ token, onUnauthorized }: { token: string; onUnauthorized: () => void }) {
  const conn = useMemo(() => new BridgeConnection(token), [token]);
  const [conState, setConState] = useState<ConnState>('connecting');
  const [driver, setDriver] = useState<{ kind: DriverKind | null; status: string; detail?: string; touch: boolean; profileId: string | null }>({
    kind: null,
    status: 'connecting',
    touch: false,
    profileId: null,
  });
  const [tabs, setTabs] = useState<TabInfo[]>([]);
  const [page, setPage] = useState<PageState | null>(null);
  // ?tab=<targetId> deep-links to a specific tab instead of the active one.
  const [streamTab, setStreamTabState] = useState<string | null>(() => new URLSearchParams(location.search).get('tab'));
  // The tab we *want* to stream; restarts (reconnect, profile switch) reuse it, with fallback.
  const wantTab = useRef<string | null>(streamTab);
  const setStreamTab = (id: string | null) => {
    wantTab.current = id;
    setStreamTabState(id);
  };
  const [busy, setBusy] = useState<'new-tab' | 'profile' | null>(null);
  const [lastInputAt, setLastInputAt] = useState(0);
  const [dialogs, setDialogs] = useState<DialogInfo[]>([]);
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [stats, setStats] = useState({ fps: 0, latencyMs: 0 });
  const [showTabs, setShowTabs] = useState(false);
  // Tab switch in progress: the old picture is cleared and an overlay waits for the first frame.
  const [switching, setSwitching] = useState<{ tabId: string; streamId: number | null } | null>(null);
  const [kbd, setKbd] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((t) => (t === msg ? null : t)), 5000);
  }, []);

  const viewport = (): Viewport => {
    const r = stageRef.current!.getBoundingClientRect();
    return { width: Math.round(r.width), height: Math.round(r.height), dpr: Math.min(2, window.devicePixelRatio || 1), mobile: true };
  };

  const startView = useCallback(
    async (tabId?: string, opts: { quiet?: boolean } = {}) => {
      try {
        const r = await conn.request('view.start', { tabId, viewport: viewport() });
        setStreamTab(r.tabId);
        // Old sessions' tabs are usually closed: falling back is expected there, so stay quiet.
        if (r.fellBack && !opts.quiet) notify('That tab is no longer open. Showing the active tab instead.');
      } catch (e) {
        notify((e as Error).message);
      }
    },
    [conn],
  );

  useEffect(() => {
    const offs = [
      conn.onState((s) => {
        setConState(s);
        if (s === 'unauthorized') onUnauthorized();
      }),
      conn.on('driver.state', (m) => setDriver({ kind: m.driver, status: m.status, detail: m.detail, touch: m.capabilities.touch, profileId: m.profileId })),
      conn.on('tabs.state', (m) => setTabs(m.tabs)),
      conn.on('page.state', (m) => setPage(m.page)),
      conn.on('view.started', (m) => {
        setStreamTab(m.tabId);
        setSwitching((w) => (w ? { ...w, streamId: m.streamId } : w));
      }),
      conn.on('view.stopped', (m) => {
        if (m.reason !== 'client' && m.reason !== 'driver_lost' && document.visibilityState === 'visible') setTimeout(() => void startView(), 1000);
      }),
      conn.on('dialog.open', (m) => setDialogs((d) => [...d.filter((x) => x.id !== m.dialog.id), m.dialog])),
      conn.on('dialog.closed', (m) => setDialogs((d) => d.filter((x) => x.id !== m.dialogId))),
      conn.on('agent.event', (m) =>
        setEvents((evs) => (evs.some((e) => e.runId === m.event.runId && e.seq === m.event.seq) ? evs : [...evs, m.event].slice(-1000))),
      ),
      conn.on('error', (m) => notify(m.error.message)),
    ];
    conn.connect();
    return () => {
      offs.forEach((off) => off());
      conn.close();
    };
  }, [conn]);

  // (Re)start the stream whenever we are connected and the browser driver is ready.
  useEffect(() => {
    if (conState === 'open' && driver.status === 'ready') void startView(wantTab.current ?? undefined, { quiet: true });
  }, [conState, driver.status, driver.profileId]);

  // Pause streaming in the background: saves laptop CPU, phone battery and tailnet bandwidth.
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'hidden') conn.send({ t: 'view.stop' });
      else if (conn.state === 'open') void startView(wantTab.current ?? undefined);
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [conn, streamTab]);

  // Keep the remote viewport matched to the stage (rotation, keyboard, browser chrome).
  useEffect(() => {
    let t: number | undefined;
    const ro = new ResizeObserver(() => {
      clearTimeout(t);
      t = window.setTimeout(() => conn.send({ t: 'view.resize', viewport: viewport() }), 300);
    });
    ro.observe(stageRef.current!);
    return () => ro.disconnect();
  }, [conn]);

  const agentOpts = useAgentOptions(conn, conState);
  const [prefs, setPrefs] = useRunPrefs(agentOpts);

  const switchProfile = async (profileId: string) => {
    setBusy('profile');
    try {
      await conn.request('browser.profile', { profileId });
      setTabs(await conn.request('tabs.list', {}));
    } catch (e) {
      notify((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  // Opening a session: follow its profile, then stream the tab the agent works in.
  const openSession = async (s: AgentSessionSummary) => {
    wantTab.current = s.anchorTargetId ?? null;
    if (s.profileId && driver.profileId && s.profileId !== driver.profileId) {
      setPrefs({ profileId: s.profileId });
      await switchProfile(s.profileId); // the driver-ready effect restarts the view on wantTab
    } else if (s.anchorTargetId && s.anchorTargetId !== streamTab) {
      await startView(s.anchorTargetId, { quiet: true });
    }
  };

  const status =
    conState !== 'open'
      ? { tone: 'bad' as const, label: conState }
      : driver.status !== 'ready'
        ? { tone: 'warn' as const, label: `browser ${driver.status}${driver.detail ? `: ${driver.detail}` : ''}` }
        : { tone: 'ok' as const, label: `${driver.kind} · ${stats.fps} fps · ${stats.latencyMs} ms · rtt ${conn.rttMs} ms` };

  return (
    <div class="app">
      <TopBar
        page={page}
        tabCount={tabs.length}
        status={status}
        onKeyboard={() => setKbd((k) => !k)}
        onTabs={() => {
          setShowTabs(true);
          void conn.request('tabs.list', {}).then(setTabs, () => {});
        }}
        onNav={(action, url) => void conn.request('nav', { action, url }).catch((e) => notify(e.message))}
      />
      <div class="stage" ref={stageRef} onPointerDownCapture={() => setLastInputAt(Date.now())}>
        <FrameCanvas
          conn={conn}
          touch={driver.touch}
          resetKey={`${driver.profileId}:${driver.status}:${streamTab ?? ''}`}
          onStats={setStats}
          onFirstFrame={(id) => setSwitching((w) => (w && (w.streamId === null || id >= w.streamId) ? null : w))}
        />
        {switching && conState === 'open' && driver.status === 'ready' && <div class="overlay delayed">Opening tab…</div>}
        {conState !== 'open' && <div class="overlay">{conState === 'reconnecting' ? 'Reconnecting…' : 'Connecting…'}</div>}
        {conState === 'open' && driver.status !== 'ready' && <div class="overlay">{status.label}</div>}
      </div>
      <div class="chat-spacer" />
      <ChatSheet
        conn={conn}
        events={events}
        online={conState === 'open'}
        opts={agentOpts}
        prefs={prefs}
        onPrefs={setPrefs}
        tabs={tabs}
        lastInputAt={lastInputAt}
        onOpenSession={(s) => void openSession(s)}
        onError={notify}
      />
      <KeyboardProxy
        conn={conn}
        open={kbd}
        onClose={() => {
          setKbd(false);
          setLastInputAt(Date.now());
        }}
      />
      {showTabs && (
        <TabSheet
          tabs={tabs}
          currentTabId={streamTab}
          opts={agentOpts}
          profileId={driver.profileId}
          busy={busy}
          onProfile={(id) => {
            wantTab.current = null; // a new profile has its own tabs: start on its active one
            void switchProfile(id);
          }}
          onDismiss={() => setShowTabs(false)}
          onActivate={(id) => {
            setShowTabs(false);
            if (id !== streamTab) setSwitching({ tabId: id, streamId: null });
            // A sleeping tab comes back under a new id: keep that one, or a restart would reopen it again.
            void conn.request('tabs.activate', { tabId: id }).then(
              (r) => {
                setStreamTab(r.tabId ?? id);
                if (r.streamId === null) setSwitching(null); // not streaming: nothing to wait for
              },
              (e) => {
                setSwitching(null);
                notify(e.message);
              },
            );
          }}
          onClose={(id) => void conn.request('tabs.close', { tabId: id }).catch((e) => notify(e.message))}
          onNew={() => {
            setBusy('new-tab');
            void conn
              .request('tabs.create', {})
              .then((t) => startView(t.id), (e) => notify(e.message))
              .finally(() => {
                setBusy(null);
                setShowTabs(false);
              });
          }}
        />
      )}
      {dialogs[0] && (
        <DialogModal
          key={dialogs[0].id}
          dialog={dialogs[0]}
          onRespond={(accept, promptText) => {
            const id = dialogs[0]!.id;
            conn.send({ t: 'dialog.respond', dialogId: id, accept, promptText });
            setDialogs((d) => d.filter((x) => x.id !== id));
          }}
        />
      )}
      {toast && (
        <div class="toast" role="status" onClick={() => setToast(null)}>
          {toast}
        </div>
      )}
    </div>
  );
}

function safe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}
