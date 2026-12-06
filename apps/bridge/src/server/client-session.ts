import { CloseCode, PROTOCOL_VERSION, isRequestType, localTimeZone, type ClientEvent, type ErrorCode, type RequestMessage, type ServerMessage, type VideoCodec, type ViewMode, type Viewport } from '@aside-tether/protocol';
import WebSocket from 'ws';
import { tokenMatches } from './auth.ts';
import { FramePump } from './frame-pump.ts';
import type { Hub } from './hub.ts';
import type { RtcPeer } from './rtc-peer.ts';

/** This socket's WebRTC peer (--rtc). `peer` is null while the offer is being made. */
export interface RtcSlot {
  peer: RtcPeer | null;
  /** Connected: H.264 goes over the track instead of the WebSocket. */
  live: boolean;
  /** Live, but no keyframe sent on the track yet: deltas would not decode. */
  needKey: boolean;
  /** Stream whose `rtc.stream` marker this phone got. */
  streamMarked: number | null;
  /** rtpTs of that marker. */
  markRtpTs?: number;
  timer?: NodeJS.Timeout;
  sent: { frames: number; bytes: number };
}

export class RequestError extends Error {
  code: ErrorCode;
  /** See `ErrorBody.uploadIds`. */
  uploadIds?: string[];
  constructor(code: ErrorCode, message: string, uploadIds?: string[]) {
    super(message);
    this.code = code;
    if (uploadIds?.length) this.uploadIds = uploadIds;
  }
}

const HELLO_TIMEOUT_MS = 5000;
/**
 * A phone that vanished without closing (out of range, battery, a proxy that keeps its own leg open)
 * never produces a close event. The bridge sends a WebSocket ping frame at this interval; a socket
 * that sent nothing at all (no pong, no message) for a whole interval is destroyed: gone in 20-40 s.
 * The browser answers ping frames in its network stack, so a hidden or throttled page still answers.
 */
const LIVENESS_MS = 20_000;
/** Unacked frames per socket: ~2 per round trip is ~30 fps at 60 ms; H.264 frames are small enough for 3. */
const JPEG_WINDOW = 2;
const H264_WINDOW = 3;
/** H.264 grows from H264_WINDOW to enough for the max fps over the measured ack round trip, at most this (P-fps). */
const H264_WINDOW_CAP = 12;
/** HTML mode: patches are small and arrive in bursts; a snapshot can be up to 512 KiB. */
const DOM_WINDOW = 4;
const DOM_BUFFER = 1024 * 1024;

/** Close reason for a rejected token (a WebSocket close reason holds at most 123 bytes). */
export function unauthorizedCloseReason(): string {
  return 'bad token; run "aside-tether pair" on the laptop for a new link';
}

/** Turn driver/CLI failures into messages a phone user can act on. */
export function toRequestError(e: unknown): RequestError {
  const msg = errorText(e);
  if (/NO_BROWSER_WINDOW|No active browser tab is available|No browser window/i.test(msg)) {
    return new RequestError('driver_unavailable', 'No Aside window is open in this profile. Open Aside on the laptop or switch profile.');
  }
  if (/TAB_NOT_CLOSABLE_CDP_PENDING/.test(msg)) {
    return new RequestError('unsupported', 'Chrome kept this tab open (it has back history or is asleep). Click Allow in Aside on the laptop: with CDP connected any tab closes from here.');
  }
  if (/TAB_NOT_CLOSABLE/.test(msg)) return new RequestError('unsupported', 'Chrome kept this tab open (it has back history or is asleep). Close it on the laptop.');
  // A navigation that failed right away: the driver already put it in plain words (driver.ts navFailure).
  const nav = /NAV_FAILED: ([^\n]+)/.exec(msg);
  if (nav) return new RequestError('internal', nav[1]!.slice(0, 200));
  const timeout = /MCP (\S+) timed out after (\d+)ms/.exec(msg);
  if (timeout) return new RequestError('timeout', `Aside didn't respond within ${Math.round(Number(timeout[2]) / 1000)} s. Try again.`);
  if (/aside mcp (is not running|not connected|exited)/.test(msg)) return new RequestError('driver_unavailable', 'The browser connection is restarting. Try again in a moment.');
  return new RequestError('internal', msg.replace(/^(Error: )+/, '').split('\n')[0]!.slice(0, 300));
}
const SERVER_VERSION = '0.1.0';

/** The message of anything thrown, also of values that cannot be turned into a string (B-033). */
function errorText(e: unknown): string {
  try {
    // Reading `message` is inside the try too: it can be a getter that throws.
    const m = (e as Error | null)?.message;
    if (typeof m === 'string') return m;
    return String(m ?? e);
  } catch {
    return 'unexpected error';
  }
}

/** The reply body for a failed request; never throws, whatever was thrown (B-033). */
function errorBody(e: unknown): { code: ErrorCode; message: string; uploadIds?: string[] } {
  try {
    const err = e instanceof RequestError ? e : toRequestError(e);
    return { code: err.code, message: err.message, ...(err.uploadIds ? { uploadIds: err.uploadIds } : {}) };
  } catch {
    return { code: 'internal', message: 'unexpected error' };
  }
}

/** The string id of a request message, if the text is one (for the last-resort error reply). */
function requestId(text: string): string | undefined {
  try {
    const msg = JSON.parse(text) as { t?: unknown; id?: unknown };
    return typeof msg?.t === 'string' && isRequestType(msg.t) && typeof msg.id === 'string' ? msg.id : undefined;
  } catch {
    return undefined;
  }
}

/** One phone WebSocket. Unauthenticated until a valid `hello` arrives. */
export class ClientSession {
  readonly user: string | null;
  readonly pump: FramePump;
  authed = false;
  viewing = false;
  /** Last size this phone reported (view.start / view.resize); used when the viewport is handed to it. */
  viewport: Viewport | null = null;
  /** What this socket receives: JPEG frames, or H.264 access units (its pump then drops until a keyframe). */
  codec: VideoCodec = 'jpeg';
  rtc: RtcSlot | null = null;
  /** Pictures (`frames`, any codec) or the DOM mirror (`dom`, HTML mode). */
  mode: ViewMode = 'frames';
  /** HTML mode: DomSnapshot/DomPatch flow control, keyed like H.264 (a dropped patch waits for a snapshot). */
  readonly domPump: FramePump;
  /** HTML mode: `dom.state unavailable` was sent; no more takes for this socket until it picks a mode again. */
  domBlocked = false;
  /** HTML mode: `dom.state live` was sent for the current stream. */
  domLive = false;
  private ws: WebSocket;
  private hub: Hub;
  private helloTimer: NodeJS.Timeout;
  private liveTimer: NodeJS.Timeout;
  /** A pong or a message arrived since the last liveness tick. */
  private heard = true;

  constructor(ws: WebSocket, hub: Hub, user: string | null, livenessMs = LIVENESS_MS) {
    this.ws = ws;
    this.hub = hub;
    this.user = user;
    const sink = { send: (b: Uint8Array) => ws.send(b, { binary: true }), bufferedAmount: () => ws.bufferedAmount };
    // The stream's fps cap (TETHER_MAX_FPS); 60 when unknown.
    const targetFps = hub.cfg?.maxFps ?? 60;
    this.pump = new FramePump(sink, { maxInFlight: JPEG_WINDOW, keyedMaxInFlight: H264_WINDOW, keyedMaxInFlightCap: H264_WINDOW_CAP, keyedTargetFps: targetFps });
    this.domPump = new FramePump(sink, { maxInFlight: DOM_WINDOW, maxBuffered: DOM_BUFFER, ackTimeoutMs: 3000 });
    this.domPump.setKeyed(true);
    this.helloTimer = setTimeout(() => ws.close(CloseCode.HelloTimeout, 'hello timeout'), HELLO_TIMEOUT_MS);
    this.liveTimer = setInterval(() => {
      // terminate, not close: a close handshake with a peer that is gone would wait for its timeout.
      if (!this.heard) return void ws.terminate();
      this.heard = false;
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, livenessMs);
    this.liveTimer.unref();
    ws.on('pong', () => {
      this.heard = true;
    });
    // ws closes the connection on protocol errors; the close listener handles cleanup.
    ws.on('error', () => {});
    ws.on('message', (data, isBinary) => {
      this.heard = true;
      if (isBinary) return void ws.close(CloseCode.BadMessage, 'binary not accepted');
      const text = data.toString();
      // Last line of defence (B-033): a message must never become an unhandled rejection, which ends
      // the bridge for every phone and run. Requests already answer their own errors (see onText).
      this.onText(text).catch((e) => {
        try {
          console.error(`[tether] message handling failed: ${errorText(e)}`);
          const id = requestId(text);
          if (id !== undefined) this.send({ t: 'result', id, ok: false, error: { code: 'internal', message: 'unexpected error' } });
        } catch {
          // Best effort: this handler must not reject itself.
        }
      });
    });
    ws.on('close', () => {
      clearTimeout(this.helloTimer);
      clearInterval(this.liveTimer);
      hub.remove(this);
    });
    hub.add(this);
  }

  send(msg: ServerMessage): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  close(reason: 'shutdown'): void {
    this.ws.close(CloseCode.ServerShutdown, reason);
  }

  private async onText(text: string): Promise<void> {
    let msg: { t?: unknown; id?: unknown };
    try {
      msg = JSON.parse(text);
    } catch {
      return void this.ws.close(CloseCode.BadMessage, 'invalid json');
    }
    if (typeof msg?.t !== 'string') return void this.ws.close(CloseCode.BadMessage, 'missing t');

    if (!this.authed) {
      if (msg.t !== 'hello') return void this.ws.close(CloseCode.Unauthorized, 'hello first');
      return this.onHello(msg as Extract<ClientEvent, { t: 'hello' }>);
    }

    if (msg.t === 'ping') {
      // Only a finite number is echoed: Number() on an object from the wire can throw (B-033).
      const raw = (msg as { ts?: unknown }).ts;
      const ts = typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
      return this.send({ t: 'pong', ts, serverTs: Date.now() });
    }

    if (isRequestType(msg.t)) {
      const req = msg as RequestMessage;
      if (typeof req.id !== 'string') return this.send({ t: 'error', error: { code: 'bad_request', message: `${req.t} needs a string id` } });
      try {
        const handler = this.hub.handlers[req.t] as (s: ClientSession, p: unknown) => Promise<unknown>;
        const data = await handler(this, req);
        this.send({ t: 'result', id: req.id, ok: true, data: data ?? null });
      } catch (e) {
        this.send({ t: 'result', id: req.id, ok: false, error: errorBody(e) });
      }
      return;
    }

    try {
      await this.hub.onEvent(this, msg as ClientEvent);
    } catch (e) {
      // Input errors are not fatal; surface them without tearing down the socket.
      const { code, message } = errorBody(e);
      this.send({ t: 'error', error: { code, message } });
    }
  }

  private onHello(hello: Extract<ClientEvent, { t: 'hello' }>): void {
    if (hello.protocol !== PROTOCOL_VERSION) return void this.ws.close(CloseCode.ProtocolMismatch, `server speaks protocol ${PROTOCOL_VERSION}`);
    if (!tokenMatches(hello.token, this.hub.cfg.token)) {
      return void this.ws.close(CloseCode.Unauthorized, unauthorizedCloseReason());
    }
    clearTimeout(this.helloTimer);
    this.authed = true;
    const timeZone = localTimeZone();
    this.send({ t: 'welcome', protocol: PROTOCOL_VERSION, serverVersion: SERVER_VERSION, capabilities: this.hub.capabilities, user: this.user, ...(timeZone ? { timeZone } : {}) });
    for (const m of this.hub.snapshot(this)) this.send(m);
    this.hub.onClientAuthed();
  }
}
