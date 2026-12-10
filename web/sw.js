// Service worker: network-first for the app shell so users normally run
// exactly what the binary serves (matching its Cache-Control: no-store),
// with a cache fallback that keeps the PWA opening while the relay binary
// is down. Signaling endpoints are never intercepted.

const CACHE = 'lanbeam-v2';
const SHELL = [
  '/',
  '/css/style.css',
  '/js/main.js',
  '/js/signaling.js',
  '/js/session.js',
  '/js/crypto.js',
  '/js/ui.js',
  '/js/qr.js',
  '/manifest.json',
  '/icon.svg',
];
const LIVE_PATHS = new Set(['/events', '/signal', '/name', '/healthz', '/addrs']);

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || LIVE_PATHS.has(url.pathname)) {
    return; // straight to the network
  }
  e.respondWith((async () => {
    try {
      const fresh = await fetch(e.request);
      if (fresh.ok) {
        const cache = await caches.open(CACHE);
        cache.put(e.request, fresh.clone()).catch(() => {});
      }
      return fresh;
    } catch {
      const cached = await caches.match(e.request);
      if (cached) return cached;
      if (e.request.mode === 'navigate') {
        return (await caches.match('/')) ?? Response.error();
      }
      return Response.error();
    }
  })());
});
