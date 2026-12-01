import type { ScreenshotClip, ScreenshotViewport } from '@aside-tether/protocol';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { BridgeConnection } from '../net/connection.ts';
import {
  FULL_CLIP,
  adjustClip,
  canShareFile,
  clipFromDrag,
  clipPixelRect,
  commitDragClip,
  cropImageToBlob,
  isCropped,
  screenshotFilename,
  shareOrDownload,
  triggerDownload,
  truncationNotice,
  type CropHandle,
} from '../state/screenshot.ts';
import { IconClose, IconDesktop, IconDownload, IconPhone, IconShare } from './icons.tsx';

interface Props {
  conn: BridgeConnection;
  initialViewport: ScreenshotViewport;
  tabId: string | null;
  pageUrl?: string;
  pageTitle?: string;
  onClose: () => void;
  onNotify: (msg: string) => void;
}

interface Captured {
  url: string;
  blob: Blob;
  width: number;
  height: number;
  viewport: { width: number; height: number };
  /** The picture holds only the top of a very tall page: what to tell the user. */
  cut: string | null;
}

type DragState =
  | { kind: 'draw'; pointerId: number; start: { x: number; y: number } }
  | { kind: CropHandle; pointerId: number; start: { x: number; y: number }; startClip: ScreenshotClip };

export function ScreenshotOverlay({ conn, initialViewport, tabId, pageUrl, pageTitle, onClose, onNotify }: Props) {
  const [viewport, setViewport] = useState<ScreenshotViewport>(initialViewport);
  const [fullPage, setFullPage] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [shot, setShot] = useState<Captured | null>(null);
  const [clip, setClip] = useState<ScreenshotClip>(FULL_CLIP);
  const [dragging, setDragging] = useState(false);
  const [imgLoaded, setImgLoaded] = useState(false);
  const [readyFile, setReadyFile] = useState<File | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [retryTick, setRetryTick] = useState(0);

  const stageRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const reqSeq = useRef(0);
  const cropSeq = useRef(0);
  const shotUrlRef = useRef<string | null>(null);

  // Escape closes the overlay on hardware keyboards.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Measure the center stage so the visible-mode crop frame matches the image pixel-for-pixel.
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      setStageSize({ w: Math.max(0, r.width - 24), h: Math.max(0, r.height - 24) });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Revoke any active object URL when unmounting.
  useEffect(
    () => () => {
      if (shotUrlRef.current) {
        URL.revokeObjectURL(shotUrlRef.current);
        shotUrlRef.current = null;
      }
    },
    [],
  );

  // Capture a lossless PNG whenever the viewport, full-page mode, or Retry changes.
  useEffect(() => {
    const seq = ++reqSeq.current;
    setLoading(true);
    setError(null);
    setClip(FULL_CLIP);
    setImgLoaded(false);
    setReadyFile(null);

    void (async () => {
      try {
        const res = await conn.request('tab.screenshot', {
          ...(tabId ? { targetId: tabId } : {}),
          viewport,
          fullPage,
        });
        if (seq !== reqSeq.current) return;
        const blob = await conn.fetchScreenshot(res.id);
        if (seq !== reqSeq.current) return;
        const url = URL.createObjectURL(blob);
        if (shotUrlRef.current) URL.revokeObjectURL(shotUrlRef.current);
        shotUrlRef.current = url;
        setShot({ url, blob, width: res.width, height: res.height, viewport: res.viewport, cut: truncationNotice(res) });
        setLoading(false);
      } catch (e) {
        if (seq !== reqSeq.current) return;
        setLoading(false);
        setError((e as Error).message || 'Screenshot failed');
      }
    })();
  }, [conn, tabId, viewport, fullPage, retryTick]);

  // Keep the output File ready ahead of the Share tap so iOS Safari's user-gesture requirement never expires.
  useEffect(() => {
    if (!shot || dragging) return;
    const seq = ++cropSeq.current;
    const filename = screenshotFilename(pageUrl, viewport, fullPage);
    if (fullPage || !isCropped(clip)) {
      setPreparing(false);
      setReadyFile(new File([shot.blob], filename, { type: 'image/png' }));
      return;
    }
    const img = imgRef.current;
    if (!img || !imgLoaded || !img.naturalWidth) return;
    setPreparing(true);
    void cropImageToBlob(img, clip).then(
      (blob) => {
        if (seq !== cropSeq.current) return;
        setReadyFile(new File([blob], filename, { type: 'image/png' }));
        setPreparing(false);
      },
      (e) => {
        if (seq !== cropSeq.current) return;
        setPreparing(false);
        onNotify((e as Error).message || 'Could not crop screenshot');
      },
    );
  }, [shot, clip, dragging, fullPage, imgLoaded, pageUrl, viewport, onNotify]);

  const cropped = !fullPage && isCropped(clip);
  const pixelSize = useMemo(() => {
    if (!shot) return null;
    if (!cropped) return { width: shot.width, height: shot.height };
    const r = clipPixelRect(clip, shot.width, shot.height);
    return { width: r.width, height: r.height };
  }, [shot, clip, cropped]);

  // Fitted CSS pixel box for the image in Visible mode (exact 1:1 coordinate frame for crop handles).
  const frameBox = useMemo(() => {
    if (!shot || fullPage || stageSize.w <= 0 || stageSize.h <= 0) return null;
    const scale = Math.min(stageSize.w / shot.width, stageSize.h / shot.height);
    return {
      width: Math.max(1, Math.floor(shot.width * scale)),
      height: Math.max(1, Math.floor(shot.height * scale)),
    };
  }, [shot, fullPage, stageSize]);

  const pointOf = (e: PointerEvent): { x: number; y: number } => {
    const r = frameRef.current!.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
      y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
    };
  };

  const beginDrag = (e: PointerEvent, kind: 'draw' | CropHandle) => {
    if (loading || fullPage || !frameRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    frameRef.current.setPointerCapture(e.pointerId);
    const start = pointOf(e);
    if (kind === 'draw') {
      dragRef.current = { kind: 'draw', pointerId: e.pointerId, start };
      setClip({ x: start.x, y: start.y, width: 0, height: 0 });
    } else {
      dragRef.current = { kind, pointerId: e.pointerId, start, startClip: clip };
    }
    setDragging(true);
  };

  const onFrameMove = (e: PointerEvent) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId || !frameRef.current) return;
    const pt = pointOf(e);
    if (d.kind === 'draw') {
      setClip(clipFromDrag(d.start, pt));
    } else {
      setClip(adjustClip(d.startClip, d.kind, pt.x - d.start.x, pt.y - d.start.y));
    }
  };

  const endDrag = (e: PointerEvent) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (d.kind === 'draw') {
      const pt = pointOf(e);
      setClip(commitDragClip(clipFromDrag(d.start, pt)));
    }
  };

  const canShare = readyFile ? canShareFile(readyFile) : false;

  const onShare = useCallback(() => {
    if (!readyFile) return;
    const title = pageTitle?.trim() || 'Screenshot';
    void shareOrDownload(readyFile, title).then((outcome) => {
      if (outcome === 'downloaded') onNotify(`Saved ${readyFile.name}`);
    });
  }, [readyFile, pageTitle, onNotify]);

  const onSave = useCallback(() => {
    if (!readyFile) return;
    triggerDownload(readyFile, readyFile.name);
    onNotify(`Saved ${readyFile.name}`);
  }, [readyFile, onNotify]);

  const statusText = fullPage
    ? `Capturing full ${viewport} page…`
    : viewport === 'desktop'
      ? 'Capturing desktop view…'
      : 'Capturing…';

  return (
    <div class="shot-overlay" role="dialog" aria-modal="true" aria-label="Screenshot">
      <header class="shot-head">
        <button type="button" class="shot-icon" aria-label="Close screenshot" onClick={onClose}>
          <IconClose size={20} />
        </button>
        <div class="segmented shot-vp" role="radiogroup" aria-label="Viewport">
          <button
            type="button"
            role="radio"
            aria-checked={viewport === 'phone'}
            class={viewport === 'phone' ? 'on' : ''}
            disabled={loading}
            onClick={() => viewport !== 'phone' && setViewport('phone')}
          >
            <IconPhone size={15} />
            Phone
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={viewport === 'desktop'}
            class={viewport === 'desktop' ? 'on' : ''}
            disabled={loading}
            onClick={() => viewport !== 'desktop' && setViewport('desktop')}
          >
            <IconDesktop size={15} />
            Desktop
          </button>
        </div>
        <span class="shot-dims" aria-live="polite">
          {pixelSize && !loading ? `${pixelSize.width}×${pixelSize.height}` : ''}
        </span>
      </header>

      <div class={`shot-stage${fullPage ? ' full' : ''}`} ref={stageRef}>
        {loading && (
          <div class="shot-state">
            <span class="spinner" aria-hidden="true" />
            <span>{statusText}</span>
          </div>
        )}
        {!loading && error && (
          <div class="shot-state">
            <p class="shot-err">{error}</p>
            <button type="button" class="pill small" onClick={() => setRetryTick((n) => n + 1)}>
              Retry
            </button>
          </div>
        )}
        {!loading && !error && shot && fullPage && (
          <div class="shot-scroll">
            <img src={shot.url} alt="Full page screenshot" class="shot-full-img" draggable={false} />
          </div>
        )}
        {!loading && !error && shot && !fullPage && frameBox && (
          <div
            ref={frameRef}
            class="shot-frame"
            style={{ width: `${frameBox.width}px`, height: `${frameBox.height}px` }}
            onPointerDown={(e) => beginDrag(e, 'draw')}
            onPointerMove={onFrameMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          >
            <img
              ref={imgRef}
              src={shot.url}
              alt="Page screenshot"
              class="shot-img"
              draggable={false}
              onLoad={() => setImgLoaded(true)}
            />
            {(cropped || dragging) && (
              <div
                class={`shot-crop${dragging ? ' dragging' : ''}`}
                style={{
                  left: `${clip.x * 100}%`,
                  top: `${clip.y * 100}%`,
                  width: `${clip.width * 100}%`,
                  height: `${clip.height * 100}%`,
                }}
                onPointerDown={(e) => beginDrag(e, 'move')}
              >
                <span class="shot-grid" aria-hidden="true" />
                {(['nw', 'ne', 'sw', 'se'] as const).map((h) => (
                  <span
                    key={h}
                    class={`shot-handle ${h}`}
                    onPointerDown={(e) => beginDrag(e, h)}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <footer class="shot-foot">
        {!loading && !error && shot && !fullPage && !cropped && (
          <p class="shot-hint">Drag on the image to select an area</p>
        )}
        {!loading && !error && shot?.cut && (
          <p class="shot-hint" role="status">
            {shot.cut}
          </p>
        )}
        <div class="shot-bar">
          <div class="segmented shot-area" role="radiogroup" aria-label="Area">
            <button
              type="button"
              role="radio"
              aria-checked={!fullPage}
              class={!fullPage ? 'on' : ''}
              disabled={loading}
              onClick={() => {
                if (fullPage) setFullPage(false);
                else setClip(FULL_CLIP);
              }}
            >
              Visible area
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={fullPage}
              class={fullPage ? 'on' : ''}
              disabled={loading}
              onClick={() => !fullPage && setFullPage(true)}
            >
              Full page
            </button>
          </div>
          {cropped && (
            <button type="button" class="pill small ghost shot-reset" onClick={() => setClip(FULL_CLIP)}>
              Reset
            </button>
          )}
        </div>
        <div class="shot-actions">
          {canShare && (
            <button
              type="button"
              class="pill ghost shot-save"
              aria-label="Save PNG"
              disabled={loading || preparing || !readyFile}
              onClick={onSave}
            >
              <IconDownload size={18} />
              Save
            </button>
          )}
          <button
            type="button"
            class="pill shot-primary"
            disabled={loading || preparing || !readyFile}
            onClick={onShare}
          >
            {canShare ? <IconShare size={18} /> : <IconDownload size={18} />}
            {preparing ? 'Preparing…' : canShare ? 'Share' : 'Save PNG'}
          </button>
        </div>
      </footer>
    </div>
  );
}
