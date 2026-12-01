import type { EventEmitter } from 'node:events';
import type { Capabilities, Codec, DialogInfo, DomNode, DomOp, DomTapRefusal, DriverKind, KeyName, Modifiers, NavAction, PageState, ScreenshotClip, ScreenshotViewport, TabInfo, Viewport } from '@aside-tether/protocol';

/** A captured frame, already decoded from base64. */
export interface RawFrame {
  data: Buffer;
  codec: Codec;
  /** CSS viewport the frame represents (for input mapping on the phone). */
  viewport: { width: number; height: number };
  ts: number;
}

/**
 * HTML mode (M16): one DOM take of the streamed tab. `snap` is the whole document (a keyframe);
 * `patch` applies on top of the take before it. URLs are still the page's own (the hub rewrites them).
 * A patch's `base` and `url` are the page's at that take (pushState or a new `<base>` changed them
 * since the snapshot); missing: as in the take before.
 */
export type RawDom =
  | {
      kind: 'snap';
      doc: number;
      url: string;
      base: string;
      root: DomNode;
      styles: string[];
      scroll: { x: number; y: number };
      scrolls?: { i: number; x: number; y: number }[];
      viewport: { width: number; height: number };
      ts: number;
    }
  | { kind: 'patch'; doc: number; base?: string; url?: string; ops: DomOp[]; viewport: { width: number; height: number }; ts: number };

/** HTML mode: a phone tap on mirrored node `node` of document `doc` in tab `tabId` (see `dom.tap`). */
export interface DomTap {
  tabId: string;
  doc: number;
  node: number;
  fx: number;
  fy: number;
  text?: string;
}

/** `detail`: for the bridge log only (what covered the point). */
export type DomTapResult = { ok: true } | { ok: false; reason: DomTapRefusal; detail?: string };

/** HTML mode: the phone scrolled the window (node 0) or an element of `doc` to x, y (CSS px). */
export interface DomScroll {
  tabId: string;
  doc: number;
  node: number;
  x: number;
  y: number;
}

/** A resource fetched by the browser itself (its cookies), for /res (server/resources.ts). */
export interface BrowserResource {
  status: number;
  type: string;
  body: Buffer;
  url: string;
}

export interface ScreenshotOptions {
  targetId?: string;
  viewport: ScreenshotViewport;
  clip?: ScreenshotClip;
  fullPage?: boolean;
}

export interface CapturedScreenshot {
  data: Buffer;
  width: number;
  height: number;
  viewport: { width: number; height: number };
  tabId: string;
  /** A full-page shot that holds only the top of the page (see shotTruncation); absent when it holds all of it. */
  truncated?: ShotTruncation;
}

/** In PNG pixels: the height in the picture, and the height the whole area asked for would take. */
export interface ShotTruncation {
  capturedHeight: number;
  totalHeight: number;
}

/**
 * A browser puts only so much of a tall page in one picture (16384 px in Chromium) and says nothing
 * about the rest. `asked` is the area that was shot, in CSS px, with the page's pixel ratio (0 =
 * unknown); `png` is what came back. The scale is the smaller of the pixel ratio and what the PNG's
 * width shows, so a picture taken at another scale than expected is never called cut. Null = the
 * picture holds everything, or it cannot be told (not a PNG, no size).
 */
export function shotTruncation(png: Buffer, asked: { width: number; height: number; dpr: number }): ShotTruncation | null {
  const { width, height } = pngDimensions(png, { width: 0, height: 0 });
  if (!width || !height || !(asked.width > 0) || !(asked.height > 0)) return null;
  const scale = Math.min(asked.dpr > 0 ? asked.dpr : Infinity, width / asked.width);
  const totalHeight = Math.round(asked.height * scale);
  // Two CSS px of slack: page heights and pixel ratios are fractions, pictures are whole pixels.
  if (height + Math.ceil(2 * scale) >= totalHeight) return null;
  return { capturedHeight: height, totalHeight };
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Read pixel dimensions from a PNG's IHDR chunk; falls back for non-PNG test buffers. */
export function pngDimensions(buf: Buffer, fallback: { width: number; height: number }): { width: number; height: number } {
  if (buf.length >= 24 && buf.subarray(0, 8).equals(PNG_SIG)) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0) return { width, height };
  }
  return fallback;
}

/** Convert a normalized clip (0..1) into CSS pixel coordinates inside `size`. */
export function clipToCssRect(clip: ScreenshotClip, size: { width: number; height: number }): { x: number; y: number; width: number; height: number } {
  const x = Math.max(0, Math.min(size.width - 1, Math.round(clip.x * size.width)));
  const y = Math.max(0, Math.min(size.height - 1, Math.round(clip.y * size.height)));
  const width = Math.max(1, Math.min(size.width - x, Math.round(clip.width * size.width)));
  const height = Math.max(1, Math.min(size.height - y, Math.round(clip.height * size.height)));
  return { x, y, width, height };
}

/** Input in remote CSS pixels (the hub de-normalises client coordinates). */
export type DriverInput =
  | { type: 'touch'; phase: 'start' | 'move' | 'end' | 'cancel'; points: { id: number; x: number; y: number }[] }
  | { type: 'scroll'; x: number; y: number; dx: number; dy: number }
  | { type: 'text'; text: string }
  | { type: 'key'; key: KeyName; modifiers: Modifiers };

export interface StreamOptions {
  tabId?: string;
  viewport: Viewport;
  quality: number;
  maxFps: number;
}

export interface DriverEvents {
  frame: [RawFrame];
  tabs: [TabInfo[]];
  page: [PageState];
  dialog: [DialogInfo];
  dialogClosed: [string];
  /** The attached tab went away (closed/crashed); the hub ends the stream. */
  streamLost: [string];
  /** The streamed tab stopped producing frames: `reloaded` = it was reloaded to recover. */
  stalled: [tabId: string, reloaded: boolean];
  /** The underlying connection died; the hub reconnects with backoff. */
  down: [Error];
  /** HTML mode: a DOM take (only while DOM demand is set). */
  dom: [RawDom];
  /**
   * HTML mode: takes of this tab keep failing: `timeout` (the page does not answer them) or `error`
   * (the helper throws there); `detail` is the last error, for the log.
   */
  domFail: [reason: 'timeout' | 'error', detail: string];
}

/**
 * One implementation per transport to Aside:
 *  - CdpDriver: raw Chrome DevTools Protocol (Page.startScreencast push, Input.dispatchTouchEvent).
 *  - ReplDriver: `aside mcp` REPL (Playwright-style screenshot pull, mouse/keyboard).
 */
export interface BrowserDriver extends EventEmitter<DriverEvents> {
  readonly kind: DriverKind;
  readonly capabilities: Capabilities;

  connect(): Promise<void>;
  close(): Promise<void>;

  listTabs(): Promise<TabInfo[]>;
  createTab(url?: string): Promise<TabInfo>;
  closeTab(tabId: string): Promise<void>;

  /** Attach to a tab (default: the active one), apply the viewport and start producing frames. */
  startStream(opts: StreamOptions): Promise<{ tabId: string }>;
  updateViewport(viewport: Viewport): Promise<void>;
  stopStream(): Promise<void>;
  /**
   * Back-pressure hint from the hub: true while at least one viewer can take a frame.
   * Pull drivers (REPL) only capture while true; push drivers (CDP) may ignore it.
   */
  setFrameDemand(wanted: boolean): void;
  /**
   * HTML mode (REPL only; `capabilities.dom`): true while at least one DOM viewer can take a batch.
   * DOM takes ride on the frame loop's REPL call; with only DOM demand no screenshot is taken.
   */
  setDomDemand?(wanted: boolean): void;
  /** HTML mode: the next take is a full snapshot (a viewer joined or had to drop a patch). */
  requestDomSnapshot?(): void;
  /**
   * HTML mode: no DOM viewer is left (not merely "no capacity"), so the mirrored page gets back
   * what the helper put into it (observer, state, scrollbar sheet). A later take starts over.
   */
  releaseDom?(): Promise<void>;
  /** HTML mode: fetch a page resource with the browser profile's cookies (low priority). */
  fetchResource?(url: string): Promise<BrowserResource | null>;
  /**
   * HTML mode: click a mirrored node. One input job checks, right before the click, that the tab and
   * document are still the ones tapped, that the node is on the page as the phone showed it, and
   * that a click at its point reaches it; then it clicks there with trusted mouse input.
   */
  domTap?(tap: DomTap): Promise<DomTapResult>;
  /** HTML mode: follow the phone's scrolling (coalesced: the latest position per node wins). */
  domScroll?(scroll: DomScroll): void;

  input(ev: DriverInput): Promise<void>;
  navigate(action: NavAction, url?: string): Promise<PageState | null>;
  respondDialog(dialogId: string, accept: boolean, promptText?: string): Promise<void>;
  captureScreenshot(opts: ScreenshotOptions): Promise<CapturedScreenshot>;
}

/**
 * A host on this machine or on a private network: localhost and *.localhost, 127.0.0.0/8, [::1],
 * 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16 and *.local.
 */
function isLocalAddress(address: string): boolean {
  let host: string;
  try {
    host = new URL(`http://${address}`).hostname;
  } catch {
    return false;
  }
  if (host === 'localhost' || host === '[::1]' || /\.(localhost|local)$/.test(host)) return true;
  const ip = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (!ip) return false;
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/**
 * A typed address without a scheme. Local hosts get http: a dev server there speaks plain http, and
 * the bridge cannot fall back from https to http as the browser's address bar does.
 */
function withScheme(address: string): string {
  return `${isLocalAddress(address) ? 'http' : 'https'}://${address}`;
}

/** Turn what the user typed in the URL bar into a navigable URL. */
export function normalizeUrl(input: string): string {
  const s = input.trim();
  // `host:port` (localhost or a dotted host name) is an address, not a URL scheme.
  if (/^(localhost|[a-z0-9-]+(\.[a-z0-9-]+)+):\d{1,5}([/?#].*)?$/i.test(s)) return withScheme(s);
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return s;
  if (/^[^\s]+\.[^\s]{2,}(\/.*)?$/.test(s) || /^localhost(:\d+)?/.test(s) || /^\[::1\](:\d{1,5})?([/?#].*)?$/.test(s)) return withScheme(s);
  return `https://www.google.com/search?q=${encodeURIComponent(s)}`;
}

/**
 * What to tell the phone when a navigation failed right away; null when it did not fail at all.
 * Aside's goto also waits for an "interactive" page (NavigationReadinessTimeoutError) and for the
 * server's first answer (CDP command timeout: Page.navigate): the page is there, or still on its way,
 * when either gives up. "Operation aborted" is the REPL letting go of a wait when its call returns.
 * Only the timeout of Page.navigate is that: every goto error names the method ("Protocol error
 * (Page.navigate): Cannot navigate to invalid URL", "... Target closed"), and a network error is a
 * failure whatever else the text says. The raw text never goes to the phone.
 */
export function navFailure(raw: string, url: string): string | null {
  const net = /net::ERR_([A-Z0-9_]+)/.exec(raw);
  if (!net && /NavigationReadinessTimeoutError|waiting for interactive page|tim(?:e|ed) ?out[^\n]*Page\.navigate|Page\.navigate[^\n]*tim(?:e|ed) ?out|operation (was )?aborted|interrupted by another navigation/i.test(raw)) return null;
  let host = url;
  try {
    host = new URL(url).hostname || url;
  } catch {
    /* not a URL: say it as typed */
  }
  const where = `Couldn't open ${host.slice(0, 80)}`;
  return net ? `${where}: ${net[1]!.toLowerCase().replace(/_/g, ' ')}` : where;
}

export const KEY_CODES: Record<KeyName, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
};
