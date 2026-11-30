import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { BinKind, CloseCode, encodeFrame, type ServerMessage } from '@aside-tether/protocol';

/** Browser stand-ins: connection.ts only touches window timers/events, document visibility, WebSocket and performance.now. */
let clock = 0;
const sockets: FakeSocket[] = [];
class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  binaryType = 'blob';
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
  url: string;
  constructor(url: string) {
    this.url = url;
    sockets.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  /** A half-open link never completes the close handshake: no close event until the bridge says so. */
  close(): void {
    this.readyState = FakeSocket.CLOSING;
  }
  accept(): void {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
    this.receive({ t: 'welcome', capabilities: { driver: 'repl', touch: false, dialogs: true, mobileEmulation: false, maxFps: 15, agent: true } } as ServerMessage);
  }
  receive(msg: ServerMessage): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  drop(code: number, reason = ''): void {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.({ code, reason });
  }
}
const win = Object.assign(new EventTarget(), {
  setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
  setInterval: (fn: () => void, ms?: number) => setInterval(fn, ms),
});
const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
Object.assign(globalThis, { window: win, document: doc, WebSocket: FakeSocket });
Object.defineProperty(globalThis, 'performance', { value: { now: () => clock }, configurable: true });

const { BridgeConnection, unauthorizedMessage } = await import('./connection.ts');

function connected(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  sockets.length = 0;
  clock = 1_000;
  const conn = new BridgeConnection('token', 'ws://bridge.test/ws');
  const states: string[] = [];
  conn.onState((s) => states.push(s));
  conn.connect();
  sockets[0]!.accept();
  t.after(() => conn.close());
  return { conn, states };
}

function foreground(): void {
  doc.visibilityState = 'hidden';
  doc.dispatchEvent(new Event('visibilitychange'));
  doc.visibilityState = 'visible';
  doc.dispatchEvent(new Event('visibilitychange'));
}

test('a protocol mismatch close stops reconnecting and reports an outdated page', (t) => {
  const { conn, states } = connected(t);
  sockets[0]!.drop(CloseCode.ProtocolMismatch);
  t.mock.timers.tick(120_000);
  foreground();
  win.dispatchEvent(new Event('online'));
  assert.equal(sockets.length, 1, 'no new handshake with the same protocol');
  assert.equal(conn.state, 'outdated');
  assert.equal(states.at(-1), 'outdated');
});

test('foregrounding with an OPEN socket that has been silent past the dead timeout reconnects', async (t) => {
  const { conn } = connected(t);
  const pending = conn.request('tabs.list', {});
  clock += 30_000; // nothing received while the phone slept
  foreground();
  assert.equal(sockets.length, 2, 'a fresh socket replaces the silent one');
  await assert.rejects(pending, /connection lost/);
  assert.notEqual(conn.state, 'open');
  // The abandoned socket closing late must not disturb the new one.
  sockets[0]!.drop(1006);
  sockets[1]!.accept();
  assert.equal(conn.state, 'open');
  assert.equal(sockets.length, 2);
});

test('foregrounding replaces a half-open socket the heartbeat already moved to CLOSING', async (t) => {
  const { conn } = connected(t);
  const pending = conn.request('tabs.list', {});
  for (let i = 0; i < 4; i++) {
    clock += 10_000;
    t.mock.timers.tick(10_000);
  }
  assert.equal(sockets[0]!.readyState, FakeSocket.CLOSING);
  assert.equal(conn.state, 'open');
  foreground();
  assert.equal(sockets.length, 2, 'a fresh socket replaces the CLOSING one');
  await assert.rejects(pending, /connection lost/);
  assert.notEqual(conn.state, 'open');
  // The abandoned socket closing late must not disturb the new one.
  sockets[0]!.drop(1006);
  sockets[1]!.accept();
  assert.equal(conn.state, 'open');
  assert.equal(sockets.length, 2);
});

test('coming online replaces a half-open socket the heartbeat already moved to CLOSING', async (t) => {
  const { conn } = connected(t);
  const pending = conn.request('tabs.list', {});
  for (let i = 0; i < 4; i++) {
    clock += 10_000;
    t.mock.timers.tick(10_000);
  }
  assert.equal(sockets[0]!.readyState, FakeSocket.CLOSING);
  win.dispatchEvent(new Event('online'));
  assert.equal(sockets.length, 2, 'online replaces the CLOSING socket');
  await assert.rejects(pending, /connection lost/);
  assert.notEqual(conn.state, 'open');
  sockets[0]!.drop(1006);
  sockets[1]!.accept();
  assert.equal(conn.state, 'open');
  assert.equal(sockets.length, 2);
});

test('a socket closed by the client is not replaced on foreground or online', (t) => {
  const { conn } = connected(t);
  conn.close();
  assert.equal(sockets[0]!.readyState, FakeSocket.CLOSING);
  foreground();
  win.dispatchEvent(new Event('online'));
  assert.equal(sockets.length, 1);
});

test('foregrounding with a socket that spoke recently keeps it', (t) => {
  connected(t);
  clock += 5_000;
  foreground();
  win.dispatchEvent(new Event('online'));
  assert.equal(sockets.length, 1);
});

test('a socket still waiting for welcome is not taken for a silent one', (t) => {
  const { conn } = connected(t);
  sockets[0]!.drop(1006); // network blip: retry scheduled
  clock += 60_000;
  t.mock.timers.tick(10_000);
  assert.equal(sockets.length, 2);
  sockets[1]!.readyState = FakeSocket.OPEN;
  sockets[1]!.onopen?.(); // hello sent, welcome not in yet
  foreground();
  assert.equal(sockets.length, 2);
  assert.notEqual(conn.state, 'outdated');
});

test('M7: unauthorized close records the reason and names the token source file', (t) => {
  const { conn } = connected(t);
  sockets[0]!.drop(CloseCode.Unauthorized, 'bad token; source: TETHER_TOKEN in .env');
  assert.equal(conn.state, 'unauthorized');
  assert.equal(conn.closeReason, 'bad token; source: TETHER_TOKEN in .env');
  assert.match(unauthorizedMessage(conn.closeReason), /TETHER_TOKEN.*\.env/);
  assert.match(unauthorizedMessage('bad token; source: ~/.aside-tether/token'), /~\/\.aside-tether\/token/);
  assert.match(unauthorizedMessage('bad token'), /~\/\.aside-tether\/token.*TETHER_TOKEN/);
  assert.match(unauthorizedMessage(), /~\/\.aside-tether\/token/);
});

test('M16 binary frames go by kind: pictures to onFrame, DOM batches to onDom', (t) => {
  const { conn } = connected(t);
  const got: string[] = [];
  conn.onFrame = (h) => got.push(`frame ${h.seq}`);
  conn.onDom = (h) => got.push(`dom ${h.kind} ${h.seq}`);
  const header = { codec: 1 as const, streamId: 1, viewportWidth: 390, viewportHeight: 700, flags: 0, captureTs: 0 };
  for (const [kind, seq] of [[BinKind.VideoFrame, 1], [BinKind.DomSnapshot, 2], [BinKind.DomPatch, 3], [9, 4]] as const) {
    const bytes = encodeFrame({ ...header, kind: kind as BinKind, seq }, new Uint8Array([1, 2]));
    sockets[0]!.onmessage?.({ data: bytes.buffer });
  }
  assert.deepEqual(got, ['frame 1', `dom ${BinKind.DomSnapshot} 2`, `dom ${BinKind.DomPatch} 3`], 'an unknown kind is ignored');
});
