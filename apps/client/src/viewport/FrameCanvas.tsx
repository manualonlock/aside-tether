import { CodecMime, type FrameHeader } from '@aside-tether/protocol';
import { useLayoutEffect, useRef } from 'preact/hooks';
import type { BridgeConnection } from '../net/connection.ts';
import { FrameGate, type FrameStream } from './frame-gate.ts';
import { attachGestures, type DrawnRect } from './gestures.ts';

interface Props {
  conn: BridgeConnection;
  /** Real touch events available on the bridge (CDP); otherwise drags become scroll. */
  touch: boolean;
  onStats?: (s: { fps: number; latencyMs: number }) => void;
  /** Called once per stream, when its first frame is on screen. */
  onFirstFrame?: (streamId: number) => void;
}

/**
 * Paints binary JPEG frames on a canvas. Decoding is latest-wins: while one frame decodes,
 * newer arrivals replace the queued one, so a slow phone never builds a backlog. The ack is
 * sent after painting, which is what closes the bridge's flow-control window.
 */
export function FrameCanvas({ conn, touch, onStats, onFirstFrame }: Props) {
  const firstRef = useRef(onFirstFrame);
  firstRef.current = onFirstFrame;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rectRef = useRef<DrawnRect>({ x: 0, y: 0, w: 0, h: 0, streamId: -1 });
  const touchRef = useRef(touch);
  touchRef.current = touch;

  useLayoutEffect(() => {
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true })!;
    const gate = new FrameGate();
    let queued: { h: FrameHeader; p: Uint8Array; stream: FrameStream } | null = null;
    let decoding = false;
    let last: ImageBitmap | null = null;
    let painted = 0;
    let latencySum = 0;
    let statsAt = performance.now();

    const paint = (bmp: ImageBitmap) => {
      const dpr = window.devicePixelRatio || 1;
      const cw = canvas.clientWidth;
      const ch = canvas.clientHeight;
      if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
        canvas.width = Math.round(cw * dpr);
        canvas.height = Math.round(ch * dpr);
      }
      // Contain, top-aligned: the remote viewport is sized to this box, so this is ~1:1.
      const scale = Math.min(cw / bmp.width, ch / bmp.height);
      const w = bmp.width * scale;
      const h = bmp.height * scale;
      const x = (cw - w) / 2;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = '#111214';
      ctx.fillRect(0, 0, cw, ch);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bmp, x, 0, w, h);
      rectRef.current = { ...rectRef.current, x, y: 0, w, h };
    };

    const drain = async () => {
      if (decoding || !queued) return;
      const { h, p, stream } = queued;
      queued = null;
      decoding = true;
      try {
        const bmp = await createImageBitmap(new Blob([p as BlobPart], { type: CodecMime[h.codec] }));
        if (!gate.current(stream)) {
          bmp.close();
          return;
        }
        last?.close();
        last = bmp;
        const isFirst = conn.paintedStreamId === null;
        rectRef.current.streamId = h.streamId;
        paint(bmp);
        conn.paintedStreamId = h.streamId;
        conn.keyboard.painted(h.streamId);
        if (isFirst) firstRef.current?.(h.streamId);
        painted++;
        latencySum += Date.now() - h.captureTs;
      } catch {
        /* corrupt frame: skip, next one will replace it */
      } finally {
        // Cumulative ack: also releases any frame that was superseded while we decoded.
        if (gate.current(stream)) conn.send({ t: 'frame.ack', streamId: h.streamId, seq: h.seq });
        decoding = false;
        void drain();
      }
      const now = performance.now();
      if (onStats && now - statsAt > 1000) {
        onStats({ fps: Math.round((painted * 1000) / (now - statsAt)), latencyMs: painted ? Math.round(latencySum / painted) : 0 });
        painted = 0;
        latencySum = 0;
        statsAt = now;
      }
    };

    conn.onFrame = (h, p) => {
      const stream = gate.forFrame(h.streamId);
      if (!stream) return;
      queued = { h, p, stream };
      void drain();
    };
    const gestures = attachGestures(canvas, conn, () => rectRef.current, () => touchRef.current);
    const clear = () => {
      gate.stop();
      conn.paintedStreamId = null;
      rectRef.current = { x: 0, y: 0, w: 0, h: 0, streamId: -1 };
      gestures.reset();
      last?.close();
      last = null;
      queued = null;
      painted = 0;
      latencySum = 0;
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
      }),
      conn.on('view.stopped', ({ streamId }) => {
        if (gate.forFrame(streamId)) {
          conn.keyboard.stopped();
          clear();
        }
      }),
      conn.onState((state) => {
        if (state !== 'open') {
          conn.keyboard.stopped();
          clear();
        }
      }),
    ];
    const ro = new ResizeObserver(() => last && paint(last));
    ro.observe(canvas);
    return () => {
      conn.onFrame = null;
      offs.forEach((off) => off());
      ro.disconnect();
      conn.keyboard.stopped();
      clear();
      gestures.detach();
    };
  }, [conn]);

  return <canvas ref={canvasRef} class="frame" />;
}
