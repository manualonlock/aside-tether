import { randomUUID } from 'node:crypto';

interface Entry {
  id: string;
  data: Buffer;
  createdAt: number;
}

const DEFAULT_MAX_ITEMS = 8;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_TTL_MS = 5 * 60_000;

/**
 * Bounded in-memory cache of freshly captured PNGs served at `GET /screenshots/<id>`.
 * Keeps multi-megabyte lossless PNGs off the WebSocket JSON stream.
 */
export class ScreenshotStore {
  private items = new Map<string, Entry>();
  private totalBytes = 0;
  private maxItems: number;
  private maxBytes: number;
  private ttlMs: number;
  private now: () => number;

  constructor(opts: { maxItems?: number; maxBytes?: number; ttlMs?: number; now?: () => number } = {}) {
    this.maxItems = opts.maxItems ?? DEFAULT_MAX_ITEMS;
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.now = opts.now ?? Date.now;
  }

  put(data: Buffer): string {
    this.prune();
    const id = randomUUID();
    this.items.set(id, { id, data, createdAt: this.now() });
    this.totalBytes += data.length;
    this.evict();
    return id;
  }

  get(id: string): Buffer | null {
    this.prune();
    const entry = this.items.get(id);
    return entry ? entry.data : null;
  }

  clear(): void {
    this.items.clear();
    this.totalBytes = 0;
  }

  private prune(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [id, entry] of this.items) {
      if (entry.createdAt <= cutoff) {
        this.items.delete(id);
        this.totalBytes -= entry.data.length;
      }
    }
  }

  private evict(): void {
    while (this.items.size > 1 && (this.items.size > this.maxItems || this.totalBytes > this.maxBytes)) {
      const oldest = this.items.keys().next().value;
      if (!oldest) break;
      const entry = this.items.get(oldest)!;
      this.items.delete(oldest);
      this.totalBytes -= entry.data.length;
    }
  }
}
