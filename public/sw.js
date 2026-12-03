// Wander service worker: makes the app installable and keeps the last-seen
// trips viewable offline. Network-first everywhere, so online users always get
// fresh code and data; the cache is only a fallback.
const SHELL = 'wander-shell-v2';
const DATA = 'wander-data-v1';
const ASSETS = ['/', '/app.js', '/app.css', '/lib/calc.js', '/lib/export.js', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/favicon-32.png'];

// Read-only API responses worth keeping for offline viewing. Chat polling and
// place search are deliberately excluded.
const CACHEABLE_API = [/^\/api\/me$/, /^\/api\/home$/, /^\/api\/trips$/, /^\/api\/trips\/[^/]+$/, /^\/api\/trips\/[^/]+\/receipts\/[^/]+$/];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('wander-') && k !== SHELL && k !== DATA).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

async function networkFirst(req, cacheName, fallbackUrl) {
  try {
    const res = await fetch(req);
    if (res.ok) {
      const copy = res.clone();
      caches.open(cacheName).then((c) => c.put(req, copy));
    }
    return res;
  } catch {
    const hit = (await caches.match(req)) || (fallbackUrl && (await caches.match(fallbackUrl)));
    if (hit) return hit;
    return new Response(JSON.stringify({ error: 'You’re offline' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
  }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return; // writes always go to the network
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // map tiles etc. use the browser cache
  if (url.pathname.startsWith('/api/')) {
    if (CACHEABLE_API.some((re) => re.test(url.pathname))) e.respondWith(networkFirst(req, DATA));
    return;
  }
  e.respondWith(networkFirst(req, SHELL, req.mode === 'navigate' ? '/' : null));
});
