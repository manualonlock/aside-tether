import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { QueuedMessage, QueueHold, RunMeta } from '@aside-tether/protocol';

/** Messages one session may have waiting. */
export const MAX_QUEUED = 20;

/** A waiting message with what its send needs. */
export interface QueueItem extends QueuedMessage {
  /** What Aside gets: `text` with its context block (tabs, files). */
  prompt: string;
  meta?: RunMeta;
}

/**
 * Messages waiting for their session's run to end. The bridge keeps them, not Aside: `aside session queue`
 * can neither take a message back nor send it early, so "Send now" and ✕ would be impossible there.
 * Kept in one JSON file (temp file + rename), so a restart loses none; `path: null` is memory only.
 */
export class MessageQueue extends EventEmitter<{ changed: [] }> {
  private items: QueueItem[] = [];
  private path: string | null;
  private log: (m: string) => void;

  constructor(path: string | null, log: (m: string) => void = () => {}) {
    super();
    this.path = path;
    this.log = log;
    if (!path || !existsSync(path)) return;
    try {
      const data = JSON.parse(readFileSync(path, 'utf8')) as { items?: unknown };
      // What happened to the sessions meanwhile is unknown, so nothing goes out until the user says so.
      this.items = (Array.isArray(data.items) ? data.items : []).filter(isItem).map((x) => ({ ...x, held: x.held ?? 'restart' }));
    } catch (e) {
      log(`queue: ${path} could not be read (${(e as Error).message}); starting empty`);
    }
  }

  /** What phones see, in sending order. */
  list(): QueuedMessage[] {
    return this.items.map(({ id, sessionId, text, at, held }) => ({ id, sessionId, text, at, ...(held ? { held } : {}) }));
  }

  count(sessionId: string): number {
    return this.items.filter((x) => x.sessionId === sessionId).length;
  }

  add(m: { sessionId: string; text: string; prompt: string; meta?: RunMeta }): QueueItem {
    const item: QueueItem = { id: randomUUID(), at: Date.now(), ...m };
    this.items.push(item);
    this.changed();
    return item;
  }

  /** Sessions whose first message waits only for the run to end. */
  waiting(): string[] {
    return [...new Set(this.items.map((x) => x.sessionId))].filter((sid) => !this.first(sid)!.held);
  }

  first(sessionId: string): QueueItem | undefined {
    return this.items.find((x) => x.sessionId === sessionId);
  }

  /** Takes a message out to send it, so no second send can find it. `undo` puts it back in its place, held. */
  take(id: string): { item: QueueItem; undo: (held: QueueHold) => void } | null {
    const at = this.items.findIndex((x) => x.id === id);
    if (at === -1) return null;
    const item = this.items[at]!;
    const next = this.items.slice(at + 1).map((x) => x.id);
    this.items.splice(at, 1);
    this.changed();
    return {
      item,
      undo: (held) => {
        // Before the first message that followed it and is still there.
        const before = this.items.findIndex((x) => next.includes(x.id));
        this.items.splice(before === -1 ? this.items.length : before, 0, { ...item, held });
        this.changed();
      },
    };
  }

  remove(id: string): void {
    const left = this.items.filter((x) => x.id !== id);
    if (left.length === this.items.length) return;
    this.items = left;
    this.changed();
  }

  /** The run ended without finishing its work: the session's messages wait for the user. */
  hold(sessionId: string, why: QueueHold): void {
    this.mark(sessionId, (x) => (x.held ? x : { ...x, held: why }));
  }

  /** The user wrote to the session again (or a Stop failed): its messages follow on by themselves again. */
  release(sessionId: string): void {
    this.mark(sessionId, ({ held, ...x }) => x);
  }

  private mark(sessionId: string, f: (x: QueueItem) => QueueItem): void {
    const next = this.items.map((x) => (x.sessionId === sessionId ? f(x) : x));
    if (next.every((x, i) => x.held === this.items[i]!.held)) return;
    this.items = next;
    this.changed();
  }

  private changed(): void {
    try {
      this.save();
    } catch (e) {
      // Still queued in memory: only a restart would lose it.
      this.log(`queue: could not be saved: ${(e as Error).message}`);
    }
    this.emit('changed');
  }

  private save(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, items: this.items }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

function isItem(v: unknown): v is QueueItem {
  const x = v as Partial<QueueItem> | null;
  return !!x && typeof x === 'object' && [x.id, x.sessionId, x.text, x.prompt].every((s) => typeof s === 'string') && typeof x.at === 'number';
}
