import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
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

  /**
   * `httpBase` is e.g. http://127.0.0.1:9222; resolves the browser websocket via /json/version.
   * With `portFile` (Chromium's DevToolsActivePort) that file is tried first: a browser whose
   * remote debugging was switched on in chrome://inspect/#remote-debugging serves only the
   * websocket, and asks the user to allow each new connection (hence `openTimeoutMs`).
   */
  static async connect(httpBase: string, timeoutMs = 2000, opts: { portFile?: string; openTimeoutMs?: number } = {}): Promise<CdpConnection> {
    const url = (opts.portFile && browserWsFromPortFile(opts.portFile)) || (await browserWsFromHttp(httpBase, timeoutMs));
    const ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error(`CDP connection was not accepted within ${Math.round((opts.openTimeoutMs ?? timeoutMs) / 1000)} s`));
      }, opts.openTimeoutMs ?? timeoutMs);
      ws.once('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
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

/** `ws://127.0.0.1:<port><path>` from a DevToolsActivePort file (port line, then browser path), or null. */
export function browserWsFromPortFile(file: string): string | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const [port, path] = text.trim().split('\n').map((l) => l.trim());
  if (!port || !/^\d+$/.test(port) || !path?.startsWith('/devtools/browser/')) return null;
  return `ws://127.0.0.1:${port}${path}`;
}

async function browserWsFromHttp(httpBase: string, timeoutMs: number): Promise<string> {
  const res = await fetch(new URL('/json/version', httpBase), { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`CDP /json/version -> HTTP ${res.status}`);
  const { webSocketDebuggerUrl } = (await res.json()) as { webSocketDebuggerUrl?: string };
  if (!webSocketDebuggerUrl) throw new Error('CDP endpoint did not report webSocketDebuggerUrl');
  return webSocketDebuggerUrl;
}
