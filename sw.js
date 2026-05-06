/* ============================================================
   SERVICE WORKER — BackgroundSync PWA
   Handles: Push, Background Sync, Periodic Background Sync,
            Cache-first serving, IndexedDB writes
   ============================================================ */

const SW_VERSION = 'v1.0.0';
const CACHE_NAME = `bgsync-shell-${SW_VERSION}`;
const DATA_CACHE  = `bgsync-data-${SW_VERSION}`;

/* Shell assets to pre-cache on install */
const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/app.js',
  '/style.css',
  '/db.js',
  '/manifest.json',
  '/icons/icon-192x192.png',
  '/icons/icon-512x512.png',
];

/* ─── INSTALL ─────────────────────────────────────────────── */
self.addEventListener('install', (event) => {
  console.log('[SW] Installing', SW_VERSION);
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

/* ─── ACTIVATE ────────────────────────────────────────────── */
self.addEventListener('activate', (event) => {
  console.log('[SW] Activating', SW_VERSION);
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys
          .filter(k => k !== CACHE_NAME && k !== DATA_CACHE)
          .map(k => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

/* ─── FETCH (Cache-first for shell, network-first for API) ── */
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  /* API calls: network-first, fall back to data cache */
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(networkFirstWithCache(event.request));
    return;
  }

  /* Shell assets: cache-first */
  event.respondWith(
    caches.match(event.request)
      .then(cached => cached || fetch(event.request))
  );
});

async function networkFirstWithCache(request) {
  const cache = await caches.open(DATA_CACHE);
  try {
    const response = await fetch(request);
    if (response.ok) {
      cache.put(request, response.clone());
    }
    return response;
  } catch {
    const cached = await cache.match(request);
    if (cached) return cached;
    return new Response(JSON.stringify({ error: 'Offline', cached: false }), {
      headers: { 'Content-Type': 'application/json' }
    });
  }
}

/* ─── PUSH ────────────────────────────────────────────────── */
self.addEventListener('push', (event) => {
  console.log('[SW] Push received');

  let payload = { title: 'New update', body: 'Fresh data available', type: 'push', data: null };

  if (event.data) {
    try { payload = { ...payload, ...event.data.json() }; }
    catch { payload.body = event.data.text(); }
  }

  /* Show notification */
  const notifPromise = self.registration.showNotification(payload.title, {
    body: payload.body,
    icon: '/icons/icon-192x192.png',
    badge: '/icons/icon-72x72.png',
    tag: 'bgsync-push',
    renotify: true,
    data: { url: '/', payload },
    actions: [
      { action: 'open', title: 'Open app' },
      { action: 'dismiss', title: 'Dismiss' },
    ]
  });

  /* Write to IndexedDB and notify open clients */
  const dataPromise = writeEventToIDB({
    id: Date.now(),
    type: 'push',
    title: payload.title,
    body: payload.body,
    timestamp: new Date().toISOString(),
    data: payload.data,
  }).then(() => notifyClients({ type: 'PUSH_RECEIVED', payload }));

  event.waitUntil(Promise.all([notifPromise, dataPromise]));
});

/* ─── NOTIFICATION CLICK ──────────────────────────────────── */
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  if (event.action === 'dismiss') return;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      .then(clients => {
        const existing = clients.find(c => c.url.includes(self.location.origin));
        if (existing) return existing.focus();
        return self.clients.openWindow('/');
      })
  );
});

/* ─── BACKGROUND SYNC (one-off) ───────────────────────────── */
self.addEventListener('sync', (event) => {
  console.log('[SW] Background sync triggered:', event.tag);

  if (event.tag === 'sync-feed') {
    event.waitUntil(
      fetchAndCacheFeed('background-sync')
        .then(() => notifyClients({ type: 'SYNC_COMPLETE', trigger: 'background-sync' }))
    );
  }
});

/* ─── PERIODIC BACKGROUND SYNC ───────────────────────────── */
self.addEventListener('periodicsync', (event) => {
  console.log('[SW] Periodic sync triggered:', event.tag);

  if (event.tag === 'periodic-feed-refresh') {
    event.waitUntil(
      fetchAndCacheFeed('periodic-sync')
        .then(() => notifyClients({ type: 'SYNC_COMPLETE', trigger: 'periodic-sync' }))
    );
  }
});

/* ─── MESSAGE FROM CLIENT ─────────────────────────────────── */
self.addEventListener('message', (event) => {
  if (event.data?.type === 'SIMULATE_PUSH') {
    const payload = {
      id: Date.now(),
      type: 'push',
      title: '📡 Simulated Push',
      body: event.data.message || 'This is a simulated push event from the SW',
      timestamp: new Date().toISOString(),
      data: { simulated: true },
    };

    Promise.all([
      writeEventToIDB(payload),
      self.registration.showNotification(payload.title, {
        body: payload.body,
        icon: '/icons/icon-192x192.png',
        tag: 'bgsync-sim',
        data: { url: '/' }
      }),
      notifyClients({ type: 'PUSH_RECEIVED', payload })
    ]);
  }

  if (event.data?.type === 'SIMULATE_SYNC') {
    fetchAndCacheFeed('manual-trigger')
      .then(() => notifyClients({ type: 'SYNC_COMPLETE', trigger: 'manual-trigger' }));
  }
});

/* ─── HELPERS ─────────────────────────────────────────────── */

async function fetchAndCacheFeed(trigger) {
  /* In a real app this hits your actual API endpoint */
  const fakeEntry = {
    id: Date.now(),
    type: trigger,
    title: `Data refreshed via ${trigger}`,
    body: 'Service Worker fetched and cached new data while app may have been closed.',
    timestamp: new Date().toISOString(),
    data: { trigger, source: 'service-worker' },
  };
  await writeEventToIDB(fakeEntry);
  console.log('[SW] Feed cached for trigger:', trigger);
}

function writeEventToIDB(entry) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('bgsync-db', 1);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('events')) {
        const store = db.createObjectStore('events', { keyPath: 'id' });
        store.createIndex('timestamp', 'timestamp');
      }
    };
    req.onsuccess = (e) => {
      const db = e.target.result;
      const tx = db.transaction('events', 'readwrite');
      tx.objectStore('events').put(entry);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    };
    req.onerror = () => reject(req.error);
  });
}

async function notifyClients(message) {
  const clients = await self.clients.matchAll({ includeUncontrolled: true });
  clients.forEach(client => client.postMessage(message));
}
