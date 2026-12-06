import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import { PROTOCOL_VERSION, type ServerMessage } from '@aside-tether/protocol';
import WebSocket, { WebSocketServer } from 'ws';
import { ClientSession } from './client-session.ts';
import type { Hub } from './hub.ts';

/** A socket whose peer answers nothing by itself: the test decides when a pong or a message arrives. */
class FakeWebSocket extends EventEmitter {
  readyState = 1; // WebSocket.OPEN
  bufferedAmount = 0;
  sent: ServerMessage[] = [];
  pings = 0;
  terminated = 0;
  send(data: string | Uint8Array): void {
    if (typeof data === 'string') this.sent.push(JSON.parse(data) as ServerMessage);
  }
  ping(): void {
    this.pings++;
  }
  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }
  terminate(): void {
    this.terminated++;
    this.close();
  }
  say(msg: object): void {
    this.emit('message', Buffer.from(JSON.stringify(msg)), false);
  }
}

const fakeHub = (removed: ClientSession[]): Hub =>
  ({
    cfg: { token: 'test-token' },
    capabilities: {},
    handlers: {},
    add: () => {},
    remove: (s: ClientSession) => removed.push(s),
    snapshot: () => [],
    onClientAuthed: () => {},
    onEvent: async () => {},
  }) as unknown as Hub;

function connect(t: TestContext, livenessMs?: number): { ws: FakeWebSocket; session: ClientSession; removed: ClientSession[] } {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const removed: ClientSession[] = [];
  const hub = fakeHub(removed);
  const ws = new FakeWebSocket();
  const session = livenessMs === undefined ? new ClientSession(ws as unknown as WebSocket, hub, null) : new ClientSession(ws as unknown as WebSocket, hub, null, livenessMs);
  t.after(() => ws.close());
  ws.say({ t: 'hello', protocol: PROTOCOL_VERSION, token: 'test-token', clientVersion: 'test' });
  assert.equal(session.authed, true);
  return { ws, session, removed };
}

test('B-039 a phone that vanished (no pong, no message) is terminated within two ticks and leaves the hub', (t) => {
  const { ws, session, removed } = connect(t);

  t.mock.timers.tick(19_999);
  assert.equal(ws.pings, 0);
  t.mock.timers.tick(1);
  assert.equal(ws.pings, 1, 'the bridge pings every 20 s');
  assert.equal(ws.terminated, 0, 'the hello counted as traffic');

  t.mock.timers.tick(20_000);
  assert.equal(ws.terminated, 1, 'nothing came back for a whole tick: the socket is destroyed, not closed politely');
  assert.deepEqual(removed, [session], 'the close path hands the session to hub.remove');

  t.mock.timers.tick(60_000);
  assert.equal(ws.pings, 1, 'no ping on a dead socket');
  assert.equal(ws.terminated, 1);
});

test('B-039 a phone that answers the pings is kept, even when it sends nothing else', (t) => {
  const { ws, removed } = connect(t);
  for (let i = 1; i <= 30; i++) {
    t.mock.timers.tick(20_000);
    assert.equal(ws.pings, i);
    ws.emit('pong', Buffer.alloc(0));
  }
  assert.equal(ws.terminated, 0);
  assert.deepEqual(removed, []);
});

test('B-039 a phone whose pongs are late but whose messages arrive is kept', (t) => {
  const { ws, removed } = connect(t);
  for (let i = 1; i <= 30; i++) {
    t.mock.timers.tick(20_000);
    ws.say({ t: 'ping', ts: i });
  }
  assert.equal(ws.pings, 30);
  assert.equal(ws.terminated, 0);
  assert.deepEqual(removed, []);
  assert.equal(ws.sent.filter((m) => m.t === 'pong').length, 30, 'the app-level ping is still answered');
});

test('B-039 the liveness timer stops when the socket closes', (t) => {
  const { ws, session, removed } = connect(t);
  t.mock.timers.tick(20_000);
  assert.equal(ws.pings, 1);
  ws.emit('pong', Buffer.alloc(0));

  ws.close();
  assert.deepEqual(removed, [session]);
  t.mock.timers.tick(120_000);
  assert.equal(ws.pings, 1, 'no ping after close');
  assert.equal(ws.terminated, 0, 'and no terminate');
  assert.deepEqual(removed, [session], 'hub.remove ran once');
});

test('B-039 the liveness interval can be injected', (t) => {
  const { ws, removed } = connect(t, 50);
  t.mock.timers.tick(50);
  assert.equal(ws.pings, 1);
  t.mock.timers.tick(50);
  assert.equal(ws.terminated, 1);
  assert.equal(removed.length, 1);
});

test('B-039 a socket that is closing is not pinged, and is destroyed when it stays silent', (t) => {
  const { ws, removed } = connect(t);
  ws.readyState = 2; // WebSocket.CLOSING: close frame sent, the peer never answered
  t.mock.timers.tick(20_000);
  assert.equal(ws.pings, 0);
  t.mock.timers.tick(20_000);
  assert.equal(ws.terminated, 1);
  assert.equal(removed.length, 1);
});

test('B-039 real sockets: a client that never pongs is dropped, one that pongs stays', { timeout: 10_000 }, async (t) => {
  const removed: ClientSession[] = [];
  const hub = fakeHub(removed);
  const sessions: ClientSession[] = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  wss.on('connection', (ws) => sessions.push(new ClientSession(ws, hub, null, 250)));
  await new Promise((r) => wss.once('listening', r));
  const url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}`;
  const open = async (autoPong: boolean): Promise<WebSocket> => {
    const ws = new WebSocket(url, { autoPong });
    ws.on('error', () => {});
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ t: 'hello', protocol: PROTOCOL_VERSION, token: 'test-token', clientVersion: 'test' }));
    return ws;
  };
  const alive = await open(true);
  const ghost = await open(false);
  t.after(() => {
    alive.terminate();
    ghost.terminate();
    wss.close();
  });
  let pings = 0;
  alive.on('ping', () => pings++);

  const code = await new Promise<number>((r) => ghost.once('close', r));
  assert.equal(code, 1006, 'destroyed without a close handshake');

  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(removed.length, 1, 'only the silent one left the hub');
  assert.equal(removed[0], sessions[1]);
  assert.ok(pings >= 3, `the live client keeps being pinged (${pings})`);
  assert.equal(alive.readyState, WebSocket.OPEN);
});

/** Collects unhandled rejections for the test (a listener also keeps Node from exiting on one). */
function watchRejections(t: TestContext): unknown[] {
  const seen: unknown[] = [];
  const onRejection = (e: unknown) => seen.push(e);
  process.on('unhandledRejection', onRejection);
  t.after(() => process.off('unhandledRejection', onRejection));
  return seen;
}

const settle = () => new Promise((r) => setImmediate(r));

test('B-033 a ping whose ts cannot become a number gets pong ts 0 and kills nothing', async (t) => {
  const rejections = watchRejections(t);
  const { ws } = connect(t);
  const other = new FakeWebSocket();
  new ClientSession(other as unknown as WebSocket, fakeHub([]), null);
  t.after(() => other.close());
  other.say({ t: 'hello', protocol: PROTOCOL_VERSION, token: 'test-token', clientVersion: 'test' });
  for (const ts of ['{"toString":1}', '{"valueOf":1,"toString":1}', 'null', '"bad"', '[]', '1e999', '{}']) {
    ws.sent = [];
    ws.emit('message', Buffer.from(`{"t":"ping","ts":${ts}}`), false);
    await settle();
    assert.deepEqual(ws.sent.map((m) => m.t === 'pong' && m.ts), [0], `ping ts ${ts}`);
  }
  ws.sent = [];
  ws.say({ t: 'ping' });
  await settle();
  assert.deepEqual(ws.sent.map((m) => m.t === 'pong' && m.ts), [0], 'ping without ts');
  ws.sent = [];
  ws.say({ t: 'ping', ts: 42.5 });
  ws.say({ t: 'ping', ts: 0 });
  await settle();
  assert.deepEqual(ws.sent.map((m) => m.t === 'pong' && m.ts), [42.5, 0], 'valid timestamps are echoed');
  assert.equal(ws.readyState, 1, 'the socket stays open');
  assert.equal(other.readyState, 1, 'another phone stays connected');
  assert.deepEqual(rejections, [], 'no unhandled rejection (it would end the bridge)');
});

test('B-033 a request handler that throws or rejects anything, even values that cannot be printed, answers an error with its id', async (t) => {
  const rejections = watchRejections(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const unprintable = Object.create(null) as object;
  const hub = {
    ...fakeHub([]),
    handlers: {
      'tabs.list': () => {
        throw new Error('sync boom');
      },
      'tabs.activate': async () => {
        throw new Error('async boom');
      },
      'tabs.close': () => {
        throw unprintable;
      },
      'tabs.create': async () => {
        throw { message: { toString: 1 } };
      },
    },
  } as unknown as Hub;
  const ws = new FakeWebSocket();
  new ClientSession(ws as unknown as WebSocket, hub, null);
  t.after(() => ws.close());
  ws.say({ t: 'hello', protocol: PROTOCOL_VERSION, token: 'test-token', clientVersion: 'test' });
  ws.sent = [];
  ws.say({ t: 'tabs.list', id: 'a' });
  ws.say({ t: 'tabs.activate', id: 'b', tabId: 'x' });
  ws.say({ t: 'tabs.close', id: 'c', tabId: 'x' });
  ws.say({ t: 'tabs.create', id: 'd' });
  await settle();
  await settle();
  const replies = Object.fromEntries(ws.sent.map((m) => (m.t === 'result' ? [m.id, m.ok ? 'ok' : m.error.code] : ['?', m.t])));
  assert.deepEqual(replies, { a: 'internal', b: 'internal', c: 'internal', d: 'internal' });
  assert.equal(ws.readyState, 1, 'the socket stays open');
  assert.deepEqual(rejections, [], 'no unhandled rejection (it would end the bridge)');
});

test('B-033 a failure outside the request catch (here building the hello snapshot) is logged, not fatal', async (t) => {
  const rejections = watchRejections(t);
  const errors = t.mock.method(console, 'error', () => {});
  t.mock.timers.enable({ apis: ['setInterval'] });
  const hub = {
    ...fakeHub([]),
    snapshot: () => {
      throw new TypeError('Cannot convert object to primitive value');
    },
  } as unknown as Hub;
  const ws = new FakeWebSocket();
  new ClientSession(ws as unknown as WebSocket, hub, null);
  t.after(() => ws.close());
  ws.say({ t: 'hello', protocol: PROTOCOL_VERSION, token: 'test-token', clientVersion: 'test' });
  await settle();
  assert.deepEqual(rejections, [], 'no unhandled rejection (it would end the bridge)');
  assert.match(String(errors.mock.calls[0]?.arguments[0]), /message handling failed: Cannot convert/);
});

test('B-033 a thrown value whose message getter throws ends in an error reply or a log line, never an unhandled rejection', async (t) => {
  const rejections = watchRejections(t);
  const errors = t.mock.method(console, 'error', () => {});
  t.mock.timers.enable({ apis: ['setInterval'] });
  const nasty = () =>
    Object.defineProperty({}, 'message', {
      get() {
        throw new Error('getter boom');
      },
    });
  const hub = {
    ...fakeHub([]),
    handlers: {
      'tabs.list': () => {
        throw nasty();
      },
    },
    snapshot: () => {
      throw nasty();
    },
  } as unknown as Hub;
  const ws = new FakeWebSocket();
  new ClientSession(ws as unknown as WebSocket, hub, null);
  t.after(() => ws.close());
  ws.say({ t: 'hello', protocol: PROTOCOL_VERSION, token: 'test-token', clientVersion: 'test' });
  await settle();
  await settle();
  assert.match(String(errors.mock.calls[0]?.arguments[0]), /message handling failed/, 'the snapshot failure is logged');
  assert.deepEqual(rejections, [], 'no unhandled rejection from the fallback (it would end the bridge)');
});

test('P-fps the H.264 window of a phone grows with its ack round trip toward the configured max fps', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000_000 });
  const window = (maxFps: number | undefined) => {
    const hub = { ...fakeHub([]), cfg: { token: 'test-token', ...(maxFps === undefined ? {} : { maxFps }) } } as unknown as Hub;
    const ws = new FakeWebSocket();
    const session = new ClientSession(ws as unknown as WebSocket, hub, null);
    t.after(() => ws.close());
    const { pump } = session;
    assert.equal(pump.maxInFlight, 2, 'JPEG');
    pump.setKeyed(true);
    pump.reset(1);
    assert.equal(pump.maxInFlight, 3, 'H.264 before any ack');
    pump.offer(1, 1, new Uint8Array([1]), true);
    t.mock.timers.tick(100);
    pump.ack(1, 1);
    const keyed = pump.maxInFlight;
    pump.setKeyed(false);
    assert.equal(pump.maxInFlight, 2, 'the JPEG window does not change');
    assert.equal(session.domPump.maxInFlight, 4, 'the DOM window does not change');
    return keyed;
  };
  assert.equal(window(60), 7, '60 fps at 100 ms: ceil(6) + 1');
  assert.equal(window(24), 4, '24 fps at 100 ms: ceil(2.4) + 1');
  assert.equal(window(undefined), 7, 'unknown max fps: 60');
});
