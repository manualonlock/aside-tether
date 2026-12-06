/**
 * CDP screencast as a frame source next to the REPL driver (TETHER_FRAMES=cdp).
 *
 * The REPL keeps tabs, profiles, attach, viewport, navigation and dialogs; this class turns the
 * attached tab into pushed JPEG frames with `Page.startScreencast` on the same target (REPL tab
 * ids are CDP target ids), and carries the phone's input to that tab (`sendTo`). Chromium sends a frame whenever the page paints, up to 60 Hz,
 * without a round trip per frame, which is what caps REPL screenshots at ~15 fps.
 *
 * Any tab can be cast, not only the one shown in its window: focus emulation on the cast session
 * makes Chromium treat a background tab as visible (it counts as captured), so it paints fully.
 * Without it a background tab is hidden and sends no frames at all. Measured on a background tab
 * in Aside: 0 fps without, ~95 fps (every frame new, 120 rAF/s) with.
 *
 * One browser-wide connection serves every driver the bridge creates (a profile switch restarts
 * the REPL driver, not this): a browser whose remote debugging was switched on in
 * chrome://inspect asks the user to allow every new connection. Until it is accepted, or when it
 * is refused or lost, the REPL screenshots go on as before.
 */

import { FrameThrottle } from './frame-throttle.ts';
import { DESKTOP_UA_RESET, mobileUaParams } from './mobile-ua.ts';

export interface CastSize {
  width: number;
  height: number;
  dpr: number;
}

export interface CastOptions extends CastSize {
  quality: number;
  maxFps: number;
  /** Emulate a mobile User-Agent on this tab (e.g. for Google Search). */
  mobileUa?: boolean;
}

export interface CastFrame {
  targetId: string;
  data: Buffer;
  /** CSS viewport the frame shows (from Chromium's metadata). */
  viewport: { width: number; height: number };
  ts: number;
}

/** What this needs of a CdpConnection (tests pass a fake). */
interface Link {
  send<T = any>(method: string, params?: object, sessionId?: string): Promise<T>;
  close(): void;
  on(event: 'event', fn: (method: string, params: any, sessionId: string | undefined) => void): unknown;
  on(event: 'close', fn: (err: Error) => void): unknown;
}

/** Longest wait between connection attempts after failures (each attempt may prompt the user). */
const MAX_RETRY_MS = 5 * 60_000;

/** idle: not asked yet; waiting: connecting (Aside may be waiting for Allow); retrying: failed, next try later. */
export type CdpFramesStatus = 'idle' | 'waiting' | 'connected' | 'retrying';

export class CdpFrames {
  private connectFn: () => Promise<Link>;
  private log: (m: string) => void;
  private link: Link | null = null;
  private connecting: Promise<Link | null> | null = null;
  private retryAt = 0;
  private retryMs = 10_000;
  /** What should be cast: the REPL's stream, applied once the link is up. */
  private want: { targetId: string; opts: CastOptions } | null = null;
  /** `visible`: Chromium's last Page.screencastVisibilityChanged for this cast (true until told otherwise). */
  private cast: { targetId: string; sessionId: string; opts: CastOptions; visible: boolean; mobileUa: boolean } | null = null;
  /** maxFps is kept here, not with everyNthFrame (see FrameThrottle). */
  private throttle = new FrameThrottle<CastFrame>((f) => {
    for (const fn of this.listeners) fn(f);
  }, () => 1000 / (this.cast?.opts.maxFps ?? 60));
  /** Serialises attach/start/stop so a quick tab switch cannot leave two screencasts running. */
  private chain: Promise<void> = Promise.resolve();
  private listeners = new Set<(f: CastFrame) => void>();
  private lastFrameAt = 0;
  private waitNoticeMs: number;
  private _status: CdpFramesStatus = 'idle';

  /** `waitNoticeMs`: log a reminder when a connection attempt is still pending after this long (0 = never). */
  constructor(opts: { connect: () => Promise<Link>; log?: (m: string) => void; waitNoticeMs?: number }) {
    this.connectFn = opts.connect;
    this.log = opts.log ?? (() => {});
    this.waitNoticeMs = opts.waitNoticeMs ?? 0;
  }

  get status(): CdpFramesStatus {
    return this._status;
  }

  onFrame(fn: (f: CastFrame) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** The screencast of `targetId` is running and sent a frame within `withinMs`. */
  fresh(targetId: string, withinMs: number, now = Date.now()): boolean {
    return this.cast?.targetId === targetId && now - this.lastFrameAt <= withinMs;
  }

  /** The screencast of `targetId` is running (a static page may still send nothing). */
  casting(targetId: string): boolean {
    return this.cast?.targetId === targetId;
  }

  /**
   * `targetId` is cast and Chromium paints it (focus emulation took, or it is the shown tab).
   * False while Chromium reports the screencast hidden: its frames then stop or go stale.
   */
  showing(targetId: string): boolean {
    return this.cast?.targetId === targetId && this.cast.visible;
  }

  /**
   * Send a command on the session of the cast tab, without the REPL's round trip (input).
   * Null when `targetId` is not cast right now; the caller then uses the REPL.
   */
  sendTo<T = unknown>(targetId: string, method: string, params: object): Promise<T> | null {
    const c = this.cast;
    const link = this.link;
    if (!c || !link || c.targetId !== targetId) return null;
    return link.send<T>(method, params, c.sessionId);
  }

  /** Cast `targetId` at this size (start, tab switch or resize). Never throws; the REPL covers failures. */
  follow(targetId: string, opts: CastOptions): Promise<void> {
    this.want = { targetId, opts };
    return this.enqueue(() => this.apply());
  }

  /**
   * Toggle mobile User-Agent emulation on `targetId` without restarting the screencast.
   * Call before navigating to a host that needs mobile UA so the first request carries it.
   */
  setMobileUa(targetId: string, enabled: boolean): Promise<void> {
    if (this.want?.targetId === targetId) this.want = { targetId, opts: { ...this.want.opts, mobileUa: enabled } };
    return this.enqueue(async () => {
      const c = this.cast;
      const link = this.link;
      if (!c || !link || c.targetId !== targetId || c.mobileUa === enabled) return;
      await link.send('Emulation.setUserAgentOverride', enabled ? mobileUaParams() : DESKTOP_UA_RESET, c.sessionId).catch(() => {});
      c.mobileUa = enabled;
    });
  }

  /**
   * Restart the running screencast of `targetId` on its session; a no-op when it is not cast.
   * Chromium can stop sending frames after a cross-document navigation (the page gets a new
   * renderer, and a frame still waiting for its ack goes away with the old one) and only a new
   * startScreencast brings them back. It also sends one frame of a still page.
   */
  rearm(targetId: string): Promise<void> {
    return this.enqueue(async () => {
      const c = this.cast;
      const link = this.link;
      if (!c || !link || c.targetId !== targetId || this.want?.targetId !== targetId) return;
      await link.send('Page.stopScreencast', {}, c.sessionId).catch(() => {});
      if (this.cast === c) await this.startCast(link, c.sessionId, c.opts);
    });
  }

  /** The browser connection is up right now (the user allowed it). */
  get connected(): boolean {
    return this.link !== null;
  }

  /**
   * Close any tab with `Target.closeTarget`, a sleeping one or one another session opened included:
   * the REPL can close only its own tabs and asks the others to `window.close()`, which Chrome
   * ignores for a tab with back history. Like closing it on the laptop, without beforeunload.
   * False when the connection is not up (never opens one: that may wait for Allow) or Chromium
   * refused; the caller then tries the REPL.
   */
  async closeTarget(targetId: string): Promise<boolean> {
    const link = this.link;
    if (!link) return false;
    try {
      const r = await link.send<{ success?: boolean }>('Target.closeTarget', { targetId });
      return r?.success !== false;
    } catch (e) {
      this.log(`cdp frames: close ${targetId}: ${(e as Error).message}`);
      return false;
    }
  }

  /** Open the connection now (bridge start), so the user allows it at the laptop, not mid-stream. */
  warmUp(): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureLink();
    });
  }

  stop(): Promise<void> {
    this.want = null;
    return this.enqueue(() => this.apply());
  }

  close(): void {
    this.want = null;
    this.cast = null;
    this.throttle.reset();
    this.link?.close();
    this.link = null;
    this._status = 'idle';
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    const next = this.chain.then(job).catch((e) => this.log(`cdp frames: ${(e as Error).message}`));
    this.chain = next;
    return next;
  }

  private async apply(): Promise<void> {
    const want = this.want;
    const cur = this.cast;
    if (cur && (!want || want.targetId !== cur.targetId)) {
      this.cast = null;
      this.throttle.reset();
      await this.stopCast(cur);
    }
    if (!want) return;
    const link = await this.ensureLink();
    if (!link || this.want !== want) return;
    const same = this.cast?.targetId === want.targetId ? this.cast : null;
    const wantMobileUa = !!want.opts.mobileUa;
    let sessionId = same?.sessionId ?? null;
    let reloadForUa = false;
    if (!sessionId) {
      ({ sessionId } = await link.send<{ sessionId: string }>('Target.attachToTarget', { targetId: want.targetId, flatten: true }));
      // Keeps the tab painting when it is not the one shown in its window (see the top of the file).
      // Lasts as long as this session; the laptop's selected tab does not change.
      await link.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId).catch((e: Error) =>
        this.log(`cdp frames: focus emulation failed (${e.message}); a background tab falls back to REPL screenshots`),
      );
      if (wantMobileUa) {
        await link.send('Emulation.setUserAgentOverride', mobileUaParams(), sessionId).catch(() => {});
        // The tab was already loaded under the desktop UA before we attached; reload once so it re-renders mobile.
        reloadForUa = true;
      }
    } else {
      await link.send('Page.stopScreencast', {}, sessionId).catch(() => {});
      if (same!.mobileUa !== wantMobileUa) {
        await link.send('Emulation.setUserAgentOverride', wantMobileUa ? mobileUaParams() : DESKTOP_UA_RESET, sessionId).catch(() => {});
      }
    }
    this.cast = { targetId: want.targetId, sessionId, opts: want.opts, visible: same?.visible ?? true, mobileUa: wantMobileUa };
    this.throttle.reset();
    this.lastFrameAt = 0;
    await this.startCast(link, sessionId, want.opts);
    if (reloadForUa) await link.send('Page.reload', {}, sessionId).catch(() => {});
  }

  private startCast(link: Link, sessionId: string, opts: CastOptions): Promise<unknown> {
    const { width, height, dpr, quality } = opts;
    return link.send(
      'Page.startScreencast',
      {
        format: 'jpeg',
        quality,
        maxWidth: Math.round(width * dpr),
        maxHeight: Math.round(height * dpr),
        // Every frame: maxFps is applied by the throttle, which never drops a still page's only frame.
        everyNthFrame: 1,
      },
      sessionId,
    );
  }

  private async stopCast(c: { sessionId: string; mobileUa: boolean }): Promise<void> {
    const link = this.link;
    if (!link) return;
    await link.send('Page.stopScreencast', {}, c.sessionId).catch(() => {});
    await link.send('Emulation.setFocusEmulationEnabled', { enabled: false }, c.sessionId).catch(() => {});
    if (c.mobileUa) await link.send('Emulation.setUserAgentOverride', DESKTOP_UA_RESET, c.sessionId).catch(() => {});
    await link.send('Target.detachFromTarget', { sessionId: c.sessionId }).catch(() => {});
  }

  private async ensureLink(): Promise<Link | null> {
    if (this.link) return this.link;
    if (Date.now() < this.retryAt) return null;
    this.connecting ??= this.connectAttempt();
    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  private connectAttempt(): Promise<Link | null> {
    this._status = 'waiting';
    const notice = this.waitNoticeMs > 0
      ? setTimeout(() => this.log(`cdp frames: still waiting for Allow in Aside after ${Math.round(this.waitNoticeMs / 1000)} s; REPL screenshots meanwhile`), this.waitNoticeMs)
      : null;
    notice?.unref();
    return this.connectFn().then(
      (link) => {
        if (notice) clearTimeout(notice);
        this._status = 'connected';
        this.link = link;
        this.retryMs = 10_000;
        link.on('event', this.onEvent);
        link.on('close', (err: Error) => {
          if (this.link !== link) return;
          this.link = null;
          this.cast = null;
          this.throttle.reset();
          this._status = 'idle';
          this.log(`cdp frames: connection lost (${err.message}); REPL screenshots until it is back`);
          if (this.want) void this.enqueue(() => this.apply());
        });
        this.log('cdp frames: connected; frames now come from the CDP screencast');
        return link;
      },
      (e: Error) => {
        if (notice) clearTimeout(notice);
        this._status = 'retrying';
        this.retryAt = Date.now() + this.retryMs;
        this.log(`cdp frames: ${e.message}; REPL screenshots, next try in ${Math.round(this.retryMs / 1000)} s`);
        this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
        return null;
      },
    );
  }

  private onEvent = (method: string, params: any, sessionId: string | undefined): void => {
    const c = this.cast;
    if (method === 'Target.detachedFromTarget' && c && params.sessionId === c.sessionId) {
      this.cast = null;
      this.throttle.reset();
      return;
    }
    if (method === 'Page.screencastVisibilityChanged' && c && sessionId === c.sessionId) {
      c.visible = !!params.visible;
      return;
    }
    if (method !== 'Page.screencastFrame' || !c || sessionId !== c.sessionId) return;
    // Ack first, always: an unacked frame stops Chromium from producing the next one.
    void this.link?.send('Page.screencastFrameAck', { sessionId: params.sessionId }, sessionId).catch(() => {});
    const m = params.metadata as { deviceWidth: number; deviceHeight: number; timestamp?: number };
    const frame: CastFrame = {
      targetId: c.targetId,
      data: Buffer.from(params.data as string, 'base64'),
      viewport: { width: Math.round(m.deviceWidth), height: Math.round(m.deviceHeight) },
      ts: m.timestamp ? m.timestamp * 1000 : Date.now(),
    };
    // A frame from before a resize must not take the held slot from a frame of the current size.
    if (frame.viewport.width !== c.opts.width || frame.viewport.height !== c.opts.height) return;
    this.lastFrameAt = Date.now();
    this.throttle.offer(frame);
  };
}
