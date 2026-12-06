/**
 * JPEG frames in, H.264 access units out, through one ffmpeg (libx264) process per "epoch".
 *
 *   JPEG ─ mpjpeg on stdin ─► ffmpeg ─ RTP on loopback UDP ─► depacketize ─► Annex B access unit
 *
 * Measured in the M4a spike (docs/WEBRTC-PLAN.md):
 *  - `mpjpeg` with a Content-Length per part lets ffmpeg take a frame without waiting for the next
 *    one; `image2pipe` adds 2 frames of latency. Never pass `-fflags nobuffer`: with it ffmpeg 8
 *    holds every frame until the next one arrives (+1 frame).
 *  - Input and output stay 1:1 (`-fps_mode passthrough`, no B-frames), so a FIFO maps each output
 *    frame back to the capture it came from.
 *  - RTP's marker bit ends an access unit, so it goes out the moment ffmpeg has written it.
 *  - A new process starts with SPS/PPS and an IDR in 60-120 ms. That is how a keyframe is made on
 *    demand: a new size, a new viewer, or a viewer that had to drop a frame restarts the encoder.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createSocket, type Socket } from 'node:dgram';

export interface Size {
  width: number;
  height: number;
}

export interface EncodedUnit<M> {
  /** One Annex B access unit (start-code prefixed NAL units). */
  data: Buffer;
  /** IDR: SPS/PPS are in front, a decoder can start here. */
  key: boolean;
  /** First unit of a new ffmpeg process: nothing after it refers to anything before it. */
  epochStart: boolean;
  epoch: number;
  /** Pixel size of the encoded picture (the JPEG's, rounded down to even). */
  size: Size;
  /** What the caller passed to `push` with the JPEG this unit encodes. */
  meta: M;
}

/** What the hub needs from an encoder; tests substitute a fake. */
export interface FrameEncoder<M> {
  /** Encode one JPEG. Latest-wins: a frame that finds the encoder full replaces the waiting one. */
  push(jpeg: Buffer, meta: M): void;
  /** Make the next pushed frame a keyframe. `throttled`: at most one such restart per `minKeyGapMs`. */
  requestKeyframe(throttled?: boolean, reason?: string): void;
  /** Kill ffmpeg (if any); resolves when it has exited. The next push starts a new one. */
  stop(): Promise<void>;
  readonly running: boolean;
  /**
   * ffmpeg failed to start (or died) several times in a row and no unit has come out since: the
   * caller should get its viewers a picture some other way until it works again.
   */
  readonly failing?: boolean;
  /** Frames pushed that have not come out yet (each will take a slot in every viewer's window). */
  readonly inside: number;
}

export interface H264EncoderOptions<M> {
  onUnit: (unit: EncodedUnit<M>) => void;
  ffmpeg?: string;
  crf?: number;
  maxKbps?: number;
  gop?: number;
  /** Shortest gap between throttled keyframe restarts (a viewer that keeps dropping frames). */
  minKeyGapMs?: number;
  /** Frames in flight and nothing out of ffmpeg for this long: it hung, and counts as a failed one (B-079). */
  stallMs?: number;
  log?: (msg: string) => void;
  /** `failing` changed (see `FrameEncoder.failing`). */
  onFailing?: (failing: boolean) => void;
}

/** Frames ffmpeg may hold that have not come out yet. */
const MAX_INSIDE = 2;
/** Failed starts in a row before `failing` is set. */
const FAILS_BEFORE_FAILING = 3;
/** Wait before the next start after `n` failures in a row: the first retry is at once, then 0.5 s doubling to 10 s. */
function retryDelayMs(n: number): number {
  return n <= 1 ? 0 : Math.min(10_000, 500 * 2 ** (n - 2));
}

/** True when `bin` runs and has libx264. */
export function ffmpegHasH264(bin = 'ffmpeg'): boolean {
  try {
    const r = spawnSync(bin, ['-hide_banner', '-h', 'encoder=libx264'], { encoding: 'utf8', timeout: 5000 });
    return r.status === 0 && /Encoder libx264/.test(r.stdout);
  } catch {
    return false;
  }
}

export class H264Encoder<M> implements FrameEncoder<M> {
  private opts: Required<Omit<H264EncoderOptions<M>, 'onUnit' | 'log' | 'onFailing'>> & Pick<H264EncoderOptions<M>, 'onUnit' | 'log' | 'onFailing'>;
  private epoch: Epoch<M> | null = null;
  /** ffmpeg processes in a row that died before a unit came out of them; and when the next may start. */
  private failures = 0;
  private retryAt = 0;
  private failingNow = false;
  private epochSeq = 0;
  private lastRestartAt = 0;
  private keyWanted: 'now' | 'throttled' | null = null;
  private keyReason = 'start';
  private waiting: { jpeg: Buffer; meta: M } | null = null;
  private stopping: Promise<void>[] = [];
  /** Frames replaced before they reached ffmpeg (latest-wins). */
  dropped = 0;

  constructor(opts: H264EncoderOptions<M>) {
    this.opts = { ffmpeg: 'ffmpeg', crf: 26, maxKbps: 3000, gop: 60, minKeyGapMs: 1000, stallMs: 3000, ...opts };
  }

  get running(): boolean {
    return this.epoch !== null;
  }

  get failing(): boolean {
    return this.failingNow;
  }

  get inside(): number {
    return (this.epoch?.inside ?? 0) + (this.waiting ? 1 : 0);
  }

  /** ffmpeg's pid while it runs (tests check it is gone after `stop`). */
  get pid(): number | undefined {
    return this.epoch?.pid;
  }

  get epochNumber(): number {
    return this.epoch?.n ?? 0;
  }

  push(jpeg: Buffer, meta: M): void {
    const raw = jpegSize(jpeg);
    if (!raw) return;
    const size = { width: raw.width & ~1, height: raw.height & ~1 };
    const now = Date.now();
    const e = this.epoch;
    // ffmpeg died: the next one starts after a pause, not on every frame (this frame is dropped).
    if (e?.dead && now < this.retryAt) {
      this.waiting = null;
      return;
    }
    const restart =
      !e ||
      e.dead ||
      e.size.width !== size.width ||
      e.size.height !== size.height ||
      this.keyWanted === 'now' ||
      (this.keyWanted === 'throttled' && now - this.lastRestartAt >= this.opts.minKeyGapMs);
    if (restart) {
      const why = !e ? 'start' : e.dead ? 'encoder died' : e.size.width !== size.width || e.size.height !== size.height ? 'new size' : this.keyReason;
      this.restart(size, now, why);
      this.waiting = null;
    }
    const cur = this.epoch!;
    if (cur.inside < MAX_INSIDE) return cur.write(jpeg, meta);
    if (this.waiting) this.dropped++;
    this.waiting = { jpeg, meta };
  }

  requestKeyframe(throttled = false, reason = 'keyframe requested'): void {
    if (!this.epoch) return; // the next push starts a fresh epoch anyway
    if (this.keyWanted === 'now') return;
    this.keyWanted = throttled ? 'throttled' : 'now';
    this.keyReason = reason;
  }

  async stop(): Promise<void> {
    this.waiting = null;
    this.keyWanted = null;
    const e = this.epoch;
    this.epoch = null;
    if (e) this.stopping.push(e.stop());
    const all = this.stopping;
    this.stopping = [];
    await Promise.all(all);
  }

  private restart(size: Size, now: number, why: string): void {
    const old = this.epoch;
    if (old) this.stopping.push(old.stop());
    this.keyWanted = null;
    this.lastRestartAt = now;
    const e = new Epoch<M>(++this.epochSeq, size, this.opts, (unit) => {
      if (this.epoch !== e) return;
      if (this.failures) this.recovered();
      this.opts.onUnit(unit);
      // A slot inside ffmpeg is free again: the waiting frame goes in (it may restart the encoder).
      const w = this.waiting;
      if (w && this.epoch === e && e.inside < MAX_INSIDE) {
        this.waiting = null;
        this.push(w.jpeg, w.meta);
      }
    });
    e.onBroken = (why) => {
      if (this.epoch !== e) return;
      // Dead: ffmpeg did not start, exited or hung (not a lost RTP packet, which only needs a keyframe).
      if (e.dead) {
        // A frame waiting for a slot in the dead ffmpeg is gone with it: nothing is in flight now.
        this.waiting = null;
        this.failures++;
        const wait = retryDelayMs(this.failures);
        this.retryAt = Date.now() + wait;
        if (wait) why += ` (${this.failures} in a row, next try in ${wait / 1000} s)`;
        if (this.failures >= FAILS_BEFORE_FAILING && !this.failingNow) {
          this.failingNow = true;
          this.opts.log?.(`h264: the encoder keeps failing; H.264 viewers get JPEG until it starts again`);
          this.opts.onFailing?.(true);
        }
      }
      this.opts.log?.(`h264: ${why}; restarting the encoder`);
      this.keyWanted = 'now';
      this.keyReason = why;
    };
    this.epoch = e;
    this.opts.log?.(`h264: encoder epoch ${e.n} at ${size.width}x${size.height} (${why})`);
  }

  /** A unit came out: ffmpeg works (again). */
  private recovered(): void {
    this.failures = 0;
    this.retryAt = 0;
    if (!this.failingNow) return;
    this.failingNow = false;
    this.opts.log?.('h264: the encoder works again');
    this.opts.onFailing?.(false);
  }
}

/** One ffmpeg process at one size; starts with an IDR. */
class Epoch<M> {
  readonly n: number;
  readonly size: Size;
  dead = false;
  onBroken: (why: string) => void = () => {};
  private proc: ChildProcess | null = null;
  private sock: Socket;
  private beforeSpawn: Buffer[] = [];
  private fifo: M[] = [];
  private unitCount = 0;
  private depack = new Depacketizer();
  private lastTs: number | null = null;
  private corrupt = false;
  /** A frame whose RTP packets are arriving: out of the FIFO, not yet emitted. */
  private assembling = false;
  private curMeta: M | undefined;
  private exited: Promise<void> | null = null;
  /** Armed while frames are in flight; nothing out of ffmpeg until it fires means it hung (B-079). */
  private stall: ReturnType<typeof setTimeout> | null = null;
  private emit: (unit: EncodedUnit<M>) => void;
  private opts: Required<Omit<H264EncoderOptions<M>, 'onUnit' | 'log' | 'onFailing'>> & Pick<H264EncoderOptions<M>, 'log'>;

  constructor(n: number, size: Size, opts: Epoch<M>['opts'], emit: (unit: EncodedUnit<M>) => void) {
    this.n = n;
    this.size = size;
    this.opts = opts;
    this.emit = emit;
    this.sock = createSocket('udp4');
    this.sock.on('message', (msg) => this.onRtp(msg));
    this.sock.on('error', (err) => this.fail(`rtp socket: ${err.message}`));
    this.sock.bind(0, '127.0.0.1', () => {
      if (this.dead) return;
      try {
        this.sock.setRecvBufferSize(4 * 1024 * 1024);
      } catch {
        /* the OS default (~768 KB on macOS) still holds a few keyframes */
      }
      this.spawn(this.sock.address().port);
    });
  }

  get pid(): number | undefined {
    return this.proc?.pid;
  }

  /** Frames written that have not come out yet (also the one being reassembled). */
  get inside(): number {
    return this.fifo.length + (this.assembling ? 1 : 0);
  }

  write(jpeg: Buffer, meta: M): void {
    if (this.dead) return;
    this.fifo.push(meta);
    // Counted from the oldest frame still unanswered: more frames going in do not push the deadline back.
    if (!this.stall) this.watch();
    const part = Buffer.concat([Buffer.from(`--ffmpeg\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`), jpeg, Buffer.from('\r\n')]);
    if (this.proc) this.proc.stdin!.write(part);
    else this.beforeSpawn.push(part);
  }

  stop(): Promise<void> {
    this.dead = true;
    this.unwatch();
    this.fifo = [];
    this.assembling = false;
    this.beforeSpawn = [];
    try {
      this.sock.close();
    } catch {
      /* already closed */
    }
    const p = this.proc;
    if (!p) return Promise.resolve();
    this.exited ??= new Promise<void>((resolve) => {
      // No pid: the spawn failed (ENOENT) and there is no process to wait for.
      if (p.pid === undefined || p.exitCode !== null || p.signalCode !== null) return resolve();
      p.once('exit', () => resolve());
      p.once('error', () => resolve());
      p.stdin?.end();
      p.kill('SIGKILL');
    });
    return this.exited;
  }

  private spawn(port: number): void {
    const { crf, maxKbps, gop } = this.opts;
    const p = spawn(
      this.opts.ffmpeg,
      [
        '-hide_banner', '-loglevel', 'error', '-nostats', '-nostdin',
        // No '-fflags nobuffer' (see the header comment).
        '-flags', 'low_delay', '-probesize', '32', '-analyzeduration', '0',
        '-f', 'mpjpeg', '-i', 'pipe:0', '-an',
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-profile:v', 'baseline', '-level:v', '4.0',
        '-crf', String(crf), '-maxrate', `${maxKbps}k`, '-bufsize', `${Math.round(maxKbps / 2)}k`,
        '-g', String(gop), '-bf', '0', '-x264-params', 'repeat-headers=1',
        '-fps_mode', 'passthrough', '-flush_packets', '1',
        '-f', 'rtp', '-payload_type', '96', `rtp://127.0.0.1:${port}?pkt_size=1200`,
      ],
      { stdio: ['pipe', 'ignore', 'pipe'] },
    );
    this.proc = p;
    p.stdin!.on('error', () => {});
    p.stderr!.on('data', (d) => this.opts.log?.(`ffmpeg[${this.n}] ${String(d).trim()}`));
    p.on('error', (err) => this.fail(`ffmpeg: ${err.message}`));
    p.on('exit', (code, signal) => {
      if (!this.dead) this.fail(`ffmpeg exited (${signal ?? code})`);
    });
    for (const part of this.beforeSpawn) p.stdin!.write(part);
    this.beforeSpawn = [];
  }

  /**
   * A frame went in or something came out: ffmpeg must answer within `stallMs` while frames are in
   * flight. One that takes frames and never answers without exiting is killed like a dead one, so the
   * encoder restarts with the same backoff (and `failing`) instead of freezing the picture (B-079).
   * Nothing in flight (a page that stopped changing) arms nothing.
   */
  private watch(): void {
    this.unwatch();
    if (this.dead || this.inside === 0) return;
    this.stall = setTimeout(() => {
      this.stall = null;
      if (this.inside > 0) this.fail(`ffmpeg stopped answering (nothing out in ${this.opts.stallMs / 1000} s)`);
    }, this.opts.stallMs);
    this.stall.unref?.();
  }

  private unwatch(): void {
    if (this.stall) clearTimeout(this.stall);
    this.stall = null;
  }

  private fail(why: string): void {
    if (this.dead) return;
    void this.stop();
    this.onBroken(why);
  }

  private onRtp(msg: Buffer): void {
    if (this.dead) return;
    const pkt = parseRtp(msg);
    if (!pkt || pkt.payloadType !== 96) return;
    if (pkt.timestamp !== this.lastTs) {
      // A new frame: ffmpeg emits them in input order, one per input.
      this.lastTs = pkt.timestamp;
      this.curMeta = this.fifo.shift();
      this.assembling = true;
    }
    if (pkt.marker) this.assembling = false;
    this.watch();
    const r = this.depack.push(pkt);
    if (r === 'lost' && !this.corrupt) {
      // Every later frame refers to the one that is incomplete now: nothing more of this epoch
      // goes out, and the next frame starts a new one with an IDR.
      this.corrupt = true;
      this.onBroken('RTP packet lost');
    }
    if (!r || r === 'lost' || this.corrupt || this.curMeta === undefined) return;
    this.emit({ data: r.data, key: r.key, epochStart: this.unitCount++ === 0, epoch: this.n, size: this.size, meta: this.curMeta });
  }
}

// ---------------------------------------------------------------- RTP -> Annex B

export interface RtpPacket {
  payloadType: number;
  marker: boolean;
  seq: number;
  timestamp: number;
  payload: Buffer;
}

export function parseRtp(b: Buffer): RtpPacket | null {
  if (b.length < 12 || b[0]! >> 6 !== 2) return null;
  const cc = b[0]! & 0x0f;
  let off = 12 + cc * 4;
  if (b[0]! & 0x10) {
    if (b.length < off + 4) return null;
    off += 4 + b.readUInt16BE(off + 2) * 4;
  }
  let end = b.length;
  if (b[0]! & 0x20) end -= b[end - 1]!;
  if (off > end) return null;
  return { payloadType: b[1]! & 0x7f, marker: (b[1]! & 0x80) !== 0, seq: b.readUInt16BE(2), timestamp: b.readUInt32BE(4), payload: b.subarray(off, end) };
}

const START_CODE = Buffer.from([0, 0, 0, 1]);

/**
 * Reassembles H.264 RTP payloads (RFC 6184 packetization mode 1: single NAL, STAP-A, FU-A) into
 * Annex B access units; the marker bit ends one. A sequence gap drops the unit in progress.
 */
export class Depacketizer {
  private parts: Buffer[] = [];
  private key = false;
  private broken = false;
  private nextSeq: number | null = null;

  /** A complete access unit, `'lost'` when a packet was missing, or null while one is in progress. */
  push(pkt: RtpPacket): { data: Buffer; key: boolean } | 'lost' | null {
    let lost = false;
    if (this.nextSeq !== null && pkt.seq !== this.nextSeq) lost = true;
    this.nextSeq = (pkt.seq + 1) & 0xffff;
    if (lost) {
      this.parts = [];
      this.key = false;
      this.broken = !pkt.marker;
      return 'lost';
    }
    if (!this.broken) this.add(pkt.payload);
    if (!pkt.marker) return null;
    const out = this.broken || !this.parts.length ? null : { data: Buffer.concat(this.parts), key: this.key };
    this.parts = [];
    this.key = false;
    this.broken = false;
    return out;
  }

  private add(pl: Buffer): void {
    if (!pl.length) return;
    const type = pl[0]! & 0x1f;
    if (type >= 1 && type <= 23) {
      this.nal(pl);
    } else if (type === 24) {
      for (let i = 1; i + 2 <= pl.length; ) {
        const n = pl.readUInt16BE(i);
        this.nal(pl.subarray(i + 2, i + 2 + n));
        i += 2 + n;
      }
    } else if (type === 28 && pl.length >= 2) {
      const fu = pl[1]!;
      if (fu & 0x80) {
        this.parts.push(START_CODE, Buffer.from([(pl[0]! & 0xe0) | (fu & 0x1f)]));
        if ((fu & 0x1f) === 5) this.key = true;
      }
      this.parts.push(pl.subarray(2));
    }
  }

  private nal(n: Buffer): void {
    if (!n.length) return;
    this.parts.push(START_CODE, n);
    if ((n[0]! & 0x1f) === 5) this.key = true;
  }
}

/** Pixel size from the JPEG SOF marker. */
export function jpegSize(b: Buffer): Size | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1]!;
    if (m === 0xff) {
      i++;
      continue;
    }
    const len = b.readUInt16BE(i + 2);
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return null;
}
