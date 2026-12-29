/* MUSICA v1.6.1 Service Worker (network-first app shell + cache-first static assets) */
const CACHE_NAME = 'musica-v1.6.1-shell-final';
const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './glass-engine.js',
  './app.js',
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

function isAppShellRequest(req, url) {
  if (req.mode === 'navigate') return true;
  const path = url.pathname;
  return (
    path.endsWith('/') ||
    path.endsWith('/index.html') ||
    path.endsWith('/app.js') ||
    path.endsWith('/styles.css') ||
    path.endsWith('/glass-engine.js') ||
    path.endsWith('/manifest.json')
  );
}

function fallbackIndex() {
  return caches.match('./index.html').then((cached) => cached || Response.error());
}

function networkFirst(req) {
  return fetch(req, { cache: 'no-cache' })
    .then((resp) => {
      if (resp && resp.ok) {
        const copy = resp.clone();
        const url = new URL(req.url);
        // Normalize versioned shell asset keys so offline fallback stays consistent
        caches.open(CACHE_NAME).then((cache) => {
          cache.put(req, copy.clone());
          if (url.search && isAppShellRequest(req, url)) {
            cache.put(url.origin + url.pathname, copy);
          }
        }).catch(() => null);
      }
      return resp;
    })
    .catch(() =>
      caches.match(req, { ignoreSearch: true }).then((cached) => cached || fallbackIndex())
    );
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Never cache sw.js itself
  if (url.pathname.endsWith('/sw.js')) return;

  if (isAppShellRequest(req, url)) {
    event.respondWith(networkFirst(req));
    return;
  }

  // Cache-First for icons / static media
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
