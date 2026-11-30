import { BinKind, Codec, CodecMime, FrameFlags, type FrameHeader, type VideoCodec } from '@aside-tether/protocol';
import { useLayoutEffect, useRef } from 'preact/hooks';
import type { BridgeConnection } from '../net/connection.ts';
import { RtcLink } from '../net/rtc.ts';
import { idleStats, noStats, STATS_IDLE_MS, type VideoStats } from '../state/video.ts';
import { FrameGate, type FrameStream } from './frame-gate.ts';
import { attachGestures, type DrawnRect } from './gestures.ts';
import { H264Sink } from './h264.ts';
import { RtcMarks } from './rtc-marks.ts';

interface Props {
  conn: BridgeConnection;
  /** Real touch events available on the bridge (CDP); otherwise drags become scroll. */
  touch: boolean;
  /** Codec this phone asked for: with `h264`, no H.264 picture within 2 s of a stream start is a failure. */
  codec: VideoCodec;
  onStats?: (s: VideoStats) => void;
  /** Called once per stream, when its first frame is on screen. */
  onFirstFrame?: (streamId: number) => void;
  /** H.264 cannot be shown here (decoder error, unsupported config, no picture in time): use JPEG. */
  onVideoError?: (reason: string) => void;
  /**
   * Take the H.264 video over a WebRTC track (bridge with --rtc). Tried once per
   * connection, after the first H.264 picture; H.264 over the WebSocket stays the fallback.
   */
  rtc?: boolean;
  /** The track closed without this side asking (failed, timed out, bridge closed it). */
  onRtcClosed?: (reason: string) => void;
}

/** No H.264 picture this long after a stream started (or the switch to H.264): give up on it. */
const H264_FIRST_FRAME_MS = 2000;
/** The same over a WebRTC track, which on a lossy link may wait for the next keyframe (~3 s GOP). */
const TRACK_FIRST_FRAME_MS = 5000;

type Picture = ImageBitmap | VideoFrame;
type Meta = { h: FrameHeader; stream: FrameStream };

/**
 * Paints binary frames on a canvas: JPEG through createImageBitmap, H.264 through WebCodecs.
 * JPEG decoding is latest-wins: while one frame decodes, newer arrivals replace the queued one,
 * so a slow phone never builds a backlog. H.264 decodes every unit (deltas need their
 * predecessors) and paints each output. Frames of both codecs share one stream and seq, so a
 * codec switch keeps the last picture until a newer one of either codec is painted, and an
 * older one never paints over a newer one. The ack is sent after painting, which is what closes
 * the bridge's flow-control window.
 */
export function FrameCanvas({ conn, touch, codec, onStats, onFirstFrame, onVideoError, rtc = false, onRtcClosed }: Props) {
  const firstRef = useRef(onFirstFrame);
  firstRef.current = onFirstFrame;
  const errorRef = useRef(onVideoError);
  errorRef.current = onVideoError;
  const statsRef = useRef(onStats);
  statsRef.current = onStats;
  const codecRef = useRef(codec);
  const rtcRef = useRef(rtc);
  const rtcClosedRef = useRef(onRtcClosed);
  rtcClosedRef.current = onRtcClosed;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const rectRef = useRef<DrawnRect>({ x: 0, y: 0, w: 0, h: 0, streamId: -1 });
  const touchRef = useRef(touch);
  touchRef.current = touch;
  /** Set by the effect: (re)start or stop the H.264 first-picture watchdog for the wanted codec. */
  const codecChanged = useRef<(c: VideoCodec) => void>(() => {});
  /** Set by the effect: start or stop WebRTC when the prop changes. */
  const rtcChanged = useRef<(on: boolean) => void>(() => {});

  useLayoutEffect(() => {
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true })!;
    const gate = new FrameGate();
    let queued: { h: FrameHeader; p: Uint8Array; stream: FrameStream } | null = null;
    let decoding = false;
    let last: Picture | null = null;
    /** Newest painted frame of the current stream: an older one (other codec, late decode) is skipped. */
    let newest: { stream: FrameStream; seq: number } | null = null;
    let painted = 0;
    let latencySum = 0;
    let bytes = 0;
    let shownCodec: VideoStats['codec'] = null;
    let statsAt = performance.now();
    let paintedAt = performance.now();
    let receivedAt = performance.now();
    let reported: VideoStats = noStats;
    let watchdog: number | undefined;

    const size = (pic: Picture) => ('displayWidth' in pic ? { w: pic.displayWidth, h: pic.displayHeight } : { w: pic.width, h: pic.height });

    const paint = (pic: Picture) => {
      const dpr = window.devicePixelRatio || 1;
      const cw = canvas.clientWidth;
      const ch = canvas.clientHeight;
      if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
        canvas.width = Math.round(cw * dpr);
        canvas.height = Math.round(ch * dpr);
      }
      // Contain, top-aligned: the remote viewport is sized to this box, so this is ~1:1. A picture
      // much wider than the box (desktop mode in portrait) is centred instead of hanging at the top.
      const { w: pw, h: ph } = size(pic);
      const scale = Math.min(cw / pw, ch / ph);
      const w = pw * scale;
      const h = ph * scale;
      const x = (cw - w) / 2;
      const y = pw / ph > (cw / ch) * 1.2 ? Math.round((ch - h) / 2) : 0;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = '#111214';
      ctx.fillRect(0, 0, cw, ch);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(pic, x, y, w, h);
      rectRef.current = { ...rectRef.current, x, y, w, h };
    };

    const ack = (h: FrameHeader, stream: FrameStream) => {
      if (gate.current(stream)) conn.send({ t: 'frame.ack', streamId: h.streamId, seq: h.seq });
    };

    const reportStats = () => {
      const now = performance.now();
      if (now - statsAt <= 1000) return;
      reported = {
        fps: Math.round((painted * 1000) / (now - statsAt)),
        latencyMs: painted ? Math.round(latencySum / painted) : 0,
        kbps: shownCodec === 'rtc' && link ? link.kbps : Math.round((bytes * 8) / (now - statsAt)),
        codec: shownCodec,
      };
      statsRef.current?.(reported);
      painted = 0;
      latencySum = 0;
      bytes = 0;
      statsAt = now;
    };

    /** Paint a decoded picture of frame `h`; takes ownership of `pic`. `viaRtc`: from the WebRTC track. */
    const show = (pic: Picture, h: FrameHeader, stream: FrameStream, viaRtc = false): void => {
      if (!gate.current(stream) || (newest?.stream === stream && h.seq < newest.seq)) {
        pic.close();
        return;
      }
      newest = { stream, seq: h.seq };
      last?.close();
      last = pic;
      const isFirst = conn.paintedStreamId === null;
      rectRef.current.streamId = h.streamId;
      paint(pic);
      conn.paintedStreamId = h.streamId;
      conn.keyboard.painted(h.streamId);
      if (isFirst) firstRef.current?.(h.streamId);
      shownCodec = viaRtc ? 'rtc' : h.codec === Codec.H264 ? 'h264' : 'jpeg';
      if (h.codec === Codec.H264) clearTimeout(watchdog);
      if (shownCodec === 'h264') maybeStartRtc();
      painted++;
      paintedAt = performance.now();
      latencySum += Date.now() - h.captureTs;
    };

    const h264 = new H264Sink<Meta, VideoFrame>({
      createDecoder: (init) => new VideoDecoder(init),
      createChunk: (init) => new EncodedVideoChunk(init),
      onFrame: (frame, { h, stream }) => {
        show(frame, h, stream);
        ack(h, stream);
        reportStats();
      },
      onDrop: ({ h, stream }) => ack(h, stream),
      onError: (reason) => {
        clearTimeout(watchdog);
        errorRef.current?.(reason);
      },
    });

    /** With H.264 wanted, a stream that shows no H.264 picture in time falls back to JPEG. */
    const arm = () => {
      clearTimeout(watchdog);
      if (codecRef.current !== 'h264' || !gate.active || conn.state !== 'open') return;
      watchdog = window.setTimeout(() => {
        if (codecRef.current !== 'h264' || !gate.active || document.visibilityState !== 'visible') return;
        // The track missed the new stream's first picture: back to H.264 over the WebSocket, which
        // gets its own deadline. Only H.264 itself failing gives up on H.264 (and the choice).
        if (link) {
          stopRtc('no picture on the track within 2 s');
          return arm();
        }
        errorRef.current?.('no picture within 2 s');
      }, link ? TRACK_FIRST_FRAME_MS : H264_FIRST_FRAME_MS);
    };
    codecChanged.current = (c) => {
      const was = codecRef.current;
      codecRef.current = c;
      if (c === was) return;
      if (c !== 'h264') stopRtc('codec changed');
      if (c === 'h264') {
        h264.revive();
        arm();
      } else clearTimeout(watchdog);
    };

    // ---- WebRTC: the same H.264, over a track, painted through show() like the rest.
    const video = videoRef.current!;
    const marks = new RtcMarks();
    let link: RtcLink | null = null;
    /** One attempt per connection; a new socket may try again. */
    let rtcTried = false;
    let rtcLive = false;
    let vfcHandle = 0;

    const onVideoFrame = (_now: number, md: VideoFrameCallbackMetadata) => {
      if (!link || !rtcLive) return;
      vfcHandle = video.requestVideoFrameCallback(onVideoFrame);
      const rtpTs = (md as { rtpTimestamp?: number }).rtpTimestamp;
      if (rtpTs === undefined) return link.stop('this browser does not report rtpTimestamp');
      let pic: VideoFrame;
      try {
        // Captured now: by the time a late marker arrives the video may show a newer frame.
        pic = new VideoFrame(video, { timestamp: Math.round(md.mediaTime * 1e6) });
      } catch {
        return;
      }
      paintTrack(rtpTs, md, pic);
    };

    /**
     * The latest track frame and the stream it was painted for (null: none yet). Its marker or
     * view.started can come after it (TCP vs UDP); on a still page it is the only frame, so it is
     * painted again for the right stream when they arrive.
     */
    let latest: { rtpTs: number; md: VideoFrameCallbackMetadata; pic: VideoFrame; paintedFor: FrameStream | null; at: number } | null = null;
    /** Only a recent frame is painted again: after a long still spell 32-bit RTP times can wrap past a new marker. */
    const REPAINT_WITHIN_MS = 5000;
    const dropLatest = () => {
      latest?.pic.close();
      latest = null;
    };

    /** Paint track frame `pic` (rtpTimestamp `rtpTs`) if it belongs to the current stream; takes ownership. */
    function paintTrack(rtpTs: number, md: VideoFrameCallbackMetadata, pic: VideoFrame): void {
      if (!link) return pic.close();
      const at = marks.find(rtpTs);
      const stream = at ? gate.forFrame(at.streamId) : null;
      dropLatest();
      latest = { rtpTs, md, pic: pic.clone(), paintedFor: stream, at: performance.now() };
      if (!at || !stream) return pic.close();
      const seq = newest?.stream === stream ? newest.seq : 0;
      const h: FrameHeader = { kind: BinKind.VideoFrame, codec: Codec.H264, streamId: at.streamId, seq, viewportWidth: md.width, viewportHeight: md.height, flags: 0, captureTs: Math.round(at.captureTs) };
      link.painted();
      paintedAt = performance.now();
      receivedAt = paintedAt;
      show(pic, h, stream, true);
      reportStats();
    }
    const retryUnmatched = () => {
      const l = latest;
      if (!l || !rtcLive || performance.now() - l.at > REPAINT_WITHIN_MS) return;
      const at = marks.find(l.rtpTs);
      const stream = at ? gate.forFrame(at.streamId) : null;
      if (stream && l.paintedFor !== stream) paintTrack(l.rtpTs, l.md, l.pic.clone());
    };

    function stopRtc(reason: string): void {
      const l = link;
      link = null;
      rtcLive = false;
      dropLatest();
      marks.clear();
      if (vfcHandle) video.cancelVideoFrameCallback(vfcHandle);
      vfcHandle = 0;
      l?.stop(reason);
    }

    function maybeStartRtc(): void {
      if (!rtcRef.current || link || rtcTried || !gate.active || conn.state !== 'open' || codecRef.current !== 'h264') return;
      rtcTried = true;
      const l = new RtcLink(conn, video, {
        onLive: () => {
          if (link !== l) return;
          rtcLive = true;
          vfcHandle = video.requestVideoFrameCallback(onVideoFrame);
        },
        onMark: (m) => {
          marks.add(m);
          retryUnmatched();
        },
        onClosed: (reason) => {
          // Closed because the view ended (background, tab closed, driver restart): the next view tries again.
          if (viewEnded.has(reason)) rtcTried = false;
          if (link === l) {
            link = null;
            rtcLive = false;
            dropLatest();
            marks.clear();
            if (vfcHandle) video.cancelVideoFrameCallback(vfcHandle);
            vfcHandle = 0;
          }
          if (!userStopped.has(reason)) rtcClosedRef.current?.(reason);
        },
      });
      link = l;
      void l.start();
    }
    const viewEnded = new Set(['view stopped', 'tab_closed', 'driver_lost']);
    /** Reasons that need no toast: this side asked for it, or the view ended anyway. */
    const userStopped = new Set(['turned off', 'socket closed', 'phone stopped it', 'codec changed', 'unmounted', 'shutdown', ...viewEnded]);
    rtcChanged.current = (on) => {
      rtcRef.current = on;
      if (!on) stopRtc('turned off');
      else {
        rtcTried = false;
        if (shownCodec === 'h264') maybeStartRtc();
      }
    };

    const drain = async () => {
      if (decoding || !queued) return;
      const { h, p, stream } = queued;
      queued = null;
      decoding = true;
      try {
        show(await createImageBitmap(new Blob([p as BlobPart], { type: CodecMime[h.codec] })), h, stream);
      } catch {
        /* corrupt frame: skip, next one will replace it */
      } finally {
        // Cumulative ack: also releases any frame that was superseded while we decoded.
        ack(h, stream);
        decoding = false;
        void drain();
      }
      reportStats();
    };

    conn.onFrame = (h, p) => {
      const stream = gate.forFrame(h.streamId);
      if (!stream) return;
      // Frames again after a still page: measure from now, not from the start of the pause.
      const now = performance.now();
      if (now - receivedAt >= STATS_IDLE_MS) {
        statsAt = now;
        painted = 0;
        latencySum = 0;
        bytes = 0;
      }
      receivedAt = now;
      bytes += p.byteLength;
      if (h.codec === Codec.H264) {
        h264.push(p, (h.flags & FrameFlags.KeyFrame) !== 0, { h, stream });
        return;
      }
      queued = { h, p, stream };
      void drain();
    };
    const gestures = attachGestures(canvas, conn, () => rectRef.current, () => touchRef.current);
    const clear = () => {
      gate.stop();
      clearTimeout(watchdog);
      h264.reset();
      conn.paintedStreamId = null;
      rectRef.current = { x: 0, y: 0, w: 0, h: 0, streamId: -1 };
      gestures.reset();
      last?.close();
      last = null;
      newest = null;
      queued = null;
      painted = 0;
      latencySum = 0;
      bytes = 0;
      statsAt = performance.now();
      const dpr = window.devicePixelRatio || 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = '#111214';
      ctx.fillRect(0, 0, canvas.clientWidth, canvas.clientHeight);
    };
    const offs = [
      conn.on('view.started', ({ streamId, tabId }) => {
        conn.keyboard.started(streamId, tabId);
        clear();
        gate.start(streamId);
        arm();
        retryUnmatched();
      }),
      conn.on('view.stopped', ({ streamId }) => {
        if (gate.forFrame(streamId)) {
          // Also a link still starting (waiting for the microphone, say): the next view tries again.
          // A link that already failed on this connection is not retried on every resume.
          if (link) {
            stopRtc('view stopped');
            rtcTried = false;
          }
          conn.keyboard.stopped();
          clear();
        }
      }),
      conn.onState((state) => {
        if (state !== 'open') {
          stopRtc('socket closed');
          rtcTried = false;
          conn.keyboard.stopped();
          clear();
        }
      }),
    ];
    // A still page sends no frames, so nothing above reports: say 0 fps once instead of the last rate.
    const idleTimer = window.setInterval(() => {
      // A still page after a codec change (say WebRTC fell back to H.264): name what is on screen.
      if (reported.fps === 0 && shownCodec && reported.codec !== shownCodec) {
        reported = { ...reported, codec: shownCodec };
        statsRef.current?.(reported);
      }
      const idle = idleStats(reported, performance.now() - paintedAt);
      if (!idle) return;
      reported = idle;
      painted = 0;
      latencySum = 0;
      bytes = 0;
      statsAt = performance.now();
      statsRef.current?.(idle);
    }, 500);
    const ro = new ResizeObserver(() => last && paint(last));
    ro.observe(canvas);
    return () => {
      conn.onFrame = null;
      codecChanged.current = () => {};
      rtcChanged.current = () => {};
      stopRtc('unmounted');
      offs.forEach((off) => off());
      clearInterval(idleTimer);
      ro.disconnect();
      conn.keyboard.stopped();
      clear();
      h264.close();
      gestures.detach();
    };
  }, [conn]);

  useLayoutEffect(() => codecChanged.current(codec), [codec]);
  useLayoutEffect(() => rtcChanged.current(rtc), [rtc]);

  return (
    <>
      <canvas ref={canvasRef} class="frame" />
      {/* The WebRTC track plays here; its frames are painted on the canvas. Not display:none, or no frames are decoded. */}
      <video ref={videoRef} class="rtc-video" muted playsInline autoplay aria-hidden="true" />
    </>
  );
}
