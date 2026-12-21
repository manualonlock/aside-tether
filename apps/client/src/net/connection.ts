import {
  BinKind,
  type BugReportFiled,
  type BugReportPreview,
  type BugReportRequest,
  CloseCode,
  MAX_CLIENT_MESSAGE_BYTES,
  PROTOCOL_VERSION,
  decodeFrame,
  type Capabilities,
  type ClientEvent,
  type ErrorBody,
  type FrameHeader,
  type RequestParams,
  type RequestResult,
  type RequestType,
  type ServerMessage,
  type ServerMessageOf,
  type ServerMessageType,
  type UploadInfo,
} from '@aside-tether/protocol';
import { isPageInput } from '../state/handback.ts';
import { KeyboardStream } from '../viewport/keyboard-stream.ts';

/** `outdated`: the bridge refused this page's protocol version; retrying the same handshake cannot help. */
export type ConnState = 'connecting' | 'open' | 'reconnecting' | 'unauthorized' | 'outdated' | 'closed';

/** What the screen says while the connection is not open. */
export function connMessage(s: ConnState): string {
  if (s === 'outdated') return 'This page and the bridge are different versions. Reload the page; if that does not help, update and restart the bridge.';
  return s === 'reconnecting' ? 'Reconnecting…' : 'Connecting…';
}

/** Pairing error when the bridge rejects the token: wherever the bridge reads its token from, a new link fixes it. */
export function unauthorizedMessage(): string {
  return 'The bridge rejected this token: its token changed, or this link is old. Run "aside-tether pair" on the laptop for a new link.';
}

export class RequestFailed extends Error {
  code: ErrorBody['code'];
  uploadIds?: string[];
  constructor(err: ErrorBody) {
    super(err.message);
    this.code = err.code;
    if (err.uploadIds?.length) this.uploadIds = err.uploadIds;
  }
}

type Listener<T extends ServerMessageType> = (msg: ServerMessageOf<T>) => void;
type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: number };

const PING_EVERY_MS = 10_000;
const DEAD_AFTER_MS = 25_000;
/** A new socket gets this long to be welcomed; a dead path can accept a connection and never answer it. */
const CONNECT_TIMEOUT_MS = 10_000;
/** On `online` / foreground, a socket that has been CONNECTING for longer than this is taken for dead. */
const CONNECT_GRACE_MS = 3_000;
const REQUEST_TIMEOUT_MS = 60_000;

/**
 * One multiplexed WebSocket to the bridge: JSON control/chat + binary video frames.
 * Reconnects with jittered backoff and immediately on `online` / tab becoming visible,
 * which is what flaky mobile + Tailscale links need.
 */
export class BridgeConnection {
  state: ConnState = 'closed';
  /** Close reason from the last WebSocket close (e.g. token source on CloseCode.Unauthorized). */
  closeReason = '';
  capabilities: Capabilities | null = null;
  /** The bridge's time zone from `welcome` (routine times are its wall times); null from an older bridge. */
  timeZone: string | null = null;
  rttMs = 0;
  /** Set by the canvas only after a frame has been painted. */
  paintedStreamId: number | null = null;
  /** Stream stamped on keyboard input; survives a same-tab restart. */
  readonly keyboard = new KeyboardStream();
  onFrame: ((h: FrameHeader, payload: Uint8Array) => void) | null = null;
  /** HTML mode: DomSnapshot / DomPatch batches (set by DomView while it is mounted). */
  onDom: ((h: FrameHeader, payload: Uint8Array) => void) | null = null;

  private url: string;
  private token: string;
  private ws: WebSocket | null = null;
  private listeners = new Map<string, Set<(m: any) => void>>();
  private stateListeners = new Set<(s: ConnState) => void>();
  private inputListeners = new Set<() => void>();
  private pending = new Map<string, Pending>();
  private nextId = 1;
  private retry = 0;
  private retryTimer: number | undefined;
  private pingTimer: number | undefined;
  private connectTimer: number | undefined;
  private openedAt = 0;
  private lastSeen = 0;
  private stopped = false;
  private media = new Map<string, Promise<string>>();

  constructor(token: string, url = defaultUrl()) {
    this.token = token;
    this.url = url;
    window.addEventListener('online', this.reconnectNow);
    document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && this.reconnectNow());
  }

  connect(): void {
    this.stopped = false;
    this.open();
  }

  close(): void {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.ws?.close();
  }

  on<T extends ServerMessageType>(t: T, fn: Listener<T>): () => void {
    let set = this.listeners.get(t);
    if (!set) this.listeners.set(t, (set = new Set()));
    set.add(fn);
    return () => set!.delete(fn);
  }

  onState(fn: (s: ConnState) => void): () => void {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }

  /** Called after input that reached the page was sent (see `isPageInput`). */
  onInput(fn: () => void): () => void {
    this.inputListeners.add(fn);
    return () => this.inputListeners.delete(fn);
  }

  /**
   * Fire-and-forget (input, acks). Dropped silently while disconnected: stale input is worse than none.
   * A message over the bridge's size limit is not sent either (see `tooLong`): the returned text says
   * so, for a caller that can show it. Otherwise null.
   */
  send(msg: ClientEvent): string | null {
    if (this.ws?.readyState !== WebSocket.OPEN || this.state !== 'open') return null;
    const frame = JSON.stringify(msg);
    const refused = tooLong(frame);
    if (refused) return refused;
    this.ws.send(frame);
    if (isPageInput(msg)) this.inputListeners.forEach((fn) => fn());
    return null;
  }

  request<T extends RequestType>(t: T, params: RequestParams<T>): Promise<RequestResult<T>> {
    if (this.state !== 'open' || !this.ws) return Promise.reject(new Error('not connected'));
    const id = String(this.nextId++);
    const frame = JSON.stringify({ ...params, t, id });
    const refused = tooLong(frame);
    if (refused) return Promise.reject(new Error(refused));
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${t} timed out`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.ws!.send(frame);
    });
  }

  /**
   * Fetch a session image (`/media/<path>`) with the token in a header, never in the URL, and
   * return a blob URL. Cached for the page's lifetime.
   */
  fetchMedia(path: string): Promise<string> {
    let p = this.media.get(path);
    if (!p) {
      p = fetch(`/media/${path.split('/').map(encodeURIComponent).join('/')}`, { headers: { Authorization: `Bearer ${this.token}` } }).then(async (r) => {
        if (!r.ok) throw new Error(`image ${r.status}`);
        return URL.createObjectURL(await r.blob());
      });
      p.catch(() => this.media.delete(path));
      this.media.set(path, p);
    }
    return p;
  }

  /** Fetch a freshly captured lossless PNG from `GET /screenshots/<id>` with the token header. */
  async fetchScreenshot(id: string): Promise<Blob> {
    const r = await fetch(`/screenshots/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${this.token}` } });
    if (!r.ok) throw new Error(`screenshot ${r.status}`);
    return r.blob();
  }

  /**
   * Upload a file for the next agent message (`POST /upload`, token in the header). Resolves with
   * the bridge's `UploadInfo`; `onProgress` gets 0..1. Aborted through `signal` when the user removes it.
   */
  upload(file: Blob & { name?: string }, onProgress?: (fraction: number) => void, signal?: AbortSignal): Promise<UploadInfo> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/upload');
      xhr.setRequestHeader('Authorization', `Bearer ${this.token}`);
      xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name || 'file'));
      if (file.type) xhr.setRequestHeader('Content-Type', file.type);
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
      xhr.onload = () => {
        let body: { error?: string } & Partial<UploadInfo> = {};
        try {
          body = JSON.parse(xhr.responseText);
        } catch {
          /* not JSON: the status says enough */
        }
        if (xhr.status === 200 && body.id) resolve(body as UploadInfo);
        else reject(new Error(body.error || (xhr.status === 413 ? 'file is too large' : `upload failed (${xhr.status || 'network'})`)));
      };
      xhr.onerror = () => reject(new Error('upload failed: connection lost'));
      xhr.onabort = () => reject(new DOMException('upload cancelled', 'AbortError'));
      signal?.addEventListener('abort', () => xhr.abort(), { once: true });
      xhr.send(file);
    });
  }

  /**
   * Build a bug report on the bridge (`POST /bug-report`): the bridge adds its version, setup and log
   * lines, redacts the lot and answers the text to show. Nothing is sent to GitHub by this call.
   */
  bugReport(input: BugReportRequest): Promise<BugReportPreview> {
    return this.postJson<BugReportPreview>('/bug-report', input, 70_000);
  }

  /** File the report the user just read (`POST /bug-report/<id>/submit`), under the Mac's `gh` account. */
  submitBugReport(id: string): Promise<BugReportFiled> {
    // Filing and attaching four pictures can take the laptop five minutes.
    return this.postJson<BugReportFiled>(`/bug-report/${encodeURIComponent(id)}/submit`, undefined, 320_000);
  }

  /**
   * Hand picture `index` of a report to the bridge (`POST /bug-report/<id>/attachments/<n>`), to be
   * attached when the report is filed. Only for a report whose preview said `attachable`.
   */
  async uploadBugAttachment(id: string, index: number, file: Blob): Promise<void> {
    await this.postJson(`/bug-report/${encodeURIComponent(id)}/attachments/${index}`, file, 120_000);
  }

  /**
   * A failure carries `status`, the bridge's HTTP status; none when no answer came at all (the phone
   * was offline, the app went to the background, the laptop sleeps, or `timeoutMs` passed).
   */
  private async postJson<T>(path: string, body?: unknown, timeoutMs = 70_000): Promise<T> {
    const raw = typeof Blob !== 'undefined' && body instanceof Blob;
    let r: Response;
    try {
      r = await fetch(path, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}`, ...(body === undefined ? {} : { 'Content-Type': raw ? body.type || 'application/octet-stream' : 'application/json' }) },
        ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body) }),
        // A laptop that fell asleep answers nothing, and the sheet must not wait for it forever.
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new Error('The bridge did not answer. Check the connection and try again.');
    }
    let data: unknown = null;
    try {
      data = await r.json();
    } catch {
      /* not JSON: the status says enough */
    }
    if (r.ok && data) return data as T;
    const answer = (data ?? {}) as { error?: unknown; maybeCreated?: unknown };
    // A bridge from before bug reports has no such route: its static handler answers 405 to a POST.
    const tooOld = r.status === 404 || r.status === 405 || r.ok;
    const message = tooOld
      ? 'This bridge is too old for bug reports. Update it on the Mac: aside-tether update'
      : typeof answer.error === 'string'
        ? answer.error
        : `The bridge answered ${r.status}.`;
    throw Object.assign(new Error(message), { maybeCreated: answer.maybeCreated === true, status: r.status });
  }

  /** Drop an uploaded file the user removed before sending (best effort). */
  dropUpload(id: string): void {
    void fetch(`/upload/${encodeURIComponent(id)}`, { method: 'DELETE', headers: { Authorization: `Bearer ${this.token}` } }).catch(() => {});
  }

  // ---------------------------------------------------------------------------

  private open(): void {
    clearTimeout(this.retryTimer);
    this.closeReason = '';
    this.setState(this.retry === 0 ? 'connecting' : 'reconnecting');
    const ws = new WebSocket(this.url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.lastSeen = this.openedAt = performance.now();
    // The heartbeat starts only at `welcome`: without this an attempt made into a dead path hangs
    // in CONNECTING with no close event and no further retry.
    clearTimeout(this.connectTimer);
    this.connectTimer = window.setTimeout(() => {
      if (this.ws !== ws) return;
      this.detach();
      ws.close();
      if (this.stopped) this.setState('closed');
      else this.scheduleRetry();
    }, CONNECT_TIMEOUT_MS);

    ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', protocol: PROTOCOL_VERSION, token: this.token, clientVersion: '0.1.0' } satisfies ClientEvent));
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.lastSeen = performance.now();
      if (typeof ev.data !== 'string') {
        const { header, payload } = decodeFrame(ev.data as ArrayBuffer);
        if (header.kind === BinKind.VideoFrame) this.onFrame?.(header, payload);
        else if (header.kind === BinKind.DomSnapshot || header.kind === BinKind.DomPatch) this.onDom?.(header, payload);
        return;
      }
      this.dispatch(JSON.parse(ev.data) as ServerMessage);
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.closeReason = ev.reason || '';
      this.detach();
      if (ev.code === CloseCode.Unauthorized) return this.setState('unauthorized');
      if (ev.code === CloseCode.ProtocolMismatch) return this.setState('outdated');
      if (this.stopped) return this.setState('closed');
      this.scheduleRetry();
    };
  }

  /** Forget the current socket: its late events are ignored and its requests fail. */
  private detach(): void {
    this.ws = null;
    clearInterval(this.pingTimer);
    clearTimeout(this.connectTimer);
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('connection lost'));
    }
    this.pending.clear();
  }

  private dispatch(msg: ServerMessage): void {
    if (msg.t === 'welcome') {
      this.capabilities = msg.capabilities;
      this.timeZone = typeof msg.timeZone === 'string' && msg.timeZone ? msg.timeZone : null;
      this.retry = 0;
      clearTimeout(this.connectTimer);
      this.lastSeen = performance.now();
      this.startPings();
      this.setState('open');
    } else if (msg.t === 'driver.state') {
      this.capabilities = msg.capabilities;
    } else if (msg.t === 'pong') {
      this.rttMs = Math.round(performance.now() - msg.ts);
    } else if (msg.t === 'result') {
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.data);
        else p.reject(new RequestFailed(msg.error));
      }
      return;
    }
    this.listeners.get(msg.t)?.forEach((fn) => fn(msg));
  }

  private startPings(): void {
    clearInterval(this.pingTimer);
    this.pingTimer = window.setInterval(() => {
      if (performance.now() - this.lastSeen > DEAD_AFTER_MS) {
        // Half-open socket (bridge frozen or asleep, phone switched networks): its close() gets no
        // answer for about a minute, so give it up now instead of waiting for the close event.
        const ws = this.ws;
        this.detach();
        ws?.close();
        if (this.stopped) this.setState('closed');
        else this.scheduleRetry();
        return;
      }
      this.send({ t: 'ping', ts: performance.now() });
    }, PING_EVERY_MS);
  }

  private scheduleRetry(): void {
    const delay = Math.min(8000, 500 * 2 ** this.retry) * (0.75 + Math.random() * 0.5);
    this.retry++;
    this.setState('reconnecting');
    this.retryTimer = window.setTimeout(() => this.open(), delay);
  }

  private reconnectNow = (): void => {
    if (this.stopped || this.state === 'unauthorized' || this.state === 'outdated') return;
    const ws = this.ws;
    const now = performance.now();
    if (
      ws &&
      (ws.readyState === WebSocket.CLOSING ||
        (ws.readyState === WebSocket.OPEN && now - this.lastSeen > DEAD_AFTER_MS) ||
        (ws.readyState === WebSocket.CONNECTING && now - this.openedAt > CONNECT_GRACE_MS))
    ) {
      // Half-open socket (silent past the dead timeout, or already sent close() by the heartbeat
      // with no close event coming back), or an attempt made while the path was dead that still
      // hangs in CONNECTING: detach and replace it now instead of waiting for onclose.
      this.detach();
      if (ws.readyState !== WebSocket.CLOSING) ws.close();
    }
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED) {
      this.retry = 0;
      this.open();
    }
  };

  private setState(s: ConnState): void {
    if (this.state === s) return;
    this.state = s;
    this.stateListeners.forEach((fn) => fn(s));
  }
}

/**
 * The bridge closes the socket on a message over its limit (1009) and cannot answer it: such a frame
 * is refused here, so the socket and everything else on it survive and the caller can say why.
 */
function tooLong(frame: string): string | null {
  const bytes = messageBytes(frame);
  return bytes > MAX_CLIENT_MESSAGE_BYTES ? `Too long to send (${Math.ceil(bytes / 1024)} KB, max ${MAX_CLIENT_MESSAGE_BYTES / 1024} KB)` : null;
}

/** UTF-8 size of a text frame. A UTF-16 unit is at most 3 bytes, so a short frame is under the limit without encoding it: its length stands in. */
function messageBytes(frame: string): number {
  return frame.length * 3 <= MAX_CLIENT_MESSAGE_BYTES ? frame.length : new TextEncoder().encode(frame).length;
}

function defaultUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}
