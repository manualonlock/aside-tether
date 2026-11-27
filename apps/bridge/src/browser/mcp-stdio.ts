import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';

export interface ToolContent {
  type: 'text' | 'image' | string;
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

/**
 * Just enough MCP (newline-delimited JSON-RPC over stdio) to drive `aside mcp`:
 * initialize, tools/call. Kept dependency-free on purpose.
 */
export class McpStdioClient extends EventEmitter<{ exit: [Error] }> {
  private proc: ChildProcessWithoutNullStreams;
  private buf = '';
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private exited = false;

  private constructor(proc: ChildProcessWithoutNullStreams) {
    super();
    this.proc = proc;
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => this.onData(chunk));
    // aside mcp logs structured JSON lifecycle events to stderr; ignore them.
    proc.stderr.resume();
    proc.on('exit', (code, signal) => this.fail(new Error(`aside mcp exited (code ${code}, signal ${signal})`)));
    proc.on('error', (e) => this.fail(e));
  }

  static async start(bin: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<McpStdioClient> {
    const proc = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...env, NO_COLOR: '1', NO_UPDATE_NOTIFIER: '1', CI: '1' } });
    const client = new McpStdioClient(proc);
    await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'aside-tether-bridge', version: '0.1.0' },
    });
    client.notify('notifications/initialized');
    return client;
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs = 60_000): Promise<ToolResult> {
    return this.request<ToolResult>('tools/call', { name, arguments: args }, timeoutMs);
  }

  close(): void {
    if (!this.exited) this.proc.kill('SIGTERM');
  }

  private request<T>(method: string, params: object, timeoutMs = 30_000): Promise<T> {
    if (this.exited) return Promise.reject(new Error('aside mcp is not running'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  private notify(method: string, params?: object): void {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }) + '\n');
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let msg: { id?: number; result?: unknown; error?: { message: string } };
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id === undefined) continue;
      const p = this.pending.get(msg.id);
      if (!p) continue;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(`MCP error: ${msg.error.message}`));
      else p.resolve(msg.result);
    }
  }

  private fail(err: Error): void {
    if (this.exited) return;
    this.exited = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    this.emit('exit', err);
  }
}
