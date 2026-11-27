import {
  BinKind,
  FrameFlags,
  encodeFrame,
  type Capabilities,
  type ClientEvent,
  type DialogInfo,
  type PageState,
  type RequestParams,
  type RequestResult,
  type RequestType,
  type ServerMessage,
  type TabInfo,
  type Viewport,
} from '@aside-tether/protocol';
import { AsideAgent } from '../agent/aside-agent.ts';
import { ModelCatalog, ProfileCatalog, SkillWatcher, readDefaultModel } from '../agent/catalog.ts';
import { SessionHistory } from '../agent/history.ts';
import { OptionError, buildPrompt, validateRunOptions } from '../agent/prompt.ts';
import type { Config } from '../config.ts';
import type { BrowserDriver, RawFrame } from '../browser/driver.ts';
import { connectDriver } from '../browser/select.ts';
import { RequestError, type ClientSession } from './client-session.ts';

type Handlers = { [T in RequestType]: (s: ClientSession, p: RequestParams<T>) => Promise<RequestResult<T>> };
type ValidatedProfile = { profileId: string; order: number };

const AGENT_STATE_POLL_MS = 2_000;
/** A cached running set younger than this may go into a snapshot; older ones wait for a fresh read. */
const AGENT_STATE_FRESH_MS = 2 * AGENT_STATE_POLL_MS;
const NOT_RUNNING_MSG = 'Session is not running — send it as a follow-up';

/**
 * Process-wide state: one browser driver, one agent wrapper, many phone sockets.
 * All viewers share the single stream. An explicit view.start moves it; an automatic one (`join`)
 * joins a stream another phone views. The viewport belongs to the phone that last started it
 * explicitly and passes to a remaining viewer when that phone stops viewing;
 * each socket gets its own FramePump so one slow phone cannot slow the others.
 */
export class Hub {
  readonly cfg: Config;
  readonly agent: AsideAgent;
  readonly history: SessionHistory;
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
  private models: ModelCatalog;
  private skills: SkillWatcher;

  private streamId = 0;
  private seq = 0;
  private streamTabId: string | null = null;
  /** Latest encoded frame of this stream, for a join that may not trigger a repaint. */
  private lastFrame: Uint8Array | null = null;
  private viewport: Viewport | null = null;
  /** Phone whose size `viewport` is; only its resizes apply. */
  private viewportOwner: ClientSession | null = null;
  private frameViewport = { width: 0, height: 0 };
  private freshStream = false;
  private inputTransitions = 0;
  /** Tab attaches in flight; a same-tab viewport change does not unbind the keyboard. */
  private attachTransitions = 0;
  /** First stream ID of the current tab attach and whether that tab has produced a frame. */
  private keyboardStreamId = 0;
  private keyboardReady = false;
  private demandTimer: NodeJS.Timeout | undefined;

  private tabs: TabInfo[] = [];
  private page: PageState | null = null;
  private dialogs = new Map<string, DialogInfo>();
  /** Sessions whose stream the bridge ended (tab closed, driver lost), not the phone itself. */
  private lostView = new WeakSet<ClientSession>();
  /** Sessions that asked for the view and did not stop it since: only for these a pending start counts. */
  private wantsView = new WeakSet<ClientSession>();

  constructor(cfg: Config, log: (m: string) => void) {
    this.cfg = cfg;
    this.log = log;
    this.agent = new AsideAgent({ asideBin: cfg.asideBin, profile: cfg.asideProfile, asideHome: cfg.asideHome });
    this.agent.on('event', (event) => {
      this.broadcast({ t: 'agent.event', event });
      if (event.kind === 'session' || event.kind === 'done') this.triggerAgentStateRefresh();
    });
    this.agent.on('state', () => this.triggerAgentStateRefresh());
    this.browserProfileId = cfg.asideProfile;
    this.profiles = new ProfileCatalog(cfg.asideBin);
    this.models = new ModelCatalog(cfg.asideHome);
    this.skills = new SkillWatcher(cfg.asideHome);
    this.history = new SessionHistory(cfg.asideHome);
    this.skills.on('change', (skills) => this.broadcast({ t: 'agent.skills', skills }));
  }

  start(): void {
    this.skills.start();
    void this.connectLoop();
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    this.settleProfileWaiters(new RequestError('driver_unavailable', 'bridge is shutting down'));
    this.refreshDemand();
    this.syncAgentPoll();
    this.skills.stop();
    for (const s of this.sessions) s.close('shutdown');
    await this.agent.shutdown();
    await this.driver?.close().catch(() => {});
  }

  get capabilities(): Capabilities {
    return this.driver?.capabilities ?? { driver: 'repl', touch: false, dialogs: false, mobileEmulation: false, maxFps: 0, agent: true };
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
    this.syncAgentPoll();
    if (this.hasAuthedClient()) void this.refreshAgentState();
  }

  remove(s: ClientSession): void {
    this.sessions.delete(s);
    this.awaitingAgentState.delete(s);
    this.syncAgentPoll();
    this.wantsView.delete(s);
    this.refreshDemand();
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
  }

  broadcast(msg: ServerMessage): void {
    for (const s of this.sessions) if (s.authed && !(msg.t === 'agent.state' && this.awaitingAgentState.has(s))) s.send(msg);
  }

  // ---------------------------------------------------------------- requests

  readonly handlers: Handlers = this.withInputTransitions({
    'view.start': async (s, p) => {
      const d = this.mustDriver();
      const viewport = sanitizeViewport(p.viewport);
      s.viewport = viewport;
      this.wantsView.add(s);
      if (p.join && this.streamTabId !== null && this.viewport && [...this.sessions].some((x) => x !== s && x.viewing)) {
        // An automatic start (reconnect, wake) does not take the stream from a phone that views it:
        // it joins that stream as it is (tab and viewport).
        s.viewing = true;
        this.lostView.delete(s);
        s.pump.reset(this.streamId);
        s.send({ t: 'view.started', streamId: this.streamId, tabId: this.streamTabId, viewport: this.viewport });
        if (this.lastFrame) s.pump.offer(this.streamId, this.seq, this.lastFrame);
        this.refreshDemand();
        return { streamId: this.streamId, tabId: this.streamTabId, joined: true };
      }
      let tabId: string;
      try {
        // Exactly the tab that was asked for. Only a start without tabId means "the active tab";
        // a tab that is gone (closed, other profile, bridge restarted) is never replaced by another.
        ({ tabId } = await d.startStream({
          tabId: p.tabId,
          viewport,
          quality: clampInt(p.quality ?? this.cfg.jpegQuality, 30, 90),
          maxFps: clampInt(p.maxFps ?? this.cfg.maxFps, 1, this.cfg.maxFps),
        }));
      } catch (e) {
        throw p.tabId ? tabGone(e) : e;
      }
      // Only a start that succeeded decides the viewport and who is watching: starts can overlap,
      // and one that fails must leave what another one set (or is about to set) alone.
      this.viewport = viewport;
      if (!this.wantsView.has(s)) {
        // The phone stopped (went to the background, or is gone) while the tab was attaching: it
        // stays stopped. Phones that still watch follow the shared stream; for nobody it is stopped.
        if ([...this.sessions].some((x) => x.viewing)) this.beginStream(tabId);
        else await d.stopStream().catch(() => {});
        return { streamId: this.streamId, tabId };
      }
      s.viewing = true;
      this.lostView.delete(s);
      this.viewportOwner = s;
      this.beginStream(tabId, s);
      return { streamId: this.streamId, tabId };
    },
    nav: async (_s, p) => this.mustDriver().navigate(p.action, p.url),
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
    'agent.run': async (_s, p) => {
      validatePrompt(p.prompt);
      const isNew = p.sessionId === undefined;
      if (!isNew) validateSessionId(p.sessionId);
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
      const tabs = this.resolveTabRefs(p.tabRefs);
      const runId = this.agent.run({
        ...opts,
        sessionId: p.sessionId,
        prompt: buildPrompt(p.prompt, { skills: p.skills, tabs }),
        display: p.prompt,
        meta: { ...opts, skills: p.skills, tabRefs: tabs.length ? tabs.map(({ id, title, url }) => ({ id, title, url })) : undefined },
      });
      this.triggerAgentStateRefresh();
      // Tabs follow the profile the agent works in, so the user can watch and take over.
      if (profile && this.cfg.driver !== 'cdp' && this.driver?.kind !== 'cdp') {
        void this.switchProfile(profile).catch((e) => this.log(`profile switch failed: ${(e as Error).message}`));
      }
      return { runId };
    },
    'agent.steer': async (_s, p) => {
      validateSessionId(p.sessionId);
      validatePrompt(p.prompt);
      if (!(await this.agent.isSessionRunning(p.sessionId))) {
        this.emitAgentStateIfChanged();
        throw new RequestError('agent_failed', NOT_RUNNING_MSG);
      }
      await this.agent.steer(p.sessionId, buildPrompt(p.prompt, { tabs: this.resolveTabRefs(p.tabRefs) }));
      this.triggerAgentStateRefresh();
      return {};
    },
    'agent.queue': async (_s, p) => {
      validateSessionId(p.sessionId);
      validatePrompt(p.prompt);
      if (!(await this.agent.isSessionRunning(p.sessionId))) {
        this.emitAgentStateIfChanged();
        throw new RequestError('agent_failed', NOT_RUNNING_MSG);
      }
      await this.agent.queue(p.sessionId, buildPrompt(p.prompt, { tabs: this.resolveTabRefs(p.tabRefs) }));
      this.triggerAgentStateRefresh();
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
      await this.agent.stop(p.sessionId);
      this.triggerAgentStateRefresh();
      return {};
    },
    'agent.handback': async (_s, p) => {
      validateSessionId(p.sessionId);
      if (p.note !== undefined && typeof p.note !== 'string') throw new RequestError('bad_request', 'note must be a string');
      const runId = await this.agent.handback(p.sessionId, p.note);
      this.triggerAgentStateRefresh();
      return { runId };
    },
    'agent.sessions': async (_s, p) => {
      validatePageNumber('limit', p.limit);
      validatePageNumber('offset', p.offset);
      return this.agent.sessions({ profileId: p.profileId, limit: p.limit, offset: p.offset });
    },
    'agent.inspect': async (_s, p) => {
      validateSessionId(p.sessionId);
      return this.agent.inspect(p.sessionId);
    },
    'agent.history': async (_s, p) => {
      validateSessionId(p.sessionId);
      validatePageNumber('before', p.before);
      validatePageNumber('limit', p.limit);
      return this.history.page(p.sessionId, { before: p.before, limit: p.limit });
    },
    'agent.options': async () => {
      const profiles = await this.profiles.list().catch(() => []);
      return {
        profiles,
        browserProfileId: this.driver?.kind === 'cdp' ? null : this.browserProfileId,
        defaultProfileId: this.cfg.asideProfile ?? profiles[0]?.id ?? null,
        models: this.models.list(),
        defaultModel: readDefaultModel(this.cfg.asideHome),
        skills: this.skills.list(),
      };
    },
    'browser.profile': async (_s, p) => {
      await this.switchProfile(await this.validateProfile(p.profileId));
      return { profileId: p.profileId };
    },
  });

  /** Resolve tab ids the phone referenced against the current tab list (unknown ids are dropped). */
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
    if (profileId === this.browserProfileId && this.driverStatus === 'ready') return;

    const changed = profileId !== this.browserProfileId;
    if (changed) {
      this.profileGeneration++;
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
        s.viewport = viewport;
        // Another phone owns the viewport: this size is kept for when it is handed over.
        if (!d || !s.viewing || (this.viewportOwner?.viewing && this.viewportOwner !== s)) return;
        this.viewportOwner = s;
        await this.pauseInput(async () => {
          this.viewport = viewport;
          await d.updateViewport(this.viewport);
          this.beginStream(this.streamTabId ?? '');
        });
        return;
      }
      case 'view.stop':
        s.viewing = false;
        this.lostView.delete(s);
        this.wantsView.delete(s);
        s.send({ t: 'view.stopped', streamId: this.streamId, reason: 'client' });
        if (![...this.sessions].some((x) => x.viewing)) await d?.stopStream();
        else await this.handOverViewport(s);
        this.refreshDemand();
        return;
      case 'frame.ack':
        s.pump.ack(msg.streamId, msg.seq);
        this.refreshDemand();
        return;
      case 'input.touch':
        if (!d || !this.acceptsInput(s, msg.streamId)) return;
        await d.input({ type: 'touch', phase: msg.phase, points: msg.points.map((p) => ({ id: p.id, ...this.toCss(p.x, p.y) })) });
        return;
      case 'input.scroll': {
        if (!d || !this.acceptsInput(s, msg.streamId)) return;
        const at = this.toCss(msg.x, msg.y);
        await d.input({ type: 'scroll', ...at, dx: Math.round(msg.dx * this.frameViewport.width), dy: Math.round(msg.dy * this.frameViewport.height) });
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
        const d = await connectDriver(this.cfg, this.log, target);
        if (this.closing || generation !== this.profileGeneration) {
          await d.close().catch(() => {});
          delay = 1000;
          continue;
        }
        const down = new Promise<void>((resolve) => d.once('down', (err) => {
          this.driver = null;
          this.setDriverState('down', err.message);
          this.endStream('driver_lost');
          this.log(`driver down: ${err.message}`);
          resolve();
        }));
        this.wire(d);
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
        this.setDriverState('down', (e as Error).message);
        this.log(`driver connect failed: ${(e as Error).message} (retry in ${delay / 1000}s)`);
      }
      if (this.closing) return;
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 30_000);
    }
  }

  private wire(d: BrowserDriver): void {
    d.on('frame', (f) => this.onFrame(f));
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

  /** `by`: the phone that moved the stream; the others are told when it is now another tab. */
  private beginStream(tabId: string, by?: ClientSession): void {
    const byOther = by !== undefined && this.streamTabId !== null && tabId !== this.streamTabId;
    this.streamId = (this.streamId + 1) & 0xffff;
    this.seq = 0;
    this.lastFrame = null;
    if (tabId !== this.streamTabId) {
      this.keyboardStreamId = this.streamId;
      this.keyboardReady = false;
    }
    this.streamTabId = tabId;
    this.freshStream = true;
    for (const s of this.sessions) {
      if (!s.viewing) continue;
      s.pump.reset(this.streamId);
      s.send({ t: 'view.started', streamId: this.streamId, tabId, viewport: this.viewport!, ...(byOther && s !== by ? { byOther: true as const } : {}) });
    }
    this.refreshDemand();
  }

  /**
   * `left` stopped viewing. If it owned the viewport, a phone that still watches gets it (its last
   * reported size) and the stream restarts at that size.
   */
  private async handOverViewport(left: ClientSession): Promise<void> {
    if (this.viewportOwner !== left) return;
    const next = [...this.sessions].find((x) => x.viewing && x.viewport);
    this.viewportOwner = next ?? null;
    const d = this.driver;
    if (!next?.viewport || !d || this.streamTabId === null || sameViewport(next.viewport, this.viewport)) return;
    const viewport = next.viewport;
    await this.pauseInput(async () => {
      this.viewport = viewport;
      await d.updateViewport(viewport);
      this.beginStream(this.streamTabId ?? '');
    });
  }

  private endStream(reason: 'tab_closed' | 'driver_lost'): void {
    for (const s of this.sessions) {
      if (!s.viewing) continue;
      s.viewing = false;
      this.lostView.add(s);
      s.send({ t: 'view.stopped', streamId: this.streamId, reason });
    }
    this.streamTabId = null;
    this.lastFrame = null;
    this.viewportOwner = null;
    this.refreshDemand();
    // Dialogs of a closed tab or a dead driver can no longer be answered (and their ids are reused).
    for (const id of [...this.dialogs.keys()]) this.closeDialog(id);
  }

  private closeDialog(id: string): void {
    if (this.dialogs.delete(id)) this.broadcast({ t: 'dialog.closed', dialogId: id });
  }

  private onFrame(f: RawFrame): void {
    this.frameViewport = f.viewport;
    const bytes = encodeFrame(
      {
        kind: BinKind.VideoFrame,
        codec: f.codec,
        streamId: this.streamId,
        seq: ++this.seq,
        viewportWidth: f.viewport.width,
        viewportHeight: f.viewport.height,
        flags: this.freshStream ? FrameFlags.StreamStart : 0,
        captureTs: f.ts,
      },
      f.data,
    );
    this.freshStream = false;
    this.keyboardReady = true;
    if (this.streamTabId !== null) this.lastFrame = bytes;
    for (const s of this.sessions) if (s.viewing) s.pump.offer(this.streamId, this.seq, bytes);
    this.refreshDemand();
  }

  private refreshDemand(): void {
    clearTimeout(this.demandTimer);
    this.demandTimer = undefined;
    const d = this.driver;
    if (!d || this.closing) return;
    const viewers = [...this.sessions].filter((s) => s.viewing);
    const now = Date.now();
    const wanted = viewers.some((s) => s.pump.hasCapacity(now));
    d.setFrameDemand(wanted);
    if (wanted || d.kind !== 'repl' || !this.streamTabId || viewers.length === 0) return;

    // A paused pull driver gets no further frames to trigger an ACK-window or socket check.
    const wait = Math.min(...viewers.map((s) => s.pump.capacityRetryMs(now)));
    this.demandTimer = setTimeout(() => this.refreshDemand(), wait).unref();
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
    if (this.closing || !hasAuthed) {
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
        void this.refreshAgentState();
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

const agentStateKey = (s: { runningSessionIds: string[]; activeRunIds: string[]; pendingApprovals?: unknown[] }) =>
  JSON.stringify([s.runningSessionIds, s.activeRunIds, s.pendingApprovals ?? []]);

/** A driver error that means "this tab id does not exist (any more)" becomes `not_found`; others pass through. */
function tabGone(e: unknown): unknown {
  // "has been closed": the REPL still held the page object of a tab that was closed on the laptop.
  return /No open browser tab found|No target with given id|No tab with (given )?id|Target page, context or browser has been closed/i.test((e as Error)?.message ?? '')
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

function validatePrompt(value: unknown): void {
  if (typeof value !== 'string' || !value.trim()) throw new RequestError('bad_request', 'prompt must be a non-empty string');
}

function validatePageNumber(name: string, value: unknown): void {
  if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < 0)) {
    throw new RequestError('bad_request', `${name} must be a non-negative integer`);
  }
}

function sameViewport(a: Viewport, b: Viewport | null): boolean {
  return !!b && a.width === b.width && a.height === b.height && a.dpr === b.dpr && a.mobile === b.mobile;
}

function sanitizeViewport(v: Viewport | undefined): Viewport {
  if (!v) throw new RequestError('bad_request', 'viewport is required');
  return {
    width: clampInt(v.width, 240, 1600),
    height: clampInt(v.height, 320, 2400),
    dpr: Math.min(3, Math.max(1, Number(v.dpr) || 2)),
    mobile: v.mobile !== false,
  };
}
