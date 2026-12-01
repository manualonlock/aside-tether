import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { BridgeConnection } from './connection.ts';

/** Browser stand-ins: rtc.ts only touches window timers, RTCPeerConnection and the bridge connection. */
class FakePc {
  static last: FakePc | null = null;
  connectionState = 'new';
  onconnectionstatechange: (() => void) | null = null;
  ontrack: unknown = null;
  localDescription = { sdp: 'answer' };
  closed = false;
  constructor() {
    FakePc.last = this;
  }
  async setRemoteDescription(): Promise<void> {}
  async createAnswer(): Promise<{ type: string; sdp: string }> {
    return { type: 'answer', sdp: 'answer' };
  }
  async setLocalDescription(): Promise<void> {}
  async addIceCandidate(): Promise<void> {}
  async getStats(): Promise<Map<string, unknown>> {
    return new Map();
  }
  close(): void {
    this.closed = true;
  }
  /** The browser's connectionState moved. */
  to(state: string): void {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }
}
const win = {
  setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
  setInterval: (fn: () => void, ms?: number) => setInterval(fn, ms),
};
Object.assign(globalThis, { window: win, RTCPeerConnection: FakePc });

const { RtcLink } = await import('./rtc.ts');

class FakeConn {
  state = 'open';
  requests: { t: string; params: unknown }[] = [];
  private listeners = new Map<string, Set<(m: unknown) => void>>();
  on(t: string, fn: (m: unknown) => void): () => void {
    if (!this.listeners.has(t)) this.listeners.set(t, new Set());
    this.listeners.get(t)!.add(fn);
    return () => this.listeners.get(t)!.delete(fn);
  }
  emit(m: { t: string }): void {
    this.listeners.get(m.t)?.forEach((fn) => fn(m));
  }
  async request(t: string, params: unknown): Promise<unknown> {
    this.requests.push({ t, params });
    return t === 'rtc.start' ? { pcId: 'pc1', sdp: 'offer' } : {};
  }
  sent(t: string): unknown[] {
    return this.requests.filter((r) => r.t === t).map((r) => r.params);
  }
}

/** A link that is live with its first picture painted: no connect or first-picture deadline is pending. */
async function liveLink(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const conn = new FakeConn();
  const video = { srcObject: null as unknown, play: async () => {} };
  const closed: string[] = [];
  const link = new RtcLink(conn as unknown as BridgeConnection, video as unknown as HTMLVideoElement, {
    onLive: () => {},
    onMark: () => {},
    onClosed: (reason) => closed.push(reason),
  });
  await link.start();
  const pc = FakePc.last!;
  pc.to('connecting');
  pc.to('connected');
  conn.emit({ t: 'rtc.state', pcId: 'pc1', state: 'live' });
  link.painted();
  t.after(() => link.stop('test over'));
  return { conn, link, pc, closed };
}

test('B-055 ICE disconnected for 2 s: the link stops and tells the bridge, which goes back to the WebSocket', async (t) => {
  const { conn, pc, closed } = await liveLink(t);
  pc.to('disconnected');
  t.mock.timers.tick(1_999);
  assert.deepEqual(closed, [], 'a short blip is not a failure yet');
  assert.deepEqual(conn.sent('rtc.stop'), []);
  t.mock.timers.tick(1);
  assert.deepEqual(closed, ['ICE disconnected']);
  assert.deepEqual(conn.sent('rtc.stop'), [{ pcId: 'pc1' }], 'the bridge resumes H.264 over the WebSocket');
  assert.equal(pc.closed, true);
  // The browser's own verdict comes much later and changes nothing.
  pc.to('failed');
  t.mock.timers.tick(60_000);
  assert.deepEqual(closed, ['ICE disconnected'], 'closed once');
  assert.equal(conn.sent('rtc.stop').length, 1);
});

test('B-055 ICE disconnected, connected again within 2 s: the link stays', async (t) => {
  const { conn, pc, closed } = await liveLink(t);
  pc.to('disconnected');
  t.mock.timers.tick(1_500);
  pc.to('connected');
  t.mock.timers.tick(60_000);
  assert.deepEqual(closed, []);
  assert.deepEqual(conn.sent('rtc.stop'), []);
  assert.equal(pc.closed, false);
  // A later blip gets its own full 2 s.
  pc.to('disconnected');
  t.mock.timers.tick(1_999);
  assert.deepEqual(closed, []);
  t.mock.timers.tick(1);
  assert.deepEqual(closed, ['ICE disconnected']);
});

test('B-055 ICE failed while disconnected: stops at once, and the 2 s timer does not fire after it', async (t) => {
  const { conn, pc, closed } = await liveLink(t);
  pc.to('disconnected');
  t.mock.timers.tick(500);
  pc.to('failed');
  assert.deepEqual(closed, ['ICE failed']);
  t.mock.timers.tick(60_000);
  assert.deepEqual(closed, ['ICE failed']);
  assert.equal(conn.sent('rtc.stop').length, 1);
});

test('B-055 the first picture does not cancel the wait on a disconnected peer', async (t) => {
  const { link, pc, closed } = await liveLink(t);
  pc.to('disconnected');
  t.mock.timers.tick(1_000);
  link.painted(); // a frame still in the jitter buffer is painted after the path went away
  t.mock.timers.tick(1_000);
  assert.deepEqual(closed, ['ICE disconnected']);
});
