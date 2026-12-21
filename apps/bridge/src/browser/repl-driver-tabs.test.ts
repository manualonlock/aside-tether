import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import vm from 'node:vm';
import type { ServerMessage, Viewport } from '@aside-tether/protocol';
import type { Config } from '../config.ts';
import type { ClientSession } from '../server/client-session.ts';
import { FramePump } from '../server/frame-pump.ts';
import { Hub } from '../server/hub.ts';
import type { BrowserDriver } from './driver.ts';
import { CdpFrames } from './cdp-frames.ts';
import { McpStdioClient } from './mcp-stdio.ts';
import { ReplDriver } from './repl-driver.ts';
import { toRequestError } from '../server/client-session.ts';

const viewport: Viewport = { width: 390, height: 700, dpr: 2, mobile: true };
const CLOSED = 'Target page, context or browser has been closed';
/** What the real REPL says for a page handle whose tab was closed outside its session. */
const STALE = 'Session with given id not found.';

/** Playwright-shaped page of the fake browser below. */
class FakePage {
  closed = false;
  asleep = false;
  pinned = false;
  /** Like a tab another session opened under the real REPL: closeTab() only detaches it. */
  foreign = false;
  /**
   * Closed outside this REPL session (another session, or the page's own window.close()): the tab
   * is gone from the browser, but the handle still says it is open and every call on it fails.
   */
  ghost = false;
  /** setViewportSize fails once with this (a live tab whose attach goes wrong). */
  viewportError: string | null = null;
  /** The REPL's closeTab() fails with this although the tab is still open. */
  closeError: string | null = null;
  shots = 0;
  /** Entries in the tab's history: Chrome honours window.close() only with one. */
  historyLength = 1;
  /** The URL the REPL's openTab() was called with (tabs the driver opened). */
  openedWith: string | null = null;
  /** window.close() in the page; anything else this fake page cannot run. */
  async evaluate(fn: () => unknown): Promise<void> {
    this.alive();
    if (!String(fn).includes('window.close')) throw new Error('page.evaluate: not supported by the fake');
    if (this.historyLength === 1) this.closed = true;
  }
  targetId: string;
  private onDialog: ((d: object) => void)[] = [];
  constructor(targetId: string) {
    this.targetId = targetId;
  }
  on(_event: 'dialog', fn: (d: object) => void): void {
    this.onDialog.push(fn);
  }
  /** The page calls confirm(): Playwright hands every listener a Dialog. */
  confirm(message: string): void {
    const dialog = { type: () => 'confirm', message: () => message, defaultValue: () => '', accept: async () => this.alive(), dismiss: async () => this.alive() };
    for (const fn of this.onDialog) fn(dialog);
  }
  url = () => `https://example.com/${this.targetId}`;
  isClosed = () => this.closed;
  async title(): Promise<string> {
    return this.targetId;
  }
  async setViewportSize(): Promise<void> {
    this.alive();
    const failed = this.viewportError;
    this.viewportError = null;
    if (failed) throw new Error(failed);
  }
  async bringToFront(): Promise<void> {}
  async screenshot(): Promise<Buffer> {
    this.alive();
    this.shots++;
    return Buffer.from('jpeg');
  }
  private alive(): void {
    if (this.ghost) throw new Error(STALE);
    if (this.closed) throw new Error(`page: ${CLOSED}`);
  }
}

/**
 * A ReplDriver whose `aside mcp` is an in-process REPL: the driver's real snippets run in one
 * persistent scope against a fake browser with the REPL globals Aside Tether uses.
 */
async function replDriver(t: TestContext, frames?: CdpFrames): Promise<{ driver: ReplDriver; pages: Map<string, FakePage> }> {
  const pages = new Map<string, FakePage>(['A', 'B'].map((id) => [id, new FakePage(id)]));
  let out: string[] = [];
  let opened = 0;
  const ctx = vm.createContext({
    Buffer,
    setTimeout,
    clearTimeout,
    sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
    console: { log: (line: string) => out.push(line) },
    chrome: { tabs: { query: async () => [...pages.values()].filter((p) => !p.closed && !p.ghost).map((p) => ({ url: p.url(), windowId: 1, status: p.asleep ? 'unloaded' : 'complete', discarded: p.asleep, pinned: p.pinned })) } },
    listBrowserTabs: async () =>
      [...pages.values()].filter((p) => !p.closed && !p.ghost).map((p) => ({ targetId: p.targetId, title: p.targetId, url: p.url(), active: p.targetId === 'A', windowId: 1 })),
    attachBrowserTab: async (id: string) => pages.get(id),
    getTabByTargetId: (id: string) => pages.get(id),
    openTab: async (url: string) => {
      const p = new FakePage(`new-${++opened}`);
      p.openedWith = url;
      pages.set(p.targetId, p);
      return p;
    },
    closeTab: async (p: FakePage) => {
      if (p.ghost) throw new Error(`Tab ${p.targetId} is not tracked in this session.`);
      if (p.closeError) throw new Error(p.closeError);
      if (!p.foreign) p.closed = true;
    },
  });
  const mcp = {
    async callTool(_name: string, args: { code: string }) {
      out = [];
      try {
        await vm.runInContext(`(async () => { ${args.code}\n})()`, ctx);
        return { content: [{ type: 'text', text: out.join('\n') }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    },
    on() {},
    once() {},
    close() {},
  };
  // connect() installs the real helpers; only the spawn of the CLI is replaced.
  t.mock.method(McpStdioClient, 'start', async () => mcp as unknown as McpStdioClient);
  const driver = new ReplDriver({ asideBin: 'unused', profile: null, maxFps: 15, frames });
  await driver.connect();
  t.after(() => driver.close());
  return { driver, pages };
}

async function until(what: string, ok: () => boolean, poke = () => {}): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (ok()) return;
    poke();
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test('B-033 REPL: a tab the phone opened and the laptop closed is reported as gone, not attached from the cache', async (t) => {
  const { driver, pages } = await replDriver(t);
  const tab = await driver.createTab('https://example.com/new'); // cached in __tether.open
  await driver.startStream({ tabId: tab.id, viewport, quality: 60, maxFps: 15 });
  pages.get(tab.id)!.closed = true; // closed on the laptop

  await assert.rejects(driver.startStream({ tabId: tab.id, viewport, quality: 60, maxFps: 15 }), /No open browser tab found for targetId new-1/);
  // Tabs that are open still attach, cached or not.
  assert.deepEqual(await driver.startStream({ tabId: 'B', viewport, quality: 60, maxFps: 15 }), { tabId: 'B' });
});

test('B-013 REPL: close a tab with an open dialog, start another tab, reconnect: the dead dialog is not announced again', async (t) => {
  const { driver, pages } = await replDriver(t);
  const asideHome = mkdtempSync(join(tmpdir(), 'tether-test-repl-tabs-'));
  const hub = new Hub({ asideBin: join(asideHome, 'unused'), asideHome, asideProfile: null, jpegQuality: 60, maxFps: 24 } as Config, () => {});
  const internals = hub as unknown as { driver: BrowserDriver; driverStatus: string; wire(d: BrowserDriver): void };
  internals.wire(driver);
  internals.driver = driver;
  internals.driverStatus = 'ready';
  t.after(async () => {
    await hub.shutdown();
    rmSync(asideHome, { recursive: true, force: true });
  });
  const sent: ServerMessage[] = [];
  const phone = { authed: true, viewing: false, pump: new FramePump({ send: () => {}, bufferedAmount: () => 0 }), send: (m: ServerMessage) => sent.push(m), close: () => {} } as unknown as ClientSession;
  hub.add(phone);
  const openDialogs = () => hub.snapshot().flatMap((m) => (m.t === 'dialog.open' ? [m.dialog.message] : []));
  let frames = 0;
  driver.on('frame', () => frames++);
  // The fake phone never acks, so the hub stops asking for frames: ask the way an ack would.
  const wantFrames = () => driver.setFrameDemand(true);
  const nextFrame = async () => {
    const seen = frames;
    await until('a frame', () => frames > seen, wantFrames);
  };

  await hub.handlers['view.start'](phone, { tabId: 'A', viewport });
  pages.get('A')!.confirm('Leave A?');
  await until('the dialog of tab A', () => openDialogs().length === 1, wantFrames);

  // A plain switch keeps it: it is still open in tab A and can be answered by id.
  await hub.handlers['tabs.activate'](phone, { tabId: 'B' });
  await nextFrame();
  assert.deepEqual(openDialogs(), ['Leave A?']);

  // Tab A is closed while tab B is streamed, then the stream moves on to a new tab.
  await hub.handlers['tabs.close'](phone, { tabId: 'A' });
  pages.get('B')!.confirm('Leave B?');
  await until('the dialog of tab B', () => openDialogs().includes('Leave B?'), wantFrames);
  await hub.handlers['tabs.close'](phone, { tabId: 'B' }); // streamed tab closed: the hub clears its dialogs
  assert.deepEqual(openDialogs(), []);
  // The user takes a moment: the frame loop of the closed tab has ended, the next one starts from nothing.
  await until('the frame loop to stop', () => !(driver as unknown as { loopRunning: boolean }).loopRunning);
  const tab = await hub.handlers['tabs.create'](phone, {});
  await hub.handlers['view.start'](phone, { tabId: tab.id, viewport });
  await nextFrame();
  await nextFrame();

  assert.deepEqual(openDialogs(), [], 'a phone that reconnects now gets no dialog of a closed tab in its snapshot');
});

test('B-013 REPL: a tab with an open dialog is closed while another tab is streamed: its dialog is closed for the phones', async (t) => {
  const { driver, pages } = await replDriver(t);
  const asideHome = mkdtempSync(join(tmpdir(), 'tether-test-repl-tabs-'));
  const hub = new Hub({ asideBin: join(asideHome, 'unused'), asideHome, asideProfile: null, jpegQuality: 60, maxFps: 24 } as Config, () => {});
  const internals = hub as unknown as { driver: BrowserDriver; driverStatus: string; wire(d: BrowserDriver): void };
  internals.wire(driver);
  internals.driver = driver;
  internals.driverStatus = 'ready';
  t.after(async () => {
    await hub.shutdown();
    rmSync(asideHome, { recursive: true, force: true });
  });
  const sent: ServerMessage[] = [];
  const phone = { authed: true, viewing: false, pump: new FramePump({ send: () => {}, bufferedAmount: () => 0 }), send: (m: ServerMessage) => sent.push(m), close: () => {} } as unknown as ClientSession;
  hub.add(phone);
  const openDialogs = () => hub.snapshot().flatMap((m) => (m.t === 'dialog.open' ? [m.dialog.message] : []));
  const wantFrames = () => driver.setFrameDemand(true); // the fake phone never acks

  await hub.handlers['view.start'](phone, { tabId: 'A', viewport });
  pages.get('A')!.confirm('Leave A?');
  await until('the dialog of tab A', () => openDialogs().length === 1, wantFrames);
  await hub.handlers['tabs.activate'](phone, { tabId: 'B' });
  pages.get('B')!.confirm('Leave B?');
  await until('the dialog of tab B', () => openDialogs().length === 2, wantFrames);

  // Tab A is closed (here from the phone); tab B stays streamed.
  await hub.handlers['tabs.close'](phone, { tabId: 'A' });
  await until('the dialog of the closed tab A to go', () => !openDialogs().includes('Leave A?'), wantFrames);

  assert.deepEqual(openDialogs(), ['Leave B?'], 'a phone that reconnects now gets only the dialog that can still be answered');
  assert.deepEqual(sent.filter((m) => m.t === 'dialog.closed'), [{ t: 'dialog.closed', dialogId: 'dlg-1' }], 'the phones that are connected are told once');
  assert.equal(phone.viewing, true, 'tab B is still streamed');
});

test('G-011 REPL: any awake tab can be closed; one Chrome keeps open (back history) or a sleeping one is an error', async (t) => {
  const { driver, pages } = await replDriver(t);
  const own = await driver.createTab('https://example.com/new');
  pages.get('B')!.asleep = true;
  const tabs = await driver.listTabs();
  assert.equal(tabs.find((x) => x.id === own.id)?.closeable, undefined, 'a tab Aside Tether opened can be closed');
  assert.equal(tabs.find((x) => x.id === 'A')?.closeable, undefined, 'an awake tab the laptop opened is worth a try');
  assert.equal(tabs.find((x) => x.id === 'B')?.closeable, false, 'a sleeping tab cannot be attached, so not closed');

  // A tab another session opened, with one history entry: window.close() closes it.
  pages.get('A')!.foreign = true;
  await driver.closeTab('A');
  assert.equal(pages.get('A')!.closed, true);

  // With back history Chrome ignores window.close(): the tab stays and the phone is told.
  const c = new FakePage('C');
  c.foreign = true;
  c.historyLength = 3;
  pages.set('C', c);
  const err = await driver.closeTab('C').then(() => null, (e: unknown) => e);
  assert.ok(err, 'closing a tab that stays open must not report ok');
  const re = toRequestError(err);
  assert.equal(re.code, 'unsupported');
  assert.match(re.message, /close it on the laptop/i);
  assert.equal(c.closed, false);

  // A sleeping tab is never attached (it would hang the REPL).
  pages.get('B')!.foreign = true;
  await assert.rejects(driver.closeTab('B'), /TAB_NOT_CLOSABLE/);
  assert.equal(pages.get('B')!.closed, false);

  await driver.closeTab(own.id); // own tabs still close quietly
  assert.equal(pages.get(own.id)!.closed, true);
});

test('REPL with CDP frames: every tab closes over CDP, sleeping, with back history or another session\'s', async (t) => {
  let pages = new Map<string, FakePage>();
  const calls: string[] = [];
  let refuse = false;
  const link = {
    async send(method: string, params: { targetId?: string } = {}): Promise<any> {
      calls.push(`${method} ${params.targetId ?? ''}`.trim());
      if (method !== 'Target.closeTarget') return {};
      if (refuse) throw new Error('No target with given id found');
      pages.get(params.targetId!)!.closed = true;
      return { success: true };
    },
    close() {},
    on() {},
  };
  // Aside shows its Allow prompt until `allow()`: the connection attempt is pending ('waiting').
  let allow!: () => void;
  const allowed = new Promise<void>((resolve) => (allow = resolve));
  const frames = new CdpFrames({ connect: async () => (await allowed, link) });
  t.after(() => frames.close());
  const warming = frames.warmUp();
  const before = await replDriver(t, frames);
  pages = before.pages;
  const { driver } = before;
  pages.get('B')!.asleep = true;
  pages.get('B')!.foreign = true;
  assert.equal((await driver.listTabs()).find((x) => x.id === 'B')?.closeable, false, 'no CDP connection yet: a sleeping tab is not closeable');
  const c0 = new FakePage('C0');
  c0.foreign = true;
  c0.historyLength = 3;
  pages.set('C0', c0);
  const pending = await driver.closeTab('C0').then(() => null, (e: unknown) => e);
  assert.match(toRequestError(pending).message, /Click Allow in Aside on the laptop/, 'before Allow the phone is told how to close any tab');
  assert.deepEqual(calls, [], 'no CDP call before the connection is up');

  allow();
  await warming;
  assert.equal((await driver.listTabs()).find((x) => x.id === 'B')?.closeable, undefined, 'with CDP a sleeping tab can be closed');
  await driver.closeTab('B');
  assert.equal(pages.get('B')!.closed, true);

  const c = new FakePage('C');
  c.foreign = true;
  c.historyLength = 3; // window.close() would be ignored
  pages.set('C', c);
  await driver.closeTab('C');
  assert.equal(c.closed, true);
  assert.deepEqual(calls, ['Target.closeTarget B', 'Target.closeTarget C']);
  c0.historyLength = 1;
  await driver.closeTab('C0'); // closed over CDP after all
  assert.equal(c0.closed, true);
  calls.length = 0;

  // Chromium refuses: the REPL path still runs (here window.close() on a tab with one entry).
  refuse = true;
  pages.get('A')!.foreign = true;
  await driver.closeTab('A');
  assert.equal(pages.get('A')!.closed, true);
});

test('REPL with CDP frames that cannot connect: the close toast gives the plain reason, not "Click Allow"', async (t) => {
  const frames = new CdpFrames({ connect: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:9222'); } });
  t.after(() => frames.close());
  await frames.warmUp();
  assert.equal(frames.status, 'retrying');
  const { driver, pages } = await replDriver(t, frames);
  const c = new FakePage('C');
  c.foreign = true;
  c.historyLength = 3;
  pages.set('C', c);
  const err = await driver.closeTab('C').then(() => null, (e: unknown) => e);
  const msg = toRequestError(err).message;
  assert.doesNotMatch(msg, /Click Allow/, 'no Allow prompt is shown, so there is nothing to click');
  assert.match(msg, /Close it on the laptop/);
  // A connection that was up and is lost ('idle') has no prompt either.
  frames.close();
  assert.equal(frames.status, 'idle');
  const err2 = await driver.closeTab('C').then(() => null, (e: unknown) => e);
  assert.match(toRequestError(err2).message, /Close it on the laptop/);
});

test('M7 REPL: createTab does not stall when the new page title() hangs', { timeout: 3000 }, async (t) => {
  const { driver, pages } = await replDriver(t);
  const origTitle = FakePage.prototype.title;
  FakePage.prototype.title = () => new Promise(() => {});
  t.after(() => {
    FakePage.prototype.title = origTitle;
  });
  const started = performance.now();
  const tab = await driver.createTab('https://slow.example/');
  assert.ok(performance.now() - started < 1500, 'bounded by the 500 ms title cap');
  assert.equal(tab.id, 'new-1');
  assert.equal(tab.title, '');
  assert.ok(pages.has(tab.id));
});

test('B-044 REPL: createTab opens a typed local host:port over http and a public host over https', async (t) => {
  const { driver, pages } = await replDriver(t);
  const local = await driver.createTab('localhost:47102/lh');
  assert.equal(pages.get(local.id)!.openedWith, 'http://localhost:47102/lh');
  const remote = await driver.createTab('example.com:8080/a');
  assert.equal(pages.get(remote.id)!.openedWith, 'https://example.com:8080/a');
});

/** Frames of a driver no hub drives: ask for them the way an ack would. */
function frameCounter(driver: ReplDriver): { lost: string[]; nextFrame(): Promise<void> } {
  let frames = 0;
  const lost: string[] = [];
  driver.on('frame', () => frames++);
  driver.on('streamLost', (id) => lost.push(id));
  return {
    lost,
    nextFrame: async () => {
      const seen = frames;
      await until('a frame', () => frames > seen, () => driver.setFrameDemand(true));
    },
  };
}

test('B-018 REPL: a cached tab closed outside this session is reported as gone and the running stream of another tab goes on', async (t) => {
  const { driver, pages } = await replDriver(t);
  const x = await driver.createTab('https://example.com/x');
  const y = await driver.createTab('https://example.com/y'); // both cached in __tether.open
  await driver.startStream({ tabId: x.id, viewport, quality: 60, maxFps: 15 });
  const { lost, nextFrame } = frameCounter(driver);
  await nextFrame();
  pages.get(y.id)!.ghost = true; // closed elsewhere: isClosed() still says open

  await assert.rejects(driver.startStream({ tabId: y.id, viewport, quality: 60, maxFps: 15 }), /No open browser tab found for targetId new-2/);
  const shots = pages.get(x.id)!.shots;
  await nextFrame();
  await nextFrame();
  assert.ok(pages.get(x.id)!.shots > shots, 'tab X is still the streamed page');
  assert.deepEqual(lost, [], 'the stream of tab X was not ended');
  // Stable on retry.
  await assert.rejects(driver.startStream({ tabId: y.id, viewport, quality: 60, maxFps: 15 }), /No open browser tab found for targetId new-2/);
  assert.deepEqual(lost, []);
});

test('B-018 REPL: a screenshot of a cached tab closed outside this session says the tab is gone', async (t) => {
  const { driver, pages } = await replDriver(t);
  const y = await driver.createTab('https://example.com/y');
  pages.get(y.id)!.ghost = true;
  await assert.rejects(driver.captureScreenshot({ targetId: y.id, viewport: 'phone' }), /No open browser tab found for targetId new-1/);
});

test('B-018 REPL: an attach that fails half way leaves the streamed page as it was', async (t) => {
  const { driver, pages } = await replDriver(t);
  await driver.startStream({ tabId: 'A', viewport, quality: 60, maxFps: 15 });
  const { lost, nextFrame } = frameCounter(driver);
  await nextFrame();
  pages.get('B')!.viewportError = 'page.setViewportSize: Timeout 30000ms exceeded.'; // a live tab

  await assert.rejects(driver.startStream({ tabId: 'B', viewport, quality: 60, maxFps: 15 }), /setViewportSize: Timeout/);
  const shotsA = pages.get('A')!.shots;
  await nextFrame();
  await nextFrame();
  assert.equal(pages.get('B')!.shots, 0, 'no frame of tab B under the stream of tab A');
  assert.ok(pages.get('A')!.shots > shotsA, 'tab A is still the streamed page');
  assert.deepEqual(lost, []);
});

test('B-017 REPL: closing an own tab that is already gone succeeds, also on retry; a real close failure is still reported', async (t) => {
  const { driver, pages } = await replDriver(t);
  const z = await driver.createTab('https://example.com/z');
  pages.get(z.id)!.ghost = true;
  await driver.closeTab(z.id);
  await driver.closeTab(z.id);

  const w = await driver.createTab('https://example.com/w');
  pages.get(w.id)!.closeError = 'closeTab: browser is busy';
  await assert.rejects(driver.closeTab(w.id), /browser is busy/);
  assert.equal(pages.get(w.id)!.closed, false);
});

test('REPL: pinned tabs (Aside sidebar tiles) are marked, the others are not', async (t) => {
  const { driver, pages } = await replDriver(t);
  pages.get('A')!.pinned = true;
  const tabs = await driver.listTabs();
  assert.equal(tabs.find((x) => x.id === 'A')?.pinned, true);
  assert.equal(tabs.find((x) => x.id === 'B')?.pinned, undefined);
});
