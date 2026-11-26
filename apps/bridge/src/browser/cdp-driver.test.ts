import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CdpConnection } from './cdp-client.ts';
import { CdpDriver } from './cdp-driver.ts';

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
