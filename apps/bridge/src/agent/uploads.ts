import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { UploadInfo } from '@aside-tether/protocol';

/** Per-file cap. Aside reads big PDFs fine; the phone link is the limit. */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
/** Files per message. */
export const MAX_UPLOADS_PER_MESSAGE = 10;
const MAX_STAGED_BYTES = 500 * 1024 * 1024;
const TTL_MS = 60 * 60_000;
const UPLOAD_ID = /^[0-9a-f-]{36}$/;

export class UploadError extends Error {
  readonly status: number;
  /** On 410: the ids that are gone. */
  readonly ids?: string[];
  constructor(status: number, message: string, ids?: string[]) {
    super(message);
    this.status = status;
    if (ids) this.ids = ids;
  }
}

export interface Staged extends UploadInfo {
  path: string;
  createdAt: number;
}

/** A file put in a session's `attachments/` folder, as the agent should read it. */
export interface Delivered {
  name: string;
  /** Path relative to the session folder (Aside's own layout: `./attachments/<name>`). */
  rel: string;
  /** Absolute path, once the session folder is known. */
  abs?: string;
  size: number;
  mime: string;
}

/**
 * Files the phone uploaded for its next message (`POST /upload`). They wait in a private temp folder
 * until a run, steer or queue names them, then are copied into the session's `attachments/` folder,
 * where Aside's desktop app puts attachments too: the agent's working folder, so reading them needs
 * no permission prompt. Unused files expire after an hour.
 */
export class UploadStore {
  private dir: string | null = null;
  private items = new Map<string, Staged>();
  /** Bytes of uploads still streaming in, so concurrent uploads count against the staging cap too. */
  private inFlight = 0;
  private now: () => number;
  private maxStagedBytes: number;

  constructor(opts: { now?: () => number; maxStagedBytes?: number } = {}) {
    this.now = opts.now ?? Date.now;
    this.maxStagedBytes = opts.maxStagedBytes ?? MAX_STAGED_BYTES;
  }

  /** Streams the body into the staging folder; refuses past `MAX_UPLOAD_BYTES`. */
  async put(name: string, mime: string, body: Readable, declared?: number): Promise<UploadInfo> {
    this.prune();
    const clean = safeFileName(name);
    if (declared !== undefined && declared > MAX_UPLOAD_BYTES) throw new UploadError(413, `file is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
    if (this.stagedBytes() + this.inFlight + (declared ?? 0) > this.maxStagedBytes) throw full();
    const id = randomUUID();
    let size = 0;
    // Bytes this upload holds against the cap: charged chunk by chunk as they arrive, released on any
    // failure, and moved to the staged total in the same synchronous step that stages the file.
    let charged = 0;
    const charge = (n: number) => {
      if (this.stagedBytes() + this.inFlight + n > this.maxStagedBytes) throw full();
      this.inFlight += n;
      charged += n;
    };
    const release = () => {
      this.inFlight -= charged;
      charged = 0;
    };
    const folder = join(this.root(), id);
    mkdirSync(folder, { mode: 0o700 });
    const path = join(folder, clean);
    const out = createWriteStream(path, { mode: 0o600 });
    try {
      await pipeline(
        body,
        async function* (src: AsyncIterable<Buffer>) {
          for await (const chunk of src) {
            size += chunk.length;
            if (size > MAX_UPLOAD_BYTES) throw new UploadError(413, `file is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
            charge(chunk.length);
            yield chunk;
          }
        },
        out,
      );
    } catch (e) {
      release();
      // The pipeline rejects before the destroyed file stream has closed: its pending open would
      // recreate the file while the folder is being removed (ENOTEMPTY in place of the real error).
      if (!out.closed) await new Promise<void>((r) => out.once('close', () => r()));
      rmSync(folder, { recursive: true, force: true });
      throw e;
    }
    release();
    if (size === 0) {
      rmSync(folder, { recursive: true, force: true });
      throw new UploadError(400, 'file is empty');
    }
    const info: UploadInfo = { id, name: clean, size, mime: cleanMime(mime) };
    this.items.set(id, { ...info, path, createdAt: this.now() });
    return info;
  }

  /** Staged uploads for these ids, in order; any unknown id is a client error. */
  resolve(ids: unknown): Staged[] {
    if (ids === undefined) return [];
    if (!Array.isArray(ids) || ids.length > MAX_UPLOADS_PER_MESSAGE || !ids.every((x) => typeof x === 'string' && UPLOAD_ID.test(x))) {
      throw new UploadError(400, `uploads must be at most ${MAX_UPLOADS_PER_MESSAGE} upload ids`);
    }
    this.prune();
    const out: Staged[] = [];
    const gone: string[] = [];
    for (const id of new Set(ids as string[])) {
      const s = this.items.get(id);
      if (!s || !existsSync(s.path)) gone.push(id);
      else out.push(s);
    }
    if (gone.length) throw new UploadError(410, 'an attached file is gone (uploads expire after an hour); attach it again', gone);
    return out;
  }

  /** Names the files will get in `attachments/` (no clash with each other or with what `taken` reports). */
  plan(files: Staged[], taken: (name: string) => boolean = () => false): Delivered[] {
    const used = new Set<string>();
    return files.map((f) => {
      const name = uniqueName(f.name, (n) => used.has(key(n)) || taken(n));
      used.add(key(name));
      return { name, rel: `./attachments/${name}`, size: f.size, mime: f.mime };
    });
  }

  /**
   * Copies the planned files into `<sessionDir>/attachments/`; they stay staged here (see `consume`).
   * A copy never replaces an existing file; on any failure the copies made so far are removed.
   */
  copy(files: Staged[], planned: Delivered[], sessionDir: string): Delivered[] {
    const dest = join(sessionDir, 'attachments');
    mkdirSync(dest, { recursive: true });
    const out: Delivered[] = [];
    try {
      planned.forEach((p, i) => {
        const abs = join(dest, p.name);
        copyFileSync(files[i]!.path, abs, constants.COPYFILE_EXCL);
        out.push({ ...p, abs });
      });
    } catch (e) {
      this.rollback(out);
      throw e;
    }
    return out;
  }

  /**
   * Copies the planned files one by one into `<sessionDir>/attachments/` (they stay staged here). A
   * file that cannot be copied is reported in `failed`; the others are still copied (B-071).
   */
  copyEach(files: Staged[], planned: Delivered[], sessionDir: string): { copied: Delivered[]; failed: { planned: Delivered; staged: Staged; error: Error }[] } {
    const dest = join(sessionDir, 'attachments');
    mkdirSync(dest, { recursive: true });
    const copied: Delivered[] = [];
    const failed: { planned: Delivered; staged: Staged; error: Error }[] = [];
    planned.forEach((p, i) => {
      const abs = join(dest, p.name);
      try {
        copyFileSync(files[i]!.path, abs, constants.COPYFILE_EXCL);
        copied.push({ ...p, abs });
      } catch (e) {
        failed.push({ planned: p, staged: files[i]!, error: e as Error });
      }
    });
    return { copied, failed };
  }

  /** Removes copies `copy` made (the message they were for was not taken). */
  rollback(copies: Delivered[]): void {
    for (const c of copies) if (c.abs) rmSync(c.abs, { force: true });
  }

  /**
   * The message these files were for was taken: forget them here. Every id is retired first; a
   * filesystem error while removing the staged copies is only a cleanup problem and is returned.
   */
  consume(files: Staged[]): Error[] {
    for (const f of files) this.items.delete(f.id);
    const errors: Error[] = [];
    for (const f of files) {
      try {
        rmSync(join(this.root(), f.id), { recursive: true, force: true });
      } catch (e) {
        errors.push(e as Error);
      }
    }
    return errors;
  }

  /** Copies the planned files into `<sessionDir>/attachments/` and forgets them here (cleanup errors are ignored; the hub uses `copy` + `consume` to log them). */
  deliver(files: Staged[], planned: Delivered[], sessionDir: string): Delivered[] {
    const out = this.copy(files, planned, sessionDir);
    this.consume(files);
    return out;
  }

  /** The phone removed a file before sending. */
  drop(id: string): void {
    const s = this.items.get(id);
    if (!s) return;
    this.items.delete(id);
    rmSync(join(this.root(), id), { recursive: true, force: true });
  }

  clear(): void {
    this.items.clear();
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
    this.dir = null;
  }

  private root(): string {
    if (!this.dir || !existsSync(this.dir)) this.dir = mkdtempSync(join(tmpdir(), 'aside-tether-uploads-'));
    return this.dir;
  }

  private stagedBytes(): number {
    let n = 0;
    for (const s of this.items.values()) n += s.size;
    return n;
  }

  private prune(): void {
    const cutoff = this.now() - TTL_MS;
    for (const s of [...this.items.values()]) if (s.createdAt < cutoff) this.drop(s.id);
  }
}

/** A file name safe on macOS and in a prompt: no folders, no control characters, no leading dot. */
export function safeFileName(raw: string): string {
  let n = String(raw ?? '')
    .normalize('NFC')
    .replace(/[\\/]/g, '_')
    .replace(/[\u0000-\u001f\u007f:]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');
  if (!n) n = 'file';
  if (Buffer.byteLength(n) > 200) {
    const ext = extname(n).slice(0, 20);
    let base = n.slice(0, n.length - ext.length);
    while (Buffer.byteLength(base + ext) > 200) base = base.slice(0, -1);
    n = base + ext;
  }
  return n;
}

/**
 * One key per name APFS treats as the same: it compares names normalized and fully case-folded
 * (`ß` = `SS`, `ﬁ` = `FI`, `ς` = `σ`), not only NFC + lower case (B-071). Upper- then lower-casing
 * twice applies the full folds JavaScript has (`ẞ` → `ß` → `SS` → `ss`).
 */
function key(n: string): string {
  return n.normalize('NFC').toUpperCase().toLowerCase().toUpperCase().toLowerCase().normalize('NFC');
}

function uniqueName(name: string, taken: (n: string) => boolean): string {
  if (!taken(name)) return name;
  const ext = extname(name);
  const base = name.slice(0, name.length - ext.length);
  for (let i = 2; ; i++) {
    const n = `${base} (${i})${ext}`;
    if (!taken(n)) return n;
  }
}

function full(): UploadError {
  return new UploadError(507, 'too many uploads waiting; send or remove some first');
}

function cleanMime(m: string): string {
  const v = String(m ?? '').split(';')[0]!.trim().toLowerCase();
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(v) ? v : 'application/octet-stream';
}

/** Name is taken in `<sessionDir>/attachments/` (the file system decides case, like APFS). */
export function takenIn(sessionDir: string): (name: string) => boolean {
  return (name) => existsSync(join(sessionDir, 'attachments', name));
}
