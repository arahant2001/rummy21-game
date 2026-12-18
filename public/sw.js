const CACHE_NAME = 'rummy21-pwa-v3';

const CORE_ASSETS = [
  '/',
  '/manifest.json',
  '/icon.svg',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/apple-touch-icon.png'
];

const CARD_FILES = [
  '10C.webp', '10D.webp', '10H.webp', '10S.webp',
  '2C.webp', '2D.webp', '2H.webp', '2S.webp',
  '3C.webp', '3D.webp', '3H.webp', '3S.webp',
  '4C.webp', '4D.webp', '4H.webp', '4S.webp',
  '5C.webp', '5D.webp', '5H.webp', '5S.webp',
  '6C.webp', '6D.webp', '6H.webp', '6S.webp',
  '7C.webp', '7D.webp', '7H.webp', '7S.webp',
  '8C.webp', '8D.webp', '8H.webp', '8S.webp',
  '9C.webp', '9D.webp', '9H.webp', '9S.webp',
  'AC.webp', 'AD.webp', 'AH.webp', 'AS.webp',
  'BLUE_BACK.webp',
  'JC.webp', 'JD.webp', 'JH.webp', 'JS.webp',
  'KC.webp', 'KD.webp', 'KH.webp', 'KS.webp',
  'PJ.webp',
  'QC.webp', 'QD.webp', 'QH.webp', 'QS.webp'
].map((name) => `/cards/${name}`);

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(CORE_ASSETS);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((k) => k !== CACHE_NAME)
        .map((k) => caches.delete(k))
    );
    await self.clients.claim();
    // Warm card artwork cache in the background after activation so installability triggers immediately
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(
        CARD_FILES.map(async (url) => {
          const hit = await cache.match(url);
          if (hit) return;
          const res = await fetch(url, { cache: 'default' });
          if (res && res.ok) await cache.put(url, res);
        })
      )
    ).catch(() => {});
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (!req || req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept API endpoints, health checks, or dev console
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname === '/health' ||
    url.pathname.startsWith('/dev')
  ) {
    return;
  }

  // App navigations: Network-First so online users always get latest release, falling back to cached shell offline
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      try {
        const netRes = await fetch(req);
        if (netRes && netRes.ok && (url.pathname === '/' || url.pathname === '/index.html')) {
          cache.put('/', netRes.clone()).catch(() => {});
        }
        return netRes;
      } catch (_) {
        const cached = (await cache.match('/')) || (await cache.match('/index.html'));
        if (cached) return cached;
        return new Response('Offline — please reconnect to load 21 Card Rummy.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      }
    })());
    return;
  }

  // Static card artwork & PWA assets: Cache-First with background/miss fetch
  if (
    url.pathname.startsWith('/cards/') ||
    url.pathname === '/manifest.json' ||
    url.pathname === '/icon.svg' ||
    url.pathname === '/apple-touch-icon.png' ||
    url.pathname.startsWith('/pwa-')
  ) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(req);
      if (cached) return cached;
      try {
        const netRes = await fetch(req);
        if (netRes && netRes.ok) {
          cache.put(req, netRes.clone()).catch(() => {});
        }
        return netRes;
      } catch (_) {
        return new Response('', { status: 404 });
      }
    })());
  }
});
