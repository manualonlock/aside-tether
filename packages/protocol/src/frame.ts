/**
 * Binary WebSocket frames (bridge -> client). Every binary message starts with a
 * fixed 24-byte little-endian header followed by the encoded image bytes.
 *
 *  off size field
 *    0   u8  kind           BinKind (1 = video frame, 2 = DOM snapshot, 3 = DOM patch)
 *    1   u8  codec          Codec (1 = jpeg, 2 = webp, 3 = png, 4 = h264); 0 for DOM kinds
 *    2  u16  streamId       bumps on every view.start / tab switch; drop frames from older streams
 *    4  u32  seq            per-stream frame counter, echoed in frame.ack (DOM: the mirror revision, echoed in dom.ack)
 *    8  u16  viewportWidth  remote CSS viewport width the frame represents
 *   10  u16  viewportHeight remote CSS viewport height
 *   12  u16  flags          FrameFlags bitset
 *   14  u16  reserved      0
 *   16  f64  captureTs      bridge wall clock (ms since epoch) when the frame was captured
 *   24  ...  payload        image bytes (no base64); for h264 one Annex B access unit;
 *                           for DOM kinds gzip(JSON) of a DomSnapshot or DomPatch (messages.ts)
 */

export const FRAME_HEADER_BYTES = 24;

/**
 * HTML mode (M16): a DomSnapshot is the keyframe of the mirror (FrameFlags.KeyFrame set) and a
 * DomPatch applies on top of the revision just before it, like an H.264 delta.
 */
export const BinKind = { VideoFrame: 1, DomSnapshot: 2, DomPatch: 3 } as const;
export type BinKind = (typeof BinKind)[keyof typeof BinKind];

export const Codec = { Jpeg: 1, Webp: 2, Png: 3, H264: 4 } as const;
export type Codec = (typeof Codec)[keyof typeof Codec];

export const CodecMime: Record<Codec, string> = {
  1: 'image/jpeg',
  2: 'image/webp',
  3: 'image/png',
  /** Not an image: decode with WebCodecs `VideoDecoder`, never `createImageBitmap`. */
  4: 'video/h264',
};

export const FrameFlags = {
  /** First frame after a tab switch or viewport change: clear any stale overlay state. */
  StreamStart: 1 << 0,
  /**
   * H.264: the access unit is an IDR with SPS/PPS in front, so a decoder can start here.
   * DOM: the payload is a full DomSnapshot (a mirror can start here).
   * Every encoder restart (new stream, size change, new viewer, a viewer that had to drop a frame)
   * begins with one.
   */
  KeyFrame: 1 << 1,
} as const;

export interface FrameHeader {
  kind: BinKind;
  codec: Codec;
  streamId: number;
  seq: number;
  viewportWidth: number;
  viewportHeight: number;
  flags: number;
  captureTs: number;
}

export function encodeFrame(h: FrameHeader, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(FRAME_HEADER_BYTES + payload.byteLength);
  const v = new DataView(out.buffer);
  v.setUint8(0, h.kind);
  v.setUint8(1, h.codec);
  v.setUint16(2, h.streamId & 0xffff, true);
  v.setUint32(4, h.seq >>> 0, true);
  v.setUint16(8, h.viewportWidth, true);
  v.setUint16(10, h.viewportHeight, true);
  v.setUint16(12, h.flags, true);
  v.setUint16(14, 0, true);
  v.setFloat64(16, h.captureTs, true);
  out.set(payload, FRAME_HEADER_BYTES);
  return out;
}

export function decodeFrame(buf: ArrayBuffer | Uint8Array): { header: FrameHeader; payload: Uint8Array } {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (bytes.byteLength < FRAME_HEADER_BYTES) throw new RangeError('binary frame shorter than header');
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header: FrameHeader = {
    kind: v.getUint8(0) as BinKind,
    codec: v.getUint8(1) as Codec,
    streamId: v.getUint16(2, true),
    seq: v.getUint32(4, true),
    viewportWidth: v.getUint16(8, true),
    viewportHeight: v.getUint16(10, true),
    flags: v.getUint16(12, true),
    captureTs: v.getFloat64(16, true),
  };
  return { header, payload: bytes.subarray(FRAME_HEADER_BYTES) };
}
