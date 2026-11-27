/**
 * Which stream a WebRTC frame belongs to. The track carries no stream id, so before each stream's
 * first track frame the bridge sends `rtc.stream {streamId, rtpTs, captureTs}`: frames with an
 * rtpTimestamp at or after `rtpTs` (32-bit wrap) are that stream's, earlier ones the stream before.
 * A frame that arrives before its marker counts as the old stream, so it is dropped rather than
 * taken for the new one: a late marker only delays the picture, it never mislabels it.
 */
export interface RtcMark {
  streamId: number;
  rtpTs: number;
  captureTs: number;
}

const KEEP = 8;

export class RtcMarks {
  private marks: RtcMark[] = [];

  add(m: RtcMark): void {
    this.marks.push({ streamId: m.streamId, rtpTs: m.rtpTs >>> 0, captureTs: m.captureTs });
    if (this.marks.length > KEEP) this.marks.shift();
  }

  clear(): void {
    this.marks = [];
  }

  /** The stream of a frame and its capture time (bridge clock, ms), or null before any marker. */
  find(rtpTs: number): { streamId: number; captureTs: number } | null {
    for (let i = this.marks.length - 1; i >= 0; i--) {
      const m = this.marks[i]!;
      const d = ((rtpTs >>> 0) - m.rtpTs) | 0;
      if (d >= 0) return { streamId: m.streamId, captureTs: m.captureTs + d / 90 };
    }
    return null;
  }
}
