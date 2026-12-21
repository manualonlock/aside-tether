#!/usr/bin/env node
import { EventEmitter } from 'node:events';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { createContext, runInContext, runInNewContext } from 'node:vm';

const trace = (line) => appendFileSync(new URL('./trace', import.meta.url), line + '\n');
if (process.argv[2] === 'host') {
  // `host profiles --account u1 --json`: that account's own file when the test wrote one.
  const account = process.argv[3] === 'profiles' && process.argv[4] === '--account' ? process.argv[5] : null;
  const own = account && new URL(`./profiles-${account}.json`, import.meta.url);
  writeFileSync(1, readFileSync(own && existsSync(own) ? own : new URL('./profiles.json', import.meta.url)));
  process.exit(0);
}
if (process.argv[2] === 'account') {
  // `account list --json`: one account unless the test wrote accounts.json.
  const file = new URL('./accounts.json', import.meta.url);
  writeFileSync(1, existsSync(file) ? readFileSync(file) : '{}');
  process.exit(0);
}
let docSeq = 0;
// The REPL session's own folder (Aside's `pwd`), where code may write files with `fs`.
const sessionDir = mkdtempSync(join(tmpdir(), 'fake-repl-'));
// Aside cuts a call's text output at 32 KB (since 2.26.1215).
const OUTPUT_CAP = 32 * 1024;
const capped = (text) => text.length > OUTPUT_CAP ? text.slice(0, OUTPUT_CAP) + '\n\n[Output truncated to 32KB. Filter, aggregate, or slice values inside the REPL before printing.]' : text;
const profile = process.argv[4];
if (profile) trace('mcp ' + profile);
const control = new URL('./control', import.meta.url);
const tabs = ['a', 'b'].map((targetId) => ({
  targetId,
  title: profile ? `${profile}:${targetId}` : targetId,
  url: 'https://' + targetId + '.test',
  windowId: 1,
  active: targetId === 'a',
  // 'a' is a fresh tab (one history entry); 'b' sits on the second of three same-origin entries.
  history: targetId === 'a' ? { length: 1, index: 0 } : { length: 3, index: 1 },
  // HTML mode: the page's DOM helper state (dom-helper.ts), scripted. It lives in the page, so it
  // survives a REPL reset; a navigation starts a new document.
  dom: newDocument(),
}));

/** The addresses and Navigation API keys of a tab's history entries, as far as the fake has seen them. */
let keySeq = 0;
function entriesOf(tab) {
  const h = tab.history;
  h.urls ??= [];
  h.keys ??= [];
  h.urls[h.index] ??= tab.url;
  h.keys[h.index] ??= 'k' + ++keySeq;
  return h;
}

function newDocument(big = false) {
  return { doc: ++docSeq, rev: 0, fresh: true, pending: 0, changes: 0, big };
}

/** F1: what the helper in the frame of another origin answers (`dom-frame-mutate` changes its text). */
function childTake(tab, fr, arg) {
  const t = JSON.parse(childTakeOf(tab, fr, arg));
  if (!fr.canvas) return JSON.stringify(t);
  // A canvas placeholder of its own (id 4) in the frame's body; its box in the frame's viewport, then
  // (last, as the helper does) the shot request.
  if (t.k === 'snap') t.root.c[0].c.push({ i: 4, n: 'canvas', box: [300, 150] });
  return JSON.stringify({ ...t, px: [{ i: 4, r: [0, 0, 300, 150] }], sv: [300, 150], ws: 1 });
}

function childTakeOf(tab, fr, arg) {
  if (arg?.snap || arg?.ack !== fr.rev) {
    fr.rev++;
    fr.pending = 0;
    trace(`frame snap ${tab.targetId} rev ${fr.rev}`);
    return JSON.stringify({ k: 'snap', doc: 900, rev: fr.rev, url: 'https://consent.' + tab.targetId + '.test/banner', base: 'https://consent.' + tab.targetId + '.test/', root: { i: 1, n: 'html', c: [{ i: 2, n: 'body', c: [{ i: 3, n: '#t', v: 'accept?' }] }] }, styles: [], scroll: { x: 0, y: 0 }, path: '0', di: 9 });
  }
  if (fr.pending) {
    fr.pending = 0;
    fr.rev++;
    trace(`frame patch ${tab.targetId} rev ${fr.rev}`);
    return JSON.stringify({ k: 'patch', doc: 900, rev: fr.rev, ops: [{ o: 'text', i: 3, v: 'accepted' }], path: '0', di: 9 });
  }
  return JSON.stringify({ k: 'none', doc: 900, rev: fr.rev, path: '0', di: 9 });
}

/** What tetherDomTake would answer for this tab (see dom-helper.ts for the shapes). */
function domTake(tab, arg) {
  const t = domTakeMain(tab, arg);
  if (!tab.frame) return t;
  // The page's placeholder of that frame (id 8), named by its window path.
  const r = JSON.parse(t);
  if (r.k === 'snap') r.root.c[1].c.push({ i: 8, n: 'iframe', box: [300, 150] });
  r.fh = { 0: 8 };
  // Where the frame shows its document (content box in the page viewport).
  if (arg?.pics !== false) r.fr = { 8: [10, tab.frame.off ? 5000 : 40, 300, 150] };
  return JSON.stringify(r);
}

function domTakeMain(tab, arg) {
  const d = tab.dom;
  if (arg?.snap || arg?.ack !== d.rev || (typeof arg?.doc === 'number' && arg.doc !== d.doc) || d.fresh) {
    d.fresh = false;
    d.pending = 0;
    d.rev++;
    trace(`dom snap ${tab.targetId} doc ${d.doc} rev ${d.rev}`);
    const body = [{ i: 4, n: '#t', v: `hello ${tab.targetId}` }, { i: 5, n: 'img', a: { src: '/logo.png', srcset: 'logo-2x.png 2x' } }];
    // Incompressible text: far over the 512 KiB gzip cap for a snapshot.
    if (d.big) body.push({ i: 6, n: '#t', v: randomBytes(900 * 1024).toString('base64') });
    // An ordinary big page (B-110): ~100 KB of JSON, over Aside's 32 KB output cut, well under the gzip cap.
    if (d.large) body.push({ i: 6, n: '#t', v: 'Привет, мир. '.repeat(8000) + 'END' });
    const root = { i: 1, n: 'html', c: [{ i: 2, n: 'head', c: [{ i: 7, n: 'link', a: { rel: 'stylesheet', href: 'https://cdn.test/site.css' } }] }, { i: 3, n: 'body', c: body }] };
    return JSON.stringify({ k: 'snap', doc: d.doc, rev: d.rev, url: tab.url, base: tab.url + '/', root, styles: [], scroll: { x: 0, y: 0 } });
  }
  if (d.pending) {
    d.pending = 0;
    d.rev++;
    trace(`dom patch ${tab.targetId} doc ${d.doc} rev ${d.rev}`);
    return JSON.stringify({ k: 'patch', doc: d.doc, rev: d.rev, base: tab.url + '/pushed/', url: `${tab.url}/pushed/${d.changes + 1}`, ops: [{ o: 'text', i: 4, v: `changed ${++d.changes}` }] });
  }
  trace(`dom none ${tab.targetId}`);
  return JSON.stringify({ k: 'none', doc: d.doc, rev: d.rev });
}

/**
 * What tetherDomTap would answer: body (3) and img (5) can be tapped. The body's text is what the
 * phone was sent, unless `dom-recycle` changed it behind the phone's back; `dom-remove` takes the
 * img off the page and `dom-cover` puts an overlay over everything.
 */
function domTap(tab, arg) {
  const d = tab.dom;
  trace(`tap ${tab.targetId} doc ${arg.doc} node ${arg.node} text ${JSON.stringify(arg.text ?? null)}`);
  if (arg.doc !== d.doc) return { ok: false, why: 'stale' };
  if (![3, 5].includes(arg.node) || (arg.node === 5 && d.removed)) return { ok: false, why: 'gone' };
  const text = arg.node === 5 ? '' : d.recycled ? 'another row' : d.changes ? `changed ${d.changes}` : `hello ${tab.targetId}`;
  if (typeof arg.text === 'string' && arg.text !== text) return { ok: false, why: 'changed' };
  if (d.covered) return { ok: false, why: 'covered' };
  return { ok: true, x: Math.round(10 + arg.fx * 100), y: Math.round(20 + arg.fy * 50) };
}
/** Two spellings of one address, as the browser sees them ("https://a.test" is "https://a.test/"). */
function sameAddress(a, b) {
  try { return new URL(a).href === new URL(b).href; } catch { return a === b; }
}
let output = [];
// The page handles of the isolate in use: a tab's events reach these, not the ones of an isolate that is gone.
let live = [];
// The laptop screen's own scale: what a plain screenshot() comes out at, whatever the phone asked for.
const NATIVE_DPR = 2;
// Frame capture at the phone's scale (B-003): the next scaled capture is refused, or the page
// handles have no private channel at all (an Aside that renamed it).
let failCapture = false;
let noCdp = false;
// The private channel takes a capture and never answers it (plain screenshot() still works),
// until told otherwise.
let hangCapture = false;
let context = newIsolate();
let broken = false;
let resetAfterSetup = false;
let dialogOnShot = false;
let failShot = false;
let timeoutShot = false;
let slowShotMs = 0;
// The tools/call being served (0 between calls). The real REPL lets go of whatever a call left
// open when it returned; the slow mouse of nav-stuck does the same.
let liveCall = 0;
let callSeq = 0;

function newIsolate() {
  const pages = tabs.map((tab) => Object.assign(new EventEmitter(), {
    targetId: tab.targetId,
    pending: false,
    url: () => tab.url,
    main: { frameId: 'main-' + tab.targetId, url: () => tab.url },
    mainFrame() { return this.main; },
    // F1: the page's frames; `dom-frame` adds one of another origin on the same site (its own helper).
    frames() {
      const main = this.main;
      if (!tab.frame) return [main];
      const fr = tab.frame;
      return [main, {
        frameId: 'child-' + tab.targetId,
        url: () => 'https://consent.' + tab.targetId + '.test/banner',
        parentFrame: () => ({ frameId: main.frameId, url: () => tab.url }),
        async evaluate(fn, arg) {
          if (typeof fn === 'function' && fn.name === 'tetherDomTake') return childTake(tab, fr, arg);
          if (typeof fn === 'function' && fn.name === 'tetherDomTap') {
            trace(`frame tap ${tab.targetId} node ${arg.node}`);
            return { ok: true, x: 5, y: 6 };
          }
          if (typeof fn === 'function' && fn.name === 'tetherDomScroll') {
            trace(`frame scroll ${tab.targetId} ${arg.items.map((it) => `${it.node}:${it.x},${it.y}`).join(' ')}`);
            return 'ok';
          }
          return true;
        },
      }];
    },
    async title() {
      if (tab.hang || tab.nav?.uncommitted) return new Promise(() => {});
      if (this.pending) throw new Error('page.title timed out');
      return tab.title;
    },
    size: null,
    viewportSize() { return this.size; },
    async setViewportSize(size) {
      // nav-uncommitted: a resize does not answer either until the page commits (seen live).
      if (tab.nav?.uncommitted) return new Promise(() => {});
      if (this.pending) throw new Error('page.setViewportSize timed out');
      this.size = size;
      trace(`viewport ${this.targetId} ${size.width}x${size.height}`);
    },
    async screenshot(opts = {}) {
      // nav-uncommitted: the capture neither answers nor honours its timeout until the page commits.
      if (tab.nav?.uncommitted) {
        trace('shot unanswered ' + this.targetId);
        return new Promise(() => {});
      }
      if (dialogOnShot) {
        dialogOnShot = false;
        openDialog(this);
      }
      if (failShot) {
        failShot = false;
        throw new Error('page.screenshot synthetic failure');
      }
      // The tab does not draw: the capture times out once.
      if (timeoutShot) {
        timeoutShot = false;
        throw new Error('page.screenshot timed out');
      }
      if (this.pending) throw new Error('page.screenshot timed out');
      // The picture shows the size the page had when the shot started.
      const size = this.size ? `${this.size.width}x${this.size.height}` : '?';
      if (slowShotMs) {
        const ms = slowShotMs;
        slowShotMs = 0;
        trace('slow shot ' + size);
        await sleep(ms);
      }
      if (opts?.type === 'png') {
        const clip = opts.clip ? `${opts.clip.x},${opts.clip.y},${opts.clip.width}x${opts.clip.height}` : 'none';
        trace(`png ${this.targetId} ${size} full=${!!opts.fullPage} clip=${clip}`);
      }
      trace('picture ' + this.targetId);
      // A page with a scripted height (page-tall, page-long): its full-page shot is a PNG header of
      // that size at 2x, cut at 16384 px the way the browser cuts it.
      if (opts?.type === 'png' && opts.fullPage && tab.pageHeight) {
        const png = Buffer.alloc(32);
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
        png.writeUInt32BE(13, 8);
        png.write('IHDR', 12, 'ascii');
        png.writeUInt32BE((opts.clip?.width ?? this.size?.width ?? 1520) * 2, 16);
        png.writeUInt32BE(Math.min(16384, (opts.clip?.height ?? tab.pageHeight) * 2), 20);
        return png;
      }
      // A scaled capture (_sendToTarget below) also tells the pixel size it was asked for.
      return Buffer.from(`${this.targetId} ${size}` + (opts?.px ? ` ${opts.px}` : ''));
    },
    // Aside's private channel to the tab, the one its own screenshot() goes through: the layout
    // metrics, and a capture whose clip carries the scale (pixels = css size x screen scale x scale).
    async _sendToTarget(method, params = {}) {
      if (method === 'Page.getLayoutMetrics') {
        if (tab.nav?.uncommitted) return new Promise(() => {});
        return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: this.size?.width ?? 1520, clientHeight: this.size?.height ?? 1008 } };
      }
      if (method !== 'Page.captureScreenshot') throw new Error(`Protocol error (${method}): method not found`);
      if (failCapture) {
        failCapture = false;
        trace('capture refused ' + this.targetId);
        throw new Error('Protocol error (Page.captureScreenshot): synthetic refusal');
      }
      if (hangCapture) {
        trace('capture hung ' + this.targetId);
        return new Promise(() => {});
      }
      const { width, height, scale } = params.clip;
      trace(`capture ${this.targetId} ${width}x${height} scale=${scale} ${params.format} q${params.quality}`);
      // The tab itself behaves as for a plain screenshot (dialogs, timeouts, a slow or uncommitted page).
      const picture = await this.screenshot({ px: `${Math.round(width * NATIVE_DPR * scale)}x${Math.round(height * NATIVE_DPR * scale)}` });
      return { data: picture.toString('base64') };
    },
    async evaluate(fn, arg) {
      // Before a navigation commits, nothing that runs in the page answers (Stop and page fetches included).
      if (tab.nav?.uncommitted) return new Promise(() => {});
      // /res fallback, the page's own fetch: `?ms=N` answers after N ms, unless the deadline (arg.ms) comes first.
      if (typeof fn === 'function' && fn.name === 'tetherPageFetch') {
        if (tab.hang || tab.domHang) return new Promise(() => {});
        trace('page fetch ' + arg.url);
        const delay = Number(new URL(arg.url).searchParams.get('ms') ?? 0);
        await new Promise((resolve) => setTimeout(resolve, Math.min(delay, arg.ms)));
        return delay > arg.ms ? { err: 'timed out' } : { status: 200, type: 'image/png', url: arg.url, b64: Buffer.from('img').toString('base64') };
      }
      // The same in the background: `start` returns at once, `collect` hands over the finished ones.
      if (typeof fn === 'function' && fn.name === 'tetherPageFetchJob') {
        if (tab.hang || tab.domHang) return new Promise(() => {});
        // Per window (a commit starts a new one) and per bridge (`owner`), like the helper.
        const jobs = (tab.fetchJobs ??= new Map());
        const key = (id) => `${arg.owner ?? ''}#${id}`;
        if (arg.op === 'collect') {
          for (const id of arg.drop) jobs.delete(key(id));
          const out = [];
          for (const id of arg.ids) {
            const job = jobs.get(key(id));
            if (!job) out.push({ id, res: { err: 'page navigated' } });
            else if (job.res) {
              out.push({ id, res: job.res });
              jobs.delete(key(id));
            }
          }
          trace(`page jobs ${tab.targetId} ${jobs.size}`);
          return out;
        }
        trace('page fetch ' + arg.url);
        const delay = Number(new URL(arg.url).searchParams.get('ms') ?? 0);
        const job = {};
        jobs.set(key(arg.id), job);
        const done = (res) => { if (jobs.get(key(arg.id)) === job) job.res = res; };
        if (delay > arg.ms) setTimeout(() => done({ err: 'timed out' }), arg.ms);
        else setTimeout(() => done({ status: 200, type: 'image/png', url: arg.url, b64: Buffer.from('img').toString('base64') }), delay);
        return 'ok';
      }
      // Stop: a navigation still on its way ends with ERR_ABORTED.
      if (typeof fn === 'function' && String(fn).includes('window.stop')) {
        trace('stop ' + tab.targetId);
        const nav = tab.nav;
        tab.nav = null;
        nav?.reject(new Error('net::ERR_ABORTED'));
        return undefined;
      }
      if (typeof fn === 'function' && fn.name === 'tetherDomTap') {
        if (tab.hang || tab.domHang) return new Promise(() => {});
        // F1: a click inside the frame's host (the frame's own helper answered first).
        if (arg.at) {
          trace(`host tap ${tab.targetId} node ${arg.node} at ${arg.at.x},${arg.at.y}`);
          return { ok: true, x: 100 + arg.at.x, y: 200 + arg.at.y };
        }
        return domTap(tab, arg);
      }
      if (typeof fn === 'function' && fn.name === 'tetherDomScroll') {
        trace(`domscroll ${tab.targetId} doc ${arg.doc} ${arg.items.map((it) => `${it.node}:${it.x},${it.y}`).join(' ')}`);
        return arg.doc === tab.dom.doc ? 'ok' : 'stale';
      }
      // Leaving HTML mode: the helper state is dropped, so the next take starts over with another doc id.
      if (typeof fn === 'function' && fn.name === 'tetherDomRelease') {
        if (tab.hang || tab.domHang) return new Promise(() => {});
        if (this.pending) throw new Error('page.evaluate timed out');
        Object.assign(tab.dom, { doc: ++docSeq, rev: 0, fresh: true, pending: 0 });
        trace('dom-release ' + tab.targetId);
        return true;
      }
      // Site patches (applyPatch / removePatch in the REPL helper): what the page looks like afterwards.
      if (typeof fn === 'string' && fn.includes('data-tether-phone')) {
        if (tab.hang) return new Promise(() => {});
        if (this.pending) throw new Error('page.evaluate timed out');
        trace('patch on ' + tab.targetId);
        return undefined;
      }
      if (typeof fn === 'function' && String(fn).includes('__tetherSheet')) {
        if (tab.hang) return new Promise(() => {});
        if (this.pending) throw new Error('page.evaluate timed out');
        trace('patch off ' + tab.targetId);
        return undefined;
      }
      if (typeof fn === 'function' && String(fn).includes('__tetherDom')) {
        if (tab.hang || tab.domHang) return new Promise(() => {});
        if (tab.domError) throw new Error("TypeError: Cannot read properties of undefined (reading 'set')");
        if (tab.domVault) throw new Error('page.evaluate: Page evaluation is unavailable while a tab contains values filled by Aside Vault');
        if (this.pending) throw new Error('page.evaluate timed out');
        return domTake(tab, arg);
      }
      if (String(fn).includes('navigation')) trace('history ' + this.targetId);
      if (tab.hang) return new Promise(() => {});
      if (this.pending) throw new Error('page.evaluate timed out');
      if (tab.evalFails) throw new Error('page.evaluate: Execution context was destroyed');
      // Back and Forward: the tab moves along its history (a new document, no new entry).
      const step = typeof fn === 'function' && (String(fn).includes('history.back') ? -1 : String(fn).includes('history.forward') ? 1 : 0);
      if (step) return void traverse(tab, step);
      const { length, index, hidden = 0 } = tab.history;
      // A page may define its own global `navigation` (a classic-script `var navigation = ...`).
      // After an error page the Navigation API lists only the entries that came after it (`hidden`
      // ones are missing) while history.length counts them all (seen in Chromium); an error page
      // has no current entry.
      const navigation = tab.foreignNavigation ? { mine: true } : {
        canGoBack: index > hidden,
        canGoForward: index < length - 1,
        entries: () => Array.from({ length: length - hidden }),
        currentEntry: tab.url.startsWith('chrome-error:') ? null : { key: entriesOf(tab).keys[index] },
      };
      // Unemulated, the page is the laptop window's content area (1520x1008).
      // A page with a scripted height also answers for its document size, at 2x.
      const doc = tab.pageHeight ? { document: { documentElement: { scrollWidth: this.size?.width ?? 1520, scrollHeight: tab.pageHeight } }, devicePixelRatio: 2 } : {};
      return runInNewContext(`(${fn})()`, { history: { length }, navigation, window: { devicePixelRatio: NATIVE_DPR }, innerWidth: this.size?.width ?? 1520, innerHeight: this.size?.height ?? 1008, ...doc });
    },
    keyboard: { press: async (key) => trace('key ' + key), insertText: async (text) => trace('text ' + text) },
    mouse: {
      at: '',
      async move(x, y) {
        if (tab.nav?.uncommitted) return new Promise(() => {});
        if (tab.nav?.stuck) {
          const mine = liveCall;
          await sleep(900);
          if (liveCall !== mine) return new Promise(() => {});
        }
        this.at = `${x},${y}`;
      },
      down: async () => {},
      async up() { trace(`click ${tab.targetId} ${this.at}`); },
      wheel: async () => trace('wheel'),
    },
    async reload() {
      trace('reload ' + this.targetId);
      if (this.pending) throw new Error('page.reload timed out');
    },
    // Like Aside's goto: it settles only when the page is "interactive", or fails after its own waits.
    goto(url) {
      trace(`goto ${this.targetId} ${url}`);
      // The tab's navigation has not committed. The same address again: the browser keeps the request
      // it has and refuses this start as aborted (seen live). Another address: it lets go of the first.
      if (tab.nav?.uncommitted && sameAddress(tab.nav.url, url)) return sleep(50).then(() => { throw new Error('net::ERR_ABORTED'); });
      if (tab.nav?.uncommitted) {
        const old = tab.nav;
        tab.nav = null;
        old.reject(new Error('net::ERR_ABORTED'));
      }
      const mode = tab.navMode;
      tab.navMode = null;
      if (mode === 'fail') return Promise.reject(new Error('net::ERR_NAME_NOT_RESOLVED'));
      // Nothing listens there: Chrome's error page commits as a new entry, and from here on the
      // Navigation API no longer lists the entries before it.
      if (mode === 'fail-page') {
        entriesOf(tab);
        const at = tab.history.length;
        Object.assign(tab, { url: 'chrome-error://chromewebdata/', title: new URL(url).hostname, history: { ...tab.history, length: at + 1, index: at, hidden: at + 1 }, dom: newDocument() });
        entriesOf(tab);
        const pg = live.find((page) => page.targetId === this.targetId) ?? this;
        pg.emit('framenavigated', pg.mainFrame());
        pg.emit('domcontentloaded');
        return Promise.reject(new Error('net::ERR_CONNECTION_REFUSED'));
      }
      if (mode === 'invalid') return Promise.reject(new Error('Protocol error (Page.navigate): Cannot navigate to invalid URL'));
      // A download or a 204: the document never changes and the wait never ends, but the old page
      // lives on (its mouse is slow: 900 ms a move).
      if (mode === 'stuck') return new Promise((_, reject) => { tab.nav = { stuck: true, reject }; });
      // `loaded` false: the new document is there and answers, DOMContentLoaded has not come yet.
      const commit = (loaded = true) => {
        entriesOf(tab);
        Object.assign(tab, { url, history: { ...tab.history, length: tab.history.length + 1, index: tab.history.length }, dom: newDocument(), fetchJobs: null });
        entriesOf(tab);
        const pg = live.find((page) => page.targetId === this.targetId) ?? this;
        pg.emit('framenavigated', pg.mainFrame());
        if (loaded) pg.emit('domcontentloaded');
      };
      // The server has not answered: the old page stays, and the wait ends only with a Stop that never comes.
      // (nav-commit: the server answers after all and the page commits.)
      if (mode === 'uncommitted') return new Promise((_, reject) => { tab.nav = { uncommitted: true, url, reject, commit }; });
      commit();
      // The page is there but never "interactive" for Aside: at once, or only after a long wait.
      const unready = new Error('NavigationReadinessTimeoutError: Timed out waiting for interactive page after 30000ms');
      if (mode === 'unready') return Promise.reject(unready);
      if (mode === 'hang') {
        return new Promise((_, reject) => {
          const nav = tab.nav = { reject };
          setTimeout(() => { if (tab.nav === nav) tab.nav = null; reject(unready); }, 4000);
        });
      }
      return Promise.resolve();
    },
  }));
  if (noCdp) for (const pg of pages) delete pg._sendToTarget;
  live = pages;
  return createContext({
    Buffer,
    console: { log: (line) => output.push(String(line)) },
    pwd: sessionDir,
    fs: { writeFile },
    path: { join },
    setTimeout,
    clearTimeout,
    // matchSitePatch (site-patches.ts) parses the tab's URL.
    URL,
    btoa,
    // The REPL's own fetch (fetchResource): a URL with "never" in it does not answer.
    fetch: (url) => {
      trace('fetch ' + url);
      if (String(url).includes('never')) return new Promise(() => {});
      // `?ms=N`: answers after N ms.
      const delay = Number(new URL(String(url)).searchParams.get('ms') ?? 0);
      if (delay) return new Promise((resolve) => setTimeout(resolve, delay)).then(() => ({ status: 200, url, headers: { get: () => 'text/css' }, arrayBuffer: async () => new TextEncoder().encode('body{}').buffer }));
      return Promise.resolve({ status: 200, url, headers: { get: () => 'text/css' }, arrayBuffer: async () => new TextEncoder().encode('body{}').buffer });
    },
    listBrowserTabs: async () => tabs,
    attachBrowserTab: async (id) => {
      const pg = pages.find((page) => page.targetId === id);
      if (!pg) throw new Error('Tab not found');
      return pg;
    },
    chrome: { tabs: { query: async () => tabs } },
  });
}

/** The tab moves `step` entries along its history, if there is one there. */
function traverse(tab, step) {
  const h = entriesOf(tab);
  const index = h.index + step;
  trace(`${step < 0 ? 'back' : 'forward'} ${tab.targetId}`);
  if (index < 0 || index >= h.length) return;
  h.index = index;
  Object.assign(tab, { url: h.urls[index] ?? `${tab.url}#${index}`, dom: newDocument() });
  entriesOf(tab);
  const pg = live.find((page) => page.targetId === tab.targetId);
  pg?.emit('framenavigated', pg.mainFrame());
  pg?.emit('domcontentloaded');
}

function openDialog(pg) {
  pg.pending = true;
  const answer = () => { pg.pending = false; };
  trace('listeners ' + pg.listenerCount('dialog'));
  pg.emit('dialog', {
    type: () => 'confirm',
    message: () => 'Continue?',
    defaultValue: () => '',
    accept: answer,
    dismiss: answer,
  });
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result = {};
  if (method === 'initialize' && profile === 'slow-work') {
    const release = new URL('./release-bootstrap', import.meta.url);
    const deadline = Date.now() + 4500;
    while (!existsSync(release) && Date.now() < deadline) await sleep(5);
  }
  if (method === 'tools/call') {
    const { title, code } = params.arguments;
    trace('call ' + title);
    const command = existsSync(control) ? readFileSync(control, 'utf8') : null;
    if (command && (command !== 'exit-on-list' || title === 'List tabs')) {
      unlinkSync(control);
      if (command === 'exit-on-list') process.exit(1);
      if (command === 'delete-helper') runInContext('delete globalThis.__tether', context);
      if (command === 'reset' || command === 'brick' || command === 'repeat-reset') context = newIsolate();
      if (command === 'brick') broken = true;
      if (command === 'repeat-reset') resetAfterSetup = true;
      if (command === 'dialog') openDialog(context.__tether.pg);
      if (command === 'dialog-on-shot') dialogOnShot = true;
      if (command === 'fail-shot') failShot = true;
      if (command === 'timeout-shot') timeoutShot = true;
      if (command === 'slow-shot') slowShotMs = 300;
      if (command === 'fail-capture') failCapture = true;
      if (command === 'hang-capture') hangCapture = true;
      if (command === 'hang-capture-off') hangCapture = false;
      if (command === 'no-cdp') {
        noCdp = true;
        for (const pg of live) delete pg._sendToTarget;
      }
      const current = tabs.find((tab) => tab.targetId === context.__tether?.pg?.targetId);
      // The streamed tab opens a site with its own global `navigation`, one history entry behind it.
      if (command === 'foreign-navigation') Object.assign(current, { url: current.url + '/foreign', history: { length: 2, index: 1 }, foreignNavigation: true });
      // The streamed tab moves to another document and history reads fail there.
      if (command === 'navigate-eval-fails') Object.assign(current, { url: current.url + '/next', evalFails: true });
      if (command === 'hang') current.hang = true;
      // The streamed page is 30000 px high (more than one picture holds) or 3000 px (fits).
      if (command === 'page-tall') current.pageHeight = 30000;
      if (command === 'page-long') current.pageHeight = 3000;
      // The next goto of the streamed tab: commits but is never "interactive" (rejects 4 s later),
      // rejects for that at once, fails to resolve the name, or gets no answer from the server.
      if (command === 'nav-hang') current.navMode = 'hang';
      if (command === 'nav-unready') current.navMode = 'unready';
      if (command === 'nav-fail') current.navMode = 'fail';
      // ... or is refused by the host: Chrome's error page commits in its place.
      if (command === 'nav-fail-page') current.navMode = 'fail-page';
      // Someone at the laptop (or the page itself) goes one entry back.
      if (command === 'history-back') traverse(current, -1);
      if (command === 'nav-uncommitted') current.navMode = 'uncommitted';
      // The server answers the navigation it had left open: the page commits.
      if (command === 'nav-commit' && current.nav?.uncommitted) {
        const nav = current.nav;
        current.nav = null;
        nav.commit();
      }
      // ... and commits, but the new document is still loading (no DOMContentLoaded).
      if (command === 'nav-commit-loading' && current.nav?.uncommitted) {
        const nav = current.nav;
        current.nav = null;
        nav.commit(false);
      }
      // An iframe of the streamed page navigates.
      if (command === 'nav-subframe') context.__tether.pg.emit('framenavigated', {});
      // ... is refused as an invalid URL, or never commits on a page that stays alive.
      if (command === 'nav-invalid') current.navMode = 'invalid';
      if (command === 'nav-stuck') current.navMode = 'stuck';
      // A minute passes for the navigation the phone asked for (the helper's own clock reading).
      if (command === 'nav-aged') runInContext('{ const n = globalThis.__tether?.pg && __tether.navOf(__tether.pg); if (n) n.at -= 61_000; }', context);
      // HTML mode: the streamed page changes, loads another document, loads a document too big to
      // mirror, or stops answering DOM takes.
      if (command === 'dom-mutate') current.dom.pending++;
      if (command === 'dom-navigate') {
        current.prevDom = current.dom;
        current.dom = newDocument();
      }
      // B-108: Back to the document before, from the back/forward cache: its window (and helper state) is the old one.
      if (command === 'dom-restore' && current.prevDom) [current.dom, current.prevDom] = [current.prevDom, current.dom];
      if (command === 'dom-big') current.dom = newDocument(true);
      if (command === 'dom-large') current.dom = { ...newDocument(), large: true };
      if (command === 'dom-hang') current.domHang = true;
      if (command === 'dom-error') current.domError = true;
      // F1: Aside refuses every evaluate in the tab (a frame of another site); a frame of the same site appears or changes.
      if (command === 'dom-vault') current.domVault = true;
      if (command === 'dom-frame') current.frame = { rev: 0, pending: 0 };
      // P-html-framecanvas: that frame's body is an unreadable canvas (its box asks for the viewport shot).
      if (command === 'dom-frame-canvas') current.frame = { rev: 0, pending: 0, canvas: true };
      // The same, its frame scrolled out of the page's viewport; `dom-frame-move` brings it back in.
      if (command === 'dom-frame-canvas-off') current.frame = { rev: 0, pending: 0, canvas: true, off: true };
      if (command === 'dom-frame-move') current.frame.off = false;
      if (command === 'dom-frame-mutate') current.frame.pending++;
      // HTML mode taps: the body shows another row than the phone has (a virtual list reused it), the
      // img left the page, or an overlay covers the page; none of them reported to the phone yet.
      if (command === 'dom-recycle') current.dom.recycled = true;
      if (command === 'dom-remove') current.dom.removed = true;
      if (command === 'dom-cover') current.dom.covered = true;
    }
    output = [];
    liveCall = ++callSeq;
    try {
      if (broken && title === 'Aside Tether bridge setup') throw new Error('setup failed');
      await runInContext(`(async () => { ${code}\n })()`, context);
      if (resetAfterSetup && title === 'Aside Tether bridge setup') context = newIsolate();
      const text = output.join('\n');
      if (text.length > OUTPUT_CAP) trace('output capped ' + title);
      result = { content: [{ type: 'text', text: capped(text) }] };
    } catch (err) {
      const error = err.name === 'ReferenceError' ? `ReferenceError: '${err.message.split(' ')[0]}' is not defined` : `Error: ${err.message}`;
      result = { isError: true, content: [{ type: 'text', text: error }] };
    }
    liveCall = 0;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}
