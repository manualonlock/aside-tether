export interface FrameStream {
  readonly streamId: number;
}

/** Each announcement gets its own identity, even if a reconnect reuses its numeric ID. */
export class FrameGate {
  private stream: FrameStream | null = null;

  start(streamId: number): void {
    this.stream = { streamId };
  }

  stop(): void {
    this.stream = null;
  }

  forFrame(streamId: number): FrameStream | null {
    return this.stream?.streamId === streamId ? this.stream : null;
  }

  current(stream: FrameStream): boolean {
    return this.stream === stream;
  }
}
