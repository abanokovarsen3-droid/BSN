/* MUSICA v1.8.11 Service Worker (instant first-launch + stale-while-revalidate shell) */
const CACHE_NAME = 'musica-v1.8.11-shell';
const CORE_SHELL = [
  './',
  './index.html',
  './styles.css',
  './glass-engine.js',
  './app.js',
  './manifest.json'
];
const DEFERRED_ASSETS = [
  './cloud-sync.js',
  './apple-touch-icon.png',
  './icon-192.png',
  './icon-512.png',
  './icon-512-maskable.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(
        CORE_SHELL.map((url) =>
          fetch(url, { cache: 'default' })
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
      .then(() =>
        caches.open(CACHE_NAME).then((cache) => {
          DEFERRED_ASSETS.forEach((url) => {
            cache.match(url, { ignoreSearch: true }).then((hit) => {
              if (!hit) {
                fetch(url, { cache: 'default' })
                  .then((r) => (r && r.ok ? cache.put(url, r) : null))
                  .catch(() => null);
              }
            }).catch(() => null);
          });
        }).catch(() => null)
      )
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
  return caches.match('./index.html', { ignoreSearch: true }).then((cached) => cached || Response.error());
}

function putNormalized(cache, req, url, resp) {
  cache.put(req, resp.clone()).catch(() => null);
  if (url.search) {
    cache.put(url.origin + url.pathname, resp.clone()).catch(() => null);
  }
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
    event.respondWith(staleWhileRevalidate(req));
    return;
  }

  if (isSwrShellAsset(url)) {
    event.respondWith(staleWhileRevalidate(req));
    return;
  }

  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((cached) => {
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
