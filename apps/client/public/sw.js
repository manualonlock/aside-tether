// Minimal service worker: makes the app installable and serves the shell offline-ish.
// Never touches /ws (WebSocket) traffic, nor the bridge's own routes (/media, /screenshots, /res).
const CACHE = 'tether-shell-v5';
self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['/', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'])).then(() => self.skipWaiting())));
// B-060: an older version's shell cache would otherwise stay forever (and answer offline first).
self.addEventListener('activate', (e) =>
  e.waitUntil(caches.keys().then((names) => Promise.all(names.filter((n) => n !== CACHE).map((n) => caches.delete(n)))).then(() => self.clients.claim())),
);
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname === '/ws' || url.pathname.startsWith('/media/') || url.pathname.startsWith('/screenshots/') || url.pathname.startsWith('/res/')) return;
  // Hashed /assets/ files never change under their name: a Cache Storage hit answers without the network (and is not re-written).
  if (url.pathname.startsWith('/assets/')) {
    let stored = Promise.resolve();
    const answer = caches
      .open(CACHE)
      .then((c) => c.match(e.request))
      // An unavailable Cache Storage is a miss: the online app still loads from the network.
      .catch(() => undefined)
      .then(
        (hit) =>
          hit ??
          fetch(e.request).then((res) => {
            // Never cache an error or the HTML shell under an asset path (a missing asset is not the app).
            if (res.ok && !(res.headers.get('Content-Type') ?? '').startsWith('text/html')) {
              const copy = res.clone();
              stored = caches.open(CACHE).then((c) => c.put(e.request, copy));
            }
            return res;
          }),
      );
    e.respondWith(answer);
    // The write outlives the response: keep the event alive until it ends; a failed write only skips caching.
    e.waitUntil(answer.then(() => stored, () => {}).catch(() => {}));
    return;
  }
  // Everything else: network first, cache fallback; the bridge is the source of truth.
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok && url.pathname === '/') {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      // Only this version's cache: an older one's shell is not the app this worker serves.
      // The shell stands in for page navigations only; a failed script, style or file stays a network error.
      .catch((err) =>
        caches.open(CACHE).then((c) => c.match(e.request).then((r) => r ?? (e.request.mode === 'navigate' ? c.match('/') : Promise.reject(err)))),
      ),
  );
});
