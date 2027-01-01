/* MUSICA v1.8.1 Service Worker (network-first HTML + stale-while-revalidate JS/CSS + cache-first icons) */
const CACHE_NAME = 'musica-v1.8.1-shell';
const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './glass-engine.js',
  './app.js',
  './cloud-sync.js',
  './manifest.json'
];
const STATIC_ASSETS = [
  './apple-touch-icon.png',
  './icon-192.png',
  './icon-512.png',
  './icon-512-maskable.png'
];
const SHELL_ASSETS = APP_SHELL_ASSETS.concat(STATIC_ASSETS);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(
        SHELL_ASSETS.map((url) =>
          fetch(url, { cache: 'no-cache' })
            .then((resp) => (resp && resp.ok ? cache.put(url, resp) : null))
            .catch(() => cache.add(url).catch(() => null))
        )
      )
    )
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('musica-') && k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

function isNavigationRequest(req, url) {
  return req.mode === 'navigate' || url.pathname.endsWith('/') || url.pathname.endsWith('/index.html');
}

function isSwrShellAsset(url) {
  const path = url.pathname;
  return (
    path.endsWith('/app.js') ||
    path.endsWith('/styles.css') ||
    path.endsWith('/glass-engine.js') ||
    path.endsWith('/cloud-sync.js') ||
    path.endsWith('/manifest.json')
  );
}

function fallbackIndex() {
  return caches.match('./index.html').then((cached) => cached || Response.error());
}

function putNormalized(cache, req, url, resp) {
  cache.put(req, resp.clone()).catch(() => null);
  if (url.search) {
    cache.put(url.origin + url.pathname, resp.clone()).catch(() => null);
  }
}

function networkFirst(req) {
  return fetch(req, { cache: 'no-cache' })
    .then((resp) => {
      if (resp && resp.ok) {
        const url = new URL(req.url);
        const copy = resp.clone();
        caches.open(CACHE_NAME).then((cache) => putNormalized(cache, req, url, copy)).catch(() => null);
      }
      return resp;
    })
    .catch(() => caches.match(req, { ignoreSearch: true }).then((cached) => cached || fallbackIndex()));
}

function staleWhileRevalidate(req) {
  const url = new URL(req.url);
  return caches.open(CACHE_NAME).then((cache) =>
    cache.match(req, { ignoreSearch: true }).then((cached) => {
      const fetchPromise = fetch(req, { cache: 'no-cache' })
        .then((resp) => {
          if (resp && resp.ok) putNormalized(cache, req, url, resp);
          return resp;
        })
        .catch(() => cached || Response.error());
      return cached || fetchPromise;
    })
  );
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('/sw.js')) return;

  if (isNavigationRequest(req, url)) {
    event.respondWith(networkFirst(req));
    return;
  }

  if (isSwrShellAsset(url)) {
    event.respondWith(staleWhileRevalidate(req));
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req)
        .then((resp) => {
          if (resp && resp.ok) {
            const copy = resp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => null);
          }
          return resp;
        })
        .catch(() => Response.error());
    })
  );
});
