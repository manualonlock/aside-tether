import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { BinKind, CloseCode, MAX_CLIENT_MESSAGE_BYTES, encodeFrame, type ServerMessage } from '@aside-tether/protocol';
import { createSender, settleSend, type Composer } from '../state/chat.ts';
import { KEYBOARD_TEXT_CHUNK, chunkText, sendKeyboardText } from '../viewport/keyboard-text.ts';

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

/** connect() called, the first socket not answered yet. */
function dialing(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  sockets.length = 0;
  clock = 1_000;
  const conn = new BridgeConnection('token', 'ws://bridge.test/ws');
  const states: string[] = [];
  conn.onState((s) => states.push(s));
  conn.connect();
  t.after(() => conn.close());
  return { conn, states };
}

function connected(t: TestContext) {
  const c = dialing(t);
  sockets[0]!.accept();
  return c;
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

/** Fake time passes with no message from the bridge; the heartbeat ticks every 10 s. */
function silence(t: TestContext, ms: number): void {
  for (let i = 0; i < ms / 10_000; i++) {
    clock += 10_000;
    t.mock.timers.tick(10_000);
  }
}

test('B-022 the heartbeat gives up a silent bridge itself: reconnecting within the pong deadline, new socket', async (t) => {
  const { conn, states } = connected(t);
  const pending = conn.request('tabs.list', {});
  silence(t, 30_000); // never a pong, never a close event
  assert.equal(conn.state, 'reconnecting', 'left "open" without waiting for the close handshake');
  assert.equal(states.at(-1), 'reconnecting');
  await assert.rejects(pending, /connection lost/);
  assert.equal(sockets[0]!.readyState, FakeSocket.CLOSING, 'the dead socket is closed best-effort');
  assert.equal(sockets.length, 1, 'the replacement waits for the backoff');
  t.mock.timers.tick(1_000);
  assert.equal(sockets.length, 2, 'a new socket is attempted');
  assert.equal(conn.state, 'reconnecting');
  sockets[1]!.accept();
  assert.equal(conn.state, 'open');
  assert.equal(sockets.length, 2);
});

test('B-022 a bridge that answers pings stays open on its one socket', (t) => {
  const { conn, states } = connected(t);
  for (let i = 0; i < 12; i++) {
    clock += 10_000;
    t.mock.timers.tick(10_000);
    const ping = JSON.parse(sockets[0]!.sent.at(-1)!) as { t: string; ts: number };
    assert.equal(ping.t, 'ping');
    sockets[0]!.receive({ t: 'pong', ts: ping.ts } as ServerMessage);
  }
  assert.equal(conn.state, 'open');
  assert.equal(sockets.length, 1);
  assert.deepEqual(states, ['connecting', 'open']);
});

test('B-022 a late message or close from the socket the heartbeat gave up changes nothing', (t) => {
  const { conn, states } = connected(t);
  silence(t, 30_000);
  assert.equal(conn.state, 'reconnecting');
  const dead = sockets[0]!;
  // Before the replacement exists: the frozen bridge wakes up and talks on the old socket.
  dead.receive({ t: 'welcome', capabilities: conn.capabilities! } as ServerMessage);
  dead.receive({ t: 'pong', ts: clock } as ServerMessage);
  assert.equal(conn.state, 'reconnecting', 'a detached socket cannot reopen the connection');
  t.mock.timers.tick(1_000);
  assert.equal(sockets.length, 2);
  sockets[1]!.accept();
  const before = states.length;
  dead.receive({ t: 'pong', ts: clock } as ServerMessage);
  dead.drop(CloseCode.Unauthorized, 'late');
  assert.equal(conn.state, 'open', 'the late close does not disturb the new socket');
  assert.equal(conn.closeReason, '');
  assert.equal(states.length, before);
  t.mock.timers.tick(60_000);
  assert.equal(sockets.length, 2, 'and schedules no further socket');
});

test('B-022 a closed connection is not reopened by its heartbeat', (t) => {
  const { conn } = connected(t);
  conn.close(); // half-open: the close event never comes, the ping timer is still running
  silence(t, 40_000);
  t.mock.timers.tick(10_000);
  assert.equal(sockets.length, 1);
  assert.equal(conn.state, 'closed');
});

test('foregrounding after the heartbeat gave up a half-open socket keeps the one replacement', async (t) => {
  const { conn } = connected(t);
  const pending = conn.request('tabs.list', {});
  silence(t, 40_000);
  assert.equal(sockets[0]!.readyState, FakeSocket.CLOSING);
  assert.equal(conn.state, 'reconnecting');
  assert.equal(sockets.length, 2, 'the heartbeat already replaced the silent socket');
  await assert.rejects(pending, /connection lost/);
  foreground();
  assert.equal(sockets.length, 2, 'foreground adds no second replacement');
  // The abandoned socket closing late must not disturb the new one.
  sockets[0]!.drop(1006);
  sockets[1]!.accept();
  assert.equal(conn.state, 'open');
  assert.equal(sockets.length, 2);
});

test('coming online after the heartbeat gave up a half-open socket keeps the one replacement', async (t) => {
  const { conn } = connected(t);
  const pending = conn.request('tabs.list', {});
  silence(t, 40_000);
  assert.equal(sockets[0]!.readyState, FakeSocket.CLOSING);
  assert.equal(conn.state, 'reconnecting');
  assert.equal(sockets.length, 2, 'the heartbeat already replaced the silent socket');
  await assert.rejects(pending, /connection lost/);
  win.dispatchEvent(new Event('online'));
  assert.equal(sockets.length, 2, 'online adds no second replacement');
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

test('unauthorized close records the reason and suggests getting a new pairing link', (t) => {
  const { conn } = connected(t);
  sockets[0]!.drop(CloseCode.Unauthorized, 'bad token; source: TETHER_TOKEN in .env');
  assert.equal(conn.state, 'unauthorized');
  assert.equal(conn.closeReason, 'bad token; source: TETHER_TOKEN in .env');
  const hint = unauthorizedMessage();
  assert.match(hint, /aside-tether pair/);
  assert.doesNotMatch(hint, /npm run pair|\.env|TETHER_TOKEN/);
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

const utf8 = (s: string) => new TextEncoder().encode(s).length;
const sentOf = (t: string) => sockets[0]!.sent.filter((f) => f.includes(`"t":"${t}"`));

test('B-029 a request over the bridge message limit is refused here: nothing sent, socket stays open', async (t) => {
  const { conn, states } = connected(t);
  const other = conn.request('tabs.list', {});
  const big = conn.request('agent.run', { prompt: 'x'.repeat(300 * 1024) });
  assert.equal(sentOf('agent.run').length, 0, 'the oversize message must not reach the socket (the bridge would close it with 1009)');
  await assert.rejects(big, { message: 'Too long to send (301 KB, max 256 KB)' });
  assert.equal(conn.state, 'open');
  assert.equal(sockets.length, 1, 'no reconnect');
  assert.deepEqual(states, ['connecting', 'open']);
  // A request already in flight is not disturbed, and the next one goes out on the same socket.
  sockets[0]!.receive({ t: 'result', id: JSON.parse(sentOf('tabs.list')[0]!).id, ok: true, data: { tabs: [] } } as unknown as ServerMessage);
  assert.deepEqual(await other, { tabs: [] });
  void conn.request('agent.run', { prompt: 'short' }).catch(() => {});
  assert.equal(sentOf('agent.run').length, 1);
});

test('B-029 the limit counts UTF-8 bytes, not characters', async (t) => {
  const { conn } = connected(t);
  const prompt = 'я'.repeat(140 * 1024); // 140 K characters, 280 KB on the wire
  assert.ok(prompt.length < MAX_CLIENT_MESSAGE_BYTES);
  const big = conn.request('agent.steer', { sessionId: 'S', prompt });
  assert.equal(sentOf('agent.steer').length, 0);
  await assert.rejects(big, /^Error: Too long to send \(281 KB, max 256 KB\)$/);
  assert.equal(conn.state, 'open');
});

test('B-029 a message of exactly the limit is still sent; one byte more is not', async (t) => {
  const { conn } = connected(t);
  const envelope = utf8(JSON.stringify({ prompt: '', t: 'agent.run', id: '1' }));
  void conn.request('agent.run', { prompt: 'x'.repeat(MAX_CLIENT_MESSAGE_BYTES - envelope) }).catch(() => {});
  const frames = sentOf('agent.run');
  assert.equal(frames.length, 1, 'the bridge accepts a message of exactly maxPayload bytes');
  assert.equal(utf8(frames[0]!), MAX_CLIENT_MESSAGE_BYTES);
  const over = conn.request('agent.run', { prompt: 'x'.repeat(MAX_CLIENT_MESSAGE_BYTES - envelope + 1) });
  assert.equal(sentOf('agent.run').length, 1);
  await assert.rejects(over, { message: 'Too long to send (257 KB, max 256 KB)' });
});

test('B-029 the chat composer shows the size error and keeps the draft and @tab refs', async (t) => {
  const { conn } = connected(t);
  const sender = createSender();
  const sent: Composer = { sel: { kind: 'session', id: 'S' }, draft: 'log line\n'.repeat(40 * 1024), refs: ['tab-1'] };
  // Wired as ChatSheet `send` wires it: the plan goes to conn.request, the outcome to settleSend.
  const pending = sender.submit(sent, [], true, 'run', (plan) => conn.request('agent.run', { prompt: plan.prompt, sessionId: 'S', tabRefs: plan.tabRefs }));
  assert.equal(sentOf('agent.run').length, 0);
  t.mock.timers.tick(60_000); // without the check the request would only end by its timeout
  const res = await pending;
  const after = settleSend(sent, sent, res, []);
  assert.match(after.error ?? '', /^Too long to send \(\d+ KB, max 256 KB\)$/);
  assert.equal(after.draft, sent.draft);
  assert.deepEqual(after.refs, ['tab-1']);
  assert.equal(sender.busy, false, 'the composer can send again once the text is shortened');
  assert.equal(conn.state, 'open');
  assert.equal(sockets.length, 1);
});

/** Fake time passes on both clocks (timers and performance.now) with nothing heard from the bridge. */
function wait(t: TestContext, ms: number): void {
  clock += ms;
  t.mock.timers.tick(ms);
}

test('B-065 a reconnect attempt stuck in CONNECTING is given up after 10 s and retried until one opens', (t) => {
  const { conn, states } = connected(t);
  sockets[0]!.drop(1006); // outage: the path is dark, new connections are accepted but never answered
  wait(t, 1_000);
  assert.equal(sockets.length, 2, 'first retry');
  assert.equal(sockets[1]!.readyState, FakeSocket.CONNECTING);
  wait(t, 9_000);
  assert.equal(sockets.length, 2, 'still inside the handshake timeout');
  wait(t, 1_000);
  assert.equal(sockets[1]!.readyState, FakeSocket.CLOSING, 'the stuck attempt is closed best-effort');
  assert.equal(conn.state, 'reconnecting');
  wait(t, 2_000); // backoff
  assert.equal(sockets.length, 3, 'a new socket is attempted');
  // That one hangs too: the timeout is per socket, so the retries go on.
  wait(t, 10_000);
  assert.equal(sockets[2]!.readyState, FakeSocket.CLOSING);
  wait(t, 3_000); // backoff
  assert.equal(sockets.length, 4);
  // The path is back. A late event from an abandoned attempt changes nothing.
  sockets[1]!.onopen?.();
  sockets[1]!.drop(1006);
  assert.equal(conn.state, 'reconnecting');
  sockets[3]!.accept();
  assert.equal(conn.state, 'open', 'leaves "reconnecting" once an attempt opens');
  assert.equal(states.at(-1), 'open');
  t.mock.timers.tick(30_000);
  assert.equal(sockets.length, 4, 'no timer of an abandoned attempt opens another socket');
  assert.equal(conn.state, 'open');
});

test('B-065 the very first connect has the same handshake timeout', (t) => {
  const { conn, states } = dialing(t);
  wait(t, 11_000);
  assert.equal(sockets[0]!.readyState, FakeSocket.CLOSING);
  assert.equal(conn.state, 'reconnecting');
  wait(t, 1_000);
  assert.equal(sockets.length, 2);
  sockets[1]!.accept();
  assert.deepEqual(states, ['connecting', 'reconnecting', 'open']);
});

test('B-065 a socket that opened but got no welcome within 10 s is given up too', (t) => {
  const { conn } = dialing(t);
  sockets[0]!.readyState = FakeSocket.OPEN;
  sockets[0]!.onopen?.(); // hello sent, the path dies before the welcome
  wait(t, 11_000);
  assert.equal(sockets[0]!.readyState, FakeSocket.CLOSING);
  assert.equal(conn.state, 'reconnecting');
  wait(t, 1_000);
  assert.equal(sockets.length, 2);
});

test('B-065 a closed connection is not reopened by its handshake timeout', (t) => {
  const { conn } = dialing(t);
  conn.close(); // the close event of a socket on a dead path never comes
  wait(t, 30_000);
  assert.equal(sockets.length, 1);
  assert.notEqual(conn.state, 'reconnecting');
});

for (const [name, kick] of [['coming online', () => win.dispatchEvent(new Event('online'))], ['foregrounding', foreground]] as const) {
  test(`B-065 ${name} replaces a socket that has been CONNECTING past the grace`, (t) => {
    const { conn } = connected(t);
    sockets[0]!.drop(1006);
    wait(t, 1_000);
    assert.equal(sockets.length, 2);
    clock += 1_000;
    kick();
    assert.equal(sockets.length, 2, 'a handshake that just started is left alone');
    clock += 4_000; // the path came back, but this attempt was made into the dead one
    kick();
    assert.equal(sockets.length, 3, 'replaced now, not at the handshake timeout');
    assert.equal(sockets[1]!.readyState, FakeSocket.CLOSING);
    kick();
    assert.equal(sockets.length, 3, 'the fresh attempt is inside its grace');
    sockets[2]!.accept();
    assert.equal(conn.state, 'open');
    sockets[1]!.drop(1006);
    t.mock.timers.tick(30_000);
    assert.equal(sockets.length, 3);
    assert.equal(conn.state, 'open');
  });
}

test('B-065 a slow but answered handshake is not cut: one socket, no reconnect', (t) => {
  const { conn, states } = dialing(t);
  wait(t, 8_000);
  sockets[0]!.accept();
  t.mock.timers.tick(12_000); // well past 10 s since the socket was created; the heartbeat has taken over
  const ping = JSON.parse(sockets[0]!.sent.at(-1)!) as { t: string };
  assert.equal(ping.t, 'ping');
  assert.equal(sockets.length, 1);
  assert.equal(conn.state, 'open');
  assert.deepEqual(states, ['connecting', 'open']);
});

test('B-066 send() refuses a message over the bridge limit: nothing sent, socket stays open', (t) => {
  const { conn, states } = connected(t);
  let inputs = 0;
  conn.onInput(() => inputs++);
  const refused = conn.send({ t: 'input.text', streamId: 1, text: 'x'.repeat(300 * 1024) });
  assert.equal(sentOf('input.text').length, 0, 'the oversize message must not reach the socket (the bridge would close it with 1009)');
  assert.equal(refused, 'Too long to send (301 KB, max 256 KB)');
  assert.equal(inputs, 0, 'input that was not sent is not reported as sent');
  assert.equal(conn.state, 'open');
  assert.deepEqual(states, ['connecting', 'open']);
  assert.equal(conn.send({ t: 'input.text', streamId: 1, text: 'ok' }), null);
  assert.deepEqual(sentOf('input.text'), ['{"t":"input.text","streamId":1,"text":"ok"}']);
  assert.equal(inputs, 1);
  assert.equal(sockets.length, 1, 'no reconnect');
});

test('B-066 send() counts UTF-8 bytes: exactly the limit goes out, one byte more does not', (t) => {
  const { conn } = connected(t);
  const envelope = utf8(JSON.stringify({ t: 'input.text', streamId: 1, text: '' }));
  const room = MAX_CLIENT_MESSAGE_BYTES - envelope;
  const fits = 'я'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2); // about half the limit in characters, exactly the limit in bytes
  conn.send({ t: 'input.text', streamId: 1, text: fits });
  assert.equal(utf8(sentOf('input.text')[0]!), MAX_CLIENT_MESSAGE_BYTES);
  const refused = conn.send({ t: 'input.text', streamId: 1, text: fits + 'x' });
  assert.equal(sentOf('input.text').length, 1);
  assert.equal(refused, 'Too long to send (257 KB, max 256 KB)');
});

test('B-066 a 300 KiB paste into the keyboard goes out as ordered input.text chunks, nothing lost', (t) => {
  const { conn, states } = connected(t);
  const pasted = 'pasted line, кириллица, emoji 😀 and "quotes"\n'.repeat(6_000);
  assert.ok(utf8(pasted) > 300 * 1024);
  const notice = sendKeyboardText(conn, 7, pasted);
  const frames = sentOf('input.text');
  assert.ok(frames.length > 1, 'sent in several messages');
  const parts = frames.map((f) => JSON.parse(f) as { t: string; streamId: number; text: string });
  for (const [i, f] of frames.entries()) {
    assert.ok(utf8(f) <= MAX_CLIENT_MESSAGE_BYTES, `chunk ${i} is under the bridge message limit`);
    assert.ok(parts[i]!.text.length <= KEYBOARD_TEXT_CHUNK, `chunk ${i} is short enough for the bridge to type`);
    assert.doesNotMatch(parts[i]!.text, /[\uD800-\uDBFF]$/, `chunk ${i} does not end inside a surrogate pair`);
    assert.equal(parts[i]!.streamId, 7);
  }
  assert.equal(parts.map((p) => p.text).join(''), pasted, 'the whole text, in order');
  assert.equal(notice, null);
  assert.equal(conn.state, 'open');
  assert.equal(sockets.length, 1, 'no reconnect');
  assert.deepEqual(states, ['connecting', 'open']);
});

test('B-066 ordinary typing is one input.text as before', (t) => {
  const { conn } = connected(t);
  assert.equal(sendKeyboardText(conn, 3, 'ab'), null);
  assert.deepEqual(sentOf('input.text'), ['{"t":"input.text","streamId":3,"text":"ab"}']);
});

test('B-066 chunks never split a surrogate pair and keep every character', () => {
  assert.deepEqual(chunkText('', 4), []);
  assert.deepEqual(chunkText('abcd', 4), ['abcd']);
  assert.deepEqual(chunkText('abcde', 4), ['abcd', 'e']);
  assert.deepEqual(chunkText('abc😀de', 4), ['abc', '😀de']);
  assert.deepEqual(chunkText('😀😀😀', 3), ['😀', '😀', '😀']);
  const lone = 'ab\uD83D';
  assert.equal(chunkText(lone + lone, 3).join(''), lone + lone, 'a lone surrogate is passed on, not looped on');
  assert.deepEqual(chunkText('😀', 1), ['😀'], 'a pair is never cut, even when the chunk is smaller');
});

test('B-066 a chunk the connection refuses stops the paste and returns its notice', () => {
  const sent: string[] = [];
  const conn = {
    send(msg: { t: string; text?: string }) {
      if (sent.length === 2) return 'Too long to send (300 KB, max 256 KB)';
      sent.push(msg.text ?? '');
      return null;
    },
  };
  const text = 'x'.repeat(KEYBOARD_TEXT_CHUNK * 4);
  assert.equal(sendKeyboardText(conn as never, 1, text), 'Too long to send (300 KB, max 256 KB)');
  assert.equal(sent.length, 2, 'nothing after the refused chunk: no text with a hole in the middle');
});
