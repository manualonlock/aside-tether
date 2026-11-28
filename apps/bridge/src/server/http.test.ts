import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CloseCode, PROTOCOL_VERSION } from '@aside-tether/protocol';
import WebSocket from 'ws';
import { unauthorizedCloseReason, type ClientSession } from './client-session.ts';
import { createBridgeServer } from './http.ts';
import type { Hub } from './hub.ts';

function request(url: string): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = 'GET';
  req.url = url;
  req.headers.authorization = 'Bearer unit-test';
  return req;
}

const server = createBridgeServer({
  cfg: { clientDist: '.', token: 'unit-test', allowedTailscaleUsers: [] },
} as unknown as Hub, () => {});

for (const path of ['/photo%', '/media/testSession01/tmp/photo%', 'http://']) {
  test('HTTP handler rejects invalid request targets and still serves health checks: ' + path, () => {
    const req = request(path);
    const res = new ServerResponse(req);
    server.emit('request', req, res);
    assert.equal(res.statusCode, 400);
    assert.ok(res.writableEnded);

    const health = request('/healthz');
    const healthRes = new ServerResponse(health);
    server.emit('request', health, healthRes);
    assert.equal(healthRes.statusCode, 200);
    assert.ok(healthRes.writableEnded);
  });
}

test('upgrade handler closes a socket when request-target parsing fails', () => {
  const req = request('http://');
  server.emit('upgrade', req, req.socket, Buffer.alloc(0));
  assert.ok(req.socket.destroyed);
});

for (const paired of [false, true]) {
  test(`bridge rejects an over-limit WebSocket message ${paired ? 'after' : 'before'} hello and stays healthy`, { timeout: 3000 }, async (t) => {
    let session: ClientSession | undefined;
    const removed = t.mock.fn();
    const bridge = createBridgeServer({
      cfg: { token: 'unit-test', allowedTailscaleUsers: [] },
      add: (client: ClientSession) => { session = client; },
      remove: removed,
      snapshot: () => [],
      onClientAuthed: () => {},
    } as unknown as Hub, () => {});
    t.after(() => { bridge.close(); });
    const listening = once(bridge, 'listening');
    bridge.listen(0, '127.0.0.1');
    await listening;
    const address = bridge.address();
    assert.ok(address && typeof address !== 'string');
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
    t.after(() => { ws.terminate(); });
    await once(ws, 'open');
    // Confirm the server has a handler before exercising the payload limit.
    assert.ok(session?.['ws'].listenerCount('error'), 'client socket needs an error listener');
    if (paired) {
      const message = once(ws, 'message');
      ws.send(JSON.stringify({ t: 'hello', protocol: PROTOCOL_VERSION, token: 'unit-test' }));
      const [data] = await message;
      assert.equal(JSON.parse(data.toString()).t, 'welcome');
    }
    const closed = once(ws, 'close');
    ws.send(' '.repeat(300 * 1024));
    assert.equal((await closed)[0], 1009);

    const health = await fetch(`http://127.0.0.1:${address.port}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
    assert.equal(removed.mock.callCount(), 1);
  });
}

test('file stream open errors close the response', { timeout: 1000 }, async (t) => {
  const clientDist = mkdtempSync(join(tmpdir(), 'tether-test-http-'));
  t.after(() => rmSync(clientDist, { recursive: true, force: true }));
  const hub = {
    cfg: { clientDist, token: 'unit-test', allowedTailscaleUsers: [] },
    history: { mediaPath: () => ({ path: join(clientDist, 'missing.png'), mime: 'image/png' }) },
  } as unknown as Hub;
  const fileServer = createBridgeServer(hub, () => {});

  for (const path of ['/', '/media/testSession01/tmp/missing.png']) {
    const req = request(path);
    const res = new ServerResponse(req);
    const closed = new Promise<void>((resolve) => {
      req.socket.on('close', () => resolve());
    });
    res.assignSocket(req.socket);
    fileServer.emit('request', req, res);
    await closed;
    assert.ok(res.destroyed);
  }
});

test('SPA fallback serves index.html for navigation paths only; missing assets and files are 404', (t) => {
  const clientDist = mkdtempSync(join(tmpdir(), 'tether-test-http-'));
  t.after(() => rmSync(clientDist, { recursive: true, force: true }));
  mkdirSync(join(clientDist, 'assets'));
  writeFileSync(join(clientDist, 'index.html'), '<!doctype html>');
  writeFileSync(join(clientDist, 'assets', 'app-1.js'), 'export {}');
  const fileServer = createBridgeServer({ cfg: { clientDist, token: 'unit-test', allowedTailscaleUsers: [] } } as unknown as Hub, () => {});
  const get = (path: string) => {
    const req = request(path);
    req.method = 'HEAD';
    const res = new ServerResponse(req);
    fileServer.emit('request', req, res);
    return res.statusCode;
  };
  for (const path of ['/assets/app-1.js', '/', '/session/abc', '/settings']) assert.equal(get(path), 200, path);
  for (const path of ['/assets/missing.js', '/assets/missing', '/assets/', '/missing.css', '/icon-512.png']) {
    assert.equal(get(path), 404, path);
  }
});

for (const tokenSource of ['env', 'file', 'generated'] as const) {
  test(`M7: bad token closes with Unauthorized and names the token source (${tokenSource})`, { timeout: 3000 }, async (t) => {
    const bridge = createBridgeServer({
      cfg: { token: 'right-token', tokenSource, allowedTailscaleUsers: [] },
      add: () => {},
      remove: () => {},
      snapshot: () => [],
      onClientAuthed: () => {},
    } as unknown as Hub, () => {});
    t.after(() => { bridge.close(); });
    const listening = once(bridge, 'listening');
    bridge.listen(0, '127.0.0.1');
    await listening;
    const address = bridge.address();
    assert.ok(address && typeof address !== 'string');
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
    t.after(() => { ws.terminate(); });
    await once(ws, 'open');
    const closed = once(ws, 'close');
    ws.send(JSON.stringify({ t: 'hello', protocol: PROTOCOL_VERSION, token: 'wrong-token' }));
    const [code, reason] = await closed;
    assert.equal(code, CloseCode.Unauthorized);
    assert.equal(reason.toString(), unauthorizedCloseReason(tokenSource));
    if (tokenSource === 'env') assert.match(reason.toString(), /TETHER_TOKEN/);
    else assert.match(reason.toString(), /~\/\.aside-tether\/token/);
  });
}
