import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Viewport } from '@beside/protocol';
import type { CdpConnection } from './cdp-client.ts';
import { CdpDriver } from './cdp-driver.ts';

const viewport: Viewport = { width: 390, height: 700, dpr: 2, mobile: true };
const start = { viewport, quality: 60, maxFps: 15 };

/** CDP-shaped fake: tabs T1 and T2 exist; attaching anything else fails the way Chromium does. */
function cdpDriver() {
  const calls: { method: string; sessionId?: string }[] = [];
  const fake = {
    async send(method: string, params: { targetId?: string } = {}, sessionId?: string) {
      calls.push({ method, sessionId });
      if (method === 'Target.attachToTarget') {
        if (!['T1', 'T2'].includes(params.targetId!)) throw new Error('CDP Target.attachToTarget: No target with given id found');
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
  for (const targetId of ['T1', 'T2']) internals.targets.set(targetId, { targetId, type: 'page', title: targetId, url: 'https://example.com/', attached: false });
  const frame = (sessionId: string) =>
    internals.onEvent('Page.screencastFrame', { data: 'AAAA', sessionId: 1, metadata: { deviceWidth: 390, deviceHeight: 700 } }, sessionId);
  const openDialog = (sessionId: string) =>
    internals.onEvent('Page.javascriptDialogOpening', { type: 'confirm', message: 'Leave?', url: 'https://example.com/' }, sessionId);
  return { driver, calls, frame, openDialog, event: internals.onEvent.bind(driver) };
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
