import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { HistoryImage, HistoryTurn } from '@aside-tether/protocol';

const SESSION_ID = /^[A-Za-z0-9_-]{6,64}$/;
const FILE_NAME = /^[A-Za-z0-9._-]{1,200}$/;
const MEDIA_DIRS = ['tmp', 'artifacts'] as const;
const MAX_MEDIA_BYTES = 15 * 1024 * 1024;

interface Row {
  role: string;
  timestamp?: number;
  event?: string;
  content?: unknown;
  attachments?: { type?: string; name?: string; url?: string }[];
}

/**
 * Reads a session's transcript from `<asideHome>/sessions/<date>_<id>/messages.jsonl` (read-only,
 * Aside-internal format) and groups it into turns: the user's message, the agent's progress
 * notes, the number of tool steps, the final answer, and images the agent saved meanwhile.
 *
 * Images are the session's own files in `tmp/` and `artifacts/` (screenshots, `display()` output),
 * assigned to the turn whose time window contains the file's mtime.
 */
export class SessionHistory {
  private root: string;
  private cache = new Map<string, { key: string; turns: HistoryTurn[] }>();
  private bayside: BaysideLog;
  private stateTurns: StateTurns;

  /** `log` gets each distinct bayside.sqlite (or state.db) read error once. */
  constructor(asideHome: string, log: (m: string) => void = () => {}) {
    this.root = join(asideHome, 'sessions');
    this.bayside = new BaysideLog(asideHome, log);
    this.stateTurns = new StateTurns(asideHome, log);
  }

  close(): void {
    this.bayside.close();
    this.stateTurns.close();
  }

  /** Newest-last page of turns. `before` is a turn index from a previous page (exclusive). */
  page(sessionId: string, opts: { before?: number; limit?: number }): { turns: HistoryTurn[]; hasMore: boolean } {
    const turns = this.turns(sessionId);
    const end = Math.max(0, Math.min(turns.length, opts.before ?? turns.length));
    const limit = Math.min(50, Math.max(1, opts.limit ?? 8));
    const start = Math.max(0, end - limit);
    return { turns: turns.slice(start, end), hasMore: start > 0 };
  }

  /** Absolute path of a session media file, or null if it is not a readable image of that session. */
  mediaPath(sessionId: string, dir: string, name: string): { path: string; mime: string } | null {
    if (!(MEDIA_DIRS as readonly string[]).includes(dir) || !FILE_NAME.test(name)) return null;
    const sdir = this.sessionDir(sessionId);
    if (!sdir) return null;
    const path = join(sdir, dir, name);
    if (!existsSync(path)) return null;
    const st = statSync(path);
    if (!st.isFile() || st.size > MAX_MEDIA_BYTES) return null;
    const mime = sniffImage(path);
    return mime ? { path, mime } : null;
  }

  private turns(sessionId: string): HistoryTurn[] {
    const dir = this.sessionDir(sessionId);
    const file = dir ? join(dir, 'messages.jsonl') : null;
    // Aside 2.26.1206 moved transcripts from messages.jsonl into bayside.sqlite (an event log).
    if (!file || !existsSync(file)) return this.baysideTurns(sessionId, dir);
    const key = this.cacheKey(file, dir!);
    const cached = this.cache.get(sessionId);
    if (cached && cached.key === key) return cached.turns;
    const rows = readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as Row];
        } catch {
          return [];
        }
      });
    const turns = groupTurns(rows);
    attachImages(turns, this.listImages(sessionId, dir!));
    this.remember(sessionId, key, turns);
    return turns;
  }

  private baysideTurns(sessionId: string, dir: string | null): HistoryTurn[] {
    const version = this.bayside.version(sessionId);
    // Not in the event log either (Aside's own routine runs): only state.db's turn records are left (B-102).
    if (version === null) return this.stateTurnsOf(sessionId, dir);
    const key = `db:${version}:${dir ? this.mediaKey(dir) : ''}`;
    const cached = this.cache.get(sessionId);
    if (cached && cached.key === key) return cached.turns;
    // A read error (schema drift, a locked db) fails the request, so the phone offers Retry instead of
    // showing an empty session; a failing side table only loses tab cards (see BaysideLog.rows).
    // The version lookup above throws the same way.
    const { rows, complete } = this.bayside.rows(sessionId);
    const turns = groupTurns(rows);
    if (dir) attachImages(turns, this.listImages(sessionId, dir));
    // A read that lost a side table is not remembered: a finished session keeps its key, so the next read retries.
    if (complete) this.remember(sessionId, key, turns);
    return turns;
  }

  private stateTurnsOf(sessionId: string, dir: string | null): HistoryTurn[] {
    const rows = this.stateTurns.rows(sessionId);
    if (!rows.length) return [];
    const turns = groupTurns(rows);
    if (dir) attachImages(turns, this.listImages(sessionId, dir));
    return turns;
  }

  private remember(sessionId: string, key: string, turns: HistoryTurn[]): void {
    this.cache.set(sessionId, { key, turns });
    if (this.cache.size > 20) this.cache.delete(this.cache.keys().next().value!);
  }

  private cacheKey(file: string, dir: string): string {
    const st = statSync(file);
    return `${st.mtimeMs}:${st.size}:${this.mediaKey(dir)}`;
  }

  private mediaKey(dir: string): string {
    const parts: number[] = [];
    for (const sub of MEDIA_DIRS) {
      const d = join(dir, sub);
      try {
        const dst = statSync(d);
        let count = 0;
        let maxMtime = 0;
        let sumSize = 0;
        for (const name of readdirSync(d)) {
          if (!FILE_NAME.test(name)) continue;
          try {
            const fst = statSync(join(d, name));
            if (!fst.isFile()) continue;
            count++;
            if (fst.mtimeMs > maxMtime) maxMtime = fst.mtimeMs;
            sumSize += fst.size;
          } catch {}
        }
        parts.push(dst.mtimeMs, count, maxMtime, sumSize);
      } catch {
        parts.push(0);
      }
    }
    return parts.join(':');
  }

  /** The session's folder (Aside's working folder for it), or null when it does not exist (yet). */
  sessionDir(sessionId: string): string | null {
    if (!SESSION_ID.test(sessionId) || !existsSync(this.root)) return null;
    const name = readdirSync(this.root).find((d) => d.endsWith(`_${sessionId}`));
    return name ? join(this.root, name) : null;
  }

  private listImages(sessionId: string, sdir: string): (HistoryImage & { mtime: number })[] {
    const out: (HistoryImage & { mtime: number })[] = [];
    for (const dir of MEDIA_DIRS) {
      const d = join(sdir, dir);
      let entries: string[];
      try {
        entries = readdirSync(d);
      } catch {
        continue;
      }
      for (const name of entries) {
        if (!FILE_NAME.test(name)) continue;
        const p = join(d, name);
        try {
          const st = statSync(p);
          if (!st.isFile() || st.size > MAX_MEDIA_BYTES || !sniffImage(p)) continue;
          out.push({ path: `${sessionId}/${dir}/${name}`, name, mtime: st.mtimeMs });
        } catch {
          // Entry vanished mid-scan or is a dangling symlink — skip.
        }
      }
    }
    return out.sort((a, b) => a.mtime - b.mtime);
  }
}

/**
 * Aside's transcript event log (`bayside.sqlite`, Aside 2.26.1206+), read-only. Per session:
 * `bayside_events` (input, turnStart, message, turnEnd, …) and `bayside_turns.view`, which keeps the
 * user message's metadata (attached tabs and files) that the input event lacks.
 */
class BaysideLog {
  private path: string;
  private db: DatabaseSync | null = null;
  private closed = false;
  private logged = new Set<string>();
  private log: (m: string) => void;

  constructor(asideHome: string, log: (m: string) => void) {
    this.path = join(asideHome, 'bayside.sqlite');
    this.log = log;
  }

  private logOnce(m: string): void {
    if (this.logged.has(m)) return;
    this.logged.add(m);
    this.log(m);
  }

  /**
   * Changes whenever the session's log grows; null when there is no db or the session has no log.
   * Throws when the db cannot be opened or queried (locked, corrupt, drifted), so the phone offers Retry.
   */
  version(sessionId: string): string | null {
    if (this.closed || !existsSync(this.path)) return null;
    try {
      const r = this.open().prepare('SELECT last_seq FROM bayside_sessions WHERE session = ?').get(sessionId) as { last_seq: number } | undefined;
      return r ? String(r.last_seq) : null;
    } catch (e) {
      const msg = `history: bayside.sqlite bayside_sessions: ${(e as Error).message}`;
      this.logOnce(msg);
      this.close(false); // reopen next time (a lock or a replaced file)
      throw new Error(`could not read the transcript (${msg})`);
    }
  }

  /**
   * The session's transcript rows; throws when its events cannot be read. `complete` is false when a
   * side table (tab-card metadata) could not be read, so the result should not be cached.
   */
  rows(sessionId: string): { rows: Row[]; complete: boolean } {
    let events: BaysideEvent[];
    try {
      events = this.open().prepare('SELECT seq, at, kind, body FROM bayside_events WHERE session = ? ORDER BY seq').all(sessionId) as unknown as BaysideEvent[];
    } catch (e) {
      const msg = `history: bayside.sqlite bayside_events: ${(e as Error).message}`;
      this.logOnce(msg);
      this.close(false); // reopen next time (a lock or a replaced file)
      throw new Error(`could not read the transcript (${msg})`);
    }
    const meta = new Map<string, Row[]>();
    let views: { turn_id: string; view: string | null }[] = [];
    let complete = true;
    try {
      views = this.open().prepare('SELECT turn_id, view FROM bayside_turns WHERE session = ?').all(sessionId) as unknown as typeof views;
    } catch (e) {
      // Metadata only: without it the transcript loses its tab cards, not its turns.
      this.logOnce(`history: bayside.sqlite bayside_turns: ${(e as Error).message}`);
      complete = false;
    }
    for (const t of views) {
      try {
        const view = JSON.parse(t.view ?? 'null') as { turns?: { id?: string; input?: Row[] }[] } | null;
        for (const v of view?.turns ?? []) {
          const m = (v.input ?? []).filter((r) => r?.role === 'user-message-metadata');
          if (v.id && m.length) meta.set(v.id, m);
        }
      } catch {
        /* a bad view only loses its tab cards */
      }
    }
    return { rows: eventsToRows(events, meta), complete };
  }

  close(forGood = true): void {
    if (forGood) this.closed = true;
    try {
      this.db?.close();
    } catch {}
    this.db = null;
  }

  private open(): DatabaseSync {
    if (this.closed) throw new Error('closed');
    return (this.db ??= new DatabaseSync(this.path, { readOnly: true }));
  }
}

/**
 * Aside's per-turn records in `state.db` (`session_turns`): the turn's input messages and its final
 * answer. Some sessions have nothing else: Aside's own routine runs write no messages.jsonl and no
 * bayside.sqlite events (B-102). Read-only; a missing db or one without `session_turns` leaves the session
 * empty, while a failed read (locked, corrupt) throws so the phone offers Retry.
 */
class StateTurns {
  private path: string;
  private db: DatabaseSync | null = null;
  private closed = false;
  private logged = new Set<string>();
  private log: (m: string) => void;

  constructor(asideHome: string, log: (m: string) => void) {
    this.path = join(asideHome, 'state.db');
    this.log = log;
  }

  /** Transcript rows for `groupTurns`: per turn a lifecycle start, its input, then `final-started` and the answer. */
  rows(sessionId: string): Row[] {
    if (this.closed || !existsSync(this.path)) return [];
    let records: { user_message: string; final_assistant_message: string | null; started_at: number }[];
    try {
      this.db ??= new DatabaseSync(this.path, { readOnly: true });
      records = this.db
        .prepare('SELECT user_message, final_assistant_message, started_at FROM session_turns WHERE session_id = ? ORDER BY started_at, id')
        .all(sessionId) as unknown as typeof records;
    } catch (e) {
      const err = (e as Error).message;
      // A state.db of another schema has no turn records: the session simply has none.
      if (/no such table:\s*session_turns\b/i.test(err)) return [];
      const msg = `history: state.db session_turns: ${err}`;
      if (!this.logged.has(msg)) {
        this.logged.add(msg);
        this.log(msg);
      }
      try {
        this.db?.close();
      } catch {}
      this.db = null; // reopen next time (a lock or a replaced file)
      // Fails the request so the phone offers Retry instead of showing an empty session (B-102).
      throw new Error(`could not read the transcript (${msg})`);
    }
    const rows: Row[] = [];
    for (const r of records) {
      const started = Number(r.started_at);
      rows.push({ role: 'turn-lifecycle', event: 'started', timestamp: started > 1e12 ? started : started * 1000 });
      rows.push(...messages(r.user_message));
      const final = messages(r.final_assistant_message);
      if (final.length) rows.push({ role: 'turn-lifecycle', event: 'final-started' }, ...final);
    }
    return rows;
  }

  close(): void {
    this.closed = true;
    try {
      this.db?.close();
    } catch {}
    this.db = null;
  }
}

/** A stored JSON array of transcript messages; anything else is no messages. */
function messages(json: string | null): Row[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((m): m is Row => !!m && typeof m === 'object' && typeof (m as Row).role === 'string') : [];
  } catch {
    return [];
  }
}

interface BaysideEvent {
  seq: number;
  at: number;
  kind: string;
  body: string;
}

/**
 * Turns Aside's event log into the transcript rows `groupTurns` reads. A prompt is logged before its
 * `turnStart`, so it is held until the turn opens (a steer, logged inside the turn, goes straight in).
 * A `done` turn gets the `final-started` marker before its last assistant text, as messages.jsonl had.
 * Exported for tests.
 */
export function eventsToRows(events: BaysideEvent[], meta: Map<string, Row[]> = new Map()): Row[] {
  const rows: Row[] = [];
  let held: Row[] = [];
  let inTurn = false;
  let lastText = -1;
  for (const e of events) {
    let b: { message?: Row; mode?: string; turnId?: string; status?: string };
    try {
      b = JSON.parse(e.body);
    } catch {
      continue;
    }
    if (e.kind === 'input') {
      if (b.message?.role !== 'user') continue; // notices are system messages
      const row = { ...b.message, timestamp: b.message.timestamp ?? e.at };
      if (inTurn && b.mode === 'steer') rows.push(row);
      else held.push(row);
    } else if (e.kind === 'turnStart') {
      rows.push({ role: 'turn-lifecycle', event: 'started', timestamp: held[0]?.timestamp ?? e.at });
      if (b.turnId) rows.push(...(meta.get(b.turnId) ?? []));
      rows.push(...held);
      held = [];
      inTurn = true;
      lastText = -1;
    } else if (e.kind === 'message') {
      const m = b.message;
      if (!m?.role) continue;
      rows.push({ ...m, timestamp: m.timestamp ?? e.at });
      if (m.role === 'assistant' && Array.isArray(m.content) && m.content.some((p) => p?.type === 'text' && typeof p.text === 'string' && p.text.trim())) {
        lastText = rows.length - 1;
      }
    } else if (e.kind === 'turnEnd') {
      if (b.status === 'done' && lastText >= 0) rows.splice(lastText, 0, { role: 'turn-lifecycle', event: 'final-started', timestamp: e.at });
      inTurn = false;
      lastText = -1;
    }
  }
  rows.push(...held); // prompts whose turn never started
  return rows;
}

/** Pure, exported for tests. */
export function groupTurns(rows: Row[]): HistoryTurn[] {
  type Open = HistoryTurn & { final?: boolean; lifecycle?: boolean };
  const turns: Open[] = [];
  // `as` keeps TS from narrowing to null: `open()` reassigns it inside a closure.
  let cur = null as Open | null;
  const open = (ts: number) => {
    cur = { index: turns.length, startedAt: ts, user: null, attachments: [], notes: [], steps: 0, trail: [], answer: null, images: [] };
    turns.push(cur);
    return cur;
  };
  for (const r of rows) {
    const ts = r.timestamp ?? cur?.startedAt ?? 0;
    switch (r.role) {
      case 'turn-lifecycle':
        if (r.event === 'started') open(ts).lifecycle = true;
        else if (r.event === 'final-started' && cur) cur.final = true;
        break;
      case 'user-message-metadata': {
        const t = cur ?? open(ts);
        for (const a of r.attachments ?? []) if (a.type === 'tab' && a.url) t.attachments.push({ title: a.name ?? a.url, url: a.url });
        break;
      }
      case 'user': {
        // Older transcripts have no lifecycle rows: a second user message starts a new turn. In a
        // lifecycle turn it is a steer: the split-off part keeps the lifecycle rule (no note promoted).
        let t = cur ?? open(ts);
        if (t.user !== null) {
          const lifecycle = t.lifecycle;
          t = open(ts);
          if (lifecycle) t.lifecycle = true;
        }
        const text = typeof r.content === 'string' ? r.content : textOf(r.content);
        t.user = text.trim() || null;
        break;
      }
      case 'assistant': {
        const t = cur ?? open(ts);
        for (const p of Array.isArray(r.content) ? r.content : []) {
          if (p?.type === 'toolCall') {
            t.steps++;
            if (t.trail!.length < MAX_TRAIL) t.trail!.push({ kind: 'step', text: stepTitle(p) });
          } else if (p?.type === 'text' && typeof p.text === 'string' && p.text.trim()) {
            if (t.final) t.answer = t.answer ? `${t.answer}\n\n${p.text.trim()}` : p.text.trim();
            else {
              t.notes.push(p.text.trim());
              if (t.trail!.length < MAX_TRAIL) t.trail!.push({ kind: 'note', text: p.text.trim() });
            }
          }
        }
        break;
      }
    }
  }
  // Turns that never reached "final": the last note is the answer only for old-format transcripts (no
  // lifecycle rows). Aside writes `finished` for every ended turn, failed or interrupted ones too, and
  // `final-started` only for turns that succeeded, so a lifecycle turn without it (failed, stopped,
  // still running) keeps its notes as notes: a progress note is not shown as the agent's reply.
  for (const t of turns) {
    if (t.answer === null && t.notes.length && !t.lifecycle) {
      t.answer = t.notes.pop()!;
      // The promoted note is the answer now, not a trail entry.
      const last = t.trail!.findLastIndex((x) => x.kind === 'note');
      if (last >= 0 && t.trail![last]!.text === t.answer) t.trail!.splice(last, 1);
    }
    delete t.final;
    delete t.lifecycle;
  }
  return turns
    .filter((t) => t.user !== null || t.answer !== null)
    .map((t, index) => ({ ...t, index }));
}

function attachImages(turns: HistoryTurn[], images: (HistoryImage & { mtime: number })[]): void {
  if (!turns.length) return;
  for (const img of images) {
    let target = turns[0]!;
    for (const t of turns) if (t.startedAt <= img.mtime) target = t;
    target.images.push({ path: img.path, name: img.name });
  }
}

/** Trail entries kept per turn (a long run still shows its first steps). */
const MAX_TRAIL = 300;

/** A tool call as Aside titles it (`arguments.title`, e.g. "Verify sidebar checkmarks"), else its tool name. */
export function stepTitle(call: { name?: unknown; arguments?: unknown }): string {
  let args = call.arguments;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      args = null;
    }
  }
  const title = args && typeof args === 'object' && typeof (args as { title?: unknown }).title === 'string' ? (args as { title: string }).title.trim() : '';
  const text = title || (typeof call.name === 'string' && call.name.trim()) || 'Step';
  return text.length > 160 ? `${text.slice(0, 159)}…` : text;
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content.map((p) => (p?.type === 'text' && typeof p.text === 'string' ? p.text : '')).join('\n');
}

/** Image MIME from magic bytes; null for anything that is not an image. */
export function sniffImage(path: string): string | null {
  const buf = Buffer.alloc(12);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buf, 0, 12, 0);
  } finally {
    closeSync(fd);
  }
  if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('latin1', 0, 3) === 'GIF') return 'image/gif';
  return null;
}
