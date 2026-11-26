import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; method: string; timer: NodeJS.Timeout };

interface CdpEvents {
  /** (method, params, sessionId) for every protocol event. */
  event: [string, any, string | undefined];
  close: [Error];
}

/**
 * Minimal flat-session CDP client over the browser-level WebSocket.
 * One socket, many tab sessions (Target.attachToTarget {flatten: true}).
 */
export class CdpConnection extends EventEmitter<CdpEvents> {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, Pending>();

  private constructor(ws: WebSocket) {
    super();
    this.ws = ws;
    ws.on('message', (raw) => this.onMessage(raw.toString()));
    ws.on('close', () => this.fail(new Error('CDP socket closed')));
    ws.on('error', (e) => this.fail(e));
  }

  /** `httpBase` is e.g. http://127.0.0.1:9222; resolves the browser websocket via /json/version. */
  static async connect(httpBase: string, timeoutMs = 2000): Promise<CdpConnection> {
    const res = await fetch(new URL('/json/version', httpBase), { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`CDP /json/version -> HTTP ${res.status}`);
    const { webSocketDebuggerUrl } = (await res.json()) as { webSocketDebuggerUrl?: string };
    if (!webSocketDebuggerUrl) throw new Error('CDP endpoint did not report webSocketDebuggerUrl');
    const ws = new WebSocket(webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return new CdpConnection(ws);
  }

  send<T = any>(method: string, params: object = {}, sessionId?: string, timeoutMs = 15_000): Promise<T> {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP socket not open'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, method, timer });
      this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }

  close(): void {
    this.ws.close();
  }

  private onMessage(text: string): void {
    const msg = JSON.parse(text) as { id?: number; method?: string; params?: any; result?: any; error?: { message: string }; sessionId?: string };
    if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(`CDP ${p.method}: ${msg.error.message}`));
      else p.resolve(msg.result);
    } else if (msg.method) {
      this.emit('event', msg.method, msg.params, msg.sessionId);
    }
  }

  private fail(err: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    if (this.listenerCount('close') > 0) this.emit('close', err);
    this.removeAllListeners('close');
  }
}
