import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { IncomingMessage, ServerResponse, createServer, request as httpRequest } from 'node:http';
import { Socket, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { CloseCode, PROTOCOL_VERSION } from '@aside-tether/protocol';
import WebSocket from 'ws';
import type { ClientSession } from './client-session.ts';
import { createBridgeServer } from './http.ts';
import type { Hub } from './hub.ts';
import { ResourceStore, STILL_KEYS } from './resources.ts';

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
  test(`bad token closes with Unauthorized and a pairing hint (${tokenSource})`, { timeout: 3000 }, async (t) => {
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
    assert.match(reason.toString(), /aside-tether pair/);
    assert.doesNotMatch(reason.toString(), /npm run pair|\.env|TETHER_TOKEN|~\/\.aside-tether\/token/);
  });
}

// ---------------------------------------------------------------- M16 /res capability URLs

const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(16)]);
const WOFF2 = Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(16)]);

/** An upstream site on 127.0.0.1 that tests reach as allowed.test (public) or evil.test (private). */
async function resourceRig(t: TestContext, opts: { now?: () => number; maxEntries?: number; maxCacheBytes?: number; browser?: boolean | 'refused' | 'html' | 'throws' | 'oversize'; page?: boolean | 'html'; allowedTailscaleUsers?: string[] } = {}) {
  const upstream = createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/a.png') return void res.writeHead(200, { 'Content-Type': 'image/png' }).end(PNG);
    if (url === '/big.png') return void res.writeHead(200, { 'Content-Type': 'image/png' }).end(Buffer.concat([PNG, Buffer.alloc(2000)]));
    if (url === '/nostore.png') return void res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' }).end(PNG);
    if (url === '/mislabelled-font') return void res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(WOFF2);
    if (url === '/svg-page') return void res.writeHead(200, { 'Content-Type': 'text/html' }).end('<svg onload="alert(1)"></svg>');
    if (url.split('?')[0] === '/page.html') return void res.writeHead(200, { 'Content-Type': 'text/html' }).end('<script>alert(1)</script>');
    if (url === '/font') return void res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(WOFF2);
    if (url === '/s.css') return void res.writeHead(200, { 'Content-Type': 'text/css' }).end('.x{background:url(img/b.png)} @import "more.css";');
    if (url === '/to-private') return void res.writeHead(302, { Location: `http://evil.test:${port()}/a.png` }).end();
    if (url === '/to-ok') return void res.writeHead(301, { Location: '/a.png' }).end();
    if (url === '/secret') return void res.writeHead(403).end();
    if (url.startsWith('/avatar')) return void res.writeHead(401).end();
    if (url === '/busy') return void res.writeHead(429).end();
    if (url === '/members') return void res.writeHead(302, { Location: '/login?next=/members' }).end();
    res.writeHead(404).end();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());
  const port = () => (upstream.address() as AddressInfo).port;
  const browserCalls: string[] = [];
  const pageCalls: string[] = [];
  const store = new ResourceStore({
    maxEntries: opts.maxEntries,
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.maxCacheBytes ? { maxCacheBytes: opts.maxCacheBytes } : {}),
    lookup: ((host: string, o: unknown, cb: (e: Error | null, a: { address: string; family: number }[]) => void) => cb(null, [{ address: '127.0.0.1', family: 4 }])) as never,
    allowAddress: (_ip, host) => host === 'allowed.test',
    browserFetch: opts.browser
      ? async (url) => {
          browserCalls.push(url);
          // 'throws': the REPL transport fails (a timeout, a dropped connection).
          if (opts.browser === 'throws') throw new Error('repl timed out');
          // 'oversize': the REPL refused the body over its own size limit (repl-driver.ts).
          if (opts.browser === 'oversize') throw new Error('REPL exec failed: resource too large');
          // 'refused': the REPL's cookies are not what the server wants (a service worker adds a token).
          if (opts.browser === 'html') return { status: 200, type: 'text/html', body: Buffer.from('<html>wall</html>'), url };
          return opts.browser === 'refused' ? { status: 401, type: '', body: Buffer.alloc(0), url } : { status: 200, type: 'image/png', body: PNG, url };
        }
      : null,
    pageFetch: opts.page
      ? async (url) => {
          pageCalls.push(url);
          if (opts.page === 'html') return { status: 200, type: 'text/html', body: Buffer.from('<html>wall</html>'), url };
          return url.includes('revoked') ? null : { status: 200, type: url.includes('font') ? 'font/woff2' : 'image/png', body: url.includes('font') ? WOFF2 : PNG, url };
        }
      : null,
  });
  const hub = { cfg: { clientDist: '.', token: 'unit-test', allowedTailscaleUsers: opts.allowedTailscaleUsers ?? [] }, resources: store } as unknown as Hub;
  const bridge = createBridgeServer(hub, () => {});
  bridge.listen(0, '127.0.0.1');
  await once(bridge, 'listening');
  t.after(() => bridge.close());
  const base = `http://127.0.0.1:${(bridge.address() as AddressInfo).port}`;
  const up = (path: string, host = 'allowed.test') => `http://${host}:${port()}${path}`;
  const get = (path: string | null, init?: RequestInit) => fetch(base + path, init);
  return { store, get, up, browserCalls, pageCalls };
}

test('M16 /res serves a registered image with sandbox CSP and nosniff; unknown ids and wrong keys are 404', async (t) => {
  const { store, get, up } = await resourceRig(t);
  const path = store.register(up('/a.png'), 'asset')!;
  const r = await get(path);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.equal(r.headers.get('content-security-policy'), 'sandbox');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), PNG);
  assert.equal(store.register(up('/a.png'), 'asset'), path, 'one URL keeps one id');
  assert.equal((await get(path.replace(/\/[^/]+$/, '/zzz'))).status, 404);
  assert.equal((await get(`/res/wrong-key/${path.split('/')[3]}`)).status, 404);
  assert.equal((await get('/res/' + store.runKey)).status, 404);
  assert.equal((await get(path, { method: 'POST' })).status, 405);
});

test('M16 /res asks the page itself when Node and the browser cookies get 401, then goes to the page first for that host', async (t) => {
  const { store, get, up, browserCalls, pageCalls } = await resourceRig(t, { browser: 'refused', page: true });
  const a = await get(store.register(up('/avatar?1'), 'asset'));
  assert.equal(a.status, 200, 'the page read what Node (401) and the REPL fetch (401) could not');
  assert.equal(a.headers.get('content-type'), 'image/png');
  assert.deepEqual(browserCalls, [up('/avatar?1')]);
  assert.deepEqual(pageCalls, [up('/avatar?1')]);
  assert.equal((await get(store.register(up('/avatar?2'), 'asset'))).status, 200);
  assert.deepEqual(browserCalls, [up('/avatar?1')], 'the same host no longer goes through Node and the REPL fetch');
  assert.deepEqual(pageCalls, [up('/avatar?1'), up('/avatar?2')]);
});

test('B-025 /res asks the page when the REPL fetch throws, and stays 502 without a page', async (t) => {
  const { store, get, up, browserCalls, pageCalls } = await resourceRig(t, { browser: 'throws', page: true });
  const a = await get(store.register(up('/avatar?1'), 'asset'));
  assert.equal(a.status, 200, 'the page read what Node (401) got refused and the REPL fetch failed on');
  assert.deepEqual(Buffer.from(await a.arrayBuffer()), PNG);
  assert.deepEqual(browserCalls, [up('/avatar?1')]);
  assert.deepEqual(pageCalls, [up('/avatar?1')]);
  assert.equal((await get(store.register(up('/avatar?2'), 'asset'))).status, 200);
  assert.deepEqual(browserCalls, [up('/avatar?1')], 'the host now goes to the page first');
  const none = await resourceRig(t, { browser: 'throws' });
  assert.equal((await none.get(none.store.register(none.up('/avatar?1'), 'asset'))).status, 502);
});

test('B-025 R4 a REPL "resource too large" stays final: the page is not asked', async (t) => {
  const { store, get, up, browserCalls, pageCalls } = await resourceRig(t, { browser: 'oversize', page: true });
  const a = await get(store.register(up('/avatar?1'), 'asset'));
  assert.equal(a.status, 502);
  assert.deepEqual(browserCalls, [up('/avatar?1')]);
  assert.deepEqual(pageCalls, [], 'the page tier receives zero calls');
});

test('M16 /res without a page to ask keeps answering 502 for a 401', async (t) => {
  const { store, get, up } = await resourceRig(t, { browser: 'refused' });
  assert.equal((await get(store.register(up('/avatar?1'), 'asset'))).status, 502);
});

test('M16 /res reads a blob: image inside the page, at once, and never over the network', async (t) => {
  const { store, get, browserCalls, pageCalls } = await resourceRig(t, { browser: true, page: true });
  const blob = 'blob:https://teams.test/3ddd9bb9-7160-4927-825e-4bb2456519e1';
  const path = store.register(blob, 'asset')!;
  assert.match(path, /^\/res\//);
  assert.deepEqual(pageCalls, [blob], 'read when registered: a blob: URL can be revoked');
  const r = await get(path);
  assert.equal(r.status, 200);
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), PNG);
  assert.deepEqual(pageCalls, [blob], 'served from the cache');
  assert.deepEqual(browserCalls, []);
  assert.equal(store.register(blob, 'css'), null, 'a blob: stylesheet is not served');
  assert.equal(store.register('blob:null/1234', 'asset'), null, 'opaque origins are not');
  const gone = store.register('blob:https://teams.test/revoked', 'asset')!;
  assert.equal((await get(gone)).status, 502);
});

test('M16 /res forgets the oldest ids past its limit', async (t) => {
  const { store, get, up } = await resourceRig(t, { maxEntries: 2 });
  const first = store.register(up('/a.png?1'), 'asset')!;
  store.register(up('/a.png?2'), 'asset');
  store.register(up('/a.png?3'), 'asset');
  assert.equal((await get(first)).status, 404);
});

test('M16 /res refuses private destinations, also behind a redirect', async (t) => {
  const { store, get, up } = await resourceRig(t);
  assert.equal((await get(store.register(up('/a.png', 'evil.test'), 'asset'))).status, 403);
  assert.equal((await get(store.register(up('/a.png', '127.0.0.1'), 'asset'))).status, 403, 'an IP literal is judged without DNS');
  assert.equal((await get(store.register(up('/to-private'), 'asset'))).status, 403);
  assert.equal((await get(store.register(up('/to-ok'), 'asset'))).status, 200, 'a redirect to an allowed host is followed');
  assert.equal(store.register('file:///etc/passwd', 'asset'), null);
  assert.equal(store.register('javascript:alert(1)', 'asset'), null);
});

test('M16 the default address policy refuses loopback, private and tailnet ranges', async () => {
  const { isPrivateAddress } = await import('./resources.ts');
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.20.0.1', '100.100.1.1', '169.254.169.254', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '0.0.0.0']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['93.184.216.34', '2606:4700::1111', '1.1.1.1']) assert.equal(isPrivateAddress(ip), false, ip);
});

test('M16 /res serves only images, fonts and CSS; generic types are sniffed', async (t) => {
  const { store, get, up } = await resourceRig(t);
  assert.equal((await get(store.register(up('/page.html'), 'asset'))).status, 415);
  assert.equal((await get(store.register(up('/page.html'), 'css'))).status, 415);
  const font = await get(store.register(up('/font'), 'asset'));
  assert.equal(font.status, 200);
  assert.equal(font.headers.get('content-type'), 'font/woff2');
  assert.equal(font.headers.get('access-control-allow-origin'), '*');
});

test('H3 an HTML page instead of a font, image or stylesheet goes on to the REPL and the page fetch; refused (415) when no tier has the asset', async (t) => {
  // The REPL's fetch gets the real font (Google's symbol font answers Node with an HTML page).
  const viaRepl = await resourceRig(t, { browser: true });
  const img = await viaRepl.get(viaRepl.store.register(viaRepl.up('/page.html'), 'asset'));
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.deepEqual(viaRepl.browserCalls, [viaRepl.up('/page.html')]);
  // The REPL gets the wall too: the page's own fetch.
  const viaPage = await resourceRig(t, { browser: 'html', page: true });
  const font = await viaPage.get(viaPage.store.register(viaPage.up('/page.html?font'), 'asset'));
  assert.equal(font.status, 200);
  assert.equal(font.headers.get('content-type'), 'font/woff2');
  assert.deepEqual(viaPage.pageCalls, [viaPage.up('/page.html?font')]);
  // Every tier answers HTML: refused as before, for an asset and for a stylesheet.
  const none = await resourceRig(t, { browser: 'html', page: 'html' });
  assert.equal((await none.get(none.store.register(none.up('/page.html'), 'asset'))).status, 415);
  assert.equal((await none.get(none.store.register(none.up('/page.html'), 'css'))).status, 415);
  assert.equal(none.pageCalls.length, 2);
  // A font whose bytes say so is served as a font whatever it was labelled (Google's symbol font is text/html); markup is not.
  const font2 = await none.get(none.store.register(none.up('/mislabelled-font'), 'asset'));
  assert.equal(font2.status, 200);
  assert.equal(font2.headers.get('content-type'), 'font/woff2');
  assert.equal((await none.get(none.store.register(none.up('/svg-page'), 'asset'))).status, 415);
  // A private destination still never reaches a browser tier.
  assert.equal((await viaRepl.get(viaRepl.store.register(viaRepl.up('/page.html', 'evil.test'), 'asset'))).status, 403);
  assert.equal(viaRepl.browserCalls.length, 1);
});

test('M16 a stylesheet is rewritten against its own URL before it is served', async (t) => {
  const { store, get, up } = await resourceRig(t);
  const r = await get(store.register(up('/s.css'), 'css'));
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'text/css; charset=utf-8');
  const css = await r.text();
  const urls = [...css.matchAll(/url\("(\/res\/[^"]+)"\)/g)].map((m) => m[1]!);
  assert.equal(urls.length, 2);
  const key = store.runKey;
  const [img, more] = urls.map((u) => store.lookup(key, u.split('/')[3]!));
  assert.deepEqual([img?.url, img?.kind], [up('/img/b.png'), 'asset']);
  assert.deepEqual([more?.url, more?.kind], [up('/more.css'), 'css']);
});

test('M16 a 403 or a login redirect goes to the browser (its cookies); without one it is 502', async (t) => {
  const withBrowser = await resourceRig(t, { browser: true });
  assert.equal((await withBrowser.get(withBrowser.store.register(withBrowser.up('/secret'), 'asset'))).status, 200);
  assert.equal((await withBrowser.get(withBrowser.store.register(withBrowser.up('/members'), 'asset'))).status, 200);
  assert.equal((await withBrowser.get(withBrowser.store.register(withBrowser.up('/busy'), 'asset'))).status, 200, '429 too');
  assert.deepEqual(withBrowser.browserCalls, [withBrowser.up('/secret'), withBrowser.up('/members'), withBrowser.up('/busy')]);
  // Never for a private destination.
  assert.equal((await withBrowser.get(withBrowser.store.register(withBrowser.up('/a.png', 'evil.test'), 'asset'))).status, 403);
  assert.equal(withBrowser.browserCalls.length, 3);
  const without = await resourceRig(t);
  assert.equal((await without.get(without.store.register(without.up('/secret'), 'asset'))).status, 502);
});

test('M16 a page behind a VPN gets its own host through the browser; other private hosts stay refused', async (t) => {
  const { store, get, up, browserCalls } = await resourceRig(t, { browser: true });
  // evil.test plays the VPN site: it resolves to a private address.
  const vpnPage = up('/portal', 'evil.test');
  assert.equal((await get(store.register(up('/a.png', 'evil.test'), 'asset', vpnPage))).status, 200);
  assert.deepEqual(browserCalls, [up('/a.png', 'evil.test')]);
  // Another private host on that page, by name or IP literal, and a public page naming the VPN host.
  assert.equal((await get(store.register(up('/a.png', 'other.test'), 'asset', vpnPage))).status, 403);
  assert.equal((await get(store.register(up('/a.png', '127.0.0.1'), 'asset', vpnPage))).status, 403);
  assert.equal((await get(store.register(up('/a.png?x', 'evil.test'), 'asset', up('/page')))).status, 403);
  assert.equal(browserCalls.length, 1);
  // Without a browser to ask it stays a refusal.
  const without = await resourceRig(t);
  assert.equal((await without.get(without.store.register(without.up('/a.png', 'evil.test'), 'asset', without.up('/portal', 'evil.test')))).status, 403);
});

test('M16 /res still checks tailnet identity', async (t) => {
  const { store, get, up } = await resourceRig(t, { allowedTailscaleUsers: ['me@example.com'] });
  const path = store.register(up('/a.png'), 'asset')!;
  assert.equal((await get(path)).status, 403);
  assert.equal((await get(path, { headers: { 'Tailscale-User-Login': 'me@example.com' } })).status, 200);
});

test('M16 at most hostConcurrency Node fetches run per host', async () => {
  let busy = 0;
  let peak = 0;
  const upstream = createServer((_req, res) => {
    busy++;
    peak = Math.max(peak, busy);
    setTimeout(() => {
      busy--;
      res.writeHead(200, { 'Content-Type': 'image/png' }).end(PNG);
    }, 20);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  try {
    const port = (upstream.address() as AddressInfo).port;
    const store = new ResourceStore({
      hostConcurrency: 3,
      lookup: ((_h: string, _o: unknown, cb: (e: Error | null, a: { address: string; family: number }[]) => void) => cb(null, [{ address: '127.0.0.1', family: 4 }])) as never,
      allowAddress: () => true,
    });
    const ids = Array.from({ length: 10 }, (_, k) => store.register(`http://cdn.test:${port}/i${k}.png`, 'asset')!.split('/')[3]!);
    await Promise.all(ids.map((id) => store.serve(store.lookup(store.runKey, id)!)));
    assert.equal(peak, 3);
  } finally {
    upstream.close();
  }
});

// ---------------------------------------------------------------- F2 canvas/video stills

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 7)]);
const jpegUrl = (b = JPEG) => 'data:image/jpeg;base64,' + b.toString('base64');

test('F2 /res serves a still as image/jpeg with sandbox CSP and nosniff; each version gets a new id; older versions are kept within the budget', async (t) => {
  const { store, get } = await resourceRig(t);
  const v1 = store.putStill('7:3', jpegUrl(), 96 * 1024)!;
  assert.match(v1, new RegExp(`^/res/${store.runKey}/S[0-9a-z]+$`));
  const r = await get(v1);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/jpeg');
  assert.equal(r.headers.get('content-security-policy'), 'sandbox');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), JPEG);
  const v2 = store.putStill('7:3', JPEG, 96 * 1024)!; // a screenshot's bytes
  assert.notEqual(v2, v1);
  assert.equal((await get(v1)).status, 200, 'the previous version is kept (the phone may be loading it)');
  const v3 = store.putStill('7:3', jpegUrl(), 96 * 1024)!;
  assert.equal((await get(v1)).status, 200, 'older versions stay while the budget allows');
  assert.equal((await get(v2)).status, 200);
  assert.equal((await get(v3)).status, 200);
  assert.equal((await get(`/res/wrong-key/${v3.split('/')[3]}`)).status, 404);
  store.clearStills();
  assert.equal((await get(v3)).status, 404);
});

test('F2 under budget pressure older versions go first: the latest version of every key stays servable', () => {
  const store = new ResourceStore();
  const latest: string[] = [];
  const ok = (path: string) => !!store.lookup(store.runKey, path.split('/')[3]!);
  const first: string[] = [];
  for (let k = 0; k < STILL_KEYS; k++) first.push(store.putStill(`k${k}`, JPEG, 1024)!);
  for (let k = 0; k < STILL_KEYS; k++) latest.push(store.putStill(`k${k}`, JPEG, 1024)!); // 2 versions each: the budget
  assert.ok(first.every(ok) && latest.every(ok));
  // A third version of k0: over the budget, the older version of the least recently updated key (k1) goes, not any latest.
  const k0 = store.putStill('k0', JPEG, 1024)!;
  assert.ok(!ok(first[1]!), 'an older version went');
  assert.ok(ok(first[0]!) && ok(first[2]!), 'the others stay');
  assert.ok(ok(k0) && ok(latest[0]!) && latest.every(ok), 'every latest is servable');
  // More than STILL_KEYS keys: the least recently updated key is forgotten (the last resort).
  const extra = store.putStill('extra', JPEG, 1024)!;
  assert.ok(ok(extra));
  assert.ok(!ok(latest[1]!), 'the least recently updated key (k1) went');
});

test('F2 a still must be a JPEG or PNG data URL whose bytes say so, within its size', () => {
  const store = new ResourceStore();
  const PNG1 = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(8)]);
  assert.ok(store.putStill('k', 'data:image/png;base64,' + PNG1.toString('base64'), 1024));
  for (const bad of [
    'data:image/svg+xml;base64,' + Buffer.from('<svg onload="alert(1)"/>').toString('base64'),
    'data:text/html;base64,' + Buffer.from('<script>alert(1)</script>').toString('base64'),
    'data:image/jpeg;base64,' + Buffer.from('<script>alert(1)</script>').toString('base64'), // says JPEG, is not
    'data:image/png;base64,' + JPEG.toString('base64'), // says PNG, is a JPEG
    'data:image/jpeg,' + JPEG.toString('latin1'),
    'javascript:alert(1)',
    'https://evil.test/a.jpg',
    jpegUrl() + '"),url(https://evil.test/x',
    jpegUrl(Buffer.concat([JPEG, Buffer.alloc(2048)])), // over the cap
  ]) assert.equal(store.putStill('k', bad, 1024), null, bad.slice(0, 40));
  assert.equal(store.putStill('k', Buffer.from('GIF89a....'), 1024), null);
  assert.equal(store.putStill('k', Buffer.alloc(0), 1024), null);
});

test('POST /upload stages a file for the next message with the token; DELETE drops it', async (t) => {
  const { UploadStore } = await import('../agent/uploads.ts');
  const uploads = new UploadStore();
  const bridge = createBridgeServer({ cfg: { token: 'unit-test', allowedTailscaleUsers: [] }, uploads } as unknown as Hub, () => {});
  bridge.listen(0, '127.0.0.1');
  await once(bridge, 'listening');
  t.after(() => {
    bridge.close();
    uploads.clear();
  });
  const base = `http://127.0.0.1:${(bridge.address() as AddressInfo).port}`;
  const headers = { 'X-File-Name': encodeURIComponent('Счёт №1.pdf'), 'Content-Type': 'application/pdf' };
  const denied = await fetch(`${base}/upload`, { method: 'POST', headers, body: 'x' });
  assert.equal(denied.status, 401);
  const res = await fetch(`${base}/upload`, { method: 'POST', headers: { ...headers, Authorization: 'Bearer unit-test' }, body: '%PDF' });
  assert.equal(res.status, 200);
  const info = (await res.json()) as { id: string; name: string; size: number; mime: string };
  assert.deepEqual({ name: info.name, size: info.size, mime: info.mime }, { name: 'Счёт №1.pdf', size: 4, mime: 'application/pdf' });
  assert.equal(uploads.resolve([info.id]).length, 1);
  const del = await fetch(`${base}/upload/${info.id}`, { method: 'DELETE', headers: { Authorization: 'Bearer unit-test' } });
  assert.equal(del.status, 200);
  assert.throws(() => uploads.resolve([info.id]), { status: 410 });
  const get = await fetch(`${base}/upload`, { headers: { Authorization: 'Bearer unit-test' } });
  assert.equal(get.status, 405);
});

test('a malformed upload id or resource path answers an error and the bridge keeps serving (B-008)', async (t) => {
  const { UploadStore } = await import('../agent/uploads.ts');
  const uploads = new UploadStore();
  const resources = {
    lookup: (key: string) => {
      if (key === 'boom') throw new Error('lookup exploded');
      return null;
    },
  };
  const bridge = createBridgeServer({ cfg: { token: 'unit-test', allowedTailscaleUsers: [] }, uploads, resources } as unknown as Hub, () => {});
  bridge.listen(0, '127.0.0.1');
  await once(bridge, 'listening');
  t.after(() => {
    bridge.close();
    uploads.clear();
  });
  const base = `http://127.0.0.1:${(bridge.address() as AddressInfo).port}`;
  const del = await fetch(`${base}/upload/%ZZ`, { method: 'DELETE', headers: { Authorization: 'Bearer unit-test' } });
  assert.equal(del.status, 400);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  assert.equal((await fetch(`${base}/res/%ZZ/%E0%A4%A`)).status, 404);
  assert.equal((await fetch(`${base}/res/boom/x`)).status, 500);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
});

/** P-cache-static: a raw GET/HEAD (no automatic decompression) against a static client dir. */
async function staticBridge(t: TestContext) {
  const clientDist = mkdtempSync(join(tmpdir(), 'tether-test-static-'));
  t.after(() => rmSync(clientDist, { recursive: true, force: true }));
  mkdirSync(join(clientDist, 'assets'));
  const bridge = createBridgeServer({ cfg: { clientDist, token: 'unit-test', allowedTailscaleUsers: [] } } as unknown as Hub, () => {});
  bridge.listen(0, '127.0.0.1');
  await once(bridge, 'listening');
  t.after(() => bridge.close());
  const port = (bridge.address() as AddressInfo).port;
  const raw = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
    new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
  return { clientDist, raw };
}

test('P-cache-static M1 text files are sent gzip/br when accepted (identity otherwise), images never; HEAD matches GET', async (t) => {
  const { clientDist, raw } = await staticBridge(t);
  const js = Buffer.from('export const value = "tether";\n'.repeat(400));
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(4000, 7)]);
  writeFileSync(join(clientDist, 'assets', 'app-1.js'), js);
  writeFileSync(join(clientDist, 'index.html'), '<!doctype html><title>t</title>' + ' '.repeat(2000));
  writeFileSync(join(clientDist, 'icon-192.png'), png);

  const gz = await raw('/assets/app-1.js', { 'Accept-Encoding': 'gzip, deflate' });
  assert.equal(gz.status, 200);
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.match(String(gz.headers.vary), /Accept-Encoding/i);
  assert.equal(gz.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.ok(gz.body.length < js.length / 4, 'compressed');
  assert.deepEqual(gunzipSync(gz.body), js);
  assert.equal(Number(gz.headers['content-length']), gz.body.length);

  const br = await raw('/assets/app-1.js', { 'Accept-Encoding': 'gzip, deflate, br' });
  assert.equal(br.headers['content-encoding'], 'br');
  assert.deepEqual(brotliDecompressSync(br.body), js);

  for (const ae of [undefined, 'identity', 'gzip;q=0, br;q=0']) {
    const plain = await raw('/assets/app-1.js', ae ? { 'Accept-Encoding': ae } : {});
    assert.equal(plain.headers['content-encoding'], undefined, String(ae));
    assert.match(String(plain.headers.vary), /Accept-Encoding/i);
    assert.deepEqual(plain.body, js);
  }

  const shell = await raw('/session/abc', { 'Accept-Encoding': 'gzip' });
  assert.equal(shell.headers['content-encoding'], 'gzip');
  assert.match(gunzipSync(shell.body).toString(), /^<!doctype html>/);

  const image = await raw('/icon-192.png', { 'Accept-Encoding': 'gzip, br' });
  assert.equal(image.headers['content-encoding'], undefined);
  assert.equal(image.headers.vary, undefined);
  assert.deepEqual(image.body, png);

  const head = await raw('/assets/app-1.js', { 'Accept-Encoding': 'gzip' }, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(head.headers['content-encoding'], 'gzip');
  assert.equal(head.headers['content-length'], gz.headers['content-length']);
  assert.equal(head.headers.etag, gz.headers.etag);

  // A rebuilt file (new size and mtime) is compressed again, not served from the memo.
  const js2 = Buffer.from('export const value = "rebuilt";\n'.repeat(300));
  writeFileSync(join(clientDist, 'assets', 'app-1.js'), js2);
  utimesSync(join(clientDist, 'assets', 'app-1.js'), new Date(), new Date(Date.now() + 5000));
  assert.deepEqual(gunzipSync((await raw('/assets/app-1.js', { 'Accept-Encoding': 'gzip' })).body), js2);
});

test('P-cache-static M2 the shell, sw.js, manifest and icons carry ETag/Last-Modified and answer 304 to a matching If-None-Match', async (t) => {
  const { clientDist, raw } = await staticBridge(t);
  writeFileSync(join(clientDist, 'index.html'), '<!doctype html>v1');
  writeFileSync(join(clientDist, 'sw.js'), '// sw');
  writeFileSync(join(clientDist, 'manifest.webmanifest'), '{"name":"t"}');
  writeFileSync(join(clientDist, 'icon-192.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  for (const path of ['/', '/settings', '/sw.js', '/manifest.webmanifest', '/icon-192.png']) {
    const first = await raw(path, { 'Accept-Encoding': 'gzip' });
    assert.equal(first.status, 200, path);
    assert.equal(first.headers['cache-control'], 'no-cache', path);
    assert.ok(first.headers.etag, `${path} has an ETag`);
    assert.ok(first.headers['last-modified'], `${path} has Last-Modified`);
    const again = await raw(path, { 'Accept-Encoding': 'gzip', 'If-None-Match': String(first.headers.etag) });
    assert.equal(again.status, 304, path);
    assert.equal(again.body.length, 0, path);
    assert.equal(again.headers.etag, first.headers.etag, path);
    assert.equal(again.headers['cache-control'], 'no-cache', path);
    const listed = await raw(path, { 'If-None-Match': `"other", ${String(first.headers.etag)}` });
    assert.equal(listed.status, 304, `${path} in a list`);
  }
  const before = await raw('/');
  writeFileSync(join(clientDist, 'index.html'), '<!doctype html>v2 rebuilt');
  utimesSync(join(clientDist, 'index.html'), new Date(), new Date(Date.now() + 5000));
  const after = await raw('/', { 'If-None-Match': String(before.headers.etag) });
  assert.equal(after.status, 200);
  assert.notEqual(after.headers.etag, before.headers.etag);
  assert.equal(after.body.toString(), '<!doctype html>v2 rebuilt');
});

// ---------------------------------------------------------------- P-cache-res M2/M3 phone headers, compression, validators

/** A raw GET (fetch() would decode the body and hide Content-Encoding). */
function rawGet(url: string, headers: Record<string, string> = {}, method = 'GET'): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

test('P-cache-res M3 /res compresses stylesheets (gzip, br) but never images; Content-Length and HEAD agree', async (t) => {
  const { store, get, up } = await resourceRig(t);
  const path = store.register(up('/s.css'), 'css')!;
  const plain = await get(path);
  const css = Buffer.from(await plain.arrayBuffer());
  const base = plain.url.slice(0, -path.length);
  const gz = await rawGet(base + path, { 'Accept-Encoding': 'gzip, deflate' });
  assert.equal(gz.status, 200);
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.match(String(gz.headers.vary), /Accept-Encoding/i);
  assert.equal(gz.headers['content-length'], String(gz.body.length));
  assert.deepEqual(gunzipSync(gz.body), css);
  const br = await rawGet(base + path, { 'Accept-Encoding': 'gzip, br' });
  assert.equal(br.headers['content-encoding'], 'br');
  assert.deepEqual(brotliDecompressSync(br.body), css);
  const head = await rawGet(base + path, { 'Accept-Encoding': 'gzip' }, 'HEAD');
  assert.equal(head.headers['content-encoding'], 'gzip');
  assert.equal(head.headers['content-length'], gz.headers['content-length']);
  assert.equal(head.body.length, 0);
  const id = await rawGet(base + path);
  assert.equal(id.headers['content-encoding'], undefined);
  assert.deepEqual(id.body, css);
  const png = await rawGet(base + store.register(up('/a.png'), 'asset')!, { 'Accept-Encoding': 'gzip, br' });
  assert.equal(png.headers['content-encoding'], undefined, 'images are not compressed');
  assert.deepEqual(png.body, PNG);
});

test('P-cache-res M3 /res answers 304 to a matching If-None-Match, after the key check', async (t) => {
  const { store, get, up } = await resourceRig(t);
  const path = store.register(up('/a.png'), 'asset')!;
  const first = await get(path);
  const etag = first.headers.get('etag');
  assert.match(etag ?? '', /^"[^"]+"$/, 'a strong ETag');
  const again = await get(path, { headers: { 'If-None-Match': etag! } });
  assert.equal(again.status, 304);
  assert.equal((await again.arrayBuffer()).byteLength, 0);
  assert.equal((await get(path, { headers: { 'If-None-Match': '"other"' } })).status, 200);
  assert.equal((await get(`/res/wrong-key/${path.split('/')[3]}`, { headers: { 'If-None-Match': etag! } })).status, 404);
  const cssPath = store.register(up('/s.css'), 'css')!;
  const base = first.url.slice(0, -path.length);
  const gz = await rawGet(base + cssPath, { 'Accept-Encoding': 'gzip' });
  assert.notEqual(gz.headers.etag, (await rawGet(base + cssPath)).headers.etag, 'each encoding has its own ETag');
  assert.equal((await rawGet(base + cssPath, { 'Accept-Encoding': 'gzip', 'If-None-Match': String(gz.headers.etag) })).status, 304);
});

test('P-cache-res M2 /res tells the phone how long it may keep a resource; no-store when the bridge does not keep it', async (t) => {
  const { store, get, up } = await resourceRig(t);
  const r = await get(store.register(up('/a.png'), 'asset')!);
  assert.equal(r.headers.get('cache-control'), 'private, max-age=600');
  const nostore = await get(store.register(up('/nostore.png'), 'asset')!);
  assert.equal(nostore.status, 200);
  assert.equal(nostore.headers.get('cache-control'), 'private, no-store');
});

test('P-cache-res a2 item 3: /res tells the phone no-store for an answer too large for the bridge cache', async (t) => {
  const { store, get, up } = await resourceRig(t, { maxCacheBytes: 4000 });
  const r = await get(store.register(up('/big.png'), 'asset')!);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'private, no-store');
});

test('P-cache-res a2 item 1: a stylesheet whose compression is still running when the profile switches is not sent', async (t) => {
  const { store, get, up } = await resourceRig(t);
  const path = store.register(up('/s.css'), 'css')!;
  const plain = await get(path);
  const base = plain.url.slice(0, -path.length);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let started = false;
  const orig = store.variant.bind(store);
  store.variant = async (s, enc) => {
    started = true;
    await gate;
    return orig(s, enc);
  };
  const pending = rawGet(base + path, { 'Accept-Encoding': 'gzip' });
  const end = Date.now() + 2000;
  while (!started && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  assert.ok(started, 'the compression started');
  store.resetProfile();
  release();
  assert.equal((await pending).status, 404);
});

test('P-cache-res a3 item 2: a stylesheet that expires while its compression runs goes out no-store', async (t) => {
  let clock = 1_000_000;
  const { store, get, up } = await resourceRig(t, { now: () => clock });
  const path = store.register(up('/s.css'), 'css')!;
  const plain = await get(path);
  assert.equal(plain.headers.get('cache-control'), 'private, max-age=600');
  const base = plain.url.slice(0, -path.length);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let started = false;
  const orig = store.variant.bind(store);
  store.variant = async (s, enc) => {
    started = true;
    await gate;
    return orig(s, enc);
  };
  const pending = rawGet(base + path, { 'Accept-Encoding': 'gzip' });
  const end = Date.now() + 2000;
  while (!started && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  assert.ok(started, 'the compression started');
  clock += 601_000;
  release();
  const r = await pending;
  assert.equal(r.status, 200);
  assert.equal(r.headers['cache-control'], 'private, no-store');
});
