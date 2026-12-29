import type { AgentEvent, AgentSessionSummary, DialogInfo, DriverKind, PageState, QueuedMessage, ScreenshotViewport, TabInfo, VideoCodec, ViewMode, Viewport } from '@aside-tether/protocol';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { BridgeConnection, connMessage, unauthorizedMessage, type ConnState } from './net/connection.ts';
import { appendAgentEvent, applyAgentState, approvalBanner, approvalKey, type RunState } from './state/agent-events.ts';
import { optionsForProfile, useAgentOptions, useRunPrefs } from './state/options.ts';
import { caughtUp, noSwitch, passingThrough, sessionProfilePlan, switchTo, type ProfileSwitches } from './state/profile.ts';
import { BookmarkMemory, type TabSheetMode } from './state/bookmarks.ts';
import { agentTab, openTab } from './state/tab-sheet.ts';
import { TRYING_LINK_NOTICE, pairWithLink, rejected, storedPairing, tokenFromHash, unpaired, welcomed, type Pairing } from './state/token.ts';
import { adoptStream, effectiveChoice, fpsOverlay, htmlBlockedFor, retryHtmlAt, toastBlockedOnce, isOwnChoice, leaveStream, loadDisplay, loadSharpness, loadShowFps, loadTabsHold, loadView, saveDisplay, saveSharpness, saveShowFps, saveTabsHold, saveView, streamDpr, streamStats, tapChoice, videoSetting, viewMode, viewSetting, type Display, type Sharpness, type ViewChoice, type ViewPref } from './state/settings.ts';
import { applyTheme, loadTheme, saveTheme, type ThemePref } from './state/theme.ts';
import { chooseCodec, chooseTransport, deviceDecodesH264, deviceDoesRtc, effectiveCodec, h264Offered, loadVideoPref, noStats, rtcOffered, saveVideoPref, startCodec, statsLine, type Transport, type VideoPref, type VideoStats } from './state/video.ts';
import { loadLastTab, saveLastTab, startTab } from './state/last-tab.ts';
import { afterActivate, applied, asking, autoStart, bump, choose, failed, initialView, profileSeen, reduceDialogs, retryAfterClose, sessionAnchor, startFor, started, stopped, switchRefused, unasked, type StartKind, type ViewIntent } from './state/view.ts';
import { ChatSheet } from './ui/ChatSheet.tsx';
import { BugReportSheet } from './ui/BugReportSheet.tsx';
import { DialogModal } from './ui/DialogModal.tsx';
import { PairScreen } from './ui/PairScreen.tsx';
import { Portal } from './ui/RunOptions.tsx';
import { ScreenshotOverlay } from './ui/ScreenshotOverlay.tsx';
import { SettingsSheet } from './ui/SettingsSheet.tsx';
import { TabSheet } from './ui/TabSheet.tsx';
import { TopBar } from './ui/TopBar.tsx';
import { DomView } from './domview/DomView.tsx';
import { FrameCanvas } from './viewport/FrameCanvas.tsx';
import { KeyboardProxy } from './viewport/KeyboardProxy.tsx';

const TOKEN_KEY = 'tether.token';

/**
 * The token of a `#token=` pairing link, taken out of the URL. It is stored at once when nothing else
 * is; with another token stored it is on trial until the bridge takes it. Null when the hash carries none.
 */
function takeHashToken(): Pairing | null {
  const { found, token: t } = tokenFromHash(location.hash);
  if (found) history.replaceState(null, '', location.pathname + location.search); // keep the secret out of history
  if (!t) return null;
  return safe(() => pairWithLink(localStorage, TOKEN_KEY, t)) ?? { token: t, unproven: false };
}

function readPairing(): Pairing {
  // A malformed hash token is ignored: fall back to the stored one (or the pair screen). A link's token that
  // was on trial when the page was loaded again (the bridge had not answered yet) is tried again.
  return takeHashToken() ?? safe(() => storedPairing(localStorage, TOKEN_KEY)) ?? { token: null, unproven: false };
}

export function App() {
  const [pairing, setPairingState] = useState(readPairing);
  // The handlers below are called by a connection that was set up renders ago: they read the pairing of now.
  const live = useRef(pairing);
  const setPairing = (p: Pairing) => {
    live.current = p;
    setPairingState(p);
  };
  const token = pairing.token;
  const [pairError, setPairError] = useState<string>();
  // A pairing link opened in a tab that already runs the app only changes the hash: the page does not load again.
  useEffect(() => {
    const onHash = () => {
      const p = takeHashToken();
      if (!p) return;
      setPairError(undefined);
      setPairing(p);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  if (!token) {
    return (
      <PairScreen
        error={pairError}
        onPair={(t) => {
          safe(() => localStorage.setItem(TOKEN_KEY, t));
          setPairing({ token: t, unproven: false });
        }}
      />
    );
  }
  return (
    <Remote
      key={token} // a new pairing link starts over, as a page load with it would
      token={token}
      notice={pairing.notice}
      trying={pairing.unproven}
      // The bridge took a pairing link's token: only now it replaces the stored one.
      onWelcome={() => {
        const p = safe(() => welcomed(localStorage, TOKEN_KEY, live.current));
        if (p && p !== live.current) setPairing(p);
      }}
      onUnauthorized={() => {
        // A refused pairing link leaves the stored token alone: this tab goes back to it and says so.
        // Another tab may have paired again meanwhile: its token stays stored and this tab uses it.
        // That one being rejected too ends here: it is the stored token then, and it is removed.
        const next = safe(() => rejected(localStorage, TOKEN_KEY, live.current)) ?? { token: null, unproven: false };
        if (!next.token) setPairError(unauthorizedMessage());
        setPairing(next);
      }}
      onUnpair={() => {
        setPairError(undefined);
        setPairing(safe(() => unpaired(localStorage, TOKEN_KEY)) ?? { token: null, unproven: false });
      }}
    />
  );
}

interface RemoteProps {
  token: string;
  /** Shown once when this connection starts (a refused pairing link went back to the stored token). */
  notice?: string;
  /** The token is a pairing link's, on trial: the bridge has not taken it yet. */
  trying?: boolean;
  onWelcome: () => void;
  onUnauthorized: (reason: string) => void;
  /** The Menu's "Unpair this phone", confirmed. */
  onUnpair: () => void;
}

function Remote({ token, notice, trying, onWelcome, onUnauthorized, onUnpair }: RemoteProps) {
  const conn = useMemo(() => new BridgeConnection(token), [token]);
  const [conState, setConState] = useState<ConnState>('connecting');
  const [driver, setDriver] = useState<{ kind: DriverKind | null; status: string; detail?: string; touch: boolean; profileId: string | null; codecs?: VideoCodec[]; rtc?: boolean; dom?: boolean }>({
    kind: null,
    status: 'connecting',
    touch: false,
    profileId: null,
  });
  const [tabs, setTabs] = useState<TabInfo[]>([]);
  const [page, setPage] = useState<PageState | null>(null);
  // ?tab=<targetId> deep-links to a specific tab; without one the app reopens on the tab it streamed
  // last. When either is gone the user picks a tab; the active tab is never shown in its place (B-109).
  const [boot] = useState(() => startTab(location.search, loadLastTab()));
  // The tab streamed on this phone: none until a start succeeds (the boot tab is only wanted, below).
  const [streamTab, setStreamTab] = useState<string | null>(null);
  // The tab the user *wants* to stream; restarts (reconnect, wake, tab closed) ask for exactly that
  // tab. When it is gone the user picks another one: no other tab is ever shown in its place.
  const view = useRef<ViewIntent>(initialView(boot.tabId, boot.profile, boot.restored));
  const [needPick, setNeedPick] = useState(false);
  /** Choice number of a failed start whose Retry stays on the stage until a start succeeds or the user chooses again. */
  const [retryGen, setRetryGen] = useState<number | null>(null);
  const retryGenRef = useRef<number | null>(null);
  const offerRetry = (gen: number | null) => {
    retryGenRef.current = gen;
    setRetryGen(gen);
  };
  const setView = (v: ViewIntent) => {
    view.current = v;
    setNeedPick(v.needsPick);
    if (retryGenRef.current !== null && (v.gen !== retryGenRef.current || v.streaming !== null)) offerRetry(null);
    // The tab on screen is the one the app reopens on.
    if (v.want !== null && v.streaming === v.want) saveLastTab({ tabId: v.want, profile: v.profile });
  };
  const profileRef = useRef<string | null>(null);
  /** This phone's own profile switches: the profile it last asked for, and which reply still counts. */
  const switches = useRef<ProfileSwitches>(noSwitch);
  /** What a refused switch goes back to: the intent and bridge profile from before the pending switches. */
  const switchBase = useRef<{ before: ViewIntent; from: string | null } | null>(null);
  /** Choice number of this phone's latest new-tab open; null = none is on its way. */
  const opens = useRef<number | null>(null);
  const driverReady = useRef(false);
  /** `gen` of a profile switch of ours that settled while its tab had not been asked for (`unasked`). */
  const [owedStart, setOwedStart] = useState(-1);
  /** The next `driver.state` is the first one on this connection (the welcome snapshot). */
  const firstState = useRef(true);
  const closeTimer = useRef<number | undefined>(undefined);
  const [busy, setBusy] = useState<'new-tab' | 'profile' | null>(null);
  const [lastInputAt, setLastInputAt] = useState(0);
  const inputAt = useRef(0);
  const [dialogs, setDialogs] = useState<DialogInfo[]>([]);
  const [events, setEvents] = useState<AgentEvent[]>([]);
  // agent.state is judged against the events received before it, so both are tracked eagerly.
  const eventsRef = useRef<AgentEvent[]>([]);
  const [runState, setRunState] = useState<RunState | null>(null);
  const [queued, setQueued] = useState<QueuedMessage[]>([]);
  /** Prompt set (approvalKey) the user hid; a new prompt shows the banner again. */
  const [dismissedApproval, setDismissedApproval] = useState<string | null>(null);
  const runStateRef = useRef<RunState | null>(null);
  const [stats, setStats] = useState<VideoStats>(noStats);
  // Video transport and codec: the user's choice; H.264 is used only when the bridge offers it and this device decodes it.
  const [videoPref, setVideoPref] = useState<VideoPref>(loadVideoPref);
  const [deviceH264, setDeviceH264] = useState(false);
  const codec = effectiveCodec(videoPref, driver.codecs, deviceH264);
  // WebRTC: H.264 over a track, when the bridge runs with --rtc and this browser can.
  const rtcOk = rtcOffered(driver.rtc, h264Offered(driver.codecs, deviceH264), deviceDoesRtc());
  const rtcOn = rtcOk && videoPref.transport === 'rtc' && codec === 'h264';
  const codecRef = useRef(codec);
  codecRef.current = codec;
  /** What the bridge sends this socket now (a new socket starts with JPEG). */
  const bridgeCodec = useRef<VideoCodec>('jpeg');
  const [showTabs, setShowTabs] = useState(false);
  const [tabSheetMode, setTabSheetMode] = useState<TabSheetMode>('tabs');
  const [bookmarkMemory] = useState(() => new BookmarkMemory());
  const [showSettings, setShowSettings] = useState(false);
  const [screenshotVp, setScreenshotVp] = useState<ScreenshotViewport | null>(null);
  const [showBugReport, setShowBugReport] = useState(false);
  const [showFps, setShowFps] = useState(loadShowFps);
  const [tabsHold, setTabsHold] = useState(loadTabsHold);
  const chooseTabsHold = (on: boolean) => {
    setTabsHold(on);
    saveTabsHold(on);
  };
  const [theme, setTheme] = useState<ThemePref>(loadTheme);
  const chooseTheme = (v: ThemePref) => {
    setTheme(v);
    saveTheme(v);
    applyTheme(document, v);
  };
  // Display and Sharp as shown and reported: this phone's saved choice, or the shared stream's while it views one.
  const [sharpness, setSharpness] = useState(loadSharpness);
  const sharpRef = useRef(sharpness);
  sharpRef.current = sharpness;
  const [display, setDisplay] = useState(loadDisplay);
  const displayRef = useRef(display);
  displayRef.current = display;
  /** The saved choice and the stream's (G-020): the latest phone decides Display/Sharp for every viewer. */
  const choice = useRef<ViewChoice>({ saved: { display, sharpness }, stream: null });
  /** This page viewed a stream already: its automatic starts from here on (reconnect, wake, retry) rejoin and take nothing over (B-095), unless a tap is `untold`. */
  const viewedBefore = useRef(false);
  const showChoice = (c: ViewChoice) => {
    choice.current = c;
    const shown = effectiveChoice(c);
    sharpRef.current = shown.sharpness;
    displayRef.current = shown.display;
    setSharpness(shown.sharpness);
    setDisplay(shown.display);
  };
  // HTML mode (M16): Picture or HTML. A tab the bridge cannot mirror shows pictures; the choice stays.
  const [viewPref, setViewPref] = useState<ViewPref>(loadView);
  const [htmlBlocked, setHtmlBlocked] = useState<string | null>(null);
  /** F1: the address Aside refused to read (a frame of another site); HTML is tried again at the next one. */
  const blockedUrl = useRef<string | null>(null);
  /** Tabs already told about a protected frame. */
  const blockedToasted = useRef(new Set<string>());
  const pageRef = useRef(page);
  pageRef.current = page;
  const streamTabRef = useRef(streamTab);
  streamTabRef.current = streamTab;
  useEffect(() => {
    if (htmlBlocked === null || page?.tabId !== htmlBlocked || !retryHtmlAt(blockedUrl.current, page.url)) return;
    blockedUrl.current = null;
    setHtmlBlocked(null);
  }, [page?.url, page?.tabId, htmlBlocked]);
  const mode = viewMode(viewPref, driver.dom, display, htmlBlockedFor(htmlBlocked, streamTab));
  const modeRef = useRef<ViewMode>(mode);
  modeRef.current = mode;
  /** What the bridge sends this socket now (a new socket starts with pictures). */
  const bridgeMode = useRef<ViewMode>('frames');
  // Tab switch in progress: the old picture is cleared and an overlay waits for the first frame.
  const [switching, setSwitching] = useState<{ tabId: string; streamId: number | null } | null>(null);
  const [kbd, setKbd] = useState(false);
  /** Bumped to focus the keyboard proxy again although `kbd` did not change (HTML mode: a tap on another field). */
  const [kbdFocus, setKbdFocus] = useState(0);
  /** The notice on screen, with an action button when it offers one (Gap 2: "Try HTML again"). */
  const [toast, setToast] = useState<{ msg: string; action?: { label: string; run: () => void } } | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  /** The pending removal of the notice on screen: showing a notice again restarts its five seconds. */
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const notify = useCallback((msg: string, action?: { label: string; run: () => void }) => {
    const shown = { msg, ...(action ? { action } : {}) };
    setToast(shown);
    clearTimeout(toastTimer.current);
    // One with a button stays a little longer: it takes a moment to decide.
    toastTimer.current = setTimeout(() => setToast((t) => (t === shown ? null : t)), action ? 8000 : 5000);
  }, []);
  useEffect(() => {
    if (notice) notify(notice);
  }, []);

  const setVideo = (p: VideoPref) => {
    saveVideoPref(p);
    setVideoPref(p);
  };
  const chooseVideoCodec = (c: VideoCodec) => setVideo(chooseCodec(videoPref, c, rtcOk));
  const chooseVideoTransport = (t: Transport) => {
    setVideo(chooseTransport(videoPref, t));
    if (t === 'rtc' && /Android/i.test(navigator.userAgent)) notify('WebRTC needs microphone access once on Android to reach the tailnet. No audio is recorded.');
  };

  // The track did not work (this time): H.264 over the WebSocket goes on; the choice stays.
  const rtcClosed = (reason: string) => notify(`WebRTC stopped (${reason}). Using H.264 over the WebSocket.`);

  const chooseShowFps = (on: boolean) => {
    saveShowFps(on);
    setShowFps(on);
  };

  const chooseSharpness = (v: Sharpness) => {
    // Shown because another phone chose it: the tap makes it this phone's own choice (G-026).
    if (isOwnChoice(choice.current, { sharpness: v })) return;
    saveSharpness(v);
    showChoice(tapChoice(choice.current, { sharpness: v }));
    // Same size, new dpr: the bridge re-renders and re-casts the tab at it. `take`: a choice, for every viewer.
    if (conn.state === 'open' && stageRef.current) conn.send({ t: 'view.resize', viewport: viewport(), take: true });
  };

  const chooseDisplay = (v: Display) => {
    if (isOwnChoice(choice.current, { display: v })) return;
    saveDisplay(v);
    showChoice(tapChoice(choice.current, { display: v }));
    // Phone: the bridge resizes the tab to the stage. Desktop: it gives the tab its laptop size back.
    if (conn.state === 'open' && stageRef.current) conn.send({ t: 'view.resize', viewport: viewport(), take: true });
  };

  const chooseView = (v: ViewPref) => {
    saveView(v);
    setViewPref(v);
    setHtmlBlocked(null);
    blockedUrl.current = null;
  };

  /** Tell the bridge when this socket's mode differs from the one wanted (setting, fallback, reconnect). */
  const syncMode = () => {
    if (conn.state !== 'open') return;
    const want = modeRef.current;
    if (bridgeMode.current === want || (want === 'dom' && !conn.capabilities?.dom)) return;
    bridgeMode.current = want;
    conn.request('view.mode', { mode: want }).catch((e: Error) => {
      if (conn.state !== 'open') return; // a new socket starts over with view.start
      bridgeMode.current = 'frames';
      if (want === 'dom') {
        setHtmlBlocked(streamTabRef.current ?? '');
        notify(`HTML mode is not available (${e.message}). Showing pictures.`);
      }
    });
  };

  // H.264 did not work on this phone: back to JPEG (the picture on screen stays until JPEG paints).
  const videoFailed = (reason: string) => {
    if (codecRef.current !== 'h264') return;
    setVideo({ transport: 'ws', codec: 'jpeg' });
    notify(`H.264 didn't work here (${reason}). Switched back to JPEG.`);
  };

  /** Tell the bridge when this socket's codec differs from the one wanted (setting, fallback, reconnect). */
  const syncCodec = () => {
    if (conn.state !== 'open' || !conn.capabilities?.codecs) return;
    const want = codecRef.current;
    if (bridgeCodec.current === want) return;
    bridgeCodec.current = want;
    conn.request('view.codec', { codec: want }).catch((e: Error) => {
      if (conn.state !== 'open') return; // a new socket starts over with view.start
      bridgeCodec.current = 'jpeg';
      if (want === 'h264') videoFailed(e.message);
    });
  };

  const viewport = (): Viewport => {
    const r = stageRef.current!.getBoundingClientRect();
    const base = { width: Math.round(r.width), height: Math.round(r.height), dpr: streamDpr(sharpRef.current, window.devicePixelRatio || 1) };
    return displayRef.current === 'desktop' ? { ...base, mobile: false, desktop: true } : { ...base, mobile: true };
  };

  // The wanted tab is gone: an empty stage and the tab sheet to pick from.
  const askPick = (effect: 'pick' | 'wait') => {
    setStreamTab(null);
    setSwitching(null);
    if (effect === 'wait') return; // a session's closed tab: do not cover the chat with the sheet
    setTabSheetMode('tabs');
    setShowTabs(true);
    void conn.request('tabs.list', {}).then(setTabs, () => {});
  };

  // A start or tab switch failed. A tab that is gone leaves an empty stage and the tab sheet to pick from,
  // also a missing `?tab=` deep link or remembered tab (with a notice saying which).
  const startFailed = useCallback(
    (e: unknown, gen: number, tabId: string | undefined) => {
      const wasDeepLink = view.current.deepLink;
      const wasRestored = wasDeepLink && view.current.restored;
      const f = failed(view.current, gen, (e as { code?: string }).code, tabId, profileRef.current);
      setView(f.view);
      setSwitching((w) => (w && w.tabId === tabId ? null : w));
      if (f.effect === 'toast') {
        notify((e as Error).message);
        // Nothing streams after the failure: the stage offers the start again until one succeeds or
        // the user chooses something else (setView withdraws it).
        if (f.view.streaming === null) offerRetry(f.view.gen);
      }
      if (f.effect === 'pick' && wasDeepLink) {
        safe(() => {
          const u = new URL(location.href);
          u.searchParams.delete('tab');
          history.replaceState(null, '', u.pathname + u.search + u.hash);
        });
        notify(wasRestored ? 'The tab you had open is closed. Pick a tab.' : 'That linked tab is no longer open. Pick a tab.');
      }
      if (f.effect === 'pick' || f.effect === 'wait') askPick(f.effect);
    },
    [conn],
  );

  /** `gen` ties the start to the user choice it belongs to; automatic restarts use the current one. */
  const startView = useCallback(
    async (tabId?: string, gen = view.current.gen, kind: StartKind = 'explicit') => {
      // Nobody is looking (reconnect, driver recovery or a retry in the background): a start nobody
      // asked for waits. The visibility handler below restarts the view when the page is shown.
      if (kind === 'auto' && document.visibilityState === 'hidden') return;
      try {
        setView(asking(view.current, gen));
        // Not sent at all once the user chose something else (a New tab that opened too late).
        // A Display/Sharp tap made while this phone viewed nothing is a choice: no `rejoin`, the start takes over with it.
        const startMode = conn.capabilities?.dom ? modeRef.current : undefined;
        const result = await startFor((t, p) => conn.request(t, p), () => view.current.gen, gen, tabId, viewport, kind, startCodec(codecRef.current, conn.capabilities?.codecs), startMode, viewedBefore.current && !choice.current.untold);
        if (result === null) return; // the user chose something else meanwhile
        if (result.codec) bridgeCodec.current = result.codec;
        if (result.mode) bridgeMode.current = result.mode;
        syncCodec(); // the setting changed while the start was on its way
        syncMode();
        if (result.showJoinedTabNotice) notify('Another device is using the browser. Showing its tab.');
        setView(applied(view.current, gen, result.tabId, profileRef.current));
        setStreamTab(result.tabId);
      } catch (e) {
        startFailed(e, gen, tabId);
      }
    },
    [conn],
  );

  const restartView = () => {
    const plan = autoStart(view.current, profileRef.current);
    if (plan) void startView(plan.tabId, undefined, 'auto');
  };

  /** The stage's Retry after a failed start (the automatic start, which can join a stream). A tap counts only while nothing was chosen or started since. */
  const retryStart = () => {
    const g = retryGenRef.current;
    if (g === null || view.current.gen !== g || view.current.streaming !== null || conn.state !== 'open' || !driverReady.current) return;
    offerRetry(null); // back if this start fails too
    restartView();
  };

  useEffect(() => {
    const offs = [
      conn.onState((s) => {
        setConState(s);
        // A new `welcome` is followed by a snapshot of the dialogs that are still open: start from none.
        if (s === 'open') {
          firstState.current = true;
          bridgeCodec.current = 'jpeg';
          bridgeMode.current = 'frames';
          setDialogs((d) => reduceDialogs(d, { type: 'connected' }));
          onWelcome();
        } else {
          setView(stopped(view.current));
          offerRetry(null); // the reconnect starts the view again by itself
          showChoice(leaveStream(choice.current));
        }
        if (s === 'unauthorized') onUnauthorized(conn.closeReason);
      }),
      conn.on('driver.state', (m) => {
        // A bridge that came back on another profile does not get that profile's active tab: the user picks.
        // While our own switch is pending the bridge may pass through the profile it was sent to
        // before (A→B→A): that report does not cost the tab wanted in the profile we asked for.
        const onTheWay = !firstState.current && passingThrough(switches.current, m.profileId);
        const seen = onTheWay ? { view: view.current, effect: 'none' as const } : profileSeen(view.current, profileRef.current, m.profileId, firstState.current);
        firstState.current = false;
        profileRef.current = m.profileId;
        driverReady.current = m.status === 'ready';
        setView(seen.view);
        if (seen.effect !== 'none') askPick(seen.effect);
        setDriver({ kind: m.driver, status: m.status, detail: m.detail, touch: m.capabilities.touch, profileId: m.profileId, codecs: m.capabilities.codecs, rtc: m.capabilities.rtc, dom: m.capabilities.dom });
      }),
      conn.on('tabs.state', (m) => setTabs(m.tabs)),
      conn.on('page.state', (m) => setPage(m.page)),
      conn.on('view.started', (m) => {
        setView(started(view.current, m.tabId, profileRef.current));
        setStreamTab(m.tabId);
        viewedBefore.current = true;
        // The stream's Display and Sharp are what this phone shows now; its saved choice is not touched.
        const adopted = adoptStream(choice.current, m.viewport);
        showChoice(adopted.choice);
        if (adopted.notice) notify(adopted.notice);
        // A tap made while this phone viewed nothing (reconnecting, a start not answered yet): the stream is asked to show it.
        if (adopted.take && stageRef.current) conn.send({ t: 'view.resize', viewport: viewport(), take: true });
        if (m.byOther) notify('Another device switched the tab.');
        setSwitching((w) => (w ? { ...w, streamId: m.streamId } : w));
      }),
      conn.on('view.stopped', (m) => {
        setView(stopped(view.current));
        showChoice(leaveStream(choice.current));
        if (m.reason === 'client' || m.reason === 'driver_lost' || document.visibilityState !== 'visible') return;
        // The streamed tab went away: try the same tab once more. A tab the user picks meanwhile wins.
        const gen = view.current.gen;
        clearTimeout(closeTimer.current);
        closeTimer.current = window.setTimeout(() => {
          const plan = retryAfterClose(view.current, gen, profileRef.current);
          if (plan) void startView(plan.tabId, undefined, 'auto');
        }, 1000);
      }),
      conn.on('dialog.open', (m) => setDialogs((d) => reduceDialogs(d, { type: 'open', dialog: m.dialog }))),
      conn.on('dialog.closed', (m) => setDialogs((d) => reduceDialogs(d, { type: 'closed', dialogId: m.dialogId }))),
      conn.on('agent.event', (m) => setEvents((eventsRef.current = appendAgentEvent(eventsRef.current, m.event)))),
      conn.on('agent.queued', (m) => setQueued(m.items)),
      conn.on('agent.state', (m) => setRunState((runStateRef.current = applyAgentState(runStateRef.current, eventsRef.current, m, Date.now())))),
      conn.on('error', (m) => notify(m.error.message)),
      conn.on('dom.state', (m) => {
        if (m.status !== 'unavailable') return;
        // This tab cannot be mirrored: pictures for it (the bridge already stopped its takes).
        const tab = streamTabRef.current ?? '';
        setHtmlBlocked(tab);
        if (m.reason === 'blocked') {
          // Aside will not let anything read this page: pictures until the tab shows another address.
          // The bridge names the address it refused; the page state is the fallback for an older bridge.
          const p = pageRef.current;
          blockedUrl.current = m.url ?? (p && p.tabId === tab ? p.url : null);
          // Once per tab: a new address that is blocked again (a SPA pushing URLs) stays silent.
          if (toastBlockedOnce(blockedToasted.current, tab)) notify('This page embeds a protected frame — showing the picture.', { label: 'Try HTML again', run: () => chooseView('html') });
          return;
        }
        blockedUrl.current = null;
        const why = m.reason === 'too_large' ? 'the page is too large' : m.reason === 'churn' ? 'the page changes too fast' : m.reason === 'error' ? 'the page could not be read' : 'the page does not answer';
        notify(`HTML mode can't show this tab (${why}). Showing pictures.`);
      }),
      // Only input that reached the page counts for "Hand back" (not a bare tap or the keyboard
      // opening and closing). Throttled: a drag or scroll does not re-render on every message.
      conn.onInput(() => {
        const now = Date.now();
        if (now - inputAt.current < 500) return;
        inputAt.current = now;
        setLastInputAt(now);
      }),
    ];
    conn.connect();
    return () => {
      offs.forEach((off) => off());
      clearTimeout(closeTimer.current);
      conn.close();
    };
  }, [conn]);

  useEffect(() => {
    void deviceDecodesH264().then(setDeviceH264);
  }, []);

  // The wanted codec changed while connected (setting, bridge capabilities): switch this socket only.
  useEffect(() => {
    if (conState === 'open') syncCodec();
  }, [codec, conState]);

  // The wanted mode changed (View setting, Display, a tab that cannot be mirrored): this socket only.
  // Runs after the DomView/FrameCanvas swap, so the new view is listening when view.started comes.
  useEffect(() => {
    if (conState === 'open') syncMode();
  }, [mode, conState]);

  // (Re)start the stream whenever we are connected and the browser driver is ready.
  useEffect(() => {
    if (conState === 'open' && driver.status === 'ready') restartView();
  }, [conState, driver.status, driver.profileId]);

  // A switch to the profile the bridge was already on reports nothing, so nothing above runs: the
  // tab chosen with it is started here. This runs after the effect above: a start that one sent
  // for the same choice is not sent twice.
  useEffect(() => {
    if (conState === 'open' && driver.status === 'ready' && unasked(view.current, owedStart)) restartView();
  }, [owedStart]);

  // Pause streaming in the background: saves laptop CPU, phone battery and tailnet bandwidth.
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'hidden') conn.send({ t: 'view.stop' });
      else if (conn.state === 'open') restartView();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [conn, streamTab]);

  // Keep the remote viewport matched to the stage (rotation, keyboard, browser chrome).
  useEffect(() => {
    let t: number | undefined;
    const ro = new ResizeObserver(() => {
      clearTimeout(t);
      t = window.setTimeout(() => conn.send({ t: 'view.resize', viewport: viewport(), take: false }), 300);
    });
    ro.observe(stageRef.current!);
    return () => {
      ro.disconnect();
      clearTimeout(t); // unmounted (e.g. a rejected pairing): the stage is gone
    };
  }, [conn]);

  // Sessions of this profile, read when the tab sheet opens during a live run: the tab the agent works in.
  const [sheetSessions, setSheetSessions] = useState<AgentSessionSummary[]>([]);
  const runningKey = runState ? [...runState.runningSessionIds].sort().join(',') : '';
  useEffect(() => {
    if (!showTabs || !runningKey || conState !== 'open') return setSheetSessions([]);
    let current = true;
    void conn.request('agent.sessions', { profileId: driver.profileId ?? undefined, limit: 50 }).then(
      (r) => current && setSheetSessions(r.items),
      () => current && setSheetSessions([]),
    );
    return () => {
      current = false;
    };
  }, [conn, showTabs, runningKey, driver.profileId, conState]);
  const agentTabId = showTabs ? agentTab(sheetSessions, runState?.runningSessionIds ?? null, tabs, driver.profileId) : null;

  const agentOpts = useAgentOptions(conn, conState);
  const [prefs, setPrefs] = useRunPrefs(agentOpts);
  // The chat's models and skills are those of the chosen profile's Aside account.
  const chatOpts = useMemo(() => optionsForProfile(agentOpts, prefs.profileId), [agentOpts, prefs.profileId]);

  /**
   * Move the bridge to another profile; `tabId` is the tab wanted there (null = its active tab:
   * a new profile has its own tabs).
   * The driver-ready effect restarts the view; when the bridge was on that profile already, the
   * `owedStart` effect does. A refused switch puts the earlier choice back.
   * Only the latest request counts: the reply or error of an older one is dropped (`switchTo`).
   */
  const switchProfile = async (profileId: string, tabId: string | null, soft = false) => {
    // A chain of switches (A→B→A) is refused back to what was there before its first request.
    if (switches.current.pending === null) switchBase.current = { before: view.current, from: profileRef.current };
    const { before, from } = switchBase.current!;
    setView(choose(view.current, tabId, profileId, soft));
    const gen = view.current.gen;
    setBusy('profile');
    const r = await switchTo((t, p) => conn.request(t, p), switches, profileId);
    if (!r) return; // a newer switch was requested: it owns busy, the tab list and the toast
    setBusy(null);
    if (r.tabs) setTabs(r.tabs);
    if (r.error) notify(r.error.message);
    const v = r.switched ? view.current : switchRefused(view.current, before, gen, from, profileRef.current);
    // Reports passed over while the switch was pending: the bridge may have ended up elsewhere.
    const now = caughtUp(v, profileRef.current);
    setView(now);
    if (now !== v && now.streaming === null && conn.state === 'open' && driverReady.current) restartView();
    else if (unasked(now, gen)) setOwedStart(gen);
  };

  // Opening a session: follow its profile, then stream the tab the agent works in.
  // Old sessions' tabs are usually closed: then the stream stays where it is, without a notice.
  const openSession = async (s: AgentSessionSummary) => {
    // Judged against the profile this phone last asked for, not only the one the bridge last reported.
    if (s.profileId && sessionProfilePlan(s.profileId, switches.current, profileRef.current) === 'switch') {
      setPrefs({ profileId: s.profileId });
      await switchProfile(s.profileId, s.anchorTargetId ?? null, true);
    } else {
      // Judged against the tab asked for last, not the one on screen: another session's pending attach must not win.
      const tab = sessionAnchor(view.current, s.anchorTargetId);
      if (tab === null) return;
      setView(choose(view.current, tab, profileRef.current, true));
      await startView(tab);
    }
  };

  // "+ New" in the tab sheet, or a bookmark: a new tab in the streamed profile, then stream it as soon as it exists.
  const openNewTab = (url?: string) => {
    setBusy('new-tab');
    setView(bump(view.current));
    const gen = view.current.gen;
    // The browser answers only once the site is interactive (seconds for a site that signs in through
    // redirects): close the sheet and say "Opening tab…" at once, as a tab switch does.
    setShowTabs(false);
    setSwitching({ tabId: '', streamId: null });
    void openTab((t, p) => conn.request(t, p), opens, () => view.current.gen, gen, url, {
      start: (t) => {
        setSwitching({ tabId: t.id, streamId: null });
        return startView(t.id, gen);
      },
      failed: (e) => {
        setSwitching((w) => (w && w.tabId === '' ? null : w));
        if (e) notify(e.message);
      },
      done: () => setBusy(null),
    });
  };

  const approval = approvalBanner(runState?.pendingApprovals);
  const approvalId = approvalKey(runState?.pendingApprovals);

  const status =
    conState !== 'open'
      ? { tone: 'bad' as const, label: conState }
      : driver.status !== 'ready'
        ? { tone: 'warn' as const, label: `browser ${driver.status}${driver.detail ? `: ${driver.detail}` : ''}` }
        : { tone: 'ok' as const, label: `${driver.kind} · ${statsLine(stats)} · rtt ${conn.rttMs} ms` };

  /** Stream another tab (tab sheet, or a "switch to tab" suggestion in the address bar). */
  const activateTab = (id: string) => {
    setView(choose(view.current, id, profileRef.current));
    const gen = view.current.gen;
    setView(asking(view.current, gen));
    if (id !== streamTab) setSwitching({ tabId: id, streamId: null });
    // A sleeping tab comes back under a new id: keep that one, or a restart would reopen it again.
    void conn.request('tabs.activate', { tabId: id }).then(
      (r) => {
        if (gen !== view.current.gen) return; // a late reply for a tab the user already left
        // The bridge was not streaming (the view had ended): start it on the picked tab.
        const start = afterActivate(r, id, document.visibilityState === 'visible');
        if (start) return void startView(start, gen);
        setView(applied(view.current, gen, r.tabId ?? id, profileRef.current));
        setStreamTab(r.tabId ?? id);
        if (r.streamId === null) setSwitching(null); // not streaming: nothing to wait for
      },
      (e) => startFailed(e, gen, id),
    );
  };

  const overlayStats = fpsOverlay(showFps, conState === 'open', streamTab, stats);
  const suggestUrls = (q: string) => conn.request('nav.suggest', { q, limit: 8 }).then((r) => r.items, () => []);

  return (
    <div class="app">
      <TopBar
        page={page}
        tabCount={tabs.length}
        status={status}
        keyboardOpen={kbd}
        onKeyboard={() => setKbd((k) => !k)}
        onSettings={() => setShowSettings(true)}
        onTabs={() => {
          setTabSheetMode('tabs');
          setShowTabs(true);
          void conn.request('tabs.list', {}).then(setTabs, () => {});
        }}
        onTabsHold={
          tabsHold
            ? () => {
                setTabSheetMode('bookmarks');
                setShowTabs(true);
              }
            : undefined
        }
        onNav={(action, url) => conn.request('nav', { action, url }).catch((e) => notify(e.message))}
        tabs={tabs}
        onSuggest={suggestUrls}
        onSwitchTab={activateTab}
      />
      <div class="stage" ref={stageRef}>
        {mode === 'dom' ? (
          <DomView
            conn={conn}
            onStats={setStats}
            onFirstFrame={(id) => setSwitching((w) => (w && (w.streamId === null || id === w.streamId) ? null : w))}
            onShowPicture={() => {
              chooseView('picture');
              notify('Showing pictures. Switch back in Menu → View.');
            }}
            onKeyboard={(open) => {
              setKbd(open);
              if (open) setKbdFocus((n) => n + 1);
            }}
            onNotice={notify}
          />
        ) : (
          <FrameCanvas
            conn={conn}
            touch={driver.touch}
            codec={codec}
            onVideoError={videoFailed}
            rtc={rtcOn}
            onRtcClosed={rtcClosed}
            onStats={setStats}
            onFirstFrame={(id) => setSwitching((w) => (w && (w.streamId === null || id === w.streamId) ? null : w))}
          />
        )}
        {overlayStats && (
          <div class="fps-overlay" aria-hidden="true">
            {overlayStats}
          </div>
        )}
        {switching && conState === 'open' && driver.status === 'ready' && (
          <div class="overlay delayed">
            <span class="overlay-row">
              <span class="spinner" aria-hidden="true" /> Opening tab…
            </span>
          </div>
        )}
        {needPick && !switching && conState === 'open' && driver.status === 'ready' && <div class="overlay">That tab was closed. Pick a tab.</div>}
        {retryGen !== null && !needPick && !switching && conState === 'open' && driver.status === 'ready' && (
          <div class="overlay">
            <div class="overlay-action">
              <span>The tab could not be shown.</span>
              <button type="button" class="pill" onClick={retryStart}>
                Retry
              </button>
            </div>
          </div>
        )}
        {conState !== 'open' && conState !== 'outdated' && <div class="overlay">{trying ? TRYING_LINK_NOTICE : connMessage(conState)}</div>}
        {conState === 'outdated' && (
          <div class="overlay">
            <div class="overlay-action">
              <span>{connMessage(conState)}</span>
              <button type="button" class="pill" onClick={() => location.reload()}>
                Reload
              </button>
            </div>
          </div>
        )}
        {conState === 'open' && driver.status !== 'ready' && <div class="overlay">{status.label}</div>}
      </div>
      {conState === 'open' && approval && approvalId !== dismissedApproval && (
        <button type="button" class="approval-banner" role="status" aria-label={`${approval} Tap to hide.`} onClick={() => setDismissedApproval(approvalId)}>
          <span>{approval}</span>
          <span class="approval-hide" aria-hidden="true">✕</span>
        </button>
      )}
      <div class="chat-spacer" />
      <ChatSheet
        conn={conn}
        events={events}
        runState={runState}
        queued={queued}
        online={conState === 'open'}
        opts={chatOpts}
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
        focusKey={kbdFocus}
        onClose={() => setKbd(false)}
        onError={notify}
      />
      {showTabs && (
        <TabSheet
          tabs={tabs}
          currentTabId={streamTab}
          opts={agentOpts}
          profileId={driver.profileId}
          pendingProfileId={switches.current.pending}
          agentTabId={agentTabId}
          busy={busy}
          onProfile={(id) => void switchProfile(id, null)}
          onDismiss={() => setShowTabs(false)}
          onActivate={(id) => {
            setShowTabs(false);
            activateTab(id);
          }}
          onClose={(id) => void conn.request('tabs.close', { tabId: id }).catch((e) => notify(e.message))}
          onHint={notify}
          mode={tabSheetMode}
          onMode={setTabSheetMode}
          bookmarkMemory={bookmarkMemory}
          loadBookmarks={(profileId) => conn.request('bookmarks.list', profileId ? { profileId } : {}).then((r) => r.roots)}
          loadPins={(profileId) => conn.request('pins.list', profileId ? { profileId } : {}).then((r) => r.pins)}
          onSuggest={suggestUrls}
          onOpenUrl={(url) => openNewTab(url)}
          showShortcuts={!tabsHold}
        />
      )}
      {showSettings && (
        <SettingsSheet
          canScreenshot={conState === 'open' && driver.status === 'ready' && !!streamTab}
          onScreenshot={(vp) => {
            setShowSettings(false);
            setScreenshotVp(vp);
          }}
          video={videoSetting(driver.codecs, deviceH264, codec, driver.rtc, deviceDoesRtc(), videoPref.transport)}
          stats={streamStats(conState === 'open', streamTab, stats)}
          theme={theme}
          tabsHold={tabsHold}
          onTabsHold={chooseTabsHold}
          onTheme={chooseTheme}
          showFps={showFps}
          onVideoCodec={chooseVideoCodec}
          onVideoTransport={chooseVideoTransport}
          onShowFps={chooseShowFps}
          sharpness={sharpness}
          dpr={{ sharp: streamDpr('sharp', window.devicePixelRatio || 1), fast: streamDpr('fast', window.devicePixelRatio || 1) }}
          onSharpness={chooseSharpness}
          display={display}
          onDisplay={chooseDisplay}
          view={viewSetting(viewPref, driver.dom, display, htmlBlockedFor(htmlBlocked, streamTab))}
          onView={chooseView}
          onReportBug={() => {
            setShowSettings(false);
            setShowBugReport(true);
          }}
          onUnpair={onUnpair}
          onDismiss={() => setShowSettings(false)}
        />
      )}
      {showBugReport && (
        <BugReportSheet
          client={{
            userAgent: navigator.userAgent,
            screen: `${window.innerWidth}x${window.innerHeight} @${Math.round((window.devicePixelRatio || 1) * 100) / 100}x`,
            display: matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone ? 'home-screen app' : 'browser tab',
            connection: conState,
            driver: `${driver.kind ?? 'none'}, ${driver.status}${driver.detail ? ` (${driver.detail})` : ''}`,
            view: `${viewPref}, ${display} layout`,
            video: streamStats(conState === 'open', streamTab, stats) ?? `${videoPref.transport}, ${codec}, not streaming`,
          }}
          onPrepare={(input) => conn.bugReport(input)}
          onAttach={(id, index, file) => conn.uploadBugAttachment(id, index, file)}
          onSubmit={(id) => conn.submitBugReport(id)}
          onClose={() => setShowBugReport(false)}
        />
      )}
      {screenshotVp && (
        <ScreenshotOverlay
          conn={conn}
          initialViewport={screenshotVp}
          tabId={streamTab}
          pageUrl={page?.url}
          pageTitle={page?.title}
          onClose={() => setScreenshotVp(null)}
          onNotify={notify}
        />
      )}
      {dialogs[0] && (
        // B-061: on <body>, outside #app, which a run-option picker makes inert while it is open.
        <Portal>
          <DialogModal
            key={dialogs[0].id}
            dialog={dialogs[0]}
            onRespond={(accept, promptText) => {
              const id = dialogs[0]!.id;
              conn.send({ t: 'dialog.respond', dialogId: id, accept, promptText });
              setDialogs((d) => d.filter((x) => x.id !== id));
            }}
          />
        </Portal>
      )}
      {toast && (
        <div class="toast" role="status" onClick={() => setToast(null)}>
          <span class="toast-msg">{toast.msg}</span>
          {toast.action && (
            <button
              type="button"
              class="pill small toast-action"
              onClick={(e) => {
                e.stopPropagation();
                const run = toast.action!.run;
                setToast(null);
                run();
              }}
            >
              {toast.action.label}
            </button>
          )}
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
