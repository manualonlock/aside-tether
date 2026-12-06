import { BinKind, type DomPatch, type DomSnapshot, type FrameHeader } from '@aside-tether/protocol';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { BridgeConnection } from '../net/connection.ts';
import { idleStats, noStats, STATS_IDLE_MS, type VideoStats } from '../state/video.ts';
import { FrameGate, type FrameStream } from '../viewport/frame-gate.ts';
import { DomMirror, FOCUS_ATTR } from './dom-apply.ts';
import { ScrollPins, ScrollSync, TapLedger, boxTapAction, isEditable, refusalText, tapTarget, type ScrollPos } from './dom-input.ts';

interface Props {
  conn: BridgeConnection;
  onStats?: (s: VideoStats) => void;
  /** Called once per stream, when its first snapshot is on screen. */
  onFirstFrame?: (streamId: number) => void;
  /** A canvas/video/iframe placeholder was tapped: the user wants the picture of the tab. */
  onShowPicture?: () => void;
  /** Open (a tap on a field) or close (a new page with no field in focus) the phone keyboard. */
  onKeyboard?: (open: boolean) => void;
  /** A short message for the user (a tap the laptop refused). */
  onNotice?: (text: string) => void;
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
/** The phone's scroll positions go to the laptop at most this often (latest per node). */
const SCROLL_SEND_MS = 50;
/** Focus that lands on a field this long after a tap opens the keyboard (the page focused it late). */
const FOCUS_AFTER_TAP_MS = 3000;

async function gunzip(bytes: Uint8Array): Promise<string> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

/**
 * HTML mode (M16): the laptop tab's DOM, rebuilt in a script-less sandboxed frame from the bridge's
 * DomSnapshot / DomPatch batches (dom-apply.ts). The frame is sized to the tab's viewport (Phone
 * display: this stage), so the layout matches. Each batch is acked after it is applied, which is the
 * bridge's flow control.
 *
 * Interaction (Phase 2, dom-input.ts): the frame runs no script, so this page listens on it. A tap
 * becomes `dom.tap` (the laptop clicks that node, after checking it is still what the phone showed);
 * a tap on a field also opens the phone keyboard (KeyboardProxy), whose text the laptop types and
 * whose values come back as `prop` ops. Scrolling is native here and the laptop follows
 * (`dom.scroll`); the laptop's own positions are held back while the user scrolls (no echo).
 */
export function DomView({ conn, onStats, onFirstFrame, onShowPicture, onKeyboard, onNotice }: Props) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const firstRef = useRef(onFirstFrame);
  firstRef.current = onFirstFrame;
  const statsRef = useRef(onStats);
  statsRef.current = onStats;
  const pictureRef = useRef(onShowPicture);
  pictureRef.current = onShowPicture;
  const keyboardRef = useRef(onKeyboard);
  keyboardRef.current = onKeyboard;
  const noticeRef = useRef(onNotice);
  noticeRef.current = onNotice;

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
    // Input (Phase 2).
    const sync = new ScrollSync();
    let heldTimer: number | undefined;
    const outbox = new Map<number, { x: number; y: number }>();
    let outTimer: number | undefined;
    let tappedAt = Number.NEGATIVE_INFINITY;
    /** Stats: the last tap still waits for its first change on screen (null: none). */
    let tapWaits: number | null = null;
    let tapMs: number | undefined;
    const tapShown = () => {
      if (tapWaits === null) return;
      tapMs = Math.round(performance.now() - tapWaits);
      tapWaits = null;
      reported = { ...reported, codec: 'html', tapMs };
      statsRef.current?.(reported);
    };
    /** Which tap opened the keyboard (closed again if the laptop refuses that tap, not an older one). */
    const taps = new TapLedger();

    const win = () => iframe.contentWindow;
    const writeScroll = (it: ScrollPos) => {
      if (it.i === 0) win()?.scrollTo(it.x, it.y);
      else mirror?.setScroll(it.i, it.x, it.y);
    };
    /** H2: laptop positions are put back until they hold (a scroller without its layout yet clamps them to 0). */
    const pins = new ScrollPins();
    let pinFrame: number | undefined;
    const readScroll = (i: number) => {
      if (i !== 0) return mirror?.scrollOf(i) ?? null;
      const w = win();
      return w ? { x: w.scrollX, y: w.scrollY } : null;
    };
    const pinTick = () => {
      pinFrame = undefined;
      if (pins.tick(performance.now(), readScroll, writeScroll)) pinFrame = requestAnimationFrame(pinTick);
    };
    const unpin = () => {
      pins.clear();
      if (pinFrame !== undefined) cancelAnimationFrame(pinFrame);
      pinFrame = undefined;
    };
    /** Laptop scroll positions on screen (node 0: the window). */
    const applyScrolls = (items: readonly ScrollPos[]) => {
      for (const it of items) writeScroll(it);
      if (!items.length) return;
      pins.set(items, performance.now());
      pinFrame ??= requestAnimationFrame(pinTick);
    };
    const releaseHeld = () => {
      clearTimeout(heldTimer);
      heldTimer = undefined;
      const due = sync.dueIn(performance.now());
      if (due === null) return;
      heldTimer = window.setTimeout(() => {
        applyScrolls(sync.release(performance.now()));
        releaseHeld();
      }, due + 16);
    };
    const laptopScrolls = (items: readonly ScrollPos[]) => {
      if (!items.length) return;
      applyScrolls(sync.incoming(items, performance.now()));
      releaseHeld();
    };

    const flushScrolls = () => {
      outTimer = undefined;
      const streamId = conn.paintedStreamId;
      const doc = mirror?.docId;
      if (streamId !== null && doc !== null && doc !== undefined) {
        for (const [node, p] of outbox) conn.send({ t: 'dom.scroll', streamId, doc, node, x: Math.max(0, Math.round(p.x)), y: Math.max(0, Math.round(p.y)) });
      }
      outbox.clear();
    };
    const onScroll = (e: Event) => {
      if (!mirror || !sync.scrolled(performance.now())) return;
      const doc = mirror.doc;
      const t = e.target as Node | null;
      if (!t) return;
      if (t === doc || t === doc.documentElement || t === doc.scrollingElement) {
        const w = win();
        if (w) outbox.set(0, { x: w.scrollX, y: w.scrollY });
      } else if (t.nodeType === 9) {
        // A frame's window (F1): its #doc id.
        const node = mirror.idOf(t);
        const w = (t as Document).defaultView;
        if (node === undefined || !w) return;
        outbox.set(node, { x: w.scrollX, y: w.scrollY });
      } else if (t.nodeType === 1) {
        const node = mirror.idOf(t);
        if (node === undefined) return;
        outbox.set(node, { x: (t as Element).scrollLeft, y: (t as Element).scrollTop });
      } else return;
      outTimer ??= window.setTimeout(flushScrolls, SCROLL_SEND_MS);
    };

    const onTap = (e: MouseEvent) => {
      const streamId = conn.paintedStreamId;
      const doc = mirror?.docId;
      if (!mirror || streamId === null || doc === null || doc === undefined) return;
      // Native drop-downs would open on the phone only (the mirror's select is inert).
      const at = (e.target as Node | null)?.ownerDocument ?? mirror.doc;
      const sel = [...at.querySelectorAll('select')].find((s) => {
        const r = s.getBoundingClientRect();
        return e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom;
      });
      if (sel) return void noticeRef.current?.("Drop-down lists don't work in HTML mode yet.");
      const target = tapTarget(e.composedPath(), mirror, e.clientX, e.clientY);
      if (!target) return;
      const editable = isEditable(target.el);
      conn.send({ t: 'dom.tap', streamId, doc, node: target.node, fx: target.fx, fy: target.fy, text: target.text, tap: taps.sent(editable) });
      tappedAt = performance.now();
      tapWaits = tappedAt;
      if (editable) keyboardRef.current?.(true);
    };

    const ready = new Promise<void>((resolve) => {
      iframe.addEventListener(
        'load',
        () => {
          const doc = iframe.contentDocument;
          /** Input listeners on the mirror's document, and on each frame document in it (F1: events stay in their frame). */
          const listen = (doc: Document) => {
            // Nothing in the mirror navigates or submits; a placeholder offers the picture instead (F2: a canvas still is clicked, but its corner badge).
            doc.addEventListener(
              'click',
              (e) => {
                e.preventDefault();
                const box = (e.target as Element | null)?.closest?.('[data-tether-box]');
                if (box && boxTapAction(box, e.clientX, e.clientY) === 'picture') pictureRef.current?.();
                else onTap(e);
              },
              true,
            );
            doc.addEventListener('submit', (e) => e.preventDefault(), true);
            doc.addEventListener('scroll', onScroll, { capture: true, passive: true });
            const touch = (down: boolean | undefined) => (e: Event) => {
              const left = (e as TouchEvent).touches?.length ?? 0;
              sync.gesture(performance.now(), down === false ? left > 0 : down);
              unpin();
            };
            doc.addEventListener('touchstart', touch(true), { capture: true, passive: true });
            doc.addEventListener('touchmove', touch(undefined), { capture: true, passive: true });
            doc.addEventListener('touchend', touch(false), { capture: true, passive: true });
            doc.addEventListener('touchcancel', touch(false), { capture: true, passive: true });
            doc.addEventListener(
              'wheel',
              () => {
                sync.gesture(performance.now());
                unpin();
              },
              { capture: true, passive: true },
            );
            doc.addEventListener(
              'pointerdown',
              () => {
                sync.gesture(performance.now());
                unpin();
              },
              { capture: true, passive: true },
            );
          };
          if (doc) {
            mirror = new DomMirror(doc);
            mirror.onShadow = (root) => root.addEventListener('scroll', onScroll, { capture: true, passive: true });
            mirror.onFrameDoc = listen;
            listen(doc);
          }
          resolve();
        },
        { once: true },
      );
    });

    /** Focus moved to a field on the laptop right after a tap (the page opened an editor): type there. */
    const focusMoved = (focused: readonly Element[]) => {
      if (focused.some(isEditable) && performance.now() - tappedAt < FOCUS_AFTER_TAP_MS) keyboardRef.current?.(true);
    };

    const report = () => {
      const now = performance.now();
      if (now - statsAt <= 1000) return;
      reported = {
        fps: Math.round((batches * 1000) / (now - statsAt)),
        latencyMs: batches ? Math.round(latencySum / batches) : 0,
        kbps: Math.round((bytes * 8) / (now - statsAt)),
        codec: 'html',
        ...(tapMs !== undefined ? { tapMs } : {}),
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
      if (h.kind === BinKind.DomSnapshot) {
        const snap = JSON.parse(text) as DomSnapshot;
        const before = mirror.docId;
        const scroll = mirror.load(snap);
        broken = false;
        pins.clear(); // the old ids are gone

        // Rebuilt elements start at 0,0: theirs apply now. The window keeps the user's place while they scroll.
        applyScrolls(snap.scrolls ?? []);
        laptopScrolls([{ i: 0, ...scroll }]);
        const focused = [...mirror.doc.querySelectorAll(`[${FOCUS_ATTR}]`)];
        focusMoved(focused);
        // Another page and no field in focus there (a search was sent): the keyboard has no use.
        if (before !== null && before !== snap.doc && !focused.some(isEditable)) keyboardRef.current?.(false);
        if (before !== snap.doc) tapShown();
      } else if (broken || h.seq !== lastSeq + 1) {
        resync();
      } else {
        const patch = JSON.parse(text) as DomPatch;
        const r = mirror.apply(patch);
        if (!r.ok) resync();
        if (patch.ops.some((o) => o.o !== 'scroll')) tapShown();
        laptopScrolls(r.scroll ? [{ i: 0, ...r.scroll }, ...r.scrolls] : r.scrolls);
        focusMoved(r.focused);
      }
      lastSeq = h.seq;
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
      sync.reset();
      unpin();
      outbox.clear();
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
      conn.on('dom.tapped', (m) => {
        if (m.ok) return;
        // The answer may be for an older tap than the last one (answers can overtake each other).
        const was = taps.refused(m.tap);
        if (was.latest) tapWaits = null;
        noticeRef.current?.(refusalText(m.reason));
        // The field was not focused on the laptop: typing would go somewhere else.
        if (was.keyboard) keyboardRef.current?.(false);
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
      clearTimeout(heldTimer);
      clearTimeout(outTimer);
      unpin();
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
