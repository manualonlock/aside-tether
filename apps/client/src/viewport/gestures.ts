import type { TouchPoint } from '@aside-tether/protocol';
import type { BridgeConnection } from '../net/connection.ts';

/** Where the last frame was painted inside the canvas (CSS px), and which stream it belonged to. */
export interface DrawnRect {
  x: number;
  y: number;
  w: number;
  h: number;
  streamId: number;
}

const MOVE_THROTTLE_MS = 33;
const TAP_SLOP_PX = 8;

/**
 * Pointer -> protocol input. Coordinates are normalised to the painted frame, so the bridge
 * can map them onto the remote CSS viewport regardless of phone dpr or letterboxing.
 *
 *  touch=true  (CDP): every finger is forwarded as touch start/move/end; the page scrolls natively.
 *  touch=false (REPL): taps become a click (start+end on release); drags become scroll deltas.
 */
export function attachGestures(el: HTMLElement, conn: BridgeConnection, rect: () => DrawnRect, touch: () => boolean) {
  const active = new Map<number, { x: number; y: number }>();
  let downAt: { x: number; y: number } | null = null;
  let scrolling = false;
  let lastMoveSent = 0;
  let moveTimer: number | undefined;
  let pendingScroll = { dx: 0, dy: 0, x: 0, y: 0 };
  let scrollTimer: number | undefined;

  const norm = (e: PointerEvent | WheelEvent) => {
    const b = el.getBoundingClientRect();
    const r = rect();
    return { x: (e.clientX - b.left - r.x) / (r.w || 1), y: (e.clientY - b.top - r.y) / (r.h || 1) };
  };
  const points = (): TouchPoint[] => [...active].map(([id, p]) => ({ id, ...p }));
  const sendTouch = (phase: 'start' | 'move' | 'end' | 'cancel', pts: TouchPoint[]) =>
    conn.send({ t: 'input.touch', streamId: rect().streamId, phase, points: pts });

  const flushMove = () => {
    clearTimeout(moveTimer);
    moveTimer = undefined;
    lastMoveSent = performance.now();
    sendTouch('move', points());
  };

  const flushScroll = () => {
    scrollTimer = undefined;
    const { dx, dy, x, y } = pendingScroll;
    if (dx || dy) conn.send({ t: 'input.scroll', streamId: rect().streamId, x, y, dx, dy });
    pendingScroll = { dx: 0, dy: 0, x, y };
  };
  const queueScroll = (x: number, y: number, dx: number, dy: number) => {
    pendingScroll = { x, y, dx: pendingScroll.dx + dx, dy: pendingScroll.dy + dy };
    // One scroll per display frame: the page repaints (and the screencast sends) at that rate.
    scrollTimer ??= requestAnimationFrame(flushScroll);
  };

  const onDown = (e: PointerEvent) => {
    if (rect().streamId === -1) return;
    el.setPointerCapture(e.pointerId);
    const p = norm(e);
    active.set(e.pointerId, p);
    if (touch()) return sendTouch('start', points());
    downAt = { x: e.clientX, y: e.clientY };
    scrolling = false;
  };

  const onMove = (e: PointerEvent) => {
    if (!active.has(e.pointerId)) return;
    const prev = active.get(e.pointerId)!;
    const p = norm(e);
    active.set(e.pointerId, p);
    if (touch()) {
      const since = performance.now() - lastMoveSent;
      if (since >= MOVE_THROTTLE_MS) flushMove();
      else moveTimer ??= window.setTimeout(flushMove, MOVE_THROTTLE_MS - since);
      return;
    }
    if (downAt && Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > TAP_SLOP_PX) scrolling = true;
    if (scrolling) queueScroll(p.x, p.y, prev.x - p.x, prev.y - p.y); // finger up => content scrolls down
  };

  const onUp = (e: PointerEvent, cancelled = false) => {
    if (!active.has(e.pointerId)) return;
    const p = norm(e);
    active.delete(e.pointerId);
    if (touch()) {
      if (moveTimer !== undefined) flushMove();
      return sendTouch(cancelled ? 'cancel' : 'end', [{ id: e.pointerId, ...p }]);
    }
    if (!scrolling && !cancelled) {
      sendTouch('start', [{ id: e.pointerId, ...p }]);
      sendTouch('end', [{ id: e.pointerId, ...p }]);
    }
    if (scrollTimer !== undefined) {
      cancelAnimationFrame(scrollTimer);
      flushScroll();
    }
    downAt = null;
  };

  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const r = rect();
    if (r.streamId === -1) return;
    const p = norm(e);
    queueScroll(p.x, p.y, e.deltaX / (r.w || 1), e.deltaY / (r.h || 1));
  };

  const up = (e: PointerEvent) => onUp(e);
  const cancel = (e: PointerEvent) => onUp(e, true);
  el.addEventListener('pointerdown', onDown);
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', cancel);
  el.addEventListener('wheel', onWheel, { passive: false });
  const reset = () => {
    active.clear();
    downAt = null;
    scrolling = false;
    lastMoveSent = 0;
    clearTimeout(moveTimer);
    moveTimer = undefined;
    if (scrollTimer !== undefined) cancelAnimationFrame(scrollTimer);
    scrollTimer = undefined;
    pendingScroll = { dx: 0, dy: 0, x: 0, y: 0 };
  };
  const detach = () => {
    el.removeEventListener('pointerdown', onDown);
    el.removeEventListener('pointermove', onMove);
    el.removeEventListener('pointerup', up);
    el.removeEventListener('pointercancel', cancel);
    el.removeEventListener('wheel', onWheel);
  };
  return { reset, detach };
}
