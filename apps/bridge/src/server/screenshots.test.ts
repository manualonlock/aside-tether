import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Capabilities, Viewport } from '@aside-tether/protocol';
import type { CdpConnection } from '../browser/cdp-client.ts';
import { CdpDriver } from '../browser/cdp-driver.ts';
import { clipToCssRect, pngDimensions, shotTruncation, type CapturedScreenshot, type DriverEvents, type ScreenshotOptions } from '../browser/driver.ts';
import { fakeRepl, viewport as phoneViewport } from '../browser/fake-repl-testkit.ts';
import { ReplDriver } from '../browser/repl-driver.ts';
import type { Config } from '../config.ts';
import type { ClientSession } from './client-session.ts';
import { createBridgeServer } from './http.ts';
import { Hub } from './hub.ts';
import { ScreenshotStore } from './screenshots.ts';

/** Build a valid minimal 24-byte PNG signature + IHDR header with exact pixel dimensions. */
function fakePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test('ScreenshotStore enforces maxItems, maxBytes, TTL, and clear', () => {
  let now = 1_000;
  const store = new ScreenshotStore({ maxItems: 2, maxBytes: 10, ttlMs: 500, now: () => now });
  const id1 = store.put(Buffer.alloc(4, 1));
  const id2 = store.put(Buffer.alloc(4, 2));
  assert.ok(store.get(id1));
  assert.ok(store.get(id2));

  // Exceeding maxItems evicts the oldest entry.
  const id3 = store.put(Buffer.alloc(4, 3));
  assert.equal(store.get(id1), null);
  assert.ok(store.get(id2));
  assert.ok(store.get(id3));

  // Exceeding maxBytes evicts until under budget (keeping at least the newest entry).
  const id4 = store.put(Buffer.alloc(9, 4));
  assert.equal(store.get(id2), null);
  assert.equal(store.get(id3), null);
  assert.equal(store.get(id4)?.length, 9);

  // TTL expiry drops stale entries.
  now += 500;
  assert.equal(store.get(id4), null);

  const id5 = store.put(Buffer.alloc(3, 5));
  store.clear();
  assert.equal(store.get(id5), null);
});

test('pngDimensions reads PNG IHDR size and falls back cleanly on non-PNG data', () => {
  assert.deepEqual(pngDimensions(fakePng(1170, 2532), { width: 390, height: 844 }), { width: 1170, height: 2532 });
  assert.deepEqual(pngDimensions(Buffer.from('not-a-png'), { width: 390, height: 844 }), { width: 390, height: 844 });
});

test('clipToCssRect clamps normalized coordinates into CSS pixel bounds', () => {
  assert.deepEqual(clipToCssRect({ x: 0.25, y: 0.5, width: 0.5, height: 0.25 }, { width: 400, height: 800 }), {
    x: 100,
    y: 400,
    width: 200,
    height: 200,
  });
});

test('Hub tab.screenshot validates params, stores PNG, and HTTP serves it with Bearer auth', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tether-shot-hub-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = {
    clientDist: dir,
    token: 'unit-test',
    allowedTailscaleUsers: [],
    driver: 'repl',
    asideBin: 'aside',
    asideProfile: null,
    asideHome: dir,
    asideUserData: dir,
    jpegQuality: 60,
    maxFps: 15,
    h264: false,
    rtc: false,
    ffmpegBin: 'ffmpeg',
  } as unknown as Config;

  const hub = new Hub(cfg, () => {});
  const png = fakePng(1440, 900);
  const calls: ScreenshotOptions[] = [];
  const driver = Object.assign(new EventEmitter<DriverEvents>(), {
    kind: 'repl' as const,
    capabilities: { driver: 'repl', touch: false, dialogs: false, mobileEmulation: false, maxFps: 15, agent: true } as Capabilities,
    async captureScreenshot(opts: ScreenshotOptions): Promise<CapturedScreenshot> {
      calls.push(opts);
      if (opts.targetId === 'gone') throw new Error('No open browser tab found for targetId gone');
      return { data: png, width: 1440, height: 900, viewport: { width: 1440, height: 900 }, tabId: opts.targetId ?? 'tab-1' };
    },
  });
  Object.assign(hub, { driver, driverStatus: 'ready', streamTabId: 'tab-1' });
  const fakeSession = {} as ClientSession;

  await assert.rejects(() => hub.handlers['tab.screenshot'](fakeSession, { viewport: 'tablet' as unknown as 'phone' }), { code: 'bad_request' });
  await assert.rejects(() => hub.handlers['tab.screenshot'](fakeSession, { viewport: 'phone', clip: { x: 0.5, y: 0.5, width: 0, height: 0.2 } }), { code: 'bad_request' });
  await assert.rejects(() => hub.handlers['tab.screenshot'](fakeSession, { viewport: 'phone', targetId: 'gone' }), { code: 'not_found' });

  const res = await hub.handlers['tab.screenshot'](fakeSession, { viewport: 'desktop', fullPage: true });
  assert.equal(res.mime, 'image/png');
  assert.equal(res.width, 1440);
  assert.equal(res.height, 900);
  assert.equal(res.tabId, 'tab-1');
  assert.deepEqual(calls.at(-1), { targetId: 'tab-1', viewport: 'desktop', clip: undefined, fullPage: true });

  // Serve over HTTP: unauthenticated -> 401, unknown -> 404, valid Bearer -> 200 PNG.
  const server = createBridgeServer(hub, () => {});
  t.after(() => server.close());
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;

  assert.equal((await fetch(`${base}/screenshots/${res.id}`)).status, 401);
  assert.equal((await fetch(`${base}/screenshots/unknown-id`, { headers: { Authorization: 'Bearer unit-test' } })).status, 404);
  const ok = await fetch(`${base}/screenshots/${res.id}`, { headers: { Authorization: 'Bearer unit-test' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()), png);
});

test('ReplDriver.captureScreenshot handles phone, desktop with safe restore, and failure restore', { timeout: 5000 }, async (t: TestContext) => {
  const fake = fakeRepl();
  const driver = new ReplDriver({ asideBin: fake.asideBin, profile: null, maxFps: 15 });
  t.after(async () => {
    await driver.close();
    fake.cleanup();
  });

  await driver.connect();
  await driver.startStream({ tabId: 'a', viewport: phoneViewport, quality: 60, maxFps: 15 });

  // Phone capture: keeps the phone viewport with no extra resize, forwards clip.
  const phoneShot = await driver.captureScreenshot({ viewport: 'phone', clip: { x: 0.1, y: 0.2, width: 0.5, height: 0.5 } });
  assert.equal(phoneShot.tabId, 'a');
  assert.equal(phoneShot.data.toString('utf8'), `a ${phoneViewport.width}x${phoneViewport.height}`);
  assert.equal(fake.count(`png a ${phoneViewport.width}x${phoneViewport.height} full=false clip=39,140,195x350`), 1);

  // Desktop capture: resizes to the tab's laptop size (noted at attach), captures fullPage, then restores phone viewport.
  const desktopShot = await driver.captureScreenshot({ viewport: 'desktop', fullPage: true });
  assert.equal(desktopShot.data.toString('utf8'), 'a 1520x1008');
  assert.equal(fake.count('png a 1520x1008 full=true clip=none'), 1);
  const vpLines = fake.lines().filter((l) => l.startsWith('viewport a '));
  assert.equal(vpLines.at(-2), 'viewport a 1520x1008');
  assert.equal(vpLines.at(-1), `viewport a ${phoneViewport.width}x${phoneViewport.height}`);

  // Failed desktop capture: still restores phone viewport in finally.
  fake.command('fail-shot');
  await assert.rejects(() => driver.captureScreenshot({ viewport: 'desktop' }), /synthetic failure/);
  const vpLinesAfterFail = fake.lines().filter((l) => l.startsWith('viewport a '));
  assert.equal(vpLinesAfterFail.at(-2), 'viewport a 1520x1008');
  assert.equal(vpLinesAfterFail.at(-1), `viewport a ${phoneViewport.width}x${phoneViewport.height}`);
});

test('ReplDriver.captureScreenshot during a desktop-mode stream: desktop as is, phone at the stage size of the phone (landscape too) then back', { timeout: 5000 }, async (t: TestContext) => {
  const fake = fakeRepl();
  const driver = new ReplDriver({ asideBin: fake.asideBin, profile: null, maxFps: 15 });
  t.after(async () => {
    await driver.close();
    fake.cleanup();
  });

  await driver.connect();
  await driver.startStream({ tabId: 'a', viewport: { ...phoneViewport, width: 744, height: 390, desktop: true }, quality: 60, maxFps: 15 });
  const before = fake.lines().filter((l) => l.startsWith('viewport a ')).length;

  const desktopShot = await driver.captureScreenshot({ viewport: 'desktop' });
  assert.equal(desktopShot.data.toString('utf8'), 'a 1520x1008');
  assert.equal(fake.lines().filter((l) => l.startsWith('viewport a ')).length, before, 'no resize for what the tab already shows');

  const phoneShot = await driver.captureScreenshot({ viewport: 'phone' });
  assert.equal(phoneShot.data.toString('utf8'), 'a 744x390', 'the phone is held sideways: a landscape phone shot');
  const vp = fake.lines().filter((l) => l.startsWith('viewport a '));
  assert.deepEqual(vp.slice(-2), ['viewport a 744x390', 'viewport a 1520x1008']);
});

test('CdpDriver.captureScreenshot restores phone emulation and screencast after desktop success and failure', async () => {
  const vp: Viewport = { width: 390, height: 700, dpr: 2, mobile: true };
  let failCapture = false;
  const methods: string[] = [];
  const pngB64 = fakePng(1440, 900).toString('base64');

  const cdp = {
    async send(method: string) {
      methods.push(method);
      if (method === 'Page.getLayoutMetrics') {
        return { cssLayoutViewport: { clientWidth: 1440, clientHeight: 900 }, cssContentSize: { width: 1440, height: 2200 } };
      }
      if (method === 'Page.captureScreenshot') {
        if (failCapture) throw new Error('capture failed');
        return { data: pngB64 };
      }
      return {};
    },
  } as unknown as CdpConnection;

  const driver = new CdpDriver({ cdpUrl: 'unused', maxFps: 24 });
  Object.assign(driver, { cdp, session: { targetId: 'T1', sessionId: 'S1', viewport: vp, quality: 60, maxFps: 24, mobileUa: false } });

  const shot = await driver.captureScreenshot({ viewport: 'desktop' });
  assert.equal(shot.width, 1440);
  assert.equal(shot.height, 900);
  assert.ok(methods.includes('Emulation.clearDeviceMetricsOverride'));
  assert.equal(methods.filter((m) => m === 'Emulation.setDeviceMetricsOverride').length, 1);
  assert.equal(methods.filter((m) => m === 'Page.startScreencast').length, 1);

  methods.length = 0;
  failCapture = true;
  await assert.rejects(() => driver.captureScreenshot({ viewport: 'desktop' }), /capture failed/);
  assert.ok(methods.includes('Emulation.clearDeviceMetricsOverride'));
  assert.equal(methods.filter((m) => m === 'Emulation.setDeviceMetricsOverride').length, 1);
  assert.equal(methods.filter((m) => m === 'Page.startScreencast').length, 1);
});

test('CdpDriver.captureScreenshot during a desktop-mode stream: a phone shot uses the stage size of the phone (landscape)', async () => {
  const calls: { method: string; params?: Record<string, unknown> }[] = [];
  const cdp = {
    async send(method: string, params?: Record<string, unknown>) {
      calls.push({ method, params });
      if (method === 'Page.captureScreenshot') return { data: fakePng(1488, 780).toString('base64') };
      return {};
    },
  } as unknown as CdpConnection;
  const driver = new CdpDriver({ cdpUrl: 'unused', maxFps: 24 });
  const desktopVp: Viewport = { width: 1440, height: 900, dpr: 1, mobile: false, desktop: true };
  Object.assign(driver, { cdp, session: { targetId: 'T1', sessionId: 'S1', viewport: desktopVp, stage: { width: 744, height: 390 }, quality: 60, maxFps: 24, mobileUa: false } });

  const shot = await driver.captureScreenshot({ viewport: 'phone' });
  assert.deepEqual(shot.viewport, { width: 744, height: 390 });
  const set = calls.find((c) => c.method === 'Emulation.setDeviceMetricsOverride');
  assert.equal(set?.params?.width, 744);
  assert.equal(set?.params?.height, 390);
  assert.equal(set?.params?.mobile, true);
});

function shotHub(t: TestContext): Hub {
  const dir = mkdtempSync(join(tmpdir(), 'tether-shot-hub-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return new Hub({ clientDist: dir, token: 'unit-test', allowedTailscaleUsers: [], driver: 'repl', asideBin: 'aside', asideProfile: null, asideHome: dir, asideUserData: dir, jpegQuality: 60, maxFps: 15, h264: false, rtc: false, ffmpegBin: 'ffmpeg' } as unknown as Config, () => {});
}

test('B-042 a full-page screenshot of a page taller than one picture holds says it was cut, with both heights (REPL)', { timeout: 5000 }, async (t: TestContext) => {
  const fake = fakeRepl();
  const driver = new ReplDriver({ asideBin: fake.asideBin, profile: null, maxFps: 15 });
  t.after(async () => {
    await driver.close();
    fake.cleanup();
  });
  await driver.connect();
  await driver.startStream({ tabId: 'a', viewport: phoneViewport, quality: 60, maxFps: 15 });
  const hub = shotHub(t);
  Object.assign(hub, { driver, driverStatus: 'ready', streamTabId: 'a' });

  // 30000 CSS px at 2x would be 60000 px of picture; the browser stops at 16384.
  fake.command('page-tall');
  const res = await hub.handlers['tab.screenshot']({} as ClientSession, { viewport: 'phone', fullPage: true });
  assert.equal(res.width, phoneViewport.width * 2);
  assert.equal(res.height, 16384, 'the cut picture is still returned');
  assert.equal(res.truncated, true);
  assert.equal(res.capturedHeight, 16384);
  assert.equal(res.totalHeight, 60000);
  assert.equal(hub.screenshots.get(res.id)?.readUInt32BE(20), 16384);

  // The visible area of the same page is all there.
  const visible = await hub.handlers['tab.screenshot']({} as ClientSession, { viewport: 'phone' });
  assert.equal('truncated' in visible, false);
});

test('B-042 a full-page screenshot that holds the whole page carries no cut flag (REPL)', { timeout: 5000 }, async (t: TestContext) => {
  const fake = fakeRepl();
  const driver = new ReplDriver({ asideBin: fake.asideBin, profile: null, maxFps: 15 });
  t.after(async () => {
    await driver.close();
    fake.cleanup();
  });
  await driver.connect();
  await driver.startStream({ tabId: 'a', viewport: phoneViewport, quality: 60, maxFps: 15 });
  const hub = shotHub(t);
  Object.assign(hub, { driver, driverStatus: 'ready', streamTabId: 'a' });

  // A page that cannot be measured: nothing is claimed about it.
  const unknown = await hub.handlers['tab.screenshot']({} as ClientSession, { viewport: 'phone', fullPage: true });
  assert.deepEqual(Object.keys(unknown).sort(), ['height', 'id', 'mime', 'tabId', 'viewport', 'width']);

  fake.command('page-long');
  const res = await hub.handlers['tab.screenshot']({} as ClientSession, { viewport: 'phone', fullPage: true });
  assert.equal(res.height, 6000, '3000 CSS px at 2x, all of it');
  assert.deepEqual(Object.keys(res).sort(), ['height', 'id', 'mime', 'tabId', 'viewport', 'width']);
});

test('B-042 CdpDriver.captureScreenshot marks a full-page shot that is shorter than the page', async () => {
  let content = { width: 390, height: 30000 };
  let png = fakePng(780, 16384);
  const cdp = {
    async send(method: string) {
      if (method === 'Page.getLayoutMetrics') return { cssLayoutViewport: { clientWidth: 390, clientHeight: 700 }, cssContentSize: content };
      if (method === 'Page.captureScreenshot') return { data: png.toString('base64') };
      return {};
    },
  } as unknown as CdpConnection;
  const driver = new CdpDriver({ cdpUrl: 'unused', maxFps: 24 });
  Object.assign(driver, { cdp, session: { targetId: 'T1', sessionId: 'S1', viewport: { width: 390, height: 700, dpr: 2, mobile: true }, quality: 60, maxFps: 24, mobileUa: false } });

  const cut = await driver.captureScreenshot({ viewport: 'phone', fullPage: true });
  assert.equal(cut.height, 16384);
  assert.deepEqual(cut.truncated, { capturedHeight: 16384, totalHeight: 60000 });

  content = { width: 390, height: 2200 };
  png = fakePng(780, 4400);
  const whole = await driver.captureScreenshot({ viewport: 'phone', fullPage: true });
  assert.equal(whole.truncated, undefined);
  assert.equal((await driver.captureScreenshot({ viewport: 'phone' })).truncated, undefined);
});

test('B-042 shotTruncation compares the picture with the area asked for, at the scale the picture was taken at', () => {
  // 30000 CSS px at 2x cut at 16384 px of picture.
  assert.deepEqual(shotTruncation(fakePng(780, 16384), { width: 390, height: 30000, dpr: 2 }), { capturedHeight: 16384, totalHeight: 60000 });
  // Pixel ratio unknown: the width of the picture gives the scale.
  assert.deepEqual(shotTruncation(fakePng(780, 16384), { width: 390, height: 30000, dpr: 0 }), { capturedHeight: 16384, totalHeight: 60000 });
  // The whole page, also when its height rounds a pixel or two away from the picture's.
  assert.equal(shotTruncation(fakePng(750, 6074), { width: 375, height: 3037, dpr: 2 }), null);
  assert.equal(shotTruncation(fakePng(750, 6071), { width: 375, height: 3037, dpr: 2 }), null);
  assert.deepEqual(shotTruncation(fakePng(750, 6064), { width: 375, height: 3037, dpr: 2 }), { capturedHeight: 6064, totalHeight: 6074 });
  // A picture taken at 1x on a 2x screen holds the whole page in half the pixels: not cut.
  assert.equal(shotTruncation(fakePng(375, 3037), { width: 375, height: 3037, dpr: 2 }), null);
  // Not a PNG, or no size to compare with: nothing is claimed.
  assert.equal(shotTruncation(Buffer.from('a 390x700'), { width: 390, height: 30000, dpr: 2 }), null);
  assert.equal(shotTruncation(fakePng(780, 16384), { width: 0, height: 30000, dpr: 2 }), null);
  assert.equal(shotTruncation(fakePng(780, 16384), { width: 390, height: 0, dpr: 2 }), null);
});
