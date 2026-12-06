// Minimal service worker: makes the app installable and serves the shell offline-ish.
// Never touches /ws (WebSocket) traffic, nor the bridge's own routes (/media, /screenshots, /res).
const CACHE = 'tether-shell-v4';
self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['/', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'])).then(() => self.skipWaiting())));
// B-060: an older version's shell cache would otherwise stay forever (and answer offline first).
self.addEventListener('activate', (e) =>
  e.waitUntil(caches.keys().then((names) => Promise.all(names.filter((n) => n !== CACHE).map((n) => caches.delete(n)))).then(() => self.clients.claim())),
);
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname === '/ws' || url.pathname.startsWith('/media/') || url.pathname.startsWith('/screenshots/') || url.pathname.startsWith('/res/')) return;
  // Network first, cache fallback: the bridge is the source of truth.
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        // Never cache an error or the HTML shell under an asset path (a missing asset is not the app).
        const asset = url.pathname.startsWith('/assets/');
        const html = (res.headers.get('Content-Type') ?? '').startsWith('text/html');
        if (res.ok && (url.pathname === '/' || (asset && !html))) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      // Only this version's cache: an older one's shell is not the app this worker serves.
      .catch(() => caches.open(CACHE).then((c) => c.match(e.request).then((r) => r ?? c.match('/')))),
  );
});
