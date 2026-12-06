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
      pics?: RawPic[];
      shot?: Buffer;
    }
  | { kind: 'patch'; doc: number; base?: string; url?: string; ops: DomOp[]; viewport: { width: number; height: number }; ts: number; pics?: RawPic[]; shot?: Buffer };

/**
 * F2: a canvas or video picture of a take, before the hub stores it (dom-pics.ts). `data`: a data URL
 * the page made (the hub accepts JPEG/PNG only); `shot`: a crop of the take's viewport screenshot
 * (`RawDom.shot`, a JPEG), `crop` = [x, y, vw, vh] as in the protocol's DomPic.
 */
export interface RawPic {
  i: number;
  w: number;
  h: number;
  data?: string;
  shot?: true;
  crop?: [number, number, number, number];
  /** With `crop`: the part of the box [x, y, w, h] that shows the shot (a canvas a frame clips); the rest stays the placeholder. */
  clip?: [number, number, number, number];
}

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
   * (the helper throws there); `blocked` at the first take Aside refuses ("values filled by Aside
   * Vault": the tab holds a frame of another site). `detail` is the last error, for the log.
   */
  domFail: [reason: 'timeout' | 'error' | 'blocked', detail: string];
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
  /** F2: pictures the hub dropped (global node ids) and whether it refused the viewport shot: the helper sends them again. */
  refusePics?(ids: number[], shot: boolean): void;
  /**
   * HTML mode: no DOM viewer is left (not merely "no capacity"), so the mirrored page gets back
   * what the helper put into it (observer, state, scrollbar sheet). A later take starts over.
   */
  releaseDom?(): Promise<void>;
  /** HTML mode: fetch a page resource with the browser profile's cookies (low priority). */
  fetchResource?(url: string): Promise<BrowserResource | null>;
  /**
   * HTML mode: read a URL inside the streamed page itself (its service worker, its script's tokens,
   * its `blob:` URLs), for what neither Node nor the REPL's cookies can get (low priority).
   */
  fetchInPage?(url: string): Promise<BrowserResource | null>;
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
 * A host on this machine or on a private network: localhost and *.localhost, 127.0.0.0/8, 0.0.0.0,
 * 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16, 100.64.0.0/10 (Tailscale), *.local,
 * a name of one label (`macbook`: a LAN or MagicDNS short name), and the IPv6 literals [::1],
 * [fc00::/7] (unique local, Tailscale's included) and [fe80::/10] (link-local). A trailing root dot
 * (`localhost.`) names the same host.
 */
function isLocalAddress(address: string): boolean {
  let host: string;
  try {
    host = new URL(`http://${withoutZone(address)}`).hostname.replace(/\.$/, '');
  } catch {
    return false;
  }
  if (host.startsWith('[')) return host === '[::1]' || /^\[(f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(host);
  if (!host.includes('.') || /\.(localhost|local)$/.test(host)) return true;
  if (host === '0.0.0.0') return true;
  const ip = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (!ip) return false;
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/**
 * A typed address without a scheme. Local hosts get http: a dev server there speaks plain http, and
 * the bridge cannot fall back from https to http as the browser's address bar does.
 */
function withScheme(address: string): string {
  return `${isLocalAddress(address) ? 'http' : 'https'}://${address}`;
}

/** An IPv6 literal's zone id (`[fe80::1%25en0]`), which the URL parser does not take. */
const ZONE_ID = /(\[[0-9a-f:.]+)%(?:25)?[0-9a-z._~-]+\]/i;

function withoutZone(address: string): string {
  return address.replace(ZONE_ID, '$1]');
}

/** A bracketed IPv6 literal the URL parser accepts, a zone id allowed (B-068). */
function isIpv6Literal(host: string): boolean {
  try {
    return new URL(`http://${withoutZone(host)}`).hostname.startsWith('[');
  } catch {
    return false;
  }
}

/** `host:port` as typed: a host name (a root dot allowed) or a bracketed IPv6 literal, a port of digits only. */
const HOST_PORT = /^([a-z0-9-]+(?:\.[a-z0-9-]+)*\.?|\[[0-9a-f:.]+(?:%(?:25)?[0-9a-z._~-]+)?\]):(\d+)(?:[/?#].*)?$/i;
/** A bracketed IPv6 literal without a port. */
const IPV6_HOST = /^(\[[0-9a-f:.]+(?:%(?:25)?[0-9a-z._~-]+)?\])(?:[/?#].*)?$/i;
/** `userinfo@host[:port]`, then a path, all without spaces: the user name (and password) of an address. */
const USERINFO = /^([^\s/?#]+)@([^\s/?#@]+)(?:[/?#]\S*)?$/;
/** A host name of one label with a letter in it (`macbook`, `pi4`; not `12`), a root dot allowed. */
const ONE_LABEL = /^(?=[0-9-]*[a-z])[a-z0-9][a-z0-9-]*\.?$/i;
/** URL schemes that can be followed by digits only (`tel:12345`, `javascript:1`): not a host with a port. */
const DIGIT_SCHEMES = /^(about|blob|callto|data|facetime|fax|file|ftp|geo|https?|javascript|mailto|sips?|sms|smsto|tel|urn|view-source|wss?)$/i;

/**
 * `user:pass@host` in the authority (the text before the first `/`, `?` or `#`), whatever the path and
 * even with spaces: a colon, later an @ with no space before it, whatever follows (`admin:pass@`,
 * `admin:pass@ localhost`, B-076). A real scheme's `mailto:a@b` is not.
 */
function credentialShaped(s: string): boolean {
  const authority = /^[^/?#]*/.exec(s)![0];
  const prefix = /^([a-z][a-z0-9+.-]*):/i.exec(authority);
  if (prefix && (DIGIT_SCHEMES.test(prefix[1]!) || /^chrome$/i.test(prefix[1]!))) return false;
  return /:.*\S@/.test(authority);
}

/** Turn what the user typed in the URL bar into a navigable URL. */
export function normalizeUrl(input: string): string {
  const s = input.trim();
  // `user:pass@host`, `user@host:22`, `admin@192.168.0.1`: an address with a user name, as in
  // Chrome's address bar. A colon before the @ always makes it one (unless it is a real scheme's,
  // `mailto:a@b`), so a password is never sent to a search engine; otherwise the host must be
  // dotted, localhost, an IP literal or have a port. What cannot be opened is left as typed (B-064).
  const auth = USERINFO.exec(s);
  if (auth) {
    const userinfo = auth[1]!;
    const prefix = /^([a-z][a-z0-9+.-]*):/i.exec(userinfo);
    if (!prefix || !(DIGIT_SCHEMES.test(prefix[1]!) || /^chrome$/i.test(prefix[1]!))) {
      const hostPort = /^(\[[^\]]*\]|[^:]*)(?::(\d*))?$/.exec(auth[2]!);
      const host = hostPort?.[1] ?? '';
      const port = hostPort?.[2];
      const named = host.replace(/\.$/, '');
      const address = userinfo.includes(':') || port !== undefined || named.includes('.') || /^localhost$/i.test(named) || (host.startsWith('[') && isIpv6Literal(host));
      if (address) {
        let valid = !!hostPort && host !== '' && (port === undefined || (port !== '' && Number(port) <= 65535));
        try {
          new URL(`http://${withoutZone(s)}`);
        } catch {
          valid = false;
        }
        return valid ? withScheme(s) : s;
      }
    }
  }
  // A space in the user name, the password or a pasted path is no address above, but the text may still
  // hold a password: the authority (up to the first `/`, `?` or `#`) is checked on its own, and a colon
  // before an @ that has text on both sides is left as typed, never searched (B-064).
  if (credentialShaped(s)) return s;
  // `host:port` is an address, not a URL scheme: a dotted host name, an IPv6 literal, or a
  // single label (`macbook:8787`, a LAN or MagicDNS short name) that is not a scheme's name.
  const hostPort = HOST_PORT.exec(s);
  if (hostPort) {
    const host = hostPort[1]!;
    const address = host.startsWith('[') ? isIpv6Literal(host) : host.replace(/\.$/, '').includes('.') || (ONE_LABEL.test(host) && !DIGIT_SCHEMES.test(host));
    // A port over 65535 is no address: left as typed, like other input that cannot be opened.
    if (address) return Number(hostPort[2]) > 65535 ? s : withScheme(s);
  }
  // `word:` is a URL only for a scheme the address bar opens, with `//` after it, or a host whose
  // port is not a number (left as typed). `site:reddit.com tether review`, `Re: hello` and
  // `define:node.js` are searches, as is a known scheme followed by prose (`file: not found`), and
  // never reach the bare-host check below, which would read `site:reddit.com` as a host (B-037).
  const scheme = /^([a-z][a-z0-9+.-]*):(\/\/)?(\s)?/i.exec(s);
  if (scheme) {
    const name = scheme[1]!;
    const badPortHost = !/\s/.test(s) && (/^localhost$/i.test(name) || name.includes('.'));
    if (!scheme[3] && (DIGIT_SCHEMES.test(name) || /^chrome$/i.test(name) || scheme[2] || badPortHost)) return s;
    return `https://www.google.com/search?q=${encodeURIComponent(s)}`;
  }
  // Without a port: localhost, an IPv6 literal, or a single label with a closing slash
  // (`myhost/` is a host, as in Chrome's address bar; `and/or` stays a search).
  const ipv6 = IPV6_HOST.exec(s);
  const bareHost = /^localhost\.?([/?#].*)?$/i.test(s) || (ipv6 !== null && isIpv6Literal(ipv6[1]!)) || (s.endsWith('/') && ONE_LABEL.test(s.slice(0, -1)));
  if (/^[^\s]+\.[^\s]{2,}(\/.*)?$/.test(s) || bareHost) return withScheme(s);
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
