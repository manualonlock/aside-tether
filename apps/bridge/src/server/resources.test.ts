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
async function rig(t: TestContext, opts: { browserFetch?: BrowserFetch; pageFetch?: BrowserFetch; maxCacheBytes?: number; hostConcurrency?: number } = {}) {
  const replies = new Map<string, (n: number) => Reply>();
  const hits = new Map<string, number>();
  const referers = new Map<string, string | undefined>();
  const upstream = createServer(async (req, res) => {
    const path = req.url ?? '/';
    const n = (hits.get(path) ?? 0) + 1;
    hits.set(path, n);
    referers.set(path, req.headers.referer);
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
    ...(opts.maxCacheBytes ? { maxCacheBytes: opts.maxCacheBytes } : {}),
    ...(opts.hostConcurrency ? { hostConcurrency: opts.hostConcurrency } : {}),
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
    setClock: (ms: number) => void (clock = ms),
    referer: (path: string) => referers.get(path),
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

// ---------------------------------------------------------------- attempt 2 (review items)

test('P-cache-res a2 item 1: a load of profile A that falls back to the browser after a switch asks neither the browser nor the page', async (t) => {
  let browserCalls = 0;
  let pageCalls = 0;
  const browserGate = deferred();
  const r = await rig(t, {
    browserFetch: async (url) => {
      browserCalls++;
      // a3: only B's call waits, so a browser call for A fails the test at once instead of hanging it.
      if (url.endsWith('/b.png')) await browserGate.promise;
      return { status: 401, type: '', body: Buffer.alloc(0), url };
    },
    pageFetch: async (url) => (pageCalls++, { status: 200, type: 'image/png', body: PNG, url }),
  });
  const gate = deferred();
  r.reply('/a.png', () => ({ status: 403, hold: gate.promise }));
  const a = r.serve(r.store.register(r.url('/a.png'), 'asset')!);
  a.catch(() => {});
  await until(() => r.hits('/a.png') === 1);
  r.store.resetProfile();
  gate.resolve();
  await assert.rejects(a, (e: unknown) => e instanceof ResourceError && e.status === 404);
  assert.equal(browserCalls, 0, "the new profile's browser is never asked for A's resource");
  // The switch while the browser tier runs: the page tier is not asked.
  r.reply('/b.png', () => ({ status: 403 }));
  const b = r.serve(r.store.register(r.url('/b.png'), 'asset')!);
  b.catch(() => {});
  await until(() => browserCalls === 1);
  r.store.resetProfile();
  browserGate.resolve();
  await assert.rejects(b, (e: unknown) => e instanceof ResourceError && e.status === 404);
  assert.equal(pageCalls, 0, "the new profile's page is never asked for the old profile's resource");
});

test('P-cache-res a2 item 3: freshness is what remains by Date/Age against the store clock; an expired answer is not revived', async (t) => {
  const r = await rig(t);
  r.setClock(Date.parse('Sun, 06 Dec 2026 12:10:00 GMT'));
  r.reply('/stale.png', () => ({ headers: { Date: 'Sun, 06 Dec 2026 12:00:00 GMT', 'Cache-Control': 'max-age=300' } }));
  r.reply('/stale-exp.png', () => ({ headers: { Date: 'Sun, 06 Dec 2026 12:00:00 GMT', Expires: 'Sun, 06 Dec 2026 12:05:00 GMT' } }));
  r.reply('/part.png', () => ({ headers: { Date: 'Sun, 06 Dec 2026 12:08:00 GMT', 'Cache-Control': 'max-age=300' } }));
  r.reply('/part-exp.png', () => ({ headers: { Date: 'Sun, 06 Dec 2026 12:08:00 GMT', Expires: 'Sun, 06 Dec 2026 12:13:00 GMT', Age: '30' } }));
  const stale = r.store.register(r.url('/stale.png'), 'asset')!;
  assert.equal(r.store.freshFor(await r.serve(stale)), 0, 'max-age 300 of an answer 600 s old: expired');
  await r.serve(stale);
  assert.equal(r.hits('/stale.png'), 2, 'not retained');
  assert.equal(r.store.freshFor(await r.serve(r.store.register(r.url('/stale-exp.png'), 'asset')!)), 0);
  assert.equal(r.store.freshFor(await r.serve(r.store.register(r.url('/part.png'), 'asset')!)), 180);
  assert.equal(r.store.freshFor(await r.serve(r.store.register(r.url('/part-exp.png'), 'asset')!)), 180, 'Age smaller than the apparent age');
});

test('P-cache-res a2 item 3: an answer too large for the cache is not kept by the phone', async (t) => {
  const r = await rig(t, { maxCacheBytes: 4000 });
  r.reply('/big.png', () => ({ body: Buffer.concat([PNG, Buffer.alloc(2000)]) }));
  const path = r.store.register(r.url('/big.png'), 'asset')!;
  assert.equal(r.store.freshFor(await r.serve(path)), 0);
});

test('P-cache-res a2 item 4: compressed variants count against the cache budget; one compression per answer and encoding', async (t) => {
  const r = await rig(t, { maxCacheBytes: 4000 });
  const noise = (k: number) => 'a{b:"' + Buffer.from(Uint8Array.from({ length: 900 }, (_, i) => 33 + ((i * 7919 + k * 31) % 90))).toString('latin1').replace(/["\\]/g, 'x') + '"}';
  const paths: string[] = [];
  for (let k = 0; k < 4; k++) {
    r.reply(`/n${k}.css`, () => ({ headers: { 'Content-Type': 'text/css' }, body: noise(k) }));
    paths.push(r.store.register(r.url(`/n${k}.css`), 'css')!);
  }
  const internals = r.store as unknown as { cacheBytes: number; cache: Map<string, { body: Buffer; gzip?: Buffer; br?: Buffer }> };
  for (const p of paths) {
    const s = await r.serve(p);
    const [a, b] = await Promise.all([r.store.variant(s, 'gzip'), r.store.variant(s, 'gzip')]);
    assert.equal(a, b, 'concurrent requests share one compression');
    await r.store.variant(s, 'br');
    const counted = [...internals.cache.values()].reduce((n, c) => n + c.body.length + (c.gzip?.length ?? 0) + (c.br?.length ?? 0), 0);
    assert.equal(internals.cacheBytes, counted, 'the budget counts bodies and their variants');
    assert.ok(internals.cacheBytes <= 4000, `within the budget (${internals.cacheBytes})`);
  }
});

test('P-cache-res a2 item 5: a warm that needs the browser is remembered; the joining GET goes straight to the browser and later snapshots do not warm it again', async (t) => {
  let browserCalls = 0;
  const r = await rig(t, { browserFetch: async (url) => (browserCalls++, { status: 200, type: 'text/css', body: Buffer.from('p{}'), url }) });
  const gate = deferred();
  r.reply('/locked.css', () => ({ status: 403, hold: gate.promise }));
  const path = r.store.register(r.url('/locked.css'), 'css', null, true)!;
  await until(() => r.hits('/locked.css') === 1);
  const phone = r.serve(path);
  gate.resolve();
  assert.equal((await phone).body.toString(), 'p{}');
  assert.equal(r.hits('/locked.css'), 1, 'the joining GET did not ask Node a second time');
  assert.equal(browserCalls, 1);
  r.reply('/wall.css', () => ({ status: 401 }));
  for (let k = 0; k < 4; k++) {
    r.store.register(r.url('/wall.css'), 'css', null, true);
    await new Promise((res) => setTimeout(res, 20));
  }
  assert.equal(r.hits('/wall.css'), 1, 'repeated snapshots do not warm it again within 30 s');
  assert.equal(browserCalls, 1, 'and never call the browser');
});

test('P-cache-res a2 item 6: a warm sends only the page origin as Referer to another origin', async (t) => {
  const r = await rig(t);
  r.reply('/x.css', () => ({ headers: { 'Content-Type': 'text/css' }, body: 'a{}' }));
  r.store.register(r.url('/x.css'), 'css', 'http://page.test/private/path?q=secret', true);
  await until(() => r.hits('/x.css') === 1);
  assert.equal(r.referer('/x.css'), 'http://page.test/');
});

test('P-cache-res a2 blob: a blob image read from the page is kept past 5 minutes (a revoked blob cannot be read again)', async (t) => {
  let pageCalls = 0;
  const r = await rig(t, { pageFetch: async (url) => (pageCalls++, { status: 200, type: 'image/png', body: PNG, url }) });
  const path = r.store.register('blob:https://page.test/1234', 'asset')!;
  await until(() => pageCalls === 1);
  r.tick(30 * 60_000);
  const s = await r.serve(path);
  assert.deepEqual(s.body, PNG);
  assert.equal(pageCalls, 1, 'not read again');
  assert.equal(r.store.freshFor(s), 3600);
});

// ---------------------------------------------------------------- attempt 3 (review items)

test('P-cache-res a3 item 1: a Node request of profile A queued for its host slot is dropped when the profile switched meanwhile', async (t) => {
  const r = await rig(t, { hostConcurrency: 1 });
  const gate = deferred();
  r.reply('/hold.png', () => ({ hold: gate.promise }));
  r.reply('/a.png', () => ({}));
  const hold = r.serve(r.store.register(r.url('/hold.png'), 'asset')!);
  hold.catch(() => {});
  await until(() => r.hits('/hold.png') === 1);
  const a = r.serve(r.store.register(r.url('/a.png'), 'asset')!);
  a.catch(() => {});
  await new Promise((res) => setTimeout(res, 20));
  r.store.resetProfile();
  gate.resolve();
  await assert.rejects(a, (e: unknown) => e instanceof ResourceError && e.status === 404);
  assert.equal(r.hits('/a.png'), 0, 'the queued request never reached the upstream');
});

/** Does a value hold a non-empty Buffer anywhere inside it? */
function holdsBody(v: unknown, seen = new Set<unknown>()): boolean {
  if (Buffer.isBuffer(v)) return v.length > 0;
  if (!v || typeof v !== 'object' || seen.has(v)) return false;
  seen.add(v);
  return Object.values(v).some((x) => holdsBody(x, seen));
}

test('P-cache-res a3 item 3: a warm that got the wrong type keeps only the refusal, not the body; the joining GET still gets 415', async (t) => {
  let browserCalls = 0;
  const r = await rig(t, { browserFetch: async (url) => (browserCalls++, { status: 200, type: 'text/html', body: Buffer.from('<html>wall</html>'), url }) });
  r.reply('/wall.css', () => ({ headers: { 'Content-Type': 'text/html' }, body: Buffer.alloc(256 * 1024, 0x3c) }));
  r.reply('/denied.css', () => ({ status: 403 }));
  const path = r.store.register(r.url('/wall.css'), 'css', null, true)!;
  r.store.register(r.url('/denied.css'), 'css', null, true);
  const marks = (r.store as unknown as { needsBrowser: Map<string, unknown> }).needsBrowser;
  await until(() => marks.size === 2);
  for (const [id, m] of marks) assert.equal(holdsBody(m), false, `the warm mark of ${id} keeps no body`);
  await assert.rejects(r.serve(path), (e: unknown) => e instanceof ResourceError && e.status === 415 && /text\/html/.test(e.message));
  assert.equal(r.hits('/wall.css'), 1, 'Node was not asked again');
  assert.equal(browserCalls, 1);
});
