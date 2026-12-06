import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

/** A page navigation (the Request constructor refuses mode 'navigate'). */
function navigation(url: string): Request {
  const req = new Request(url);
  Object.defineProperty(req, 'mode', { value: 'navigate' });
  return req;
}

/** Load public/sw.js with a fake worker scope and return a fetch dispatcher plus what it cached. */
function loadWorker(network: (url: string) => Response) {
  const listeners = new Map<string, (e: unknown) => void>();
  const puts: string[] = [];
  const cache = { put: async (req: Request) => void puts.push(new URL(req.url).pathname), addAll: async () => {}, match: async () => undefined };
  runInNewContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), {
    self: { addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn), skipWaiting: () => {}, clients: { claim: async () => {} } },
    caches: { open: async () => cache, match: async () => undefined },
    fetch: async (req: Request) => network(req.url),
    location: { origin: 'https://tether.test' },
    URL,
  });
  const dispatch = async (path: string) => {
    let answer: Promise<Response> | undefined;
    listeners.get('fetch')!({ request: new Request('https://tether.test' + path), respondWith: (p: Promise<Response>) => { answer = p; }, waitUntil: () => {} });
    const res = await answer!;
    await new Promise((resolve) => setTimeout(resolve, 0));
    return res;
  };
  return { dispatch, puts };
}

test('service worker never caches a failed or HTML response under /assets/', async () => {
  const { dispatch, puts } = loadWorker((url) => {
    const path = new URL(url).pathname;
    if (path === '/assets/app-1.js') return new Response('export {}', { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } });
    if (path === '/assets/html.js') return new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    if (path === '/') return new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    return new Response('not found', { status: 404 });
  });
  assert.equal((await dispatch('/assets/missing.js')).status, 404);
  assert.equal((await dispatch('/assets/html.js')).status, 200);
  await dispatch('/assets/app-1.js');
  await dispatch('/');
  assert.deepEqual(puts, ['/assets/app-1.js', '/']);
});

test('service worker ignores /screenshots/, /media/, /res/ and /ws requests', () => {
  const listeners = new Map<string, (e: unknown) => void>();
  runInNewContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), {
    self: { addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn), skipWaiting: () => {}, clients: { claim: async () => {} } },
    caches: { open: async () => ({ put: async () => {}, addAll: async () => {} }), match: async () => undefined },
    fetch: async () => { throw new Error('should not intercept'); },
    location: { origin: 'https://tether.test' },
    URL,
  });
  for (const path of ['/screenshots/abc', '/media/s1/tmp/a.png', '/res/key/id1', '/ws']) {
    let called = false;
    listeners.get('fetch')!({ request: new Request('https://tether.test' + path), respondWith: () => { called = true; } });
    assert.equal(called, false, `expected SW to ignore ${path}`);
  }
});

test('B-060 service worker: activation deletes older shell caches; offline, only the current cache answers', async () => {
  const listeners = new Map<string, (e: unknown) => void>();
  const stores = new Map<string, Map<string, Response>>([
    ['tether-shell-v3', new Map([['/', new Response('STALE V3 SHELL')]])],
    ['beside-shell-v3', new Map([['/', new Response('OLDER SHELL')]])],
  ]);
  const open = async (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const m = stores.get(name)!;
    return {
      put: async (req: Request | string, res: Response) => void m.set(typeof req === 'string' ? req : new URL(req.url).pathname, res),
      addAll: async (paths: string[]) => paths.forEach((p) => m.set(p, new Response(p === '/' ? 'CURRENT SHELL' : p))),
      match: async (req: Request | string) => m.get(typeof req === 'string' ? req : new URL(req.url).pathname)?.clone(),
    };
  };
  const caches = {
    open,
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    // Like the browser: every cache, oldest first.
    match: async (req: Request | string) => {
      for (const name of stores.keys()) {
        const hit = await (await open(name)).match(req);
        if (hit) return hit;
      }
      return undefined;
    },
  };
  runInNewContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), {
    self: { addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn), skipWaiting: () => {}, clients: { claim: async () => {} } },
    caches,
    fetch: async () => { throw new TypeError('bridge down'); },
    location: { origin: 'https://tether.test' },
    URL,
  });
  const run = async (type: string) => {
    let done: Promise<unknown> = Promise.resolve();
    listeners.get(type)!({ waitUntil: (p: Promise<unknown>) => { done = p; } });
    await done;
  };
  await run('install');
  await run('activate');
  assert.deepEqual([...stores.keys()], ['tether-shell-v5'], 'only the current shell cache is left');
  // An older cache that is back (and searched first, being older): still not served.
  const current = stores.get('tether-shell-v5')!;
  stores.clear();
  stores.set('tether-shell-v3', new Map([['/', new Response('STALE V3 SHELL')]]));
  stores.set('tether-shell-v5', current);
  let answer: Promise<Response> | undefined;
  listeners.get('fetch')!({ request: navigation('https://tether.test/?tab=t1'), respondWith: (p: Promise<Response>) => { answer = p; } });
  assert.equal(await (await answer!).text(), 'CURRENT SHELL', 'the fallback comes from the current cache');
});

/** P-cache-static M3: a worker over one in-memory cache, with counted network calls and cache writes. */
function loadCachingWorker(
  network: (url: string) => Response | Promise<Response>,
  seed: Record<string, string> = {},
  faults: { open?: () => Promise<never>; match?: () => Promise<never>; put?: () => Promise<void> } = {},
) {
  const listeners = new Map<string, (e: unknown) => void>();
  const store = new Map<string, Response>(Object.entries(seed).map(([k, v]) => [k, new Response(v, { headers: { 'Content-Type': k === '/' ? 'text/html' : 'text/javascript' } })]));
  const fetched: string[] = [];
  const puts: string[] = [];
  const key = (req: Request | string) => (typeof req === 'string' ? req : new URL(req.url).pathname);
  const cache = {
    put: async (req: Request | string, res: Response) => { puts.push(key(req)); if (faults.put) await faults.put(); store.set(key(req), res); },
    addAll: async () => {},
    match: async (req: Request | string) => (faults.match ? faults.match() : store.get(key(req))?.clone()),
  };
  runInNewContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), {
    self: { addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn), skipWaiting: () => {}, clients: { claim: async () => {} } },
    caches: { open: async () => (faults.open ? faults.open() : cache), match: cache.match, keys: async () => [], delete: async () => true },
    fetch: async (req: Request) => { fetched.push(new URL(req.url).pathname); return network(req.url); },
    location: { origin: 'https://tether.test' },
    URL,
    Response,
  });
  /** The promises the worker extended each fetch event's lifetime with (event.waitUntil). */
  const extended: Promise<unknown>[] = [];
  const dispatch = async (req: Request) => {
    let answer: Promise<Response> | undefined;
    listeners.get('fetch')!({ request: req, respondWith: (p: Promise<Response>) => { answer = p; }, waitUntil: (p: Promise<unknown>) => void extended.push(p) });
    try {
      return await answer!;
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
  return { dispatch, fetched, puts, extended };
}

test('P-cache-static M3 a cached hashed asset is served from Cache Storage without the network or a re-write; a miss is fetched and stored once', async () => {
  const { dispatch, fetched, puts } = loadCachingWorker(
    () => new Response('export {}', { headers: { 'Content-Type': 'text/javascript' } }),
    { '/assets/app-1.js': 'CACHED APP' },
  );
  assert.equal(await (await dispatch(new Request('https://tether.test/assets/app-1.js'))).text(), 'CACHED APP');
  assert.deepEqual(fetched, [], 'no network for a cached immutable asset');
  assert.deepEqual(puts, [], 'no Cache Storage write on a hit');
  assert.equal(await (await dispatch(new Request('https://tether.test/assets/app-2.js'))).text(), 'export {}');
  assert.equal(await (await dispatch(new Request('https://tether.test/assets/app-2.js'))).text(), 'export {}');
  assert.deepEqual(fetched, ['/assets/app-2.js'], 'fetched once, then served from the cache');
  assert.deepEqual(puts, ['/assets/app-2.js']);
});

test('P-cache-static M3 offline, only a navigation falls back to the shell; an uncached asset or file is a network error, never index.html', async () => {
  const { dispatch } = loadCachingWorker(() => Promise.reject(new TypeError('bridge down')), { '/': 'SHELL', '/manifest.webmanifest': 'CACHED MANIFEST' });
  assert.equal(await (await dispatch(navigation('https://tether.test/session/abc'))).text(), 'SHELL');
  assert.equal(await (await dispatch(new Request('https://tether.test/manifest.webmanifest'))).text(), 'CACHED MANIFEST', 'a cached copy still answers offline');
  for (const path of ['/assets/app-9.js', '/assets/app-9.css', '/sw-missing.json', '/session/abc']) {
    await assert.rejects(dispatch(new Request('https://tether.test' + path)), TypeError, `${path} must not get the shell`);
  }
});

const js = () => new Response('export {}', { headers: { 'Content-Type': 'text/javascript' } });

test('P-cache-static M3 a Cache Storage lookup that fails is a miss: the asset still comes from the network, fetched once', async () => {
  for (const fault of ['open', 'match'] as const) {
    const { dispatch, fetched } = loadCachingWorker(js, {}, { [fault]: () => Promise.reject(new DOMException('cache unavailable', 'UnknownError')) });
    const res = await dispatch(new Request('https://tether.test/assets/app-3.js'));
    assert.equal(await res.text(), 'export {}', `a failed caches.${fault} must not break the online app`);
    assert.deepEqual(fetched, ['/assets/app-3.js']);
  }
});

test('P-cache-static M3 the asset cache write keeps the fetch event alive until it finishes', async () => {
  let finishWrite!: () => void;
  const { dispatch, puts, extended } = loadCachingWorker(js, {}, { put: () => new Promise<void>((resolve) => { finishWrite = resolve; }) });
  const res = await dispatch(new Request('https://tether.test/assets/app-4.js'));
  assert.equal(await res.text(), 'export {}', 'the response does not wait for the write');
  assert.deepEqual(puts, ['/assets/app-4.js']);
  assert.ok(extended.length > 0, 'the event lifetime is extended with event.waitUntil');
  let settled = false;
  void Promise.all(extended).then(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(settled, false, 'the event stays alive while the write is pending');
  finishWrite();
  await Promise.all(extended);
  assert.equal(settled, true);
});

test('P-cache-static M3 a failed asset cache write still returns the fetched response and leaves no unhandled rejection', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => void unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const { dispatch, puts, extended } = loadCachingWorker(js, {}, { put: () => Promise.reject(new DOMException('quota', 'QuotaExceededError')) });
    const res = await dispatch(new Request('https://tether.test/assets/app-5.js'));
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'export {}');
    assert.deepEqual(puts, ['/assets/app-5.js']);
    assert.ok(extended.length > 0, 'the write is tied to the event with event.waitUntil');
    await Promise.all(extended); // resolves: the worker handled the failed write
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(unhandled, [], 'the failed write is handled');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
