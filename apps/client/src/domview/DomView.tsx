import { BinKind, type DomPatch, type DomSnapshot, type FrameHeader } from '@aside-tether/protocol';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { BridgeConnection } from '../net/connection.ts';
import { idleStats, noStats, STATS_IDLE_MS, type VideoStats } from '../state/video.ts';
import { FrameGate, type FrameStream } from '../viewport/frame-gate.ts';
import { DomMirror } from './dom-apply.ts';

interface Props {
  conn: BridgeConnection;
  onStats?: (s: VideoStats) => void;
  /** Called once per stream, when its first snapshot is on screen. */
  onFirstFrame?: (streamId: number) => void;
  /** A canvas/video/iframe placeholder was tapped: the user wants the picture of the tab. */
  onShowPicture?: () => void;
}

/**
 * Deny by default: the mirror loads only this origin's /res capability URLs and data: URLs, and
 * runs nothing. The frame is `sandbox="allow-same-origin"` without `allow-scripts`, so page
 * JavaScript (inline handlers, javascript: links) cannot run whatever the sanitizer misses; same
 * origin lets this page build and read the mirror with DOM calls.
 */
const CSP =
  "default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; media-src 'none'; " +
  "script-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; connect-src 'none'; " +
  "form-action 'none'; base-uri 'none'";
const SHELL = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${CSP}"></head><body></body></html>`;
/** A broken chain asks for a snapshot at most this often. */
const RESYNC_MS = 1000;

async function gunzip(bytes: Uint8Array): Promise<string> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

/**
 * HTML mode (M16): the laptop tab's DOM, rebuilt in a script-less sandboxed frame from the bridge's
 * DomSnapshot / DomPatch batches (dom-apply.ts). Read-only in v1: scrolling and zoom are local, taps
 * do not reach the laptop. The frame is sized to the tab's viewport (Phone display: this stage), so
 * the layout matches. Each batch is acked after it is applied, which is the bridge's flow control.
 */
export function DomView({ conn, onStats, onFirstFrame, onShowPicture }: Props) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const firstRef = useRef(onFirstFrame);
  firstRef.current = onFirstFrame;
  const statsRef = useRef(onStats);
  statsRef.current = onStats;
  const pictureRef = useRef(onShowPicture);
  pictureRef.current = onShowPicture;

  useLayoutEffect(() => {
    const iframe = frameRef.current!;
    const gate = new FrameGate();
    let mirror: DomMirror | null = null;
    let chain: Promise<void> = Promise.resolve();
    let lastSeq = 0;
    let lastTab: string | null = null;
    let broken = false;
    let resyncAt = 0;
    // Stats: batches per second, bytes, bridge-to-screen latency.
    let batches = 0;
    let bytes = 0;
    let latencySum = 0;
    let statsAt = performance.now();
    let paintedAt = performance.now();
    let reported: VideoStats = noStats;

    const ready = new Promise<void>((resolve) => {
      iframe.addEventListener(
        'load',
        () => {
          const doc = iframe.contentDocument;
          if (doc) {
            mirror = new DomMirror(doc);
            // Nothing in the mirror navigates or submits; a placeholder offers the picture instead.
            doc.addEventListener(
              'click',
              (e) => {
                e.preventDefault();
                const box = (e.target as Element | null)?.closest?.('[data-tether-box]');
                if (box) pictureRef.current?.();
              },
              true,
            );
            doc.addEventListener('submit', (e) => e.preventDefault(), true);
          }
          resolve();
        },
        { once: true },
      );
    });

    const report = () => {
      const now = performance.now();
      if (now - statsAt <= 1000) return;
      reported = {
        fps: Math.round((batches * 1000) / (now - statsAt)),
        latencyMs: batches ? Math.round(latencySum / batches) : 0,
        kbps: Math.round((bytes * 8) / (now - statsAt)),
        codec: 'html',
      };
      statsRef.current?.(reported);
      batches = 0;
      bytes = 0;
      latencySum = 0;
      statsAt = now;
    };

    /** The chain is broken (a gap, a patch that does not fit): ask for a snapshot of the same stream. */
    const resync = () => {
      broken = true;
      const now = performance.now();
      if (now - resyncAt < RESYNC_MS) return;
      resyncAt = now;
      void conn.request('view.mode', { mode: 'dom' }).catch(() => {});
    };

    const applyBatch = async (h: FrameHeader, payload: Uint8Array, stream: FrameStream) => {
      await ready;
      const text = await gunzip(payload);
      if (!gate.current(stream) || !mirror) return;
      let scroll: { x: number; y: number } | null = null;
      if (h.kind === BinKind.DomSnapshot) {
        scroll = mirror.load(JSON.parse(text) as DomSnapshot);
        broken = false;
      } else if (broken || h.seq !== lastSeq + 1) {
        resync();
      } else {
        const r = mirror.apply(JSON.parse(text) as DomPatch);
        if (!r.ok) resync();
        scroll = r.scroll;
      }
      lastSeq = h.seq;
      if (scroll) iframe.contentWindow?.scrollTo(scroll.x, scroll.y);
      const first = conn.paintedStreamId === null;
      conn.paintedStreamId = h.streamId;
      conn.keyboard.painted(h.streamId);
      if (first) firstRef.current?.(h.streamId);
      batches++;
      latencySum += Date.now() - h.captureTs;
      paintedAt = performance.now();
      report();
    };

    conn.onDom = (h, payload) => {
      const stream = gate.forFrame(h.streamId);
      if (!stream) return;
      bytes += payload.byteLength;
      // In order: a patch applies on top of the batch before it.
      chain = chain
        .then(() => applyBatch(h, payload, stream))
        .catch(() => {
          if (gate.current(stream)) resync();
        })
        .finally(() => {
          // Acked whatever happened: a broken chain is mended by a snapshot, not by a stalled window.
          if (gate.current(stream)) conn.send({ t: 'dom.ack', streamId: h.streamId, seq: h.seq });
        });
    };

    const clear = () => {
      gate.stop();
      conn.paintedStreamId = null;
      lastSeq = 0;
      broken = false;
      mirror?.clear();
    };
    const offs = [
      conn.on('view.started', ({ streamId, tabId, viewport }) => {
        conn.keyboard.started(streamId, tabId);
        // A resize of the same tab keeps the page on screen until its new snapshot replaces it.
        if (tabId !== lastTab) mirror?.clear();
        lastTab = tabId;
        conn.paintedStreamId = null;
        gate.start(streamId);
        lastSeq = 0;
        broken = false;
        setSize({ width: viewport.width, height: viewport.height });
      }),
      conn.on('view.stopped', ({ streamId }) => {
        if (!gate.forFrame(streamId)) return;
        conn.keyboard.stopped();
        lastTab = null;
        clear();
      }),
      conn.onState((state) => {
        if (state === 'open') return;
        conn.keyboard.stopped();
        lastTab = null;
        clear();
      }),
    ];
    // A still page sends no batches: report 0 per second once instead of the last rate.
    const idleTimer = window.setInterval(() => {
      const idle = idleStats(reported, performance.now() - paintedAt);
      if (!idle) return;
      reported = idle;
      batches = 0;
      bytes = 0;
      latencySum = 0;
      statsAt = performance.now();
      statsRef.current?.(idle);
    }, STATS_IDLE_MS / 3);
    return () => {
      conn.onDom = null;
      offs.forEach((off) => off());
      clearInterval(idleTimer);
      conn.keyboard.stopped();
      conn.paintedStreamId = null;
      gate.stop();
    };
  }, [conn]);

  return (
    <iframe
      ref={frameRef}
      class="dom-frame"
      title="Page (HTML mode)"
      sandbox="allow-same-origin"
      srcdoc={SHELL}
      referrerpolicy="no-referrer"
      style={size ? { width: `${size.width}px`, height: `${size.height}px` } : undefined}
    />
  );
}
