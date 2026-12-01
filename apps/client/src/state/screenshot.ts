import type { ScreenshotClip, ScreenshotViewport } from '@aside-tether/protocol';

export const FULL_CLIP: ScreenshotClip = { x: 0, y: 0, width: 1, height: 1 };
/** Minimum crop dimension along each axis (normalized 0..1) so tiny taps don't collapse the selection. */
export const MIN_CROP = 0.05;

export type CropHandle = 'nw' | 'ne' | 'sw' | 'se' | 'move';

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/** True when the selection covers meaningfully less than the full visible frame. */
export function isCropped(clip: ScreenshotClip): boolean {
  return clip.x > 0.002 || clip.y > 0.002 || clip.width < 0.996 || clip.height < 0.996;
}

/** Build a normalized crop rectangle from a drag between two points in `[0, 1]`. */
export function clipFromDrag(a: { x: number; y: number }, b: { x: number; y: number }): ScreenshotClip {
  const x1 = clamp01(Math.min(a.x, b.x));
  const y1 = clamp01(Math.min(a.y, b.y));
  const x2 = clamp01(Math.max(a.x, b.x));
  const y2 = clamp01(Math.max(a.y, b.y));
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

/** Commit a freshly drawn drag: tiny accidental drags reset to the full visible frame. */
export function commitDragClip(clip: ScreenshotClip): ScreenshotClip {
  if (clip.width < MIN_CROP || clip.height < MIN_CROP) return FULL_CLIP;
  return clip;
}

/** Resize or translate an existing crop rectangle, clamped to `[0, 1]` with `MIN_CROP` floor. */
export function adjustClip(start: ScreenshotClip, handle: CropHandle, dx: number, dy: number): ScreenshotClip {
  if (handle === 'move') {
    const x = Math.min(1 - start.width, Math.max(0, start.x + dx));
    const y = Math.min(1 - start.height, Math.max(0, start.y + dy));
    return { x, y, width: start.width, height: start.height };
  }
  let left = start.x;
  let right = start.x + start.width;
  let top = start.y;
  let bottom = start.y + start.height;

  if (handle === 'nw' || handle === 'sw') left = Math.min(right - MIN_CROP, Math.max(0, left + dx));
  if (handle === 'ne' || handle === 'se') right = Math.max(left + MIN_CROP, Math.min(1, right + dx));
  if (handle === 'nw' || handle === 'ne') top = Math.min(bottom - MIN_CROP, Math.max(0, top + dy));
  if (handle === 'sw' || handle === 'se') bottom = Math.max(top + MIN_CROP, Math.min(1, bottom + dy));

  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Pixel rectangle in natural image coordinates for a normalized clip. */
export function clipPixelRect(clip: ScreenshotClip, naturalWidth: number, naturalHeight: number): { x: number; y: number; width: number; height: number } {
  const x = Math.max(0, Math.min(naturalWidth - 1, Math.round(clip.x * naturalWidth)));
  const y = Math.max(0, Math.min(naturalHeight - 1, Math.round(clip.y * naturalHeight)));
  const width = Math.max(1, Math.min(naturalWidth - x, Math.round(clip.width * naturalWidth)));
  const height = Math.max(1, Math.min(naturalHeight - y, Math.round(clip.height * naturalHeight)));
  return { x, y, width, height };
}

/** Human-friendly PNG filename: `aside-tether-<host>-<viewport>[-full]-YYYYMMDD-HHMMSS.png`. */
export function screenshotFilename(pageUrl: string | undefined, viewport: ScreenshotViewport, fullPage: boolean, now = new Date()): string {
  let host = 'page';
  if (pageUrl) {
    try {
      const h = new URL(pageUrl).hostname.replace(/^www\./, '');
      const clean = h.replace(/[^a-z0-9-]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase();
      if (clean) host = clean.slice(0, 32);
    } catch {
      /* invalid URL: keep default */
    }
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `aside-tether-${host}-${viewport}${fullPage ? '-full' : ''}-${stamp}.png`;
}

/**
 * What to tell the user about a full-page shot that the bridge marked as cut (the page is taller
 * than the browser puts in one picture); null when the picture holds the whole page.
 */
export function truncationNotice(res: { height: number; truncated?: boolean; capturedHeight?: number; totalHeight?: number }): string | null {
  if (!res.truncated) return null;
  const saved = res.capturedHeight && res.capturedHeight > 0 ? res.capturedHeight : res.height;
  const of = res.totalHeight && res.totalHeight > saved ? ` of ${res.totalHeight}` : '';
  return `Page too tall — saved the top ${saved}${of} px`;
}

/** Crop a loaded full-resolution PNG image on an offscreen canvas without downscaling. */
export async function cropImageToBlob(img: HTMLImageElement, clip: ScreenshotClip): Promise<Blob> {
  const rect = clipPixelRect(clip, img.naturalWidth, img.naturalHeight);
  const canvas = document.createElement('canvas');
  canvas.width = rect.width;
  canvas.height = rect.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D unavailable');
  ctx.drawImage(img, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not encode PNG'))), 'image/png');
  });
}

/** True when this browser can open the native share sheet with a PNG file. */
export function canShareFile(file: File): boolean {
  try {
    return typeof navigator !== 'undefined' && typeof navigator.share === 'function' && (!navigator.canShare || navigator.canShare({ files: [file] }));
  } catch {
    return false;
  }
}

export function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5_000);
}

/** Open the native share sheet with `file`; fall back to download when unavailable or rejected (except user cancel). */
export async function shareOrDownload(file: File, title: string): Promise<'shared' | 'cancelled' | 'downloaded'> {
  if (canShareFile(file)) {
    try {
      await navigator.share({ files: [file], title });
      return 'shared';
    } catch (e) {
      if ((e as { name?: string })?.name === 'AbortError') return 'cancelled';
      // Fall through to direct download on platforms where file sharing rejects at runtime.
    }
  }
  triggerDownload(file, file.name);
  return 'downloaded';
}
