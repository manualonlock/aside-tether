/**
 * Per-socket, latest-wins flow control for video frames.
 *
 * At most `maxInFlight` frames may be unacknowledged. When the window is full the newest
 * frame is parked and any older parked frame is dropped, so a slow phone always gets the
 * freshest picture instead of a growing backlog. The client acks after it has decoded and
 * painted a frame, which makes the window an end-to-end (network + decode) budget.
 */
export interface PumpSink {
  send(bytes: Uint8Array): void;
  /** Bytes queued in the socket but not yet written to the kernel. */
  bufferedAmount(): number;
}

export class FramePump {
  readonly maxInFlight: number;
  readonly maxBuffered: number;
  readonly ackTimeoutMs: number;
  private sink: PumpSink;
  private inFlight: number[] = [];
  private parked: { seq: number; bytes: Uint8Array } | null = null;
  private lastSentAt = 0;
  private streamId = -1;
  dropped = 0;

  constructor(sink: PumpSink, opts: { maxInFlight?: number; maxBuffered?: number; ackTimeoutMs?: number } = {}) {
    this.sink = sink;
    this.maxInFlight = opts.maxInFlight ?? 2;
    this.maxBuffered = opts.maxBuffered ?? 512 * 1024;
    this.ackTimeoutMs = opts.ackTimeoutMs ?? 2000;
  }

  /** New stream: forget acks for the old one. */
  reset(streamId: number): void {
    this.streamId = streamId;
    this.inFlight = [];
    this.parked = null;
  }

  hasCapacity(now = Date.now()): boolean {
    // A lost ack must not wedge the stream forever.
    if (this.inFlight.length > 0 && now - this.lastSentAt > this.ackTimeoutMs) this.inFlight = [];
    return this.inFlight.length < this.maxInFlight && this.sink.bufferedAmount() < this.maxBuffered;
  }

  /** Delay until a full window expires, or a short recheck while the socket buffer drains. */
  capacityRetryMs(now: number): number {
    return this.inFlight.length >= this.maxInFlight
      ? Math.max(1, this.ackTimeoutMs - (now - this.lastSentAt) + 1)
      : 100;
  }

  offer(streamId: number, seq: number, bytes: Uint8Array): void {
    if (streamId !== this.streamId) this.reset(streamId);
    if (this.hasCapacity()) this.transmit(seq, bytes);
    else {
      if (this.parked) this.dropped++;
      this.parked = { seq, bytes };
    }
  }

  ack(streamId: number, seq: number): void {
    if (streamId !== this.streamId) return;
    this.inFlight = this.inFlight.filter((s) => s > seq);
    if (this.parked && this.hasCapacity()) {
      const p = this.parked;
      this.parked = null;
      this.transmit(p.seq, p.bytes);
    }
  }

  private transmit(seq: number, bytes: Uint8Array): void {
    this.inFlight.push(seq);
    this.lastSentAt = Date.now();
    this.sink.send(bytes);
  }
}
