import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

/** Load public/sw.js with a fake worker scope and return a fetch dispatcher plus what it cached. */
function loadWorker(network: (url: string) => Response) {
  const listeners = new Map<string, (e: unknown) => void>();
  const puts: string[] = [];
  const cache = { put: async (req: Request) => void puts.push(new URL(req.url).pathname), addAll: async () => {} };
  runInNewContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), {
    self: { addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn), skipWaiting: () => {}, clients: { claim: async () => {} } },
    caches: { open: async () => cache, match: async () => undefined },
    fetch: async (req: Request) => network(req.url),
    location: { origin: 'https://tether.test' },
    URL,
  });
  const dispatch = async (path: string) => {
    let answer: Promise<Response> | undefined;
    listeners.get('fetch')!({ request: new Request('https://tether.test' + path), respondWith: (p: Promise<Response>) => { answer = p; } });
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

test('service worker ignores /screenshots/ and /media/ requests', () => {
  const listeners = new Map<string, (e: unknown) => void>();
  runInNewContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), {
    self: { addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn), skipWaiting: () => {}, clients: { claim: async () => {} } },
    caches: { open: async () => ({ put: async () => {}, addAll: async () => {} }), match: async () => undefined },
    fetch: async () => { throw new Error('should not intercept'); },
    location: { origin: 'https://tether.test' },
    URL,
  });
  for (const path of ['/screenshots/abc', '/media/s1/tmp/a.png']) {
    let called = false;
    listeners.get('fetch')!({ request: new Request('https://tether.test' + path), respondWith: () => { called = true; } });
    assert.equal(called, false, `expected SW to ignore ${path}`);
  }
});
