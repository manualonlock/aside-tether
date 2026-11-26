import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';
import type { AgentEvent, AgentSessionSummary, RunMeta } from '@beside/protocol';
import { SessionStore } from './session-store.ts';

interface Run {
  id: string;
  child: ChildProcess;
  sessionId?: string;
  seq: number;
  stdout: string;
  stopRequested?: boolean;
}

/** Replay budget across runs. Every active run keeps its started event. */
const REPLAY_LIMIT = 500;

/**
 * Wraps the `aside` CLI. Per its contract: the answer goes to stdout; session id, thinking and
 * tool calls go to stderr. We stream stderr line by line as `log` events and emit stdout as the
 * `answer` when the process exits. Arguments are passed as an argv array (no shell), and the
 * prompt always follows `--`, so user text can never become a flag.
 */
export class AsideAgent extends EventEmitter<{ event: [AgentEvent] }> {
  private bin: string;
  private profile: string | null;
  private runs = new Map<string, Run>();
  private history: AgentEvent[] = [];
  private store: SessionStore;
  private externalRunningIds: string[] = [];
  private externalRefreshInFlight: Promise<string[]> | null = null;
  private closed = false;

  constructor(opts: { asideBin: string; profile: string | null; asideHome: string }) {
    super();
    this.bin = opts.asideBin;
    this.profile = opts.profile;
    this.store = new SessionStore(opts.asideHome);
  }

  /**
   * New session, or a follow-up turn when sessionId is given. Returns immediately with a runId.
   * `prompt` is what the CLI receives (may include Beside context); `display` is what the chat shows.
   * Profile, model, effort and speed only apply to new sessions: a resumed session keeps its own.
   */
  run(opts: {
    prompt: string;
    display?: string;
    sessionId?: string;
    profileId?: string;
    model?: string;
    effort?: string;
    speed?: 'default' | 'fast';
    meta?: RunMeta;
  }): string {
    const args: string[] = [];
    if (opts.sessionId) args.push('session', 'resume', opts.sessionId);
    else {
      args.push('exec');
      const profile = opts.profileId ?? this.profile;
      if (profile) args.push('--profile', profile);
      if (opts.model) args.push('--model', opts.model);
      if (opts.effort) args.push('--effort', opts.effort);
      if (opts.speed) args.push('--speed', opts.speed);
    }
    args.push('--', opts.prompt);

    const id = randomUUID();
    const child = spawn(this.bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1', NO_UPDATE_NOTIFIER: '1', CI: '1' } });
    const run: Run = { id, child, sessionId: opts.sessionId, seq: 0, stdout: '' };
    this.runs.set(id, run);
    this.push(run, 'started', { text: opts.display ?? opts.prompt, meta: opts.meta });

    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => (run.stdout += d));
    createInterface({ input: child.stderr! }).on('line', (line) => {
      if (!line.trim()) return;
      if (!run.sessionId) {
        const sid = extractSessionId(line);
        if (sid) {
          run.sessionId = sid;
          this.push(run, 'session');
        }
      }
      this.push(run, 'log', { text: line });
    });
    child.on('error', (e) => this.push(run, 'error', { text: e.message }));
    child.on('close', (code) => {
      const answer = run.stdout.trim();
      if (answer) this.push(run, 'answer', { text: answer });
      this.runs.delete(id);
      const dbStatus = run.sessionId ? this.readStoreStatus(run.sessionId) : null;
      const stopped = Boolean(run.stopRequested || dbStatus === 'interrupted');
      this.push(run, 'done', { exitCode: code ?? -1, ...(stopped ? { stopped: true } : {}) });
    });
    return id;
  }

  tryRefreshExternalSync(): boolean {
    if (!this.store.available) return false;
    try {
      this.externalRunningIds = this.store.runningIds();
      return true;
    } catch {
      return false;
    }
  }

  async refreshExternalRunningIds(): Promise<string[]> {
    if (this.closed) return this.externalRunningIds;
    if (this.tryRefreshExternalSync()) return this.externalRunningIds;
    if (this.externalRefreshInFlight) return this.externalRefreshInFlight;
    const pending = (async () => {
      try {
        const out = JSON.parse(await this.cli(['session', 'list', '--json'])) as { sessions?: { id?: unknown; status?: unknown }[] };
        if (Array.isArray(out.sessions)) {
          this.externalRunningIds = out.sessions
            .filter((s): s is { id: string; status: string } => typeof s?.id === 'string' && s.status === 'running')
            .map((s) => s.id);
        }
      } catch {
        // Keep the last known set on fallback error (never falsely clear).
      }
      return this.externalRunningIds;
    })();
    this.externalRefreshInFlight = pending;
    try {
      return await pending;
    } finally {
      if (this.externalRefreshInFlight === pending) this.externalRefreshInFlight = null;
    }
  }

  state(opts: { refreshSync?: boolean } = {}): { runningSessionIds: string[]; activeRunIds: string[] } {
    if (opts.refreshSync) this.tryRefreshExternalSync();
    const running = new Set<string>(this.externalRunningIds);
    for (const r of this.runs.values()) {
      if (r.sessionId && !r.stopRequested) running.add(r.sessionId);
    }
    return {
      runningSessionIds: [...running].sort(),
      activeRunIds: [...this.runs.keys()].sort(),
    };
  }

  isRunning(sessionId: string): boolean {
    return this.state({ refreshSync: true }).runningSessionIds.includes(sessionId);
  }

  async isSessionRunning(sessionId: string): Promise<boolean> {
    await this.refreshExternalRunningIds();
    return this.state().runningSessionIds.includes(sessionId);
  }

  steer(sessionId: string, prompt: string): Promise<string> {
    return this.cli(['session', 'steer', sessionId, '--', prompt]);
  }

  queue(sessionId: string, prompt: string): Promise<string> {
    return this.cli(['session', 'queue', sessionId, '--', prompt]);
  }

  async stop(sessionId: string): Promise<string> {
    const affected: Run[] = [];
    for (const r of this.runs.values()) {
      if (r.sessionId === sessionId && !r.stopRequested) {
        r.stopRequested = true;
        affected.push(r);
      }
    }
    try {
      return await this.cli(['session', 'stop', sessionId]);
    } catch (e) {
      for (const r of affected) r.stopRequested = false;
      throw e;
    }
  }

  /**
   * Human-in-the-loop return: the user solved the CAPTCHA/2FA/payment step on the phone.
   * A live run is steered; a finished one (the agent stopped to ask) is resumed.
   */
  async handback(sessionId: string, note?: string): Promise<string | null> {
    const prompt = `The user has completed the manual step in the browser${note ? `: ${note}` : ''}. Check the current page state and continue the task.`;
    if (await this.isSessionRunning(sessionId)) {
      await this.steer(sessionId, prompt);
      return null;
    }
    return this.run({ prompt, sessionId });
  }

  /** Session list, newest first. Aside's state.db when readable (has profile/model), else the CLI. */
  async sessions(opts: { profileId?: string; limit?: number; offset?: number } = {}): Promise<{ items: AgentSessionSummary[]; hasMore: boolean }> {
    const limit = Math.min(100, Math.max(1, opts.limit ?? 30));
    const offset = Math.max(0, opts.offset ?? 0);
    if (this.store.available) {
      try {
        return this.store.list({ profileId: opts.profileId, limit, offset });
      } catch {
        /* schema drift or locked db: fall through to the CLI */
      }
    }
    const out = JSON.parse(await this.cli(['session', 'list', '--json'])) as { sessions: AgentSessionSummary[] };
    const all = out.sessions.map(({ id, title, status, createdAt, updatedAt }) => ({ id, title, status, createdAt, updatedAt }));
    return { items: all.slice(offset, offset + limit), hasMore: all.length > offset + limit };
  }

  async inspect(sessionId: string): Promise<{ session: AgentSessionSummary; answer: string | null }> {
    const out = JSON.parse(await this.cli(['session', 'inspect', sessionId, '--json'])) as any;
    const s = out.session ?? out;
    return {
      session: { id: s.id, title: s.title ?? '', status: s.status ?? 'idle', createdAt: s.createdAt ?? '', updatedAt: s.updatedAt ?? '' },
      answer: out.answer ?? null,
    };
  }

  /** Recent events, for a client that just (re)connected. */
  replay(): AgentEvent[] {
    return [...this.history];
  }

  shutdown(): void {
    this.closed = true;
    // Runs keep going inside Aside even if the CLI dies; we only stop watching them.
    for (const r of this.runs.values()) r.child.kill('SIGTERM');
    this.store.close();
  }

  private readStoreStatus(sessionId: string): string | null {
    if (!this.store.available) return null;
    try {
      return this.store.status(sessionId);
    } catch {
      return null;
    }
  }

  private push(run: Run, kind: AgentEvent['kind'], extra: Partial<AgentEvent> = {}): void {
    const ev: AgentEvent = { runId: run.id, sessionId: run.sessionId, seq: ++run.seq, ts: Date.now(), kind, ...extra };
    this.history.push(ev);
    while (this.history.length > REPLAY_LIMIT) {
      const oldest = this.history.findIndex((e) => e.kind !== 'started' || !this.runs.has(e.runId));
      if (oldest === -1) break;
      this.history.splice(oldest, 1);
    }
    this.emit('event', ev);
  }

  private cli(args: string[], timeoutMs = 30_000): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1', NO_UPDATE_NOTIFIER: '1', CI: '1' } });
      let out = '';
      let err = '';
      const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && !/^Error:[^\r\n]*$/.test(out.trim())) resolve(out);
        else reject(new Error((err || out).trim().split('\n').slice(-3).join(' ') || `aside ${args[0]} exited ${code}`));
      });
    });
  }
}

/** Session ids look like `mB5mz5LJ0kTh4ae1` (16 chars) or `ses_01HQ7B...`; the CLI prints them on stderr. */
export function extractSessionId(line: string): string | null {
  const id = /^\s*(?:created new session|session id)\s*[:=]\s*([A-Za-z0-9_][A-Za-z0-9_-]{5,63})(?=$|[\s,.;:)\]])/i.exec(line)?.[1];
  return id && (id.length >= 10 || /\d/.test(id)) ? id : null;
}
