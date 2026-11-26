import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import type { ServerMessage } from '@beside/protocol';
import { fakeRepl, viewport, waitFor } from '../browser/fake-repl-testkit.ts';
import { loadConfig } from '../config.ts';
import type { ClientSession } from './client-session.ts';
import { FramePump } from './frame-pump.ts';
import { Hub } from './hub.ts';

function setup(t: TestContext, ackTimeoutMs = 2000) {
  const fake = fakeRepl();
  const messages: ServerMessage[] = [];
  const frames: number[] = [];
  const logs: string[] = [];
  const pump = new FramePump({ send: () => frames.push(Date.now()), bufferedAmount: () => 0 }, { ackTimeoutMs });
  const hub = new Hub(loadConfig({
    BESIDE_DRIVER: 'repl', BESIDE_ASIDE_BIN: fake.asideBin, BESIDE_ASIDE_HOME: fake.dir,
    BESIDE_TOKEN: 'test-token', BESIDE_PORT: '18850',
  }), (message) => logs.push(message));
  const session = { authed: true, viewing: false, pump, send: (message: ServerMessage) => messages.push(message), close: () => {} } as unknown as ClientSession;
  hub.add(session);
  t.after(async () => {
    await hub.shutdown();
    fake.cleanup();
  });
  const statuses = () => messages.filter((message) => message.t === 'driver.state').map((message) => message.status);
  return { fake, hub, session, frames, logs, messages, statuses };
}

test('publishes down and reconnects when the REPL dies during the first tab list', { timeout: 4500 }, async (t) => {
  const { fake, hub, statuses } = setup(t);
  fake.command('exit-on-list');
  hub.start();
  await waitFor(t, () => statuses().includes('down'), 'clients should see down during the first list, before retry backoff');
  assert.deepEqual(statuses(), ['connecting', 'ready', 'down']);
  await waitFor(t, () => statuses().filter((status) => status === 'ready').length === 2, 'hub should reconnect after initial-list death', 2500);
});

test('publishes down immediately when a ready driver dies', { timeout: 3000 }, async (t) => {
  const { fake, hub, session, logs, messages, statuses } = setup(t);
  hub.start();
  await waitFor(t, () => messages.some((message) => message.t === 'tabs.state'), 'initial tab list should complete');
  fake.command('exit-on-list');
  await assert.rejects(hub.handlers['tabs.list'](session, {}));
  await waitFor(t, () => logs.some((line) => line.startsWith('driver down:')), 'hub should observe the lost REPL');
  assert.equal(statuses().at(-1), 'down');
  await assert.rejects(hub.handlers['tabs.list'](session, {}), /browser driver is down/);
});

test('resumes pull capture after two missed ACKs without a new view request', { timeout: 3000 }, async (t) => {
  const ackTimeoutMs = 200;
  const { hub, session, frames, statuses } = setup(t, ackTimeoutMs);
  hub.start();
  await waitFor(t, () => statuses().at(-1) === 'ready', 'driver should be ready');
  await hub.handlers['view.start'](session, { tabId: 'a', viewport });
  await waitFor(t, () => frames.length >= 2, 'first two frames should arrive');
  assert.equal(frames.length, 2);
  await waitFor(t, () => frames.length >= 3, 'capture should resume at ACK expiry', ackTimeoutMs + 100);
  assert.ok(frames[2]! - frames[1]! >= ackTimeoutMs);
  await hub.onEvent(session, { t: 'view.stop' });
  const sent = frames.length;
  await setTimeout(ackTimeoutMs + 50);
  assert.equal(frames.length, sent);
});
