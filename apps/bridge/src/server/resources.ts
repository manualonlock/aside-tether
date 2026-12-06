/**
 * HTML mode (M16): bridge-minted capability URLs for the mirror's images, fonts and stylesheets.
 *
 * dom-rewrite.ts registers every absolute URL of a DOM batch here and puts `/res/<runKey>/<id>` in
 * its place. Only registered ids are served, so this is not an open proxy, and the phone needs no
 * cookie: the run key (random per bridge run, sent only to authenticated sockets) stands in for
 * the Bearer token that an `<img>` cannot send. http.ts still checks tailnet identity first.
 *
 * Fetch order: (1) Node with the page's Referer and a desktop UA, http(s) only, refusing private
 * addresses when it connects and on every redirect, at most 6 at a time per host like a browser;
 * (2) after a 401/403/429 or a redirect to a login page, the REPL's own fetch() (the profile's
 * cookies, no CORS), on the low lane with a small concurrency limit; the same when the refused
 * private address belongs to the page's own host (a site behind a VPN), and only then; (3) when that
 * still says 401/403, the page's own fetch() inside the tab (its service worker or script-held
 * tokens: Teams avatars), and from then on that host goes to the page first. An answer of the wrong
 * type (an HTML page for a font, an image or a stylesheet: a wall for strangers) goes on to (2) and
 * (3) the same way; when no tier has the asset, it is refused (415). A font or image whose bytes say
 * so (a binary signature) is served as what it is whatever type it was labelled with. `blob:` images exist
 * only in the page, so they go to (3) directly. Responses are limited to images, fonts and CSS
 * (sniffed when the server says octet-stream), CSS is rewritten against its own URL, and what may be
 * kept is kept in an LRU per run.
 *
 * P-cache-res: what Node fetched (anonymous) is kept as long as the server says, at most an hour
 * (10 minutes when it says nothing; never for no-store, private or a Set-Cookie); what the browser or
 * the page fetched (cookies) 5 minutes at most (a `blob:` image until the LRU drops it: it cannot be
 * read again once revoked). An answer too large for the cache is not kept by the phone either. A failure is remembered for 30 s per id. A new
 * browser profile (`resetProfile`) drops everything of the old one and rotates the run key. A
 * `<link rel=stylesheet>` or `@import` is fetched (by Node only) as soon as it is registered, a few at
 * a time; the phone's GET joins that fetch.
 *
 * F2: canvas and video stills are not fetched: the bridge got their bytes from the page (a JPEG/PNG
 * data URL) or from a viewport screenshot. `putStill` checks the type and the magic bytes and gives
 * every version a new immutable id (`S…`, never a fetched resource's). Up to STILL_VERSIONS versions
 * of a key are kept (a phone applying a backlog of ops loads old ids) within a budget of
 * STILL_KEYS * 2 stills: when it is over, older versions go first (the least recently updated key's
 * first), so the latest version of a key stays servable; only when every key is down to its latest
 * (or there are more than STILL_KEYS keys) the least recently updated key is forgotten.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, createBrotliDecompress, createGunzip, createInflate, gzip } from 'node:zlib';
import { rewriteCss, type ResourceKind } from './dom-rewrite.ts';

export interface Fetched {
  status: number;
  /** Content-Type as the server sent it. */
  type: string;
  body: Buffer;
  /** Final URL after redirects. */
  url: string;
  /** P-cache-res: the freshness headers of an anonymous (Node) answer; absent for the browser's and the page's. */
  cache?: { cacheControl: string; expires: string; age: string; date: string; setCookie: boolean };
}

/** The REPL's fetch(): cookies of the browser profile. null when there is no browser to ask. */
export type BrowserFetch = (url: string) => Promise<Fetched | null>;

/** The streamed page's own fetch(): the same as BrowserFetch, but inside the tab. */
export type PageFetch = BrowserFetch;

export interface Served {
  mime: string;
  body: Buffer;
  /** P-cache-res: kept until then (the store's clock); 0: not kept. Absent for stills. */
  until?: number;
  /** P-cache-res: memoized by http.ts (strong ETag). */
  etag?: string;
  /** P-cache-res: compressed variants (`variant`), counted in the cache budget while retained. */
  gzip?: Buffer;
  br?: Buffer;
  /** P-cache-res: the entry id it was fetched for (absent for stills). */
  id?: string;
}

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

export class ResourceError extends Error {
  status: number;
  /** The host Node refused to connect to because it resolves to a private address. */
  privateHost?: string;
  /** B-025: the browser fetch itself failed (REPL timeout, a dropped connection), not a refusal of the resource. */
  transport?: boolean;
  /** P-cache-res M4: a warm stopped where only the browser could go on (the phone's GET does that). */
  warmStop?: boolean;
  constructor(status: number, message: string, privateHost?: string) {
    super(message);
    this.status = status;
    if (privateHost) this.privateHost = privateHost;
  }
}

/**
 * P-cache-res M4: the Referer of a warm (a request the browser may never make): the page's origin only
 * when it goes to another origin, like `strict-origin-when-cross-origin`.
 */
function strictReferer(referer: string | null, to: URL): string | null {
  if (!referer) return null;
  try {
    const r = new URL(referer);
    if (r.origin === to.origin) return referer;
    if (r.protocol === 'https:' && to.protocol === 'http:') return null;
    return r.origin + '/';
  } catch {
    return null;
  }
}

/** Lower-case hostname without IPv6 brackets, or null for no or a bad URL. */
function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return null;
  }
}

export interface ResourceStoreOptions {
  runKey?: string;
  /** Registered URLs kept (oldest forgotten first: its id then answers 404). */
  maxEntries?: number;
  maxCacheBytes?: number;
  maxBodyBytes?: number;
  timeoutMs?: number;
  /** Connect-time address policy; default: public unicast only. */
  allowAddress?: (ip: string, host: string) => boolean;
  /** DNS lookup (tests). */
  lookup?: typeof dnsLookup;
  browserFetch?: BrowserFetch | null;
  pageFetch?: PageFetch | null;
  browserConcurrency?: number;
  /** Node fetches in flight per host (a burst of 60 images makes some CDNs answer 429). */
  hostConcurrency?: number;
  userAgent?: string;
  /** Clock (tests). */
  now?: () => number;
}

type Entry = { id: string; url: string; kind: ResourceKind | 'still'; referer: string | null };

/** Versions of a still kept per key at most, and keys kept (the budget is two stills per key). */
export const STILL_VERSIONS = 4;
export const STILL_KEYS = 96;
const STILL_DATA_URL = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/]*={0,2})$/;

const MAX_REDIRECTS = 5;
/** P-cache-res M2: retention of an anonymous answer (cap, and when the server says nothing), a credentialed one, a failure. */
const MAX_RETAIN_MS = 60 * 60_000;
const DEFAULT_RETAIN_MS = 10 * 60_000;
const BROWSER_RETAIN_MS = 5 * 60_000;
const NEGATIVE_MS = 30_000;
/** P-cache-res M4: stylesheet warms in flight per store. */
const MAX_WARMS = 6;
const DEFAULT_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const LOGIN = /(^|[/.?=&_-])(login|log-in|signin|sign-in|sso|oauth2?|saml|auth|authorize)([/.?=&_-]|$)/i;

const BLOCKED = (() => {
  const b = new BlockList();
  for (const [net, bits] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
    ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
    ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
  ] as const) b.addSubnet(net, bits, 'ipv4');
  for (const [net, bits] of [
    ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32],
    ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
  ] as const) b.addSubnet(net, bits, 'ipv6');
  return b;
})();

/** Loopback, private, link-local, CGNAT/tailnet, multicast, documentation and other non-public ranges. */
export function isPrivateAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return isPrivateAddress(mapped[1]!);
  const v = isIP(ip);
  if (v === 4) return BLOCKED.check(ip, 'ipv4');
  if (v === 6) return BLOCKED.check(ip, 'ipv6') || /^::ffff:/i.test(ip);
  return true;
}

const ASSET_MIME = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon', 'image/bmp', 'image/apng',
  'font/woff', 'font/woff2', 'font/ttf', 'font/otf', 'font/sfnt', 'font/collection',
  'application/font-woff', 'application/font-woff2', 'application/x-font-woff', 'application/x-font-ttf', 'application/x-font-otf',
  'application/font-sfnt', 'application/vnd.ms-fontobject',
]);
/** Types a server sends when it does not know better: the bytes decide. */
const GENERIC = new Set(['', 'application/octet-stream', 'binary/octet-stream', 'application/binary', 'text/plain', 'application/unknown']);

/** Image or font type from the first bytes, or null. */
export function sniffAsset(b: Buffer): string | null {
  const at = (o: number, s: string) => b.length >= o + s.length && b.toString('latin1', o, o + s.length) === s;
  if (at(0, '\x89PNG')) return 'image/png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (at(0, 'GIF8')) return 'image/gif';
  if (at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp';
  if (at(4, 'ftypavif') || at(4, 'ftypavis')) return 'image/avif';
  if (at(0, 'wOFF')) return 'font/woff';
  if (at(0, 'wOF2')) return 'font/woff2';
  if (at(0, 'OTTO')) return 'font/otf';
  if (at(0, '\x00\x01\x00\x00') || at(0, 'true')) return 'font/ttf';
  if (at(0, '\x00\x00\x01\x00')) return 'image/x-icon';
  if (at(0, 'BM')) return 'image/bmp';
  const head = b.toString('utf8', 0, Math.min(b.length, 512)).replace(/^﻿/, '').trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head)) return 'image/svg+xml';
  return null;
}

export class ResourceStore {
  private key: string;
  private byId = new Map<string, Entry>();
  private byUrl = new Map<string, Entry>();
  private cache = new Map<string, Served>();
  private cacheBytes = 0;
  private inflight = new Map<string, Promise<Served>>();
  private nextId = 1;
  private opts: Required<Omit<ResourceStoreOptions, 'runKey' | 'browserFetch' | 'pageFetch' | 'now'>>;
  private browserFetch: BrowserFetch | null;
  private pageFetch: PageFetch | null;
  /** Hosts whose images only the page could load (Node and the REPL's cookies got 401/403). */
  private pageHosts = new Set<string>();
  private browserBusy = 0;
  private browserWaiting: (() => void)[] = [];
  private hosts = new Map<string, { busy: number; waiting: (() => void)[] }>();
  /** F2: still id -> picture, and key -> its versions' ids (oldest first; the Map's order is the LRU). */
  private stills = new Map<string, Served>();
  private stillKeys = new Map<string, string[]>();
  private nextStill = 1;
  /** P-cache-res M2: id -> the failure and until when it is answered without asking anybody. */
  private failed = new Map<string, { err: unknown; until: number }>();
  /** P-cache-res M1: bumped by resetProfile; a load of an older generation is neither kept nor served. */
  private generation = 0;
  private warms = 0;
  /** P-cache-res M4: id -> a warm found only the browser can fetch it (and the 415 for Node's wrong-type answer, never its body), for 30 s. */
  private needsBrowser = new Map<string, { until: number; refused: ResourceError | null }>();
  /** P-cache-res M3: compressions in flight, one per (answer, encoding). */
  private compressing = new WeakMap<Served, Map<'br' | 'gzip', Promise<Buffer>>>();
  private now: () => number;

  constructor(opts: ResourceStoreOptions = {}) {
    this.key = opts.runKey ?? randomBytes(16).toString('base64url');
    this.now = opts.now ?? Date.now;
    this.browserFetch = opts.browserFetch ?? null;
    this.pageFetch = opts.pageFetch ?? null;
    this.opts = {
      maxEntries: opts.maxEntries ?? 50_000,
      maxCacheBytes: opts.maxCacheBytes ?? 96 * 1024 * 1024,
      maxBodyBytes: opts.maxBodyBytes ?? 8 * 1024 * 1024,
      timeoutMs: opts.timeoutMs ?? 15_000,
      allowAddress: opts.allowAddress ?? ((ip) => !isPrivateAddress(ip)),
      lookup: opts.lookup ?? dnsLookup,
      browserConcurrency: opts.browserConcurrency ?? 2,
      hostConcurrency: opts.hostConcurrency ?? 6,
      userAgent: opts.userAgent ?? DEFAULT_UA,
    };
  }

  /** The capability key of `/res/<runKey>/<id>` (a new one after resetProfile). */
  get runKey(): string {
    return this.key;
  }

  /**
   * P-cache-res M1: another browser profile. Everything of the old one goes (ids, bodies, fetches in
   * flight, page-first hosts, failures, stills) and the run key rotates, so old paths answer 404 and
   * the phone's HTTP cache cannot reuse them. A fetch still on its way is neither kept nor served.
   */
  resetProfile(): void {
    this.generation++;
    this.key = randomBytes(16).toString('base64url');
    this.byId.clear();
    this.byUrl.clear();
    this.cache.clear();
    this.cacheBytes = 0;
    this.inflight.clear();
    this.pageHosts.clear();
    this.failed.clear();
    this.needsBrowser.clear();
    this.clearStills();
  }

  /** The generation of the current profile (http.ts rechecks it before answering). */
  get profileGeneration(): number {
    return this.generation;
  }

  /**
   * P-cache-res M3: a compressed variant of a text answer, computed once per (answer, encoding) even for
   * concurrent requests; kept on the answer, and counted in the cache budget, only while it is retained.
   */
  variant(s: Served, enc: 'br' | 'gzip'): Promise<Buffer> {
    const have = s[enc];
    if (have) return Promise.resolve(have);
    let m = this.compressing.get(s);
    if (!m) this.compressing.set(s, (m = new Map()));
    const pending = m.get(enc);
    if (pending) return pending;
    const map = m;
    const p = (enc === 'br' ? brotliAsync(s.body, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } }) : gzipAsync(s.body)).then(
      (buf) => {
        map.delete(enc);
        if (s.id !== undefined && this.cache.get(s.id) === s && !s[enc]) {
          s[enc] = buf;
          this.cacheBytes += buf.length;
          this.evict();
        }
        return buf;
      },
      (err: unknown) => {
        map.delete(enc);
        throw err;
      },
    );
    m.set(enc, p);
    return p;
  }

  /** P-cache-res M2: seconds the phone may keep this answer (0: not at all). */
  freshFor(s: Served): number {
    if (s.until === undefined || s.until === Infinity) return 3600;
    return Math.max(0, Math.floor((s.until - this.now()) / 1000));
  }

  setBrowserFetch(fn: BrowserFetch | null): void {
    this.browserFetch = fn;
  }

  setPageFetch(fn: PageFetch | null): void {
    this.pageFetch = fn;
  }

  /** Capability path for an absolute http(s) URL (or a `blob:` image); the same URL keeps its id for this run. */
  register(url: string, kind: ResourceKind, referer: string | null = null, warm = false): string | null {
    const blob = /^blob:https?:\/\//i.test(url);
    if ((!blob && !/^https?:\/\//i.test(url)) || (blob && kind !== 'asset') || url.length > 8192) return null;
    const key = kind + ' ' + url;
    let e = this.byUrl.get(key);
    if (e) {
      // Recently used: move to the young end.
      this.byUrl.delete(key);
      this.byUrl.set(key, e);
    } else {
      e = { id: (this.nextId++).toString(36), url, kind, referer };
      this.byUrl.set(key, e);
      this.byId.set(e.id, e);
      // A blob: URL can be revoked any moment: read it now rather than when the phone asks.
      if (blob && this.pageFetch) void this.serve(e).catch(() => {});
      while (this.byUrl.size > this.opts.maxEntries) {
        const [oldKey, old] = this.byUrl.entries().next().value!;
        this.byUrl.delete(oldKey);
        this.byId.delete(old.id);
        this.dropCached(old.id);
        this.failed.delete(old.id);
        this.needsBrowser.delete(old.id);
      }
    }
    if (warm && kind === 'css' && !blob) this.warm(e);
    return `/res/${this.runKey}/${e.id}`;
  }

  /**
   * P-cache-res M4: a stylesheet starts on its way when it is registered, not when the phone (after
   * mounting the DOM) asks. Node only, never the browser; a few at a time (skipped when over); errors
   * end in the failure cache; the phone's GET joins the same fetch.
   */
  private warm(e: Entry): void {
    if (this.warms >= MAX_WARMS || this.inflight.has(e.id) || this.fresh(e.id) || this.failedFor(e.id) || this.needsBrowserFor(e.id)) return;
    if (this.pageHosts.has(new URL(e.url).host)) return;
    this.warms++;
    void this.start(e, true)
      .catch(() => {})
      .finally(() => this.warms--);
  }

  /**
   * F2: a new version of a canvas or video still. `data` is a JPEG or PNG data URL (from the page) or
   * the bytes of one (a screenshot); anything else, a type its bytes do not show, or more than `max`
   * bytes is refused (null). Returns its capability path, a new id for every version.
   */
  putStill(key: string, data: string | Buffer, max: number): string | null {
    let body: Buffer;
    let said: string | null = null;
    if (typeof data === 'string') {
      // Checked by its size before the regex (a data URL of megabytes is not worth matching).
      if (data.length > Math.ceil((max * 4) / 3) + 32) return null;
      const m = STILL_DATA_URL.exec(data);
      if (!m) return null;
      said = 'image/' + m[1];
      body = Buffer.from(m[2]!, 'base64');
    } else body = data;
    if (!body.length || body.length > max) return null;
    const mime = sniffAsset(body);
    if ((mime !== 'image/jpeg' && mime !== 'image/png') || (said && said !== mime)) return null;
    const id = 'S' + (this.nextStill++).toString(36);
    this.stills.set(id, { mime, body });
    const ids = this.stillKeys.get(key) ?? [];
    this.stillKeys.delete(key);
    ids.push(id);
    while (ids.length > STILL_VERSIONS) this.stills.delete(ids.shift()!);
    this.stillKeys.set(key, ids);
    while (this.stills.size > STILL_KEYS * 2 || this.stillKeys.size > STILL_KEYS) {
      // Over the budget: an older version of some key goes first (not the one just stored, nor any latest).
      let dropped = false;
      if (this.stills.size > STILL_KEYS * 2) {
        for (const ks of this.stillKeys.values()) {
          if (ks.length > 1) {
            this.stills.delete(ks.shift()!);
            dropped = true;
            break;
          }
        }
      }
      if (dropped) continue;
      const [oldKey, old] = this.stillKeys.entries().next().value!;
      this.stillKeys.delete(oldKey);
      for (const o of old) this.stills.delete(o);
    }
    return `/res/${this.runKey}/${id}`;
  }

  /** F2: every still goes (a new document, the end of the stream). */
  clearStills(): void {
    this.stills.clear();
    this.stillKeys.clear();
  }

  /** The registered entry for a request path's key and id, or null (wrong key, unknown or forgotten id). */
  lookup(runKey: string, id: string): Entry | null {
    const a = Buffer.from(runKey);
    const b = Buffer.from(this.runKey);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    if (id.startsWith('S')) return this.stills.has(id) ? { id, url: '', kind: 'still', referer: null } : null;
    return this.byId.get(id) ?? null;
  }

  /** The bytes to serve for an entry; throws ResourceError (403 private address, 415 type, 502 upstream). */
  async serve(e: Entry): Promise<Served> {
    if (e.kind === 'still') {
      const still = this.stills.get(e.id);
      if (!still) throw new ResourceError(404, 'still replaced');
      return still;
    }
    // M1: an entry of a profile that is gone (or an id forgotten meanwhile) is never fetched again.
    if (this.byId.get(e.id) !== e) throw new ResourceError(404, 'not registered');
    const hit = this.fresh(e.id);
    if (hit) {
      this.cache.delete(e.id);
      this.cache.set(e.id, hit);
      return hit;
    }
    const failed = this.failedFor(e.id);
    if (failed) throw failed.err;
    try {
      return await (this.inflight.get(e.id) ?? this.start(e, false));
    } catch (err) {
      // A warm (Node only) that stopped where the browser could go on: this GET goes on.
      if (err instanceof ResourceError && err.warmStop) return this.serve(e);
      throw err;
    }
  }

  /** A retained answer still fresh, or undefined (an expired one is dropped). */
  private fresh(id: string): Served | undefined {
    const hit = this.cache.get(id);
    if (hit && (hit.until ?? 0) <= this.now()) {
      this.dropCached(id);
      return undefined;
    }
    return hit;
  }

  private needsBrowserFor(id: string): { refused: ResourceError | null } | undefined {
    const n = this.needsBrowser.get(id);
    if (n && n.until <= this.now()) {
      this.needsBrowser.delete(id);
      return undefined;
    }
    return n;
  }

  private failedFor(id: string): { err: unknown } | undefined {
    const f = this.failed.get(id);
    if (f && f.until <= this.now()) {
      this.failed.delete(id);
      return undefined;
    }
    return f;
  }

  /** One load of an entry, shared by everyone who asks meanwhile; failures are remembered for 30 s. */
  private start(e: Entry, warm: boolean): Promise<Served> {
    const generation = this.generation;
    const p: Promise<Served> = this.load(e, warm, generation)
      .catch((err: unknown) => {
        // The queue for the browser being full says nothing about the resource.
        const remember = !(err instanceof ResourceError && (err.warmStop || err.status === 503));
        if (remember && generation === this.generation && this.byId.get(e.id) === e) this.failed.set(e.id, { err, until: this.now() + NEGATIVE_MS });
        throw err;
      })
      .finally(() => {
        if (this.inflight.get(e.id) === p) this.inflight.delete(e.id);
      });
    this.inflight.set(e.id, p);
    return p;
  }

  private async load(e: Entry, warm = false, generation = this.generation): Promise<Served> {
    let got: Fetched | null = null;
    let needsCookies = false;
    /** The refusal of Node's answer of the wrong type (not its body), thrown when no tier does better. */
    let refused: ResourceError | null = null;
    const blob = e.url.startsWith('blob:');
    const host = blob ? '' : new URL(e.url).host;
    // M1: every tier, also after a queue wait, is for the profile this load started in.
    const gone = () => {
      if (generation !== this.generation) throw new ResourceError(404, 'the browser profile changed');
    };
    // blob: only exists in the page; a host that refused Node and the REPL's cookies before is asked in the page first.
    if (!warm && (blob || this.pageHosts.has(host))) {
      const r = await this.viaPage(e.url, generation).catch((err: unknown) => {
        if (blob || (err instanceof ResourceError && err.status === 404 && generation !== this.generation)) throw err;
        return null;
      });
      if (r && r.status >= 200 && r.status <= 299 && (blob || this.acceptable(e, r))) got = r;
      else if (blob) throw new ResourceError(502, r ? `the page answered ${r.status}` : 'the page could not read it');
    }
    // M4: a warm found a moment ago that only the browser can fetch it: straight there, Node is not asked again.
    const known = !got && !warm ? this.needsBrowserFor(e.id) : undefined;
    if (known) {
      needsCookies = true;
      refused = known.refused;
    } else if (!got) {
      try {
        // a3: also once the host slot is free (a queued request of a profile that is gone never goes out).
        const r = await this.perHost(host, () => {
          gone();
          return this.nodeFetch(e.url, e.referer, warm);
        });
        // 429: this CDN does not like a burst from a stranger; the browser (its cache, its cookies) asks politely.
        if (r === 'login' || r.status === 401 || r.status === 403 || r.status === 429) needsCookies = true;
        // A page instead of the font, image or stylesheet (a consent or bot wall for a stranger,
        // Google's symbol font): the browser, which the server knows, may get the real thing.
        else if (r.status >= 200 && r.status <= 299 && !this.acceptable(e, r) && (this.browserFetch || this.pageFetch)) {
          needsCookies = true;
          refused = this.refusal(e, r);
        } else got = r;
      } catch (err) {
        // A site behind a VPN or on the LAN: Node never connects to a private address, but the page's
        // own host is one the browser already loads, so its stylesheets, fonts and images come through
        // the browser. Any other private host stays refused: a public page cannot point the bridge at the LAN.
        if (err instanceof ResourceError && err.privateHost && this.browserFetch && err.privateHost === hostOf(e.referer)) needsCookies = true;
        else if (err instanceof ResourceError) throw err;
        else throw new ResourceError(502, `fetch failed: ${(err as Error).message}`);
      }
    }
    gone();
    if (needsCookies && warm) {
      if (this.byId.get(e.id) === e) this.needsBrowser.set(e.id, { until: this.now() + NEGATIVE_MS, refused });
      const stop = new ResourceError(502, 'only the browser can fetch it');
      stop.warmStop = true;
      throw stop;
    }
    if (needsCookies) {
      const ok = (r: Fetched | null): r is Fetched => !!r && r.status >= 200 && r.status <= 299 && this.acceptable(e, r);
      // B-025: a REPL fetch that throws falls through to the page like one that failed; the queue
      // being full (503) and an oversized answer stay final.
      let browserErr: unknown = null;
      got = await this.viaBrowser(e.url, this.browserFetch, generation).catch((err: unknown) => {
        if (!(err instanceof ResourceError && err.transport && this.pageFetch)) throw err;
        browserErr = err;
        return null;
      });
      // Cookies are not what this server wants (a service worker or a token in page script adds it),
      // or the answer is still not of the right type: ask the page itself.
      if (!ok(got) && this.pageFetch) {
        gone();
        const inPage = await this.viaPage(e.url, generation);
        if (ok(inPage)) {
          got = inPage;
          if (generation === this.generation) this.pageHosts.add(host);
        } else got ??= inPage;
      }
      // No tier had the asset after Node's wrong answer: that answer is refused (415).
      if (refused && !ok(got)) {
        gone();
        throw refused;
      }
      if (!got && browserErr) throw browserErr;
      if (!got) throw new ResourceError(502, 'the server wants a login and the browser could not fetch it');
    }
    if (!got || got.status < 200 || got.status > 299) throw new ResourceError(502, `upstream answered ${got?.status ?? 'nothing'}`);
    // M1: fetched for a profile that is gone (accept would also register a stylesheet's URLs in the new one).
    gone();
    const served = this.accept(e, got);
    served.id = e.id;
    // A blob: cannot be read again once the page revokes it: kept until the LRU or a new profile drops it.
    const keep = blob ? Infinity : this.retainMs(got);
    // M2: an answer the cache does not take (too large for it) is not kept by the phone either.
    const admitted = keep > 0 && served.body.length <= this.opts.maxCacheBytes / 4;
    served.until = admitted ? this.now() + keep : 0;
    if (admitted) {
      this.cache.set(e.id, served);
      this.cacheBytes += served.body.length;
      this.evict();
    }
    return served;
  }

  /** Oldest retained answers go until the bodies and their compressed variants fit the budget. */
  private evict(): void {
    while (this.cacheBytes > this.opts.maxCacheBytes) {
      const oldId = this.cache.keys().next().value;
      if (oldId === undefined) break;
      this.dropCached(oldId);
    }
  }

  /**
   * P-cache-res M2: how long an answer may be kept. The browser's and the page's (cookies): 5 minutes.
   * Node's: never for no-store, private (or no-cache) or a Set-Cookie; else its max-age less its Age,
   * or its Expires against its Date; 10 minutes when it says nothing; at most an hour.
   */
  private retainMs(got: Fetched): number {
    const c = got.cache;
    if (!c) return BROWSER_RETAIN_MS;
    const cc = c.cacheControl.toLowerCase();
    if (c.setCookie || /(^|[\s,])(no-store|private|no-cache)([\s,=]|$)/.test(cc)) return 0;
    const maxAge = /(^|[\s,])max-age\s*=\s*"?(\d+)/.exec(cc);
    // RFC 9111 4.2.3: its age now is the larger of Age and how long ago its Date was (by the store's clock).
    const now = this.now();
    const date = Date.parse(c.date);
    const age = Math.max((Number(c.age) || 0) * 1000, Number.isNaN(date) ? 0 : now - date);
    let ms: number;
    if (maxAge) ms = Number(maxAge[2]) * 1000 - age;
    else if (c.expires) {
      const exp = Date.parse(c.expires);
      ms = Number.isNaN(exp) ? 0 : exp - (Number.isNaN(date) ? now : date) - age;
    } else ms = DEFAULT_RETAIN_MS;
    return Math.max(0, Math.min(ms, MAX_RETAIN_MS));
  }

  private dropCached(id: string): void {
    const c = this.cache.get(id);
    if (!c) return;
    this.cache.delete(id);
    this.cacheBytes -= c.body.length + (c.gzip?.length ?? 0) + (c.br?.length ?? 0);
  }

  /** Would `accept` take this answer (no exception, no CSS rewrite)? */
  private acceptable(e: Entry, got: Fetched): boolean {
    const type = got.type.split(';')[0]!.trim().toLowerCase();
    if (e.kind === 'css') {
      const head = got.body.toString('utf8', 0, Math.min(got.body.length, 256)).replace(/^﻿/, '').trimStart();
      return type === 'text/css' || (GENERIC.has(type) && !head.startsWith('<'));
    }
    return this.assetType(type, got.body) !== null;
  }

  /**
   * The type an image or font is served as, or null. A declared allowlisted type as it is; a generic
   * one by its first bytes; any other declared type (Google serves its symbol font as text/html)
   * only by a binary signature (never SVG: markup labelled as a page stays refused).
   */
  private assetType(type: string, body: Buffer): string | null {
    if (ASSET_MIME.has(type)) return type;
    const sniffed = sniffAsset(body);
    if (GENERIC.has(type) || type === 'image/jpg') return sniffed;
    return sniffed && sniffed !== 'image/svg+xml' ? sniffed : null;
  }

  /** Only images, fonts and CSS leave the bridge; CSS is rewritten against its own URL. */
  private accept(e: Entry, got: Fetched): Served {
    const type = got.type.split(';')[0]!.trim().toLowerCase();
    if (e.kind === 'css') {
      const head = got.body.toString('utf8', 0, Math.min(got.body.length, 256)).replace(/^﻿/, '').trimStart();
      if (type !== 'text/css' && !(GENERIC.has(type) && !head.startsWith('<'))) throw this.refusal(e, got);
      const css = rewriteCss(got.body.toString('utf8').replace(/^﻿/, ''), got.url, { register: (u, k, w) => this.register(u, k, e.referer, w) });
      return { mime: 'text/css; charset=utf-8', body: Buffer.from(css) };
    }
    const mime = this.assetType(type, got.body);
    if (!mime) throw this.refusal(e, got);
    return { mime, body: got.body };
  }

  /** The 415 for an answer `accept` does not take. */
  private refusal(e: Entry, got: Fetched): ResourceError {
    const type = got.type.split(';')[0]!.trim().toLowerCase() || 'no type';
    return new ResourceError(415, e.kind === 'css' ? `not a stylesheet (${type})` : `not an image or font (${type})`);
  }

  private async perHost<T>(host: string, run: () => Promise<T>): Promise<T> {
    let h = this.hosts.get(host);
    if (!h) this.hosts.set(host, (h = { busy: 0, waiting: [] }));
    const slot = h;
    if (slot.busy >= this.opts.hostConcurrency) await new Promise<void>((resolve) => slot.waiting.push(resolve));
    slot.busy++;
    try {
      return await run();
    } finally {
      slot.busy--;
      const next = slot.waiting.shift();
      if (next) next();
      else if (!slot.busy) this.hosts.delete(host);
    }
  }

  private viaPage(url: string, generation = this.generation): Promise<Fetched | null> {
    return this.viaBrowser(url, this.pageFetch, generation);
  }

  /** `generation`: the profile the load started in (M1: checked again after the queue wait). */
  private async viaBrowser(url: string, fetchFn: BrowserFetch | null = this.browserFetch, generation = this.generation): Promise<Fetched | null> {
    if (!fetchFn) return null;
    if (this.browserBusy >= this.opts.browserConcurrency) {
      if (this.browserWaiting.length >= 64) throw new ResourceError(503, 'too many resources waiting for the browser');
      await new Promise<void>((resolve) => this.browserWaiting.push(resolve));
    }
    this.browserBusy++;
    try {
      // M1: never ask the new profile's browser for what the old one's page named.
      if (generation !== this.generation) throw new ResourceError(404, 'the browser profile changed');
      const r = await fetchFn(url);
      if (r && r.body.length > this.opts.maxBodyBytes) throw new ResourceError(502, 'resource too large');
      return r;
    } catch (err) {
      if (err instanceof ResourceError) throw err;
      // The REPL's own size limit (repl-driver.ts) is as final as ours: no other tier is asked.
      if (/resource too large/i.test(String((err as Error)?.message ?? err))) throw new ResourceError(502, 'resource too large');
      const failed = new ResourceError(502, `browser fetch failed: ${(err as Error).message.split('\n')[0]}`);
      failed.transport = true;
      throw failed;
    } finally {
      this.browserBusy--;
      this.browserWaiting.shift()?.();
    }
  }

  /** GET with redirects followed by hand: each hop is http(s) and connects to a public address only. */
  private async nodeFetch(url: string, referer: string | null, strict = false): Promise<Fetched | 'login'> {
    let current = new URL(url);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (current.protocol !== 'http:' && current.protocol !== 'https:') throw new ResourceError(403, `refused: ${current.protocol} URL`);
      const res = await this.get(current, strict ? strictReferer(referer, current) : referer);
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, current);
        if (LOGIN.test(next.hostname + next.pathname + next.search) && next.href !== current.href) return 'login';
        current = next;
        continue;
      }
      if (status === 401 || status === 403 || status === 429) {
        res.resume();
        return { status, type: '', body: Buffer.alloc(0), url: current.href };
      }
      const body = await this.readBody(res);
      const h = res.headers;
      const cache = { cacheControl: String(h['cache-control'] ?? ''), expires: String(h.expires ?? ''), age: String(h.age ?? ''), date: String(h.date ?? ''), setCookie: !!h['set-cookie'] };
      return { status, type: String(res.headers['content-type'] ?? ''), body, url: current.href, cache };
    }
    throw new ResourceError(502, 'too many redirects');
  }

  private get(u: URL, referer: string | null): Promise<IncomingMessage> {
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const allow = this.opts.allowAddress;
    // An IP literal never goes through lookup(): judge it here.
    if (isIP(host) && !allow(host, host)) return Promise.reject(new ResourceError(403, `refused: ${host} is a private address`, host.toLowerCase()));
    const lookupFn = this.opts.lookup;
    const guarded = ((hostname: string, options: { all?: boolean }, cb: (err: Error | null, address?: string | LookupAddress[], family?: number) => void) => {
      lookupFn(hostname, { ...options, all: true }, (err, addrs) => {
        if (err) return cb(err);
        const list = addrs as unknown as LookupAddress[];
        if (!list.length || list.some((a) => !allow(a.address, hostname))) {
          return cb(Object.assign(new Error(`refused: ${hostname} resolves to a private address`), { code: 'ETETHERPRIVATE', host: hostname.toLowerCase() }));
        }
        if (options.all) cb(null, list);
        else cb(null, list[0]!.address, list[0]!.family);
      });
    }) as unknown as typeof dnsLookup;
    const request = u.protocol === 'https:' ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      const req = request(u, {
        method: 'GET',
        lookup: guarded,
        timeout: this.opts.timeoutMs,
        headers: {
          'User-Agent': this.opts.userAgent,
          Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,font/*,text/css,*/*;q=0.8',
          'Accept-Encoding': 'gzip, deflate, br',
          ...(referer && /^https?:/i.test(referer) ? { Referer: referer } : {}),
        },
      });
      req.on('response', resolve);
      req.on('timeout', () => req.destroy(new Error('timed out')));
      req.on('error', (err: Error & { code?: string; host?: string }) => {
        reject(err.code === 'ETETHERPRIVATE' ? new ResourceError(403, err.message, err.host) : err);
      });
      req.end();
    });
  }

  private readBody(res: IncomingMessage): Promise<Buffer> {
    const enc = String(res.headers['content-encoding'] ?? '').toLowerCase();
    const stream = enc === 'gzip' || enc === 'x-gzip' ? res.pipe(createGunzip()) : enc === 'br' ? res.pipe(createBrotliDecompress()) : enc === 'deflate' ? res.pipe(createInflate()) : res;
    const max = this.opts.maxBodyBytes;
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      stream.on('data', (c: Buffer) => {
        size += c.length;
        if (size > max) {
          res.destroy();
          reject(new ResourceError(502, 'resource too large'));
          return;
        }
        chunks.push(c);
      });
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', reject);
      res.on('error', reject);
    });
  }
}
