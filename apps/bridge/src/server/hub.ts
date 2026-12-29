import {
  BinKind,
  Codec,
  FrameFlags,
  encodeFrame,
  type AgentSessionSummary,
  type SessionMeta,
  type Capabilities,
  type ClientEvent,
  type DialogInfo,
  type DomNode,
  type DomOp,
  type DomPic,
  type DomUnavailable,
  type PageState,
  type RequestParams,
  type RequestResult,
  type RequestType,
  type RunMeta,
  type ScreenshotClip,
  type ServerMessage,
  type TabInfo,
  type VideoCodec,
  type ViewMode,
  type Viewport,
} from '@aside-tether/protocol';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { gzip } from 'node:zlib';
import { accountArg, accountHome, type ProfileListing } from '../agent/accounts.ts';
import { SessionStore } from '../agent/session-store.ts';
import { AsideAgent } from '../agent/aside-agent.ts';
import { AsideRoutines } from '../agent/aside-routines.ts';
import { RoutineError, RoutineScheduler, RoutineSkipped, validateDraft } from '../routines/scheduler.ts';
import { RoutineStore, type Routine } from '../routines/store.ts';
import { MAX_QUEUED, MessageQueue, type QueueItem } from '../agent/message-queue.ts';
import { ModelCatalog, ProfileCatalog, SkillWatcher, readDefaultModel } from '../agent/catalog.ts';
import { SessionHistory } from '../agent/history.ts';
import { UploadError, UploadStore, takenIn, type Delivered, type Staged } from '../agent/uploads.ts';
import { MAX_QUERY, UrlSuggester } from '../browser/suggest.ts';
import { MAX_SHOT_BYTES } from '../browser/dom-pics.ts';
import { OptionError, buildPrompt, earlierLines, validateRunOptions } from '../agent/prompt.ts';
import type { Config } from '../config.ts';
import type { BrowserDriver, DomTap, DomTapResult, RawDom, RawFrame, RawPic } from '../browser/driver.ts';
import { connectDriver } from '../browser/select.ts';
import { RequestError, type ClientSession, type RtcSlot } from './client-session.ts';
import { rewriteCss, rewriteNode, rewriteOps, type RewriteCtx } from './dom-rewrite.ts';
import { H264Encoder, ffmpegHasH264, type EncodedUnit, type FrameEncoder } from './h264-encoder.ts';
import { isTailnetIPv4, loadWeriftFactory, tailnetIPv4, type RtcFactory, type RtcPeerState } from './rtc-peer.ts';
import { ResourceStore } from './resources.ts';
import { RtpClock, packetizeH264 } from './rtp-packetizer.ts';
import { ScreenshotStore } from './screenshots.ts';

type Handlers = { [T in RequestType]: (s: ClientSession, p: RequestParams<T>) => Promise<RequestResult<T>> };
type ValidatedProfile = { profileId: string; order: number };
/** The JPEG frame an H.264 access unit was encoded from: its header fields carry over. */
type FrameMeta = { streamId: number; seq: number; viewport: { width: number; height: number }; captureTs: number; flags: number };
type EncoderFactory = (onUnit: (unit: EncodedUnit<FrameMeta>) => void) => FrameEncoder<FrameMeta>;

export interface HubDeps {
  /** H.264 encoder to use instead of looking for ffmpeg (tests). */
  h264Encoder?: EncoderFactory;
  /** Override ffmpeg libx264 availability probe (tests). */
  ffmpegHasH264?: (bin: string) => boolean;
  /** WebRTC peers to use instead of werift (tests). Only used with cfg.rtc. */
  rtc?: RtcFactory;
}

/** WebRTC (--rtc): peers per bridge, time to connect after the offer and again after the answer, and grace for a `disconnected` peer. */
const MAX_RTC_PEERS = 4;
const RTC_CONNECT_MS = 6_000;
const RTC_DISCONNECTED_MS = 2_000;

const AGENT_STATE_POLL_MS = 2_000;
/** How long an agent.run / routines.save key answers resends (B-034, B-063), and how many keys are kept. */
const RUN_KEY_TTL_MS = 10 * 60_000;
const RUN_KEY_MAX = 500;
/** A cached running set younger than this may go into a snapshot; older ones wait for a fresh read. */
const AGENT_STATE_FRESH_MS = 2 * AGENT_STATE_POLL_MS;
/** A run that timed out may have started (see `sendWithUploads`); any value can be thrown, so never throws. */
function timedOut(e: unknown): boolean {
  try {
    const m = (e as Error | null)?.message;
    return typeof m === 'string' && / timed out$/.test(m);
  } catch {
    return false;
  }
}
const NOT_RUNNING_MSG = 'Session is not running — send it as a follow-up';
const STATS_EVERY_MS = 5_000;

/**
 * What phones read while the driver is down. A missing `aside` binary arrives as Node's
 * "spawn aside ENOENT" (connectDriver re-wraps it as "repl: spawn … ENOENT", without the code);
 * every other message goes out as it is. The bridge log keeps the raw text.
 */
export function driverDownDetail(err: unknown): string {
  const e = err as (Error & { code?: string; syscall?: string }) | null | undefined;
  const message = e?.message ?? String(err);
  const spawnFailed = e?.code === 'ENOENT' && (e.syscall === undefined || e.syscall.startsWith('spawn'));
  if (spawnFailed || /\bspawn .+ ENOENT\b/.test(message)) {
    return 'Aside CLI not found on the laptop — install Aside or check PATH (TETHER_ASIDE_BIN).';
  }
  return message;
}

const gzipAsync = promisify(gzip);
/** HTML mode caps (gzip): a bigger snapshot means `dom.state unavailable too_large`; a bigger patch is replaced by a snapshot. */
const MAX_DOM_SNAPSHOT = 512 * 1024;
const MAX_DOM_PATCH = 128 * 1024;
/** F2: bytes of one canvas/video still from the page (the viewport shot has its own cap, MAX_SHOT_BYTES in dom-pics.ts). */
const MAX_STILL = 96 * 1024;
/**
 * F2: still bytes per take, the viewport shot not counted. The page's helper may send 256 KB and each
 * frame's helper 256 KB more, so this is at least that of the page and three frames; what is over it
 * is reported back to the driver (`refusePics`) and sent again at a later take.
 */
const MAX_STILLS_PER_TAKE = 1024 * 1024;
/** Patches over the cap this often in CHURN_WINDOW_MS: the page changes too much to mirror. */
const CHURN_LIMIT = 3;
const CHURN_WINDOW_MS = 10_000;
/** A DOM viewer that had to drop a patch gets a snapshot, at most this often. */
const DOM_RESYNC_MS = 1000;

/**
 * Process-wide state: one browser driver, one agent wrapper, many phone sockets.
 * All viewers share the single stream. An explicit view.start moves it; an automatic one (`join`)
 * joins a stream another phone views. The viewport belongs to the latest phone: the one that last
 * started or joined the stream, or last chose Display/Sharp (`view.resize` with `take`). It passes
 * to a remaining viewer when that phone stops viewing; the stream then keeps its Display and Sharp.
 * Each socket gets its own FramePump so one slow phone cannot slow the others.
 * Each socket also picks its codec: JPEG frames go out as captured; H.264 sockets share one
 * encoder that runs only while at least one of them views, and get the same stream, seq and viewport.
 */
/** One Aside account's data (`~/.aside/u/<id>`), read-only. `accountId` null: the account is not known (no account list). */
interface AccountScope {
  accountId: number | null;
  home: string;
  models: ModelCatalog;
  skills: SkillWatcher;
  history: SessionHistory;
  asideRoutines: AsideRoutines;
  /** The account's state.db (read-only): its sessions' list, profile and model. */
  sessions: SessionStore;
  started: boolean;
}

export class Hub {
  readonly cfg: Config;
  readonly agent: AsideAgent;
  readonly suggester: UrlSuggester;
  /** Tether's own routines (M17) and Aside's, read-only. */
  readonly routines: RoutineScheduler;
  /** Messages waiting for their session's run to end (`agent.queue`). */
  readonly queue: MessageQueue;
  private pumping = false;
  private pumpAgain = false;
  readonly screenshots = new ScreenshotStore();
  /** Files the phone uploaded for its next message (`POST /upload`). */
  readonly uploads = new UploadStore();
  /** New sessions' attachments, copied into the session folder once Aside names the session (by run id). */
  private lateUploads = new Map<string, { files: Staged[]; planned: Delivered[] }>();
  /** HTML mode: capability URLs (`/res/<runKey>/<id>`) for the mirror's images, fonts and CSS. */
  readonly resources: ResourceStore;
  private log: (m: string) => void;
  private driver: BrowserDriver | null = null;
  private driverStatus: 'connecting' | 'ready' | 'down' = 'connecting';
  private driverDetail: string | undefined;
  private sessions = new Set<ClientSession>();
  private closing = false;
  private agentPollTimer: NodeJS.Timeout | null = null;
  /** Owns the poll's fallback `session list` child: aborted when the poll stops. */
  private agentPollAbort: AbortController | null = null;
  private lastAgentStateKey: string | null = null;
  /** Authed sockets whose snapshot had no trustworthy running set yet: their first agent.state follows the refresh. */
  private awaitingAgentState = new Set<ClientSession>();
  /** Profile the REPL driver is (or will be) connected to; tabs and stream follow it. */
  private browserProfileId: string | null;
  private profileGeneration = 0;
  private nextProfileOrder = 0;
  private acceptedProfileOrder = 0;
  private profileWaiters = new Set<(error?: RequestError) => void>();
  private profiles: ProfileCatalog;
  /**
   * Per Aside account (by data dir): its models, skills, session transcripts and Aside routines. The
   * active one is the account of the browser profile (each account has its own profiles), so a Claude
   * subscription in one account shows when one of its profiles is picked.
   */
  private scopes = new Map<string, AccountScope>();
  private scope: AccountScope;
  /** start() ran: scopes made from now on watch their skills at once. */
  private started = false;
  /** `--account` the agent was last given (null: the CLI's current account). */
  private agentAccount: string | null = null;

  private streamId = 0;
  private seq = 0;
  private streamTabId: string | null = null;
  /** The running stream's effective fps cap (asked maxFps, lowered by the driver's): the H.264 window's target. 0 = none yet. */
  private streamFps = 0;
  /** Latest encoded frame of this stream, for a join that may not trigger a repaint. */
  private lastFrame: Uint8Array | null = null;
  private viewport: Viewport | null = null;
  /** Phone whose size `viewport` is (the latest phone); only its layout resizes apply. */
  private viewportOwner: ClientSession | null = null;
  private frameViewport = { width: 0, height: 0 };
  /** Sub-pixel scroll left over from earlier input.scroll messages (CSS px). */
  private scrollRest = { x: 0, y: 0 };
  /** agent.run / agent.steer / agent.queue / routines.save idempotency keys (see `runOnce`), oldest first. */
  private runKeys = new Map<string, { at: number; result: Promise<unknown> }>();
  private freshStream = false;
  private inputTransitions = 0;
  /** Tab attaches in flight; a same-tab viewport change does not unbind the keyboard. */
  private attachTransitions = 0;
  /** First stream ID of the current tab attach and whether that tab has produced a frame. */
  private keyboardStreamId = 0;
  private keyboardReady = false;
  private demandTimer: NodeJS.Timeout | undefined;
  /** HTML mode: a DOM viewer existed at the last refreshDemand (the driver is told when the last one leaves). */
  private domHeld = false;
  /** Set when H.264 is available (ffmpeg with libx264 unless disabled via --no-h264, or a test encoder). */
  private makeEncoder: EncoderFactory | null;
  private checkFfmpeg: (bin: string) => boolean;
  private encoder: FrameEncoder<FrameMeta> | null = null;
  /**
   * Newest frame held back from the encoder because an H.264 viewer had no room: a delta that does
   * not fit costs a keyframe wait, a frame skipped before encoding costs nothing. It goes in on the
   * next ack, so a page that stops painting still shows its last picture.
   */
  private h264Held: { jpeg: Buffer; meta: FrameMeta } | null = null;
  /** Latest JPEG of this stream, re-encoded when an H.264 viewer arrives at a page that no longer paints. */
  private lastJpeg: { jpeg: Buffer; meta: FrameMeta; receivedAt: number } | null = null;
  private dropLoggedAt = 0;
  private statsTimer: NodeJS.Timeout | null = null;
  /** Set when --rtc is on and werift loaded (or a test factory). */
  private rtcFactory: RtcFactory | null = null;
  private rtpClock = new RtpClock();
  private trackKeyAt = 0;
  /** HTML mode: seq of the last DOM batch of this stream, the document it belongs to, and the encode chain. */
  private domSeq = 0;
  /** `pics` (F2): each placeholder's current picture, put on its node again by a later snapshot of the same document. */
  private domDoc: { doc: number; base: string; url: string; tags: Map<number, string>; bases: Map<number, string>; pics: Map<number, DomPic> } | null = null;
  private domChain: Promise<void> = Promise.resolve();
  private domOverCap: number[] = [];
  private domResyncAt = 0;

  private tabs: TabInfo[] = [];
  private page: PageState | null = null;
  private dialogs = new Map<string, DialogInfo>();
  /** Sessions whose stream the bridge ended (tab closed, driver lost), not the phone itself. */
  private lostView = new WeakSet<ClientSession>();
  /** Sessions that asked for the view and did not stop it since: only for these a pending start counts. */
  private wantsView = new WeakSet<ClientSession>();
  /** One entry per view.start that is attaching the browser; resolved when that start is over (also when it failed). */
  private starting = new Set<Promise<void>>();

  constructor(cfg: Config, log: (m: string) => void, deps: HubDeps = {}) {
    this.cfg = cfg;
    this.log = log;
    this.makeEncoder = deps.h264Encoder ?? null;
    this.checkFfmpeg = deps.ffmpegHasH264 ?? ffmpegHasH264;
    if (cfg.rtc) this.rtcFactory = deps.rtc ?? null;
    this.scope = this.scopeAt(null, cfg.asideHome);
    this.agent = new AsideAgent({ asideBin: cfg.asideBin, profile: cfg.asideProfile, asideHome: cfg.asideHome });
    this.routines = new RoutineScheduler(new RoutineStore(cfg.stateDir ? join(cfg.stateDir, 'routines.json') : null, log), {
      start: (r) => this.startRoutineRun(r),
      stop: (runId) => void this.agent.stopRun(runId).catch(() => {}),
      log,
    });
    this.routines.on('changed', () => this.broadcast({ t: 'routines.changed' }));
    // Per port: bridges that share a state dir must not send each other's messages.
    this.queue = new MessageQueue(cfg.stateDir ? join(cfg.stateDir, `queue-${cfg.port}.json`) : null, log);
    this.queue.on('changed', () => {
      this.broadcast({ t: 'agent.queued', items: this.queue.list() });
      this.syncAgentPoll();
    });
    this.agent.on('event', (event) => {
      if (event.kind === 'session' && event.sessionId) this.deliverLateUploads(event.runId, event.sessionId);
      if (event.kind === 'done') this.finishLateUploads(event.runId, event.sessionId);
      this.broadcast({ t: 'agent.event', event });
      this.routines.onAgentEvent(event);
      if (event.kind === 'session' || event.kind === 'done') this.triggerAgentStateRefresh();
      if (event.kind === 'done' && event.sessionId) {
        if (event.stopped || event.exitCode !== 0) this.queue.hold(event.sessionId, event.stopped ? 'stopped' : 'failed');
        void this.pumpQueue();
      }
    });
    this.agent.on('state', () => this.triggerAgentStateRefresh());
    this.browserProfileId = cfg.asideProfile;
    this.profiles = new ProfileCatalog(cfg.asideBin);
    this.suggester = new UrlSuggester(cfg.asideUserData);
    this.resources = new ResourceStore({
      browserFetch: (url) => this.driver?.fetchResource?.(url) ?? Promise.resolve(null),
      pageFetch: (url) => this.driver?.fetchInPage?.(url) ?? Promise.resolve(null),
    });
  }

  /** Session transcripts of the active account; `historyFor` finds a session of another one. */
  get history(): SessionHistory {
    return this.scope.history;
  }

  /** Aside's own routines of the active account (read-only). */
  get asideRoutines(): AsideRoutines {
    return this.scope.asideRoutines;
  }

  private get models(): ModelCatalog {
    return this.scope.models;
  }

  private get skills(): SkillWatcher {
    return this.scope.skills;
  }

  /** The account scope over a data dir (made once per dir). Its skills are watched from the bridge's start. */
  private scopeAt(accountId: number | null, home: string): AccountScope {
    const known = this.scopes.get(home);
    if (known) {
      if (known.accountId === null && accountId !== null) known.accountId = accountId;
      return known;
    }
    const scope: AccountScope = {
      accountId,
      home,
      models: new ModelCatalog(home),
      skills: new SkillWatcher(home),
      history: new SessionHistory(home, (m) => this.log(m)),
      asideRoutines: new AsideRoutines(home),
      sessions: new SessionStore(home),
      started: false,
    };
    scope.skills.on('change', (skills) => {
      const accountId = scope.accountId ?? undefined;
      // The browser's account also updates the top-level list (older phones read only that one).
      if (scope === this.scope) this.broadcast({ t: 'agent.skills', skills, ...(accountId !== undefined ? { accountId } : {}) });
      else if (accountId !== undefined) this.broadcast({ t: 'agent.skills', skills, accountId });
    });
    this.scopes.set(home, scope);
    if (this.started) this.startScope(scope);
    return scope;
  }

  private startScope(scope: AccountScope): void {
    if (scope.started || this.closing) return;
    scope.started = true;
    scope.skills.start();
  }

  /**
   * Data dir of an Aside account: `~/.aside/u/<id>`. TETHER_ASIDE_HOME (not the default guess) stays
   * the current account's; an unknown account (no account list) is the configured dir.
   */
  private homeOf(accountId: number | null, currentId: number | null): string {
    if (accountId === null) return this.cfg.asideHome;
    // The default guess, or a TETHER_ASIDE_HOME that is itself an account dir (`.../u/<id>`): its siblings.
    if (this.cfg.asideHomeDefault || /^\d+$/.test(basename(this.cfg.asideHome))) return accountHome(dirname(this.cfg.asideHome), accountId);
    return accountId === currentId ? this.cfg.asideHome : accountHome(join(homedir(), '.aside', 'u'), accountId);
  }

  /** Account of a profile in a listing (the CLI's current one when the profile names none), its `--account` and data dir. */
  private accountOf(listing: ProfileListing, profileId: string | null | undefined): { accountId: number | null; arg: string | null; home: string } {
    const accountId = (profileId ? listing.profiles.find((p) => p.id === profileId)?.accountId : undefined) ?? listing.currentAccountId;
    return { accountId, arg: accountArg(accountId, listing.currentAccountId), home: this.homeOf(accountId, listing.currentAccountId) };
  }

  /**
   * Make a profile's account the active one: sessions, models, skills and Aside routines follow it.
   * Every listed account gets its scope, so its sessions can be found by id.
   */
  private useAccount(listing: ProfileListing, profileId: string | null | undefined): void {
    for (const a of listing.accounts) this.scopeAt(a.id, this.homeOf(a.id, listing.currentAccountId));
    const { accountId, arg, home } = this.accountOf(listing, profileId);
    const scope = this.scopeAt(accountId, home);
    // The first scope (the configured dir) can already be this account's while the agent has no flag yet.
    if (scope === this.scope && arg === this.agentAccount) return;
    const moved = scope !== this.scope;
    this.scope = scope;
    this.startScope(scope);
    this.agentAccount = arg;
    this.agent.setAccount({ account: arg, asideHome: home });
    if (!moved) return;
    this.log(`aside account -> ${accountId === null ? 'current' : `u${accountId}`} (${home})`);
    // Phones load the new account's models, skills and sessions.
    this.broadcast({ t: 'agent.account', accountId: accountId ?? null });
    this.triggerAgentStateRefresh();
  }

  /** The browser's account again (after a profile switch that did not happen, or the list came late). */
  private followBrowserAccount(): void {
    const listing = this.profiles.cached();
    if (listing && !this.closing && this.driver?.kind !== 'cdp') this.useAccount(listing, this.browserProfileId);
  }

  /** The account a session is in: its row in an account's state.db or its folder (the active account first); null when none has it. */
  private scopeOfSession(sessionId: string): AccountScope | null {
    const has = (scope: AccountScope) => {
      try {
        if (scope.sessions.available && scope.sessions.get(sessionId)) return true;
      } catch {
        /* locked or older db: the folder still tells */
      }
      return !!scope.history.sessionDir(sessionId);
    };
    if (has(this.scope)) return this.scope;
    for (const scope of this.scopes.values()) if (scope !== this.scope && has(scope)) return scope;
    return null;
  }

  /** `--account` for a session's CLI calls; undefined when its account is not known (the agent decides). */
  private sessionAccount(sessionId: string): string | null | undefined {
    const scope = this.scopeOfSession(sessionId);
    const listing = this.profiles.cached();
    if (!scope || scope.accountId === null || !listing) return undefined;
    return accountArg(scope.accountId, listing.currentAccountId);
  }

  /** The account scope that has this session (the active one first); the active one when none has. */
  historyFor(sessionId: string): SessionHistory {
    return (this.scopeOfSession(sessionId) ?? this.scope).history;
  }

  /** A session image (`GET /media/...`), in whichever account the session is. */
  mediaPath(sessionId: string, dir: string, name: string): { path: string; mime: string } | null {
    return this.historyFor(sessionId).mediaPath(sessionId, dir, name);
  }

  start(): void {
    if (this.cfg.h264 && !this.makeEncoder) {
      if (this.checkFfmpeg(this.cfg.ffmpegBin)) {
        const ffmpeg = this.cfg.ffmpegBin;
        this.makeEncoder = (onUnit) => new H264Encoder({ onUnit, ffmpeg, log: this.log });
        this.log('h264: available (ffmpeg with libx264)');
      } else this.log(`h264: ${this.cfg.ffmpegBin} with libx264 was not found; JPEG only`);
    }
    if (this.cfg.rtc && !this.rtcFactory) void this.initRtc();
    this.started = true;
    for (const scope of this.scopes.values()) this.startScope(scope);
    // Routines due at start run in their profile's Aside account: the first profile list (it says
    // which account a profile is in) comes first, for at most 5 s.
    const firstList = this.profiles.listing().catch(() => null);
    void Promise.race([firstList, new Promise((r) => setTimeout(r, 5000).unref())]).then(() => {
      if (!this.closing) this.routines.start();
    });
    void this.connectLoop();
    // What each phone actually got: the numbers for comparing codecs and networks (M4a phase 3).
    this.statsTimer = setInterval(() => this.logVideoStats(STATS_EVERY_MS), STATS_EVERY_MS);
    this.statsTimer.unref();
  }

  /** --rtc: load werift and bind to the tailnet address. Anything missing leaves WebRTC off, never the bridge. */
  private async initRtc(): Promise<void> {
    if (!this.makeEncoder) return this.log('rtc: off, it needs H.264 (ffmpeg with libx264)');
    const host = this.cfg.rtcHost ?? tailnetIPv4();
    if (!host) return this.log('rtc: off, no tailnet IPv4 address (100.64.0.0/10) on this Mac; set TETHER_RTC_HOST');
    try {
      this.rtcFactory = await loadWeriftFactory({ host, ports: this.cfg.rtcPorts, log: this.log });
    } catch (e) {
      return this.log(`rtc: off, werift could not be loaded (${(e as Error).message.split('\n')[0]}); npm install without --omit=optional`);
    }
    if (this.closing) return;
    if (!isTailnetIPv4(host)) this.log(`rtc: warning: ${host} is not a tailnet address; offers carry tailnet candidates only, so phones will not connect (H.264 over the WebSocket takes over)`);
    this.log(`rtc: available, UDP on ${host}${this.cfg.rtcPorts ? ` ports ${this.cfg.rtcPorts.join('-')}` : ''}`);
    this.broadcast(this.driverStateMessage());
  }

  private logVideoStats(periodMs: number): void {
    let n = 0;
    for (const s of this.sessions) {
      n++;
      const rtc = s.rtc;
      if (rtc?.live && s.viewing) {
        const sec = periodMs / 1000;
        this.log(`video phone ${n}: h264 over rtc · ${(rtc.sent.frames / sec).toFixed(1)} fps sent · ${Math.round((rtc.sent.bytes * 8) / sec / 1000)} kbit/s`);
        rtc.sent = { frames: 0, bytes: 0 };
      }
      if (s.mode === 'dom') {
        const st = s.domPump.takeStats();
        if (!s.viewing || st.frames === 0) continue;
        const sec = periodMs / 1000;
        this.log(`html phone ${n}: ${(st.frames / sec).toFixed(1)} batches/s · ${Math.round((st.bytes * 8) / sec / 1000)} kbit/s · ${st.dropped} dropped`);
        continue;
      }
      const st = s.pump.takeStats();
      if (!s.viewing || st.frames === 0) continue;
      const sec = periodMs / 1000;
      this.log(`video phone ${n}: ${s.codec ?? 'jpeg'} · ${(st.frames / sec).toFixed(1)} fps sent · ${Math.round((st.bytes * 8) / sec / 1000)} kbit/s · ${st.dropped} dropped`);
    }
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.settleProfileWaiters(new RequestError('driver_unavailable', 'bridge is shutting down'));
    this.refreshDemand();
    this.syncAgentPoll();
    this.routines.stop();
    for (const scope of this.scopes.values()) {
      scope.skills.stop();
      scope.asideRoutines.close();
      scope.history.close();
      scope.sessions.close();
    }
    this.screenshots.clear();
    this.uploads.clear();
    for (const s of this.sessions) {
      this.closeRtc(s, 'shutdown');
      s.close('shutdown');
    }
    await this.encoder?.stop();
    await this.agent.shutdown();
    await this.driver?.close().catch(() => {});
  }

  get capabilities(): Capabilities {
    const caps = this.driver?.capabilities ?? { driver: 'repl', touch: false, dialogs: false, mobileEmulation: false, maxFps: 0, agent: true };
    return { ...caps, codecs: this.makeEncoder ? ['jpeg', 'h264'] : ['jpeg'], ...(this.rtcFactory && this.makeEncoder ? { rtc: true } : {}) };
  }

  get agentPollActive(): boolean {
    return this.agentPollTimer !== null;
  }

  // ---------------------------------------------------------------- sessions

  add(s: ClientSession): void {
    this.sessions.add(s);
    this.syncAgentPoll();
  }

  onClientAuthed(): void {
    this.log(`phone connected (${this.sessions.size} socket${this.sessions.size === 1 ? '' : 's'})`);
    this.syncAgentPoll();
    if (this.hasAuthedClient()) void this.refreshAgentState();
  }

  remove(s: ClientSession): void {
    if (s.authed) this.log(`phone disconnected${s.viewing ? ' while viewing' : ''}`);
    this.sessions.delete(s);
    this.closeRtc(s, 'socket closed');
    this.awaitingAgentState.delete(s);
    this.syncAgentPoll();
    this.wantsView.delete(s);
    this.refreshDemand();
    this.syncEncoder();
    this.feedHeld();
    if (![...this.sessions].some((x) => x.viewing)) void this.driver?.stopStream().catch(() => {});
    void this.handOverViewport(s).catch(() => {});
  }

  /**
   * Everything a freshly authenticated socket needs to render without asking. Without a fresh
   * running set (no state.db, cold fallback), `s` gets its first agent.state after the refresh.
   */
  snapshot(s?: ClientSession): ServerMessage[] {
    const out: ServerMessage[] = [this.driverStateMessage()];
    if (this.tabs.length) out.push({ t: 'tabs.state', tabs: this.tabs });
    if (this.page) out.push({ t: 'page.state', page: this.page });
    for (const dialog of this.dialogs.values()) out.push({ t: 'dialog.open', dialog });
    for (const event of this.agent.replay()) out.push({ t: 'agent.event', event });
    out.push({ t: 'agent.queued', items: this.queue.list() });
    if (s && !this.agent.tryRefreshExternalSync() && !this.agent.externalFresh(AGENT_STATE_FRESH_MS)) {
      this.awaitingAgentState.add(s);
      return out;
    }
    const state = this.agent.state({ refreshSync: !s });
    if (this.lastAgentStateKey === null) this.lastAgentStateKey = agentStateKey(state);
    out.push({ t: 'agent.state', ...state });
    return out;
  }

  async refreshAgentState(): Promise<void> {
    if (this.closing) return;
    await this.agent.refreshExternalRunningIds({ owner: 'poll', signal: this.agentPollAbort?.signal });
    if (this.closing) return;
    this.emitAgentStateIfChanged();
    if (this.awaitingAgentState.size) {
      const msg: ServerMessage = { t: 'agent.state', ...this.agent.state() };
      for (const s of this.awaitingAgentState) s.send(msg);
      this.awaitingAgentState.clear();
    }
    void this.pumpQueue();
  }

  broadcast(msg: ServerMessage): void {
    for (const s of this.sessions) if (s.authed && !(msg.t === 'agent.state' && this.awaitingAgentState.has(s))) s.send(msg);
  }

  // ---------------------------------------------------------------- requests

  readonly handlers: Handlers = this.withInputTransitions({
    'view.start': async (s, p) => {
      let d = this.mustDriver();
      const codec = this.pickCodec(p.codec ?? s.codec);
      const mode = p.mode === undefined ? s.mode : this.pickMode(p.mode, false);
      const codecReply = { ...(p.codec !== undefined ? { codec } : {}), ...(p.mode !== undefined ? { mode } : {}) };
      const viewport = sanitizeViewport(p.viewport);
      s.viewport = viewport;
      this.wantsView.add(s);
      // A start that waited for another one joins what that one started, as it is.
      const waited = !!p.join && this.starting.size > 0;
      if (waited) {
        // Another start is attaching the browser, and nobody counts as viewing until it is done. An
        // automatic start waits for it and then joins what it started, instead of attaching a second
        // time and moving the stream under the first phone.
        while (this.starting.size) await Promise.all(this.starting);
        // The phone stopped or left while it waited: it stays stopped.
        if (!this.wantsView.has(s)) return { streamId: this.streamId, tabId: this.streamTabId ?? p.tabId ?? '', ...codecReply };
        d = this.mustDriver();
      }
      const joinable = (): boolean => !!p.join && this.streamTabId !== null && !!this.viewport && [...this.sessions].some((x) => x !== s && x.viewing);
      // The latest phone decides the viewport (size, Display, Sharp): a joiner whose viewport differs
      // from the stream's resizes the stream, on the same tab and without attaching again.
      // A page that viewed before and starts again by itself (`rejoin`: reconnect, wake, retry) is
      // not the latest phone: nobody chose anything, so it joins the stream as it is (B-095).
      const asIs = waited || p.rejoin === true;
      let resized = false;
      let latest = !asIs;
      if (joinable() && !asIs && !sameViewport(viewport, this.viewport)) {
        const before = { viewport: this.viewport, owner: this.viewportOwner };
        this.viewport = viewport;
        this.viewportOwner = s;
        try {
          await d.updateViewport(viewport);
          resized = true;
        } catch (e) {
          // A join must not fail because the resize did: the phone joins the stream as it is.
          this.log(`join: the viewport change failed (${(e as Error).message}); joining the stream as it is`);
          if (this.viewport === viewport) this.viewport = before.viewport;
          if (this.viewportOwner === s) this.viewportOwner = before.owner;
          latest = false;
        }
        if (!this.wantsView.has(s)) {
          // The phone stopped or left while the tab was resizing: it stays stopped. The phones that
          // still watch are told the size the tab has now.
          if (resized && this.streamTabId !== null && [...this.sessions].some((x) => x.viewing)) this.beginStream(this.streamTabId);
          return { streamId: this.streamId, tabId: this.streamTabId ?? p.tabId ?? '', ...codecReply };
        }
        if (!joinable()) d = this.mustDriver(); // the stream ended meanwhile: start one, below
      }
      if (joinable() && this.streamTabId !== null && this.viewport) {
        // An automatic start (reconnect, wake) does not take the tab from a phone that views it: it
        // joins that stream (same tab, nothing attached again).
        s.viewing = true;
        this.lostView.delete(s);
        if (latest) this.viewportOwner = s;
        this.setCodec(s, codec);
        this.enterMode(s, mode);
        if (resized) {
          // The new stream's `view.started` tells every viewer, this phone included, the viewport.
          this.beginStream(this.streamTabId);
        } else {
          s.pump.reset(this.streamId);
          s.send({ t: 'view.started', streamId: this.streamId, tabId: this.streamTabId, viewport: this.viewport });
          if (mode === 'dom') this.driver?.requestDomSnapshot?.();
          else if (codec === 'h264') this.kickEncoder('viewer joined');
          else if (this.lastFrame) s.pump.offer(this.streamId, this.seq, this.lastFrame);
          this.refreshDemand();
        }
        this.syncEncoder();
        return { streamId: this.streamId, tabId: this.streamTabId, joined: true, ...codecReply };
      }
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      this.starting.add(gate);
      try {
        let tabId: string;
        let maxFps = this.cfg.maxFps;
        try {
          // Exactly the tab that was asked for. Only a start without tabId means "the active tab";
          // a tab that is gone (closed, other profile, bridge restarted) is never replaced by another.
          ({ tabId } = await d.startStream({
            tabId: p.tabId,
            viewport,
            quality: clampInt(p.quality ?? this.cfg.jpegQuality, 30, 90),
            maxFps: (maxFps = clampInt(p.maxFps ?? this.cfg.maxFps, 1, this.cfg.maxFps)),
          }));
        } catch (e) {
          throw p.tabId ? tabGone(e) : e;
        }
        this.noteStreamFps(maxFps);
        // Only a start that succeeded decides the viewport and who is watching: starts can overlap,
        // and one that fails must leave what another one set (or is about to set) alone.
        this.viewport = viewport;
        if (!this.wantsView.has(s)) {
          // The phone stopped (went to the background, or is gone) while the tab was attaching: it
          // stays stopped. Phones that still watch follow the shared stream; for nobody it is stopped.
          if ([...this.sessions].some((x) => x.viewing)) this.beginStream(tabId);
          else await d.stopStream().catch(() => {});
          return { streamId: this.streamId, tabId, ...codecReply };
        }
        s.viewing = true;
        this.lostView.delete(s);
        this.viewportOwner = s;
        this.setCodec(s, codec);
        this.enterMode(s, mode);
        this.beginStream(tabId, s);
        this.syncEncoder();
        return { streamId: this.streamId, tabId, ...codecReply };
      } finally {
        this.starting.delete(gate);
        release();
      }
    },
    'view.codec': async (s, p) => {
      if (p.codec !== 'jpeg' && p.codec !== 'h264') throw new RequestError('bad_request', 'codec must be jpeg or h264');
      if (p.codec === 'h264' && !this.makeEncoder) throw new RequestError('unsupported', 'This bridge cannot send H.264 (ffmpeg with libx264 is required).');
      if ((s.codec ?? 'jpeg') !== p.codec) {
        // Only this socket changes: the shared stream, its id and the other viewers stay as they are.
        this.setCodec(s, p.codec);
        s.pump.reset(this.streamId);
        if (s.viewing && s.mode !== 'dom' && p.codec === 'h264') this.kickEncoder('viewer switched to h264');
        else if (s.viewing && s.mode !== 'dom' && this.lastFrame) s.pump.offer(this.streamId, this.seq, this.lastFrame);
        this.refreshDemand();
        this.syncEncoder();
        this.feedHeld();
      }
      return { streamId: this.streamId, codec: p.codec };
    },
    'view.mode': async (s, p) => {
      const mode = this.pickMode(p.mode, true);
      if (s.mode !== mode || s.domBlocked) this.switchMode(s, mode);
      else if (mode === 'dom' && s.viewing) {
        // Already mirroring: the phone's chain broke (a gap, a patch that did not fit). A new snapshot.
        s.domPump.requireKey();
        this.driver?.requestDomSnapshot?.();
      }
      return { streamId: this.streamId, mode };
    },
    'rtc.start': async (s) => {
      const make = this.rtcFactory;
      if (!make || !this.makeEncoder) throw new RequestError('unsupported', 'This bridge has no WebRTC (start it with --h264 --rtc).');
      if (!s.viewing || s.codec !== 'h264' || s.mode === 'dom') throw new RequestError('bad_request', 'rtc.start needs a socket that views with codec h264');
      this.closeRtc(s, 'replaced');
      const peers = [...this.sessions].filter((x) => x.rtc).length;
      if (peers >= MAX_RTC_PEERS) throw new RequestError('unsupported', `At most ${MAX_RTC_PEERS} WebRTC peers per bridge.`);
      const slot: RtcSlot = { peer: null, live: false, needKey: true, streamMarked: null, sent: { frames: 0, bytes: 0 } };
      s.rtc = slot;
      let made: Awaited<ReturnType<RtcFactory>>;
      try {
        made = await make({
        // Candidates gathered before the offer is ready are in its SDP already.
        onCandidate: (candidate) => {
          if (s.rtc === slot && slot.peer) s.send({ t: 'rtc.ice', pcId: slot.peer.pcId, candidate });
        },
        onState: (state) => this.onRtcState(s, slot, state),
        onKeyFrameRequest: (kind) => {
          if (s.rtc === slot && slot.live) this.kickEncoder(`rtc ${kind}`, true);
        },
        });
      } catch (e) {
        if (s.rtc === slot) s.rtc = null;
        throw e;
      }
      const { peer, sdp } = made;
      if (s.rtc !== slot) {
        // Stopped, replaced or the socket went away while the offer was made.
        void peer.close();
        throw new RequestError('bad_request', 'WebRTC was stopped while it started');
      }
      slot.peer = peer;
      // An offer that never gets its answer must not keep the peer's UDP socket and slot; rtc.answer re-arms this.
      slot.timer = setTimeout(() => {
        if (s.rtc === slot && !slot.live) this.closeRtc(s, 'not connected within 6 s');
      }, RTC_CONNECT_MS);
      this.log(`rtc ${peer.pcId}: offer sent`);
      return { pcId: peer.pcId, sdp };
    },
    'rtc.answer': async (s, p) => {
      const slot = s.rtc;
      if (!slot?.peer || slot.peer.pcId !== p.pcId) throw new RequestError('not_found', 'No such WebRTC peer on this socket');
      if (typeof p.sdp !== 'string') throw new RequestError('bad_request', 'sdp must be a string');
      await slot.peer.setAnswer(p.sdp);
      if (s.rtc !== slot || slot.live) return {};
      clearTimeout(slot.timer);
      slot.timer = setTimeout(() => {
        if (s.rtc === slot && !slot.live) this.closeRtc(s, 'not connected within 6 s');
      }, RTC_CONNECT_MS);
      return {};
    },
    'rtc.stop': async (s, p) => {
      if (s.rtc && (!p.pcId || p.pcId === s.rtc.peer?.pcId)) this.closeRtc(s, 'phone stopped it');
      return {};
    },
    nav: async (_s, p) => this.mustDriver().navigate(p.action, p.url),
    'nav.suggest': async (_s, p) => {
      if (typeof p.q !== 'string' || p.q.length > MAX_QUERY) throw new RequestError('bad_request', `q must be a string of at most ${MAX_QUERY} characters`);
      if (p.limit !== undefined && (typeof p.limit !== 'number' || !Number.isInteger(p.limit) || p.limit < 1 || p.limit > 20)) {
        throw new RequestError('bad_request', 'limit must be an integer from 1 to 20');
      }
      // The CDP driver does not know its profile: the last used one is the best guess.
      const profileId = this.driver?.kind === 'cdp' ? null : this.browserProfileId;
      return { items: this.suggester.suggest(profileId, p.q, p.limit ?? 8) };
    },
    'bookmarks.list': async (_s, p) => {
      if (p.profileId !== undefined) {
        try {
          validateRunOptions({ profileId: p.profileId });
        } catch (e) {
          throw new RequestError('bad_request', (e as OptionError).message);
        }
      }
      // Like nav.suggest: the CDP driver does not know its profile, the last used one is the best guess.
      const profileId = p.profileId ?? (this.driver?.kind === 'cdp' ? null : this.browserProfileId);
      return { profileId, roots: this.suggester.bookmarkTree(profileId) };
    },
    'pins.list': async (_s, p) => {
      if (p.profileId !== undefined) {
        try {
          validateRunOptions({ profileId: p.profileId });
        } catch (e) {
          throw new RequestError('bad_request', (e as OptionError).message);
        }
      }
      const profileId = p.profileId ?? (this.driver?.kind === 'cdp' ? null : this.browserProfileId);
      return { profileId, pins: this.suggester.pinnedTabs(profileId) };
    },
    'tabs.list': async () => (this.tabs = await this.mustDriver().listTabs()),
    'tabs.activate': async (s, p) => {
      const d = this.mustDriver();
      // A phone whose stream the bridge ended (tab closed, driver lost) is still watching: its pick resumes the view.
      const resume = this.lostView.has(s);
      if ((!resume && ![...this.sessions].some((x) => x.viewing)) || !this.viewport) return { streamId: null };
      const resumeViewport = resume && !this.viewportOwner?.viewing ? s.viewport : null;
      const { tabId } = await d
        .startStream({ tabId: p.tabId, viewport: resumeViewport ?? this.viewport, quality: this.cfg.jpegQuality, maxFps: this.cfg.maxFps })
        .catch((e) => Promise.reject(tabGone(e)));
      this.noteStreamFps(this.cfg.maxFps);
      if (resumeViewport) this.viewport = resumeViewport;
      if (this.lostView.delete(s)) {
        s.viewing = true;
        if (resumeViewport) this.viewportOwner = s;
      }
      this.beginStream(tabId, s);
      return { streamId: this.streamId, tabId };
    },
    'tabs.create': async (_s, p) => this.mustDriver().createTab(p.url),
    'tabs.close': async (_s, p) => {
      const d = this.mustDriver();
      await d.closeTab(p.tabId);
      // Push the new list now: the driver's poll alone leaves the closed tab tappable for up to 3 s.
      // A failed re-list is not a failed close; the poll catches up.
      const tabs = await d.listTabs().catch(() => null);
      if (tabs && this.driver === d) {
        this.tabs = tabs;
        this.broadcast({ t: 'tabs.state', tabs });
      }
      return {};
    },
    'tab.screenshot': async (_s, p) => {
      if (p.viewport !== 'desktop' && p.viewport !== 'phone') {
        throw new RequestError('bad_request', 'viewport must be desktop or phone');
      }
      if (p.targetId !== undefined && (typeof p.targetId !== 'string' || !p.targetId.trim())) {
        throw new RequestError('bad_request', 'targetId must be a non-empty string');
      }
      if (p.fullPage !== undefined && typeof p.fullPage !== 'boolean') {
        throw new RequestError('bad_request', 'fullPage must be a boolean');
      }
      const clip = sanitizeClip(p.clip);
      const d = this.mustDriver();
      const targetId = p.targetId ?? this.streamTabId ?? undefined;
      const shot = await d
        .captureScreenshot({ targetId, viewport: p.viewport, clip, fullPage: p.fullPage })
        .catch((e) => Promise.reject(targetId ? tabGone(e) : e));
      const id = this.screenshots.put(shot.data);
      return {
        id,
        mime: 'image/png',
        width: shot.width,
        height: shot.height,
        viewport: shot.viewport,
        tabId: shot.tabId,
        // The picture holds only the top of a very tall page: the phone says so (B-042).
        ...(shot.truncated ? { truncated: true as const, capturedHeight: shot.truncated.capturedHeight, totalHeight: shot.truncated.totalHeight } : {}),
      };
    },
    'agent.run': (s, p) =>
      this.runOnce(s, 'agent.run', p.idempotencyKey, async () => {
        validatePrompt(p.prompt);
        const isNew = p.sessionId === undefined;
        if (!isNew) validateSessionId(p.sessionId);
        if (p.continueFrom !== undefined) {
          validateSessionId(p.continueFrom);
          if (!isNew) throw new RequestError('bad_request', 'continueFrom is for a new session');
        }
        const opts = isNew ? { profileId: p.profileId, model: p.model, effort: p.effort, speed: p.speed } : {};
        try {
          validateRunOptions({ ...opts, skills: p.skills });
        } catch (e) {
          throw new RequestError('bad_request', (e as OptionError).message);
        }
        const profile = isNew && p.profileId !== undefined ? await this.validateProfile(p.profileId) : undefined;
        if (p.sessionId !== undefined && this.agent.isRunning(p.sessionId)) {
          throw new RequestError('agent_failed', 'session is already running');
        }
        const earlier = p.continueFrom === undefined ? undefined : this.earlierConversation(p.continueFrom);
        const tabs = this.resolveTabRefs(p.tabRefs);
        const staged = this.resolveUploads(p.uploads);
        // A follow-up's files go into its folder now; a new session's once Aside has named it.
        const files = staged.length ? (isNew ? this.uploads.plan(staged) : this.copyUploads(p.sessionId!, staged)) : [];
        const metaProfile = isNew ? (p.profileId ?? this.cfg.asideProfile ?? undefined) : undefined;
        // A new session runs in its profile's Aside account (validateProfile just listed the profiles).
        const listing = isNew ? this.profiles.cached() : null;
        const account = listing ? this.accountOf(listing, metaProfile) : null;
        const defModel = isNew && !p.model ? readDefaultModel(account?.home ?? this.scope.home) : null;
        const metaModel = isNew ? (p.model ?? (defModel ? `${defModel.provider}/${defModel.modelId}` : undefined)) : undefined;
        const metaEffort = isNew ? (p.effort ?? defModel?.thinkingLevel) : undefined;
        const metaSpeed = isNew ? (p.speed ?? (defModel?.fastMode ? 'fast' : undefined)) : undefined;
        // Its account's sessions, models and skills are what the phones see next: now on the CDP driver
        // (it does not switch profiles), else once the browser is on the profile (connectLoop).
        if (listing && (this.cfg.driver === 'cdp' || this.driver?.kind === 'cdp')) this.useAccount(listing, metaProfile);
        // A follow-up goes to the account the session is in.
        const resumeAccount = isNew ? undefined : this.sessionAccount(p.sessionId!);
        const runId = await this.sendWithUploads(isNew ? [] : staged, isNew ? [] : files, () =>
          this.agent.run({
            ...opts,
            ...(account ? { account: account.arg } : resumeAccount !== undefined ? { account: resumeAccount } : {}),
            sessionId: p.sessionId,
            prompt: buildPrompt(p.prompt, { skills: p.skills, tabs, files, earlier }),
            display: p.prompt,
            meta: {
              ...(metaProfile ? { profileId: metaProfile } : {}),
              ...(metaModel ? { model: metaModel } : {}),
              ...(metaEffort ? { effort: metaEffort } : {}),
              ...(metaSpeed ? { speed: metaSpeed } : {}),
              skills: p.skills,
              ...attachedMeta(tabs, files),
            },
          }),
        );
        if (isNew && staged.length) this.lateUploads.set(runId, { files: staged, planned: files });
        if (!isNew) this.queue.release(p.sessionId!);
        this.triggerAgentStateRefresh();
        // Tabs follow the profile the agent works in, so the user can watch and take over.
        if (profile && this.cfg.driver !== 'cdp' && this.driver?.kind !== 'cdp') {
          void this.switchProfile(profile).catch((e) => this.log(`profile switch failed: ${(e as Error).message}`));
        }
        return { runId };
      }),
    // A resend with the same key (after a lost reply) gets the first answer: Aside gets the message once (B-048).
    'agent.steer': (s, p) =>
      this.runOnce(s, `agent.steer:${typeof p.sessionId === 'string' ? p.sessionId : ''}`, p.idempotencyKey, async () => {
        validateSessionId(p.sessionId);
        validatePrompt(p.prompt);
        const account = this.sessionAccount(p.sessionId);
        if (!(await this.agent.isSessionRunning(p.sessionId, account))) {
          this.emitAgentStateIfChanged();
          throw new RequestError('agent_failed', NOT_RUNNING_MSG);
        }
        const tabs = this.resolveTabRefs(p.tabRefs);
        const staged = this.resolveUploads(p.uploads);
        const files = staged.length ? this.copyUploads(p.sessionId, staged) : [];
        await this.sendWithUploads(staged, files, () => this.agent.steer(p.sessionId, buildPrompt(p.prompt, { tabs, files }), account));
        this.queue.release(p.sessionId);
        this.triggerAgentStateRefresh();
        return {};
      }),
    // A resend with the same key (after a lost reply) gets the first answer: the message is queued once (B-048).
    'agent.queue': (s, p) =>
      this.runOnce(s, `agent.queue:${typeof p.sessionId === 'string' ? p.sessionId : ''}`, p.idempotencyKey, async () => {
        validateSessionId(p.sessionId);
        validatePrompt(p.prompt);
        const account = this.sessionAccount(p.sessionId);
        if (!(await this.agent.isSessionRunning(p.sessionId, account))) {
          this.emitAgentStateIfChanged();
          throw new RequestError('agent_failed', NOT_RUNNING_MSG);
        }
        const tabs = this.resolveTabRefs(p.tabRefs);
        const staged = this.resolveUploads(p.uploads);
        if (this.queue.count(p.sessionId) >= MAX_QUEUED) throw new RequestError('bad_request', `At most ${MAX_QUEUED} messages can wait in one session`);
        const files = staged.length ? this.copyUploads(p.sessionId, staged) : [];
        const { id } = await this.sendWithUploads(staged, files, () =>
          this.queue.add({ sessionId: p.sessionId, text: p.prompt, prompt: buildPrompt(p.prompt, { tabs, files }), meta: attachedMeta(tabs, files) }),
        );
        this.queue.release(p.sessionId);
        // The run may have ended while the files were copied.
        void this.pumpQueue();
        return { queuedId: id };
      }),
    'agent.queueSend': async (_s, p) => {
      const taken = typeof p.queuedId === 'string' ? this.queue.take(p.queuedId) : null;
      if (!taken) throw new RequestError('not_found', 'That message was already sent or removed.');
      const { item, undo } = taken;
      let runId: string | null = null;
      try {
        const account = this.sessionAccount(item.sessionId);
        const running = await this.agent.isSessionRunning(item.sessionId, account);
        if (running || this.agent.isRunning(item.sessionId)) await this.agent.steer(item.sessionId, item.prompt, account);
        else runId = this.sendQueued(item, account);
      } catch (e) {
        // Back in its place, waiting for the user: after a timeout Aside may have it, so it never goes out again by itself.
        undo('unsent');
        throw e;
      }
      this.queue.release(item.sessionId);
      this.triggerAgentStateRefresh();
      return { runId };
    },
    'agent.queueRemove': async (_s, p) => {
      if (typeof p.queuedId !== 'string') throw new RequestError('bad_request', 'invalid queuedId');
      this.queue.remove(p.queuedId);
      return {};
    },
    'agent.stop': async (_s, p) => {
      if (p.runId !== undefined) {
        validateRunId(p.runId);
        await this.agent.stopRun(p.runId);
        this.triggerAgentStateRefresh();
        return {};
      }
      validateSessionId(p.sessionId);
      // First: the run may end before the CLI answers, and Stop must not set off the next queued message.
      this.queue.hold(p.sessionId, 'stopped');
      await this.agent.stop(p.sessionId, this.sessionAccount(p.sessionId));
      this.triggerAgentStateRefresh();
      return {};
    },
    'agent.handback': async (_s, p) => {
      validateSessionId(p.sessionId);
      if (p.note !== undefined && typeof p.note !== 'string') throw new RequestError('bad_request', 'note must be a string');
      const runId = await this.agent.handback(p.sessionId, p.note, this.sessionAccount(p.sessionId));
      this.queue.release(p.sessionId);
      this.triggerAgentStateRefresh();
      return { runId };
    },
    'agent.sessions': async (_s, p) => {
      validatePageNumber('limit', p.limit);
      validatePageNumber('offset', p.offset);
      // A profile of another account: that account's sessions (its own state.db).
      const listing = p.profileId ? this.profiles.cached() : null;
      const own = listing && typeof p.profileId === 'string' ? this.accountOf(listing, p.profileId) : null;
      const scope = own ? this.scopeAt(own.accountId, own.home) : this.scope;
      if (scope !== this.scope && scope.sessions.available) {
        const limit = Math.min(100, Math.max(1, p.limit ?? 30));
        const offset = Math.max(0, p.offset ?? 0);
        return this.withRoutines(scope.sessions.list({ profileId: p.profileId, limit, offset }), scope.asideRoutines);
      }
      return this.withRoutines(await this.agent.sessions({ profileId: p.profileId, limit: p.limit, offset: p.offset }));
    },
    'agent.inspect': async (_s, p) => {
      validateSessionId(p.sessionId);
      return this.agent.inspect(p.sessionId, this.sessionAccount(p.sessionId));
    },
    'agent.history': async (_s, p) => {
      validateSessionId(p.sessionId);
      validatePageNumber('before', p.before);
      validatePageNumber('limit', p.limit);
      const owner = this.scopeOfSession(p.sessionId);
      const page = (owner ?? this.scope).history.page(p.sessionId, { before: p.before, limit: p.limit });
      const session = owner && owner !== this.scope ? sessionMetaIn(owner.sessions, p.sessionId) : this.agent.sessionMeta(p.sessionId);
      return session ? { ...page, session } : page;
    },
    'agent.options': async () => {
      const listing = await this.profiles.listing().catch(() => null);
      // Asked before the browser connected: the configured dir may not be the account's yet.
      if (listing && this.scope.accountId === null) this.useAccount(listing, this.browserProfileId);
      const profiles = listing?.profiles ?? [];
      // Several accounts: each one's models and skills, for the profile a new session is in.
      const accounts = listing && profiles.some((p) => p.accountId !== undefined)
        ? listing.accounts.map((a) => {
            const scope = this.scopeAt(a.id, this.homeOf(a.id, listing.currentAccountId));
            this.startScope(scope);
            return { accountId: a.id, name: a.name, models: scope.models.list(), defaultModel: readDefaultModel(scope.home), skills: scope.skills.list() };
          })
        : undefined;
      return {
        profiles,
        browserProfileId: this.driver?.kind === 'cdp' ? null : this.browserProfileId,
        defaultProfileId: this.cfg.asideProfile ?? profiles[0]?.id ?? null,
        ...(this.scope.accountId !== null && accounts ? { accountId: this.scope.accountId } : {}),
        models: this.models.list(),
        defaultModel: readDefaultModel(this.scope.home),
        skills: this.skills.list(),
        ...(accounts ? { accounts } : {}),
      };
    },
    'browser.profile': async (_s, p) => {
      await this.switchProfile(await this.validateProfile(p.profileId));
      return { profileId: p.profileId };
    },
    'routines.list': async () => ({ tether: this.routines.summaries(), aside: this.asideRoutines.list() }),
    'routines.get': async (_s, p) => {
      validateRoutineId(p.routineId);
      if (p.source === 'aside') {
        const routine = this.asideRoutines.get(p.routineId);
        if (!routine) throw new RequestError('not_found', 'no such routine');
        return { routine, runs: this.asideRoutines.runs(p.routineId) };
      }
      if (p.source !== 'tether') throw new RequestError('bad_request', 'source must be tether or aside');
      const r = this.routines.get(p.routineId);
      if (!r) throw new RequestError('not_found', 'no such routine');
      return { routine: this.routines.summary(r), runs: this.routines.runs(p.routineId) };
    },
    'routines.save': async (s, p) => {
      if (p?.routineId !== undefined) validateRoutineId(p.routineId);
      if (p?.updatedAt !== undefined && typeof p.updatedAt !== 'string') throw new RequestError('bad_request', 'updatedAt must be a string');
      // A resend after a lost reply (same key) gets the first save's routine: no second copy of a new
      // routine, no "changed on another device" for an edit that was saved (B-063).
      return this.runOnce(s, `routines.save:${p.routineId ?? ''}`, p.idempotencyKey, async () => {
        const draft = routineCall(() => validateDraft(p, new Date(), p.routineId !== undefined ? this.routines.get(p.routineId)?.schedule : undefined));
        // A profile that is gone now would fail every run: say so while the editor is open.
        if (draft.profileId) await this.validateProfile(draft.profileId);
        const r = routineCall(() => this.routines.save(draft, p.routineId, p.updatedAt));
        return { routine: this.routines.summary(r) };
      });
    },
    'routines.delete': async (_s, p) => {
      validateRoutineId(p.routineId);
      routineCall(() => this.routines.delete(p.routineId));
      return {};
    },
    'routines.toggle': async (_s, p) => {
      validateRoutineId(p.routineId);
      if (typeof p.enabled !== 'boolean') throw new RequestError('bad_request', 'enabled must be a boolean');
      const r = routineCall(() => this.routines.toggle(p.routineId, p.enabled));
      return { routine: this.routines.summary(r) };
    },
    'routines.run': async (_s, p) => {
      validateRoutineId(p.routineId);
      return { runId: routineCall(() => this.routines.runNow(p.routineId)) };
    },
  });

  /** Tag the sessions that a routine (Tether's or Aside's) started, for the "Routine · name" chip on their cards. */
  private withRoutines<T extends { items: AgentSessionSummary[] }>(page: T, asideRoutines: AsideRoutines = this.asideRoutines): T {
    const own = this.routines.sessionRoutines();
    const rest = page.items.filter((s) => !own.has(s.id)).map((s) => s.id);
    const aside = rest.length ? asideRoutines.routinesOf(rest) : new Map<string, { id: string; name: string }>();
    return {
      ...page,
      items: page.items.map((s) => {
        const t = own.get(s.id);
        const a = aside.get(s.id);
        return t ? { ...s, routine: { ...t, source: 'tether' as const } } : a ? { ...s, routine: { ...a, source: 'aside' as const } } : s;
      }),
    };
  }

  /**
   * A routine's run, the way `agent.run` starts one: same CLI path, same meta on the `started` event.
   * `continueSession` resumes the routine's last session. The browser stream stays where it is: a
   * scheduled run must not move what a phone is watching.
   */
  private startRoutineRun(r: Routine): string {
    if (this.closing) throw new Error('bridge is shutting down');
    const resume = r.continueSession && r.lastSessionId ? r.lastSessionId : undefined;
    if (resume && this.agent.isRunning(resume)) throw new RoutineSkipped('its session is still running');
    const opts = resume ? {} : { profileId: r.profileId, model: r.model, effort: r.effort, speed: r.speed };
    const profile = resume ? undefined : (r.profileId ?? this.cfg.asideProfile ?? undefined);
    // The routine's profile's Aside account (last profile list); the phones stay on the account they show.
    // A resumed session goes to the account it is in, else to the routine's profile's.
    const listing = this.profiles.cached();
    const account = listing ? this.accountOf(listing, resume ? (r.profileId ?? this.cfg.asideProfile) : profile) : null;
    const resumeAccount = resume ? this.sessionAccount(resume) : undefined;
    const defModel = !resume && !r.model ? readDefaultModel(account?.home ?? this.scope.home) : null;
    const model = resume ? undefined : (r.model ?? (defModel ? `${defModel.provider}/${defModel.modelId}` : undefined));
    const effort = resume ? undefined : (r.effort ?? defModel?.thinkingLevel);
    const speed = resume ? undefined : (r.speed ?? (defModel?.fastMode ? 'fast' : undefined));
    const runId = this.agent.run({
      ...opts,
      ...(resumeAccount !== undefined ? { account: resumeAccount } : account ? { account: account.arg } : {}),
      sessionId: resume,
      prompt: buildPrompt(r.prompt, {}),
      display: r.prompt,
      meta: { ...(profile ? { profileId: profile } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(speed ? { speed } : {}) },
    });
    this.triggerAgentStateRefresh();
    return runId;
  }

  /** An earlier session's recent turns, for a new session that carries it on (`agent.run continueFrom`). */
  private earlierConversation(sessionId: string): string[] {
    const lines = earlierLines(this.historyFor(sessionId).page(sessionId, { limit: 20 }).turns);
    if (!lines.length) throw new RequestError('not_found', "The conversation could not be read, so it can't be carried on in a new session.");
    return lines;
  }

  /** A queued message as its session's next run. */
  private sendQueued(item: QueueItem, account: string | null | undefined): string {
    if (this.closing) throw new Error('bridge is shutting down');
    return this.agent.run({ prompt: item.prompt, display: item.text, sessionId: item.sessionId, meta: item.meta, ...(account !== undefined ? { account } : {}) });
  }

  /** Sends each session's next queued message once that session no longer runs. One pass at a time. */
  private async pumpQueue(): Promise<void> {
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        for (const sid of this.queue.waiting()) await this.sendNextQueued(sid).catch((e) => this.log(`queue: ${(e as Error).message}`));
      } while (this.pumpAgain && !this.closing);
    } finally {
      this.pumping = false;
    }
  }

  private async sendNextQueued(sessionId: string): Promise<void> {
    if (this.closing || this.agent.isRunning(sessionId)) return;
    const account = this.sessionAccount(sessionId);
    if (await this.agent.isSessionRunning(sessionId, account)) return;
    // Changed during the lookup: a run of ours started, or the message was sent, removed or held.
    const next = this.queue.first(sessionId);
    if (this.closing || this.agent.isRunning(sessionId) || !next || next.held) return;
    // A run outside this bridge has no `done` here: Aside's own status tells how it ended.
    const ended = this.sessionStatus(sessionId);
    if (ended === 'errored' || ended === 'interrupted' || ended === 'aborted') return this.queue.hold(sessionId, ended === 'errored' ? 'failed' : 'stopped');
    const { item, undo } = this.queue.take(next.id)!;
    try {
      this.sendQueued(item, account);
    } catch (e) {
      undo('unsent');
      throw e;
    }
  }

  private sessionStatus(sessionId: string): string | null {
    try {
      return this.scopeOfSession(sessionId)?.sessions.status(sessionId) ?? null;
    } catch {
      return null;
    }
  }

  /** Resolve tab ids the phone referenced against the current tab list (unknown ids are dropped). */
  private resolveUploads(ids: unknown): Staged[] {
    try {
      return this.uploads.resolve(ids);
    } catch (e) {
      if (e instanceof UploadError) throw new RequestError(e.status === 410 ? 'not_found' : 'bad_request', e.message, e.ids);
      throw e;
    }
  }

  /** Copies staged files into an existing session's `attachments/` folder; they stay staged until the send is taken. */
  private copyUploads(sessionId: string, staged: Staged[]): Delivered[] {
    const dir = this.historyFor(sessionId).sessionDir(sessionId);
    if (!dir) throw new RequestError('not_found', "this session's folder was not found, so files cannot be attached to it");
    try {
      return this.uploads.copy(staged, this.uploads.plan(staged, takenIn(dir)), dir);
    } catch (e) {
      throw new RequestError('internal', `could not attach files: ${(e as Error).message}`);
    }
  }

  /**
   * Runs the Aside call a message's files were copied for (Aside may read them at once). Taken: the
   * staged files are spent. Refused: this attempt's copies are removed and the same ids can be sent
   * again. A timeout leaves it unknown whether Aside took the message: the copies stay, so do the ids.
   */
  /**
   * A request with an idempotency key (B-034: agent.run; B-048: agent.steer / agent.queue; B-063: routines.save, `scope`
   * names the kind and session): a resend after a lost reply (same key, same user, same scope) gets the
   * first request's outcome, in flight or done, instead of a second `aside exec` / message. A request
   * that failed is forgotten so a retry can send it, unless it timed out (Aside may have taken it).
   */
  private runOnce<T>(s: ClientSession, scope: string, key: unknown, start: () => Promise<T>): Promise<T> {
    if (key === undefined) return start();
    if (typeof key !== 'string' || !/^[\w-]{8,128}$/.test(key)) {
      return Promise.reject(new RequestError('bad_request', 'idempotencyKey must be 8-128 letters, digits, - or _'));
    }
    const now = Date.now();
    const id = `${s.user ?? ''}\n${scope}\n${key}`;
    // Look the key up first: making room before would let a retry of the oldest key evict itself.
    const seen = this.runKeys.get(id);
    if (seen && now - seen.at < RUN_KEY_TTL_MS) return seen.result as Promise<T>;
    if (seen) this.runKeys.delete(id);
    // A new key: drop expired keys, then the oldest ones over the cap.
    for (const [k, e] of this.runKeys) {
      if (now - e.at < RUN_KEY_TTL_MS && this.runKeys.size < RUN_KEY_MAX) break;
      this.runKeys.delete(k);
    }
    const result = start();
    this.runKeys.set(id, { at: now, result });
    // Observed, and cannot throw itself: an unobserved rejection here would end the bridge (B-033).
    result.catch((e) => {
      if (!timedOut(e) && this.runKeys.get(id)?.result === result) this.runKeys.delete(id);
    });
    return result;
  }

  private async sendWithUploads<T>(staged: Staged[], copies: Delivered[], call: () => T | Promise<T>): Promise<T> {
    let out: T;
    try {
      out = await call();
    } catch (e) {
      if (!/ timed out$/.test((e as Error)?.message ?? '')) this.uploads.rollback(copies);
      throw e;
    }
    this.retireUploads(staged);
    return out;
  }

  /** The send these staged files were for was taken: their ids are spent; failing to remove them is only logged. */
  private retireUploads(staged: Staged[]): void {
    for (const e of this.uploads.consume(staged)) this.log(`uploads: could not remove a staged file: ${e.message}`);
  }

  /**
   * The files of a new session could not be attached (no folder in time, the run ended first, or the
   * copy failed): the run gets one warning in its replayable events, after the event being handled.
   * The staged files are left to normal expiry.
   */
  private lateUploadsFailed(runId: string, late: { planned: Delivered[] }, why: string): void {
    this.lateUploads.delete(runId);
    this.log(`uploads: run ${runId}: ${late.planned.length} file(s) not attached (${why})`);
    const names = late.planned.map((p) => p.name).join(', ');
    queueMicrotask(() => {
      if (!this.closing) this.agent.warn(runId, `Files not attached: ${names}. The agent could not get them (${why}); attach them again in your next message.`);
    });
  }

  /** The run ended: one last try if its session is known, else its files are reported not attached. */
  private finishLateUploads(runId: string, sessionId: string | undefined): void {
    const late = this.lateUploads.get(runId);
    if (!late) return;
    const dir = sessionId ? this.historyFor(sessionId).sessionDir(sessionId) : null;
    if (!dir) return this.lateUploadsFailed(runId, late, sessionId ? 'the session folder did not appear' : 'Aside did not start a session');
    this.lateUploads.delete(runId);
    this.copyLateUploads(runId, late, dir);
  }

  /** Copies a new session's files one by one: one that fails is reported, the others still reach the session (B-071). */
  private copyLateUploads(runId: string, late: { files: Staged[]; planned: Delivered[] }, dir: string): void {
    let result: ReturnType<UploadStore['copyEach']>;
    try {
      result = this.uploads.copyEach(late.files, late.planned, dir);
    } catch (e) {
      return this.lateUploadsFailed(runId, late, `copy failed: ${(e as Error).message}`);
    }
    const { failed } = result;
    const failedIds = new Set(failed.map((f) => f.staged.id));
    this.retireUploads(late.files.filter((f) => !failedIds.has(f.id)));
    if (failed.length) {
      const why = [...new Set(failed.map((f) => f.error.message))].join('; ');
      this.lateUploadsFailed(runId, { planned: failed.map((f) => f.planned) }, `copy failed: ${why}`);
    }
  }

  /**
   * A new session's files: Aside creates the session folder when it names the session, before the
   * model's first step. The folder is looked for a few seconds; the prompt already names the files.
   */
  private deliverLateUploads(runId: string, sessionId: string): void {
    const late = this.lateUploads.get(runId);
    if (!late) return;
    const deadline = Date.now() + LATE_UPLOAD_WAIT_MS;
    const attempt = () => {
      if (this.lateUploads.get(runId) !== late || this.closing) return;
      const dir = this.historyFor(sessionId).sessionDir(sessionId);
      if (!dir) {
        if (Date.now() < deadline) return void setTimeout(attempt, 50).unref();
        return this.lateUploadsFailed(runId, late, 'the session folder did not appear');
      }
      this.lateUploads.delete(runId);
      this.copyLateUploads(runId, late, dir);
    };
    attempt();
  }

  private resolveTabRefs(ids: string[] | undefined): TabInfo[] {
    if (!Array.isArray(ids) || !ids.length) return [];
    return ids.slice(0, 10).flatMap((id) => this.tabs.filter((t) => t.id === id));
  }

  private async validateProfile(profileId: string): Promise<ValidatedProfile> {
    if (typeof profileId !== 'string') throw new RequestError('bad_request', 'invalid profileId');
    try {
      validateRunOptions({ profileId });
    } catch (e) {
      throw new RequestError('bad_request', (e as OptionError).message);
    }
    // Catalog checks can complete out of order across sockets.
    const order = ++this.nextProfileOrder;
    const profiles = await this.profiles.list({ fresh: true }).catch(() => {
      throw new RequestError('driver_unavailable', 'could not verify browser profiles');
    });
    if (!profiles.some((profile) => profile.id === profileId && profile.connected)) {
      throw new RequestError('bad_request', 'unknown or disconnected profile');
    }
    if (this.closing) throw new RequestError('driver_unavailable', 'bridge is shutting down');
    return { profileId, order };
  }

  /**
   * Point the REPL driver at another browser profile: restart `aside mcp --profile <id>` and wait
   * until it is ready. The current stream ends with `driver_lost`; clients restart their view.
   */
  private async switchProfile({ profileId, order }: ValidatedProfile): Promise<void> {
    if (this.closing) throw new RequestError('driver_unavailable', 'bridge is shutting down');
    if (this.cfg.driver === 'cdp' || this.driver?.kind === 'cdp') {
      throw new RequestError('unsupported', 'profile switching needs the REPL driver');
    }
    if (order < this.acceptedProfileOrder) throw new RequestError('driver_unavailable', 'profile switch superseded');
    this.acceptedProfileOrder = order;
    if (profileId === this.browserProfileId && this.driverStatus === 'ready') {
      this.followBrowserAccount();
      return;
    }

    const changed = profileId !== this.browserProfileId;
    if (changed) {
      this.profileGeneration++;
      // P-cache-res M1: nothing the old profile fetched (cookies, page tokens) is served for the new one.
      this.resources.resetProfile();
      this.browserProfileId = profileId;
      this.settleProfileWaiters(new RequestError('driver_unavailable', 'profile switch superseded'));
      this.log(`switching browser profile -> ${profileId}`);
    }
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: RequestError) => {
        clearTimeout(timer);
        this.profileWaiters.delete(finish);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => finish(new RequestError('timeout', 'browser did not come back after the profile switch')), 30_000);
      this.profileWaiters.add(finish);
      if (changed) void this.driver?.close().catch(() => {});
    });
  }

  private settleProfileWaiters(error?: RequestError): void {
    for (const finish of this.profileWaiters) finish(error);
  }

  // ---------------------------------------------------------------- events

  async onEvent(s: ClientSession, msg: ClientEvent): Promise<void> {
    const d = this.driver;
    switch (msg.t) {
      case 'view.resize': {
        const viewport = sanitizeViewport(msg.viewport);
        // Another phone owns the viewport: this size is kept for when it is handed over. A Display
        // or Sharp tap (`take: true`) is a choice, not a size: the phone that makes it takes the
        // viewport. A layout resize (`take: false`) never is one.
        const take = msg.take === true;
        // A PWA from before `take` sends neither: there a Display switch (phone <-> desktop) is read
        // as the choice. A switch is this phone changing its own mode, not its mode differing from the
        // stream's: after another phone switched, every plain resize here still carries this phone's old mode.
        const modeSwitch = msg.take === undefined && !!s.viewport && !!viewport.desktop !== !!s.viewport.desktop;
        s.viewport = viewport;
        // An owner whose frame acks stopped (`stalled`) may be gone though its socket still answers
        // pings: as for pacing, nobody waits for it, and the phone that resizes takes the viewport.
        const owner = this.viewportOwner;
        const ownerSilent = !!owner && frameViewer(owner) && !owner.rtc?.live && owner.pump.stalled;
        if (!d || !s.viewing || (!take && !modeSwitch && owner?.viewing && owner !== s && !ownerSilent)) return;
        // The owner reports the size the stream already has (a phone reports its stage once right
        // after it started), or a tap chose what the stream already shows: nothing to resize, no
        // new stream. The phone that tapped owns the viewport from here on.
        if ((take || this.viewportOwner === s) && sameViewport(viewport, this.viewport)) {
          this.viewportOwner = s;
          return;
        }
        this.viewportOwner = s;
        await this.pauseInput(async () => {
          this.viewport = viewport;
          await d.updateViewport(this.viewport);
          this.beginStream(this.streamTabId ?? '');
        });
        return;
      }
      case 'view.stop':
        if (s.viewing) this.log('a phone stopped viewing (app in the background)');
        s.viewing = false;
        this.closeRtc(s, 'view stopped');
        this.lostView.delete(s);
        this.wantsView.delete(s);
        s.send({ t: 'view.stopped', streamId: this.streamId, reason: 'client' });
        this.syncEncoder();
        this.feedHeld();
        if (![...this.sessions].some((x) => x.viewing)) await d?.stopStream();
        else await this.handOverViewport(s);
        this.refreshDemand();
        return;
      case 'frame.ack': {
        const wasStalled = s.pump.stalled;
        s.pump.ack(msg.streamId, msg.seq);
        // A viewer nobody waited for while its acks had stopped is back and missed frames: a keyframe
        // now, of the latest frame, as for a viewer that joins (a still page sends no further one).
        // Also when the ack is for a stream that ended while it was silent: it has no frame of the
        // new one to ack, and onUnit asks for no keyframe on behalf of a stalled viewer.
        if (wasStalled && !s.pump.stalled && s.pump.needKey && s.codec === 'h264' && frameViewer(s)) this.kickEncoder('viewer acked again');
        else if (s.codec === 'h264') this.feedEncoder();
        this.refreshDemand();
        return;
      }
      case 'dom.ack': {
        if (s.mode !== 'dom') return;
        const wasStalled = s.domPump.stalled;
        s.domPump.ack(msg.streamId, msg.seq);
        // A viewer no snapshot was asked for while its acks had stopped is back and missed patches:
        // a snapshot now (a still page sends no further patch that would ask for one). Counted as
        // a resync, so the patch it drops while that snapshot is taken does not ask again.
        if (wasStalled && s.domPump.needKey && domViewer(s) && this.streamTabId !== null) {
          this.domResyncAt = Date.now();
          this.driver?.requestDomSnapshot?.();
        }
        this.refreshDemand();
        return;
      }
      case 'dom.tap': {
        // HTML mode: answered either way, so the phone can say a refused tap did nothing.
        const tabId = this.streamTabId;
        const tap = domTapOf(msg);
        // The phone's own id for this tap, echoed so it knows which tap an answer is for (they can overtake).
        const echo = Number.isSafeInteger(msg.tap) && (msg.tap as number) >= 0 ? { tap: msg.tap as number } : {};
        if (!d?.domTap || !tap || !domViewer(s) || tabId === null || !this.acceptsInput(s, msg.streamId)) {
          this.log(`html: tap refused on arrival (${this.tapRefusal(s, msg.streamId, !!d?.domTap, !!tap)})`);
          if (typeof msg.streamId === 'number') s.send({ t: 'dom.tapped', streamId: msg.streamId, ok: false, reason: 'stale', ...echo });
          return;
        }
        const t0 = Date.now();
        let r: DomTapResult;
        try {
          r = await d.domTap({ tabId, ...tap });
        } catch (e) {
          this.log(`html: tap failed: ${(e as Error).message.slice(0, 200)}`);
          r = { ok: false, reason: 'busy' };
        }
        // One line per tap (human pace): what reached the laptop and what did not, and why.
        this.log(r.ok ? `html: tap clicked (${Date.now() - t0} ms)` : `html: tap refused (${r.reason}${r.detail ? `: ${r.detail}` : ''})`);
        s.send(r.ok ? { t: 'dom.tapped', streamId: msg.streamId, ok: true, ...echo } : { t: 'dom.tapped', streamId: msg.streamId, ok: false, reason: r.reason, ...echo });
        return;
      }
      case 'dom.scroll': {
        const tabId = this.streamTabId;
        if (!d?.domScroll || !domViewer(s) || tabId === null || !this.acceptsInput(s, msg.streamId)) return;
        if (!isInt(msg.doc) || !isInt(msg.node) || msg.node < 0 || !isCss(msg.x) || !isCss(msg.y)) return;
        d.domScroll({ tabId, doc: msg.doc, node: msg.node, x: Math.round(msg.x), y: Math.round(msg.y) });
        return;
      }
      case 'input.touch':
        if (!d || !this.acceptsInput(s, msg.streamId)) return;
        await d.input({ type: 'touch', phase: msg.phase, points: msg.points.map((p) => ({ id: p.id, ...this.toCss(p.x, p.y) })) });
        return;
      case 'input.scroll': {
        if (!d || !this.acceptsInput(s, msg.streamId)) return;
        // A malformed delta would leave NaN in the shared remainder and stop every later scroll (B-035).
        if (![msg.x, msg.y, msg.dx, msg.dy].every((v) => typeof v === 'number' && Number.isFinite(v))) return;
        const at = this.toCss(msg.x, msg.y);
        // A slow finger moves less than a pixel per message: carry the fraction instead of losing it.
        const fx = msg.dx * this.frameViewport.width + this.scrollRest.x;
        const fy = msg.dy * this.frameViewport.height + this.scrollRest.y;
        const dx = Math.round(fx);
        const dy = Math.round(fy);
        if (!Number.isSafeInteger(dx) || !Number.isSafeInteger(dy)) return;
        this.scrollRest = { x: fx - dx, y: fy - dy };
        if (!dx && !dy) return;
        await d.input({ type: 'scroll', ...at, dx, dy });
        return;
      }
      case 'input.text':
        if (d && this.acceptsKeyboard(s, msg.streamId) && typeof msg.text === 'string' && msg.text.length <= 10_000) {
          await d.input({ type: 'text', text: msg.text });
        }
        return;
      case 'input.key':
        if (d && this.acceptsKeyboard(s, msg.streamId)) await d.input({ type: 'key', key: msg.key, modifiers: msg.modifiers ?? 0 });
        return;
      case 'dialog.respond':
        try {
          if (d) await d.respondDialog(msg.dialogId, !!msg.accept, msg.promptText);
        } finally {
          this.closeDialog(msg.dialogId); // answered: gone for every phone, whatever the driver reports
        }
        return;
      case 'hello':
      case 'ping':
        return; // handled by the session
    }
  }

  /** Why a dom.tap was refused before reaching the driver, for the log. */
  private tapRefusal(s: ClientSession, streamId: unknown, driver: boolean, wellFormed: boolean): string {
    if (!driver) return 'no HTML-mode driver';
    if (!wellFormed) return 'malformed';
    if (s.mode !== 'dom') return 'the phone is not in HTML mode';
    if (s.domBlocked) return 'this page cannot be mirrored';
    if (!s.viewing) return 'the phone is not viewing';
    if (this.streamTabId === null) return 'nothing is streamed';
    if (this.inputTransitions !== 0) return 'a tab or size change is in flight';
    if (this.freshStream) return 'the new stream is not on screen yet';
    return `stream ${String(streamId)}, now ${this.streamId}`;
  }

  private acceptsInput(s: ClientSession, streamId: number | undefined): boolean {
    return s.viewing && this.inputTransitions === 0 && this.streamTabId !== null && !this.freshStream && streamId === this.streamId;
  }

  /** Keys carry no coordinates, so any stream of the current tab attach may type (wrap-aware). */
  private acceptsKeyboard(s: ClientSession, streamId: number | undefined): boolean {
    if (!s.viewing || this.attachTransitions !== 0 || this.streamTabId === null || !this.keyboardReady || streamId === undefined) return false;
    return ((this.streamId - streamId) & 0xffff) <= ((this.streamId - this.keyboardStreamId) & 0xffff);
  }

  private withInputTransitions(handlers: Handlers): Handlers {
    return {
      ...handlers,
      'view.start': (s, p) => this.pauseInput(() => handlers['view.start'](s, p), true),
      'tabs.activate': (s, p) => this.pauseInput(() => handlers['tabs.activate'](s, p), true),
    };
  }

  private async pauseInput<T>(action: () => Promise<T>, attach = false): Promise<T> {
    this.inputTransitions++;
    if (attach) this.attachTransitions++;
    try {
      return await action();
    } finally {
      this.inputTransitions--;
      if (attach) this.attachTransitions--;
    }
  }

  // ---------------------------------------------------------------- driver

  private async connectLoop(): Promise<void> {
    let delay = 1000;
    while (!this.closing) {
      const generation = this.profileGeneration;
      const target = this.browserProfileId;
      this.setDriverState('connecting');
      try {
        // The profile's Aside account: the REPL reaches a profile of another account through it, and
        // sessions, models and skills follow the account the browser is on.
        const listing = (await this.profiles.listing().catch(() => null)) ?? this.profiles.cached();
        if (this.closing) return;
        if (generation !== this.profileGeneration) continue;
        if (listing) this.useAccount(listing, target);
        const d = await connectDriver(this.cfg, this.log, target, listing ? this.accountOf(listing, target).arg : null);
        if (this.closing || generation !== this.profileGeneration) {
          await d.close().catch(() => {});
          delay = 1000;
          continue;
        }
        const down = new Promise<void>((resolve) => d.once('down', (err) => {
          // P-cache-res M1: whatever the outgoing profile's driver registered while closing goes too.
          if (generation !== this.profileGeneration) this.resources.resetProfile();
          this.driver = null;
          this.setDriverState('down', driverDownDetail(err));
          this.endStream('driver_lost');
          this.log(`driver down: ${err.message}`);
          resolve();
        }));
        this.wire(d, generation);
        this.driver = d;
        this.setDriverState('ready');
        this.settleProfileWaiters(d.kind === 'cdp'
          ? new RequestError('unsupported', 'profile switching needs the REPL driver')
          : undefined);
        const tabs = await Promise.race([d.listTabs().catch(() => []), down]);
        if (tabs && this.driver === d) {
          this.tabs = tabs;
          this.broadcast({ t: 'tabs.state', tabs });
        }
        await down;
        delay = 1000;
        if (generation !== this.profileGeneration) continue;
      } catch (e) {
        if (this.closing) return;
        if (generation !== this.profileGeneration) {
          delay = 1000;
          continue;
        }
        this.setDriverState('down', driverDownDetail(e));
        this.log(`driver connect failed: ${(e as Error).message} (retry in ${delay / 1000}s)`);
      }
      if (this.closing) return;
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 30_000);
    }
  }

  private wire(d: BrowserDriver, generation = this.profileGeneration): void {
    d.on('frame', (f) => this.onFrame(f));
    // P-cache-res M1: a take of the outgoing profile's driver never registers under the new profile's key.
    d.on('dom', (dom) => {
      if (generation === this.profileGeneration) this.onDom(dom, generation);
    });
    d.on('domFail', (reason, detail) => {
      this.log(reason === "blocked" ? `html: Aside refuses to run anything in this tab: ${detail.slice(0, 200)}` : `html: takes keep failing (${reason}): ${detail.slice(0, 200)}`);
      this.domUnavailable(reason);
    });
    d.on('tabs', (tabs) => {
      this.tabs = tabs;
      this.broadcast({ t: 'tabs.state', tabs });
    });
    d.on('page', (page) => {
      this.page = page;
      this.broadcast({ t: 'page.state', page });
    });
    d.on('dialog', (dialog) => {
      this.dialogs.set(dialog.id, dialog);
      this.broadcast({ t: 'dialog.open', dialog });
    });
    d.on('dialogClosed', (id) => this.closeDialog(id));
    d.on('streamLost', () => this.endStream('tab_closed'));
    d.on('stalled', (_tabId, reloaded) => {
      const message = reloaded
        ? 'This tab had stopped drawing, so it was reloaded.'
        : 'This tab is not drawing, so there is no picture. Reload it or pick another tab.';
      this.broadcast({ t: 'error', error: { code: 'timeout', message } });
    });
  }

  private setDriverState(status: 'connecting' | 'ready' | 'down', detail?: string): void {
    this.driverStatus = status;
    this.driverDetail = detail;
    this.broadcast(this.driverStateMessage());
  }

  private driverStateMessage(): ServerMessage {
    return {
      t: 'driver.state',
      driver: this.driver?.kind ?? null,
      status: this.driverStatus,
      detail: this.driverDetail,
      capabilities: this.capabilities,
      profileId: this.driver?.kind === 'cdp' ? null : this.browserProfileId,
    };
  }

  /** A stream started at `asked` fps: the driver caps it further (REPL screenshots ~15 fps). */
  private noteStreamFps(asked: number): void {
    const cap = this.capabilities.maxFps;
    this.streamFps = cap > 0 ? Math.min(asked, cap) : asked;
  }

  /** `by`: the phone that moved the stream; the others are told when it is now another tab. */
  private beginStream(tabId: string, by?: ClientSession): void {
    const byOther = by !== undefined && this.streamTabId !== null && tabId !== this.streamTabId;
    this.streamId = (this.streamId + 1) & 0xffff;
    this.seq = 0;
    this.lastFrame = null;
    this.lastJpeg = null;
    if (tabId !== this.streamTabId) {
      this.keyboardStreamId = this.streamId;
      this.keyboardReady = false;
    }
    this.log(`stream ${this.streamId}: tab ${tabId.slice(0, 8)} at ${this.viewport?.desktop ? 'desktop size (phone ' : ''}${this.viewport?.width}x${this.viewport?.height}${this.viewport?.desktop ? ')' : ''}`);
    this.streamTabId = tabId;
    this.freshStream = true;
    this.h264Held = null;
    // A new stream may need its own track keyframe at once, even right after the last one's.
    this.trackKeyAt = 0;
    // HTML mode: the mirror of the new stream starts at a snapshot (the driver forgets its takes too).
    this.domSeq = 0;
    this.dropStills();
    this.domDoc = null;
    let domViewer = false;
    for (const s of this.sessions) {
      if (!s.viewing) continue;
      if (this.streamFps) s.pump.setTargetFps(this.streamFps);
      s.pump.reset(this.streamId);
      if (s.mode === 'dom') {
        s.domPump.reset(this.streamId);
        s.domLive = false;
        domViewer = true;
      }
      s.send({ t: 'view.started', streamId: this.streamId, tabId, viewport: this.viewport!, ...(byOther && s !== by ? { byOther: true as const } : {}) });
    }
    if (domViewer) this.driver?.requestDomSnapshot?.();
    // H.264 viewers decode the new stream from its first frame on.
    this.encoder?.requestKeyframe(false, 'new stream');
    this.refreshDemand();
  }

  /**
   * `left` stopped viewing. If it owned the viewport, a phone that still watches gets it: the stream
   * keeps its Display and Sharp (nobody chose another) and restarts at that phone's last reported
   * size when it differs.
   */
  private async handOverViewport(left: ClientSession): Promise<void> {
    if (this.viewportOwner !== left) return;
    const next = [...this.sessions].find((x) => x.viewing && x.viewport);
    this.viewportOwner = next ?? null;
    const d = this.driver;
    if (!next?.viewport || !d || this.streamTabId === null || !this.viewport) return;
    const viewport: Viewport = { ...this.viewport, width: next.viewport.width, height: next.viewport.height };
    if (sameViewport(viewport, this.viewport)) return;
    await this.pauseInput(async () => {
      this.viewport = viewport;
      await d.updateViewport(viewport);
      this.beginStream(this.streamTabId ?? '');
    });
  }

  private endStream(reason: 'tab_closed' | 'driver_lost'): void {
    this.log(`stream ${this.streamId} ended: ${reason}`);
    for (const s of this.sessions) {
      if (!s.viewing) continue;
      s.viewing = false;
      this.closeRtc(s, reason);
      this.lostView.add(s);
      s.send({ t: 'view.stopped', streamId: this.streamId, reason });
    }
    this.streamTabId = null;
    this.dropStills();
    this.lastFrame = null;
    this.lastJpeg = null;
    this.h264Held = null;
    this.viewportOwner = null;
    this.refreshDemand();
    this.syncEncoder();
    // Dialogs of a closed tab or a dead driver can no longer be answered (and their ids are reused).
    for (const id of [...this.dialogs.keys()]) this.closeDialog(id);
  }

  private closeDialog(id: string): void {
    if (this.dialogs.delete(id)) this.broadcast({ t: 'dialog.closed', dialogId: id });
  }

  private onFrame(f: RawFrame): void {
    this.frameViewport = f.viewport;
    const flags = this.freshStream ? FrameFlags.StreamStart : 0;
    const bytes = encodeFrame(
      {
        kind: BinKind.VideoFrame,
        codec: f.codec,
        streamId: this.streamId,
        seq: ++this.seq,
        viewportWidth: f.viewport.width,
        viewportHeight: f.viewport.height,
        flags,
        captureTs: f.ts,
      },
      f.data,
    );
    this.freshStream = false;
    this.keyboardReady = true;
    if (this.streamTabId !== null) {
      this.lastFrame = bytes;
      this.lastJpeg = f.codec === Codec.Jpeg ? { jpeg: f.data, meta: { streamId: this.streamId, seq: this.seq, viewport: f.viewport, captureTs: f.ts, flags }, receivedAt: Date.now() } : null;
    }
    let h264 = false;
    // ffmpeg keeps failing to start: H.264 viewers on the WebSocket get the JPEG frames (the phone
    // decodes either, and a JPEG needs no earlier frame) while the encoder retries with backoff.
    const jpegFallback = this.encoder?.failing === true && f.codec === Codec.Jpeg;
    for (const s of this.sessions) {
      if (!frameViewer(s)) continue;
      if (s.codec === 'h264') {
        h264 = true;
        // Fixed window of 3 for these JPEG frames; their acks are not H.264 round trips.
        if (jpegFallback && !s.rtc?.live) s.pump.offer(this.streamId, this.seq, bytes, true, true);
      } else s.pump.offer(this.streamId, this.seq, bytes);
    }
    if (h264 && f.codec === Codec.Jpeg && this.makeEncoder) {
      this.h264Held = { jpeg: f.data, meta: { streamId: this.streamId, seq: this.seq, viewport: f.viewport, captureTs: f.ts, flags } };
      this.feedEncoder();
    }
    this.refreshDemand();
  }

  /**
   * Encode the held frame if every H.264 viewer has a free slot for it, counting the frames still
   * inside the encoder. Also for viewers waiting for a keyframe: frames encoded past their window
   * while they wait come out right behind the keyframe, do not fit, and break the new chain at once.
   */
  private feedEncoder(): void {
    const held = this.h264Held;
    if (!held || !this.makeEncoder) return;
    // Nothing to encode for: the stream ended, or no H.264 viewer is left (a late ack must not start ffmpeg).
    if (held.meta.streamId !== this.streamId || this.streamTabId === null || ![...this.sessions].some((s) => frameViewer(s) && s.codec === 'h264')) return void (this.h264Held = null);
    this.encoder ??= this.makeEncoder((unit) => this.onUnit(unit));
    const inside = this.encoder.inside;
    const now = Date.now();
    // A track viewer has no acks and must not wait for a stalled WebSocket viewer: with one, every
    // capture goes in (latest-wins and the rate cap pace it), and a WebSocket viewer without room
    // drops deltas until a keyframe, as it would after any loss.
    const onTrack = [...this.sessions].some((s) => s.viewing && s.rtc?.live);
    // Nor do the other WebSocket viewers wait for one whose acks stopped (`stalled`, set by `slots`
    // when its lost-ack timeout fires): slow is paced, silent is not. When every one of them is
    // stalled there is nobody to protect, and the window paces the encoder as for a single viewer.
    let waitFor = false;
    let waitForStalled = false;
    let answering = false;
    for (const s of this.sessions) {
      if (!frameViewer(s) || s.codec !== 'h264') continue;
      const room = s.pump.slots(now) > inside;
      if (!s.pump.stalled) answering = true;
      if (room) continue;
      if (s.pump.stalled) waitForStalled = true;
      else waitFor = true;
    }
    if (!onTrack && (waitFor || (waitForStalled && !answering))) return;
    this.h264Held = null;
    this.encoder.push(held.jpeg, held.meta);
  }

  /**
   * A keyframe for a viewer that joins or switches to H.264 now, not at the next capture: a still
   * page (CDP screencast) sends no further frame, and `requestKeyframe` acts only on the next push.
   * So the latest JPEG goes in again under its own seq: a viewer that already has that seq paints
   * an equal seq again (FrameCanvas drops only older ones), and its ack clears both copies.
   */
  private kickEncoder(reason: string, throttled = false): void {
    this.encoder?.requestKeyframe(throttled, reason);
    if (!this.h264Held) {
      const last = this.lastJpeg;
      if (!last || last.meta.streamId !== this.streamId || this.streamTabId === null) return;
      // Stamped now, not with its old capture time: a repeat of a still page's frame is sent now. A
      // track's RTP clock follows capture time, and repeats that stood still in RTP time while
      // seconds passed taught the phone's jitter buffer a slow clock, so it then held the next real
      // frame for seconds. (It also keeps a bogus multi-second latency out of the stats.)
      // Advanced by the time passed on this machine's clock, so a browser clock (CDP metadata) that
      // differs from it does not matter.
      this.h264Held = { jpeg: last.jpeg, meta: { ...last.meta, captureTs: last.meta.captureTs + (Date.now() - last.receivedAt) } };
    }
    // A frame already held (a WebSocket viewer had no room) goes in now if it can: the cut-over
    // to a track must not wait for an ack or a capture that a still page never sends.
    this.feedEncoder();
  }

  /** A viewer that left may have been the one without room: the held frame goes in if the rest have it. */
  private feedHeld(): void {
    if ([...this.sessions].some((s) => frameViewer(s) && s.codec === 'h264')) this.feedEncoder();
    else this.h264Held = null;
  }

  /** An access unit from the encoder: same stream, seq, viewport and capture time as its JPEG. */
  private onUnit(u: EncodedUnit<FrameMeta>): void {
    const m = u.meta;
    // Encoded from a stream that has ended since (tab switch, resize): its viewers moved on.
    if (this.closing || m.streamId !== this.streamId || this.streamTabId === null) return;
    const all = [...this.sessions].filter((s) => frameViewer(s) && s.codec === 'h264');
    const onTrack = all.filter((s) => s.rtc?.live);
    if (onTrack.length) this.sendOnTrack(onTrack, u);
    const viewers = all.filter((s) => !s.rtc?.live);
    if (!viewers.length) return;
    // A new encoder process: what follows refers only to its own IDR, not to what viewers have.
    if (u.epochStart) for (const s of viewers) s.pump.requireKey();
    const bytes = encodeFrame(
      {
        kind: BinKind.VideoFrame,
        codec: Codec.H264,
        streamId: m.streamId,
        seq: m.seq,
        viewportWidth: m.viewport.width,
        viewportHeight: m.viewport.height,
        flags: m.flags | (u.key ? FrameFlags.KeyFrame : 0),
        captureTs: m.captureTs,
      },
      u.data,
    );
    let starved = false;
    for (const s of viewers) {
      const before = s.pump.state;
      const wasSynced = !s.pump.needKey;
      s.pump.offer(m.streamId, m.seq, bytes, u.key);
      // No restart for a viewer whose acks stopped: it would cost every viewer a keyframe a second.
      if (!s.pump.needKey || s.pump.stalled) continue;
      starved = true;
      const now = Date.now();
      if (wasSynced && now - this.dropLoggedAt > 1000) {
        // Diagnostics for M4a phase 3: why a viewer that was in sync had to break its chain.
        this.dropLoggedAt = now;
        this.log(`h264: dropped seq ${m.seq} (${u.data.length} B) for a viewer: in flight ${before.inFlight}, socket buffer ${Math.round(before.buffered / 1024)} KB, encoder inside ${this.encoder?.inside ?? 0}`);
      }
    }
    // A viewer had to drop a frame (or still waits for its first keyframe): restart, at most once a second.
    if (starved) this.encoder?.requestKeyframe(true, 'a viewer dropped a frame');
    this.refreshDemand();
  }

  /** One access unit to the phones that take H.264 over their WebRTC track. */
  private sendOnTrack(sessions: ClientSession[], u: EncodedUnit<FrameMeta>): void {
    const rtpTs = this.rtpClock.stamp(u.meta.captureTs);
    let payloads: Buffer[] | null = null;
    let waiting = false;
    for (const s of sessions) {
      const slot = s.rtc!;
      if (!slot.peer) continue;
      // A new stream on the track starts at its own keyframe: the encoder may have spent the
      // stream's IDR on a frame of the old one, and a delta would decode against the old tab.
      if (slot.streamMarked !== u.meta.streamId) slot.needKey = true;
      if (slot.needKey && !u.key) {
        waiting = true;
        continue;
      }
      slot.needKey = false;
      // Again after a long still spell: the phone compares rtpTimestamps to the marker in 32-bit
      // signed arithmetic, so a marker more than ~3 h of RTP time old is renewed.
      if (slot.streamMarked !== u.meta.streamId || ((rtpTs - (slot.markRtpTs ?? rtpTs)) >>> 0) > 0x40000000) {
        // Before the stream's first track frame: the phone maps rtpTimestamp to the stream for input.
        s.send({ t: 'rtc.stream', pcId: slot.peer.pcId, streamId: u.meta.streamId, rtpTs, captureTs: u.meta.captureTs });
        slot.streamMarked = u.meta.streamId;
        slot.markRtpTs = rtpTs;
      }
      payloads ??= packetizeH264(u.data);
      slot.peer.send(payloads, rtpTs);
      slot.sent.frames++;
      slot.sent.bytes += u.data.length;
    }
    // As for a WebSocket viewer that dropped a frame: a keyframe, at most once a second.
    const now = Date.now();
    if (waiting && now - this.trackKeyAt > 1000) {
      this.trackKeyAt = now;
      // Not throttled by the encoder's key gap: a throttled request inside it would only re-encode
      // a delta, and a still page sends nothing to try again with.
      this.kickEncoder('track waits for a keyframe');
    }
  }

  private onRtcState(s: ClientSession, slot: RtcSlot, state: RtcPeerState): void {
    if (s.rtc !== slot || !slot.peer) return;
    if (state === 'connected') {
      clearTimeout(slot.timer);
      slot.timer = undefined;
      if (slot.live) return;
      slot.live = true;
      slot.needKey = true;
      slot.streamMarked = null;
      // The WebSocket stops carrying video for this phone; the track starts at a keyframe.
      s.pump.reset(this.streamId);
      s.send({ t: 'rtc.state', pcId: slot.peer.pcId, state: 'live' });
      this.log(`rtc ${slot.peer.pcId}: live`);
      this.kickEncoder('rtc connected');
      this.refreshDemand();
    } else if (state === 'disconnected') {
      if (slot.timer) return;
      slot.timer = setTimeout(() => {
        if (s.rtc === slot) this.closeRtc(s, 'disconnected');
      }, RTC_DISCONNECTED_MS);
    } else {
      this.closeRtc(s, state);
    }
  }

  /** Close this socket's peer; a phone that took video over it gets H.264 over the WebSocket again, from a keyframe. */
  private closeRtc(s: ClientSession, reason: string): void {
    const slot = s.rtc;
    if (!slot) return;
    s.rtc = null;
    clearTimeout(slot.timer);
    if (!slot.peer) return; // still making the offer: rtc.start closes it
    void slot.peer.close();
    s.send({ t: 'rtc.state', pcId: slot.peer.pcId, state: 'closed', reason });
    this.log(`rtc ${slot.peer.pcId}: closed (${reason})`);
    if (slot.live && s.viewing && s.codec === 'h264' && this.sessions.has(s) && !this.closing) {
      s.pump.reset(this.streamId);
      this.kickEncoder('back from rtc');
      this.refreshDemand();
    }
  }

  /** For view.start: H.264 only when this bridge can encode it, JPEG otherwise. */
  private pickCodec(requested: unknown): VideoCodec {
    if (requested === undefined || requested === 'jpeg') return 'jpeg';
    if (requested !== 'h264') throw new RequestError('bad_request', 'codec must be jpeg or h264');
    return this.makeEncoder ? 'h264' : 'jpeg';
  }

  private setCodec(s: ClientSession, codec: VideoCodec): void {
    if (codec !== 'h264') this.closeRtc(s, 'codec changed');
    s.codec = codec;
    s.pump.setKeyed(codec === 'h264');
    // A phone joining a running stream sizes its H.264 window for that stream's fps.
    if (this.streamFps) s.pump.setTargetFps(this.streamFps);
  }

  /** For view.start (`strict` false: `dom` without the capability falls back) and view.mode (`strict`: it fails). */
  private pickMode(requested: unknown, strict: boolean): ViewMode {
    if (requested === 'frames') return 'frames';
    if (requested !== 'dom') throw new RequestError('bad_request', 'mode must be frames or dom');
    if (this.capabilities.dom) return 'dom';
    if (strict) throw new RequestError('unsupported', 'HTML mode needs the bridge started with --dom and the REPL driver.');
    return 'frames';
  }

  /** Set a socket's mode before its stream (re)starts; a DOM socket starts over at a snapshot. */
  private enterMode(s: ClientSession, mode: ViewMode): void {
    if (mode === 'dom') this.closeRtc(s, 'html mode');
    if (mode === 'dom' && (s.mode !== 'dom' || s.domBlocked)) s.domPump.reset(this.streamId);
    s.mode = mode;
    s.domBlocked = false;
    s.domLive = false;
  }

  /**
   * view.mode: only this socket changes. A viewing socket gets `view.started` again (same stream),
   * then what the new mode needs to paint: a snapshot, or the latest picture.
   */
  private switchMode(s: ClientSession, mode: ViewMode): void {
    this.enterMode(s, mode);
    s.pump.reset(this.streamId);
    if (mode === 'dom') s.domPump.reset(this.streamId);
    if (s.viewing && this.streamTabId !== null && this.viewport) {
      this.log(`a phone switched to ${mode === 'dom' ? 'HTML' : 'pictures'}`);
      s.send({ t: 'view.started', streamId: this.streamId, tabId: this.streamTabId, viewport: this.viewport });
      if (mode === 'dom') this.driver?.requestDomSnapshot?.();
      else if (s.codec === 'h264') this.kickEncoder('viewer switched to pictures');
      else if (this.lastFrame) s.pump.offer(this.streamId, this.seq, this.lastFrame);
    }
    this.refreshDemand();
    this.syncEncoder();
    this.feedHeld();
  }

  /**
   * HTML mode: a DOM take of the streamed tab. Like a first frame it opens input; then its URLs are
   * rewritten to capability URLs and it is sent, in take order, to the DOM viewers.
   */
  private onDom(d: RawDom, generation = this.profileGeneration): void {
    if (this.streamTabId === null || this.closing) return;
    this.frameViewport = d.viewport;
    this.freshStream = false;
    this.keyboardReady = true;
    const streamId = this.streamId;
    this.domChain = this.domChain.then(() => this.sendDom(d, streamId, generation)).catch((e) => this.log(`html: batch failed: ${(e as Error).message}`));
  }

  private async sendDom(d: RawDom, streamId: number, generation = this.profileGeneration): Promise<void> {
    if (streamId !== this.streamId || generation !== this.profileGeneration || ![...this.sessions].some((s) => domViewer(s))) return;
    if (d.kind === 'snap') {
      const prev = this.domDoc;
      if (prev?.doc !== d.doc) this.resources.clearStills();
      this.domDoc = { doc: d.doc, base: d.base || d.url, url: d.url, tags: new Map(), bases: new Map(), pics: prev?.doc === d.doc ? prev.pics : new Map() };
    }
    const doc = this.domDoc;
    if (!doc || doc.doc !== d.doc) return this.resyncDom(false); // a patch of a document the phones never got
    if (d.kind === 'patch') {
      // pushState or a new <base> since the last take: this patch's URLs resolve against the page as it is now.
      if (d.base) doc.base = d.base;
      if (d.url) doc.url = d.url;
    }
    const ctx: RewriteCtx = {
      base: doc.base,
      register: (url, kind, warm) => this.resources.register(url, kind, doc.url, warm),
      tagOf: (id) => doc.tags.get(id),
      noteTag: (id, tag) => void doc.tags.set(id, tag),
      baseOf: (id) => doc.bases.get(id),
      noteBase: (id, base) => void doc.bases.set(id, base),
    };
    // F2: stills go to the store first; the batch carries only their capability URLs.
    const picOps = d.pics?.length ? this.storePics(d.doc, d.pics, d.shot) : [];
    for (const op of picOps) {
      if (op.pic) doc.pics.set(op.i, op.pic);
      else doc.pics.delete(op.i);
    }
    let json: string;
    if (d.kind === 'snap') {
      rewriteNode(d.root, ctx);
      if (doc.pics.size) attachPics(d.root, doc.pics);
      json = JSON.stringify({ doc: d.doc, url: d.url, root: d.root, styles: d.styles.map((css) => rewriteCss(css, doc.base, ctx)), scroll: d.scroll, ...(d.scrolls?.length ? { scrolls: d.scrolls } : {}) });
    } else {
      rewriteOps(d.ops, ctx);
      // A node a patch adds (a canvas moved by a framework) gets its still too: the helper believes the phone has it.
      if (doc.pics.size) for (const op of d.ops) if (op.o === 'kids' && op.add) for (const n of op.add) attachPics(n, doc.pics);
      const ops = picOps.length ? [...d.ops, ...picOps] : d.ops;
      if (!ops.length) return;
      json = JSON.stringify({ doc: d.doc, ops });
    }
    const gz = await gzipAsync(json);
    if (streamId !== this.streamId || generation !== this.profileGeneration || this.closing) return;
    if (d.kind === 'snap' && gz.length > MAX_DOM_SNAPSHOT) {
      this.log(`html: snapshot is ${Math.round(gz.length / 1024)} KB gzip (cap ${MAX_DOM_SNAPSHOT / 1024} KB)`);
      return this.domUnavailable('too_large');
    }
    if (d.kind === 'patch' && gz.length > MAX_DOM_PATCH) {
      const now = Date.now();
      this.domOverCap = [...this.domOverCap.filter((t) => now - t < CHURN_WINDOW_MS), now];
      if (this.domOverCap.length >= CHURN_LIMIT) return this.domUnavailable('churn');
      return this.resyncDom(false);
    }
    const seq = ++this.domSeq;
    const key = d.kind === 'snap';
    const bytes = encodeFrame(
      {
        kind: key ? BinKind.DomSnapshot : BinKind.DomPatch,
        codec: 0 as Codec,
        streamId,
        seq,
        viewportWidth: d.viewport.width,
        viewportHeight: d.viewport.height,
        flags: key ? FrameFlags.KeyFrame : 0,
        captureTs: d.ts,
      },
      gz,
    );
    let starved = false;
    let starvedStalled = false;
    let answering = false;
    for (const s of this.sessions) {
      if (!domViewer(s)) continue;
      if (key && !s.domLive) {
        s.domLive = true;
        s.send({ t: 'dom.state', streamId, status: 'live' });
      }
      s.domPump.offer(streamId, seq, bytes, key);
      if (!s.domPump.stalled) answering = true;
      if (!s.domPump.needKey) continue;
      if (s.domPump.stalled) starvedStalled = true;
      else starved = true;
    }
    // A viewer had to drop a patch (or still waits for its first snapshot): a new snapshot, at most once a second.
    // Not for a viewer whose acks stopped (`stalled`) while another one answers: it would cost that
    // one a snapshot a second. It gets its snapshot when it acks again (`dom.ack`). When every
    // viewer is stalled there is nobody to protect, and they are resynced as a single one is.
    if (starved || (starvedStalled && !answering)) this.resyncDom(true);
    this.refreshDemand();
  }

  /**
   * F2: a take's pictures into the still store (resources.ts checks type, magic bytes and size), as
   * `pic` ops. A still the store refuses is left out (the placeholder keeps what it shows); one over
   * the take's budget is also reported to the driver, so the helper sends it again at a later take.
   * The viewport shot is outside the budget and stored once for all of its crops.
   */
  private storePics(doc: number, pics: RawPic[], shot: Buffer | undefined): Extract<DomOp, { o: 'pic' }>[] {
    const ops: Extract<DomOp, { o: 'pic' }>[] = [];
    const later: number[] = [];
    let shotSrc: string | null | undefined;
    let shotRefused = false;
    let bytes = 0;
    for (const p of pics) {
      if (!Number.isSafeInteger(p.i) || !(p.w >= 0) || !(p.h >= 0)) continue;
      let src: string | null = null;
      if (p.shot) {
        if (shotSrc === undefined) {
          shotSrc = shot ? this.resources.putStill('shot', shot, MAX_SHOT_BYTES) : null;
          if (!shotSrc && shot) {
            shotRefused = true;
            this.log(`html: the viewport shot was refused (${shot.length >> 10} KB)`);
          }
        }
        src = shotSrc;
      } else if (typeof p.data === 'string') {
        const size = Math.floor((p.data.length * 3) / 4);
        if (bytes + size > MAX_STILLS_PER_TAKE) {
          later.push(p.i);
          continue;
        }
        src = this.resources.putStill(`${doc}:${p.i}`, p.data, MAX_STILL);
        if (src) bytes += size;
        else this.log(`html: a still of node ${p.i} was refused (not a JPEG/PNG, or over ${MAX_STILL >> 10} KB)`);
      }
      if (!src) continue;
      ops.push({ o: 'pic', i: p.i, pic: { src, w: p.w, h: p.h, ...(p.crop ? { crop: p.crop, ...(p.clip ? { clip: p.clip } : {}) } : {}) } });
    }
    if (later.length || shotRefused) this.driver?.refusePics?.(later, shotRefused);
    return ops;
  }

  /** F2: no still of the old mirror stays (a new stream or tab, the end of the stream, the release): the phones' pictures are rebuilt from a snapshot. */
  private dropStills(): void {
    this.resources.clearStills();
    this.domDoc?.pics.clear();
  }

  /** The DOM chain is broken: every DOM viewer waits for the next snapshot, which is asked for now. */
  private resyncDom(throttled: boolean): void {
    const now = Date.now();
    if (!throttled) for (const s of this.sessions) if (domViewer(s)) s.domPump.requireKey();
    if (throttled && now - this.domResyncAt < DOM_RESYNC_MS) return;
    this.domResyncAt = now;
    this.driver?.requestDomSnapshot?.();
  }

  /** This page cannot be mirrored: the DOM viewers are told (they switch to pictures) and get no more takes. */
  private domUnavailable(reason: DomUnavailable): void {
    let n = 0;
    // A blocked page says which address it refused (the page state of the streamed tab, not another's).
    const url = reason === 'blocked' && this.page && this.page.tabId === this.streamTabId ? this.page.url : undefined;
    for (const s of this.sessions) {
      if (!domViewer(s)) continue;
      n++;
      s.domBlocked = true;
      s.domPump.reset(this.streamId);
      s.send({ t: 'dom.state', streamId: this.streamId, status: 'unavailable', reason, ...(url ? { url } : {}) });
    }
    if (n) this.log(reason === 'blocked' ? `html: Aside refuses to read this page (a frame of another site); ${n} phone${n === 1 ? '' : 's'} told to show pictures` : `html: this page cannot be mirrored (${reason}); ${n} phone${n === 1 ? '' : 's'} told to show pictures`);
    this.domOverCap = [];
    this.refreshDemand();
  }

  /** ffmpeg runs only while at least one H.264 socket views. */
  private syncEncoder(): void {
    if (!this.encoder?.running) return;
    if (this.closing || ![...this.sessions].some((s) => frameViewer(s) && s.codec === 'h264')) void this.encoder.stop();
  }

  private refreshDemand(): void {
    clearTimeout(this.demandTimer);
    this.demandTimer = undefined;
    const d = this.driver;
    if (!d || this.closing) return;
    // HTML mode: a DOM viewer asks for takes, not screenshots (and a page with only DOM viewers is never shot).
    const viewers = [...this.sessions].filter((s) => frameViewer(s));
    const domViewers = [...this.sessions].filter((s) => domViewer(s));
    const now = Date.now();
    const wanted = viewers.some((s) => s.pump.hasCapacity(now));
    const domWanted = domViewers.some((s) => s.domPump.hasCapacity(now));
    d.setFrameDemand(wanted);
    d.setDomDemand?.(domWanted);
    // The last DOM viewer left (mode switch, stop, disconnect, page not mirrorable): the laptop tab
    // gets its page back. Never tied to `domWanted`, which also drops on every full ack window.
    const held = domViewers.length > 0;
    if (this.domHeld && !held) {
      this.dropStills();
      void d.releaseDom?.().catch(() => {});
    }
    this.domHeld = held;
    if (d.kind !== 'repl' || !this.streamTabId) return;

    // A paused pull driver gets no further frames to trigger an ACK-window or socket check.
    const waits = [...(wanted ? [] : viewers.map((s) => s.pump.capacityRetryMs(now))), ...(domWanted ? [] : domViewers.map((s) => s.domPump.capacityRetryMs(now)))];
    if (!waits.length) return;
    this.demandTimer = setTimeout(() => this.refreshDemand(), Math.min(...waits)).unref();
  }

  private toCss(nx: number, ny: number): { x: number; y: number } {
    const { width, height } = this.frameViewport.width ? this.frameViewport : (this.viewport ?? { width: 0, height: 0 });
    return { x: Math.round(clamp01(nx) * width), y: Math.round(clamp01(ny) * height) };
  }

  private hasAuthedClient(): boolean {
    return [...this.sessions].some((s) => s.authed);
  }

  private syncAgentPoll(): void {
    const hasAuthed = this.hasAuthedClient();
    // A queued message is sent when its run ends, also with no phone connected.
    if (this.closing || (!hasAuthed && !this.queue.waiting().length)) {
      if (this.agentPollTimer) {
        clearInterval(this.agentPollTimer);
        this.agentPollTimer = null;
      }
      this.agentPollAbort?.abort();
      this.agentPollAbort = null;
      if (!hasAuthed) this.lastAgentStateKey = null;
      return;
    }
    if (!this.agentPollTimer) {
      this.agentPollAbort = new AbortController();
      this.agentPollTimer = setInterval(() => {
        void (this.hasAuthedClient() ? this.refreshAgentState() : this.pumpQueue());
      }, AGENT_STATE_POLL_MS);
      this.agentPollTimer.unref();
    }
  }

  private triggerAgentStateRefresh(): void {
    if (this.closing) return;
    if (this.agent.tryRefreshExternalSync()) {
      this.emitAgentStateIfChanged();
      return;
    }
    this.emitAgentStateIfChanged();
    if (this.hasAuthedClient()) void this.refreshAgentState();
  }

  private emitAgentStateIfChanged(): void {
    // Sample activeRunIds synchronously right before sending.
    const state = this.agent.state();
    const key = agentStateKey(state);
    if (key === this.lastAgentStateKey) return;
    this.lastAgentStateKey = key;
    this.broadcast({ t: 'agent.state', ...state });
  }

  private mustDriver(): BrowserDriver {
    if (!this.driver) throw new RequestError('driver_unavailable', `browser driver is ${this.driverStatus}${this.driverDetail ? `: ${this.driverDetail}` : ''}`);
    return this.driver;
  }
}

/** The tabs and files of a message, for its run card. */
const attachedMeta = (tabs: TabInfo[], files: Delivered[]): Pick<RunMeta, 'tabRefs' | 'files'> => ({
  tabRefs: tabs.length ? tabs.map(({ id, title, url }) => ({ id, title, url })) : undefined,
  files: files.length ? files.map(({ name, size, mime }) => ({ name, size, mime })) : undefined,
});

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
/** A scroll position in CSS px a page can have. */
const isCss = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 10_000_000;

/** A well-formed dom.tap (fractions clamped to the box), or null. */
function domTapOf(msg: { doc?: unknown; node?: unknown; fx?: unknown; fy?: unknown; text?: unknown }): Omit<DomTap, 'tabId'> | null {
  const { doc, node, fx, fy, text } = msg;
  if (!isInt(doc) || !isInt(node) || node <= 0) return null;
  if (typeof fx !== 'number' || typeof fy !== 'number' || !Number.isFinite(fx) || !Number.isFinite(fy)) return null;
  if (text !== undefined && (typeof text !== 'string' || text.length > 200)) return null;
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  return { doc, node, fx: clamp(fx), fy: clamp(fy), ...(text !== undefined ? { text } : {}) };
}

/** Gets pictures (any codec). */
const frameViewer = (s: ClientSession) => s.viewing && s.mode !== 'dom';
/** Gets the DOM mirror (HTML mode) and has not been told it is unavailable. */
const domViewer = (s: ClientSession) => s.viewing && s.mode === 'dom' && !s.domBlocked;

const agentStateKey = (s: { runningSessionIds: string[]; activeRunIds: string[]; pendingApprovals?: unknown[] }) =>
  JSON.stringify([s.runningSessionIds, s.activeRunIds, s.pendingApprovals ?? []]);

/** A driver error that means "this tab id does not exist (any more)" becomes `not_found`; others pass through. */
function tabGone(e: unknown): unknown {
  // "has been closed": the REPL still held the page object of a tab that was closed on the laptop.
  // "Session with given id not found": the same for a tab closed outside the REPL session.
  return /No open browser tab found|No target with given id|No tab with (given )?id|(Tab|Target) not found|not found for targetId|Target page, context or browser has been closed|Session with given id not found/i.test((e as Error)?.message ?? '')
    ? new RequestError('not_found', 'That tab is no longer open.')
    : e;
}

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);
const clampInt = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(Number(n) || lo)));

function validateSessionId(value: unknown): void {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(value)) {
    throw new RequestError('bad_request', 'invalid sessionId');
  }
}

function validateRunId(value: unknown): void {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(value)) throw new RequestError('bad_request', 'invalid runId');
}

function validateRoutineId(value: unknown): void {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value)) throw new RequestError('bad_request', 'invalid routine id');
}

/** Scheduler errors as request errors (same code and words). */
function routineCall<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof RoutineError) throw new RequestError(e.code, e.message);
    throw e;
  }
}

const LATE_UPLOAD_WAIT_MS = 10_000;

function validatePrompt(value: unknown): void {
  if (typeof value !== 'string' || !value.trim()) throw new RequestError('bad_request', 'prompt must be a non-empty string');
}

function validatePageNumber(name: string, value: unknown): void {
  if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < 0)) {
    throw new RequestError('bad_request', `${name} must be a non-negative integer`);
  }
}

function sameViewport(a: Viewport, b: Viewport | null): boolean {
  return !!b && a.width === b.width && a.height === b.height && a.dpr === b.dpr && a.mobile === b.mobile && !!a.desktop === !!b.desktop;
}

function sanitizeViewport(v: Viewport | undefined): Viewport {
  if (!v) throw new RequestError('bad_request', 'viewport is required');
  return {
    width: clampInt(v.width, 240, 1600),
    height: clampInt(v.height, 320, 2400),
    dpr: Math.min(3, Math.max(1, Number(v.dpr) || 2)),
    mobile: v.desktop === true ? false : v.mobile !== false,
    ...(v.desktop === true ? { desktop: true } : {}),
  };
}

function sanitizeClip(c: ScreenshotClip | undefined): ScreenshotClip | undefined {
  if (c === undefined) return undefined;
  if (
    typeof c !== 'object' ||
    c === null ||
    !Number.isFinite(c.x) ||
    !Number.isFinite(c.y) ||
    !Number.isFinite(c.width) ||
    !Number.isFinite(c.height)
  ) {
    throw new RequestError('bad_request', 'clip must have finite x, y, width, height');
  }
  const x = clamp01(c.x);
  const y = clamp01(c.y);
  const width = Math.min(1 - x, Math.max(0, c.width));
  const height = Math.min(1 - y, Math.max(0, c.height));
  if (width <= 0 || height <= 0) throw new RequestError('bad_request', 'clip width and height must be positive');
  return { x, y, width, height };
}

/** F2: each placeholder in a snapshot gets the picture the phone had for it (the phone builds them all again). */
function attachPics(root: DomNode, pics: Map<number, DomPic>): void {
  const stack = [root];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.box) {
      const pic = pics.get(n.i);
      if (pic) n.pic = pic;
    } else if (n.c) stack.push(...n.c);
  }
}

/** Profile and model of a session in an account's state.db (another account than the agent's), or null. */
function sessionMetaIn(store: SessionStore, sessionId: string): SessionMeta | null {
  try {
    const s = store.available ? store.get(sessionId) : null;
    if (!s || (!s.profileId && !s.model)) return null;
    return { ...(s.profileId ? { profileId: s.profileId } : {}), ...(s.model ? { model: s.model } : {}) };
  } catch {
    return null;
  }
}
