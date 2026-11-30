const CACHE_NAME = 'detour-app-v1';

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  if (request.headers.has('Authorization')) return;
  const url = new URL(request.url);
  // Never cache dynamic or authenticated API requests.
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return;
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(request);
      const network = fetch(request).then((response) => {
        const cacheControl = (response.headers.get('Cache-Control') || '').toLowerCase();
        const cacheable = response.ok && response.type === 'basic' &&
          !cacheControl.includes('no-store') && !cacheControl.includes('private');
        if (cacheable) {
          void cache.put(request, response.clone()).catch((error) => {
            console.warn('Service worker cache write skipped:', error);
          });
        }
        return response;
      }).catch((error) => {
        console.warn('Service worker network fetch failed:', error);
        if (cached) return cached;
        return new Response('Offline — please reconnect.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      });
      return cached ?? network;
    })
  );
});
