/**
 * H.264 access units (Annex B, one per binary frame) -> WebCodecs VideoDecoder -> VideoFrames.
 * No DOM imports: the decoder and chunk constructors are passed in, so `node --test` runs this.
 *
 * - A decoder can only start at a keyframe: deltas before the first one (or after a failure) are
 *   handed back through `onDrop` so the caller still acks them.
 * - The decoder is (re)configured from the SPS on a keyframe whenever the SPS changes (new size,
 *   new encoder). No `description`: the bitstream stays Annex B.
 * - A decoder error, a configuration the device refuses, or a keyframe without SPS ends H.264
 *   on this sink (`onError`): the caller switches back to JPEG. `revive` allows another try.
 */

export interface DecoderLike {
  readonly state: string;
  configure(config: { codec: string; optimizeForLatency?: boolean }): void;
  decode(chunk: unknown): void;
  close(): void;
}

export interface FrameLike {
  readonly timestamp: number;
  close(): void;
}

export interface H264SinkOptions<M, F extends FrameLike> {
  createDecoder: (init: { output: (frame: F) => void; error: (e: Error) => void }) => DecoderLike;
  createChunk: (init: { type: 'key' | 'delta'; timestamp: number; data: Uint8Array }) => unknown;
  /** A decoded picture; the callee owns `frame` and must close it. */
  onFrame: (frame: F, meta: M) => void;
  /** A unit that will never be shown (waiting for a keyframe, or after a failure): ack it. */
  onDrop: (meta: M) => void;
  onError: (reason: string) => void;
}

export class H264Sink<M, F extends FrameLike = FrameLike> {
  private o: H264SinkOptions<M, F>;
  private dec: DecoderLike | null = null;
  private sps: string | null = null;
  private needKey = true;
  private failed = false;
  private ts = 0;
  private pending = new Map<number, M>();

  constructor(o: H264SinkOptions<M, F>) {
    this.o = o;
  }

  get broken(): boolean {
    return this.failed;
  }

  push(data: Uint8Array, key: boolean, meta: M): void {
    if (this.failed || (!key && this.needKey)) return this.o.onDrop(meta);
    try {
      if (key) this.prepare(data);
      const timestamp = ++this.ts;
      this.pending.set(timestamp, meta);
      this.dec!.decode(this.o.createChunk({ type: key ? 'key' : 'delta', timestamp, data }));
    } catch (e) {
      this.o.onDrop(meta);
      this.fail((e as Error)?.message ?? String(e));
    }
  }

  /** A new stream: wait for its keyframe; outputs still on their way are not shown. */
  reset(): void {
    this.needKey = true;
    this.pending.clear();
  }

  /** The user picked H.264 again after a failure. */
  revive(): void {
    if (!this.failed) return;
    this.failed = false;
    this.needKey = true;
  }

  close(): void {
    this.pending.clear();
    this.closeDecoder();
  }

  private prepare(au: Uint8Array): void {
    const sps = findNal(au, 7);
    if (!this.dec || this.dec.state === 'closed') {
      this.dec = this.o.createDecoder({ output: (f) => this.output(f), error: (e) => this.fail(e?.message ?? 'decoder error') });
      this.sps = null;
    }
    const key = sps ? hex(sps) : this.sps;
    if (key === null) throw new Error('keyframe without SPS');
    if (key !== this.sps || this.dec.state !== 'configured') {
      this.dec.configure({ codec: avcCodec(sps!), optimizeForLatency: true });
      this.sps = key;
    }
    this.needKey = false;
  }

  private output(frame: F): void {
    const meta = this.pending.get(frame.timestamp);
    // Outputs come in decode order; anything older that never came out is covered by this ack.
    for (const t of this.pending.keys()) {
      if (t > frame.timestamp) break;
      this.pending.delete(t);
    }
    if (meta === undefined) return frame.close();
    this.o.onFrame(frame, meta);
  }

  private fail(reason: string): void {
    if (this.failed) return;
    this.failed = true;
    this.needKey = true;
    const dropped = [...this.pending.values()];
    this.pending.clear();
    this.closeDecoder();
    for (const m of dropped) this.o.onDrop(m);
    this.o.onError(reason);
  }

  private closeDecoder(): void {
    try {
      if (this.dec && this.dec.state !== 'closed') this.dec.close();
    } catch {
      /* already closed */
    }
    this.dec = null;
    this.sps = null;
  }
}

/** First NAL unit of `type` in an Annex B access unit (without its start code). */
export function findNal(au: Uint8Array, type: number): Uint8Array | null {
  const starts: number[] = [];
  for (let i = 0; i + 2 < au.length; i++) {
    if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1) {
      starts.push(i + 3);
      i += 2;
    }
  }
  for (const [n, s] of starts.entries()) {
    if (s >= au.length || (au[s]! & 0x1f) !== type) continue;
    let end = n + 1 < starts.length ? starts[n + 1]! - 3 : au.length;
    if (end > s && au[end - 1] === 0) end--; // the next 4-byte start code's leading zero
    return au.subarray(s, end);
  }
  return null;
}

/** `avc1.PPCCLL` from an SPS NAL unit: profile, constraint flags, level. */
export function avcCodec(sps: Uint8Array): string {
  return 'avc1.' + [sps[1], sps[2], sps[3]].map((b) => (b ?? 0).toString(16).padStart(2, '0')).join('').toUpperCase();
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
