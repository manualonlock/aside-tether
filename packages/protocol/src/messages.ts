/**
 * JSON text frames. Every message is an object with a `t` discriminator.
 * Requests carry a client-chosen `id` and are answered by exactly one `result`.
 * Everything else is fire-and-forget (input, acks) or a server push (state, events).
 * Full spec: docs/PROTOCOL.md.
 */

import type { RoutineSchedule } from './schedule.ts';

export const PROTOCOL_VERSION = 1;

/**
 * Largest client → bridge message, in bytes (a text frame's UTF-8 size). The bridge closes a
 * socket that sends more (1009) before any handler runs, so the client refuses to send it.
 */
export const MAX_CLIENT_MESSAGE_BYTES = 256 * 1024;

/** WebSocket close codes used by the bridge (4000-4999 is the app range). */
export const CloseCode = {
  Unauthorized: 4001,
  ProtocolMismatch: 4002,
  HelloTimeout: 4003,
  BadMessage: 4004,
  ServerShutdown: 4005,
} as const;

// ---------------------------------------------------------------------------
// Shared shapes
// ---------------------------------------------------------------------------

/** Remote viewport the phone wants the tab emulated at (CSS px). */
export interface Viewport {
  width: number;
  height: number;
  /** Device scale factor to emulate; frames are captured at width*dpr (capped by the bridge). */
  dpr: number;
  mobile: boolean;
  /**
   * Desktop mode: the tab keeps the laptop window's size (no phone resize, no phone CSS or mobile
   * User-Agent); width/height are the phone's stage and only tell the bridge it changed. Frames
   * carry the real (desktop) CSS size; the phone scales them down to fit.
   */
  desktop?: boolean;
}

/** Point normalised to the frame: (0,0) top-left, (1,1) bottom-right. */
export interface NormPoint {
  x: number;
  y: number;
}

export interface TouchPoint extends NormPoint {
  /** Stable per-finger id (PointerEvent.pointerId). */
  id: number;
}

export interface TabInfo {
  id: string;
  title: string;
  url: string;
  active: boolean;
  faviconUrl?: string;
  /** Unloaded by Chrome to save memory; streaming it reopens the URL in a fresh tab. */
  asleep?: boolean;
  /** false: the bridge cannot close this tab (REPL without a CDP frames connection: a sleeping tab it did not open). Missing = it can try. */
  closeable?: boolean;
  /** Pinned in the browser (Aside's sidebar tiles). Missing = not pinned, or the driver cannot tell (CDP). */
  pinned?: boolean;
}

/** An address-bar suggestion from the browser profile's history or bookmarks, best first. */
export interface UrlSuggestion {
  url: string;
  title: string;
  source: 'history' | 'bookmark';
}

/**
 * A bookmark (`url` set) or folder (`children` set) of a browser profile. Top-level nodes are
 * Chromium's root folders that have content ("Bookmarks bar", "Other bookmarks", "Mobile bookmarks").
 */
export interface BookmarkNode {
  id: string;
  title: string;
  url?: string;
  children?: BookmarkNode[];
}

/** One of Aside's pinned tiles (synced per account): what it opens, whether or not a tab of it is open now. */
export interface PinnedTab {
  title: string;
  url: string;
  /** The page's icon from the profile's favicon store (`data:` URL), when it has one. */
  iconUrl?: string;
}

export interface PageState {
  tabId: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

export type DriverKind = 'cdp' | 'repl';

/** Video codec a viewer receives: `jpeg` (one image per frame) or `h264` (Annex B access units). */
export type VideoCodec = 'jpeg' | 'h264';

/**
 * What a socket receives: pictures of the tab (`frames`, any codec) or, in HTML mode (M16), a live
 * mirror of the tab's DOM (`dom`: DomSnapshot and DomPatch binary frames).
 */
export type ViewMode = 'frames' | 'dom';

/**
 * One node of the mirrored DOM. Page JavaScript never reaches the phone: scripts, `on*`
 * attributes, `<noscript>`, hidden inputs and password values are never serialised.
 */
export interface DomNode {
  /** Stable within the document (`doc`); patches name nodes by it. */
  i: number;
  /**
   * Lower-case tag (`svg:` prefix for SVG elements), `#t` for a text node, `#shadow` for an open
   * shadow root (the first entry of its host's `c`; its `v` is the root's adopted CSS), `#doc` for
   * a frame's document (the only child of its `iframe`/`frame` host; `v` is its adopted CSS, `c` is
   * its `<html>`). A `scroll` op naming a `#doc` is that frame's window scroll.
   */
  n: string;
  /** Attributes; every URL in them is a bridge capability URL (`/res/…`), a `data:` URL or a `#fragment`. */
  a?: Record<string, string>;
  /** Text of a `#t`, CSS text of a `style` element, a `#shadow` or a `#doc`. */
  v?: string;
  c?: DomNode[];
  /**
   * canvas, video, audio, object, embed, and frames whose document is not mirrored: a placeholder of
   * this CSS size; no children. A later `kids` op that adds a `#doc` to such a frame makes it a frame.
   */
  box?: [number, number];
  /** `#doc`: the frame document's URL (informational). */
  u?: string;
  /** `#doc`: its base URL; the bridge resolves the URLs of that subtree against it. */
  b?: string;
  /** Form state and focus when serialised (never a password or hidden input's value). */
  p?: DomProps;
  /** F2: a canvas or video placeholder's current picture (see DomPic). */
  pic?: DomPic;
}

/**
 * F2: a still of a canvas or a video, shown in its placeholder. `src` is always a bridge capability
 * URL (`/res/<runKey>/<id>`, a new immutable id per version); `w`, `h` the element's CSS box. Without
 * `crop` the still is the element's own pixels (stretched to the box; a video's are fitted). With
 * `crop` it is a screenshot of the laptop's whole viewport (`vw` x `vh` CSS px) in which the
 * element's box started at `x`, `y`: shown as the box's background at -x, -y, sized vw x vh.
 * `clip` (with `crop` only): the part of the box that shows the shot, in the box; the rest is the
 * plain placeholder (a canvas in a frame: what the frame hid is the page around it, not the canvas).
 */
export interface DomPic {
  src: string;
  w: number;
  h: number;
  crop?: [x: number, y: number, vw: number, vh: number];
  clip?: [x: number, y: number, w: number, h: number];
}

/**
 * State the DOM does not show as attributes. `value`: an input, textarea or select (never a password).
 * `checked`: a checkbox or radio. `selected`: a select's selected option indexes. `focus`: true on
 * the element that has focus on the laptop, false when it lost it.
 */
export interface DomProps {
  value?: string;
  checked?: boolean;
  selected?: number[];
  focus?: boolean;
}

/** Payload of a BinKind.DomSnapshot frame: the whole document (a keyframe). */
export interface DomSnapshot {
  /** New for every document the tab loads; a patch for another doc is dropped. */
  doc: number;
  url: string;
  /** The `<html>` element. */
  root: DomNode;
  /** The document's adopted stylesheets (CSS text). */
  styles: string[];
  /** Window scroll position (CSS px). */
  scroll: { x: number; y: number };
  /** Elements scrolled away from 0,0 (CSS px); apply after the document is built. */
  scrolls?: { i: number; x: number; y: number }[];
}

/**
 * One change. `kids`: the parent's children are now exactly `ids`, in order; `add` holds the
 * subtrees of ids the phone does not have yet. `css`: new text of a `style` element (or `#shadow`).
 * `styles`: the document's adopted stylesheets. `scroll`: scroll position of the window (i = 0) or
 * of an element. `prop`: form state or focus changed (DomProps; only the keys that changed).
 * `pic` (F2): a canvas or video placeholder's new picture (null: back to the plain placeholder).
 */
export type DomOp =
  | { o: 'kids'; i: number; ids: number[]; add?: DomNode[] }
  | { o: 'attr'; i: number; k: string; v: string | null }
  | { o: 'text'; i: number; v: string }
  | { o: 'css'; i: number; v: string }
  | { o: 'styles'; v: string[] }
  | { o: 'scroll'; i: number; x: number; y: number }
  | { o: 'prop'; i: number; p: DomProps }
  | { o: 'pic'; i: number; pic: DomPic | null };

/**
 * Why the bridge did not click a `dom.tap`. `stale`: the tap was for another stream, tab or
 * document. `gone`: the node is no longer on the page. `changed`: its text is not what the phone
 * showed (a virtual list reused it). `covered`: at that point the laptop shows something else (an
 * overlay, or it is off screen). `busy`: a dialog is open or the page did not answer.
 */
export type DomTapRefusal = 'stale' | 'gone' | 'changed' | 'covered' | 'busy';

/** Payload of a BinKind.DomPatch frame: applies on top of the revision (seq) just before it. */
export interface DomPatch {
  doc: number;
  ops: DomOp[];
}

export interface Capabilities {
  driver: DriverKind;
  /** Real touch events (CDP). false = bridge maps touches to mouse; client sends drags as scroll. */
  touch: boolean;
  /** JS alert/confirm/prompt interception. */
  dialogs: boolean;
  /** Mobile emulation incl. UA/touch/dpr (CDP) vs. viewport resize only (REPL). */
  mobileEmulation: boolean;
  maxFps: number;
  agent: boolean;
  /** Codecs `view.start` / `view.codec` accept. Missing (older bridges) means `['jpeg']`. */
  codecs?: VideoCodec[];
  /**
   * Experimental (bridge started with --rtc): an H.264 socket can take its video over a WebRTC
   * track instead (`rtc.start`). Missing means no.
   */
  rtc?: boolean;
  /** HTML mode (bridge started with --dom, REPL driver): `view.start`/`view.mode` accept `mode: 'dom'`. */
  dom?: boolean;
}

/** An ICE candidate as RTCIceCandidate.toJSON() gives it. */
export interface RtcCandidate {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
}

export interface DialogInfo {
  id: string;
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message: string;
  defaultPrompt?: string;
  url: string;
}

export type AgentSessionStatus = 'idle' | 'running' | 'aborted' | 'interrupted' | (string & {});

/** A model as Aside stores it on a session. */
export interface ModelRef {
  provider: string;
  modelId: string;
  thinkingLevel?: string;
  fastMode?: boolean;
}

/**
 * An Aside session paused on a prompt only the Mac can answer: Aside accepts native (computer-use)
 * approvals from its own window or its paid Remote Control relay, never from the CLI.
 */
export interface PendingApproval {
  /** Aside's suspension id (falls back to its tool call id): a new prompt gets a new id. */
  id: string;
  sessionId: string;
  /** Aside's suspension kind: `approval`, `action-confirmation`, `ask-user-question`, ... */
  kind: string;
  /** The app a computer-use approval is for ("Company Portal"), when Aside names one. */
  app?: string;
}

export interface AgentSessionSummary {
  id: string;
  title: string;
  status: AgentSessionStatus;
  createdAt: string;
  updatedAt: string;
  /** Browser profile the session is bound to (`browserBinding.profileId`). */
  profileId?: string;
  model?: ModelRef;
  /** Tab the agent works in; opening the session streams this tab. */
  anchorTargetId?: string;
  /** Where the session was started: sidepanel, cli, tasks-page, ... */
  source?: string;
  /** The routine that started it (Tether's own, or Aside's): the session card shows "Routine · name". */
  routine?: { id: string; name: string; source: 'tether' | 'aside' };
}

export interface ProfileInfo {
  id: string;
  label: string;
  connected: boolean;
  /**
   * Aside account (`aside account list`) the profile belongs to. Set only when the Mac has more than
   * one signed-in account: models, skills and sessions then depend on the profile's account.
   */
  accountId?: number;
  /** That account's name, for telling same-named profiles of different accounts apart. */
  accountName?: string;
}

/** Models, default model and skills of one Aside account (they are per account, like its subscription). */
export interface AccountOptions {
  accountId: number;
  name: string;
  models: ModelInfo[];
  defaultModel: ModelRef | null;
  skills: SkillInfo[];
}

/** One selectable model from Aside's own catalog, limited to connected providers. */
export interface ModelInfo {
  /** Value for `aside exec -m`: `provider/modelId`. */
  ref: string;
  provider: string;
  id: string;
  name: string;
  /** Effort levels this model accepts (subset of off|minimal|low|medium|high|xhigh|max). */
  thinkingLevels: string[];
  fastMode: boolean;
}

export interface SkillInfo {
  name: string;
  description: string;
  source: 'builtin' | 'user';
}

export interface AgentOptions {
  profiles: ProfileInfo[];
  /** Profile the browser stream currently shows. */
  browserProfileId: string | null;
  defaultProfileId: string | null;
  /** With `accounts`: the account the browser is on, whose models and skills are the top-level ones. */
  accountId?: number;
  /** Models, default model and skills of the account the browser is on (see `accounts`). */
  models: ModelInfo[];
  defaultModel: ModelRef | null;
  skills: SkillInfo[];
  /**
   * Only with more than one signed-in Aside account: each account's own models, default model and
   * skills, keyed by `ProfileInfo.accountId`. A new session uses those of its profile's account.
   */
  accounts?: AccountOptions[];
}

/** An image the agent saved during a session; fetch it from `GET /media/<path>` with the token. */
export interface HistoryImage {
  /** `<sessionId>/<tmp|artifacts>/<file>` */
  path: string;
  name: string;
}

/** One user turn of a session transcript, as stored by Aside. */
/** One entry of a turn's trail: a progress note or a tool call. */
export interface TrailItem {
  kind: 'note' | 'step';
  text: string;
}

export interface HistoryTurn {
  /** Position in the session; pass as `before` to page further back. */
  index: number;
  startedAt: number;
  user: string | null;
  /** Tabs attached to the message in Aside. */
  attachments: { title: string; url: string }[];
  /** The agent's progress notes before the final answer. */
  notes: string[];
  /** Tool calls the agent made in this turn. */
  steps: number;
  /** Notes and steps (each tool call's title, else its name) in the order they happened. Older bridges omit it. */
  trail?: TrailItem[];
  answer: string | null;
  images: HistoryImage[];
}

/** Profile and model of a session, for captioning its first turn in the transcript. */
export interface SessionMeta {
  profileId?: string;
  model?: ModelRef;
}

/** Options chosen for a run; echoed on the `started` event so the chat can caption it. */
export interface RunMeta {
  profileId?: string;
  model?: string;
  effort?: string;
  speed?: 'default' | 'fast';
  skills?: string[];
  tabRefs?: { id: string; title: string; url: string }[];
  /** Files sent with the message, as named in the session's `attachments/` folder. */
  files?: { name: string; size: number; mime: string }[];
}

/** Why a queued message is not sent by itself (see `QueuedMessage.held`). */
export type QueueHold = 'stopped' | 'failed' | 'restart' | 'unsent';

/** A message waiting in the bridge for its session's current run to end (`agent.queue`). */
export interface QueuedMessage {
  id: string;
  sessionId: string;
  /** The message as the user typed it. */
  text: string;
  /** Bridge clock, ms. */
  at: number;
  /**
   * Set: it stays queued until the user sends it or writes to the session again. `stopped`/`failed`: how
   * the run it waited for ended. `restart`: the bridge restarted. `unsent`: Aside did not confirm it.
   */
  held?: QueueHold;
}

export type AgentEventKind =
  /** A CLI run started; `text` is the prompt. */
  | 'started'
  /** The run's Aside session id became known. */
  | 'session'
  /** One stderr line from the CLI: thinking, tool calls, status. */
  | 'log'
  /** The final answer (stdout). */
  | 'answer'
  /** The run's process exited; see exitCode. */
  | 'done'
  | 'error'
  /** Something the user must know that did not fail the run (e.g. files that could not be attached). */
  | 'warning';

export interface AgentEvent {
  runId: string;
  sessionId?: string;
  /** Monotonic per run, lets a reconnecting client de-duplicate replayed events. */
  seq: number;
  ts: number;
  kind: AgentEventKind;
  text?: string;
  exitCode?: number;
  /** On `done`: true when the run ended due to a stop request or interruption. */
  stopped?: boolean;
  /** On `started`: the options the run was launched with. */
  meta?: RunMeta;
}

// ---------------------------------------------------------------------------
// Routines (M17)
// ---------------------------------------------------------------------------

/**
 * `skipped`: the previous run was still going at fire time. `missed`: due while the bridge was off
 * (recorded once on start; never caught up).
 */
export type RoutineRunStatus = 'running' | 'ok' | 'failed' | 'stopped' | 'skipped' | 'missed';

export interface RoutineRun {
  id: string;
  /** ISO time. */
  startedAt: string;
  endedAt?: string;
  status: RoutineRunStatus;
  sessionId?: string;
  /** The bridge run (`agent.event` runId) while it is live; Stop sends `agent.stop {runId}`. */
  runId?: string;
  /** First 200 characters of the answer, or why it failed. */
  summary?: string;
  /** A `skipped` row stands for this many consecutive skips (`startedAt` the first, `endedAt` the last). */
  count?: number;
}

/** What the editor saves. `profileId`/`model`/`effort`/`speed` as `agent.run` takes them. */
export interface RoutineDraft {
  name: string;
  prompt: string;
  schedule: RoutineSchedule;
  profileId?: string;
  model?: string;
  effort?: string;
  speed?: 'default' | 'fast';
  /** Each run resumes the routine's last session; off: a new session each run. */
  continueSession?: boolean;
}

/** A routine the bridge schedules (Tether's own). */
export interface RoutineSummary extends RoutineDraft {
  source: 'tether';
  id: string;
  enabled: boolean;
  /** describe(schedule) in the bridge's time zone. */
  scheduleText: string;
  /** ISO; null while switched off or when nothing is left to run. */
  nextRunAt: string | null;
  lastRun: RoutineRun | null;
  /** Live run (the routine card shows Stop). */
  runningRunId: string | null;
  runningSessionId: string | null;
  /** "Paused after 3 failed runs: <reason>": the bridge switched it off after repeated failures; switching it on clears this. */
  pausedReason?: string;
  createdAt: string;
  /** Changes with every save: `routines.save` sends it back, and a stale one is refused (`conflict`). */
  updatedAt: string;
}

/** A routine of Aside's own (read from its state.db; never changed by the bridge). */
export interface AsideRoutineSummary {
  source: 'aside';
  id: string;
  name: string;
  prompt: string;
  /** Aside's state: `active`, `paused`, `deleted`, `finished`, ... */
  status: string;
  /** Words for its schedule, or null when the rule is not one we read (the raw `rrule` is then shown). */
  scheduleText: string | null;
  rrule: string | null;
  nextRunAt: string | null;
  profileId?: string;
  model?: ModelRef;
  /** The session that created it ("Open the session that created it"). */
  originSessionId?: string;
  lastRun: RoutineRun | null;
  runningSessionId: string | null;
}

export type AnyRoutine = RoutineSummary | AsideRoutineSummary;

export type NavAction = 'back' | 'forward' | 'reload' | 'stop' | 'goto';

export type ScreenshotViewport = 'desktop' | 'phone';

/** Normalized crop rectangle on the captured viewport (0..1 on each axis, top-left origin). */
export interface ScreenshotClip {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A file the phone uploaded with `POST /upload`, waiting to be sent with a message (`uploads`). */
export interface UploadInfo {
  id: string;
  name: string;
  size: number;
  mime: string;
}

/** What the phone says about itself in a bug report. Free text: the bridge cuts and redacts it. */
export interface BugReportClient {
  userAgent?: string;
  /** Viewport and pixel ratio, e.g. "411x702 @2.6x". */
  screen?: string;
  /** Home-screen app or a browser tab. */
  display?: string;
  connection?: string;
  driver?: string;
  view?: string;
  video?: string;
}

/** `POST /bug-report`: the bridge answers a `BugReportPreview` and sends nothing anywhere yet. */
export interface BugReportRequest {
  description: string;
  steps?: string;
  /** The bridge's recent log lines go in the report (default true). */
  includeLogs?: boolean;
  client?: BugReportClient;
  /** How many pictures the phone wants to send with it (`POST /bug-report/<id>/attachments/<n>`). */
  attachments?: number;
}

/** The finished, redacted report: exactly the text that is filed for this `id`. */
export interface BugReportPreview {
  id: string;
  title: string;
  /** Markdown, as it will read on GitHub. */
  body: string;
  /**
   * `gh`: the bridge can file it as `login` (`POST /bug-report/<id>/submit`). `link`: the Mac has no
   * signed-in `gh`; `url` opens the issue form filled in, to submit under the viewer's own account.
   */
  via: 'gh' | 'link';
  login?: string;
  url: string;
  /** The report did not fit in `url` in full: the form opens with less (older log lines first, then the end of the texts). */
  shortened: boolean;
  /**
   * Set when pictures were announced. True: the bridge takes them and `gh` attaches them to the issue.
   * False: it cannot (`attachWhy`), so they are not uploaded and the user adds them on GitHub by hand.
   */
  attachable?: boolean;
  attachWhy?: string;
}

/** `POST /bug-report/<id>/submit`: the issue that was created. */
export interface BugReportFiled {
  url: string;
  number: number;
  /** Pictures `gh` attached to the issue. */
  attached?: number;
  /** The issue exists, but its pictures did not all get there: why. */
  attachError?: string;
}

export interface ScreenshotResult {
  /** Ephemeral id on this bridge: fetch the PNG from `GET /screenshots/<id>` with the Bearer token. */
  id: string;
  mime: 'image/png';
  /** Natural pixel dimensions of the PNG. */
  width: number;
  height: number;
  /** CSS viewport the page was captured at. */
  viewport: { width: number; height: number };
  /** Tab that was captured. */
  tabId: string;
  /**
   * Full page only: the page is taller than the browser puts in one picture, so the PNG holds only
   * the top of it. Absent when the PNG holds everything that was asked for.
   */
  truncated?: true;
  /** With `truncated`, in PNG pixels like `height`: the height in the picture, and the height all of the page would take. */
  capturedHeight?: number;
  totalHeight?: number;
}

export type KeyName =
  | 'Enter'
  | 'Backspace'
  | 'Delete'
  | 'Tab'
  | 'Escape'
  | 'ArrowUp'
  | 'ArrowDown'
  | 'ArrowLeft'
  | 'ArrowRight'
  | 'Home'
  | 'End'
  | 'PageUp'
  | 'PageDown';

/** Bitset: 1 Alt, 2 Ctrl, 4 Meta, 8 Shift (same as CDP Input.dispatchKeyEvent). */
export type Modifiers = number;

// ---------------------------------------------------------------------------
// Requests (client -> bridge, answered by `result`)
// ---------------------------------------------------------------------------

/** Request type -> [params, result data]. */
export interface RequestMap {
  /**
   * With `tabId`: exactly that tab, or the error `not_found` when it is gone (never another tab).
   * Without: the laptop's active tab. `fellBack` is no longer set.
   * `join`: an automatic start (reconnect, wake): while another device views a stream, this one
   * joins it (its tab stays, nothing is attached again) and the reply has `joined: true` and that
   * stream's tab. The joiner is the latest phone: it owns the viewport, and when its viewport (size,
   * dpr, desktop) differs from the stream's, the stream restarts at it for every viewer.
   * `rejoin` (with `join`): this page viewed a stream before (reconnect, wake, retry), so the start
   * is no choice of anybody: it joins the stream as it is. The stream keeps its viewport and its
   * owner, and no other viewer is told. Missing (a page that just loaded, a PWA from before
   * `rejoin`): the joiner is the latest phone, as above. Without a stream to join it is ignored.
   * `codec`: what this socket receives (missing: the socket's current codec, `jpeg` on a new socket).
   * `h264` on a bridge that cannot encode it falls back to `jpeg`; the reply's `codec` (present
   * when the request had one) says which is used.
   * `mode`: pictures or the DOM mirror (missing: the socket's current mode, `frames` on a new
   * socket). `dom` without `capabilities.dom` falls back to `frames`; the reply's `mode` (present
   * when the request had one) says which is used.
   */
  'view.start': [
    { tabId?: string; viewport: Viewport; quality?: number; maxFps?: number; join?: boolean; rejoin?: boolean; codec?: VideoCodec; mode?: ViewMode },
    { streamId: number; tabId: string; fellBack?: boolean; joined?: boolean; codec?: VideoCodec; mode?: ViewMode },
  ];
  /**
   * Switch this socket's codec mid-stream. The shared stream (its id, tab and viewport) and the other
   * viewers are unchanged; frames with the new codec byte follow (h264: starting with a keyframe).
   * `h264` without bridge support fails with `unsupported`.
   */
  'view.codec': [{ codec: VideoCodec }, { streamId: number; codec: VideoCodec }];
  /**
   * Switch this socket between pictures and the DOM mirror (HTML mode). The shared stream and the
   * other viewers are unchanged; a viewing socket gets `view.started` again (same stream), then a
   * frame or a DomSnapshot. `dom` without `capabilities.dom` fails with `unsupported`. `dom` on a
   * socket that mirrors already asks for a fresh snapshot (the phone's patch chain broke).
   */
  'view.mode': [{ mode: ViewMode }, { streamId: number; mode: ViewMode }];
  /**
   * WebRTC for this socket (needs `capabilities.rtc`, a viewing socket and codec `h264`): the bridge
   * offers a send-only video track. H.264 over the WebSocket goes on until the peer connects
   * (`rtc.state` live), and comes back when it closes. One peer per socket; a new start replaces it.
   */
  'rtc.start': [{}, { pcId: string; sdp: string }];
  'rtc.answer': [{ pcId: string; sdp: string }, {}];
  /** Close the peer (missing pcId: whichever this socket has); H.264 over the WebSocket resumes. */
  'rtc.stop': [{ pcId?: string }, {}];
  'nav': [{ action: NavAction; url?: string }, PageState | null];
  /**
   * Address-bar autocomplete: pages of the streamed profile's history and bookmarks that match what
   * was typed, best first. Empty when the profile's data cannot be read.
   */
  'nav.suggest': [{ q: string; limit?: number }, { items: UrlSuggestion[] }];
  /**
   * A profile's bookmarks, read-only (the bridge never adds, edits or removes one). Without
   * `profileId`: the streamed profile (CDP: the browser's last used one). `roots` is empty when the
   * profile or its bookmarks cannot be read. `profileId` in the reply: the profile read, null = last used.
   */
  'bookmarks.list': [{ profileId?: string }, { profileId: string | null; roots: BookmarkNode[] }];
  /**
   * The profile's pinned tiles (Aside's sidebar row), in order, read-only. Aside opens a pin's tab
   * only when it is clicked, so a pin may have no tab; the open ones are the tabs with `pinned`.
   * `profileId` as for `bookmarks.list`; `pins` is empty when the profile cannot be read.
   */
  'pins.list': [{ profileId?: string }, { profileId: string | null; pins: PinnedTab[] }];
  'tabs.list': [{}, TabInfo[]];
  /**
   * `tabId` is the tab now streamed: a sleeping tab is reopened under a new id. `streamId: null`:
   * nothing is streamed to anyone. A phone whose stream the bridge ended (tab closed, driver lost) views again.
   */
  'tabs.activate': [{ tabId: string }, { streamId: number | null; tabId?: string }];
  'tabs.create': [{ url?: string }, TabInfo];
  'tabs.close': [{ tabId: string }, {}];
  /**
   * Capture a lossless PNG of the streamed (or named) tab at full browser resolution.
   * `desktop` temporarily switches the tab to desktop dimensions (removing phone site patches),
   * captures, and always restores the phone viewport. Fetch the PNG from `GET /screenshots/<id>`.
   */
  'tab.screenshot': [
    { targetId?: string; viewport: ScreenshotViewport; clip?: ScreenshotClip; fullPage?: boolean },
    ScreenshotResult,
  ];
  /**
   * New session (no sessionId) or follow-up. profileId/model/effort/speed only apply to new
   * sessions; skills and tabRefs are added to the prompt as context for any run.
   */
  'agent.run': [
    {
      prompt: string;
      sessionId?: string;
      profileId?: string;
      model?: string;
      effort?: string;
      speed?: 'default' | 'fast';
      skills?: string[];
      tabRefs?: string[];
      /** Ids from `POST /upload`: copied into the session's `attachments/` folder and named in the prompt. */
      uploads?: string[];
      /**
       * New session only: the session it carries on from. Its recent turns go into the prompt as context.
       * This is how a chat moves to another model: Aside's CLI keeps an existing session's model.
       */
      continueFrom?: string;
      /**
       * Optional, 8-128 of `[A-Za-z0-9_-]`, new per message. A resend with the same key (after a lost
       * reply) gets the first run's reply for ~10 min instead of starting a second run.
       */
      idempotencyKey?: string;
    },
    { runId: string },
  ];
  /** `idempotencyKey`: as for agent.run; a resend with the same key for the same session is answered once, not sent to Aside again. */
  'agent.steer': [{ sessionId: string; prompt: string; tabRefs?: string[]; uploads?: string[]; idempotencyKey?: string }, {}];
  /** The bridge keeps the message and sends it as a follow-up once the session's run ended (`agent.queued` lists them). */
  'agent.queue': [{ sessionId: string; prompt: string; tabRefs?: string[]; uploads?: string[]; idempotencyKey?: string }, { queuedId: string }];
  /** Send a queued message now: a running session is steered with it, an idle one resumed. `not_found`: it was sent or removed. */
  'agent.queueSend': [{ queuedId: string }, { runId: string | null }];
  /** Drop a queued message; one that is gone already is a no-op. */
  'agent.queueRemove': [{ queuedId: string }, {}];
  /** `runId` instead of `sessionId`: stop a run of this bridge, also before its session id is known. */
  'agent.stop': [{ sessionId: string; runId?: undefined } | { runId: string; sessionId?: undefined }, {}];
  /** Human finished the manual step (2FA, CAPTCHA...): continue the session. */
  'agent.handback': [{ sessionId: string; note?: string }, { runId: string | null }];
  'agent.sessions': [{ profileId?: string; limit?: number; offset?: number }, { items: AgentSessionSummary[]; hasMore: boolean }];
  'agent.options': [{}, AgentOptions];
  /** Transcript turns, newest last. Page backwards with `before` = the first turn's index. */
  'agent.history': [{ sessionId: string; before?: number; limit?: number }, { turns: HistoryTurn[]; hasMore: boolean; session?: SessionMeta }];
  /** Point the browser stream and tab list at another profile (REPL driver restarts). */
  'browser.profile': [{ profileId: string }, { profileId: string }];
  'agent.inspect': [{ sessionId: string }, { session: AgentSessionSummary; answer: string | null }];
  /** Tether's routines (newest first) and Aside's own (read-only; all states, the phone hides finished ones). */
  'routines.list': [{}, { tether: RoutineSummary[]; aside: AsideRoutineSummary[] }];
  /** One routine and its runs, newest first (at most 50). (`routineId`, not `id`: `id` is the request's own.) */
  'routines.get': [{ routineId: string; source: 'tether' | 'aside' }, { routine: AnyRoutine; runs: RoutineRun[] }];
  /**
   * Create (no `routineId`) or replace a Tether routine. A new routine starts switched on. `updatedAt`:
   * the routine's `updatedAt` as the editor loaded it; when the routine has changed since, the save is
   * refused with `conflict` instead of overwriting the other device's edit.
   */
  /**
   * Create (no routineId) or replace. `idempotencyKey`: optional, 8-128 of `[A-Za-z0-9_-]`, the same for
   * a resend of the same draft: a resend after a lost reply gets the first save's reply for ~10 min (B-063).
   */
  'routines.save': [RoutineDraft & { routineId?: string; updatedAt?: string; idempotencyKey?: string }, { routine: RoutineSummary }];
  'routines.delete': [{ routineId: string }, {}];
  'routines.toggle': [{ routineId: string; enabled: boolean }, { routine: RoutineSummary }];
  /** Run a Tether routine now (outside its schedule). Fails with `agent_failed` while it runs. */
  'routines.run': [{ routineId: string }, { runId: string }];
}

export type RequestType = keyof RequestMap;
export type RequestParams<T extends RequestType> = RequestMap[T][0];
export type RequestResult<T extends RequestType> = RequestMap[T][1];

export type RequestMessage = {
  [T in RequestType]: { t: T; id: string } & RequestParams<T>;
}[RequestType];

// ---------------------------------------------------------------------------
// Fire-and-forget (client -> bridge)
// ---------------------------------------------------------------------------

export type ClientEvent =
  | { t: 'hello'; protocol: number; token: string; clientVersion: string }
  | { t: 'ping'; ts: number }
  /**
   * The phone's stage changed, or the user chose Display/Sharp. `take: true` (a Display or Sharp tap):
   * the choice is applied for every viewer of the shared stream and this phone owns the viewport from
   * then on. `take: false` (layout: rotation, keyboard, browser chrome) is applied only from the
   * phone that owns the viewport. Missing (a PWA from before `take`): as `false`, except that a
   * change of this phone's own `desktop` flag is read as its Display tap.
   */
  | { t: 'view.resize'; viewport: Viewport; take?: boolean }
  | { t: 'view.stop' }
  /** Ack after the frame was decoded and painted; acks every seq <= this one. */
  | { t: 'frame.ack'; streamId: number; seq: number }
  /** HTML mode: ack after a DomSnapshot/DomPatch was applied; acks every seq <= this one. */
  | { t: 'dom.ack'; streamId: number; seq: number }
  /**
   * HTML mode: a tap on mirrored node `node` of document `doc`, at (fx, fy) as fractions of the
   * node's box. `text`: the node's text as the phone shows it (`domTextKey`); the bridge refuses the
   * tap when the laptop's differs. Answered by `dom.tapped`. `tap`: the phone's id for this tap (a
   * non-negative integer), echoed in the answer.
   */
  | { t: 'dom.tap'; streamId: number; doc: number; node: number; fx: number; fy: number; text?: string; tap?: number }
  /** HTML mode: the phone scrolled the window (node 0) or an element to x, y (CSS px); latest wins. */
  | { t: 'dom.scroll'; streamId: number; doc: number; node: number; x: number; y: number }
  /** Touch phases. Moves are throttled client-side (~33 ms, latest wins). */
  | { t: 'input.touch'; streamId: number; phase: 'start' | 'move' | 'end' | 'cancel'; points: TouchPoint[] }
  /** Wheel/scroll at a point; dx/dy are fractions of the frame size (dpr independent). */
  | { t: 'input.scroll'; streamId: number; x: number; y: number; dx: number; dy: number }
  /** UTF-8 text committed by the phone keyboard/IME; inserted as-is (Cyrillic, emoji ok). */
  | { t: 'input.text'; streamId?: number; text: string }
  | { t: 'input.key'; streamId?: number; key: KeyName; modifiers?: Modifiers }
  | { t: 'dialog.respond'; dialogId: string; accept: boolean; promptText?: string };

export type ClientMessage = RequestMessage | ClientEvent;

// ---------------------------------------------------------------------------
// Bridge -> client
// ---------------------------------------------------------------------------

export interface ErrorBody {
  code: ErrorCode;
  message: string;
  /** A send named staged uploads the bridge no longer has (expired or removed): attach these again. */
  uploadIds?: string[];
}

export type ErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'not_found'
  | 'unsupported'
  | 'driver_unavailable'
  | 'agent_failed'
  | 'conflict'
  | 'timeout'
  | 'internal';

export type ServerMessage =
  /** `timeZone`: the bridge's IANA zone ("Europe/Warsaw"); routine schedules are wall times in it. Absent from older bridges. */
  | { t: 'welcome'; protocol: number; serverVersion: string; capabilities: Capabilities; user: string | null; timeZone?: string }
  | { t: 'pong'; ts: number; serverTs: number }
  | { t: 'result'; id: string; ok: true; data: unknown }
  | { t: 'result'; id: string; ok: false; error: ErrorBody }
  | { t: 'error'; error: ErrorBody }
  /**
   * `byOther`: another device moved the shared stream to this tab. `viewport` is the stream's: its
   * `desktop` and `dpr` are the Display and Sharp every viewer gets, whoever chose them.
   */
  | { t: 'view.started'; streamId: number; tabId: string; viewport: Viewport; byOther?: true }
  | { t: 'view.stopped'; streamId: number; reason: 'client' | 'tab_closed' | 'driver_lost' | 'replaced' }
  | { t: 'tabs.state'; tabs: TabInfo[] }
  | { t: 'page.state'; page: PageState }
  | { t: 'dialog.open'; dialog: DialogInfo }
  | { t: 'dialog.closed'; dialogId: string }
  | { t: 'agent.event'; event: AgentEvent }
  /** Authoritative running sessions (Aside status ∪ live bridge runs) and alive CLI runs in this bridge. */
  | { t: 'agent.state'; runningSessionIds: string[]; activeRunIds: string[]; pendingApprovals?: PendingApproval[] }
  /** Every message waiting in the bridge, in sending order. Sent on connect and on every change. */
  | { t: 'agent.queued'; items: QueuedMessage[] }
  /** Sent on connect and whenever the browser driver changes; capabilities supersede the ones in `welcome`. */
  | {
      t: 'driver.state';
      driver: DriverKind | null;
      status: 'connecting' | 'ready' | 'down';
      detail?: string;
      capabilities: Capabilities;
      /** Browser profile the stream shows (REPL driver); null for CDP or unknown. */
      profileId: string | null;
    }
  /** Aside's skill folders changed. */
  /** The bridge moved to another Aside account (the browser's profile is in it): load agent.options and sessions again. */
  | { t: 'agent.account'; accountId: number | null }
  | { t: 'agent.skills'; skills: SkillInfo[]; /** Account whose skills changed (multi-account Macs); absent: the browser's account. */ accountId?: number }
  /** A routine or one of its runs changed: refetch what is on screen (`routines.list` / `routines.get`). */
  | { t: 'routines.changed' }
  /**
   * Trickled ICE candidate of the bridge's peer. There is no message the other way: the bridge
   * never dials the phone, it answers the phone's own checks (see rtc-peer.ts).
   */
  | { t: 'rtc.ice'; pcId: string; candidate: RtcCandidate }
  /** `live`: video goes over the track, not the WebSocket. `closed`: back on the WebSocket (`reason` says why). */
  | { t: 'rtc.state'; pcId: string; state: 'live' | 'closed'; reason?: string }
  /**
   * Sent before the first track frame of each stream: frames whose rtpTimestamp is at or after
   * `rtpTs` (32-bit wrap) belong to `streamId`, earlier ones to the stream before. `captureTs`: the
   * capture time (bridge clock, ms) of the frame at `rtpTs`; the clock runs at 90 kHz from there.
   */
  | { t: 'rtc.stream'; pcId: string; streamId: number; rtpTs: number; captureTs: number }
  /**
   * HTML mode, for a socket in `dom` mode. `live`: its first DomSnapshot of this stream is on the
   * way. `unavailable`: this page cannot be mirrored (`too_large` snapshot, patches that never fit
   * (`churn`), takes that do not answer (`timeout`) or fail (`error`)); the phone switches to
   * pictures (`view.mode`).
   */
  /**
   * `blocked`: Aside refuses to run anything in this tab (a frame of another site; "values filled by Aside Vault");
   * `url` is the address it refused (the phone tries HTML again at the next one).
   */
  | { t: 'dom.state'; streamId: number; status: 'live' | 'unavailable'; reason?: DomUnavailable; url?: string }
  /**
   * HTML mode: what became of this socket's `dom.tap` (`ok`: the laptop clicked it). `tap`: the id
   * that tap carried (answers do not come in tap order); missing when it had none (older bridges:
   * always missing).
   */
  | { t: 'dom.tapped'; streamId: number; ok: boolean; reason?: DomTapRefusal; tap?: number };

export type ServerMessageType = ServerMessage['t'];
export type ServerMessageOf<T extends ServerMessageType> = Extract<ServerMessage, { t: T }>;

const REQUEST_TYPES: ReadonlySet<string> = new Set<RequestType>([
  'view.start',
  'view.codec',
  'view.mode',
  'rtc.start',
  'rtc.answer',
  'rtc.stop',
  'nav',
  'nav.suggest',
  'bookmarks.list',
  'pins.list',
  'tabs.list',
  'tabs.activate',
  'tabs.create',
  'tabs.close',
  'tab.screenshot',
  'agent.run',
  'agent.steer',
  'agent.queue',
  'agent.queueSend',
  'agent.queueRemove',
  'agent.stop',
  'agent.handback',
  'agent.sessions',
  'agent.inspect',
  'agent.options',
  'agent.history',
  'browser.profile',
  'routines.list',
  'routines.get',
  'routines.save',
  'routines.delete',
  'routines.toggle',
  'routines.run',
]);

export function isRequestType(t: string): t is RequestType {
  return REQUEST_TYPES.has(t);
}

/**
 * HTML mode: the first 40 characters of an element's text (whitespace collapsed), read the same way
 * on the laptop (dom-helper.ts has its own copy, since it runs in the page) and in the mirror: light
 * DOM text only, nothing under script, style, noscript, template or a canvas/video/iframe box.
 */
/** Why a tab cannot be mirrored (`dom.state unavailable`). */
export type DomUnavailable = 'too_large' | 'churn' | 'timeout' | 'error' | 'blocked';

/**
 * Node ids of frames of another origin (same site) are their own helper's ids plus `key * FRAME_ID_BASE`
 * (bridge-remapped, key >= 1): one id space for the phone, routed back by the bridge.
 */
export const FRAME_ID_BASE = 2 ** 32;

export function domTextKey(el: object): string {
  const SKIP = /^(?:script|style|noscript|template|canvas|video|audio|iframe|frame|object|embed)$/i;
  let out = '';
  const walk = (n: any): boolean => {
    for (let c = n.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3 || c.nodeType === 4) {
        out += c.data;
        if (out.length > 200) {
          out = out.replace(/\s+/g, ' ').trimStart();
          if (out.length > 41) return false;
        }
      } else if (c.nodeType === 1 && !SKIP.test(String(c.localName)) && !c.hasAttribute?.('data-tether-box') && !walk(c)) return false;
    }
    return true;
  };
  walk(el);
  return out.replace(/\s+/g, ' ').trim().slice(0, 40).trimEnd();
}
