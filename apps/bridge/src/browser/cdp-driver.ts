import { EventEmitter } from 'node:events';
import { Codec, type Capabilities, type DialogInfo, type NavAction, type PageState, type TabInfo, type Viewport } from '@aside-tether/protocol';
import { CdpConnection } from './cdp-client.ts';
import { KEY_CODES, clipToCssRect, normalizeUrl, pngDimensions, shotTruncation, type BrowserDriver, type CapturedScreenshot, type DriverEvents, type DriverInput, type RawFrame, type ScreenshotOptions, type StreamOptions } from './driver.ts';
import { FrameThrottle } from './frame-throttle.ts';
import { DESKTOP_UA_RESET, mobileUaParams, needsMobileUa } from './mobile-ua.ts';

interface TargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
  attached: boolean;
}

/** Max captured pixel width; dpr 3 phones would otherwise ask for 1170px JPEGs. */
const MAX_CAPTURE_WIDTH = 860;
/** A screencast with no frame for this long is restarted, at most this often (as in repl-driver.ts). */
const REARM_CAST_MS = 2000;
const CAST_WATCH_MS = 500;

/**
 * Preferred driver: needs Aside started with --remote-debugging-port (see docs/ARCHITECTURE.md).
 * Frames are pushed by Page.startScreencast and acked to Chromium immediately; dropping for slow
 * phones happens per socket in FramePump, so Chromium's pipeline never stalls.
 */
export class CdpDriver extends EventEmitter<DriverEvents> implements BrowserDriver {
  readonly kind = 'cdp' as const;
  readonly capabilities: Capabilities;
  private cdpUrl: string;
  private cdp: CdpConnection | null = null;
  private targets = new Map<string, TargetInfo>();
  private activeTargetId: string | null = null;
  /** `stage`: the phone's own stage size; in desktop mode `viewport` holds the laptop size instead. */
  private session: { targetId: string; sessionId: string; viewport: Viewport; stage: { width: number; height: number }; quality: number; maxFps: number; mobileUa: boolean } | null = null;
  private pendingCapture: { starting: boolean; latest: RawFrame | null } | null = null;
  /** maxFps is kept here, not with everyNthFrame (see FrameThrottle). */
  private throttle = new FrameThrottle<RawFrame>((f) => this.emit('frame', f), () => 1000 / (this.session?.maxFps ?? 60));
  private activeTouches = new Map<number, { x: number; y: number }>();
  private dialogSeq = 0;
  private openDialog: { id: string; sessionId: string } | null = null;
  /** The last stream move; the next one starts when it is over. */
  private moving: Promise<unknown> = Promise.resolve();
  private lastFrameAt = 0;
  /** The last start of the screencast (a restart included). */
  private lastCastStartAt = 0;
  private castWatch: NodeJS.Timeout | null = null;
  /** Resizes and same-tab screenshots under way: they stop the screencast and start it again themselves. */
  private castHolds = 0;
  /** The session whose crash the phones were told about; a frame of it clears this. */
  private crashTold: string | null = null;
  /** The screencast restart that is queued or under way; `again`: one more was asked for while it ran. */
  private castRearm: { running: boolean; again: boolean } | null = null;

  constructor(opts: { cdpUrl: string; maxFps: number }) {
    super();
    this.cdpUrl = opts.cdpUrl;
    this.capabilities = { driver: 'cdp', touch: true, dialogs: true, mobileEmulation: true, maxFps: opts.maxFps, agent: true };
  }

  async connect(): Promise<void> {
    const cdp = await CdpConnection.connect(this.cdpUrl);
    this.cdp = cdp;
    cdp.on('event', (method, params, sessionId) => this.onEvent(method, params, sessionId));
    cdp.on('close', (err) => {
      this.cdp = null;
      this.session = null;
      this.throttle.reset();
      this.emit('down', err);
    });
    try {
      await cdp.send('Target.setDiscoverTargets', { discover: true });
      const { targetInfos } = await cdp.send<{ targetInfos: TargetInfo[] }>('Target.getTargets');
      for (const t of targetInfos) if (isTab(t)) this.targets.set(t.targetId, t);
      // /json/list orders page targets by most recent activation; good enough for "active".
      this.activeTargetId = targetInfos.find(isTab)?.targetId ?? null;
    } catch (err) {
      // The caller drops a driver that did not connect and tries again with a new one: this socket
      // would stay open for good.
      this.cdp = null;
      cdp.close();
      throw err;
    }
  }

  async close(): Promise<void> {
    await this.stopStream().catch(() => {});
    this.cdp?.close();
    this.cdp = null;
  }

  async listTabs(): Promise<TabInfo[]> {
    return [...this.targets.values()].map((t) => this.toTab(t));
  }

  async createTab(url?: string): Promise<TabInfo> {
    const { targetId } = await this.must().send<{ targetId: string }>('Target.createTarget', { url: url ? normalizeUrl(url) : 'about:blank' });
    const info: TargetInfo = this.targets.get(targetId) ?? { targetId, type: 'page', title: '', url: url ?? 'about:blank', attached: false };
    this.targets.set(targetId, info);
    return this.toTab(info);
  }

  async closeTab(tabId: string): Promise<void> {
    await this.must().send('Target.closeTarget', { targetId: tabId });
  }

  /**
   * Stream moves run one after another, in the order they were asked for. Overlapping ones would
   * finish in any order, and a pick that was already replaced could end up as the stream.
   */
  startStream(opts: StreamOptions): Promise<{ tabId: string }> {
    const move = this.moving.then(() => this.moveStream(opts));
    this.moving = move.catch(() => {});
    return move;
  }

  private async moveStream(opts: StreamOptions): Promise<{ tabId: string }> {
    const cdp = this.must();
    const targetId = opts.tabId ?? this.activeTargetId ?? (await this.createTab()).id;
    const switching = this.session?.targetId !== targetId;
    /** The tab whose stream this move stopped. */
    let stopped: string | null = null;
    if (switching) {
      // Attach first: a target that is gone must not cost the stream that is running.
      const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
      try {
        // Nor must a session that cannot be set up: the running stream is stopped only after this.
        await Promise.all([cdp.send('Page.enable', {}, sessionId), cdp.send('Runtime.enable', {}, sessionId)]);
      } catch (err) {
        await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
        throw err;
      }
      stopped = this.session?.targetId ?? null;
      await this.stopStream();
      this.session = { targetId, sessionId, viewport: opts.viewport, stage: { width: opts.viewport.width, height: opts.viewport.height }, quality: opts.quality, maxFps: opts.maxFps, mobileUa: false };
    }
    const s = this.session!;
    Object.assign(s, { viewport: opts.viewport, stage: { width: opts.viewport.width, height: opts.viewport.height }, quality: opts.quality, maxFps: opts.maxFps });
    try {
      // Background tabs do not paint, so the streamed tab must be the foreground one.
      await cdp.send('Target.activateTarget', { targetId });
      this.activeTargetId = targetId;
      await this.applyEmulation();
      await this.restartScreencast();
      // The tab was loaded under the desktop UA before this session switched the mobile one on: reload
      // it once so it renders mobile (as CdpFrames does). Never on a resize of the tab that is streamed.
      if (switching && s.mobileUa) await cdp.send('Page.reload', {}, s.sessionId).catch(() => {});
    } catch (err) {
      // The old stream is stopped and the new one did not start. Nothing stays half switched: the new
      // session goes too, and the hub hears that its stream ended (it still shows the old tab).
      if (switching && this.session === s) {
        await this.stopStream();
        if (stopped) this.emit('streamLost', stopped);
      }
      throw err;
    }
    void this.emitPageState();
    this.emit('tabs', await this.listTabs());
    return { tabId: targetId };
  }

  async updateViewport(viewport: Viewport): Promise<void> {
    if (!this.session) return;
    this.session.viewport = viewport;
    this.session.stage = { width: viewport.width, height: viewport.height };
    this.castHolds++;
    try {
      await this.applyEmulation();
      await this.restartScreencast();
    } finally {
      this.castHolds--;
    }
  }

  async stopStream(): Promise<void> {
    this.pendingCapture = null;
    this.throttle.reset();
    const s = this.session;
    if (!s || !this.cdp) return;
    this.session = null;
    this.activeTouches.clear();
    this.dropDialog(s.sessionId);
    await Promise.allSettled([
      this.cdp.send('Page.stopScreencast', {}, s.sessionId),
      this.cdp.send('Emulation.clearDeviceMetricsOverride', {}, s.sessionId),
      this.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }, s.sessionId),
      ...(s.mobileUa ? [this.cdp.send('Emulation.setUserAgentOverride', DESKTOP_UA_RESET, s.sessionId)] : []),
    ]);
    await this.cdp.send('Target.detachFromTarget', { sessionId: s.sessionId }).catch(() => {});
  }

  setFrameDemand(_wanted: boolean): void {
    // The hub has opened the new stream; FramePump parks or drops per viewer, so never hold on.
    const pending = this.pendingCapture;
    if (!pending || pending.starting) return;
    this.pendingCapture = null;
    // Through the throttle (it was just reset, so this goes out at once): the next frame keeps maxFps.
    if (pending.latest) this.throttle.offer(pending.latest);
  }

  async input(ev: DriverInput): Promise<void> {
    const s = this.session;
    if (!s || !this.cdp) return;
    const send = (method: string, params: object) => this.cdp!.send(method, params, s.sessionId);
    switch (ev.type) {
      case 'touch': {
        if (ev.phase === 'start' || ev.phase === 'move') for (const p of ev.points) this.activeTouches.set(p.id, { x: p.x, y: p.y });
        if (ev.phase === 'end' || ev.phase === 'cancel') for (const p of ev.points) this.activeTouches.delete(p.id);
        const type = { start: 'touchStart', move: 'touchMove', end: 'touchEnd', cancel: 'touchCancel' }[ev.phase];
        const touchPoints = [...this.activeTouches].map(([id, p]) => ({ id, x: p.x, y: p.y, radiusX: 4, radiusY: 4, force: 1 }));
        await send('Input.dispatchTouchEvent', { type, touchPoints });
        return;
      }
      case 'scroll':
        await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: ev.x, y: ev.y, deltaX: ev.dx, deltaY: ev.dy, pointerType: 'mouse' });
        return;
      case 'text':
        // insertText bypasses key mapping: Cyrillic, emoji and IME output arrive intact.
        await send('Input.insertText', { text: ev.text });
        return;
      case 'key': {
        const k = KEY_CODES[ev.key];
        const base = { key: ev.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode, modifiers: ev.modifiers };
        await send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', text: k.text, ...base });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
        return;
      }
    }
  }

  async navigate(action: NavAction, url?: string): Promise<PageState | null> {
    const s = this.session;
    if (!s || !this.cdp) return null;
    const send = <T = any>(method: string, params: object = {}) => this.cdp!.send<T>(method, params, s.sessionId);
    switch (action) {
      case 'goto': {
        if (!url) throw new Error('goto needs url');
        const targetUrl = normalizeUrl(url);
        await this.syncMobileUa(targetUrl);
        await send('Page.navigate', { url: targetUrl });
        break;
      }
      case 'reload':
        await send('Page.reload');
        break;
      case 'stop':
        await send('Page.stopLoading');
        break;
      case 'back':
      case 'forward': {
        const h = await send<{ currentIndex: number; entries: { id: number }[] }>('Page.getNavigationHistory');
        const entry = h.entries[h.currentIndex + (action === 'back' ? -1 : 1)];
        if (entry) await send('Page.navigateToHistoryEntry', { entryId: entry.id });
        break;
      }
    }
    return this.emitPageState();
  }

  async respondDialog(dialogId: string, accept: boolean, promptText?: string): Promise<void> {
    if (!this.cdp || this.openDialog?.id !== dialogId) return;
    await this.cdp.send('Page.handleJavaScriptDialog', { accept, promptText }, this.openDialog.sessionId);
  }

  async captureScreenshot(opts: ScreenshotOptions): Promise<CapturedScreenshot> {
    const cdp = this.must();
    const s = this.session;
    const targetId = opts.targetId ?? s?.targetId;
    if (!targetId) throw new Error('No active tab to capture');
    const sameTab = !!s && s.targetId === targetId;
    // A page behind a modal dialog does not answer: every step below would only time out.
    if (sameTab && this.openDialog?.sessionId === s.sessionId) throw new Error('Cannot take a screenshot while a browser dialog is open');

    let sessionId: string;
    let tempAttached = false;
    if (sameTab) {
      sessionId = s.sessionId;
    } else {
      const attached = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
      sessionId = attached.sessionId;
      tempAttached = true;
      await Promise.all([cdp.send('Page.enable', {}, sessionId), cdp.send('Runtime.enable', {}, sessionId)]);
    }

    const send = <T = any>(method: string, params: object = {}) => cdp.send<T>(method, params, sessionId);
    let toggledEmulation = false;
    let stoppedCast = false;

    if (sameTab) this.castHolds++;
    try {
      let captureVp: { width: number; height: number };
      if (opts.viewport === 'desktop') {
        if (sameTab) {
          await send('Page.stopScreencast').catch(() => {});
          stoppedCast = true;
          await Promise.all([
            send('Emulation.clearDeviceMetricsOverride'),
            send('Emulation.setTouchEmulationEnabled', { enabled: false }),
            ...(s.mobileUa ? [send('Emulation.setUserAgentOverride', DESKTOP_UA_RESET)] : []),
          ]);
          s.mobileUa = false;
          toggledEmulation = true;
          await send('Runtime.evaluate', {
            expression: 'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))',
            awaitPromise: true,
          }).catch(() => {});
        }
        const metrics = await send<{
          cssLayoutViewport?: { clientWidth: number; clientHeight: number };
          layoutViewport?: { clientWidth: number; clientHeight: number };
          cssContentSize?: { width: number; height: number };
        }>('Page.getLayoutMetrics');
        const lv = metrics.cssLayoutViewport ?? metrics.layoutViewport;
        captureVp = {
          width: Math.max(1, Math.round(lv?.clientWidth ?? 1440)),
          height: Math.max(1, Math.round(lv?.clientHeight ?? 900)),
        };
      } else {
        // Desktop mode: the phone's stage size (landscape included) at 2x mobile; the stream itself runs
        // at the laptop size, 1x.
        const phoneVp = s?.viewport
          ? s.viewport.desktop
            ? { ...s.stage, dpr: 2, mobile: true }
            : s.viewport
          : { width: 390, height: 844, dpr: 2, mobile: true };
        captureVp = { width: phoneVp.width, height: phoneVp.height };
        if (!sameTab || s?.viewport.desktop) {
          if (sameTab) {
            await send('Page.stopScreencast').catch(() => {});
            stoppedCast = true;
          }
          await send('Emulation.setDeviceMetricsOverride', {
            width: phoneVp.width,
            height: phoneVp.height,
            deviceScaleFactor: phoneVp.dpr,
            mobile: phoneVp.mobile,
          });
          toggledEmulation = true;
          await send('Runtime.evaluate', {
            expression: 'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))',
            awaitPromise: true,
          }).catch(() => {});
        }
      }

      const params: Record<string, unknown> = { format: 'png' };
      /** Full page: the area that was asked for, in CSS px, to tell whether the picture holds all of it. */
      let asked: { width: number; height: number; dpr: number } | null = null;
      if (opts.fullPage) {
        const metrics = await send<{ cssContentSize?: { width: number; height: number }; contentSize?: { width: number; height: number } }>('Page.getLayoutMetrics');
        const cs = metrics.cssContentSize ?? metrics.contentSize ?? captureVp;
        const fullW = Math.max(1, Math.min(8192, Math.round(cs.width)));
        const fullH = Math.max(1, Math.min(16384, Math.round(cs.height)));
        params.captureBeyondViewport = true;
        if (opts.clip) {
          const rect = clipToCssRect(opts.clip, { width: fullW, height: fullH });
          params.clip = { ...rect, scale: 1 };
          asked = { width: rect.width, height: rect.height, dpr: 0 };
        } else {
          params.clip = { x: 0, y: 0, width: fullW, height: fullH, scale: 1 };
          // The whole page, also the part past the 16384 px this asks for.
          asked = { width: fullW, height: Math.max(1, Math.round(cs.height)), dpr: 0 };
        }
      } else if (opts.clip) {
        params.clip = { ...clipToCssRect(opts.clip, captureVp), scale: 1 };
      }

      const res = await send<{ data: string }>('Page.captureScreenshot', params);
      const data = Buffer.from(res.data, 'base64');
      const fallback = opts.clip ? clipToCssRect(opts.clip, captureVp) : captureVp;
      const { width, height } = pngDimensions(data, fallback);
      const truncated = asked ? shotTruncation(data, asked) : null;
      return { data, width, height, viewport: captureVp, tabId: targetId, ...(truncated ? { truncated } : {}) };
    } finally {
      if (sameTab && this.session === s && this.cdp) {
        if (toggledEmulation) await this.applyEmulation().catch(() => {});
        if (stoppedCast) await this.restartScreencast().catch(() => {});
      } else if (tempAttached && this.cdp) {
        if (toggledEmulation) await cdp.send('Emulation.clearDeviceMetricsOverride', {}, sessionId).catch(() => {});
        await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
      }
      if (sameTab) this.castHolds--;
    }
  }

  // -------------------------------------------------------------------------

  private async applyEmulation(): Promise<void> {
    const s = this.session!;
    const { width, height, dpr, mobile } = s.viewport;
    // The new viewport retires the client's pointers, including on a same-tab resize.
    if (this.activeTouches.size) {
      this.activeTouches.clear();
      await this.cdp!.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }, s.sessionId);
    }
    if (s.viewport.desktop) {
      // Desktop mode: the tab keeps its laptop size; the stream runs at that size, at 1x.
      await this.cdp!.send('Emulation.clearDeviceMetricsOverride', {}, s.sessionId);
      const m = await this.cdp!.send<{ cssLayoutViewport?: { clientWidth: number; clientHeight: number } }>('Page.getLayoutMetrics', {}, s.sessionId).catch(() => null);
      const lv = m?.cssLayoutViewport;
      s.viewport = { width: Math.round(lv?.clientWidth || 1440), height: Math.round(lv?.clientHeight || 900), dpr: 1, mobile: false, desktop: true };
    } else await this.cdp!.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile }, s.sessionId);
    await this.cdp!.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, s.sessionId);
    await this.syncMobileUa(this.targets.get(s.targetId)?.url);
  }

  private async syncMobileUa(url?: string): Promise<void> {
    const s = this.session;
    if (!s || !this.cdp) return;
    const want = s.viewport.mobile && needsMobileUa(url);
    if (want === s.mobileUa) return;
    await this.cdp.send('Emulation.setUserAgentOverride', want ? mobileUaParams() : DESKTOP_UA_RESET, s.sessionId).catch(() => {});
    s.mobileUa = want;
  }

  private async restartScreencast(): Promise<void> {
    const s = this.session!;
    await this.cdp!.send('Page.stopScreencast', {}, s.sessionId).catch(() => {});
    // A static tab can send its first frame before the hub announces the new stream.
    const pending = { starting: true, latest: null };
    this.pendingCapture = pending;
    this.throttle.reset();
    try {
      await this.cdp!.send('Page.startScreencast', this.castParams(s), s.sessionId);
      pending.starting = false;
    } catch (err) {
      if (this.pendingCapture === pending) this.pendingCapture = null;
      throw err;
    }
    this.lastCastStartAt = Date.now();
    this.watchCast();
  }

  private castParams(s: NonNullable<CdpDriver['session']>): object {
    const { width, height, dpr } = s.viewport;
    const scale = Math.min(dpr, MAX_CAPTURE_WIDTH / width);
    return {
      format: 'jpeg',
      quality: s.quality,
      maxWidth: Math.round(width * scale),
      maxHeight: Math.round(height * scale),
      // Every frame: maxFps is applied by the throttle, which never drops a still page's only frame.
      everyNthFrame: 1,
    };
  }

  /**
   * Stop + start the running screencast on its session. Chromium can stop sending frames after a
   * cross-document navigation (the page gets a new renderer, and a frame still waiting for its ack
   * goes away with the old one) and only a new startScreencast brings them back. It also sends one
   * frame of a still page. The stream stays the same one for the hub, so no frame is held back.
   * Queued behind stream moves: it never runs into a tab switch.
   * One at a time: a renderer that does not answer holds each call until the client's timeout, and
   * restarts stacked behind it would keep the next stream move waiting for all of them. A restart
   * asked for while one runs (the next hop of a redirect) is done once, after it.
   */
  private rearmScreencast(): void {
    if (this.castRearm) {
      if (this.castRearm.running) this.castRearm.again = true;
      return;
    }
    const rearm = { running: false, again: false };
    this.castRearm = rearm;
    this.lastCastStartAt = Date.now();
    this.moving = this.moving
      .then(async () => {
        rearm.running = true;
        const s = this.session;
        const cdp = this.cdp;
        if (!s || !cdp || this.castHolds) return;
        await cdp.send('Page.stopScreencast', {}, s.sessionId).catch(() => {});
        if (this.session === s && !this.castHolds) await cdp.send('Page.startScreencast', this.castParams(s), s.sessionId);
      })
      .catch(() => {})
      .then(() => {
        this.castRearm = null;
        // From the end of the restart: one that hung is not followed by the next at once.
        this.lastCastStartAt = Date.now();
        if (rearm.again) this.rearmScreencast();
      });
  }

  /** While a stream runs: restart a screencast that went silent (see rearmScreencast). */
  private watchCast(): void {
    if (this.castWatch) return;
    this.castWatch = setInterval(() => {
      if (!this.session || !this.cdp) {
        clearInterval(this.castWatch!);
        this.castWatch = null;
        return;
      }
      const now = Date.now();
      if (!this.castRearm && now - this.lastFrameAt > REARM_CAST_MS && now - this.lastCastStartAt >= REARM_CAST_MS) this.rearmScreencast();
    }, CAST_WATCH_MS);
    this.castWatch.unref();
  }

  private onEvent(method: string, params: any, sessionId: string | undefined): void {
    const s = this.session;
    switch (method) {
      case 'Page.screencastFrame': {
        if (!s || sessionId !== s.sessionId) return;
        // Ack first, always: an unacked frame stops Chromium from producing the next one.
        void this.cdp?.send('Page.screencastFrameAck', { sessionId: params.sessionId }, sessionId).catch(() => {});
        this.lastFrameAt = Date.now();
        this.crashTold = null;
        const m = params.metadata as { deviceWidth: number; deviceHeight: number; timestamp?: number };
        const frame: RawFrame = {
          data: Buffer.from(params.data as string, 'base64'),
          codec: Codec.Jpeg,
          viewport: { width: Math.round(m.deviceWidth), height: Math.round(m.deviceHeight) },
          ts: m.timestamp ? m.timestamp * 1000 : Date.now(),
        };
        if (this.pendingCapture) this.pendingCapture.latest = frame;
        else this.throttle.offer(frame);
        return;
      }
      case 'Target.targetCreated':
      case 'Target.targetInfoChanged': {
        const t = params.targetInfo as TargetInfo;
        if (!isTab(t)) return;
        const before = this.targets.get(t.targetId)?.url;
        this.targets.set(t.targetId, t);
        if (s?.targetId === t.targetId && method === 'Target.targetInfoChanged') {
          void this.syncMobileUa(t.url);
          void this.emitPageState();
          // The tab navigated: its screencast may have stopped for good.
          if (before !== undefined && t.url !== before) this.rearmScreencast();
        }
        void this.listTabs().then((tabs) => this.emit('tabs', tabs));
        return;
      }
      case 'Target.targetDestroyed': {
        const id = params.targetId as string;
        if (!this.targets.delete(id)) return;
        if (this.activeTargetId === id) this.activeTargetId = this.targets.keys().next().value ?? null;
        if (s?.targetId === id) {
          this.session = null;
          this.throttle.reset();
          this.dropDialog(s.sessionId);
          this.emit('streamLost', id);
        }
        void this.listTabs().then((tabs) => this.emit('tabs', tabs));
        return;
      }
      case 'Target.detachedFromTarget':
        this.dropDialog(params.sessionId);
        if (s && params.sessionId === s.sessionId) {
          this.session = null;
          this.throttle.reset();
          this.emit('streamLost', s.targetId);
        }
        return;
      case 'Target.targetCrashed':
      case 'Inspector.targetCrashed':
        // A crashed renderer keeps its session attached, so nothing else says that the picture stopped.
        // Chromium sends both events for one crash.
        if (!s || this.crashTold === s.sessionId) return;
        if (method === 'Target.targetCrashed' ? params.targetId !== s.targetId : sessionId !== s.sessionId) return;
        this.crashTold = s.sessionId;
        this.emit('stalled', s.targetId, false);
        return;
      case 'Page.frameStartedLoading':
      case 'Page.frameStoppedLoading':
      case 'Page.navigatedWithinDocument':
        if (s && sessionId === s.sessionId) void this.emitPageState(method === 'Page.frameStartedLoading');
        return;
      case 'Page.javascriptDialogOpening': {
        if (!sessionId) return;
        const dialog: DialogInfo = {
          id: `dlg-${++this.dialogSeq}`,
          type: params.type,
          message: params.message,
          defaultPrompt: params.defaultPrompt,
          url: params.url,
        };
        this.openDialog = { id: dialog.id, sessionId };
        this.emit('dialog', dialog);
        return;
      }
      case 'Page.javascriptDialogClosed':
        if (this.openDialog && this.openDialog.sessionId === sessionId) {
          this.emit('dialogClosed', this.openDialog.id);
          this.openDialog = null;
        }
        return;
    }
  }

  /** A dialog of a session that was detached can no longer be answered: it is gone for the phones too. */
  private dropDialog(sessionId: string): void {
    if (this.openDialog?.sessionId !== sessionId) return;
    const { id } = this.openDialog;
    this.openDialog = null;
    this.emit('dialogClosed', id);
  }

  private async emitPageState(loading = false): Promise<PageState | null> {
    const s = this.session;
    if (!s || !this.cdp) return null;
    try {
      const h = await this.cdp.send<{ currentIndex: number; entries: { url: string; title: string }[] }>('Page.getNavigationHistory', {}, s.sessionId);
      const cur = h.entries[h.currentIndex];
      const t = this.targets.get(s.targetId);
      const page: PageState = {
        tabId: s.targetId,
        url: cur?.url ?? t?.url ?? '',
        title: t?.title || cur?.title || '',
        loading,
        canGoBack: h.currentIndex > 0,
        canGoForward: h.currentIndex < h.entries.length - 1,
      };
      this.emit('page', page);
      return page;
    } catch {
      return null;
    }
  }

  private toTab(t: TargetInfo): TabInfo {
    return { id: t.targetId, title: t.title, url: t.url, active: t.targetId === this.activeTargetId };
  }

  private must(): CdpConnection {
    if (!this.cdp) throw new Error('CDP not connected');
    return this.cdp;
  }
}

function isTab(t: TargetInfo): boolean {
  return t.type === 'page' && !/^(devtools|chrome-extension|chrome):/.test(t.url);
}
