import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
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

test('file stream open errors close the response', { timeout: 1000 }, async (t) => {
  const clientDist = mkdtempSync(join(tmpdir(), 'beside-test-http-'));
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
