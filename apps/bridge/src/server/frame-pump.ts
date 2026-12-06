/**
 * Per-socket, latest-wins flow control for video frames.
 *
 * At most `maxInFlight` frames may be unacknowledged. When the window is full the newest
 * frame is parked and any older parked frame is dropped, so a slow phone always gets the
 * freshest picture instead of a growing backlog. The client acks after it has decoded and
 * painted a frame, which makes the window an end-to-end (network + decode) budget.
 *
 * Keyed mode (H.264): a delta frame needs every frame before it, so it can never be parked or
 * replaced. When a delta does not fit, the pump drops it and every delta after it (`needKey`)
 * until a keyframe arrives; the caller asks the encoder for one. Keyframes are parked latest-wins
 * like JPEG frames. Acks and the window work exactly as in the default mode.
 *
 * With `keyedTargetFps` the keyed window follows the link: ceil(target fps x base round trip) + 1,
 * clamped to [`keyedMaxInFlight`, `keyedMaxInFlightCap`]. The base round trip is the smallest
 * send->ack time of the last ~10 s, so queueing on a choked link does not grow the window. Until a
 * keyed frame has been acked it stays at `keyedMaxInFlight`. JPEG frames offered with `fallback`
 * (sent to an H.264 viewer while the encoder fails) keep the fixed `keyedMaxInFlight` window and
 * their acks never count as H.264 round trips; the next real H.264 frame brings the adaptive window back.
 */
export interface PumpSink {
  send(bytes: Uint8Array): void;
  /** Bytes queued in the socket but not yet written to the kernel. */
  bufferedAmount(): number;
}

/** Ack round trips older than this no longer count for the base round trip. */
const RTT_WINDOW_MS = 10_000;

export class FramePump {
  private window: number;
  /** Keyed (H.264) frames are 5-10x smaller than JPEG: one more in flight costs little and lifts the fps cap. */
  private keyedWindow: number;
  /** Adaptive keyed window: fps it should sustain (0 = fixed window) and its upper bound. */
  private keyedTargetFps: number;
  private keyedWindowCap: number;
  /** Keyed send->ack round trips, oldest first, each smaller than the ones after it (sliding minimum). */
  private rtts: { at: number; ms: number }[] = [];
  readonly maxBuffered: number;
  readonly ackTimeoutMs: number;
  private sink: PumpSink;
  /** `sample`: an H.264 frame whose ack may measure the round trip (not a JPEG fallback frame). */
  private inFlight: { seq: number; at: number; sample: boolean }[] = [];
  private parked: { seq: number; bytes: Uint8Array; sample: boolean } | null = null;
  /** Keyed mode: the latest frame offered was a JPEG fallback frame, so the window is the fixed one. */
  private fallback = false;
  private lastSentAt = 0;
  private lastAckAt = 0;
  /** The newest frame sent, until the peer acks it: while set, the peer still has an ack to send. */
  private owed: { streamId: number; seq: number } | null = null;
  private streamId = -1;
  private keyed = false;
  /** Keyed mode: the chain is broken (or not started); deltas are dropped until a keyframe. */
  needKey = true;
  /**
   * The lost-ack timeout fired and no ack has come since: the peer may be gone. Other viewers stop
   * waiting for it. A new stream does not clear it (`reset`), only the peer's next ack does: any
   * ack, also one for a stream that ended meanwhile (the only kind it can send when it missed the
   * new stream's frames). Also set when nothing is in flight but the socket buffer has stayed full
   * for a whole timeout since the last send or ack: an ack that came while it was full proves
   * nothing about now. Never for a peer that has acked all it was sent: it has no ack left to
   * clear this with.
   */
  stalled = false;
  dropped = 0;
  private sent = { frames: 0, bytes: 0, dropped: 0 };

  constructor(
    sink: PumpSink,
    opts: { maxInFlight?: number; keyedMaxInFlight?: number; keyedMaxInFlightCap?: number; keyedTargetFps?: number; maxBuffered?: number; ackTimeoutMs?: number } = {},
  ) {
    this.sink = sink;
    this.window = opts.maxInFlight ?? 2;
    this.keyedWindow = opts.keyedMaxInFlight ?? this.window;
    this.keyedTargetFps = opts.keyedTargetFps ?? 0;
    this.keyedWindowCap = Math.max(this.keyedWindow, opts.keyedMaxInFlightCap ?? this.keyedWindow);
    this.maxBuffered = opts.maxBuffered ?? 512 * 1024;
    this.ackTimeoutMs = opts.ackTimeoutMs ?? 2000;
  }

  /** New stream: forget acks for the old one. A keyed stream starts at a keyframe. */
  reset(streamId: number): void {
    this.streamId = streamId;
    this.inFlight = [];
    this.parked = null;
    this.needKey = true;
  }

  /** Unacked frames allowed now: the window caps fps at about window / round trip. */
  get maxInFlight(): number {
    if (!this.keyed) return this.window;
    const base = this.baseRttMs();
    if (this.fallback || !this.keyedTargetFps || base === null) return this.keyedWindow;
    return Math.min(this.keyedWindowCap, Math.max(this.keyedWindow, Math.ceil((this.keyedTargetFps * base) / 1000) + 1));
  }

  /** Smallest keyed ack round trip of the last ~10 s, or null when there is none. */
  private baseRttMs(now = Date.now()): number | null {
    while (this.rtts.length && now - this.rtts[0]!.at > RTT_WINDOW_MS) this.rtts.shift();
    return this.rtts[0]?.ms ?? null;
  }

  /** The fps the keyed window should sustain: the active stream's effective cap (0 = fixed window). */
  setTargetFps(fps: number): void {
    this.keyedTargetFps = fps > 0 ? fps : 0;
  }

  /** Switch between latest-wins (JPEG) and drop-until-keyframe (H.264). Call `reset` after it. */
  setKeyed(keyed: boolean): void {
    this.keyed = keyed;
  }

  /** Keyed mode: what follows does not continue the chain this socket has (a new encoder epoch). */
  requireKey(): void {
    this.needKey = true;
  }

  hasCapacity(now = Date.now()): boolean {
    // A lost ack must not wedge the stream forever.
    if (this.inFlight.length > 0 && now - this.lastSentAt > this.ackTimeoutMs) {
      this.inFlight = [];
      this.stalled = true;
    } else if (
      // No frame is owed an ack, so the branch above cannot fire, yet the socket takes nothing.
      !this.stalled &&
      this.owed !== null &&
      this.inFlight.length === 0 &&
      this.sink.bufferedAmount() >= this.maxBuffered &&
      now - Math.max(this.lastSentAt, this.lastAckAt) > this.ackTimeoutMs
    ) {
      this.stalled = true;
    }
    return this.inFlight.length < this.maxInFlight && this.sink.bufferedAmount() < this.maxBuffered;
  }

  /** For logs: unacked frames and bytes waiting in the socket. */
  get state(): { inFlight: number; buffered: number } {
    return { inFlight: this.inFlight.length, buffered: this.sink.bufferedAmount() };
  }

  /** Frames that can still be sent now (0 while the socket buffer is too full). */
  slots(now = Date.now()): number {
    return this.hasCapacity(now) ? this.maxInFlight - this.inFlight.length : 0;
  }

  /** Delay until a full window expires, or a short recheck while the socket buffer drains. */
  capacityRetryMs(now: number): number {
    return this.inFlight.length >= this.maxInFlight
      ? Math.max(1, this.ackTimeoutMs - (now - this.lastSentAt) + 1)
      : 100;
  }

  /**
   * `key` only matters in keyed mode: true for a keyframe. `fallback`: a JPEG frame sent in keyed
   * mode while the encoder fails (offer it with `key` true).
   */
  offer(streamId: number, seq: number, bytes: Uint8Array, key = false, fallback = false): void {
    if (streamId !== this.streamId) this.reset(streamId);
    const sample = this.keyed && !fallback;
    if (this.keyed) {
      this.fallback = fallback;
      if (!key) return this.offerDelta(seq, bytes);
      this.needKey = false;
      // A parked frame is older than this keyframe and no longer needed.
      if (this.parked && this.hasCapacity()) {
        this.dropped++;
        this.parked = null;
      }
    }
    if (this.hasCapacity()) this.transmit(seq, bytes, sample);
    else {
      if (this.parked) this.dropped++;
      this.parked = { seq, bytes, sample };
    }
  }

  private offerDelta(seq: number, bytes: Uint8Array): void {
    if (this.needKey) {
      this.dropped++;
      return;
    }
    // A parked keyframe goes first; the delta follows only if the window still has room.
    if (this.parked && this.hasCapacity()) {
      const p = this.parked;
      this.parked = null;
      this.transmit(p.seq, p.bytes, p.sample);
    }
    if (!this.parked && this.hasCapacity()) return this.transmit(seq, bytes, true);
    this.dropped++;
    this.needKey = true;
  }

  ack(streamId: number, seq: number): void {
    // Any ack shows the peer is alive. One for an old stream counts for nothing else.
    this.stalled = false;
    const now = Date.now();
    this.lastAckAt = now;
    if (this.owed && streamId === this.owed.streamId && seq >= this.owed.seq) this.owed = null;
    if (streamId !== this.streamId) return;
    const acked = this.inFlight.find((f) => f.seq === seq);
    if (acked?.sample && this.keyed) {
      const ms = now - acked.at;
      while (this.rtts.length && this.rtts.at(-1)!.ms >= ms) this.rtts.pop();
      this.rtts.push({ at: now, ms });
    }
    this.inFlight = this.inFlight.filter((f) => f.seq > seq);
    if (this.parked && this.hasCapacity()) {
      const p = this.parked;
      this.parked = null;
      this.transmit(p.seq, p.bytes, p.sample);
    }
  }

  /** Frames and bytes sent, and frames dropped, since the last call (for the bridge log). */
  takeStats(): { frames: number; bytes: number; dropped: number } {
    const out = { ...this.sent, dropped: this.dropped - this.sent.dropped };
    this.sent = { frames: 0, bytes: 0, dropped: this.dropped };
    return out;
  }

  private transmit(seq: number, bytes: Uint8Array, sample: boolean): void {
    this.sent.frames++;
    this.sent.bytes += bytes.byteLength;
    this.lastSentAt = Date.now();
    this.inFlight.push({ seq, at: this.lastSentAt, sample });
    this.owed = { streamId: this.streamId, seq };
    this.sink.send(bytes);
  }
}
