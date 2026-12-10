// Talib Jan Mobile - Service Worker (offline support)
const CACHE_NAME = 'talib-jan-pwa-v1796903982990';
const ASSETS = [
  './',
  './index.html',
  './404.html',
  './manifest.json',
  './sync-config.js',
  './sync-bridge.js',
  './version.json',
  './icon-180.png',
  './icon-192.png',
  './icon-512.png',
  './icon-1024.png',
  './icon-1024-maskable.png',
  './tss-logo.jpg',
  './assets/index-B6ZcxHXH.js',
  './assets/index-SMsVwDUF.css',
  './assets/react-DpZcQHto.js',
  './assets/charts-B_vFGJ4k.js',
  './assets/html2canvas.esm-CBrSDip1.js',
  './assets/index.es-C5PYpo_y.js',
  './assets/purify.es-BhqXAQOW.js',
  './fonts/noto-nastaliq-urdu.woff2',
  './fonts/noto-sans-arabic.woff2'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME).then((c) => c.addAll(ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;

  // SPA navigation requests: fall back to cached index.html
  // so client-side routes like /login never show GitHub's 404 page.
  if (req.mode === 'navigate') {
    e.respondWith(
      caches.match('./index.html').then((cachedIndex) => {
        return fetch(req)
          .then((res) => {
            if (res && res.status === 200 && res.type === 'basic') {
              return res;
            }
            // GitHub Pages returns 404 for SPA routes — serve cached app shell.
            return cachedIndex || caches.match('./').then((r) => r || res);
          })
          .catch(() => cachedIndex || caches.match('./'));
      })
    );
    return;
  }

  // Non-navigation requests: cache-first with network update.
  e.respondWith(
    caches.match(req).then((cached) => {
      const fetchPromise = fetch(req)
        .then((res) => {
          if (res && res.status === 200 && res.type === 'basic') {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, clone)).catch(() => {});
          }
          return res;
        })
        .catch(() => cached);
      return cached || fetchPromise;
    })
  );
});
