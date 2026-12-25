/* FloodForge Progressive Web App Service Worker */
const SHELL_CACHE = 'floodforge-shell-v4';

const APP_SHELL_ASSETS = [
  '/static/manifest.json',
  '/img/floodforge-logo.png',
  '/static/img/icon-192.png',
  '/static/img/icon-512.png',
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then(cache =>
        Promise.all(
          APP_SHELL_ASSETS.map(url => cache.add(url).catch(() => null))
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches
      .keys()
      .then(keys =>
        Promise.all(
          keys
            .filter(key => key !== SHELL_CACHE)
            .map(oldKey => caches.delete(oldKey))
        )
      )
      .then(() => self.clients.claim())
  );
});

function isImmutableMediaAsset(url) {
  return (
    url.pathname.endsWith('.png') ||
    url.pathname.endsWith('.jpg') ||
    url.pathname.endsWith('.svg') ||
    url.pathname.endsWith('.ico') ||
    url.pathname.endsWith('manifest.json')
  );
}

function isCodeAsset(url) {
  return url.pathname.endsWith('.css') || url.pathname.endsWith('.js');
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Always network-first for live telemetry, weather nowcasting, drains, and A* routing
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(
      fetch(request).catch(
        () =>
          new Response(
            JSON.stringify({
              status: 'offline',
              offline: true,
              message: 'Network unavailable — live flood telemetry requires connectivity.',
            }),
            {
              status: 503,
              headers: { 'Content-Type': 'application/json' },
            }
          )
      )
    );
    return;
  }

  // Never cache the service worker script itself in the shell cache
  if (url.pathname.endsWith('/sw.js')) return;

  // Always network-first for CSS/JS so UI and logic updates appear immediately
  if (isCodeAsset(url)) {
    event.respondWith(
      fetch(request)
        .then(resp => {
          if (resp && resp.ok && resp.type === 'basic') {
            const copy = resp.clone();
            caches.open(SHELL_CACHE).then(cache => cache.put(request, copy).catch(() => { }));
          }
          return resp;
        })
        .catch(() => caches.match(request))
    );
    return;
  }

  // Static binary icons & manifest: cache-first / stale-while-revalidate
  if (isImmutableMediaAsset(url)) {
    event.respondWith(
      caches.open(SHELL_CACHE).then(cache =>
        cache.match(request, { ignoreSearch: true }).then(cached => {
          const networkUpdate = fetch(request)
            .then(resp => {
              if (resp && resp.ok && resp.type === 'basic') {
                cache.put(request, resp.clone()).catch(() => { });
              }
              return resp;
            })
            .catch(() => null);

          if (cached) {
            event.waitUntil(networkUpdate);
            return cached;
          }
          return networkUpdate.then(resp => resp || new Response('', { status: 504 }));
        })
      )
    );
    return;
  }

  // HTML page navigations: network-first with cached shell fallback
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then(resp => {
          if (resp && resp.ok && resp.type === 'basic') {
            const copy = resp.clone();
            caches.open(SHELL_CACHE).then(cache => cache.put(request, copy).catch(() => { }));
          }
          return resp;
        })
        .catch(() => caches.match(request, { ignoreSearch: true }).then(c => c || caches.match('/')))
    );
  }
});
