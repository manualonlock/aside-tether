import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type OutgoingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { ResourceError, ResourceStore, type BrowserFetch } from './resources.ts';

const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(16)]);
const PNG_B = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(16, 0xbb)]);

type Reply = { status?: number; headers?: OutgoingHttpHeaders; body?: Buffer | string; hold?: Promise<void> };

/** An upstream on 127.0.0.1 (as cdn.test) whose answers a test scripts per path; counts the requests per path. */
async function rig(t: TestContext, opts: { browserFetch?: BrowserFetch; pageFetch?: BrowserFetch } = {}) {
  const replies = new Map<string, (n: number) => Reply>();
  const hits = new Map<string, number>();
  const upstream = createServer(async (req, res) => {
    const path = req.url ?? '/';
    const n = (hits.get(path) ?? 0) + 1;
    hits.set(path, n);
    const r = replies.get(path)?.(n) ?? { status: 404 };
    if (r.hold) await r.hold;
    res.writeHead(r.status ?? 200, { 'Content-Type': 'image/png', ...r.headers }).end(r.body ?? PNG);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  let clock = 1_000_000;
  const store = new ResourceStore({
    lookup: ((_h: string, _o: unknown, cb: (e: Error | null, a: { address: string; family: number }[]) => void) => cb(null, [{ address: '127.0.0.1', family: 4 }])) as never,
    allowAddress: () => true,
    now: () => clock,
    browserFetch: opts.browserFetch ?? null,
    pageFetch: opts.pageFetch ?? null,
  });
  const port = (upstream.address() as AddressInfo).port;
  const url = (path: string) => `http://cdn.test:${port}${path}`;
  const entry = (path: string) => store.lookup(store.runKey, path.split('/')[3]!)!;
  const serve = (path: string) => store.serve(entry(path));
  return {
    store,
    url,
    serve,
    entry,
    reply: (path: string, fn: (n: number) => Reply) => void replies.set(path, fn),
    hits: (path: string) => hits.get(path) ?? 0,
    tick: (ms: number) => void (clock += ms),
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

async function until(cond: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

// ---------------------------------------------------------------- M1 profile isolation

test('P-cache-res M1 a profile switch drops the old profile: old paths 404, a late fetch of the old profile is neither cached nor served', async (t) => {
  const r = await rig(t);
  const gate = deferred();
  r.reply('/me.png', (n) => (n === 1 ? { body: PNG, hold: gate.promise } : { body: PNG_B }));
  const oldKey = r.store.runKey;
  const oldPath = r.store.register(r.url('/me.png'), 'asset')!;
  const oldServe = r.serve(oldPath);
  oldServe.catch(() => {});
  await until(() => r.hits('/me.png') === 1);
  r.store.resetProfile();
  assert.notEqual(r.store.runKey, oldKey, 'the run key rotates: the phone cannot reuse old URLs');
  assert.equal(r.store.lookup(oldKey, oldPath.split('/')[3]!), null, 'the old path is 404');
  const newPath = r.store.register(r.url('/me.png'), 'asset')!;
  assert.notEqual(newPath, oldPath);
  const b = await r.serve(newPath);
  assert.deepEqual(b.body, PNG_B, 'profile B gets its own bytes');
  gate.resolve();
  await assert.rejects(oldServe, 'the old fetch is not served after the switch');
  const again = await r.serve(newPath);
  assert.deepEqual(again.body, PNG_B, 'nothing of profile A is in the cache');
  assert.equal(r.hits('/me.png'), 2);
});

test('P-cache-res M1 a profile switch forgets failures and page-first hosts of the old profile', async (t) => {
  const pageCalls: string[] = [];
  const r = await rig(t, {
    browserFetch: async (url) => ({ status: 401, type: '', body: Buffer.alloc(0), url }),
    pageFetch: async (url) => (pageCalls.push(url), { status: 200, type: 'image/png', body: PNG, url }),
  });
  r.reply('/avatar?1', () => ({ status: 401 }));
  r.reply('/avatar?2', () => ({ status: 200 }));
  r.reply('/gone.png', () => ({ status: 404 }));
  // The failure first: once the host is page-first, the (fake) page has everything.
  await assert.rejects(r.serve(r.store.register(r.url('/gone.png'), 'asset')!));
  assert.equal((await r.serve(r.store.register(r.url('/avatar?1'), 'asset')!)).body.length, PNG.length);
  r.store.resetProfile();
  await r.serve(r.store.register(r.url('/avatar?2'), 'asset')!);
  assert.deepEqual(pageCalls, [r.url('/avatar?1')], 'the host is no longer page-first for the new profile');
  assert.equal(r.hits('/avatar?2'), 1);
  await assert.rejects(r.serve(r.store.register(r.url('/gone.png'), 'asset')!));
  assert.equal(r.hits('/gone.png'), 2, 'the failure of the old profile is not remembered');
});

// ---------------------------------------------------------------- M2 freshness

test('P-cache-res M2 Node answers keep their freshness: max-age, Age, Expires, none; capped at an hour', async (t) => {
  const r = await rig(t);
  r.reply('/fresh.png', () => ({ headers: { 'Cache-Control': 'public, max-age=60' } }));
  r.reply('/aged.png', () => ({ headers: { 'Cache-Control': 'max-age=100', Age: '40' } }));
  r.reply('/long.png', () => ({ headers: { 'Cache-Control': 'max-age=31536000, immutable' } }));
  r.reply('/expires.png', () => ({ headers: { Date: 'Sun, 06 Dec 2026 12:00:00 GMT', Expires: 'Sun, 06 Dec 2026 12:02:00 GMT' } }));
  r.reply('/plain.png', () => ({}));
  const fresh = r.store.register(r.url('/fresh.png'), 'asset')!;
  const s = await r.serve(fresh);
  assert.equal(r.store.freshFor(s), 60);
  await r.serve(fresh);
  assert.equal(r.hits('/fresh.png'), 1, 'a warm hit asks nobody');
  r.tick(61_000);
  await r.serve(fresh);
  assert.equal(r.hits('/fresh.png'), 2, 'an expired entry is fetched again');
  assert.equal(r.store.freshFor(await r.serve(r.store.register(r.url('/aged.png'), 'asset')!)), 60);
  assert.equal(r.store.freshFor(await r.serve(r.store.register(r.url('/long.png'), 'asset')!)), 3600);
  assert.equal(r.store.freshFor(await r.serve(r.store.register(r.url('/expires.png'), 'asset')!)), 120);
  const plain = r.store.register(r.url('/plain.png'), 'asset')!;
  assert.equal(r.store.freshFor(await r.serve(plain)), 600, 'no freshness information: 10 minutes');
  r.tick(9 * 60_000);
  await r.serve(plain);
  assert.equal(r.hits('/plain.png'), 1);
  r.tick(2 * 60_000);
  await r.serve(plain);
  assert.equal(r.hits('/plain.png'), 2);
});

test('P-cache-res M2 no-store, private and Set-Cookie answers are never retained', async (t) => {
  const r = await rig(t);
  r.reply('/nostore.png', () => ({ headers: { 'Cache-Control': 'no-store' } }));
  r.reply('/private.png', () => ({ headers: { 'Cache-Control': 'private, max-age=600' } }));
  r.reply('/cookie.png', () => ({ headers: { 'Set-Cookie': 'sid=1' } }));
  for (const p of ['/nostore.png', '/private.png', '/cookie.png']) {
    const path = r.store.register(r.url(p), 'asset')!;
    const s = await r.serve(path);
    assert.equal(r.store.freshFor(s), 0, p + ': the phone is told no-store');
    await r.serve(path);
    await r.serve(path);
    assert.equal(r.hits(p), 3, p + ': fetched every time');
  }
});

test('P-cache-res M2 what the browser fetched (its cookies) is kept 5 minutes at most', async (t) => {
  const r = await rig(t, { browserFetch: async (url) => ({ status: 200, type: 'image/png', body: PNG, url }) });
  r.reply('/secret.png', () => ({ status: 403 }));
  const path = r.store.register(r.url('/secret.png'), 'asset')!;
  assert.equal(r.store.freshFor(await r.serve(path)), 300);
  r.tick(301_000);
  await r.serve(path);
  assert.equal(r.hits('/secret.png'), 2);
});

test('P-cache-res M2 a failing URL is asked once per 30 s, the browser tier too', async (t) => {
  let browserCalls = 0;
  const r = await rig(t, { browserFetch: async (url) => (browserCalls++, { status: 401, type: '', body: Buffer.alloc(0), url }) });
  r.reply('/missing.png', () => ({ status: 404 }));
  r.reply('/locked.png', () => ({ status: 403 }));
  const missing = r.store.register(r.url('/missing.png'), 'asset')!;
  for (let k = 0; k < 3; k++) await assert.rejects(r.serve(missing), (e: unknown) => e instanceof ResourceError && e.status === 502);
  assert.equal(r.hits('/missing.png'), 1);
  r.tick(31_000);
  await assert.rejects(r.serve(missing));
  assert.equal(r.hits('/missing.png'), 2);
  const locked = r.store.register(r.url('/locked.png'), 'asset')!;
  for (let k = 0; k < 3; k++) await assert.rejects(r.serve(locked));
  assert.equal(browserCalls, 1);
  r.tick(31_000);
  await assert.rejects(r.serve(locked));
  assert.equal(browserCalls, 2, 'the browser is tried again once the 30 s are over');
});

// ---------------------------------------------------------------- M4 warm stylesheets

test('P-cache-res M4 a stylesheet is fetched when registered; the phone joins that fetch', async (t) => {
  let browserCalls = 0;
  const r = await rig(t, { browserFetch: async (url) => (browserCalls++, { status: 200, type: 'text/css', body: Buffer.from('p{}'), url }) });
  const gate = deferred();
  r.reply('/s.css', () => ({ headers: { 'Content-Type': 'text/css' }, body: 'a{color:red}', hold: gate.promise }));
  const path = r.store.register(r.url('/s.css'), 'css', 'https://page.test/', true);
  assert.ok(path, 'register returns at once, while the stylesheet is still on its way');
  await until(() => r.hits('/s.css') === 1);
  const phone = r.serve(path);
  gate.resolve();
  assert.equal((await phone).body.toString(), 'a{color:red}');
  assert.equal(r.hits('/s.css'), 1, 'the phone GET made no second upstream request');
  assert.equal(browserCalls, 0);
  // Not warmed without the flag (an icon or preconnect <link>).
  r.reply('/icon.css', () => ({ headers: { 'Content-Type': 'text/css' }, body: 'b{}' }));
  r.store.register(r.url('/icon.css'), 'css', null, false);
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(r.hits('/icon.css'), 0);
});

test('P-cache-res M4 a warm never asks the browser; the phone GET still can', async (t) => {
  let browserCalls = 0;
  const r = await rig(t, { browserFetch: async (url) => (browserCalls++, { status: 200, type: 'text/css', body: Buffer.from('p{}'), url }) });
  r.reply('/private.css', () => ({ status: 403 }));
  const path = r.store.register(r.url('/private.css'), 'css', null, true)!;
  await until(() => r.hits('/private.css') === 1);
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(browserCalls, 0, 'warming never calls the browser fetch');
  assert.equal((await r.serve(path)).body.toString(), 'p{}');
  assert.equal(browserCalls, 1);
});

test('P-cache-res M4 at most 6 warms run at once; the rest are skipped', async (t) => {
  const r = await rig(t);
  const gate = deferred();
  t.after(() => gate.resolve());
  for (let k = 0; k < 9; k++) r.reply(`/w${k}.css`, () => ({ headers: { 'Content-Type': 'text/css' }, body: 'x{}', hold: gate.promise }));
  for (let k = 0; k < 9; k++) r.store.register(r.url(`/w${k}.css`), 'css', null, true);
  await until(() => [...Array(9).keys()].reduce((s, k) => s + r.hits(`/w${k}.css`), 0) >= 6);
  await new Promise((res) => setTimeout(res, 50));
  assert.equal([...Array(9).keys()].reduce((s, k) => s + r.hits(`/w${k}.css`), 0), 6);
  gate.resolve();
});
