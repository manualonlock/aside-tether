import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ServerMessage, TabInfo } from '@aside-tether/protocol';
import type { BrowserDriver, DriverEvents } from '../browser/driver.ts';
import type { Config } from '../config.ts';
import type { ClientSession } from './client-session.ts';
import { FramePump } from './frame-pump.ts';
import { Hub } from './hub.ts';

/** Tabs A, B and C exist; closing one removes it. Like the REPL driver, it never pushes `tabs` on close. */
class FakeDriver extends EventEmitter<DriverEvents> {
  kind = 'repl' as const;
  capabilities = { driver: 'repl' as const, touch: false, dialogs: true, mobileEmulation: false, maxFps: 15, agent: true };
  tabs: TabInfo[] = ['A', 'B', 'C'].map((id) => ({ id, title: id, url: `https://${id.toLowerCase()}.test/`, active: id === 'A' }));
  async listTabs(): Promise<TabInfo[]> {
    return this.tabs.map((t) => ({ ...t }));
  }
  async closeTab(tabId: string): Promise<void> {
    this.tabs = this.tabs.filter((t) => t.id !== tabId);
  }
  async stopStream(): Promise<void> {}
  async close(): Promise<void> {}
  setFrameDemand(): void {}
}

function testHub(t: TestContext) {
  const asideHome = mkdtempSync(join(tmpdir(), 'tether-test-hub-tabs-'));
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
  const sent: ServerMessage[] = [];
  const s = { authed: true, viewing: false, sent, pump: new FramePump({ send: () => {}, bufferedAmount: () => 0 }), send: (m: ServerMessage) => sent.push(m), close: () => {} };
  hub.add(s as unknown as ClientSession);
  return { hub, driver, session: s as unknown as ClientSession, sent };
}

test('tabs.close pushes a fresh tabs.state before it resolves, without the closed tab', async (t) => {
  const { hub, session, sent } = testHub(t);
  sent.length = 0;
  await hub.handlers['tabs.close'](session, { tabId: 'B' });
  const states = sent.filter((m): m is Extract<ServerMessage, { t: 'tabs.state' }> => m.t === 'tabs.state');
  assert.equal(states.length, 1, 'one tabs.state push right after the close');
  assert.deepEqual(states[0]!.tabs.map((tab) => tab.id), ['A', 'C']);
  // A phone that connects later gets the same list in its snapshot.
  const snap = hub.snapshot().find((m): m is Extract<ServerMessage, { t: 'tabs.state' }> => m.t === 'tabs.state');
  assert.deepEqual(snap?.tabs.map((tab) => tab.id), ['A', 'C']);
});

test('tabs.close still succeeds when the follow-up tab list fails', async (t) => {
  const { hub, driver, session, sent } = testHub(t);
  driver.listTabs = async () => {
    throw new Error('List tabs timed out');
  };
  sent.length = 0;
  assert.deepEqual(await hub.handlers['tabs.close'](session, { tabId: 'B' }), {});
  assert.equal(sent.filter((m) => m.t === 'tabs.state').length, 0);
});
