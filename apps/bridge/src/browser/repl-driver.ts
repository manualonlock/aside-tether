import { EventEmitter } from 'node:events';
import { Codec, type Capabilities, type DialogInfo, type DomNode, type DomOp, type NavAction, type PageState, type TabInfo, type Viewport } from '@aside-tether/protocol';
import type { CastFrame, CdpFrames } from './cdp-frames.ts';
import { ChurnGuard } from './dom-churn.ts';
import { tetherDomRelease, tetherDomScroll, tetherDomTake, tetherDomTap, tetherPageFetchJob, type DomTapPlace, type PageFetched } from './dom-helper.ts';
import { FrameMerger, type FrameNode, type HelperTake } from './dom-frames.ts';
import { MAX_SHOT_BYTES, PIC_TAKE_MS, ShotPacer, rawPics } from './dom-pics.ts';
import { KEY_CODES, clipToCssRect, navFailure, normalizeUrl, pngDimensions, shotTruncation, type BrowserDriver, type BrowserResource, type CapturedScreenshot, type DomScroll, type DomTap, type DomTapResult, type DriverEvents, type DriverInput, type RawDom, type RawPic, type ScreenshotOptions, type StreamOptions } from './driver.ts';
import { McpStdioClient } from './mcp-stdio.ts';
import { restoreSpilled, wrapForSpill } from './repl-output.ts';
import { needsMobileUa } from './mobile-ua.ts';
import { loadSitePatches, matchSitePatch } from './site-patches.ts';

const MARK = '@@TETHER@@';
/** HTML mode: the DOM take's line in the frame call's output (not a MARK line: those are positional). */
const DOM_MARK = '@@TETHER-DOM@@';
/** HTML mode, F1: the takes of frames of another origin, `[{f: frameId, r: take}]`. */
const DOMF_MARK = '@@TETHER-DOMF@@';
/** HTML mode, F2: the viewport screenshot taken for canvases the page cannot read back (base64 JPEG). */
const DOMS_MARK = '@@TETHER-DOMS@@';
/** Aside refuses every evaluate in a tab that holds certain frames (its own security control: never worked around). */
const VAULT_BLOCK = /values filled by Aside Vault/i;
const HELPER_MISSING = /^(?:MCP error:\s*)?(?:Error:\s*)?(?:ReferenceError:\s*)?['"`]?__tether['"`]?\s+is not defined\b/im;
const TAB_POLL_MS = 3000;
/**
 * A screenshot normally takes 20-70 ms. Some tabs stop drawing and never answer one; without
 * Playwright's own timeout the REPL keeps waiting long after our MCP call gives up, and every
 * queued call (tab switches included) waits behind it.
 */
const SHOT_TIMEOUT_MS = 3000;
/**
 * A frame is captured at the phone's dpr (Sharp 2x, Fast 1.3x), up to this dpr. Above
 * UNCUT_CAPTURE_DPR it is also held to this many pixels (390x780 at 3x). Measured on a live Aside
 * at 390x780: 1.3x 91 KB a frame, 2x 186 KB, 3x 430 KB and 6.6 fps; 4x (4.9 MP) drops to 5.5 fps.
 */
const MAX_CAPTURE_DPR = 3;
const MAX_CAPTURE_PIXELS = 2_800_000;
/**
 * Up to here the pixel limit never cuts: 2x is the laptop screen's own scale, what the plain
 * screenshot gave before frames were captured at the phone's dpr, whatever the size of the page.
 */
const UNCUT_CAPTURE_DPR = 2;
/**
 * A scaled capture that has not answered by now is given up, and the plain screenshot is taken in
 * the time left of SHOT_TIMEOUT_MS (a live capture takes 50-160 ms). The page then gets plain
 * screenshots for the back-off, after which the scaled capture is tried again. The same back-off
 * follows a scaled capture that was refused.
 */
const CAPTURE_ANSWER_MS = 1200;
const CAPTURE_BACKOFF_MS = 10_000;
/**
 * Page for "+ New" without a URL. openTab() waits until the page is interactive, and in Aside
 * about:blank takes 5-30 s to get there (it timed out in testing); a real page takes about 0.6 s.
 */
const NEW_TAB_URL = 'https://www.google.com/';
/** With CDP frames: how often the REPL still reads page state and dialogs. */
const META_POLL_MS = 300;
/** Aside's tab strip + toolbar above the page (measured: 1050 px window, 1008 px page). */
const DESKTOP_CHROME_PX = 42;
/**
 * With CDP frames: the screencast stays silent for this long after a restart (a tab Chromium
 * stopped painting), or it never sent a frame, and the REPL takes one screenshot, at most this
 * often. A still page is not shot: each restart sends one frame of it. A screenshot that could not
 * be taken at the cast's scale (see __tether.capture) has another pixel size than the cast frames
 * (the window's scale, not the phone's dpr), and each change of size restarts the H.264 encoder
 * with a keyframe.
 */
const KEEPALIVE_SHOT_MS = 1000;
/**
 * With CDP frames: no screencast frame for this long, or a new URL, and the screencast is
 * restarted, at most this often. Chromium can stop casting a tab after it navigates.
 */
const REARM_CAST_MS = 2000;
/**
 * HTML mode pacing (start to start): a page that changes is taken every 120 ms, one that stayed the
 * same for five takes every 400 ms, and input makes the next take run at once.
 */
const DOM_BUSY_MS = 120;
const DOM_IDLE_MS = 400;
const DOM_IDLE_AFTER = 5;
/** A take that does not answer in this time is given up (the page may still be busy with it). */
const DOM_TAKE_MS = 4000;
/** F1: what one frame of another origin gets for its take (the page's own take has DOM_TAKE_MS). */
const FRAME_TAKE_MS = 600;
/** Takes that timed out in a row before the hub is told the page cannot be mirrored. */
const DOM_FAIL_AFTER = 3;
/** close() gives the streamed tab its page back first; after this long it drops the REPL anyway. */
const CLOSE_CLEANUP_MS = 1500;
/** A REPL call this slow holds up taps and tab switches: it is logged. */
const SLOW_REPL_MS = 1500;
/** An in-page DOM take this slow blocks the page's own main thread: it is logged. */
const SLOW_TAKE_MS = 300;
/** A tap's check in the page, or a mirrored scroll, that does not answer in this time is given up. */
const DOM_INPUT_MS = 3000;
/**
 * A goto or reload is waited for this long inside its REPL call. Aside's goto() returns only when the
 * server has answered and the page is "interactive" (up to 30 s each), and the REPL runs one call at
 * a time: everything else (frames, taps, the tab list, Stop) would wait behind it. A page that loads
 * fast, or fails fast, is still answered as before.
 */
const NAV_GRACE_MS = 1200;
/** A navigation not seen to commit counts as over after this long (loading flag, HTML mode takes, mouse input). */
const NAV_PENDING_MS = 60_000;
/**
 * Until a navigation commits, the page answers neither script nor the mouse (checked on a live
 * Aside; the keyboard and screenshots still work): mouse input is given up after this long.
 */
const NAV_BUSY_INPUT_MS = 600;
/**
 * Past NAV_PENDING_MS a page that still has not committed gets its mouse steps again (it may be a
 * living one: a download, a 204), but never unbounded: one that does not answer in this time is
 * given up, and the steps that follow are dropped for NAV_LATE_QUIET_MS before one is tried again.
 */
const NAV_LATE_INPUT_MS = 3000;
const NAV_LATE_QUIET_MS = 15_000;
/** During such a navigation a frame's screenshot is given up after this long, without a picture. */
const NAV_BUSY_SHOT_MS = 1000;
/**
 * Stop, Back and Forward run in the page; one that has not committed a navigation runs nothing, so
 * they are answered after this long at the latest. (Such a navigation cannot be stopped from the
 * REPL: window.stop() does not run, and the page's CDP session is not exposed. Checked live.)
 */
const NAV_ACT_MS = 1000;
/** Largest resource the browser fetches for /res. */
const MAX_RESOURCE_BYTES = 8 * 1024 * 1024;
/**
 * The browser's fetch for /res, headers and body together. The REPL runs one call at a time and
 * drops a fetch when the call that started it returns (checked live again for P-html-repl: AbortError
 * ~200 ms after the call ended), so the fetch cannot run beside taps and frames: the URLs waiting are
 * asked together in one call (runResourceBatch), which gets this long, and a URL that did not answer
 * is not asked again for a while. The page's own fetch (fetchInPage) has no such limit: see PAGE_FETCH_MS.
 */
const RESOURCE_FETCH_MS = 3000;
/**
 * The page's own fetch for /res (fetchInPage) runs in the page, which keeps going after the REPL call
 * that started it: it gets this long (headers and body, AbortController in the page) and holds no lane.
 * Short REPL calls start it and collect what finished, every PAGE_JOB_POLL_MS while any is pending.
 */
const PAGE_FETCH_MS = 8000;
const PAGE_JOB_CALL_MS = 1500;
/**
 * A collect is tiny: a page that does not answer it in this long is not answering (a hung script, a
 * navigation the helper does not know of), and is not asked again for PAGE_JOB_SLOW_MS, so the lane
 * the inputs share is never held long. The job still ends at the bridge's deadline.
 */
const PAGE_JOB_COLLECT_MS = 400;
const PAGE_JOB_SLOW_MS = 1000;
const PAGE_JOB_POLL_MS = 80;
/** The bridge stops waiting this long after the page's own deadline (a page that went away, a lost REPL). */
const PAGE_JOB_GRACE_MS = 2000;
const RESOURCE_RETRY_MS = 60_000;
/** Browser fetches asked together in one REPL call (resources.ts sends at most its own limit at once). */
const RESOURCE_BATCH_MAX = 8;
const RESOURCE_FAILS_MAX = 256;

/** What `__tether.pageState()` reports; history flags are missing when unknown (Back/Forward stay enabled). */
type ReplPageState = { url: string; title: string; loading?: boolean; pending?: boolean; canGoBack?: boolean; canGoForward?: boolean };

function toPageState(tabId: string, meta: ReplPageState): PageState {
  return { tabId, url: meta.url, title: meta.title, loading: meta.loading ?? false, canGoBack: meta.canGoBack ?? true, canGoForward: meta.canGoForward ?? true };
}

/** One history read of a page (`__tether.readHistory`). `exact`: the Navigation API saw every entry. */
type HistoryRead = { back: boolean; forward: boolean; exact?: boolean; n?: number; key?: string };
/**
 * The entry the phone's last goto on a tab made, as the first history read after it saw it:
 * `history.length`, the entry's Navigation API key (none on an error page) and the address.
 * Still empty before that read.
 */
type ForwardTip = { n?: number; key?: string; url?: string };

/**
 * Whether Forward has somewhere to go, from a history read of the page at `url`. An exact read is
 * the answer. One that is not (cross-origin history; for the rest of the tab's life after an error
 * page) only knows "more than one entry", which left Forward on for good. One more case is certain
 * then: a goto makes the last entry of the tab, so while the page is still that entry (`tip`)
 * nothing is ahead. Back, by whoever, leaves that entry, and Forward is as unknown as before.
 * Runs inside the REPL as well (see BOOTSTRAP): it must not use anything outside itself.
 */
export function canGoForwardFrom(h: HistoryRead, url: string, tip: ForwardTip | undefined): boolean {
  if (h.exact || !tip) return h.forward;
  if (tip.n === undefined) return false;
  const same = tip.n === h.n && (tip.key !== undefined ? tip.key === h.key : h.key === undefined && tip.url === url);
  return same ? false : h.forward;
}

/**
 * Mouse input: given up, not waited for, while the page has not committed a navigation. One that
 * never commits (a download, a 204) stops counting after NAV_PENDING_MS, as everywhere else.
 * One miss is enough (as for the screenshot, noShot): the mouse steps that follow are dropped at
 * once until the page commits (the main frame's framenavigated, see __tether.go), so a row of taps
 * does not hold Stop behind it. A page that still answers the mouse keeps it: only a step that was
 * really given up turns it off.
 * After NAV_PENDING_MS the page gets the mouse back only as far as it answers: while it still has
 * not committed (live: such a step waits the REPL's full 30 s, with everything else behind it) a
 * step is given up after NAV_LATE_INPUT_MS and the following ones are dropped for a while
 * (lateMiss, its own mark: noMouse is the first minute's and does not outlive it).
 */
function mouseCode(body: string): string {
  return `{ const run = async () => { ${body} }; const pg = __tether.pg; const nav = __tether.navBusy(pg, ${NAV_PENDING_MS}) ? __tether.navOf(pg) : null;
    const late = !nav && __tether.navBusy(pg) ? __tether.navOf(pg) : null;
    if (nav) { if (!nav.noMouse && !(await __tether.orSkip(async () => { await run(); return true; }, ${NAV_BUSY_INPUT_MS}))) nav.noMouse = true; }
    else if (!late) await run();
    else if (Date.now() - (late.lateMiss ?? 0) >= ${NAV_LATE_QUIET_MS} && !(await __tether.orSkip(async () => { await run(); return true; }, ${NAV_LATE_INPUT_MS}))) late.lateMiss = Date.now(); }`;
}

/**
 * Persistent REPL-side helpers. Installed for each REPL isolate; the REPL keeps one
 * top-level scope, so the helpers live on globalThis and calls stay in block scope.
 */
const BOOTSTRAP = `
globalThis.__tether ??= { pg: null, dialogs: [], dialogSeq: 0, open: new Map(), titles: new WeakMap(), viewportPending: false };
__tether.history ??= new WeakMap();
// Page handles and their listeners can outlive the helper.
globalThis.__tetherHookedPages ??= new WeakSet();
__tether.hasDialog = (pg) => __tether.dialogs.some((dialog) => dialog.pg === pg);
// Back/Forward from the page's history. navigation.canGoBack is exact only when the Navigation API
// sees every entry (same-origin history); otherwise only "one entry" (a fresh tab) is certain. A page
// can define its own global "navigation", so the in-page read must not throw on it.
__tether.readHistory = (pg) => (async () => pg.evaluate(() => {
  let n = 2;
  try { n = history.length; } catch {}
  // Which entry this is, for the mark of the phone's own goto (noFwd).
  let key;
  try { const k = globalThis.navigation?.currentEntry?.key; if (typeof k === 'string') key = k; } catch {}
  try {
    const nav = globalThis.navigation;
    if (nav && typeof nav.entries === 'function' && typeof nav.canGoBack === 'boolean' && typeof nav.canGoForward === 'boolean'
      && nav.entries().length === n) return { back: nav.canGoBack, forward: nav.canGoForward, exact: true, n, key };
  } catch {}
  return { back: n > 1, forward: n > 1, n, key };
}))().catch(() => undefined);
// Forward where the read above is not exact: the entry the phone's last goto made is the tab's last
// one (canGoForwardFrom). Per tab, like the navigation records; lost with the helper (Forward is
// then on, as it was).
__tether.noFwd ??= new Map();
__tether.canGoForwardFrom = ${canGoForwardFrom.toString()};
// The goto of this record committed: its entry is the last one. Once per goto (\`tip\`).
__tether.navTip = (pg, n) => { if (n.tip) { n.tip = false; __tether.noFwd.set(__tether.navKey(pg), {}); } };
// A goto or reload the phone asked for: started here, waited for at most \`ms\`. When the call returns
// with the wait still open, the REPL aborts the wait ("Operation aborted") and the navigation itself
// goes on in the browser (checked live). Until the page commits it runs no script and takes no mouse
// input, so whatever needs the page is skipped or given up early meanwhile (navBusy).
// One record per tab, by its target id (the page handle of a tab may not stay the same one): a
// navigation in another tab leaves it alone, and the tab keeps it while the phone looks elsewhere.
__tether.navs ??= new Map();
__tether.navKey = (pg) => pg.targetId ?? pg;
__tether.navOf = (pg) => __tether.navs.get(__tether.navKey(pg));
globalThis.__tetherNavHooked ??= new WeakSet();
__tether.navHook = (pg) => {
  if (__tetherNavHooked.has(pg)) return;
  __tetherNavHooked.add(pg);
  // Only marks: the REPL aborts page calls made from an event listener.
  pg.on('domcontentloaded', () => { const n = globalThis.__tether?.navOf?.(pg); if (n) n.over = true; });
  // The main frame committed: the new document answers the mouse, also when its URL is the old
  // one (a reload) and DOMContentLoaded is still to come. Never in the way of the navigation.
  try {
    pg.on('framenavigated', (frame) => {
      try { const n = globalThis.__tether?.navOf?.(pg); if (n && (typeof pg.mainFrame !== 'function' || frame === pg.mainFrame())) { n.noMouse = false; n.lateMiss = 0; if (Date.now() - n.at < ${NAV_PENDING_MS}) __tether.navTip(pg, n); } } catch {}
    });
  } catch {}
};
// The bridge's own note of a navigation that has not committed, for a helper that was installed
// again and lost its record. Never over a record the helper has; one whose page has left \`from\`
// meanwhile is dropped by navBusy at its first look.
__tether.navSeed = (key, from, at, stopped) => {
  if (!__tether.navs.has(key)) __tether.navs.set(key, { from, at, over: false, seeded: true, ...(stopped ? { stopped: true } : {}) });
};
// Two spellings of one address ("https://a.test" and "https://a.test/").
__tether.sameUrl = (a, b) => { try { return new URL(a).href === new URL(b).href; } catch { return a === b; } };
// \`to\`: the address of a goto (none for a reload).
__tether.go = async (pg, start, ms, to) => {
  // The navigation of this tab that is still on its way, if any (the record a goto would replace).
  const prev = __tether.navBusy(pg, ${NAV_PENDING_MS}) ? __tether.navOf(pg) : null;
  // Go again on the address that is still loading: the browser keeps the request it has and refuses
  // a second start as "aborted" (seen live), so nothing is started and nothing changes. The phone
  // is answered as for the first Go (loading again, also after a Stop that could not cancel it).
  if (prev && to !== undefined && prev.to !== undefined && __tether.sameUrl(prev.to, to)) {
    delete prev.stopped;
    return { done: false, err: null, from: prev.from, at: prev.at };
  }
  // \`tip\`: a goto whose new entry is still to come (a reload makes none).
  const nav = { from: pg.url(), at: Date.now(), over: false, to, tip: to !== undefined };
  __tether.navs.set(__tether.navKey(pg), nav);
  __tether.navHook(pg);
  const out = { done: false, err: null };
  // Both branches handled here: a rejection after this call is nobody's (no unhandled rejection).
  const wait = (async () => start(pg))().then(() => { out.done = true; }, (e) => { out.done = true; out.err = String(e?.message ?? e).slice(0, 300); });
  let timer;
  try { await Promise.race([wait, new Promise((resolve) => { timer = setTimeout(resolve, ms); })]); } finally { clearTimeout(timer); }
  // The same refusal where the address on its way is not known (a record put back by navSeed): the
  // goto failed, but it may have ended nothing, so the record of the navigation before it stays.
  // Where the address is known to be another one, the browser did let go of the first for it (a
  // 204, a download), as it does for a reload.
  if (out.done && prev?.seeded && to !== undefined && /ERR_ABORTED/.test(out.err ?? '') && !prev.over && pg.url() === prev.from) {
    __tether.navs.set(__tether.navKey(pg), prev);
    return { done: true, err: out.err, from: prev.from, at: prev.at };
  }
  if (out.done) nav.over = true;
  // A goto that ended: it made an entry when it worked or left another page (Chrome's error page)
  // behind; one that failed on the page it started from (a 204, a refusal) made none.
  if (out.done) { if (!out.err || pg.url() !== nav.from) __tether.navTip(pg, nav); nav.tip = false; }
  // A copy: what settles the wait after this call is the REPL's abort, not the page.
  return { done: out.done, err: out.err, from: nav.from, at: nav.at };
};
// The phone's navigation of this page has not committed yet (the document is still the old one).
// \`cap\`: only while it is younger than that many ms.
__tether.navBusy = (pg, cap) => {
  const n = __tether.navOf(pg);
  if (!n || n.over) return false;
  if (pg.url() !== n.from) { n.over = true; return false; }
  return cap === undefined || Date.now() - n.at < cap;
};
// Runs \`run\`, but gives it up (quietly, undefined) after \`ms\`.
__tether.orSkip = async (run, ms) => {
  let timer;
  try { return await Promise.race([(async () => run())(), new Promise((resolve) => { timer = setTimeout(resolve, ms); })]); } finally { clearTimeout(timer); }
};
// The frame's picture at the scale the phone asked for (\`dpr\`: Sharp or Fast). page.screenshot()
// always answers at the laptop screen's own scale, whatever is emulated (checked live), so the
// capture is asked of the tab the way screenshot() itself asks, with the scale in the clip:
// pixels = css size x screen scale x clip.scale. \`_sendToTarget\` is Aside's own, private channel:
// without it, or without a \`dpr\`, this is the plain screenshot. A capture that fails otherwise
// than by a timeout is taken once more as a plain screenshot and noted for the log (captureErr):
// a change in Aside must not stop the stream. Runs inside the bounded call of __tether.shot.
// One that does not answer at all is given up after ${CAPTURE_ANSWER_MS} ms, well before the bound
// of __tether.shot: a private channel that hangs is not a tab that does not draw, as long as the
// plain screenshot answers. Either way the page then gets plain screenshots for the back-off
// (captureOff: the time until which), so that not every frame asks the channel, or waits for it, again.
// \`maxScale\` (desktop mode: 1) keeps the capture at or under the screen's own scale.
__tether.captureOff ??= new WeakMap();
__tether.nativeDpr ??= new WeakMap();
// The screen's scale as the page sees it (setViewportSize leaves it alone). Read once per page; a
// page that does not answer is asked again two seconds later, and gets plain screenshots meanwhile.
__tether.nativeScale = async (pg) => {
  const known = __tether.nativeDpr.get(pg);
  if (known?.dpr) return known.dpr;
  if (known && Date.now() < known.retryAt) return 0;
  let dpr;
  try { dpr = await __tether.orSkip(() => pg.evaluate(() => window.devicePixelRatio), 300); } catch {}
  __tether.nativeDpr.set(pg, dpr > 0 ? { dpr } : { retryAt: Date.now() + 2000 });
  return dpr > 0 ? dpr : 0;
};
__tether.capture = async (pg, opts, call) => {
  const { dpr, maxScale, backoff, ...plain } = opts;
  const off = backoff > 0 ? backoff : ${CAPTURE_BACKOFF_MS};
  const later = 'plain screenshots for ' + Math.round(off / 1000) + ' s, then it is tried again';
  // The scaled capture itself was asked (what fails before it is not the channel's).
  let asked = false;
  if (!dpr || typeof pg._sendToTarget !== 'function' || Date.now() < (__tether.captureOff.get(pg) ?? 0)) return pg.screenshot(plain);
  try {
    const size = pg.viewportSize?.();
    const native = size?.width && size?.height ? await __tether.nativeScale(pg) : 0;
    if (!native) return await pg.screenshot(plain);
    const scale = maxScale ? Math.min(maxScale, dpr / native) : dpr / native;
    asked = true;
    const shot = await __tether.orSkip(async () => {
      const view = (await pg._sendToTarget('Page.getLayoutMetrics'))?.cssVisualViewport;
      return (await pg._sendToTarget('Page.captureScreenshot', {
        format: 'jpeg', quality: plain.quality,
        clip: { x: view?.pageX ?? 0, y: view?.pageY ?? 0, width: size.width, height: size.height, scale },
      })) ?? null;
    }, ${CAPTURE_ANSWER_MS});
    if (shot !== undefined) {
      if (!shot?.data || typeof shot.data !== 'string') throw new Error('Page.captureScreenshot returned no picture');
      return Buffer.from(shot.data, 'base64');
    }
  } catch (e) {
    const why = String(e?.message ?? e);
    // A timeout is a tab that does not draw (the frame loop's check), a dialog is the caller's.
    if (/time(d)? ?out/i.test(why) || __tether.hasDialog(pg)) throw e;
    // Nobody waits for the picture any more: no second capture is asked of the page.
    if (call?.over) return undefined;
    const picture = await pg.screenshot(plain);
    // A channel that refuses is not asked with every frame either.
    if (asked) __tether.captureOff.set(pg, Date.now() + off);
    __tether.captureErr = why.slice(0, 200) + (asked ? ': ' + later : '');
    return picture;
  }
  // No answer. Nobody waits for the picture any more (a navigation on its way: __tether.shot gave
  // up first): no second capture is asked of the page.
  if (call?.over) return undefined;
  // A tab that does not draw answers this one neither: __tether.shot then fails as a timeout, as before.
  const picture = await pg.screenshot(plain);
  // Only a plain screenshot that came in time says it was the channel; an open dialog holds both.
  if (!call?.over && !__tether.hasDialog(pg)) {
    __tether.captureOff.set(pg, Date.now() + off);
    __tether.captureErr = 'no answer in ${CAPTURE_ANSWER_MS} ms: ' + later;
  }
  return picture;
};
// The frame loop's screenshot. One that answers nothing must not hold the REPL (Playwright's own
// timeout is not always honoured): during a navigation it is given up without a picture; otherwise
// it fails as a timeout, which is what the stalled-tab check of the frame loop looks for.
__tether.shot = async (pg, opts) => {
  const nav = __tether.navBusy(pg, ${NAV_PENDING_MS}) ? __tether.navOf(pg) : null;
  // Seen live: a tab with an emulated viewport answers no screenshot until its navigation commits.
  // One miss is enough: the following frame calls only read the page state (the picture is the old
  // page, standing still) until the page commits.
  if (nav?.noShot) return undefined;
  let timer;
  // For the capture: this call has returned (with a picture, without one, or as a timeout).
  const call = { over: false };
  try {
    return await Promise.race([__tether.capture(pg, opts, call), new Promise((resolve, reject) => {
      timer = setTimeout(() => { if (nav) { nav.noShot = true; resolve(undefined); } else reject(new Error('page.screenshot timed out')); }, nav ? ${NAV_BUSY_SHOT_MS} : opts.timeout + 500);
    })]);
  } finally { clearTimeout(timer); call.over = true; }
};
// History is re-read only when forced (attach, after navigate), on a URL change, or when the last read
// is older than 1 s; title() and the history read share one 500 ms bound. A value read for another URL
// is never reported: unknown (no answer, dialog open) leaves Back/Forward enabled.
__tether.pageState = async (pg, force = false) => {
  const url = pg.url();
  // A dialog can open during title(), which has no timeout option.
  if (!__tether.hasDialog(pg)) {
    const last = __tether.history.get(pg);
    const due = force || !last || last.url !== url || Date.now() - last.at > 1000;
    let timer;
    try {
      // During a navigation that has not committed the page answers neither: do not wait for it.
      const bound = new Promise((resolve) => { timer = setTimeout(resolve, __tether.navBusy(pg, ${NAV_PENDING_MS}) ? 80 : 500); });
      const [title, h] = await Promise.all([
        Promise.race([pg.title().catch(() => undefined), bound]),
        due ? Promise.race([__tether.readHistory(pg), bound]) : undefined,
      ]);
      if (title !== undefined) __tether.titles.set(pg, title);
      if (h) {
        __tether.history.set(pg, { ...h, url, at: Date.now() });
        // The first read after the phone's goto: this is what its entry looks like.
        const tip = __tether.noFwd.get(__tether.navKey(pg));
        if (tip && tip.n === undefined) Object.assign(tip, { n: h.n, key: h.key, url });
      }
    } finally { clearTimeout(timer); }
  }
  const h = __tether.history.get(pg);
  const known = h?.url === url;
  // A navigation the phone stopped but the page could not (nav.stopped) is not shown as loading; it
  // is still \`pending\`: the page answers nothing until it commits, so every guard stays.
  const busy = __tether.navBusy(pg, ${NAV_PENDING_MS});
  return { url, title: __tether.titles.get(pg) ?? '', loading: busy && !__tether.navOf(pg).stopped, ...(busy ? { pending: true } : {}), canGoBack: known ? h.back : true, canGoForward: known ? __tether.canGoForwardFrom(h, url, __tether.noFwd.get(__tether.navKey(pg))) : true };
};
__tether.prepareViewport = async (pg, viewport) => {
  // A page that has not committed a navigation may not answer the resize: it waits for the commit.
  if (!__tether.viewportPending || __tether.hasDialog(pg) || __tether.navBusy(pg, ${NAV_PENDING_MS})) return;
  try { await pg.setViewportSize(viewport); }
  catch (e) { if (__tether.hasDialog(pg)) return; throw e; }
  __tether.viewportPending = false;
  if (!__tether.hasDialog(pg)) {
    try { await pg.bringToFront?.(); } catch {}
  }
};
// Desktop mode: the size the tab has in its laptop window. A tab nothing emulates yet
// (viewportSize() is null) tells exactly, so attach notes it; one that already carries a size
// (a phone session before, or a tab the REPL opened at its default) is sized from its window.
// Never touches a page that shows a dialog or has not committed a navigation (it would hang).
__tether.natural ??= new WeakMap();
__tether.noteNatural = async (pg) => {
  if (__tether.natural.has(pg) || __tether.hasDialog(pg) || __tether.navBusy(pg, ${NAV_PENDING_MS})) return;
  try {
    if (pg.viewportSize?.()) return;
    const m = await pg.evaluate(() => typeof window !== 'undefined' ? { width: Math.round(innerWidth), height: Math.round(innerHeight) } : null);
    if (m && m.width >= 480 && m.height >= 320) __tether.natural.set(pg, m);
  } catch {}
};
__tether.desktopSize = async (pg, tid) => {
  const known = __tether.natural.get(pg);
  if (known) return known;
  const fit = (w, h) => ({ width: Math.min(2560, Math.round(w)), height: Math.max(480, Math.min(1600, Math.round(h))) });
  let w = null;
  try {
    const t = tid ? (await listBrowserTabs()).find((t) => t.targetId === tid) : null;
    if (t?.windowId != null && chrome.windows?.get) w = await chrome.windows.get(t.windowId);
  } catch {}
  if (!w) { try { w = await chrome.windows?.getCurrent?.(); } catch {} }
  if (w && w.width >= 640 && w.height >= 480) return fit(w.width, w.height - ${DESKTOP_CHROME_PX});
  return { width: 1440, height: 900 };
};
// Tabs Chrome unloaded to save memory ("discarded") hang attachBrowserTab() on Page.enable for
// 30 s+ and can stall the whole REPL. chrome.tabs.query() (allowed) tells which ones are asleep
// and which are pinned (Aside's sidebar tiles, not its bookmarks); listBrowserTabs() ids differ,
// so match on url + windowId.
__tether.tabs = async () => {
  const bt = await listBrowserTabs();
  let ct = [];
  try { ct = await chrome.tabs.query({}); } catch {}
  return bt.map((t) => {
    const c = ct.find((c) => c.url === t.url && c.windowId === t.windowId);
    return { targetId: t.targetId, title: (c?.title || t.title || '').trim(), url: t.url, active: !!t.active,
      faviconUrl: t.faviconUrl, asleep: !!c && (c.status === 'unloaded' || !!c.discarded), pinned: !!c?.pinned, own: __tether.open.has(t.targetId) };
  });
};
// The cached page of a tab Aside Tether opened, only while the tab is still open. A tab closed
// outside this session (another session, the page's own window.close()) leaves a page that still
// says isClosed() === false and fails every call: the live tab list tells. A dead one is dropped.
__tether.cached = async (tid) => {
  const pg = tid ? __tether.open.get(tid) : null;
  if (!pg) return null;
  // An entry keyed by URL (no targetId) cannot be looked up in the list.
  const listed = !pg.targetId || (await listBrowserTabs()).some((t) => t.targetId === pg.targetId);
  if (listed && !pg.isClosed?.()) return pg;
  __tether.open.delete(tid);
  if (!listed) throw new Error('No open browser tab found for targetId ' + tid);
  return null;
};
// Every attach races a timeout: a hung attach must not lock the REPL.
__tether.attach = async (tid, ms = 10000) => {
  let timer;
  try {
    return await Promise.race([attachBrowserTab(tid), new Promise((_, rj) => { timer = setTimeout(() => rj(new Error('ATTACH_TIMEOUT')), ms); })]);
  } finally { clearTimeout(timer); }
};
// The only way to wake a sleeping tab from the REPL is to open its URL again.
__tether.wake = async (url) => {
  let p;
  try { p = await openTab(url); } catch (e) { throw new Error('NO_BROWSER_WINDOW: ' + String(e)); }
  const id = p.targetId ?? p.url();
  __tether.open.set(id, p);
  return { pg: p, id };
};
// Site patches (site-patches.ts): CSS/JS applied to the tab only while a phone views it.
// CSS goes in a constructed stylesheet (no CSP check, survives the page rewriting <head>); JS runs
// once per document via a string evaluate (CDP, so no CSP eval check) and may set
// window.__tetherPatchCleanup to undo itself.
__tether.sitePatches ??= {};
__tether.patchedPg ??= null;
__tether.matchSitePatch = ${matchSitePatch.toString()};
__tether.applyPatch = async (pg) => {
  const p = __tether.matchSitePatch(__tether.sitePatches, pg.url());
  if (!p || __tether.hasDialog(pg)) return;
  const code = '(() => { const css = ' + JSON.stringify(p.css ?? '') + ';'
    + 'document.documentElement?.setAttribute("data-tether-phone", "");'
    + 'if (css) { const s = window.__tetherSheet ??= new CSSStyleSheet(); s.replaceSync(css);'
    + ' if (!document.adoptedStyleSheets.includes(s)) document.adoptedStyleSheets = [...document.adoptedStyleSheets, s]; }'
    + (p.js ? 'if (!window.__tetherPatchJs) { window.__tetherPatchJs = true; try {\\n' + p.js + '\\n} catch (e) { console.warn("Aside Tether site patch", e); } }' : '')
    + '})()';
  try { await __tether.patchRun(pg, () => pg.evaluate(code)); } catch {}
};
// A page that has not committed a navigation runs no script: the call would be held for its full
// 30 s, and with it the phone that leaves the tab, stops viewing or comes back to it. So putting a
// patch on or taking it off is tried for a moment only, for the page that still answers (a
// download, a 204). Nothing is lost by giving up: the document that carries the patch goes away
// with the commit, and the new one gets its patch from refreshPatch.
__tether.patchRun = async (pg, run) => {
  if (__tether.navBusy(pg, ${NAV_PENDING_MS})) await __tether.orSkip(run, ${NAV_BUSY_INPUT_MS});
  else await run();
};
__tether.removePatch = async (pg) => {
  if (!pg || pg.isClosed?.() || __tether.hasDialog(pg)) return;
  try {
    await __tether.patchRun(pg, () => pg.evaluate(() => {
      document.documentElement?.removeAttribute('data-tether-phone');
      const s = window.__tetherSheet;
      if (s) document.adoptedStyleSheets = document.adoptedStyleSheets.filter((x) => x !== s);
      if (window.__tetherPatchJs) {
        window.__tetherPatchJs = false;
        try { window.__tetherPatchCleanup?.(); } catch {}
        window.__tetherPatchCleanup = undefined;
      }
    }));
  } catch {}
};
// The page the phone views (null: none). The previous one gets its page back.
__tether.setPatchTarget = async (pg) => {
  const prev = __tether.patchedPg;
  if (prev && prev !== pg) await __tether.removePatch(prev);
  __tether.patchedPg = pg;
  if (pg) await __tether.applyPatch(pg);
};
globalThis.__tetherPatchHooked ??= new WeakSet();
// A reload or navigation drops the patch with the document. The REPL aborts page calls made from an
// event listener, so the listener only marks the page and the next frame call puts the patch back.
__tether.patchStale ??= new WeakSet();
__tether.refreshPatch = async (pg) => {
  if (pg !== __tether.patchedPg || !__tether.patchStale.has(pg) || __tether.hasDialog(pg)) return;
  __tether.patchStale.delete(pg);
  await __tether.applyPatch(pg);
};
// HTML mode (dom-helper.ts): the in-page helper keeps its state per document, so a new document
// starts over with a snapshot by itself. A take that does not answer in time is given up, never
// waited for (a dialog opening during it would hang evaluate()).
__tether.domHelper = ${tetherDomTake.toString()};
// This bridge's slot for the helper's state on the page: another bridge mirroring the same tab keeps
// its own (with one shared state, each one's takes made the other's ack stale: a snapshot per take).
__tether.domOwner ??= 'b' + Math.random().toString(36).slice(2, 12);
// The pages a take ran in (dom-helper.ts leaves an observer, listeners and a stylesheet there)
// until tetherDomRelease gave them back.
__tether.domPgs ??= new Set();
__tether.domPg ??= null;
__tether.domTake = async (pg, arg, ms) => {
  // Also skipped while a navigation has not committed: the take would only time out.
  if (__tether.hasDialog(pg) || __tether.navBusy(pg, ${NAV_PENDING_MS})) return undefined;
  // Another tab than the last take's: the tab mirrored before gets its page back first.
  if (__tether.domPg !== pg) {
    __tether.domPg = pg;
    await __tether.domRelease(pg);
  }
  __tether.domPgs.add(pg);
  let timer;
  try {
    const bound = new Promise((resolve) => { timer = setTimeout(() => resolve('{"k":"err","why":"timeout"}'), ms); });
    // Aside throws some refusals at once (not as a rejected promise): never out of this call.
    const take = Promise.resolve().then(() => pg.evaluate(__tether.domHelper, { ...arg, owner: __tether.domOwner })).then(
      (r) => typeof r === 'string' ? r : '{"k":"err","why":"no result"}',
      (e) => JSON.stringify({ k: 'err', why: String(e?.message ?? e).slice(0, 200) }));
    return await Promise.race([take, bound]);
  } finally { clearTimeout(timer); }
};
// HTML mode input (dom-helper.ts). A tap is checked in the page right before the click (document,
// node, text, hit test), then clicked with trusted mouse input, all in one REPL call.
__tether.domTapFn = ${tetherDomTap.toString()};
__tether.domScrollFn = ${tetherDomScroll.toString()};
__tether.domBounded = async (pg, fn, arg, ms, late) => {
  let timer;
  try {
    const bound = new Promise((resolve) => { timer = setTimeout(() => resolve(late), ms); });
    const owned = arg && typeof arg === 'object' ? { ...arg, owner: __tether.domOwner } : { owner: __tether.domOwner };
    return await Promise.race([Promise.resolve().then(() => pg.evaluate(fn, owned)).catch(() => late), bound]);
  } finally { clearTimeout(timer); }
};
// Leave HTML mode: every mirrored page but the one to keep gets the helper's state, observer and scrollbar
// sheet removed. A page showing a dialog (evaluate would hang) or not answering in time stays
// listed and is tried again at the next release.
__tether.domReleaseFn = ${tetherDomRelease.toString()};
__tether.domRelease = async (keep) => {
  for (const p of [...__tether.domPgs]) {
    if (p === keep) continue;
    if (p.isClosed?.()) { __tether.domPgs.delete(p); continue; }
    if (__tether.hasDialog(p)) continue;
    // Frames of another origin had their own helper (F1): best effort, the page decides.
    for (const f of __tether.xFrames(p)) await __tether.domBounded(f, __tether.domReleaseFn, undefined, 500, false);
    if (await __tether.domBounded(p, __tether.domReleaseFn, undefined, 1000, false)) __tether.domPgs.delete(p);
  }
  if (!keep) __tether.domPg = null;
};
// F1: frames whose parent cannot read them (another origin; Aside lets the same site through) get
// their own helper, run with frame.evaluate in the same call. The others are walked by their parent.
__tether.xorigin = (a, b) => {
  try {
    const u = new URL(a), v = new URL(b);
    return /^https?:$/.test(u.protocol) && /^https?:$/.test(v.protocol) && u.origin !== v.origin;
  } catch { return false; }
};
__tether.xFrames = (pg) => {
  const list = [];
  try {
    const main = pg.mainFrame();
    for (const f of pg.frames()) {
      if (f === main || f.frameId === main.frameId) continue;
      const p = f.parentFrame?.();
      if (!p || !__tether.xorigin(f.url(), p.url())) continue;
      list.push(f);
      if (list.length >= 16) break;
    }
  } catch {}
  return list;
};
__tether.frameById = (pg, id) => {
  try { return pg.frames().find((f) => f.frameId === id) ?? null; } catch { return null; }
};
__tether.domTakeFrames = async (pg, acks, snap, ms, pics, skip, refused, rest) => {
  // Same guard as the page's own take: a dialog would hang evaluate, a navigation only times out.
  if (__tether.hasDialog(pg) || __tether.navBusy(pg, ${NAV_PENDING_MS})) return [];
  const list = __tether.xFrames(pg);
  // Each frame has its own short budget and they run side by side: one that is stuck costs ms at most,
  // never the page's take. A frame in \`skip\` (it failed again and again) is not asked at all.
  return Promise.all(list.map(async (f) => {
    if (skip?.includes(f.frameId)) return { f: f.frameId, r: '{"k":"err","why":"skipped"}' };
    // Its host is not displayed (dom-frames.ts resting): not taken; a page snapshot asks it all the same.
    if (!snap && rest?.includes(f.frameId)) return { f: f.frameId, r: '{"k":"rest"}' };
    const ack = snap ? -1 : (acks[f.frameId] ?? -1);
    let timer;
    try {
      const bound = new Promise((resolve) => { timer = setTimeout(() => resolve('{"k":"err","why":"timeout"}'), ms); });
      const take = Promise.resolve().then(() => f.evaluate(__tether.domHelper, { ack, snap: ack < 0, child: true, owner: __tether.domOwner, ...(pics === false ? { pics: false } : {}), ...(refused?.[f.frameId]?.length ? { pr: refused[f.frameId] } : {}) })).then(
        (r) => typeof r === 'string' ? r : '{"k":"err","why":"no result"}',
        (e) => JSON.stringify({ k: 'err', why: String(e?.message ?? e).slice(0, 200) }));
      return { f: f.frameId, r: await Promise.race([take, bound]) };
    } finally { clearTimeout(timer); }
  }));
};
// /res fallback (resources.ts): read a URL with the page's own fetch (service worker, tokens, blob: URLs).
// Started in the page and collected later (tetherPageFetchJob), so a slow resource never holds the REPL.
// pageJobs: job id -> the page it runs in (the stream may move to another tab meanwhile).
__tether.pageJobFn = ${tetherPageFetchJob.toString()};
__tether.pageJobs = new Map();
__tether.pageJobSlow = new WeakMap();
__tether.pageFetchStart = async (pg, arg, ms) => {
  if (__tether.hasDialog(pg) || __tether.navBusy(pg, ${NAV_PENDING_MS})) return { err: 'page busy' };
  const r = await __tether.domBounded(pg, __tether.pageJobFn, { op: 'start', ...arg }, ms, { err: 'timed out' });
  if (r !== 'ok') return r && typeof r === 'object' && 'err' in r ? r : { err: 'page fetch not started' };
  __tether.pageJobs.set(arg.id, pg);
  return 'ok';
};
__tether.pageFetchCollect = async (ids, drop, ms) => {
  const out = [];
  const byPg = new Map();
  const group = (id, key) => {
    const pg = __tether.pageJobs.get(id);
    if (!pg) { if (key === 'ids') out.push({ id, res: { err: 'page fetch lost' } }); return; }
    let g = byPg.get(pg);
    if (!g) byPg.set(pg, g = { ids: [], drop: [] });
    g[key].push(id);
  };
  for (const id of ids) group(id, 'ids');
  for (const id of drop) { group(id, 'drop'); __tether.pageJobs.delete(id); }
  await Promise.all([...byPg].map(async ([pg, g]) => {
    if (pg.isClosed?.()) {
      for (const id of g.ids) { __tether.pageJobs.delete(id); out.push({ id, res: { err: 'page closed' } }); }
      return;
    }
    // A dialog blocks evaluate, a navigation that has not committed answers nothing, and a page that did
    // not answer the last collect is left alone a moment: asked again later (the bridge's deadline ends a
    // job that never comes; a committed navigation answers 'page navigated').
    if (__tether.hasDialog(pg) || __tether.navBusy(pg, ${NAV_PENDING_MS})) return;
    if ((__tether.pageJobSlow.get(pg) ?? 0) > Date.now()) return;
    const r = await __tether.domBounded(pg, __tether.pageJobFn, { op: 'collect', ...g }, ms, null);
    if (!Array.isArray(r)) { __tether.pageJobSlow.set(pg, Date.now() + ${PAGE_JOB_SLOW_MS}); return; }
    __tether.pageJobSlow.delete(pg);
    for (const it of r) { __tether.pageJobs.delete(it.id); out.push(it); }
  }));
  return out;
};
__tether.domTap = async (pg, arg, ms, steps) => {
  if (__tether.hasDialog(pg) || __tether.navBusy(pg, ${NAV_PENDING_MS})) return { ok: false, why: 'busy' };
  const first = arg.frame ? __tether.frameById(pg, arg.frame) : pg;
  if (!first) return { ok: false, why: 'gone' };
  let place = await __tether.domBounded(first, __tether.domTapFn, arg, ms, { ok: false, why: 'busy' });
  // F1: a node in a frame of another origin. Its point there, then each host's frame up to the page
  // (the last step) adds its offset and checks that nothing covers it.
  for (const st of steps ?? []) {
    if (!place?.ok) break;
    const target = st.f === null ? pg : __tether.frameById(pg, st.f);
    if (!target) return { ok: false, why: 'gone' };
    place = await __tether.domBounded(target, __tether.domTapFn, { ...st.arg, at: { x: place.x, y: place.y } }, ms, { ok: false, why: 'busy' });
  }
  if (!place?.ok) return place ?? { ok: false, why: 'busy' };
  const m = pg.mouse;
  await m.move(place.x, place.y);
  await m.down();
  await m.up();
  return place;
};
__tether.domScroll = async (pg, arg, ms, frames) => {
  if (__tether.hasDialog(pg) || __tether.navBusy(pg, ${NAV_PENDING_MS})) return 'busy';
  // F1: items of frames of another origin, each in its own frame.
  for (const g of frames ?? []) {
    const f = __tether.frameById(pg, g.f);
    if (f) await __tether.domBounded(f, __tether.domScrollFn, g.arg, ms, 'busy');
  }
  return arg.items.length ? __tether.domBounded(pg, __tether.domScrollFn, arg, ms, 'busy') : 'ok';
};
'ready'
`;

/**
 * Fallback driver over `aside mcp` (works with a stock Aside, no debugging port).
 * Pull model: each frame is a REPL call (~65-75 ms on an M-series Mac => ~12 fps).
 * Inputs share the same serial channel but jump the queue ahead of frame captures.
 */
export class ReplDriver extends EventEmitter<DriverEvents> implements BrowserDriver {
  readonly kind = 'repl' as const;
  readonly capabilities: Capabilities;
  private bin: string;
  private profile: string | null;
  /** `--account` of the profile (u<id>) when it is not in the CLI's current Aside account; null otherwise. */
  private account: string | null;
  /** Directory of site patches (site-patches.ts); null = off. */
  private sitePatchesDir: string | null;
  private mcp: McpStdioClient | null = null;
  private queue = new ReplQueue();
  /**
   * `stage`: the phone's own stage size; in desktop mode `viewport` holds the laptop size instead.
   * `dpr`: the dpr the phone asked for (Sharp or Fast), in desktop mode too, where `viewport.dpr` is 1.
   */
  private stream: { tabId: string; url: string; viewport: Viewport; stage: { width: number; height: number }; dpr: number; quality: number; maxFps: number } | null = null;
  private demand = false;
  private loopRunning = false;
  private tabTimer: NodeJS.Timeout | null = null;
  private lastTabsJson = '';
  private lastPageJson = '';
  private mouseAt: { x: number; y: number } | null = null;
  /** Pointer of the CDP input path (`inputViaCdp`). */
  private cdpMouse: { at: { x: number; y: number } | null; down: boolean } = { at: null, down: false };
  /**
   * CDP wheel/drag in flight, and what arrived meanwhile (deltas summed, latest move wins). A page
   * with a slow main thread (Teams) acks each event late; sending every one would queue seconds of
   * scrolling behind the finger, so at most one of each is in flight, like the REPL queue.
   */
  private cdpWheel: { busy: boolean; pending: { x: number; y: number; dx: number; dy: number } | null } = { busy: false, pending: null };
  private cdpDrag: { busy: boolean; pending: { x: number; y: number } | null } = { busy: false, pending: null };
  private announcedDialogs = new Set<string>();
  /** Screenshot timeouts in a row for the current stream; kept across frame-loop restarts. */
  private failed = { stream: null as object | null, count: 0, told: false, reloaded: false };
  /**
   * Per tab: its goto or reload is still on its way until `until`: the tab is navigating, not stalled.
   * Kept while the phone views another tab. `from` and `at` are the helper's own record
   * (__tether.go), put back when the helper is installed again (navSeedCode).
   */
  private navPending = new Map<string, { from: string; at: number; until: number; stopped: boolean }>();
  /** Pushed frames over CDP (TETHER_FRAMES=cdp); null = REPL screenshots only. */
  private frames: CdpFrames | null;
  private offFrames: (() => void) | null = null;
  private lastShotAt = 0;
  /** Last screencast frame shown (not merely received: stale sizes and background tabs do not count). */
  private lastCastAt = 0;
  private lastRearmAt = 0;
  /** URL the screencast was last (re)started for. */
  private castUrl: string | null = null;

  /** HTML mode: DOM viewers want takes; `domAck` is the helper rev the last take returned (-1: none, so a snapshot). */
  private domDemand = false;
  private domAck = -1;
  /** B-108: the document `domAck` belongs to (sent with it: a rev alone matches across documents). */
  private domDoc = 0;
  private domSnapWanted = false;
  private domIdle = 0;
  private domNextAt = 0;
  private domTimeouts = 0;
  /** Failed takes in a row (timeouts included); DOM_FAIL_AFTER of them is reported once. */
  private domErrors = 0;
  /** F1: takes of frames of another origin, merged into the page's (dom-frames.ts). */
  private domFrames = new FrameMerger();
  /** Unasked snapshots of the same document and other bridges on the tab: logged loudly (dom-churn.ts). */
  private churn: ChurnGuard;
  /** The take in flight asked for a snapshot (ack -1 or snap). */
  private domAskedSnap = false;
  /** F2: canvas and video pictures (off with TETHER_DOM_PICS=0); the viewport shots for the unreadable ones. */
  private domPics: boolean;
  private shots = new ShotPacer();
  /** F2: pictures the hub dropped (global ids), asked for again in the next take. */
  private picsRefused: number[] = [];
  /** F2: a viewport shot over MAX_SHOT_BYTES even after the retake was given up (logged once). */
  private shotBigWarned = false;
  /** F2: when the phone last scrolled the mirror (a shot then would not match the boxes). */
  private domScrollAt = 0;
  /** TETHER_DOM_STATS=1: in-page take times, logged as p50/p95 every 100 takes. */
  private domStats: number[] | null;
  /** Times the REPL helper had to be installed again; a take that straddles one is not trusted. */
  private helperRestarts = 0;
  /** A scaled capture that failed has been logged (once: it would repeat with every frame). */
  private captureWarned = false;
  /** How long a page gets plain screenshots after a scaled capture that did not answer. */
  private captureBackoffMs: number;
  private domTakeMs: number;
  /** A take was sent to a page since the last release: there is helper state to remove (dom-helper.ts). */
  private domUsed = false;
  /** A stream was started on this connection: close() has a tab to give back first. */
  private streamed = false;
  /** How long close() waits for that cleanup before it drops the REPL anyway. */
  private closeCleanupMs: number;
  /** Wakes the frame loop from its pause (DOM demand, a snapshot request, input). */
  private wakeLoop: (() => void) | null = null;
  /** HTML mode: the phone's scroll positions not sent to the page yet (latest per node), for one document. */
  private domScrolls: { tabId: string; doc: number; items: Map<number, { node: number; x: number; y: number }> } | null = null;

  /** /res: URLs the browser's fetch got no answer from, and until when they are not asked again. */
  private resourceFails = new Map<string, number>();
  /** /res through the page: fetches running in the page, by job id, and ids to forget at the next collect. */
  private pageJobs = new Map<number, { resolve: (r: PageFetched) => void; reject: (e: Error) => void; deadline: number }>();
  private pageJobSeq = 0;
  private pageJobDrop: number[] = [];
  private pageJobTimer: NodeJS.Timeout | null = null;
  private pageJobCollecting = false;
  /** /res through the browser's fetch: URLs waiting for the next batch call. */
  private resBatch: { url: string; resolve: (r: BrowserResource | null) => void; reject: (e: unknown) => void }[] = [];

  /** Bridge log, for REPL calls slow enough to hold up input. */
  private log: ((m: string) => void) | null;

  constructor(opts: { asideBin: string; profile: string | null; account?: string | null; maxFps: number; frames?: CdpFrames | null; sitePatchesDir?: string | null; dom?: boolean; domTakeMs?: number; domPics?: boolean; closeCleanupMs?: number; captureBackoffMs?: number; log?: (m: string) => void }) {
    super();
    this.log = opts.log ?? null;
    this.churn = new ChurnGuard(this.log);
    this.domTakeMs = opts.domTakeMs ?? DOM_TAKE_MS;
    this.domPics = opts.domPics ?? process.env.TETHER_DOM_PICS !== '0';
    this.domStats = process.env.TETHER_DOM_STATS === '1' ? [] : null;
    this.captureBackoffMs = opts.captureBackoffMs ?? CAPTURE_BACKOFF_MS;
    this.closeCleanupMs = Math.min(opts.closeCleanupMs ?? CLOSE_CLEANUP_MS, CLOSE_CLEANUP_MS);
    this.sitePatchesDir = opts.sitePatchesDir ?? null;
    this.bin = opts.asideBin;
    this.profile = opts.profile;
    this.account = opts.account ?? null;
    this.frames = opts.frames ?? null;
    // Screenshots top out at ~15 fps; a screencast goes as fast as the page paints.
    this.capabilities = { driver: 'repl', touch: false, dialogs: false, mobileEmulation: false, maxFps: Math.min(opts.maxFps, this.frames ? 60 : 15), agent: true, ...(opts.dom ? { dom: true } : {}) };
  }

  async connect(): Promise<void> {
    // A profile of another Aside account is reached through that account (`--account u1:<profile>`).
    const args = ['mcp', ...(this.account ? ['--account', this.profile ? `${this.account}:${this.profile}` : this.account] : this.profile ? ['--profile', this.profile] : [])];
    const mcp = await McpStdioClient.start(this.bin, args);
    this.mcp = mcp;
    mcp.once('exit', (err) => this.disconnect(mcp, err));
    try {
      await this.rawExec(mcp, BOOTSTRAP, 'Aside Tether bridge setup');
    } catch (err) {
      this.disconnect(mcp, err as Error);
      throw err;
    }
    if (this.mcp !== mcp) throw new Error('aside mcp not connected');
    this.offFrames?.();
    this.offFrames = this.frames?.onFrame((f) => this.onCast(f)) ?? null;
    this.startTabPolling();
  }

  /**
   * The streamed tab gets its page back first (site patch, HTML mode state), like the CDP driver's
   * close. Bounded: the cleanup queues behind whatever REPL call is in flight, and a tab that does
   * not answer must not hold up shutdown or a profile switch.
   */
  async close(): Promise<void> {
    const mcp = this.mcp;
    if (!mcp) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      if (this.streamed) {
        const bound = new Promise<void>((resolve) => { timer = setTimeout(resolve, this.closeCleanupMs); });
        await Promise.race([this.stopStream().catch(() => {}), bound]);
      }
    } finally {
      clearTimeout(timer);
      this.disconnect(mcp, new Error('aside mcp closed'));
    }
  }

  private disconnect(mcp: McpStdioClient, err: Error): void {
    if (this.mcp !== mcp) return;
    this.mcp = null;
    this.stream = null;
    this.demand = false;
    this.domDemand = false;
    this.domUsed = false;
    this.streamed = false;
    this.offFrames?.();
    this.offFrames = null;
    void this.frames?.stop();
    this.stopTabPolling();
    this.endPageJobs(err);
    mcp.close();
    this.clearAnnouncedDialogs();
    this.emit('down', err);
  }

  listTabs(): Promise<TabInfo[]> {
    return this.queue.input(() => this.readTabs());
  }

  /** Unqueued: only call from inside a queue job. */
  private async readTabs(): Promise<TabInfo[]> {
    const tabs = await this.json<{ targetId: string; title: string; url: string; active: boolean; faviconUrl?: string; asleep: boolean; pinned?: boolean; own: boolean }[]>(
      `console.log('${MARK}' + JSON.stringify(await __tether.tabs()))`,
      'List tabs',
    );
    // Any other tab closes only through window.close() in the page (closeTab), which needs an attach:
    // a sleeping tab cannot be attached, so it cannot be closed from here. With CDP frames connected
    // every tab closes over CDP (Target.closeTarget needs no attach).
    const cdp = this.frames?.connected ?? false;
    return tabs.map((t) => ({ id: t.targetId, title: t.title, url: t.url, active: t.active, faviconUrl: t.faviconUrl, asleep: t.asleep || undefined, pinned: t.pinned || undefined, closeable: cdp || t.own || !t.asleep ? undefined : false }));
  }

  async createTab(url?: string): Promise<TabInfo> {
    // chrome.tabs.create is blocked in the REPL; openTab() is the only way. Its tabs belong to the
    // `aside mcp` session and close when the bridge restarts.
    const target = JSON.stringify(url ? normalizeUrl(url) : NEW_TAB_URL);
    const t = await this.queue.input(() =>
      this.json<{ id: string; url: string; title: string }>(
        `{ const p = await openTab(${target}); const id = p.targetId ?? p.url(); __tether.open.set(id, p);
           let tm; const title = await Promise.race([p.title().catch(() => ''), new Promise((r) => { tm = setTimeout(() => r(''), 500); })]).finally(() => clearTimeout(tm));
           console.log('${MARK}' + JSON.stringify({ id, url: p.url(), title })) }`,
        'Open tab',
        45_000,
      ),
    );
    return { ...t, active: true };
  }

  async closeTab(tabId: string): Promise<void> {
    const id = JSON.stringify(tabId);
    // closeTab() closes only the tabs this REPL session opened and chrome.tabs.remove is blocked, so
    // any other tab is asked to close itself with window.close(). Chrome honours that only for a tab
    // with one history entry (or one a script opened); the others stay open and are reported.
    // With CDP frames connected, Target.closeTarget closes any tab first (sleeping, back history,
    // another session's); the REPL then only waits for it to leave the list and forgets it.
    const cdp = await this.queue.input(() => this.frames?.closeTarget(tabId) ?? Promise.resolve(false));
    const { left } = await this.queue.input(() =>
      this.json<{ left: boolean }>(
        `{ const id = ${id};
           const isOpen = async () => (await listBrowserTabs()).some((t) => t.targetId === id);
           const own = __tether.open.get(id);
           if (${cdp}) for (let i = 0; i < 20 && await isOpen(); i++) await sleep(100);
           if (${cdp} && !await isOpen()) {
             __tether.open.delete(id);
             __tether.dialogs = __tether.dialogs.filter((x) => x.pg?.targetId !== id);
           }
           // An own tab that is already gone (closed outside this session) counts as closed.
           else if (own) { try { await closeTab(own); } catch (e) { if (await isOpen()) throw e; } __tether.open.delete(id); }
           else {
             const t = (await __tether.tabs()).find((t) => t.targetId === id);
             if (t && !t.asleep) {
               const had = getTabByTargetId(id);
               let pg = had;
               try { pg ??= await __tether.attach(id); } catch {}
               if (pg) {
                 for (const x of __tether.dialogs.filter((x) => x.pg === pg)) {
                   __tether.dialogs.splice(__tether.dialogs.indexOf(x), 1);
                   try { await x.d.dismiss(); } catch {}
                 }
                 let tm;
                 try { await Promise.race([pg.evaluate(() => window.close()), new Promise((r) => { tm = setTimeout(r, 1500); })]); } catch {}
                 finally { clearTimeout(tm); }
                 for (let i = 0; i < 10 && await isOpen(); i++) await sleep(100);
                 // Still open: let go of a tab attached only for this, keep one the phone was viewing.
                 if (!had && await isOpen()) { try { await closeTab(pg); } catch {} }
               }
             }
           }
           const left = await isOpen();
           if (!left) { __tether.navs.delete(id); __tether.noFwd.delete(id); }
           console.log('${MARK}' + JSON.stringify({ left })) }`,
        'Close tab',
        20_000,
      ),
    );
    if (!left) this.navPending.delete(tabId);
    if (!left && this.stream?.tabId === tabId) {
      this.stream = null;
      void this.frames?.stop();
      this.emit('streamLost', tabId);
    }
    // A tab another session opened (the laptop, an agent run) stays open: say so instead of "ok".
    // While Aside shows its Allow prompt for CDP (a connection attempt is pending), the phone is told
    // to click it; CDP that is unreachable or lost has nothing to click, so the plain reason goes out.
    if (left) throw new Error(`TAB_NOT_CLOSABLE${this.frames?.status === 'waiting' ? '_CDP_PENDING' : ''}: ${tabId}`);
  }

  async startStream(opts: StreamOptions): Promise<{ tabId: string }> {
    this.streamed = true;
    const { id, vp, ...page } = await this.queue.input(() => this.json<{ id: string; vp: { width: number; height: number } } & ReplPageState>(
      this.attachCode(opts),
      'Attach tab for Aside Tether',
    ));
    this.stream = { tabId: id, url: page.url, viewport: resolvedViewport(opts.viewport, vp), stage: { width: opts.viewport.width, height: opts.viewport.height }, dpr: opts.viewport.dpr, quality: opts.quality, maxFps: Math.min(opts.maxFps, this.capabilities.maxFps) };
    this.mouseAt = null;
    this.notePending(id, page);
    this.resetDom();
    this.followCast();
    // Show the new tab's address right away, before its first frame arrives.
    this.publishPage(toPageState(id, page));
    this.kickLoop();
    void this.refreshTabs();
    return { tabId: id };
  }

  private attachCode(opts: Pick<StreamOptions, 'tabId' | 'viewport'>, restoring = false): string {
    const target = opts.tabId ? JSON.stringify(opts.tabId) : 'null';
    const desktop = !!opts.viewport.desktop;
    return `{
        const id = ${target};
        let tid = id;
        // A tab Aside Tether opened and something else closed: the cached page is dead, the tab is gone.
        let pg = ${restoring} ? null : await __tether.cached(tid);
        if (${restoring}) pg = await __tether.attach(tid);
        else if (!pg) {
          const all = await __tether.tabs();
          // "Active" needs a focused window, and an unfocused profile window has none: prefer the
          // active awake tab, then any awake tab. Never attach a sleeping tab: reopen its URL.
          const want = tid ? all.find((t) => t.targetId === tid) : (all.find((t) => t.active && !t.asleep) ?? all.find((t) => !t.asleep) ?? all[0]);
          if (tid && !want) throw new Error('No open browser tab found for targetId ' + tid);
          if (!want) ({ pg, id: tid } = await __tether.wake(${JSON.stringify(NEW_TAB_URL)}));
          else if (want.asleep) ({ pg, id: tid } = await __tether.wake(want.url));
          else {
            tid = want.targetId;
            try { pg = await __tether.attach(tid); }
            catch (e) { if (String(e).includes('ATTACH_TIMEOUT')) ({ pg, id: tid } = await __tether.wake(want.url)); else throw e; }
          }
        }
        if (!__tetherHookedPages.has(pg)) {
          __tetherHookedPages.add(pg);
          pg.on('dialog', (d) => {
            const state = globalThis.__tether;
            if (!state) return;
            const dlgId = 'dlg-' + (++state.dialogSeq);
            state.dialogs.push({ id: dlgId, type: d.type(), message: d.message(), defaultPrompt: d.defaultValue(), url: pg.url(), d, pg });
          });
        }
        if (!__tetherPatchHooked.has(pg)) {
          __tetherPatchHooked.add(pg);
          pg.on('domcontentloaded', () => { globalThis.__tether?.patchStale?.add(pg); });
        }
        // A navigation of this tab that has not committed: its page (this handle) says when it does.
        __tether.navHook(pg);
        await __tether.noteNatural(pg);
        // Desktop mode: the laptop window's size (a REPL restart keeps the size it had).
        const vp = ${desktop && !restoring} ? await __tether.desktopSize(pg, tid ?? pg.targetId) : { width: ${opts.viewport.width}, height: ${opts.viewport.height} };
        __tether.viewportPending = true;
        await __tether.prepareViewport(pg, vp);
        __tether.sitePatches = ${JSON.stringify(loadSitePatches(this.sitePatchesDir))};
        // Site patches are phone CSS: a desktop view gets the site as the laptop has it.
        await __tether.setPatchTarget(${desktop} ? null : pg);
        const out = { id: tid ?? pg.targetId ?? pg.url(), vp, ...await __tether.pageState(pg, true) };
        // Only now is it the streamed page: an attach that failed above leaves the running stream
        // (frames, input) on the tab it had.
        __tether.pg = pg;
        console.log('${MARK}' + JSON.stringify(out));
      }`;
  }

  async updateViewport(viewport: Viewport): Promise<void> {
    const s = this.stream;
    if (!s) return;
    const wasDesktop = !!s.viewport.desktop;
    s.stage = { width: viewport.width, height: viewport.height };
    // A Sharp/Fast tap changes only this: the next capture is taken at it, the stream goes on.
    s.dpr = viewport.dpr;
    if (!viewport.desktop) s.viewport = viewport;
    // Desktop mode: the phone's stage does not size the tab; the laptop window does. The size is
    // known once the REPL has looked (the stream keeps its old one until then).
    // A page that has not committed a navigation may answer neither the resize nor the site patch
    // (seen live: the call was held for its full 30 s). Each is tried for a moment, for the page that
    // still answers (a download, a 204); otherwise the size is left to the first frame call after the
    // commit (prepareViewport), and the patch to the new document (refreshPatch puts it on).
    const vp = await this.queue.input(() => this.json<{ width: number; height: number }>(
      `{ const pg = __tether.pg;
         const vp = ${!!viewport.desktop} ? await __tether.desktopSize(pg, ${JSON.stringify(s.tabId)}) : { width: ${viewport.width}, height: ${viewport.height} };
         const busy = __tether.navBusy(pg, ${NAV_PENDING_MS});
         let late = false;
         if (__tether.hasDialog(pg)) __tether.viewportPending = true;
         else if (!busy) await pg.setViewportSize(vp);
         else if (!(await __tether.orSkip(async () => { await pg.setViewportSize(vp); return true; }, ${NAV_BUSY_INPUT_MS}))) late = __tether.viewportPending = true;
         if (${wasDesktop !== !!viewport.desktop}) {
           const target = ${!!viewport.desktop} ? null : pg;
           if (!busy) await __tether.setPatchTarget(target);
           else if (late || !(await __tether.orSkip(async () => { await __tether.setPatchTarget(target); return true; }, ${NAV_BUSY_INPUT_MS}))) __tether.patchedPg = target;
         }
         console.log('${MARK}' + JSON.stringify(vp)); }`,
      'Resize',
    ));
    if (viewport.desktop && this.stream === s) s.viewport = resolvedViewport(viewport, vp);
    this.followCast();
    this.pokeDom();
  }

  async stopStream(): Promise<void> {
    this.stream = null;
    void this.frames?.stop();
    // Attached user tabs keep the emulated size until reset; there is no "clear" in the REPL API.
    // Site patches and what HTML mode put into the page do come off: the laptop gets the site as it was.
    const dom = this.releaseDom();
    if (this.mcp && this.sitePatchesDir) {
      await this.queue.input(() => this.exec(`if (__tether.patchedPg) await __tether.setPatchTarget(null);`, 'Remove site patch')).catch(() => {});
    }
    await dom;
  }

  /**
   * HTML mode: nobody mirrors any more, so the pages that were mirrored get their observer, state
   * and scrollbar sheet removed (dom-helper.ts). Frame lane on purpose: a Frame call that carries a
   * take may already be queued, and input jobs overtake frame jobs, so a release in the input lane
   * would run first and that take would install everything again.
   */
  async releaseDom(): Promise<void> {
    if (!this.mcp || !this.domUsed) return;
    this.domUsed = false;
    this.domAck = -1;
    await this.queue.frame(() => this.exec(`await __tether.domRelease()`, 'Leave HTML mode', 10_000)).catch(() => {});
  }

  setFrameDemand(wanted: boolean): void {
    this.demand = wanted;
    if (wanted) this.kickLoop();
  }

  setDomDemand(wanted: boolean): void {
    if (!this.capabilities.dom) return;
    const was = this.domDemand;
    this.domDemand = wanted;
    if (wanted && !was) {
      // Viewers are back (HTML tried again on the same stream): a page that still fails is reported again.
      this.domTimeouts = 0;
      this.domErrors = 0;
      this.pokeDom();
    }
    if (wanted) this.kickLoop();
  }

  /** F2: the hub dropped these pictures (over its per-take budget) or refused the viewport shot: the helper sends them again. */
  refusePics(ids: number[], shot: boolean): void {
    if (shot) this.shots.forget();
    if (!ids.length) return;
    this.picsRefused.push(...ids);
    if (this.picsRefused.length > 512) this.picsRefused.splice(0, this.picsRefused.length - 512);
    this.pokeDom();
  }

  requestDomSnapshot(): void {
    this.domSnapWanted = true;
    this.pokeDom();
  }

  /** The next take runs now (input, a new size, a snapshot request) and the loop wakes for it. */
  private pokeDom(): void {
    this.domIdle = 0;
    this.domNextAt = 0;
    this.wakeLoop?.();
  }

  /** A new stream: whatever the helper has is not what the phones have. */
  private resetDom(): void {
    this.domAck = -1;
    this.churn.reset();
    this.domFrames.reset();
    this.shots.reset();
    this.picsRefused = [];
    this.domTimeouts = 0;
    this.domErrors = 0;
    this.pokeDom();
  }

  async domTap(tap: DomTap): Promise<DomTapResult> {
    if (!this.capabilities.dom || !this.stream || this.stream.tabId !== tap.tabId) return { ok: false, reason: 'stale' };
    // F1: a node of a frame of another origin is clicked through its frame, then each host up to the page.
    const route = this.tapRoute(tap);
    if (!route) return { ok: false, reason: 'gone' };
    const arg = JSON.stringify(route.arg);
    const steps = JSON.stringify(route.steps);
    const queuedAt = Date.now();
    this.shots.input(queuedAt);
    const place = await this.queue.input(async () => {
      const waited = Date.now() - queuedAt;
      if (waited >= SLOW_REPL_MS) this.log?.(`html: tap waited ${waited} ms for the REPL`);
      // Another tab since the tap was queued: never click what is there now. (The page's own check
      // below catches it too: another tab has another document.)
      if (this.stream?.tabId !== tap.tabId) return { ok: false as const, why: 'stale' as const };
      return this.json<DomTapPlace | { ok: false; why: 'busy' }>(
        `console.log('${MARK}' + JSON.stringify(await __tether.domTap(__tether.pg, ${arg}, ${DOM_INPUT_MS}, ${steps})))`,
        'Tap node',
        DOM_INPUT_MS + 5000,
      );
    });
    if (place.ok) {
      this.mouseAt = null;
      this.pokeDom(); // show what the click did as soon as it shows
      return { ok: true };
    }
    return { ok: false, reason: place.why, ...('by' in place && place.by ? { detail: place.by } : {}) };
  }

  /**
   * F1: how a tap reaches its node. The first call runs in the node's own frame (the page for ids
   * below FRAME_ID_BASE); each step then names the host of the frame before it, in its parent.
   */
  private tapRoute(tap: DomTap): { arg: Record<string, unknown>; steps: { f: string | null; arg: { doc: number; node: number; fx: number; fy: number } }[] } | null {
    const text = typeof tap.text === 'string' ? { text: tap.text } : {};
    const at = this.domFrames.resolve(tap.node);
    if (!at) return null;
    if (at.frameId === null) return { arg: { doc: tap.doc, node: tap.node, fx: tap.fx, fy: tap.fy, ...text }, steps: [] };
    const steps: { f: string | null; arg: { doc: number; node: number; fx: number; fy: number } }[] = [];
    for (let f: string | null = at.frameId, k = 0; f !== null; k++) {
      const host: number | undefined = k < 8 ? this.domFrames.hostOfFrame(f) : undefined;
      const h: FrameNode | null = host === undefined ? null : this.domFrames.resolve(host);
      if (!h || h.node === 0) return null;
      steps.push({ f: h.frameId, arg: { doc: h.frameId === null ? tap.doc : h.doc, node: h.node, fx: 0.5, fy: 0.5 } });
      f = h.frameId;
    }
    // The first call runs in the node's frame: the steps' frames are relative to the page's REPL handle.
    return { arg: { doc: at.doc, node: at.node, fx: tap.fx, fy: tap.fy, ...text, frame: at.frameId }, steps };
  }

  domScroll(sc: DomScroll): void {
    if (!this.capabilities.dom || !this.stream || this.stream.tabId !== sc.tabId || !this.mcp) return;
    let p = this.domScrolls;
    if (!p || p.tabId !== sc.tabId || p.doc !== sc.doc) p = this.domScrolls = { tabId: sc.tabId, doc: sc.doc, items: new Map() };
    p.items.set(sc.node, { node: sc.node, x: sc.x, y: sc.y });
    this.domScrollAt = Date.now();
    this.shots.input(this.domScrollAt);
    void this.queue.coalesce('domscroll', () => this.flushDomScroll()).catch(() => {});
  }

  /** One REPL call scrolls every node the phone moved since the last one (F1: frames of another origin in theirs). */
  private async flushDomScroll(): Promise<void> {
    const p = this.domScrolls;
    this.domScrolls = null;
    if (!p?.items.size || this.stream?.tabId !== p.tabId) return;
    const page: { node: number; x: number; y: number }[] = [];
    const byFrame = new Map<string, { doc: number; items: { node: number; x: number; y: number }[] }>();
    for (const it of p.items.values()) {
      const at = this.domFrames.resolve(it.node);
      if (!at) continue;
      if (at.frameId === null) {
        page.push(it);
        continue;
      }
      let g = byFrame.get(at.frameId);
      if (!g) byFrame.set(at.frameId, (g = { doc: at.doc, items: [] }));
      g.items.push({ node: at.node, x: it.x, y: it.y });
    }
    const arg = JSON.stringify({ doc: p.doc, items: page });
    const frames = JSON.stringify([...byFrame].map(([f, a]) => ({ f, arg: a })));
    await this.exec(`await __tether.domScroll(__tether.pg, ${arg}, ${DOM_INPUT_MS}, ${frames})`, 'Scroll mirror', DOM_INPUT_MS + 5000);
    this.domScrollAt = Date.now();
    // A virtual list renders other rows for the new position: look at them now.
    this.pokeDom();
  }

  /** The browser's own fetch() (profile cookies, no CORS) for a resource Node could not get. Low lane. */
  async fetchResource(url: string): Promise<BrowserResource | null> {
    if (!this.mcp || !/^https?:\/\//i.test(url)) return null;
    const failedUntil = this.resourceFails.get(url);
    if (failedUntil !== undefined) {
      if (Date.now() < failedUntil) throw new Error('resource did not answer a moment ago');
      this.resourceFails.delete(url);
    }
    return new Promise<BrowserResource | null>((resolve, reject) => {
      this.resBatch.push({ url, resolve, reject });
      // Queued a microtask later: an idle queue runs a job at once, and the requests asked in the same
      // turn (Promise.all) must all be waiting by then to go in that one call.
      if (this.resBatch.length === 1) queueMicrotask(() => void this.queue.frame(() => this.runResourceBatch()).catch(() => {}));
    });
  }

  /**
   * Every /res URL waiting for the browser's fetch, in one REPL call side by side: the REPL ends a fetch
   * when the call that started it returns (checked live), so the call holds the lane, but for the
   * slowest of them (RESOURCE_FETCH_MS at most) rather than for each one after another.
   */
  private async runResourceBatch(): Promise<void> {
    const batch = this.resBatch.splice(0, RESOURCE_BATCH_MAX);
    if (this.resBatch.length) void this.queue.frame(() => this.runResourceBatch()).catch(() => {});
    if (!batch.length) return;
    // No AbortController in the REPL: a timer bounds each wait (headers and body) instead.
    const code = `await Promise.all(${JSON.stringify(batch.map((b) => b.url))}.map(async (url, i) => {
      let timer;
      try {
        const got = (async () => { const r = await fetch(url, { credentials: 'include' }); return { r, u8: new Uint8Array(await r.arrayBuffer()) }; })();
        const { r, u8 } = await Promise.race([
          got,
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('resource fetch timed out')), ${RESOURCE_FETCH_MS}); }),
        ]);
        if (u8.length > ${MAX_RESOURCE_BYTES}) throw new Error('resource too large');
        let b64;
        if (typeof Buffer !== 'undefined') b64 = Buffer.from(u8).toString('base64');
        else { let s = ''; for (let j = 0; j < u8.length; j += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(j, j + 0x8000)); b64 = btoa(s); }
        console.log('${MARK}' + JSON.stringify({ i, status: r.status, type: r.headers.get('content-type') || '', url: r.url || url, b64 }));
      } catch (e) {
        console.log('${MARK}' + JSON.stringify({ i, err: String(e?.message ?? e).slice(0, 200) }));
      } finally { clearTimeout(timer); }
    }))`;
    const failed = (url: string) => {
      if (this.resourceFails.size >= RESOURCE_FAILS_MAX) this.resourceFails.delete(this.resourceFails.keys().next().value!);
      this.resourceFails.set(url, Date.now() + RESOURCE_RETRY_MS);
    };
    let out: string;
    try {
      out = await this.exec(code, 'Fetch page resource', RESOURCE_FETCH_MS + 7000);
    } catch (err) {
      for (const b of batch) {
        if (/timed out/i.test(String(err))) failed(b.url);
        b.reject(err);
      }
      return;
    }
    const answers = new Map<number, { status: number; type: string; url: string; b64: string } | { err: string }>();
    for (const line of marked(out)) {
      try {
        const a = JSON.parse(line) as { i: number } & ({ status: number; type: string; url: string; b64: string } | { err: string });
        answers.set(a.i, a);
      } catch { /* not ours */ }
    }
    batch.forEach((b, i) => {
      const a = answers.get(i);
      if (!a) return b.resolve(null);
      if ('err' in a) {
        if (/timed out/i.test(a.err)) failed(b.url);
        return b.reject(new Error(a.err));
      }
      b.resolve({ status: a.status, type: a.type, url: a.url, body: Buffer.from(a.b64, 'base64') });
    });
  }

  async fetchInPage(url: string): Promise<BrowserResource | null> {
    const tabId = this.stream?.tabId;
    if (!this.mcp || !tabId || !/^(https?|blob):/i.test(url)) return null;
    const key = 'page ' + url;
    const failedUntil = this.resourceFails.get(key);
    if (failedUntil !== undefined) {
      if (Date.now() < failedUntil) throw new Error('the page did not answer a moment ago');
      this.resourceFails.delete(key);
    }
    const id = ++this.pageJobSeq;
    const arg = JSON.stringify({ id, url, max: MAX_RESOURCE_BYTES, ms: PAGE_FETCH_MS });
    // A short call starts it in the page; the lane is free again while the page downloads.
    const started = await this.queue.frame(async () => {
      // Another tab since this was queued: its page cannot read this tab's blob: URLs or tokens.
      if (this.stream?.tabId !== tabId) return null;
      return this.json<'ok' | { err: string }>(`console.log('${MARK}' + JSON.stringify(await __tether.pageFetchStart(__tether.pg, ${arg}, ${PAGE_JOB_CALL_MS})))`, 'Start fetch in page', PAGE_JOB_CALL_MS + 5000);
    });
    const got: PageFetched | null = started === 'ok'
      ? await new Promise<PageFetched>((resolve, reject) => {
        this.pageJobs.set(id, { resolve, reject, deadline: Date.now() + PAGE_FETCH_MS + PAGE_JOB_GRACE_MS });
        this.schedulePageCollect();
      })
      : started;
    if (!got) return null;
    if ('err' in got) {
      if (/timed out/i.test(got.err)) {
        if (this.resourceFails.size >= RESOURCE_FAILS_MAX) this.resourceFails.delete(this.resourceFails.keys().next().value!);
        this.resourceFails.set(key, Date.now() + RESOURCE_RETRY_MS);
      }
      throw new Error(got.err);
    }
    return { status: got.status, type: got.type, url: got.url, body: Buffer.from(got.b64, 'base64') };
  }

  /** Collect finished page fetches soon, if any is pending (one collect call at a time, low lane). */
  private schedulePageCollect(): void {
    if (this.pageJobTimer || this.pageJobCollecting || (!this.pageJobs.size && !this.pageJobDrop.length)) return;
    this.pageJobTimer = setTimeout(() => {
      this.pageJobTimer = null;
      void this.collectPageJobs();
    }, PAGE_JOB_POLL_MS);
  }

  private async collectPageJobs(): Promise<void> {
    if (!this.mcp) return;
    const now = Date.now();
    // Past its deadline: given up here, and forgotten in the page at this collect.
    for (const [id, job] of this.pageJobs) {
      if (now <= job.deadline) continue;
      this.pageJobs.delete(id);
      this.pageJobDrop.push(id);
      job.resolve({ err: 'timed out' });
    }
    if (!this.pageJobs.size && !this.pageJobDrop.length) return;
    const ids = JSON.stringify([...this.pageJobs.keys()]);
    const drop = JSON.stringify(this.pageJobDrop.splice(0));
    this.pageJobCollecting = true;
    try {
      const done = await this.queue.frame(() => this.json<{ id: number; res: PageFetched }[]>(`console.log('${MARK}' + JSON.stringify(await __tether.pageFetchCollect(${ids}, ${drop}, ${PAGE_JOB_COLLECT_MS})))`, 'Collect fetches in page', PAGE_JOB_COLLECT_MS + 5000));
      for (const { id, res } of done) {
        const job = this.pageJobs.get(id);
        if (!job) continue;
        this.pageJobs.delete(id);
        job.resolve(res);
      }
    } catch {
      // Asked again next round; a job that never comes ends at its deadline (the page forgets it in a minute).
    } finally {
      this.pageJobCollecting = false;
      this.schedulePageCollect();
    }
  }

  /** The REPL is gone: every page fetch waiting on it fails now. */
  private endPageJobs(err: Error): void {
    if (this.pageJobTimer) clearTimeout(this.pageJobTimer);
    this.pageJobTimer = null;
    this.pageJobDrop = [];
    const jobs = [...this.pageJobs.values()];
    this.pageJobs.clear();
    for (const job of jobs) job.reject(err);
  }

  async input(ev: DriverInput): Promise<void> {
    if (!this.stream) return;
    // The page reacts to input: look at its DOM right after it rather than at the idle pace.
    if (this.domDemand) {
      this.shots.input(Date.now());
      this.pokeDom();
    }
    if (await this.inputViaCdp(this.stream.tabId, ev)) return;
    switch (ev.type) {
      case 'touch': {
        // No touch API in the REPL: emulate with the mouse (tap = click, drag = drag-select).
        const p = ev.points[0];
        if (!p) {
          if (ev.phase === 'end' || ev.phase === 'cancel') return this.act(mouseCode(`await __tether.pg.mouse.up();`), 'Release');
          return;
        }
        const { x, y } = p;
        if (ev.phase === 'start') return this.act(mouseCode(`const m = __tether.pg.mouse; await m.move(${x}, ${y}); await m.down();`), 'Tap');
        if (ev.phase === 'move') return this.queue.coalesce('move', () => this.exec(mouseCode(`await __tether.pg.mouse.move(${x}, ${y});`), 'Drag'));
        return this.act(mouseCode(`const m = __tether.pg.mouse; await m.move(${x}, ${y}); await m.up();`), 'Release');
      }
      case 'scroll': {
        const { x, y } = ev;
        return this.queue.coalesce(
          'scroll',
          (d) => {
            const move = this.mouseAt?.x === x && this.mouseAt?.y === y ? '' : `await __tether.pg.mouse.move(${x}, ${y});`;
            this.mouseAt = { x, y };
            return this.exec(mouseCode(`${move} await __tether.pg.mouse.wheel(${d?.dx ?? 0}, ${d?.dy ?? 0});`), 'Scroll');
          },
          { dx: ev.dx, dy: ev.dy },
        );
      }
      case 'text':
        return this.act(`await __tether.pg.keyboard.insertText(${JSON.stringify(ev.text)})`, 'Type');
      case 'key': {
        const mods = [ev.modifiers & 2 ? 'Control+' : '', ev.modifiers & 1 ? 'Alt+' : '', ev.modifiers & 4 ? 'Meta+' : '', ev.modifiers & 8 ? 'Shift+' : ''].join('');
        return this.act(`await __tether.pg.keyboard.press(${JSON.stringify(mods + ev.key)})`, 'Key');
      }
    }
  }

  /**
   * With CDP frames, input goes to the cast tab over the same CDP session: one local message per
   * event instead of a REPL round trip (~70 ms), so a scroll repaints as fast as the finger moves.
   * Same mouse semantics as the REPL path (tap = click, drag = drag-select). False = not cast
   * (Chromium reports it hidden, no Allow yet) or CDP failed: the REPL path handles the event.
   */
  private async inputViaCdp(tabId: string, ev: DriverInput): Promise<boolean> {
    if (!this.frames || !this.frames.showing(tabId)) return false;
    const frames = this.frames;
    const send = async (method: string, params: object) => {
      const p = frames.sendTo(tabId, method, params);
      if (!p) throw new Error('tab is not cast');
      await p;
    };
    const mouse = (type: string, x: number, y: number, extra: object = {}) =>
      send('Input.dispatchMouseEvent', { type, x, y, button: this.cdpMouse.down || type !== 'mouseMoved' ? 'left' : 'none', buttons: this.cdpMouse.down ? 1 : 0, pointerType: 'mouse', ...extra });
    try {
      switch (ev.type) {
        case 'touch': {
          const p = ev.points[0];
          const at = p ?? this.cdpMouse.at;
          if (ev.phase === 'start') {
            if (!p) return true;
            this.cdpMouse.at = { x: p.x, y: p.y };
            await mouse('mouseMoved', p.x, p.y);
            this.cdpMouse.down = true;
            await mouse('mousePressed', p.x, p.y, { clickCount: 1 });
          } else if (ev.phase === 'move') {
            if (!p) return true;
            this.cdpMouse.at = { x: p.x, y: p.y };
            const d = this.cdpDrag;
            d.pending = { x: p.x, y: p.y };
            if (d.busy) return true;
            d.busy = true;
            try {
              for (let m: { x: number; y: number } | null = d.pending; m; m = d.pending) {
                d.pending = null;
                await mouse('mouseMoved', m.x, m.y);
              }
            } finally {
              d.busy = false;
            }
          } else {
            if (!at || !this.cdpMouse.down) return true;
            if (p) await mouse('mouseMoved', p.x, p.y);
            this.cdpMouse.down = false;
            this.cdpMouse.at = { x: at.x, y: at.y };
            await mouse('mouseReleased', at.x, at.y, { clickCount: 1 });
          }
          break;
        }
        case 'scroll': {
          const w = this.cdpWheel;
          const q = w.pending;
          w.pending = { x: ev.x, y: ev.y, dx: (q?.dx ?? 0) + ev.dx, dy: (q?.dy ?? 0) + ev.dy };
          if (w.busy) return true;
          w.busy = true;
          try {
            for (let n: { x: number; y: number; dx: number; dy: number } | null = w.pending; n; n = w.pending) {
              w.pending = null;
              if (n.dx || n.dy) await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: n.x, y: n.y, deltaX: n.dx, deltaY: n.dy, pointerType: 'mouse' });
            }
          } finally {
            w.busy = false;
          }
          break;
        }
        case 'text':
          // insertText bypasses key mapping: Cyrillic, emoji and IME output arrive intact.
          await send('Input.insertText', { text: ev.text });
          break;
        case 'key': {
          const k = KEY_CODES[ev.key];
          const base = { key: ev.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode, modifiers: ev.modifiers };
          await send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', text: k.text, ...base });
          await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
          break;
        }
      }
      // The REPL's mouse no longer knows where the pointer is.
      this.mouseAt = null;
      return true;
    } catch {
      return false;
    }
  }

  async navigate(action: NavAction, url?: string): Promise<PageState | null> {
    if (!this.stream) return null;
    const targetUrl = action === 'goto' ? (url ? normalizeUrl(url) : 'about:blank') : undefined;
    if (targetUrl !== undefined) {
      this.stream.url = targetUrl;
      await this.frames?.setMobileUa(this.stream.tabId, !this.stream.viewport.desktop && needsMobileUa(targetUrl));
    }
    if (action === 'goto' || action === 'reload') {
      // The call returns after NAV_GRACE_MS at the latest; the page goes on loading and the frame
      // loop reports its URL and state (as it does for Back and Forward).
      const start = action === 'goto' ? `(pg) => pg.goto(${JSON.stringify(targetUrl)})` : `(pg) => pg.reload()`;
      const s = this.stream;
      const fromUrl = s.url;
      // The page state comes with the same call: a frame call in between could cost another second.
      const r = await this.queue.input(() =>
        this.json<{ done: boolean; err: string | null; from: string; at: number; page: ReplPageState }>(
          `{ const r = await __tether.go(__tether.pg, ${start}, ${NAV_GRACE_MS}, ${JSON.stringify(targetUrl)});
             console.log('${MARK}' + JSON.stringify({ ...r, page: await __tether.pageState(__tether.pg, true) })); }`,
          'Navigate',
          NAV_GRACE_MS + 10_000,
        ),
      );
      // Only a failure inside the grace is reported, in plain words. A later one shows as Chrome's
      // own error page in the picture.
      // A goto that failed may have ended nothing (the browser refused it as aborted and kept the
      // navigation before it): while the helper still reports that one, the bridge keeps its note.
      // The minute counts from the navigation's own start, also when Go was pressed again.
      if (r.done && !r.page.pending) this.navPending.delete(s.tabId);
      else this.navPending.set(s.tabId, { from: r.from, at: r.at, until: r.at + NAV_PENDING_MS, stopped: r.page.pending === true && r.page.loading === false });
      const failure = r.err ? navFailure(r.err, targetUrl ?? fromUrl) : null;
      if (failure) {
        this.log?.(`nav: ${action} failed: ${r.err}`);
        throw new Error(`NAV_FAILED: ${failure}`);
      }
      if (this.stream !== s) return null;
      const page = toPageState(s.tabId, r.page);
      this.publishPage(page);
      return page;
    }
    const fn = {
      // goBack()/goForward() wait for a load event and time out on bfcache/same-document
      // navigations; fire-and-forget history calls are enough, the frame loop reports the new URL.
      back: `() => history.back()`,
      forward: `() => history.forward()`,
      stop: `() => window.stop()`,
    }[action];
    // A Stop that ran ends the phone's navigation: nothing is loading any more, and the ERR_ABORTED
    // it leaves in the goto's wait is nobody's error (that wait is handled in __tether.go). One that
    // could not run (the page has not committed) only ends what the phone is told: the navigation
    // goes on in the browser, so it still counts as busy for everything that needs the page.
    await this.queue.input(() =>
      this.exec(
        `{ const pg = __tether.pg;
           const ran = await __tether.orSkip(async () => { await pg.evaluate(${fn}); return true; }, ${NAV_ACT_MS});
           const nav = __tether.navOf(pg);
           // One that ran: a goto still on its way is no longer what the next commit is (its entry
           // is not the last one for sure). Back leaves the entry the phone's last goto made.
           if (ran && nav) nav.tip = false;
           if (${action === 'back'}) __tether.noFwd.delete(__tether.navKey(pg));
           if (${action === 'stop'} && nav) { if (ran) nav.over = true; else nav.stopped = true; } }`,
        'Navigate',
        NAV_ACT_MS + 10_000,
      ),
    );
    return this.readPageState();
  }

  async respondDialog(dialogId: string, accept: boolean, promptText?: string): Promise<void> {
    await this.queue.input(() =>
      this.exec(
        `{ const i = __tether.dialogs.findIndex((x) => x.id === ${JSON.stringify(dialogId)});
           if (i >= 0) { const [x] = __tether.dialogs.splice(i, 1); ${accept ? `await x.d.accept(${JSON.stringify(promptText ?? '')})` : 'await x.d.dismiss()'}; } }`,
        'Answer dialog',
      ),
    );
    this.announcedDialogs.delete(dialogId);
    this.emit('dialogClosed', dialogId);
  }

  async captureScreenshot(opts: ScreenshotOptions): Promise<CapturedScreenshot> {
    const targetId = opts.targetId ?? this.stream?.tabId;
    if (!targetId) throw new Error('No active tab to capture');
    const sameTab = this.stream?.tabId === targetId;
    const streamVp = this.stream ? { width: this.stream.viewport.width, height: this.stream.viewport.height } : null;
    const streamDesktop = !!this.stream?.viewport.desktop;
    // A phone shot is the phone's stage size, also in desktop mode, so it matches how the phone is
    // held (landscape included); 390x844 only when nothing streams.
    const phoneVp = this.stream?.stage ?? { width: 390, height: 844 };
    const wantDesktop = opts.viewport === 'desktop';
    const fullPage = !!opts.fullPage;
    const normClip = opts.clip ?? null;

    const code = `{
      const tid = ${JSON.stringify(targetId)};
      const sameTab = ${sameTab};
      const phoneVp = ${JSON.stringify(phoneVp)};
      const streamVp = ${JSON.stringify(streamVp ?? phoneVp)};
      const wantDesktop = ${wantDesktop};
      // The tab already shows what was asked for: shoot it as it is.
      const asIs = sameTab && wantDesktop === ${streamDesktop};
      const fullPage = ${fullPage};
      const normClip = ${JSON.stringify(normClip)};
      let pg = sameTab && __tether.pg && !__tether.pg.isClosed?.() ? __tether.pg : await __tether.cached(tid);
      if (!pg) pg = await __tether.attach(tid);
      if (__tether.hasDialog(pg)) throw new Error('Cannot take a screenshot while a browser dialog is open');
      // A page that has not committed a navigation may answer no screenshot, and would hold the REPL
      // for the whole call. The frame loop's bounded shot tells (at once when it already gave up);
      // a page that still answers (a download, a 204) keeps its screenshot. After a Stop that could
      // not cancel the navigation the phone shows no spinner any more: the refusal says why.
      if (__tether.navBusy(pg, ${NAV_PENDING_MS}) && !(await __tether.shot(pg, { type: 'jpeg', quality: 20, timeout: ${SHOT_TIMEOUT_MS} }))) throw new Error('Cannot take a screenshot while the page is still loading' + (__tether.navOf(pg)?.stopped ? ' (Stop could not cancel the navigation)' : ''));
      if (sameTab) {
        await __tether.prepareViewport(pg, streamVp);
        await __tether.refreshPatch(pg);
      }
      const hadPatch = wantDesktop && pg === __tether.patchedPg;
      let restoreVp = sameTab ? streamVp : null;
      if (!sameTab) {
        try {
          const cur = pg.viewportSize?.();
          if (cur?.width && cur?.height) restoreVp = cur;
        } catch {}
        if (!restoreVp) {
          try {
            const m = await pg.evaluate(() => typeof window !== 'undefined' ? { width: Math.round(window.innerWidth), height: Math.round(window.innerHeight) } : null);
            if (m?.width && m?.height) restoreVp = m;
          } catch {}
        }
      }
      let captureVp = asIs ? streamVp : phoneVp;
      let changed = false;
      try {
        if (!asIs) {
          if (wantDesktop) {
            captureVp = await __tether.desktopSize(pg, tid);
            if (hadPatch) await __tether.removePatch(pg);
          }
          await pg.setViewportSize(captureVp);
          changed = true;
          await Promise.race([
            pg.evaluate(() => typeof requestAnimationFrame === 'function' ? new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))) : undefined).catch(() => {}),
            new Promise((r) => setTimeout(r, 400)),
          ]);
        }
        const shotOpts = { type: 'png', fullPage, timeout: 20000 };
        // Full page: the page's size, for the clip and to tell afterwards whether the picture holds
        // all of it. A page that does not answer within two seconds is shot unmeasured.
        let doc = null;
        if (fullPage) {
          try {
            const size = await Promise.race([
              pg.evaluate(() => typeof document !== 'undefined' && document.documentElement
                ? { width: Math.max(1, Math.round(document.documentElement.scrollWidth)), height: Math.max(1, Math.round(document.documentElement.scrollHeight)), dpr: typeof devicePixelRatio === 'number' ? devicePixelRatio : 0 }
                : null),
              new Promise((r) => setTimeout(() => r(null), 2000)),
            ]);
            if (size?.width && size?.height) doc = size;
          } catch {}
        }
        if (normClip) {
          const base = doc ?? captureVp;
          const x = Math.max(0, Math.min(base.width - 1, Math.round(normClip.x * base.width)));
          const y = Math.max(0, Math.min(base.height - 1, Math.round(normClip.y * base.height)));
          const width = Math.max(1, Math.min(base.width - x, Math.round(normClip.width * base.width)));
          const height = Math.max(1, Math.min(base.height - y, Math.round(normClip.height * base.height)));
          shotOpts.clip = { x, y, width, height };
        }
        const buf = await pg.screenshot(shotOpts);
        const asked = doc ? { width: shotOpts.clip?.width ?? doc.width, height: shotOpts.clip?.height ?? doc.height, dpr: doc.dpr || 0 } : null;
        console.log('${MARK}' + JSON.stringify({ tabId: tid, viewport: captureVp, asked }));
        console.log('${MARK}' + buf.toString('base64'));
      } finally {
        if (changed && restoreVp) {
          try { await pg.setViewportSize(restoreVp); } catch {}
        }
        if (hadPatch) {
          try { await __tether.applyPatch(pg); } catch {}
        }
      }
    }`;

    try {
      const out = await this.queue.input(() => this.exec(code, 'Capture screenshot', 30_000));
      const parts = marked(out);
      const meta = JSON.parse(parts[0] ?? '{}') as { tabId: string; viewport: { width: number; height: number }; asked?: { width: number; height: number; dpr: number } | null };
      const b64 = parts[1];
      if (!b64) throw new Error('Screenshot returned no image data');
      const data = Buffer.from(b64, 'base64');
      const fallback = normClip ? clipToCssRect(normClip, meta.viewport) : meta.viewport;
      const { width, height } = pngDimensions(data, fallback);
      // A page taller than one picture holds comes back cut, with no word about it (B-042).
      const truncated = meta.asked ? shotTruncation(data, meta.asked) : null;
      return { data, width, height, viewport: meta.viewport, tabId: meta.tabId || targetId, ...(truncated ? { truncated } : {}) };
    } finally {
      if (wantDesktop && sameTab && this.stream && this.frames) this.followCast();
    }
  }

  // -------------------------------------------------------------------------

  private kickLoop(): void {
    if (this.loopRunning || !this.stream || !(this.demand || this.domDemand) || !this.mcp) return;
    this.loopRunning = true;
    void this.frameLoop().finally(() => {
      this.loopRunning = false;
      this.kickLoop();
    });
  }

  private async frameLoop(): Promise<void> {
    while (this.stream && (this.demand || this.domDemand) && this.mcp) {
      const s = this.stream;
      const started = Date.now();
      const frames = this.demand;
      // HTML mode: a DOM take rides on this call when it is due. With only DOM demand there is no
      // screenshot, and the loop waits for the next take (or a poke) instead of the frame rate.
      const takeDom = this.domDemand && (this.domSnapWanted || started >= this.domNextAt);
      if (!frames && !takeDom) {
        await this.pause(this.domNextAt - started);
        continue;
      }
      // F2: pictures the hub dropped go back to the helpers (the page's, and each frame's by its local ids).
      const refused = takeDom && this.domPics && this.picsRefused.length ? this.domFrames.splitRefused(this.picsRefused.splice(0)) : null;
      // H4: frames of another origin that are not mirrored are offered for the viewport shot; C2: stills at the phone's dpr.
      const xf = takeDom && this.domPics && !this.domSnapWanted ? this.domFrames.unplacedHosts() : [];
      const picDpr = Math.min(3, Math.max(1, Math.round((s.viewport.desktop ? 1 : s.viewport.dpr || 2) * 4) / 4));
      const domArg = takeDom
        ? { ack: this.domSnapWanted ? -1 : this.domAck, ...(this.domSnapWanted || this.domAck < 0 ? {} : { doc: this.domDoc }), snap: this.domSnapWanted, ...(this.domPics ? { dpr: picDpr } : { pics: false }), ...(refused?.page.length ? { pr: refused.page } : {}), ...(xf.length ? { xf } : {}) }
        : null;
      // F2: a viewport screenshot for unreadable canvases may follow the take (when it asks for one);
      // decided when the job runs, after the REPL lane wait (input queued ahead of it counts then).
      let domShot = false;
      if (takeDom) {
        this.domAskedSnap = !!domArg && (domArg.snap || domArg.ack < 0);
        this.domSnapWanted = false;
        this.domUsed = true;
      }
      if (this.failed.stream !== s) this.failed = { stream: s, count: 0, told: false, reloaded: false };
      const failed = this.failed;
      // The size this capture is taken at, read when it runs: updateViewport replaces
      // `s.viewport` at once but resizes the page only in its own (later) queue job.
      let vp = s.viewport;
      // The scale it is taken at (0: the plain screenshot), read then too: a Sharp/Fast tap changes it.
      let dpr = 0;
      // With a screencast running, the REPL only reads page state and dialogs, plus a keep-alive
      // screenshot when a restart of the cast brought no frame (see KEEPALIVE_SHOT_MS). A tab
      // Chromium reports hidden (focus emulation did not take) is shot at the full rate instead.
      const cast = this.frames?.showing(s.tabId) ?? false;
      const castStuck = this.lastCastAt === 0 || (this.lastRearmAt > this.lastCastAt && started - this.lastRearmAt > KEEPALIVE_SHOT_MS);
      const shoot = frames && (!cast || (castStuck && started - this.lastShotAt >= KEEPALIVE_SHOT_MS));
      if (shoot) this.lastShotAt = started;
      const restarts = this.helperRestarts;
      try {
        // One round trip returns the frame plus page state and pending dialogs.
        const out = await this.queue.frame(() => {
          domShot = !!domArg && this.domPics && this.shots.due(Date.now(), !!this.domScrolls || Date.now() - this.domScrollAt < 1000);
          vp = s.viewport;
          dpr = this.frameDpr(s, cast);
          return this.exec(
            `{ const pg = __tether.pg;
               let b;
               await __tether.prepareViewport(pg, { width: ${vp.width}, height: ${vp.height} });
               await __tether.refreshPatch(pg);
               if (${shoot} && !__tether.hasDialog(pg)) {
                 try { b = await __tether.shot(pg, { type: 'jpeg', quality: ${s.quality}, timeout: ${SHOT_TIMEOUT_MS}, dpr: ${dpr}, maxScale: ${vp.desktop ? 1 : 0}, backoff: ${this.captureBackoffMs} }); }
                 catch (e) { if (!__tether.hasDialog(pg)) throw e; }
               }
               // The page's take and the frames' run side by side (each frame on its own short budget).
               const [dom, domf] = ${domArg ? `await Promise.all([__tether.domTake(pg, ${JSON.stringify(domArg)}, ${this.domTakeMs}), __tether.domTakeFrames(pg, ${JSON.stringify(this.domFrames.acks())}, ${!!domArg.snap}, ${Math.min(this.domTakeMs, FRAME_TAKE_MS)}, ${this.domPics}, ${JSON.stringify(this.domFrames.backedOff())}, ${JSON.stringify(refused?.frames ?? {})}, ${JSON.stringify(this.domFrames.resting())})])` : '[undefined, undefined]'};
               // One full-viewport picture, cropped on the phone (clipped screenshots are wrong in Aside).
               let doms;
               // Asked for by the page's take, or by a mirrored frame's (an unreadable canvas in it: the bridge moves its box by the frame's offset).
               if (${domShot} && typeof dom === 'string' && (dom.endsWith(',"ws":1}') || (domf ?? []).some((x) => typeof x?.r === 'string' && x.r.endsWith(',"ws":1}'))) && !__tether.hasDialog(pg)) {
                 try { doms = await __tether.shot(pg, { type: 'jpeg', quality: 50, timeout: ${SHOT_TIMEOUT_MS}, dpr: 1, maxScale: 1, backoff: ${this.captureBackoffMs} }); } catch {}
                 // Over what the bridge keeps (a big desktop viewport): once more, smaller and rougher (the phone crops by CSS px, so any scale does).
                 if (doms && doms.length > ${MAX_SHOT_BYTES}) {
                   try { doms = (await __tether.shot(pg, { type: 'jpeg', quality: 30, timeout: ${SHOT_TIMEOUT_MS}, dpr: 0.5, maxScale: 0.5, backoff: ${this.captureBackoffMs} })) ?? doms; } catch {}
                 }
                 doms ??= 'none'; // asked and failed: counts against the shot budget all the same
               }
               // A dialog of a tab that is closed cannot be answered any more: never announce it (again).
               __tether.dialogs = __tether.dialogs.filter((x) => !x.pg?.isClosed?.());
               const meta = { ...await __tether.pageState(pg), dialogs: __tether.dialogs.map(({ d, pg, ...rest }) => rest), ...(__tether.captureErr ? { captureErr: __tether.captureErr } : {}) };
               __tether.captureErr = undefined;
               console.log('${MARK}' + JSON.stringify(meta));
               if (b) console.log('${MARK}' + b.toString('base64'));
               if (dom !== undefined) console.log('${DOM_MARK}' + dom);
               if (domf?.length) console.log('${DOMF_MARK}' + JSON.stringify(domf));
               if (doms) console.log('${DOMS_MARK}' + (doms === 'none' ? '' : doms.toString('base64'))); }`,
            'Frame',
            15_000,
          );
        });
        const parts = marked(out);
        const meta = JSON.parse(parts[0] ?? '{}') as ReplPageState & { dialogs: DialogInfo[]; captureErr?: string };
        const b64 = parts[1];
        failed.count = 0;
        if (meta.captureErr && !this.captureWarned) {
          this.captureWarned = true;
          this.log?.(`repl: a frame could not be captured at the phone's scale (${meta.captureErr}); the plain screenshot is used for it`);
        }
        // A resize asked for while this capture ran makes it obsolete: it shows the old size, and the
        // hub is about to start a stream at the new one. Drop it rather than label it with either.
        const current = s.viewport.width === vp.width && s.viewport.height === vp.height;
        // So does a Sharp/Fast tap: the picture has the old pixel size.
        if (b64 && this.stream === s && current && this.frameDpr(s, cast) === dpr) {
          this.emit('frame', { data: Buffer.from(b64, 'base64'), codec: Codec.Jpeg, viewport: { width: vp.width, height: vp.height }, ts: started });
        }
        if (domArg && restarts !== this.helperRestarts) {
          // The REPL lost its helper during this call: start the mirror over from a snapshot.
          this.domAck = -1;
          this.requestDomSnapshot();
        } else if (domArg) this.onDomTake(out, this.stream === s && current, { width: vp.width, height: vp.height }, started);
        // A frame in flight during a tab switch reads the new page: drop its state, not just its picture.
        if (this.stream === s) {
          this.notePending(s.tabId, meta);
          this.publishPage(toPageState(s.tabId, meta));
          if (cast) this.keepCastAlive(s.tabId, meta.url);
        }
        for (const d of meta.dialogs ?? []) {
          if (!this.announcedDialogs.has(d.id)) {
            this.announcedDialogs.add(d.id);
            this.emit('dialog', d);
          }
        }
        // An announced dialog the REPL no longer lists was dropped with its closed tab (also a tab
        // that is not the streamed one): it is closed for the phones too.
        if (meta.dialogs) {
          for (const id of this.announcedDialogs) {
            if (meta.dialogs.some((d) => d.id === id)) continue;
            this.announcedDialogs.delete(id);
            this.emit('dialogClosed', id);
          }
        }
      } catch (err) {
        if (!this.mcp) return;
        // The take's result is lost with the call: the helper may have moved on, so start over.
        if (domArg) {
          this.domAck = -1;
          this.domFrames.invalidate();
          // Aside refused something else in this call for the same reason: the take could not have run either.
          if (VAULT_BLOCK.test(String(err)) && this.stream === s) {
            this.onDomTake(`${DOM_MARK}${JSON.stringify({ k: 'err', why: String((err as Error)?.message ?? err).slice(0, 200) })}`, false, { width: vp.width, height: vp.height }, started);
            await sleep(250);
            continue;
          }
        }
        if (/closed|detached|not found|null/i.test(String(err))) {
          const id = s.tabId;
          this.stream = null;
          this.navPending.delete(id);
          this.emit('streamLost', id);
          return;
        }
        // A tab that does not draw. Chrome sometimes stops compositing a background tab, and
        // only a reload brings it back (resize/repaint do not). Reload once, then just say so.
        // Only a screenshot counts: a slow DOM take never reloads the page. Nor does a tab whose
        // navigation is still on its way: the reload would cancel it and hold the REPL 20 s more.
        if (shoot && /time(d)? ?out/i.test(String(err)) && this.stream === s && Date.now() >= (this.navPending.get(s.tabId)?.until ?? 0)) {
          // The bridge's note can be gone while the navigation is not (B-084, B-086): the helper's
          // record decides. Read in the REPL only (no call into the page), like navSeed.
          const nav = await this.queue
            .input(() =>
              this.json<{ from: string; at: number; stopped: boolean } | null>(
                `{ const pg = __tether.pg; const n = __tether.navBusy(pg, ${NAV_PENDING_MS}) ? __tether.navOf(pg) : null;
                   console.log('${MARK}' + JSON.stringify(n ? { from: n.from, at: n.at, stopped: !!n.stopped } : null)); }`,
                'Navigation state',
                5000,
              ),
            )
            .catch(() => null);
          if (nav || this.stream !== s) {
            if (nav && this.stream === s) this.navPending.set(s.tabId, { ...nav, until: nav.at + NAV_PENDING_MS });
            await sleep(250);
            continue;
          }
          failed.count++;
          if (!failed.reloaded) {
            failed.reloaded = true;
            const ok = await this.queue
              .input(() => this.exec(`await __tether.pg.reload({ waitUntil: 'domcontentloaded', timeout: 15000 })`, 'Reload tab that stopped drawing', 20_000))
              .then(() => true, () => false);
            if (ok && this.stream === s) this.emit('stalled', s.tabId, true);
            continue;
          }
          if (failed.count >= 2 && !failed.told) {
            failed.told = true;
            this.emit('stalled', s.tabId, false);
          }
          await sleep(1500);
        } else await sleep(250);
      }
      const frameGap = cast ? META_POLL_MS : 1000 / s.maxFps;
      const elapsed = Date.now() - started;
      if (!frames) await this.pause(this.domNextAt - Date.now());
      else if (elapsed < frameGap) await this.pause(Math.min(frameGap - elapsed, this.domDemand ? this.domNextAt - Date.now() : Infinity));
    }
  }

  /** Sleep that a DOM poke (input, demand, snapshot request) cuts short. */
  private pause(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this.wakeLoop === done) this.wakeLoop = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wakeLoop = done;
    });
  }

  /** HTML mode: the take's line of a frame call. `current`: still the stream (and size) it was taken for. */
  private onDomTake(out: string, current: boolean, viewport: { width: number; height: number }, ts: number): void {
    const line = out.split('\n').find((l) => l.startsWith(DOM_MARK));
    if (!line) {
      // Skipped: a dialog is open. Look again at the idle pace, not in a tight loop.
      this.domNextAt = ts + DOM_IDLE_MS;
      return;
    }
    let r: HelperTake & { doc: number; rev: number };
    try {
      r = JSON.parse(line.slice(DOM_MARK.length));
    } catch {
      this.domAck = -1;
      this.domFrames.invalidate();
      return;
    }
    if (r.k === 'err') {
      this.domAck = -1;
      this.domFrames.invalidate();
      this.domNextAt = ts + DOM_BUSY_MS;
      if (r.why === 'timeout') this.domTimeouts++;
      // Aside will not run anything in this tab while it holds such a frame: pictures at once, no
      // three-take wait (the phone tries HTML again on its next address).
      if (VAULT_BLOCK.test(r.why ?? '')) {
        if (this.domErrors < DOM_FAIL_AFTER) this.emit('domFail', 'blocked', r.why ?? 'blocked');
        this.domErrors = DOM_FAIL_AFTER;
        return;
      }
      // Reported once per run of failures, then the hub stops asking for takes.
      if (++this.domErrors === DOM_FAIL_AFTER) this.emit('domFail', this.domTimeouts >= DOM_FAIL_AFTER ? 'timeout' : 'error', r.why ?? 'unknown');
      return;
    }
    // F1: frames of another origin, merged into this take.
    const fline = out.split('\n').find((l) => l.startsWith(DOMF_MARK));
    let frames: { f: string; r: string }[] = [];
    if (fline) {
      try {
        frames = JSON.parse(fline.slice(DOMF_MARK.length));
      } catch {}
    }
    if (r.k === 'snap' || r.k === 'patch' || r.k === 'none') this.churn.take(r, this.domAskedSnap, ts);
    const merged = r.k === 'snap' || r.k === 'patch' || r.k === 'none' ? this.domFrames.merge(r, frames) : null;
    if (r.k === 'none' && merged?.kind === 'patch') r = { ...r, k: 'patch', ops: merged.ops };
    else if (r.k === 'patch' && merged?.kind === 'patch') r.ops = merged.ops;
    this.domTimeouts = 0;
    this.domErrors = 0;
    if ((r.ms ?? 0) >= SLOW_TAKE_MS) this.log?.(`html: ${r.k === 'snap' ? 'snapshot' : 'patch'} took ${r.ms} ms in the page (${line.length >> 10} KB)`);
    this.noteTakeMs(r.ms);
    // F2: pictures of this take (the page's, its frames', and crops of the viewport shot if one was taken).
    const sline = out.split('\n').find((l) => l.startsWith(DOMS_MARK));
    const shotB64 = sline ? sline.slice(DOMS_MARK.length).trim() : '';
    const sv = Array.isArray(r.sv) && r.sv.length === 2 ? { vw: Number(r.sv[0]) || viewport.width, vh: Number(r.sv[1]) || viewport.height } : { vw: viewport.width, vh: viewport.height };
    let shotNew = false;
    let frameShots: RawPic[] = [];
    if (shotB64 && Math.floor((shotB64.length * 3) / 4) > MAX_SHOT_BYTES) {
      // Still too big after the retake: not tried again every few seconds for nothing.
      this.shots.backoff(ts);
      if (!this.shotBigWarned) {
        this.shotBigWarned = true;
        this.log?.(`html: the viewport shot is ${Math.round(shotB64.length / 1365)} KB, over ${MAX_SHOT_BYTES >> 10} KB even smaller; unreadable canvases stay placeholders (tried again in a while)`);
      }
    } else if (shotB64) {
      // The frames' crops as they go out (moved, clipped, only the ones that show): a frame that comes
      // into view or moves over the same shot is a new picture.
      frameShots = this.domFrames.frameShots(sv);
      shotNew = this.shots.taken(ts, shotB64, JSON.stringify((r.px ?? []).filter((p) => p.r)) + (frameShots.length ? JSON.stringify(frameShots) : ''));
    } else if (sline) this.shots.attempted(ts);
    const pics = [...rawPics(r.px, shotNew ? sv : null), ...this.domFrames.pics, ...(shotNew ? frameShots : [])];
    const shot = shotNew && pics.some((p) => p.shot) ? Buffer.from(shotB64, 'base64') : undefined;
    const withPics = pics.length ? { pics, ...(shot ? { shot } : {}) } : {};
    if (r.k === 'none') {
      this.domIdle++;
      this.domNextAt = ts + (this.domIdle >= DOM_IDLE_AFTER ? DOM_IDLE_MS : DOM_BUSY_MS);
      if (r.px?.some((p) => p.d)) this.domNextAt = Math.min(this.domNextAt, ts + PIC_TAKE_MS);
      if (pics.length && current) this.emit('dom', { kind: 'patch', doc: r.doc, ops: [], viewport, ts, ...withPics });
      return;
    }
    this.domIdle = 0;
    this.domNextAt = ts + DOM_BUSY_MS;
    if (!current) {
      // Taken for a stream that has ended: the hub has asked the new one for a snapshot already.
      this.domAck = -1;
      this.domFrames.invalidate();
      return;
    }
    this.domAck = r.rev;
    this.domDoc = r.doc;
    if (r.k === 'snap') {
      this.emit('dom', { kind: 'snap', doc: r.doc, url: r.url ?? '', base: r.base ?? r.url ?? '', root: r.root!, styles: r.styles ?? [], scroll: r.scroll ?? { x: 0, y: 0 }, ...(r.scrolls?.length ? { scrolls: r.scrolls } : {}), viewport, ts, ...withPics });
    } else if (r.k === 'patch') {
      this.emit('dom', { kind: 'patch', doc: r.doc, ...(r.base ? { base: r.base } : {}), ...(r.url ? { url: r.url } : {}), ops: r.ops ?? [], viewport, ts, ...withPics });
    }
  }

  /** TETHER_DOM_STATS=1: p50/p95 of the in-page take time (pictures included) every 100 takes. */
  private noteTakeMs(ms: number | undefined): void {
    if (!this.domStats || typeof ms !== 'number') return;
    this.domStats.push(ms);
    if (this.domStats.length < 100) return;
    const s = this.domStats.sort((a, b) => a - b);
    this.log?.(`html: take ms p50 ${s[49]} p95 ${s[94]} max ${s[99]} (pictures ${this.domPics ? 'on' : 'off'})`);
    this.domStats = [];
  }

  /** The dpr the stream's next frame is captured at: beside a screencast its scale, otherwise what the phone asked for. */
  private frameDpr(s: NonNullable<ReplDriver['stream']>, cast: boolean): number {
    return captureDpr(s.viewport, cast ? s.viewport.dpr : s.dpr, !!s.viewport.desktop);
  }

  /** Point the screencast at the current stream (tab and size). */
  private followCast(): void {
    const s = this.stream;
    if (!this.frames || !s) return;
    this.lastCastAt = 0;
    this.castUrl = null;
    this.lastRearmAt = Date.now();
    void this.frames.follow(s.tabId, {
      width: s.viewport.width,
      height: s.viewport.height,
      dpr: s.viewport.dpr,
      quality: s.quality,
      maxFps: s.maxFps,
      mobileUa: !s.viewport.desktop && needsMobileUa(s.url),
    });
  }

  /** Restart a screencast that went silent, or whose tab navigated (it may have stopped for good). */
  private keepCastAlive(tabId: string, url: string): void {
    const now = Date.now();
    const navigated = this.castUrl !== null && url !== this.castUrl;
    if (this.castUrl === null) this.castUrl = url;
    if (navigated) {
      if (this.stream?.tabId === tabId) this.stream.url = url;
      void this.frames!.setMobileUa(tabId, !this.stream?.viewport.desktop && needsMobileUa(url));
    }
    if (!navigated && (now - this.lastCastAt <= REARM_CAST_MS || now - this.lastRearmAt < REARM_CAST_MS)) return;
    this.castUrl = url;
    this.lastRearmAt = now;
    void this.frames!.rearm(tabId);
  }

  /** A screencast frame of the streamed tab at the stream's size; others are stale (tab switch, resize, hidden tab). */
  private onCast(f: CastFrame): void {
    const s = this.stream;
    if (!s || !this.frames?.showing(f.targetId) || f.targetId !== s.tabId || f.viewport.width !== s.viewport.width || f.viewport.height !== s.viewport.height) return;
    this.lastCastAt = Date.now();
    this.emit('frame', { data: f.data, codec: Codec.Jpeg, viewport: f.viewport, ts: f.ts });
  }

  private async readPageState(): Promise<PageState | null> {
    const s = this.stream;
    if (!s) return null;
    const meta = await this.queue.input(() =>
      this.json<ReplPageState>(`console.log('${MARK}' + JSON.stringify(await __tether.pageState(__tether.pg, true)))`, 'Page state'),
    );
    this.notePending(s.tabId, meta);
    const page = toPageState(s.tabId, meta);
    this.publishPage(page);
    return page;
  }

  /** What a page state says of the tab's pending navigation: over (committed, aged), or stopped by the phone. */
  private notePending(tabId: string, meta: ReplPageState): void {
    const n = this.navPending.get(tabId);
    if (!n) return;
    if (!meta.pending) this.navPending.delete(tabId);
    else if (!meta.loading) n.stopped = true;
  }

  /**
   * For a helper that was installed again: the navigations that have not committed, of every tab,
   * so that nothing asks such a page what it cannot answer (the attach that restores the stream first).
   */
  private navSeedCode(): string {
    let code = '';
    for (const [tabId, n] of this.navPending) {
      if (Date.now() >= n.until) this.navPending.delete(tabId);
      else code += `__tether.navSeed(${JSON.stringify(tabId)}, ${JSON.stringify(n.from)}, ${n.at}, ${n.stopped});\n`;
    }
    return code;
  }

  private publishPage(page: PageState): void {
    const j = JSON.stringify(page);
    if (j === this.lastPageJson) return;
    this.lastPageJson = j;
    this.emit('page', page);
  }

  private startTabPolling(): void {
    this.stopTabPolling();
    this.tabTimer = setInterval(() => void this.refreshTabs(), TAB_POLL_MS);
  }

  private stopTabPolling(): void {
    if (this.tabTimer) clearInterval(this.tabTimer);
    this.tabTimer = null;
  }

  private async refreshTabs(): Promise<void> {
    try {
      const tabs = await this.queue.frame(() => this.readTabs());
      const j = JSON.stringify(tabs);
      if (j !== this.lastTabsJson) {
        this.lastTabsJson = j;
        this.emit('tabs', tabs);
      }
    } catch {
      /* transient; next poll retries */
    }
  }

  /** Queue an input action on the high-priority lane. */
  private async act(code: string, title: string): Promise<void> {
    await this.queue.input(() => this.exec(code, title));
  }

  private async exec(code: string, title: string, timeoutMs = 30_000): Promise<string> {
    const mcp = this.mcp;
    if (!mcp) throw new Error('aside mcp not connected');
    const t0 = Date.now();
    try {
      return await this.rawExec(mcp, code, title, timeoutMs);
    } catch (err) {
      if (!HELPER_MISSING.test((err as Error).message)) throw err;
    } finally {
      // Everything waits behind a slow call (the REPL runs one at a time): say which one it was.
      const ms = Date.now() - t0;
      if (ms >= SLOW_REPL_MS) this.log?.(`repl: "${title}" took ${ms} ms`);
    }
    // Recovery stays inside the current queue job so no other snippet sees a half-restored helper.
    this.helperRestarts++;
    try {
      await this.rawExec(mcp, BOOTSTRAP, 'Aside Tether bridge setup');
      const seed = this.navSeedCode();
      if (seed) await this.rawExec(mcp, seed, 'Aside Tether bridge setup');
      this.clearAnnouncedDialogs();
      if (this.stream) {
        await this.rawExec(mcp, this.attachCode(this.stream, true), 'Attach tab for Aside Tether');
        this.mouseAt = null;
      }
      return await this.rawExec(mcp, code, title, timeoutMs);
    } catch (err) {
      this.disconnect(mcp, err as Error);
      throw err;
    }
  }

  private clearAnnouncedDialogs(): void {
    for (const id of this.announcedDialogs) this.emit('dialogClosed', id);
    this.announcedDialogs.clear();
  }

  private async rawExec(mcp: McpStdioClient, code: string, title: string, timeoutMs = 30_000): Promise<string> {
    if (this.mcp !== mcp) throw new Error('aside mcp not connected');
    // Output over Aside's 32 KB cut comes back through a file (repl-output.ts).
    const r = await mcp.callTool('repl', { title, code: wrapForSpill(code) }, timeoutMs);
    if (this.mcp !== mcp) throw new Error('aside mcp not connected');
    const text = await restoreSpilled(r.content.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n'));
    if (r.isError || /^Error: /m.test(text) || HELPER_MISSING.test(text)) throw new Error(text.slice(0, 500));
    return text;
  }

  private async json<T>(code: string, title: string, timeoutMs?: number): Promise<T> {
    const out = await this.exec(code, title, timeoutMs);
    const first = marked(out)[0];
    if (first === undefined) throw new Error(`REPL returned no data for "${title}"`);
    return JSON.parse(first) as T;
  }
}

/** Lines printed with the marker prefix, in order. Everything else (REPL chatter) is ignored. */
function marked(out: string): string[] {
  return out
    .split('\n')
    .filter((l) => l.startsWith(MARK))
    .map((l) => l.slice(MARK.length));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The viewport a stream runs at: the phone's, or in desktop mode the laptop size the REPL found
 * (`vp`) at 1x (a desktop page at the phone's 2-3x would be several times the pixels for a picture
 * shown smaller than 1:1 anyway).
 */
export function resolvedViewport(asked: Viewport, vp: { width: number; height: number } | undefined): Viewport {
  if (!asked.desktop || !vp?.width || !vp?.height) return asked;
  return { width: vp.width, height: vp.height, dpr: 1, mobile: false, desktop: true };
}

/**
 * The dpr a frame of this css size is captured at: the one asked for, between 1 and
 * MAX_CAPTURE_DPR. Above UNCUT_CAPTURE_DPR it is cut so that the picture stays within
 * MAX_CAPTURE_PIXELS, but not under UNCUT_CAPTURE_DPR: Sharp is never smaller than the plain
 * screenshot was. Desktop mode has no pixel limit: there the capture itself stays at or under the
 * screen's own scale (`maxScale` of __tether.capture), which is the size of the plain screenshot.
 * 0 when no dpr is given: the plain screenshot, at the laptop screen's own scale.
 */
export function captureDpr(size: { width: number; height: number }, dpr: number | undefined, desktop = false): number {
  if (!dpr || !Number.isFinite(dpr) || dpr < 0 || !(size.width > 0) || !(size.height > 0)) return 0;
  if (desktop) return Math.max(1, Math.min(dpr, MAX_CAPTURE_DPR));
  const fits = Math.min(MAX_CAPTURE_DPR, Math.sqrt(MAX_CAPTURE_PIXELS / (size.width * size.height)));
  const most = Math.max(Math.min(dpr, UNCUT_CAPTURE_DPR), fits);
  // What is asked for as it is; a cut is rounded down, so that it never lands over the pixel limit.
  return Math.max(1, dpr <= most ? dpr : Math.floor(most * 1000) / 1000);
}

type Job = { run: () => Promise<any>; resolve: (v: any) => void; reject: (e: unknown) => void; key?: string; acc?: { dx: number; dy: number } };

/**
 * Serial executor with two lanes: input (high priority) and frame (low). Consecutive
 * move/scroll inputs coalesce so a fast finger cannot build up REPL latency. After each
 * move/scroll a waiting frame goes first: the phone sends one per display frame, so input
 * alone would keep the lane busy and freeze the picture for the whole drag.
 */
export class ReplQueue {
  private hi: Job[] = [];
  private lo: Job[] = [];
  private busy = false;
  private frameTurn = false;

  input<T>(run: () => Promise<T>): Promise<T> {
    return this.push(this.hi, { run } as Job);
  }

  frame<T>(run: () => Promise<T>): Promise<T> {
    return this.push(this.lo, { run } as Job);
  }

  /** Merge with a queued job of the same key: latest move wins, scroll deltas accumulate. */
  coalesce(key: string, build: (delta?: { dx: number; dy: number }) => Promise<unknown>, delta?: { dx: number; dy: number }): Promise<void> {
    const last = this.hi[this.hi.length - 1];
    if (last && last.key === key) {
      if (delta && last.acc) {
        last.acc.dx += delta.dx;
        last.acc.dy += delta.dy;
      } else last.run = () => build();
      return Promise.resolve();
    }
    const job = { key } as Job;
    if (delta) {
      const acc = { ...delta };
      job.acc = acc;
      job.run = () => build(acc);
    } else job.run = () => build();
    return this.push<void>(this.hi, job);
  }

  private push<T>(lane: Job[], job: Job): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      job.resolve = resolve;
      job.reject = reject;
      lane.push(job);
      void this.pump();
    });
  }

  private next(): Job | undefined {
    if (this.frameTurn && this.lo.length) {
      this.frameTurn = false;
      return this.lo.shift();
    }
    const job = this.hi.shift() ?? this.lo.shift();
    this.frameTurn = job?.key !== undefined;
    return job;
  }

  private async pump(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (let job = this.next(); job; job = this.next()) {
        try {
          job.resolve(await job.run());
        } catch (e) {
          job.reject(e);
        }
      }
    } finally {
      this.busy = false;
    }
  }
}
