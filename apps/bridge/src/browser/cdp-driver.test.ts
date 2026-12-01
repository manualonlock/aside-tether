import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ServerMessage, Viewport } from '@aside-tether/protocol';
import type { Config } from '../config.ts';
import type { ClientSession } from '../server/client-session.ts';
import { FramePump } from '../server/frame-pump.ts';
import { Hub } from '../server/hub.ts';
import { CdpConnection } from './cdp-client.ts';
import { CdpDriver } from './cdp-driver.ts';
import type { BrowserDriver } from './driver.ts';

const viewport: Viewport = { width: 390, height: 700, dpr: 2, mobile: true };
const start = { viewport, quality: 60, maxFps: 15 };

/** CDP-shaped fake: tabs T1, T2 and T3 exist; attaching anything else fails the way Chromium does. */
function cdpDriver() {
  const calls: { method: string; sessionId?: string }[] = [];
  /** `<method> <session or target id>` -> a call the test finishes by hand. */
  const gates = new Map<string, { gate: Promise<void>; arrive(): void }>();
  const fake = {
    async send(method: string, params: { targetId?: string; sessionId?: string } = {}, sessionId?: string) {
      calls.push({ method, sessionId });
      const g = gates.get(`${method} ${params.sessionId ?? params.targetId ?? sessionId}`);
      if (g) {
        g.arrive();
        await g.gate;
      }
      if (method === 'Target.attachToTarget') {
        if (!['T1', 'T2', 'T3'].includes(params.targetId!)) throw new Error('CDP Target.attachToTarget: No target with given id found');
        return { sessionId: `S-${params.targetId}` };
      }
      if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ url: 'https://example.com/', title: 'Example' }] };
      return {};
    },
    close() {},
  };
  const driver = new CdpDriver({ cdpUrl: 'http://127.0.0.1:1', maxFps: 30 });
  const internals = driver as unknown as {
    cdp: CdpConnection;
    targets: Map<string, object>;
    onEvent(method: string, params: unknown, sessionId?: string): void;
  };
  internals.cdp = fake as unknown as CdpConnection;
  for (const targetId of ['T1', 'T2', 'T3']) internals.targets.set(targetId, { targetId, type: 'page', title: targetId, url: 'https://example.com/', attached: false });
  const frame = (sessionId: string) =>
    internals.onEvent('Page.screencastFrame', { data: 'AAAA', sessionId: 1, metadata: { deviceWidth: 390, deviceHeight: 700 } }, sessionId);
  const openDialog = (sessionId: string) =>
    internals.onEvent('Page.javascriptDialogOpening', { type: 'confirm', message: 'Leave?', url: 'https://example.com/' }, sessionId);
  /** Hold the matching CDP call until `release()`; `reached` resolves when the driver made it. */
  const holdCall = (key: string) => {
    let release!: () => void;
    let arrive!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const reached = new Promise<void>((r) => (arrive = r));
    gates.set(key, { gate, arrive });
    return { reached, release };
  };
  return { driver, calls, frame, openDialog, holdCall, event: internals.onEvent.bind(driver) };
}

test('cancels active touches before starting a new viewport on the same CDP tab', async () => {
  const viewport = { width: 390, height: 700, dpr: 2, mobile: true };
  const driver = new CdpDriver({ cdpUrl: 'unused', maxFps: 24 });
  const commands: { method: string; params: object; sessionId: string }[] = [];
  const cdp = {
    send: async (method: string, params: object, sessionId: string) => void commands.push({ method, params, sessionId }),
  } as unknown as CdpConnection;
  Object.assign(driver, { cdp, session: { targetId: 'tab', sessionId: 'session', viewport, quality: 60, maxFps: 24 } });

  await driver.input({ type: 'touch', phase: 'start', points: [{ id: 1, x: 100, y: 100 }] });
  await driver.updateViewport({ ...viewport, width: 700, height: 390 });
  assert.deepEqual(commands[1], {
    method: 'Input.dispatchTouchEvent',
    params: { type: 'touchCancel', touchPoints: [] },
    sessionId: 'session',
  });

  await driver.input({ type: 'touch', phase: 'start', points: [{ id: 2, x: 200, y: 200 }] });
  assert.deepEqual(commands.at(-1)?.params, {
    type: 'touchStart',
    touchPoints: [{ id: 2, x: 200, y: 200, radiusX: 4, radiusY: 4, force: 1 }],
  });
});

test('keeps the first new CDP frame until the hub opens the new stream', async () => {
  const viewport = { width: 390, height: 700, dpr: 2, mobile: true };
  const driver = new CdpDriver({ cdpUrl: 'unused', maxFps: 24 });
  const frames: string[] = [];
  driver.on('frame', (frame) => frames.push(frame.data.toString()));
  const onEvent = (driver as unknown as { onEvent(method: string, params: object, sessionId: string): void }).onEvent.bind(driver);
  const cdp = {
    async send(method: string) {
      if (method === 'Page.startScreencast') {
        onEvent('Page.screencastFrame', {
          sessionId: 1,
          data: Buffer.from('new view').toString('base64'),
          metadata: { deviceWidth: 700, deviceHeight: 390 },
        }, 'session');
        driver.setFrameDemand(true);
      }
    },
  } as unknown as CdpConnection;
  Object.assign(driver, { cdp, session: { targetId: 'tab', sessionId: 'session', viewport, quality: 60, maxFps: 24 } });

  await driver.updateViewport({ ...viewport, width: 700, height: 390 });
  assert.equal(frames.length, 0, 'the new frame must not get the retiring hub stream ID');
  driver.setFrameDemand(true);
  assert.deepEqual(frames, ['new view']);
});

test('releases the held CDP frame once the stream is open even without frame demand', async () => {
  const viewport = { width: 390, height: 700, dpr: 2, mobile: true };
  const driver = new CdpDriver({ cdpUrl: 'unused', maxFps: 24 });
  const frames: string[] = [];
  driver.on('frame', (frame) => frames.push(frame.data.toString()));
  const onEvent = (driver as unknown as { onEvent(method: string, params: object, sessionId: string): void }).onEvent.bind(driver);
  const screencastFrame = (data: string) =>
    onEvent('Page.screencastFrame', { sessionId: 1, data: Buffer.from(data).toString('base64'), metadata: { deviceWidth: 700, deviceHeight: 390 } }, 'session');
  const cdp = {
    async send(method: string) {
      if (method === 'Page.startScreencast') screencastFrame('first');
    },
  } as unknown as CdpConnection;
  Object.assign(driver, { cdp, session: { targetId: 'tab', sessionId: 'session', viewport, quality: 60, maxFps: 24 } });

  await driver.updateViewport({ ...viewport, width: 700, height: 390 });
  assert.deepEqual(frames, []);
  // The hub opened the stream while every viewer's socket was still backed up.
  driver.setFrameDemand(false);
  screencastFrame('second');
  assert.deepEqual(frames, ['first'], 'the next frame keeps maxFps (24: about 42 ms apart)');
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(frames, ['first', 'second'], 'frames must keep reaching the hub, which drops per viewer');
});

test('B-033 CDP: a start for a target that is gone leaves the running stream attached', async () => {
  const { driver, calls, frame } = cdpDriver();
  let frames = 0;
  driver.on('frame', () => frames++);
  await driver.startStream({ ...start, tabId: 'T1' });
  driver.setFrameDemand(true); // the hub opened the stream: the driver holds the first frame until then
  calls.length = 0;

  await assert.rejects(driver.startStream({ ...start, tabId: 'gone' }), /No target with given id/);
  assert.deepEqual(calls.map((c) => c.method), ['Target.attachToTarget'], 'T1 was not stopped or detached for a tab that does not exist');

  // The hub and the phone still treat T1 as live: its frames and input must keep flowing.
  frame('S-T1');
  assert.equal(frames, 1);
  calls.length = 0;
  await driver.input({ type: 'text', text: 'x' });
  assert.deepEqual(calls, [{ method: 'Input.insertText', sessionId: 'S-T1' }]);
});

test('B-033 CDP: a plain switch still moves the stream to the new target', async () => {
  const { driver, calls, frame } = cdpDriver();
  let frames = 0;
  driver.on('frame', () => frames++);
  await driver.startStream({ ...start, tabId: 'T1' });
  assert.deepEqual(await driver.startStream({ ...start, tabId: 'T2' }), { tabId: 'T2' });
  driver.setFrameDemand(true); // the hub opened the stream: the driver holds the first frame until then
  assert.ok(calls.some((c) => c.method === 'Target.detachFromTarget'), 'the old session is detached once the new one is attached');
  frame('S-T1');
  assert.equal(frames, 0, 'a late frame of the old session is dropped');
  frame('S-T2');
  assert.equal(frames, 1);
});

test('B-013 CDP: a dialog of a detached session is closed and never answered into the dead session', async () => {
  const { driver, calls, openDialog, event } = cdpDriver();
  const opened: string[] = [];
  const closed: string[] = [];
  driver.on('dialog', (d) => opened.push(d.id));
  driver.on('dialogClosed', (id) => closed.push(id));

  await driver.startStream({ ...start, tabId: 'T1' });
  openDialog('S-T1');
  await driver.startStream({ ...start, tabId: 'T2' }); // plain switch: T1's session is detached
  assert.deepEqual(closed, opened, 'the dialog cannot be answered any more: it is announced closed');
  calls.length = 0;
  await driver.respondDialog(opened[0]!, true);
  assert.deepEqual(calls, [], 'nothing is sent to the detached session');

  // The same when the browser detaches the session by itself (tab crashed / closed on the laptop).
  openDialog('S-T2');
  event('Target.detachedFromTarget', { sessionId: 'S-T2' });
  assert.deepEqual(closed, opened);
  // A dialog of the attached session stays answerable.
  await driver.startStream({ ...start, tabId: 'T1' });
  openDialog('S-T1');
  calls.length = 0;
  await driver.respondDialog(opened[2]!, false);
  assert.deepEqual(calls, [{ method: 'Page.handleJavaScriptDialog', sessionId: 'S-T1' }]);
});

test('B-039 CDP: two tab picks that overlap: the later pick is the stream and the last view.started', async (t) => {
  const { driver, calls, frame, holdCall } = cdpDriver();
  const asideHome = mkdtempSync(join(tmpdir(), 'tether-test-cdp-'));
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
  let frames = 0;
  driver.on('frame', () => frames++);
  const startedTabs = () => sent.flatMap((m) => (m.t === 'view.started' ? [m.tabId] : []));

  await hub.handlers['view.start'](phone, { tabId: 'T1', viewport });
  // The user picks T2; Chromium is slow to let go of T1 after T2 is attached.
  const teardown = holdCall('Target.detachFromTarget S-T1');
  const older = hub.handlers['tabs.activate'](phone, { tabId: 'T2' });
  await teardown.reached;
  // The user picks T3 meanwhile; then T1's teardown finishes.
  const later = hub.handlers['tabs.activate'](phone, { tabId: 'T3' });
  await new Promise((r) => setTimeout(r, 20));
  teardown.release();
  await Promise.all([older, later]);

  assert.equal(startedTabs().at(-1), 'T3', 'the last view.started names the tab picked last');
  assert.equal(calls.filter((c) => c.method === 'Page.startScreencast').at(-1)?.sessionId, 'S-T3', 'the screencast that runs is the one of T3');
  frame('S-T2');
  assert.equal(frames, 0, 'frames of the older pick are not the stream');
  frame('S-T3');
  assert.equal(frames, 1);
  calls.length = 0;
  await driver.input({ type: 'text', text: 'x' });
  assert.deepEqual(calls, [{ method: 'Input.insertText', sessionId: 'S-T3' }], 'input goes to T3');
});

type ScriptedCall = { method: string; params: { targetId?: string; sessionId?: string }; sessionId?: string };

/**
 * CDP-shaped fake with scripted failures: tabs A and B exist (sessions S-A, S-B). `reject` fails a
 * call with its message, `wait` holds one until its promise settles (never: a renderer blocked by a
 * dialog). Driver events are recorded as `<name>:<args>`.
 */
function scriptedCdp(cfg: { reject?: (c: ScriptedCall) => string | null; wait?: (c: ScriptedCall) => Promise<unknown> | null; urls?: Record<string, string> } = {}) {
  const calls: ScriptedCall[] = [];
  const events: string[] = [];
  const fake = {
    async send(method: string, params: ScriptedCall['params'] = {}, sessionId?: string) {
      const call = { method, params, sessionId };
      calls.push(call);
      const failure = cfg.reject?.(call);
      if (failure) throw new Error(failure);
      await cfg.wait?.(call);
      if (method === 'Target.attachToTarget') return { sessionId: `S-${params.targetId}` };
      if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ url: 'https://example.com/', title: 'Example' }] };
      if (method === 'Page.captureScreenshot') return { data: '' };
      return {};
    },
    close() {},
  };
  const driver = new CdpDriver({ cdpUrl: 'http://127.0.0.1:1', maxFps: 30 });
  const internals = driver as unknown as {
    cdp: CdpConnection;
    targets: Map<string, object>;
    onEvent(method: string, params: unknown, sessionId?: string): void;
  };
  internals.cdp = fake as unknown as CdpConnection;
  for (const targetId of ['A', 'B']) internals.targets.set(targetId, { targetId, type: 'page', title: targetId, url: cfg.urls?.[targetId] ?? 'https://example.com/', attached: false });
  for (const name of ['streamLost', 'stalled', 'down', 'dialog', 'dialogClosed'] as const) driver.on(name, (...args: unknown[]) => void events.push(`${name}:${args.join(',')}`));
  let frames = 0;
  driver.on('frame', () => frames++);
  const event = internals.onEvent.bind(driver);
  const frame = (sessionId: string) => event('Page.screencastFrame', { data: 'AAAA', sessionId: 1, metadata: { deviceWidth: 390, deviceHeight: 700 } }, sessionId);
  const sent = (method: string, sessionId?: string) => calls.filter((c) => c.method === method && (sessionId === undefined || c.sessionId === sessionId)).length;
  const detached = (sessionId: string) => calls.some((c) => c.method === 'Target.detachFromTarget' && c.params.sessionId === sessionId);
  /** Let the driver's queued work (promise chains) run. */
  const settle = () => new Promise<void>((r) => setImmediate(r));
  return { driver, calls, events, event, frame, frames: () => frames, sent, detached, settle };
}

test('B-060 CDP: a new session that cannot be set up is detached and the running stream is not touched', async () => {
  const { driver, calls, events, frame, frames, sent, detached } = scriptedCdp({
    reject: (c) => (c.method === 'Page.enable' && c.sessionId === 'S-B' ? 'CDP Page.enable timed out after 15000ms' : null),
  });
  await driver.startStream({ ...start, tabId: 'A' });
  driver.setFrameDemand(true);
  calls.length = 0;

  await assert.rejects(driver.startStream({ ...start, tabId: 'B' }), /Page\.enable timed out/);
  assert.equal(detached('S-B'), true, 'the session that was just attached is not left behind');
  assert.equal(detached('S-A'), false, 'the running stream keeps its session');
  assert.equal(sent('Page.stopScreencast', 'S-A'), 0, 'the running screencast is not stopped');
  assert.deepEqual(events, [], 'the hub still has A as the stream: nothing is announced lost');

  frame('S-A');
  assert.equal(frames(), 1, 'frames of A keep flowing');
  calls.length = 0;
  await driver.input({ type: 'text', text: 'x' });
  assert.deepEqual(calls.map((c) => `${c.method} ${c.sessionId}`), ['Input.insertText S-A'], 'input goes to the tab the phone sees');
});

for (const failing of ['Target.activateTarget', 'Page.startScreencast']) {
  test(`B-060 CDP: a switch that fails at ${failing} ends the stream instead of leaving it half switched`, async () => {
    const { driver, calls, events, frame, frames, detached } = scriptedCdp({
      reject: (c) => (c.method === failing && (c.sessionId === 'S-B' || c.params.targetId === 'B') ? `CDP ${failing}: failed` : null),
    });
    await driver.startStream({ ...start, tabId: 'A' });
    driver.setFrameDemand(true);
    calls.length = 0;

    await assert.rejects(driver.startStream({ ...start, tabId: 'B' }), /failed/);
    assert.equal(detached('S-A'), true, 'A was already stopped when the call failed');
    assert.equal(detached('S-B'), true, 'the session of the tab that did not start is detached');
    assert.deepEqual(events, ['streamLost:A'], 'the hub is told its stream ended (the phone must not keep a frozen frame of A)');

    frame('S-B');
    frame('S-A');
    assert.equal(frames(), 0, 'no frame of either tab is the stream');
    calls.length = 0;
    await driver.input({ type: 'text', text: 'x' });
    assert.deepEqual(calls, [], 'input is not sent to a tab the phone does not see');

    // The driver is usable: the next pick starts a stream as usual.
    assert.deepEqual(await driver.startStream({ ...start, tabId: 'A' }), { tabId: 'A' });
  });
}

test('B-060 CDP: a first start that fails leaves no session attached and announces no lost stream', async () => {
  const { driver, calls, events, detached } = scriptedCdp({
    reject: (c) => (c.method === 'Page.startScreencast' ? 'CDP Page.startScreencast: failed' : null),
  });
  await assert.rejects(driver.startStream({ ...start, tabId: 'B' }), /failed/);
  assert.equal(detached('S-B'), true);
  assert.deepEqual(events, [], 'there was no stream to lose');
  calls.length = 0;
  await driver.input({ type: 'text', text: 'x' });
  assert.deepEqual(calls, []);
});

for (const failing of ['Target.setDiscoverTargets', 'Target.getTargets']) {
  test(`B-061 CDP: connect() closes the socket it opened when ${failing} fails`, async (t) => {
    let closed = 0;
    const link = {
      on() {},
      send: async (method: string) => {
        if (method === failing) throw new Error(`CDP ${failing} timed out after 15000ms`);
        return { targetInfos: [] };
      },
      close: () => void closed++,
    };
    const statics = CdpConnection as unknown as { connect(url: string): Promise<unknown> };
    const realConnect = statics.connect;
    statics.connect = async () => link;
    t.after(() => void (statics.connect = realConnect));

    const driver = new CdpDriver({ cdpUrl: 'http://127.0.0.1:1', maxFps: 30 });
    await assert.rejects(driver.connect(), /timed out/);
    assert.equal(closed, 1, 'the hub retries with a new driver: this socket would stay open for good');
    assert.equal((driver as unknown as { cdp: unknown }).cdp, null);
  });
}

test('B-061 CDP: connect() that succeeds keeps its socket open', async (t) => {
  let closed = 0;
  const link = { on() {}, send: async () => ({ targetInfos: [{ targetId: 'T1', type: 'page', title: 'T1', url: 'https://example.com/', attached: false }] }), close: () => void closed++ };
  const statics = CdpConnection as unknown as { connect(url: string): Promise<unknown> };
  const realConnect = statics.connect;
  statics.connect = async () => link;
  t.after(() => void (statics.connect = realConnect));

  const driver = new CdpDriver({ cdpUrl: 'http://127.0.0.1:1', maxFps: 30 });
  await driver.connect();
  assert.equal(closed, 0);
  assert.deepEqual((await driver.listTabs()).map((tab) => tab.id), ['T1']);
});

test('B-062 CDP: a URL change of the streamed tab restarts its screencast, and the frames keep flowing', async () => {
  const { driver, calls, event, frame, frames, sent, settle } = scriptedCdp();
  await driver.startStream({ ...start, tabId: 'A' });
  driver.setFrameDemand(true);
  assert.equal(sent('Page.startScreencast', 'S-A'), 1);

  // Only the title changed: the same document, the screencast is left alone.
  event('Target.targetInfoChanged', { targetInfo: { targetId: 'A', type: 'page', title: 'Loaded', url: 'https://example.com/', attached: true } });
  // Another tab navigated: not the stream.
  event('Target.targetInfoChanged', { targetInfo: { targetId: 'B', type: 'page', title: 'B', url: 'https://example.com/other', attached: false } });
  await settle();
  assert.equal(sent('Page.startScreencast'), 1);

  // A cross-document navigation: Chromium may never send another frame of the old screencast.
  calls.length = 0;
  event('Target.targetInfoChanged', { targetInfo: { targetId: 'A', type: 'page', title: 'Next', url: 'https://example.org/next', attached: true } });
  await settle();
  assert.deepEqual(
    calls.filter((c) => /Screencast$/.test(c.method)).map((c) => `${c.method} ${c.sessionId}`),
    ['Page.stopScreencast S-A', 'Page.startScreencast S-A'],
  );
  // The stream is the same one for the hub: no frame waits for a new view.started.
  frame('S-A');
  assert.equal(frames(), 1);
});

test('B-062 CDP: a screencast that is silent for 2 s is restarted, one that sends frames is not', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const { driver, frame, sent, settle } = scriptedCdp();
  await driver.startStream({ ...start, tabId: 'A' });
  driver.setFrameDemand(true);

  // Frames keep coming: no restart.
  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(500);
    frame('S-A');
  }
  await settle();
  assert.equal(sent('Page.startScreencast', 'S-A'), 1);

  // Silence (the freeze after many cross-document navigations): restarted within 2.6 s.
  t.mock.timers.tick(2600);
  await settle();
  assert.equal(sent('Page.startScreencast', 'S-A'), 2);

  // Still silent: again, but at most every 2 s.
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(sent('Page.startScreencast', 'S-A'), 2);
  t.mock.timers.tick(1600);
  await settle();
  assert.equal(sent('Page.startScreencast', 'S-A'), 3);

  // No stream: nothing is restarted.
  await driver.stopStream();
  const before = sent('Page.startScreencast');
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(sent('Page.startScreencast'), before);
});

/** A fake whose Page.startScreencast on S-A gets no answer once `hang()` was called; `held` settles them. */
function hangingCast() {
  let hanging = false;
  const held: Array<{ answer: () => void; timeOut: () => void }> = [];
  const cdp = scriptedCdp({
    wait: (c) =>
      hanging && c.method === 'Page.startScreencast' && c.sessionId === 'S-A'
        ? new Promise<void>((answer, reject) => held.push({ answer, timeOut: () => reject(new Error('CDP Page.startScreencast timed out')) }))
        : null,
  });
  return { ...cdp, held, hang: () => void (hanging = true) };
}

test('B-062 CDP: a restart that hangs is the only one: the silence watchdog queues no more, and the next tab pick waits for that one alone', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const { driver, sent, settle, held, hang } = hangingCast();
  await driver.startStream({ ...start, tabId: 'A' });
  driver.setFrameDemand(true);
  hang();

  // A renderer that crashed or sits behind a dialog: no frame, and the restart gets no answer for 20 s.
  for (let i = 0; i < 40; i++) {
    t.mock.timers.tick(500);
    await settle();
  }
  assert.equal(held.length, 1, 'one restart is under way');

  // The user picks another tab meanwhile: it waits for the restart that hangs.
  const pick = driver.startStream({ ...start, tabId: 'B' });
  await settle();
  assert.equal(sent('Target.attachToTarget'), 1, 'the pick has not started yet');

  // The client's timeout ends that call: the pick is next, no other restart stands before it.
  held[0]!.timeOut();
  await settle();
  assert.equal(held.length, 1, 'no second restart was queued ahead of the pick');
  assert.equal(sent('Target.attachToTarget'), 2, 'the pick runs as soon as the one restart is over');
  assert.deepEqual(await pick, { tabId: 'B' });
  assert.equal(sent('Page.startScreencast', 'S-B'), 1);
});

test('B-062 CDP: after a restart that hung the watchdog waits 2 s before the next one', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const { driver, settle, held, hang } = hangingCast();
  await driver.startStream({ ...start, tabId: 'A' });
  driver.setFrameDemand(true);
  hang();

  for (let i = 0; i < 40; i++) {
    t.mock.timers.tick(500);
    await settle();
  }
  assert.equal(held.length, 1);
  held[0]!.timeOut();
  await settle();

  // Still silent: the next restart comes, but not back to back with the one that just ended.
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(500);
    await settle();
  }
  assert.equal(held.length, 1, 'no restart within 2 s of the last one');
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(held.length, 2, 'the watchdog tries again');
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(held.length, 2, 'and again only one at a time');
});

test('B-062 CDP: URL changes during a restart get one more restart after it, however many there were', async () => {
  const { driver, event, sent, settle, held, hang } = hangingCast();
  await driver.startStream({ ...start, tabId: 'A' });
  driver.setFrameDemand(true);
  hang();
  const navigate = (n: number) => event('Target.targetInfoChanged', { targetInfo: { targetId: 'A', type: 'page', title: 'Next', url: `https://example.org/${n}`, attached: true } });

  // A redirect chain: the first hop starts a restart, the next hops arrive while it is under way.
  navigate(1);
  await settle();
  assert.equal(held.length, 1);
  navigate(2);
  navigate(3);
  await settle();
  assert.equal(held.length, 1, 'nothing runs next to the restart under way');

  // The restart under way may have reached the document that is gone: one more for the last one.
  held[0]!.answer();
  await settle();
  assert.equal(held.length, 2, 'the later hops get a restart of their own');
  held[1]!.answer();
  await settle();
  assert.equal(held.length, 2, 'one, not one per hop');
  assert.equal(sent('Page.startScreencast', 'S-A'), 3);
});

test('B-062 CDP: a restart never cuts into a same-tab screenshot that stopped the screencast', async () => {
  let release!: () => void;
  const shooting = new Promise<void>((r) => (release = r));
  const { driver, calls, event, sent, settle } = scriptedCdp({ wait: (c) => (c.method === 'Page.captureScreenshot' ? shooting : null) });
  await driver.startStream({ ...start, tabId: 'A' });
  driver.setFrameDemand(true);
  calls.length = 0;

  const shot = driver.captureScreenshot({ viewport: 'desktop' });
  await settle();
  assert.equal(sent('Page.captureScreenshot'), 1, 'the capture is under way at the desktop size');
  event('Target.targetInfoChanged', { targetInfo: { targetId: 'A', type: 'page', title: 'Next', url: 'https://example.org/next', attached: true } });
  await settle();
  assert.equal(sent('Page.startScreencast'), 0, 'frames at the desktop size must not reach the phone stream');

  release();
  await shot;
  assert.equal(sent('Page.startScreencast', 'S-A'), 1, 'the screenshot starts the screencast again itself');
});

test('B-062 CDP: a crashed renderer of the streamed tab is reported once as a tab that is not drawing', async () => {
  const { driver, events, event, frame } = scriptedCdp();
  await driver.startStream({ ...start, tabId: 'A' });
  driver.setFrameDemand(true);

  event('Target.targetCrashed', { targetId: 'B', status: 'crashed', errorCode: 11 });
  event('Inspector.targetCrashed', {}, 'S-B');
  assert.deepEqual(events, [], 'another tab is not the stream');

  // Chromium sends both for one crash; the session stays attached, so nothing else would say it.
  event('Target.targetCrashed', { targetId: 'A', status: 'crashed', errorCode: 11 });
  event('Inspector.targetCrashed', {}, 'S-A');
  assert.deepEqual(events, ['stalled:A,false']);

  // Reloaded and drawing again; a later crash is a new one.
  frame('S-A');
  event('Inspector.targetCrashed', {}, 'S-A');
  assert.deepEqual(events, ['stalled:A,false', 'stalled:A,false']);
});

test('B-063 CDP: a tab that was loaded with the desktop UA is reloaded once when its stream switches the mobile UA on', async () => {
  const { driver, calls, sent } = scriptedCdp({ urls: { A: 'https://www.google.com/search?q=cats' } });
  await driver.startStream({ ...start, tabId: 'A' });
  assert.equal(sent('Emulation.setUserAgentOverride', 'S-A'), 1);
  assert.equal(sent('Page.reload', 'S-A'), 1, 'the page stays desktop until its next navigation otherwise');
  const order = calls.map((c) => c.method);
  assert.ok(order.indexOf('Emulation.setUserAgentOverride') < order.indexOf('Page.reload'), 'the reload carries the mobile UA');

  // The same tab again (resize, rotate): it is already mobile, never reloaded under the user.
  await driver.startStream({ ...start, viewport: { ...viewport, width: 700, height: 390 }, tabId: 'A' });
  await driver.updateViewport(viewport);
  assert.equal(sent('Page.reload'), 1);
});

test('B-063 CDP: a tab that needs no mobile UA, or a desktop-mode stream, is not reloaded', async () => {
  const plain = scriptedCdp();
  await plain.driver.startStream({ ...start, tabId: 'A' });
  assert.equal(plain.sent('Page.reload'), 0);

  const desktop = scriptedCdp({ urls: { A: 'https://www.google.com/search?q=cats' } });
  await desktop.driver.startStream({ ...start, viewport: { width: 1440, height: 900, dpr: 1, mobile: false, desktop: true }, tabId: 'A' });
  assert.equal(desktop.sent('Emulation.setUserAgentOverride'), 0);
  assert.equal(desktop.sent('Page.reload'), 0);
});

for (const shotViewport of ['desktop', 'phone'] as const) {
  test(`B-064 CDP: a ${shotViewport} screenshot of the streamed tab is refused at once while a dialog is open`, async () => {
    // A renderer blocked by a modal dialog answers neither of these (the real client gives up after 15 s each).
    const { driver, calls, event } = scriptedCdp({ wait: (c) => (c.method === 'Runtime.evaluate' || c.method === 'Page.captureScreenshot' ? new Promise(() => {}) : null) });
    await driver.startStream({ ...start, tabId: 'A' });
    event('Page.javascriptDialogOpening', { type: 'alert', message: 'hi', url: 'https://example.com/' }, 'S-A');
    calls.length = 0;

    const outcome = await Promise.race([
      driver.captureScreenshot({ viewport: shotViewport }).then(() => 'resolved', (e: Error) => `rejected: ${e.message}`),
      new Promise<string>((r) => setTimeout(() => r('still pending after 300 ms'), 300)),
    ]);
    assert.equal(outcome, 'rejected: Cannot take a screenshot while a browser dialog is open', 'the same answer as the REPL driver');
    assert.deepEqual(calls, [], 'the screencast and the emulation of the stream are not touched');
  });
}

test('B-064 CDP: once the dialog is closed the screenshot is taken again', async () => {
  const { driver, event, sent } = scriptedCdp();
  await driver.startStream({ ...start, tabId: 'A' });
  event('Page.javascriptDialogOpening', { type: 'alert', message: 'hi', url: 'https://example.com/' }, 'S-A');
  await assert.rejects(driver.captureScreenshot({ viewport: 'phone' }), /dialog is open/);
  // A dialog on the streamed tab does not block a screenshot of another tab.
  assert.equal((await driver.captureScreenshot({ viewport: 'phone', targetId: 'B' })).tabId, 'B');
  event('Page.javascriptDialogClosed', {}, 'S-A');
  assert.equal((await driver.captureScreenshot({ viewport: 'phone' })).tabId, 'A');
  assert.equal(sent('Page.captureScreenshot'), 2);
});
