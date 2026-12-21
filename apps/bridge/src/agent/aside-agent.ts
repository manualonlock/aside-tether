import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';
import type { AgentEvent, AgentSessionSummary, PendingApproval, RunMeta, SessionMeta } from '@aside-tether/protocol';
import { SessionStore } from './session-store.ts';

interface Run {
  id: string;
  child: ChildProcess;
  sessionId?: string;
  seq: number;
  stdout: string;
  /** CLI child is alive (spawned and not yet exited). Output collection ends later, at `close`. */
  alive: boolean;
  /** `session stop` requests in flight for this run, and whether one of them succeeded. */
  stopsPending: number;
  stopConfirmed: boolean;
  /** Stopped before Aside announced its session id: the CLI child was killed; a late id is stopped at once. */
  cancelRequested: boolean;
  /** `--account` the run was started with (null: the CLI's current account). */
  account: string | null;
}

/** Upper bound for a running-set `session list --json` fallback; a stubborn child is SIGKILLed after a grace. */
const FALLBACK_TIMEOUT_MS = 5_000;
const KILL_GRACE_MS = 1_000;
/** Upper bound for every other CLI call (steer, queue, stop, list, inspect). */
const CLI_TIMEOUT_MS = 30_000;
/** After a successful Stop, how long a still-alive run is watched for a turn that started late (Aside drops a Stop before it). */
const STOP_WATCH_MS = 10_000;
const STOP_WATCH_POLL_MS = 500;

/** Aside statuses of a session that is still going: a `suspended` one waits on a prompt and resumes. */
const LIVE = new Set(['running', 'suspended']);

/** Replay budget across runs. Every active run keeps its started event. */
const REPLAY_LIMIT = 500;

/**
 * Wraps the `aside` CLI. Per its contract: the answer goes to stdout; session id, thinking and
 * tool calls go to stderr. We stream stderr line by line as `log` events and emit stdout as the
 * `answer` when the process exits. Arguments are passed as an argv array (no shell), and the
 * prompt always follows `--`, so user text can never become a flag.
 */
export class AsideAgent extends EventEmitter<{ event: [AgentEvent]; state: [] }> {
  private bin: string;
  private profile: string | null;
  /** `--account` for CLI calls (u<id>) while the bridge works in an Aside account other than the CLI's current one. */
  private account: string | null;
  /** Account of each session this bridge started or resumed, so Stop/steer/queue reach it after the bridge moved to another account. */
  private sessionAccounts = new Map<string, string | null>();
  private runs = new Map<string, Run>();
  private history: AgentEvent[] = [];
  private store: SessionStore;
  private externalRunningIds: string[] = [];
  /** Prompts waiting on the Mac (state.db only; the CLI fallback cannot see them, so the last read is kept). */
  private pendingApprovals: PendingApproval[] = [];
  /** Read order: each SQLite read / fallback start takes a ticket; only a newer ticket may overwrite the set. */
  private externalTicket = 0;
  private externalAppliedTicket = 0;
  private externalAt = 0;
  private fallbackInFlight: { poll: Promise<string[]> | null; request: Promise<string[]> | null } = { poll: null, request: null };
  /** Completed `session stop` requests; the in-flight request lookup is only joined when it started after the last one. */
  private stopEpoch = 0;
  private requestLookupEpoch = 0;
  /** stopEpoch at the start of the newest applied successful read, and per session the epoch its last Stop completed at. */
  private externalReadEpoch = 0;
  private sessionStopEpoch = new Map<string, number>();
  /** Cancels of every CLI call in flight (lookups, steer, queue, stop, list, inspect): shutdown runs them all. */
  private fallbackCancels = new Set<() => void>();
  /** Cancelled CLI children that have not exited yet (SIGTERM sent, SIGKILL scheduled): shutdown waits for them. */
  private terminating = new Set<Promise<void>>();
  private closed = false;
  private cliTimeoutMs: number;

  constructor(opts: { asideBin: string; profile: string | null; asideHome: string; account?: string | null; cliTimeoutMs?: number }) {
    super();
    this.bin = opts.asideBin;
    this.profile = opts.profile;
    this.account = opts.account ?? null;
    this.cliTimeoutMs = opts.cliTimeoutMs ?? CLI_TIMEOUT_MS;
    this.store = new SessionStore(opts.asideHome);
  }

  /**
   * Work in another Aside account: its session list, running set and prompts come from its own
   * `state.db`, and CLI calls carry its `--account`. Runs already going keep theirs. The running set
   * read from the previous account is dropped (a read still in flight is discarded).
   */
  setAccount(opts: { account: string | null; asideHome: string }): void {
    if (this.closed) return;
    this.account = opts.account;
    this.store.close();
    this.store = new SessionStore(opts.asideHome);
    this.externalAppliedTicket = ++this.externalTicket;
    this.externalRunningIds = [];
    this.pendingApprovals = [];
    this.externalAt = 0;
    this.emit('state');
  }

  /** The `--account` a session's CLI calls need: the one it ran in here, else the given or the current one. */
  private accountOf(sessionId: string, account?: string | null): string | null {
    return this.sessionAccounts.has(sessionId) ? this.sessionAccounts.get(sessionId)! : account !== undefined ? account : this.account;
  }

  /**
   * New session, or a follow-up turn when sessionId is given. Returns immediately with a runId.
   * `prompt` is what the CLI receives (may include Aside Tether context); `display` is what the chat shows.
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
    /** `--account` (u<id>) of the profile's Aside account; undefined: the bridge's account (a resumed session: its own). */
    account?: string | null;
  }): string {
    if (this.closed) throw new Error('bridge is shutting down');
    const args: string[] = [];
    const account = opts.sessionId ? this.accountOf(opts.sessionId, opts.account) : opts.account !== undefined ? opts.account : this.account;
    if (opts.sessionId) args.push('session', 'resume', ...(account ? ['--account', account] : []), opts.sessionId);
    else {
      args.push('exec');
      const profile = opts.profileId ?? this.profile;
      // A profile of another account is named through it (`--account u1:<profile>`).
      if (account) args.push('--account', profile ? `${account}:${profile}` : account);
      else if (profile) args.push('--profile', profile);
      if (opts.model) args.push('--model', opts.model);
      if (opts.effort) args.push('--effort', opts.effort);
      if (opts.speed) args.push('--speed', opts.speed);
    }
    args.push('--', opts.prompt);

    const id = randomUUID();
    const child = spawn(this.bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1', NO_UPDATE_NOTIFIER: '1', CI: '1' } });
    const run: Run = { id, child, sessionId: opts.sessionId, seq: 0, stdout: '', alive: child.pid !== undefined, stopsPending: 0, stopConfirmed: false, cancelRequested: false, account };
    if (opts.sessionId) this.sessionAccounts.set(opts.sessionId, account);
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
          this.sessionAccounts.set(sid, run.account);
          this.push(run, 'session');
          // Stop was pressed before the id: the session may still be going in Aside.
          if (run.cancelRequested) void this.stop(sid).catch(() => {});
        }
      }
      this.push(run, 'log', { text: line });
    });
    const exited = () => {
      if (!run.alive) return;
      run.alive = false;
      this.emit('state');
    };
    child.on('error', (e) => {
      if (child.pid === undefined) exited();
      this.push(run, 'error', { text: e.message });
    });
    child.on('exit', exited);
    child.on('close', (code) => {
      run.alive = false;
      const answer = run.stdout.trim();
      if (answer) this.push(run, 'answer', { text: answer });
      this.runs.delete(id);
      // The open state.db is the bridge's account: a run in another account is not in it.
      const dbStatus = run.sessionId && run.account === this.account ? this.readStoreStatus(run.sessionId) : null;
      const stopped = run.cancelRequested || run.stopConfirmed || run.stopsPending > 0 || dbStatus === 'interrupted';
      this.push(run, 'done', { exitCode: code ?? -1, ...(stopped ? { stopped: true } : {}) });
    });
    return id;
  }

  tryRefreshExternalSync(): boolean {
    if (this.closed || !this.store.available) return false;
    const ticket = ++this.externalTicket;
    try {
      const ids = this.store.runningIds();
      this.applyExternal(ticket, ids, this.stopEpoch);
      this.pendingApprovals = this.readPendingApprovals();
      return true;
    } catch {
      return false;
    }
  }

  /** Last successful running-set read (SQLite or CLI) is at most `maxAgeMs` old. */
  externalFresh(maxAgeMs: number): boolean {
    return this.externalAt > 0 && Date.now() - this.externalAt <= maxAgeMs;
  }

  /**
   * Refresh Aside's running set: SQLite when readable, else a bounded `aside session list --json`.
   * `owner: 'poll'` is the hub's background refresh; its child dies with `signal`. Request
   * lookups use their own fallback so cancelling the poll never starves them. On error the last
   * known set is kept; a result older than a newer read is discarded.
   */
  async refreshExternalRunningIds(opts: { owner?: 'poll' | 'request'; signal?: AbortSignal } = {}): Promise<string[]> {
    if (this.closed || opts.signal?.aborted) return this.externalRunningIds;
    if (this.tryRefreshExternalSync()) return this.externalRunningIds;
    const owner = opts.owner ?? 'request';
    const inFlight = this.fallbackInFlight[owner];
    // A request lookup that predates a completed Stop may hold the pre-Stop status: re-read instead of joining it.
    if (inFlight && (owner === 'poll' || this.requestLookupEpoch === this.stopEpoch)) return inFlight;
    if (owner === 'request') this.requestLookupEpoch = this.stopEpoch;
    const ticket = ++this.externalTicket;
    const startEpoch = this.stopEpoch;
    const pending = (async () => {
      try {
        const out = JSON.parse(await this.cli(this.sessionCmd('list', this.account, '--json'), FALLBACK_TIMEOUT_MS, opts.signal, true)) as { sessions?: { id?: unknown; status?: unknown }[] };
        if (Array.isArray(out.sessions)) {
          this.applyExternal(
            ticket,
            out.sessions.filter((s): s is { id: string; status: string } => typeof s?.id === 'string' && LIVE.has(s.status as string)).map((s) => s.id),
            startEpoch,
          );
          // The CLI list has no suspensions: keep only prompts of sessions that are still live.
          const live = new Set(this.externalRunningIds);
          this.pendingApprovals = this.pendingApprovals.filter((p) => live.has(p.sessionId));
        }
      } catch {
        // Keep the last known set on fallback error (never falsely clear).
      }
      return this.externalRunningIds;
    })();
    this.fallbackInFlight[owner] = pending;
    try {
      return await pending;
    } finally {
      if (this.fallbackInFlight[owner] === pending) this.fallbackInFlight[owner] = null;
    }
  }

  state(opts: { refreshSync?: boolean } = {}): { runningSessionIds: string[]; activeRunIds: string[]; pendingApprovals: PendingApproval[] } {
    if (opts.refreshSync) this.tryRefreshExternalSync();
    const running = new Set<string>(this.externalRunningIds);
    const active: string[] = [];
    for (const r of this.runs.values()) {
      if (!r.alive) continue;
      active.push(r.id);
      if (r.sessionId) running.add(r.sessionId);
    }
    return {
      runningSessionIds: [...running].sort(),
      activeRunIds: active.sort(),
      pendingApprovals: this.pendingApprovals,
    };
  }

  /** This bridge still owns a run on the session (until its output is collected): a resume would duplicate it. */
  isRunning(sessionId: string): boolean {
    return [...this.runs.values()].some((r) => r.sessionId === sessionId);
  }

  /**
   * Session is in the running set. A live owned run answers at once; otherwise Aside's set is refreshed first.
   * `account`: the session's account when the hub knows it; one other than the bridge's is asked through the CLI.
   */
  async isSessionRunning(sessionId: string, account?: string | null): Promise<boolean> {
    if ([...this.runs.values()].some((r) => r.alive && r.sessionId === sessionId)) return true;
    const acc = this.accountOf(sessionId, account);
    if (acc !== this.account) return (await this.runningIn(acc).catch(() => [] as string[])).includes(sessionId);
    // Never decide on a sample taken before a Stop that completed meanwhile: re-read (bounded).
    for (let attempt = 0; attempt < 3; attempt++) {
      const epoch = this.stopEpoch;
      await this.refreshExternalRunningIds();
      if (this.closed) return false;
      if (epoch !== this.stopEpoch) continue;
      if ([...this.runs.values()].some((r) => r.alive && r.sessionId === sessionId)) return true;
      // The cached set (kept on lookup failure) only authorizes when read after this session's last completed Stop.
      return this.externalRunningIds.includes(sessionId) && this.externalReadEpoch >= (this.sessionStopEpoch.get(sessionId) ?? 0);
    }
    return false;
  }

  steer(sessionId: string, prompt: string, account?: string | null): Promise<string> {
    if (this.closed) return Promise.reject(new Error('bridge is shutting down'));
    return this.cli(this.sessionCmd('steer', this.accountOf(sessionId, account), sessionId, '--', prompt));
  }

  queue(sessionId: string, prompt: string, account?: string | null): Promise<string> {
    if (this.closed) return Promise.reject(new Error('bridge is shutting down'));
    return this.cli(this.sessionCmd('queue', this.accountOf(sessionId, account), sessionId, '--', prompt));
  }

  /** Running sessions of another account (`session list --account`): its state.db is not the open one. */
  private async runningIn(account: string | null): Promise<string[]> {
    const out = JSON.parse(await this.cli(this.sessionCmd('list', account, '--json'), FALLBACK_TIMEOUT_MS, undefined, true)) as { sessions?: { id?: unknown; status?: unknown }[] };
    return (out.sessions ?? []).filter((s): s is { id: string; status: string } => typeof s?.id === 'string' && LIVE.has(s.status as string)).map((s) => s.id);
  }

  /** `session <cmd> [--account u<id>] ...rest`: the flag goes before the arguments and the `--` before a prompt. */
  private sessionCmd(cmd: string, account: string | null, ...rest: string[]): string[] {
    return ['session', cmd, ...(account ? ['--account', account] : []), ...rest];
  }

  async stop(sessionId: string, account?: string | null): Promise<string> {
    // Per run and per request: a failing Stop never erases another Stop that succeeded or is still pending.
    const affected = [...this.runs.values()].filter((r) => r.sessionId === sessionId);
    for (const r of affected) r.stopsPending++;
    try {
      const out = await this.cli(this.sessionCmd('stop', this.accountOf(sessionId, account), sessionId));
      for (const r of affected) r.stopConfirmed = true;
      void this.enforceStop(sessionId, affected);
      return out;
    } finally {
      for (const r of affected) r.stopsPending--;
      this.stopEpoch++;
      this.sessionStopEpoch.set(sessionId, this.stopEpoch);
    }
  }

  /**
   * Stop one of this bridge's runs. With a session id it is a session Stop. Before Aside announced
   * the id the run's CLI child is killed (SIGTERM, SIGKILL after a grace) and an id that still
   * arrives is stopped at once. An unknown or finished run has nothing left to stop.
   */
  async stopRun(runId: string): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) return;
    if (run.sessionId) {
      await this.stop(run.sessionId);
      return;
    }
    // Already exited on its own: its outcome stands.
    if (!run.alive) return;
    run.cancelRequested = true;
    const child = run.child;
    child.kill('SIGTERM');
    const killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
    killTimer.unref();
    child.once('exit', () => clearTimeout(killTimer));
  }

  /**
   * Aside ignores a Stop that lands before the session's turn has started (B-056), so the run
   * would later complete. While a stopped run is still alive (at most STOP_WATCH_MS), a session
   * seen running again is stopped again.
   */
  private async enforceStop(sessionId: string, runs: Run[]): Promise<void> {
    const until = Date.now() + STOP_WATCH_MS;
    const alive = () => !this.closed && runs.some((r) => r.alive);
    while (alive() && Date.now() < until) {
      await new Promise((r) => setTimeout(r, STOP_WATCH_POLL_MS).unref());
      if (!alive()) return;
      // The session's own account: the bridge may have moved to another one since the Stop.
      const acc = this.accountOf(sessionId);
      const running = await (acc === this.account ? this.refreshExternalRunningIds() : this.runningIn(acc)).catch(() => [] as string[]);
      if (!alive() || !running.includes(sessionId)) continue;
      await this.cli(this.sessionCmd('stop', this.accountOf(sessionId), sessionId)).catch(() => {});
    }
  }

  /**
   * Human-in-the-loop return: the user solved the CAPTCHA/2FA/payment step on the phone.
   * A live run is steered; a finished one (the agent stopped to ask) is resumed.
   */
  async handback(sessionId: string, note?: string, account?: string | null): Promise<string | null> {
    const prompt = `The user has completed the manual step in the browser${note ? `: ${note}` : ''}. Check the current page state and continue the task.`;
    const running = await this.isSessionRunning(sessionId, account);
    // Re-checked synchronously right before acting: shutdown or another handback's run may have appeared during the lookup.
    if (this.closed) throw new Error('bridge is shutting down');
    if (running || this.isRunning(sessionId)) {
      await this.steer(sessionId, prompt, account);
      return null;
    }
    return this.run({ prompt, sessionId, ...(account !== undefined ? { account } : {}) });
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
    // `aside session list` has no profiles: a filtered list from it would show every profile under the filter.
    if (opts.profileId) throw new Error("Profile filter unavailable: Aside's session database could not be read. Choose All to list sessions.");
    const out = JSON.parse(await this.cli(this.sessionCmd('list', this.account, '--json'))) as { sessions: AgentSessionSummary[] };
    const all = out.sessions.map(({ id, title, status, createdAt, updatedAt }) => ({ id, title, status, createdAt, updatedAt }));
    return { items: all.slice(offset, offset + limit), hasMore: all.length > offset + limit };
  }

  async inspect(sessionId: string, account?: string | null): Promise<{ session: AgentSessionSummary; answer: string | null }> {
    const out = JSON.parse(await this.cli(this.sessionCmd('inspect', this.accountOf(sessionId, account), sessionId, '--json'))) as any;
    const s = out.session ?? out;
    return {
      session: { id: s.id, title: s.title ?? '', status: s.status ?? 'idle', createdAt: s.createdAt ?? '', updatedAt: s.updatedAt ?? '' },
      answer: out.answer ?? null,
    };
  }

  /** Profile and model of a session from state.db, or null if unavailable. */
  sessionMeta(sessionId: string): SessionMeta | null {
    if (this.closed || !this.store.available) return null;
    try {
      const s = this.store.get(sessionId);
      if (!s || (!s.profileId && !s.model)) return null;
      return { ...(s.profileId ? { profileId: s.profileId } : {}), ...(s.model ? { model: s.model } : {}) };
    } catch {
      return null;
    }
  }

  /**
   * A run-scoped `warning` in the run's replayable events, also after its `done`. False when the
   * run is unknown here (its events rolled out of the replay).
   */
  warn(runId: string, text: string): boolean {
    let run: Pick<Run, 'id' | 'sessionId' | 'seq'> | undefined = this.runs.get(runId);
    if (!run) {
      const last = this.history.findLast((e) => e.runId === runId);
      if (!last) return false;
      run = { id: runId, sessionId: last.sessionId, seq: last.seq };
    }
    this.push(run, 'warning', { text });
    return true;
  }

  /** Recent events, for a client that just (re)connected. */
  replay(): AgentEvent[] {
    return [...this.history];
  }

  /** Resolves once every run child and every cancelled CLI child has exited (SIGTERM, SIGKILL after the grace). */
  async shutdown(): Promise<void> {
    // No run starts once closed, so a repeated shutdown has no run child left to signal.
    const first = !this.closed;
    this.closed = true;
    for (const cancel of [...this.fallbackCancels]) cancel();
    // Runs keep going inside Aside even if the CLI dies; we only stop watching them.
    for (const r of first ? this.runs.values() : []) {
      if (!r.alive) continue;
      const child = r.child;
      child.kill('SIGTERM');
      const killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
      killTimer.unref();
      child.once('exit', () => clearTimeout(killTimer));
      this.trackTermination(child);
    }
    this.store.close();
    await Promise.all([...this.terminating]);
  }

  private trackTermination(child: ChildProcess): void {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
    const gone = new Promise<void>((resolve) => {
      // Bounded even if the SIGKILL is never reported.
      const cap = setTimeout(resolve, KILL_GRACE_MS * 2);
      cap.unref();
      child.once('exit', () => {
        clearTimeout(cap);
        resolve();
      });
    });
    this.terminating.add(gone);
    void gone.then(() => this.terminating.delete(gone));
  }

  private applyExternal(ticket: number, ids: string[], startEpoch: number): void {
    if (this.closed || ticket < this.externalAppliedTicket) return;
    this.externalAppliedTicket = ticket;
    this.externalRunningIds = ids;
    this.externalReadEpoch = startEpoch;
    this.externalAt = Date.now();
  }

  private readPendingApprovals(): PendingApproval[] {
    try {
      return this.store.pendingApprovals();
    } catch {
      return [];
    }
  }

  private readStoreStatus(sessionId: string): string | null {
    if (this.closed || !this.store.available) return null;
    try {
      return this.store.status(sessionId);
    } catch {
      return null;
    }
  }

  private push(run: Pick<Run, 'id' | 'sessionId' | 'seq'>, kind: AgentEvent['kind'], extra: Partial<AgentEvent> = {}): void {
    const ev: AgentEvent = { runId: run.id, sessionId: run.sessionId, seq: ++run.seq, ts: Date.now(), kind, ...extra };
    this.history.push(ev);
    while (this.history.length > REPLAY_LIMIT) {
      const oldest = this.history.findIndex((e) => e.kind !== 'started' || !this.runs.has(e.runId));
      if (oldest === -1) break;
      this.history.splice(oldest, 1);
    }
    this.emit('event', ev);
  }

  /**
   * Runs one CLI command. Every command settles as soon as it times out or the agent shuts down,
   * even if the child never closes its stdio; the child gets SIGTERM, then SIGKILL after a grace.
   * `cancellable` commands (running-set lookups) are also ended by `signal` and never keep the process alive.
   */
  private cli(args: string[], timeoutMs = this.cliTimeoutMs, signal?: AbortSignal, cancellable = false): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1', NO_UPDATE_NOTIFIER: '1', CI: '1' } });
      let out = '';
      let err = '';
      let settled = false;
      let killTimer: NodeJS.Timeout | null = null;
      const finish = () => {
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.fallbackCancels.delete(onAbort);
      };
      const cancel = (reason: string) => {
        if (settled) return;
        finish();
        child.kill('SIGTERM');
        killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
        killTimer.unref();
        this.trackTermination(child);
        // Command name only: steer/queue args carry the user's prompt.
        reject(new Error(`aside ${args.slice(0, 2).join(' ')} ${reason}`));
      };
      const onAbort = () => cancel('cancelled');
      const timer = setTimeout(() => cancel('timed out'), timeoutMs);
      this.fallbackCancels.add(onAbort);
      if (cancellable) {
        timer.unref();
        signal?.addEventListener('abort', onAbort, { once: true });
      }
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('exit', () => killTimer && clearTimeout(killTimer));
      child.on('error', (e) => {
        if (settled) return;
        finish();
        reject(e);
      });
      child.on('close', (code) => {
        if (killTimer) clearTimeout(killTimer);
        if (settled) return;
        finish();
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
