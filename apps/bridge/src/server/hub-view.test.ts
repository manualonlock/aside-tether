import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { DialogInfo, ServerMessage, Viewport } from '@aside-tether/protocol';
import type { BrowserDriver, DriverEvents, StreamOptions } from '../browser/driver.ts';
import type { Config } from '../config.ts';
import type { ClientSession } from './client-session.ts';
import { FramePump } from './frame-pump.ts';
import { Hub } from './hub.ts';

const viewport: Viewport = { width: 390, height: 700, dpr: 2, mobile: true };
const dialog: DialogInfo = { id: 'dlg-1', type: 'confirm', message: 'Leave?', url: 'https://example.com/' };

/** Records what the hub asks of the browser. Tabs A and B exist; without a tab id the "active" tab is used. */
class FakeDriver extends EventEmitter<DriverEvents> {
  kind = 'repl' as const;
  capabilities = { driver: 'repl' as const, touch: false, dialogs: true, mobileEmulation: false, maxFps: 15, agent: true };
  starts: (string | undefined)[] = [];
  respondFails = false;
  async startStream(opts: StreamOptions): Promise<{ tabId: string }> {
    this.starts.push(opts.tabId);
    if (opts.tabId && !['A', 'B'].includes(opts.tabId)) throw new Error(`No open browser tab found for targetId ${opts.tabId}`);
    return { tabId: opts.tabId ?? 'active' };
  }
  async respondDialog(id: string): Promise<void> {
    if (this.respondFails) throw new Error('Target page, context or browser has been closed');
    this.emit('dialogClosed', id);
  }
  async stopStream(): Promise<void> {}
  closes = 0;
  async close(): Promise<void> {
    this.closes++;
  }
  setFrameDemand(): void {}
}

type Phone = ClientSession & { sent: ServerMessage[] };

/** A Hub with a ready fake driver, wired the way connectLoop wires a real one. */
function testHub(t: TestContext): { hub: Hub; driver: FakeDriver; phone: () => Phone } {
  const asideHome = mkdtempSync(join(tmpdir(), 'tether-test-hub-view-'));
  const hub = new Hub({ asideBin: join(asideHome, 'unused'), asideHome, asideProfile: null, jpegQuality: 60, maxFps: 24 } as Config, () => {});
  const driver = new FakeDriver();
  const internals = hub as unknown as { driver: BrowserDriver; driverStatus: string; wire(d: BrowserDriver): void };
  internals.wire(driver as unknown as BrowserDriver);
  internals.driver = driver as unknown as BrowserDriver;
  internals.driverStatus = 'ready';
  t.after(async () => {
    await hub.shutdown();
    rmSync(asideHome, { recursive: true, force: true });
  });
  const phone = (): Phone => {
    const sent: ServerMessage[] = [];
    const s = { authed: true, viewing: false, sent, pump: new FramePump({ send: () => {}, bufferedAmount: () => 0 }), send: (m: ServerMessage) => sent.push(m), close: () => {} };
    hub.add(s as unknown as ClientSession);
    return s as unknown as Phone;
  };
  return { hub, driver, phone };
}

const types = (p: Phone) => p.sent.map((m) => m.t);
const endStream = (hub: Hub, reason: 'tab_closed' | 'driver_lost') => (hub as unknown as { endStream(r: string): void }).endStream(reason);

test('B-033 view.start for a tab that is gone is rejected instead of attaching the active tab', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const p = phone();
  await assert.rejects(hub.handlers['view.start'](p, { tabId: 'gone', viewport }), { code: 'not_found', message: 'That tab is no longer open.' });
  assert.deepEqual(driver.starts, ['gone'], 'no second attach without a tab id');
  assert.equal(p.viewing, false);
  assert.deepEqual(types(p), [], 'no view.started for a tab the user did not pick');
});

test('B-033 a failed view.start leaves the tab that is already streamed alone', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const p = phone();
  await hub.handlers['view.start'](p, { tabId: 'A', viewport });
  await assert.rejects(hub.handlers['view.start'](p, { tabId: 'gone', viewport }), { code: 'not_found' });
  assert.deepEqual(driver.starts, ['A', 'gone']);
  assert.equal(p.viewing, true);
  assert.deepEqual(types(p), ['view.started']);
});

test('B-033 view.start without a tab id still streams the active tab (first pairing)', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const p = phone();
  const r = await hub.handlers['view.start'](p, { viewport });
  assert.equal(r.tabId, 'active');
  assert.deepEqual(driver.starts, [undefined]);
  assert.equal(p.viewing, true);
});

test('B-033 a driver error that is not "tab gone" is passed on unchanged', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const p = phone();
  driver.startStream = async () => {
    throw new Error('MCP tools/call timed out after 30000ms');
  };
  await assert.rejects(hub.handlers['view.start'](p, { tabId: 'A', viewport }), /timed out/);
  assert.equal(p.viewing, false);
});

test('B-035 picking a tab right after the streamed tab closed streams the picked tab', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const p = phone();
  await hub.handlers['view.start'](p, { tabId: 'A', viewport });
  driver.emit('streamLost', 'A');
  assert.deepEqual(p.sent.at(-1), { t: 'view.stopped', streamId: 1, reason: 'tab_closed' });
  assert.equal(p.viewing, false);

  // 40 ms later the user taps tab B in the sheet.
  const r = await hub.handlers['tabs.activate'](p, { tabId: 'B' });
  assert.deepEqual(r, { streamId: 2, tabId: 'B' });
  assert.deepEqual(driver.starts, ['A', 'B']);
  assert.equal(p.viewing, true);
  assert.deepEqual(p.sent.at(-1), { t: 'view.started', streamId: 2, tabId: 'B', viewport });
});

test('B-035 tabs.activate resumes only the phone whose stream the bridge ended', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const hidden = phone();
  await hub.handlers['view.start'](hidden, { tabId: 'A', viewport });
  await hub.onEvent(hidden, { t: 'view.stop' }); // the page went to the background by itself
  assert.deepEqual(await hub.handlers['tabs.activate'](hidden, { tabId: 'B' }), { streamId: null });
  assert.equal(hidden.viewing, false);

  // A pick of a tab that is gone does not resume anything either, and says so.
  const p = phone();
  await hub.handlers['view.start'](p, { tabId: 'A', viewport });
  driver.emit('streamLost', 'A');
  await assert.rejects(hub.handlers['tabs.activate'](p, { tabId: 'gone' }), { code: 'not_found' });
  assert.equal(p.viewing, false);
  assert.deepEqual((await hub.handlers['tabs.activate'](p, { tabId: 'B' })).tabId, 'B');
  assert.equal(p.viewing, true);
});

for (const reason of ['tab_closed', 'driver_lost'] as const) {
  test(`B-013 open dialogs are closed for every phone when the stream ends (${reason})`, async (t) => {
    const { hub, driver, phone } = testHub(t);
    const p = phone();
    await hub.handlers['view.start'](p, { tabId: 'A', viewport });
    driver.emit('dialog', dialog);
    assert.ok(hub.snapshot().some((m) => m.t === 'dialog.open'));

    endStream(hub, reason);
    assert.deepEqual(p.sent.filter((m) => m.t === 'dialog.closed'), [{ t: 'dialog.closed', dialogId: 'dlg-1' }]);
    assert.ok(!hub.snapshot().some((m) => m.t === 'dialog.open'), 'a reconnecting phone must not get the dead dialog');
  });
}

test('B-013 a dialog answered by phone A is gone for phone B, also after B reconnects', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  driver.emit('dialog', dialog);
  driver.respondFails = true; // the page went away under the dialog: the driver reports no close

  await assert.rejects(hub.onEvent(a, { t: 'dialog.respond', dialogId: 'dlg-1', accept: true }));
  assert.deepEqual(b.sent.filter((m) => m.t === 'dialog.closed'), [{ t: 'dialog.closed', dialogId: 'dlg-1' }]);
  assert.ok(!hub.snapshot().some((m) => m.t === 'dialog.open'), 'the welcome snapshot for a reconnecting phone B has no dialog');
});

test('B-013 a normally answered dialog is announced closed exactly once', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const a = phone();
  const b = phone();
  driver.emit('dialog', dialog);
  await hub.onEvent(a, { t: 'dialog.respond', dialogId: 'dlg-1', accept: false });
  assert.equal(b.sent.filter((m) => m.t === 'dialog.closed').length, 1);
  assert.ok(!hub.snapshot().some((m) => m.t === 'dialog.open'));
});

test('B-033 a cached tab that was closed on the laptop is "gone": not_found, not a raw driver error', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const p = phone();
  // What Playwright says when the REPL still holds the page object of a tab closed on the laptop.
  driver.startStream = async (opts) => {
    driver.starts.push(opts.tabId);
    throw new Error('Error: page.setViewportSize: Target page, context or browser has been closed');
  };
  await assert.rejects(hub.handlers['view.start'](p, { tabId: 'cached', viewport }), { code: 'not_found', message: 'That tab is no longer open.' });
  assert.deepEqual(driver.starts, ['cached'], 'no attach of another tab');
  assert.equal(p.viewing, false);
});

test('B-018 a cached tab closed outside the REPL session is "gone": not_found, and the view of the other tab stays', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const p = phone();
  await hub.handlers['view.start'](p, { tabId: 'A', viewport });
  // What the REPL says for the page handle of a tab another session (or the page itself) closed.
  driver.startStream = async (opts) => {
    driver.starts.push(opts.tabId);
    throw new Error('Error: page.setViewportSize: Session with given id not found.');
  };
  const gone = { code: 'not_found', message: 'That tab is no longer open.' };
  await assert.rejects(hub.handlers['tabs.activate'](p, { tabId: 'cached' }), gone);
  assert.equal(p.viewing, true, 'tab A is still viewed');
  assert.ok(!p.sent.some((m) => m.t === 'view.stopped'), 'the stream of tab A was not ended');
  await assert.rejects(hub.handlers['view.start'](p, { tabId: 'cached', viewport }), gone);
});

/** A driver whose attaches finish when the test says so, in any order. */
function deferStarts(driver: FakeDriver): Map<string, { resolve(): void; reject(e: Error): void }> {
  const held = new Map<string, { resolve(): void; reject(e: Error): void }>();
  driver.startStream = (opts) =>
    new Promise((resolve, reject) => held.set(opts.tabId!, { resolve: () => resolve({ tabId: opts.tabId! }), reject }));
  return held;
}
const gone = () => new Error('No open browser tab found for targetId gone');
const big: Viewport = { width: 820, height: 1100, dpr: 2, mobile: true };

test('B-033 overlapping starts: a failed start does not undo the viewport and viewing state of the one that succeeds', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const held = deferStarts(driver);
  const p = phone();
  const a = hub.handlers['view.start'](p, { tabId: 'gone', viewport });
  const b = hub.handlers['view.start'](p, { tabId: 'B', viewport: big });
  held.get('gone')!.reject(gone());
  await assert.rejects(a, { code: 'not_found' });
  held.get('B')!.resolve();
  assert.deepEqual(await b, { streamId: 1, tabId: 'B' });
  assert.equal(p.viewing, true, 'the phone that started B is watching');
  assert.deepEqual(p.sent, [{ t: 'view.started', streamId: 1, tabId: 'B', viewport: big }]);
});

test('B-033 overlapping starts of two phones: the announced viewport is the one of the start that succeeded', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const held = deferStarts(driver);
  const one = phone();
  const two = phone();
  const a = hub.handlers['view.start'](one, { tabId: 'gone', viewport });
  const b = hub.handlers['view.start'](two, { tabId: 'B', viewport: big });
  held.get('B')!.resolve();
  await b;
  held.get('gone')!.reject(gone());
  await assert.rejects(a, { code: 'not_found' });
  assert.equal(one.viewing, false);
  assert.equal(two.viewing, true);
  assert.deepEqual(two.sent, [{ t: 'view.started', streamId: 1, tabId: 'B', viewport: big }]);
  // A later tab switch reuses the hub's viewport: it must still be B's, not the failed start's snapshot.
  driver.startStream = async (opts) => ({ tabId: opts.tabId! });
  await hub.handlers['tabs.activate'](two, { tabId: 'A' });
  assert.deepEqual(two.sent.at(-1), { t: 'view.started', streamId: 2, tabId: 'A', viewport: big });
});

test('B-033 a phone that stops while its view.start is still attaching stays stopped', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const held = deferStarts(driver);
  const ops: string[] = [];
  driver.stopStream = async () => void ops.push('stopStream');
  const p = phone();
  const start = hub.handlers['view.start'](p, { tabId: 'A', viewport });
  await hub.onEvent(p, { t: 'view.stop' }); // the page went to the background
  ops.push('attached');
  held.get('A')!.resolve();
  await start;
  assert.equal(p.viewing, false, 'the hidden phone gets no frames');
  assert.deepEqual(types(p), ['view.stopped'], 'no view.started after the stop');
  assert.equal(ops.at(-1), 'stopStream', 'the tab that was attached for nobody is not left streaming');

  // Visible again: the next start counts.
  driver.startStream = async (opts) => ({ tabId: opts.tabId! });
  await hub.handlers['view.start'](p, { tabId: 'A', viewport });
  assert.equal(p.viewing, true);
  assert.equal(p.sent.at(-1)?.t, 'view.started');

  // A phone whose socket closed while its tab was attaching is not counted as a viewer either.
  await hub.onEvent(p, { t: 'view.stop' });
  const gonePhone = phone();
  const heldAgain = deferStarts(driver);
  const late = hub.handlers['view.start'](gonePhone, { tabId: 'B', viewport });
  hub.remove(gonePhone);
  ops.push('attached');
  heldAgain.get('B')!.resolve();
  await late;
  assert.equal(gonePhone.viewing, false);
  assert.equal(ops.at(-1), 'stopStream');
});

test('B-033 a stop during a pending view.start: other phones keep the shared stream, a start sent after the stop counts', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const other = phone();
  await hub.handlers['view.start'](other, { tabId: 'A', viewport });
  const held = deferStarts(driver);
  let stops = 0;
  driver.stopStream = async () => void stops++;

  const p = phone();
  const start = hub.handlers['view.start'](p, { tabId: 'B', viewport: big });
  await hub.onEvent(p, { t: 'view.stop' });
  held.get('B')!.resolve();
  await start;
  assert.equal(p.viewing, false);
  assert.equal(stops, 0, 'the other phone is still watching');
  assert.deepEqual(other.sent.at(-1), { t: 'view.started', streamId: 2, tabId: 'B', viewport: big }, 'it is told where the shared stream went');

  // Hidden and visible again before the first attach answered: the phone asked again, so it watches.
  const first = hub.handlers['view.start'](p, { tabId: 'A', viewport });
  await hub.onEvent(p, { t: 'view.stop' });
  const second = hub.handlers['view.start'](p, { tabId: 'B', viewport });
  held.get('A')!.resolve();
  held.get('B')!.resolve();
  await Promise.all([first, second]);
  assert.equal(p.viewing, true);
  assert.deepEqual(p.sent.at(-1), { t: 'view.started', streamId: 4, tabId: 'B', viewport });
});

test('B-005 shutdown with a viewing phone closes the driver once (its close does the page cleanup) and resolves', async (t) => {
  const { hub, driver, phone } = testHub(t);
  const p = phone();
  await hub.handlers['view.start'](p, { tabId: 'A', viewport });
  await hub.shutdown();
  assert.equal(driver.closes, 1);
});
