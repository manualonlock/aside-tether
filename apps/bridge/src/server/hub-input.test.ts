import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Codec, type ClientEvent } from '@aside-tether/protocol';
import type { BrowserDriver, DriverInput, RawFrame, StreamOptions } from '../browser/driver.ts';
import type { Config } from '../config.ts';
import type { ClientSession } from './client-session.ts';
import { FramePump } from './frame-pump.ts';
import { Hub } from './hub.ts';

const viewport = { width: 390, height: 700, dpr: 2, mobile: true };
const inputsFor = (streamId: number): ClientEvent[] => [
  { t: 'input.text', streamId, text: 'hello' },
  { t: 'input.key', streamId, key: 'Enter' },
  { t: 'input.touch', streamId, phase: 'start', points: [{ id: 1, x: 0.5, y: 0.5 }] },
  { t: 'input.scroll', streamId, x: 0.5, y: 0.5, dx: 0, dy: 0.1 },
];

async function setup() {
  const hub = new Hub({ asideBin: '/unused', asideHome: '/unused', asideProfile: null, jpegQuality: 60, maxFps: 24 } as Config, () => {});
  const client = {
    viewing: false,
    pump: new FramePump({ send: () => {}, bufferedAmount: () => 0 }),
    send: () => {},
  } as unknown as ClientSession;
  const delivered: DriverInput[] = [];
  const driver = {
    kind: 'repl',
    startStream: async ({ tabId }: StreamOptions) => ({ tabId: tabId! }),
    setFrameDemand: () => {},
    input: async (event: DriverInput) => void delivered.push(event),
    stopStream: async () => {},
    updateViewport: async () => {},
  };
  const internal = hub as unknown as { driver: BrowserDriver; onFrame: (frame: RawFrame) => void };
  internal.driver = driver as unknown as BrowserDriver;
  hub.add(client);
  const frame = () => internal.onFrame({ data: Buffer.alloc(0), codec: Codec.Jpeg, viewport, ts: Date.now() });
  const { streamId } = await hub.handlers['view.start'](client, { tabId: 'left', viewport });
  frame();
  const send = async (events: ClientEvent[]) => {
    for (const msg of events) await hub.onEvent(client, msg);
  };
  return { hub, client, driver, delivered, frame, streamId, send };
}

test('drops every input during attach and waits for a frame of the new stream', async () => {
  const { hub, client, driver, delivered, frame, streamId, send } = await setup();
  const attach = Promise.withResolvers<{ tabId: string }>();
  driver.startStream = () => attach.promise;
  const switching = hub.handlers['tabs.activate'](client, { tabId: 'right' });

  await send(inputsFor(streamId));
  assert.equal(delivered.length, 0, 'old-stream input must be dropped while attach is pending');

  attach.resolve({ tabId: 'right' });
  const { streamId: next } = await switching;
  assert.notEqual(next, null);
  await send(inputsFor(next!));
  assert.equal(delivered.length, 0, 'input must wait for the first new frame');
  frame();
  await send(inputsFor(next!));
  assert.deepEqual(delivered.map((event) => event.type), ['text', 'key', 'touch', 'scroll']);
});

test('routes keyboard input only to the current painted stream', async () => {
  const { hub, client, delivered, frame, streamId, send } = await setup();
  const { streamId: next } = await hub.handlers['view.start'](client, { tabId: 'right', viewport });
  frame();
  await send([
    ...inputsFor(streamId),
    { t: 'input.text', text: 'unbound' },
    { t: 'input.key', key: 'Enter' },
  ]);
  assert.equal(delivered.length, 0, 'retired and unbound input must be dropped');
  await send(inputsFor(next));
  assert.deepEqual(delivered.map((event) => event.type), ['text', 'key', 'touch', 'scroll']);
  await hub.onEvent(client, { t: 'view.stop' });
  await send(inputsFor(next));
  assert.equal(delivered.length, 4, 'a stopped viewer must not send input');
});

test('keeps keyboard input across a same-tab resize but not across a tab switch', async () => {
  const { hub, client, driver, delivered, frame, streamId, send } = await setup();
  const types = () => delivered.splice(0).map((event) => event.type);
  const resize = Promise.withResolvers<void>();
  driver.updateViewport = () => resize.promise;
  const resizing = hub.onEvent(client, { t: 'view.resize', viewport: { ...viewport, height: 600 } });
  await send(inputsFor(streamId));
  assert.deepEqual(types(), ['text', 'key'], 'the phone keyboard resizing the stage must not drop typing');

  resize.resolve();
  await resizing;
  const resized = (streamId + 1) & 0xffff;
  await send(inputsFor(streamId));
  assert.deepEqual(types(), ['text', 'key'], 'touch waits for the resized frame, keyboard does not');
  frame();
  await send([...inputsFor(streamId), ...inputsFor(resized)]);
  assert.deepEqual(types(), ['text', 'key', 'text', 'key', 'touch', 'scroll']);

  const { streamId: switched } = await hub.handlers['tabs.activate'](client, { tabId: 'right' });
  frame();
  await send([...inputsFor(streamId), ...inputsFor(resized)]);
  assert.deepEqual(types(), [], 'input bound to the previous tab must be dropped');
  await send(inputsFor(switched!));
  assert.deepEqual(types(), ['text', 'key', 'touch', 'scroll']);
});

test('keeps touch paused until overlapping viewport changes finish', async () => {
  const { hub, client, driver, delivered, frame, streamId, send } = await setup();
  const types = () => delivered.splice(0).map((event) => event.type);
  const resize = Promise.withResolvers<void>();
  driver.updateViewport = () => resize.promise;
  const resizing = hub.onEvent(client, { t: 'view.resize', viewport: { ...viewport, height: 600 } });
  await send(inputsFor(streamId).slice(2));
  assert.deepEqual(types(), []);

  const { streamId: next } = await hub.handlers['view.start'](client, { tabId: 'right', viewport });
  frame();
  await send([...inputsFor(streamId), ...inputsFor(next)]);
  assert.deepEqual(types(), ['text', 'key'], 'an earlier viewport operation still pauses touch; the old tab gets nothing');
  resize.resolve();
  await resizing;
  frame();
  await send(inputsFor((next + 1) & 0xffff));
  assert.deepEqual(types(), ['text', 'key', 'touch', 'scroll']);
});

test('B-035 a malformed input.scroll is dropped and never stops later scrolls', async () => {
  const { hub, delivered, streamId, send } = await setup();
  const scrolls = () => delivered.filter((e) => e.type === 'scroll').map((e) => (e.type === 'scroll' ? [e.dx, e.dy] : []));
  // 0.1 * 700 = 70 px; a fraction is carried between messages.
  await send([{ t: 'input.scroll', streamId, x: 0.5, y: 0.5, dx: 0, dy: 0.1 }]);
  const bad = [{ dy: undefined }, { dy: null }, { dy: 'x' }, { dy: 1e308 }, { dx: { toString: 1 } }, { dx: Number.NaN }, { x: 'left' }];
  for (const patch of bad) {
    await send([{ t: 'input.scroll', streamId, x: 0.5, y: 0.5, dx: 0, dy: 0.1, ...patch } as unknown as ClientEvent]);
  }
  assert.deepEqual(scrolls(), [[0, 70]], 'nothing malformed reaches the driver');
  await send([
    { t: 'input.scroll', streamId, x: 0.5, y: 0.5, dx: 0, dy: 0.1 },
    { t: 'input.scroll', streamId, x: 0.5, y: 0.5, dx: 0.1, dy: 0 },
  ]);
  assert.deepEqual(scrolls(), [[0, 70], [0, 70], [39, 0]], 'later scrolls on both axes still arrive');

  const other = { viewing: false, pump: new FramePump({ send: () => {}, bufferedAmount: () => 0 }), send: () => {} } as unknown as ClientSession;
  hub.add(other);
  other.viewing = true;
  await hub.onEvent(other, { t: 'input.scroll', streamId, x: 0.5, y: 0.5, dx: 0, dy: -0.1 });
  assert.deepEqual(scrolls().at(-1), [0, -70], "another phone's scroll arrives too");
});
