const CACHE_NAME = 'detour-app-v2';
const IS_NATIVE_SHELL =
  self.location.origin === 'https://localhost' ||
  self.location.origin === 'http://localhost' ||
  self.location.origin === 'capacitor://localhost' ||
  self.location.origin === 'ionic://localhost';

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  if (IS_NATIVE_SHELL) {
    // Native Capacitor APKs bundle assets locally; purge any legacy WebView cache and self-unregister.
    event.waitUntil(
      caches.keys()
        .then((keys) => Promise.all(keys.map((key) => caches.delete(key))))
        .then(() => self.registration.unregister())
        .then(() => self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
        .then((clients) => Promise.all(clients.map((client) => client.navigate(client.url))))
        .catch((error) => {
          console.warn('Native service worker cleanup failed:', error);
        })
    );
    return;
  }

  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (IS_NATIVE_SHELL) return;
  const { request } = event;
  if (request.method !== 'GET') return;
  if (request.headers.has('Authorization')) return;
  const url = new URL(request.url);
  // Never cache dynamic or authenticated API requests.
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return;
  if (url.origin !== self.location.origin) return;

  const isDocument = request.mode === 'navigate' || url.pathname === '/' || url.pathname.endsWith('/index.html');

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const storeIfCacheable = (response) => {
        const cacheControl = (response.headers.get('Cache-Control') || '').toLowerCase();
        const cacheable = response.ok && response.type === 'basic' &&
          !cacheControl.includes('no-store') && !cacheControl.includes('private');
        if (cacheable) {
          void cache.put(request, response.clone()).catch((error) => {
            console.warn('Service worker cache write skipped:', error);
          });
        }
        return response;
      };

      // Network-first for HTML navigations so deploys appear on the very first reload.
      if (isDocument) {
        try {
          const fresh = await fetch(request, { cache: 'no-cache' });
          return storeIfCacheable(fresh);
        } catch (error) {
          console.warn('Service worker document fetch failed; trying cache:', error);
          const fallback = await cache.match(request);
          if (fallback) return fallback;
          return new Response('Offline — please reconnect.', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        }
      }

      const cached = await cache.match(request);
      const network = fetch(request).then(storeIfCacheable).catch((error) => {
        console.warn('Service worker asset fetch failed:', error);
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
