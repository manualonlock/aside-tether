/**
 * Annex B access unit -> H.264 RTP payloads (RFC 6184, packetization mode 1): a NAL unit that fits
 * goes as is, a larger one as FU-A fragments. The RTP header (seq, timestamp, marker) is the
 * sender's job; the marker belongs on the last payload of the unit.
 */

/** Payload bytes per packet: RTP (12) + SRTP tag (10) + UDP/IP + WireGuard stay under the tailnet MTU of 1280. */
export const RTP_MAX_PAYLOAD = 1100;

/** NAL units of an Annex B buffer, start codes (3 or 4 bytes) removed. */
export function splitAnnexB(au: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let start = -1;
  let i = 0;
  while (i + 2 < au.length) {
    if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1) {
      if (start >= 0) out.push(trimZeros(au.subarray(start, i)));
      i += 3;
      start = i;
    } else i++;
  }
  if (start >= 0 && start < au.length) out.push(au.subarray(start));
  return out.filter((n) => n.length > 0);
}

/** A 4-byte start code leaves one zero at the end of the NAL before it. */
function trimZeros(n: Buffer): Buffer {
  let end = n.length;
  while (end > 0 && n[end - 1] === 0) end--;
  return n.subarray(0, end);
}

export function packetizeH264(au: Buffer, maxPayload = RTP_MAX_PAYLOAD): Buffer[] {
  const out: Buffer[] = [];
  for (const nal of splitAnnexB(au)) {
    if (nal.length <= maxPayload) {
      out.push(nal);
      continue;
    }
    const indicator = (nal[0]! & 0xe0) | 28;
    const type = nal[0]! & 0x1f;
    const body = nal.subarray(1);
    const chunk = maxPayload - 2;
    for (let off = 0; off < body.length; off += chunk) {
      const end = Math.min(off + chunk, body.length);
      const header = (off === 0 ? 0x80 : 0) | (end === body.length ? 0x40 : 0) | type;
      out.push(Buffer.concat([Buffer.from([indicator, header]), body.subarray(off, end)]));
    }
  }
  return out;
}

/**
 * The 90 kHz RTP clock of the track, derived from capture time and strictly increasing (two units
 * with one capture time, e.g. a re-encoded still frame, still get distinct timestamps). 32-bit.
 */
export class RtpClock {
  private base: number;
  private t0: number;
  private last: number | null = null;
  private lastCapture = -Infinity;
  constructor(base = Math.floor(Math.random() * 0x7fffffff), t0 = Date.now()) {
    this.base = base;
    this.t0 = t0;
  }

  stamp(captureTs: number): number {
    let ts = (this.base + Math.round((captureTs - this.t0) * 90)) >>> 0;
    // Only an older or equal capture time (or one within the same tick) is nudged forward. A long
    // gap may wrap the 32-bit clock past half its range; that is still time going forward.
    const near = (captureTs - this.lastCapture) * 90 < 0x7fffffff;
    if (this.last !== null && (captureTs <= this.lastCapture || (near && ((ts - this.last) | 0) <= 0))) ts = (this.last + 1) >>> 0;
    this.lastCapture = Math.max(this.lastCapture, captureTs);
    this.last = ts;
    return ts;
  }
}
