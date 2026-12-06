import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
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

  constructor(asideHome: string) {
    this.root = join(asideHome, 'sessions');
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
    if (!dir) return [];
    const file = join(dir, 'messages.jsonl');
    if (!existsSync(file)) return [];
    const key = this.cacheKey(file, dir);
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
    attachImages(turns, this.listImages(sessionId, dir));
    this.cache.set(sessionId, { key, turns });
    if (this.cache.size > 20) this.cache.delete(this.cache.keys().next().value!);
    return turns;
  }

  private cacheKey(file: string, dir: string): string {
    const st = statSync(file);
    const parts: number[] = [st.mtimeMs, st.size];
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

/** Pure, exported for tests. */
export function groupTurns(rows: Row[]): HistoryTurn[] {
  type Open = HistoryTurn & { final?: boolean; lifecycle?: boolean };
  const turns: Open[] = [];
  // `as` keeps TS from narrowing to null: `open()` reassigns it inside a closure.
  let cur = null as Open | null;
  const open = (ts: number) => {
    cur = { index: turns.length, startedAt: ts, user: null, attachments: [], notes: [], steps: 0, answer: null, images: [] };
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
          if (p?.type === 'toolCall') t.steps++;
          else if (p?.type === 'text' && typeof p.text === 'string' && p.text.trim()) {
            if (t.final) t.answer = t.answer ? `${t.answer}\n\n${p.text.trim()}` : p.text.trim();
            else t.notes.push(p.text.trim());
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
    if (t.answer === null && t.notes.length && !t.lifecycle) t.answer = t.notes.pop()!;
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
