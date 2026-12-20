// ForexSight Service Worker — required for iOS PWA notifications and offline shell.

// v600 — base II is now the site at '/'. The cache name MUST change on this
// promotion: the activate handler deletes every cache whose key is not CACHE,
// so bumping the name is what evicts the precached old shell. Without this
// bump, anyone with the PWA installed would keep being served the old '/' and
// '/app.js' from forexsight-cf-v392 indefinitely, and would never see the new
// site no matter how many times they opened it.
// __BUILD__ is rewritten by tools/deploy.sh on every single deploy.
//
// This matters more than it looks. A browser only installs a new service worker
// when the BYTES of this file change. The cache name used to be bumped by hand,
// so any deploy that did not happen to touch this file produced no worker
// update at all — and an installed phone app went on serving the old shell from
// cache indefinitely, no matter how many times it was opened. Stamping the
// build here means every deploy changes these bytes, so every deploy reaches
// the phone. skipWaiting() + clients.claim() below then make it take effect
// immediately instead of waiting for every tab to close.
const BUILD = '__BUILD__';
const CACHE = 'forexsight-' + BUILD;
const SHELL = ['/', '/index.html', '/v2/base.js', '/v2/base.css', '/v2/commands.js', '/v2/knowledge.js', '/manifest.json', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'];

self.addEventListener('install', (event) => {
  // v391b — nuke ALL old caches on install so a fresh app.js always wins
  // instead of the SW serving cached-stale code. Was: old caches lingered
  // until activate; new: install itself deletes them.
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)));
    } catch {}
    try {
      const c = await caches.open(CACHE);
      await Promise.all(SHELL.map(async (url) => {
        try { await c.add(url); } catch { /* per-file */ }
      }));
    } catch {}
  })());
  self.skipWaiting();
});
// v246 — Catch any unhandled error inside the SW so it doesn't get killed
// and forced to re-register. Same idea as the page-side error handlers.
self.addEventListener('error', (e) => {
  try { console.warn('[sw global error]', e.message || 'unknown'); } catch {}
});
self.addEventListener('unhandledrejection', (e) => {
  try { console.warn('[sw unhandled promise]', e.reason && e.reason.message || String(e.reason)); } catch {}
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
      .then(async () => {
        // Tell any open page that a new build is live, so it can refresh itself
        // rather than sitting on the old code until the user happens to reopen.
        try {
          const cs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
          for (const c of cs) c.postMessage({ type: 'sw-updated', build: BUILD });
        } catch {}
      })
  );
});

// Lets the page ask the worker which build it is running.
self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'which-build') {
    try { e.source.postMessage({ type: 'build', build: BUILD }); } catch {}
  }
});

// NETWORK-FIRST strategy with cache fallback.
//
// Why: cache-first kept iOS PWA users stuck on old code for days because the
// SW always served the cached app.js/style.css and never checked for updates.
// Network-first means online users get fresh code on every load (with the
// cache transparently updated as backup), and offline users still get the
// last cached shell so the app keeps working without internet.
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.pathname.startsWith('/api/')) return; // always go network for data
  if (url.pathname === '/reset.html') return;   // reset tool MUST be live, never cached
  if (url.pathname === '/signals.html' || url.pathname === '/signals') return; // standalone signals viewer
  if (event.request.method !== 'GET') return;

  // Only handle same-origin GETs we care about
  if (url.origin !== self.location.origin) return;

  event.respondWith((async () => {
    // 1. Try network first with a short timeout — fresh code wins.
    try {
      const networkRes = await Promise.race([
        fetch(event.request),
        new Promise((_, rej) => setTimeout(() => rej(new Error('sw-timeout')), 4500)),
      ]);
      if (networkRes && networkRes.ok) {
        // Update cache in the background for offline fallback
        try {
          const copy = networkRes.clone();
          const cache = await caches.open(CACHE);
          cache.put(event.request, copy);
        } catch {}
        return networkRes;
      }
      // Non-OK network response — fall through to cache
      const cached = await caches.match(event.request);
      return cached || networkRes;
    } catch (e) {
      // 2. Network failed (offline / timeout) → serve from cache
      const cached = await caches.match(event.request);
      return cached || new Response('offline', { status: 503 });
    }
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  // Build a deep-link URL with the pair + direction so the app can auto-open
  // that signal's modal. Was just '/' which dumped you on the home grid with
  // no way to find the signal that fired the alert.
  const data = event.notification.data || {};
  const pair = data.pair || '';
  const direction = data.direction || '';
  // URL-encode pair (it has '/') so the param survives intact: e.g. EUR%2FUSD
  let targetUrl = data.url || '/';
  if (pair) {
    const sep = targetUrl.includes('?') ? '&' : '?';
    targetUrl += `${sep}signal=${encodeURIComponent(pair)}${direction ? '&dir=' + direction : ''}`;
  }
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      for (const w of wins) {
        if (w.url.includes(self.location.host)) {
          w.focus();
          if ('navigate' in w) w.navigate(targetUrl);
          // Also post a message so the page can react immediately even if
          // navigate() is a no-op (some PWA contexts don't navigate).
          try { w.postMessage({ type: 'open-signal', pair, direction }); } catch {}
          return;
        }
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});

// Allow the page to trigger a notification via postMessage (path used when
// `new Notification()` is unavailable, e.g. inside an iOS PWA).
// Also supports SKIP_WAITING for the "Update now" banner — when the page
// detects a waiting SW and the user taps update, it tells us to activate.
self.addEventListener('message', (event) => {
  const t = event.data?.type;
  if (t === 'SKIP_WAITING') { self.skipWaiting(); return; }
  if (t === 'show-notification') {
    const { title, options } = event.data;
    self.registration.showNotification(title, options || {});
  }
});

// ════════════════════════════════════════════════════════════════════════
// PUSH EVENT — server-initiated Web Push delivery.
// This is THE mechanism that wakes up the SW when the user's phone is
// locked + app closed. iOS Safari (16.4+) supports Web Push only through
// the home-screen PWA, only with VAPID, and only after the user explicitly
// granted notification permission. The OS holds a persistent connection
// to our push service (APNs on iOS) so when our server sends an encrypted
// push payload, the OS wakes the SW briefly to display the notification.
// ════════════════════════════════════════════════════════════════════════
self.addEventListener('push', (event) => {
  let payload;
  try { payload = event.data ? event.data.json() : {}; }
  catch { payload = { title: 'ForexSight', body: event.data ? event.data.text() : '' }; }

  const title = payload.title || 'ForexSight signal';
  // STRONGER default vibrate — was [30,50,30,50,30] (~150ms, 3 short buzzes
  // easy to miss). Now [200,80,80,60,100,60,120] (~720ms, long initial pulse
  // + 3 sharp follow-ups). Direction-aware if payload specifies it.
  const isBuy = (payload.data && payload.data.direction === 'BUY') ||
                (payload.direction === 'BUY');
  const defaultVibrate = isBuy
    ? [200, 80, 80, 60, 100, 60, 120]
    : [200, 80, 120, 60, 100, 60, 80];
  const options = {
    body: payload.body || '',
    icon: payload.icon || '/icon-192.png',
    badge: payload.badge || '/icon-192.png',
    tag: payload.tag || 'fxsight-signal',
    renotify: true,
    requireInteraction: payload.requireInteraction !== false,
    silent: false,
    vibrate: payload.vibrate || defaultVibrate,
    data: payload.data || { url: payload.url || '/' },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

// pushsubscriptionchange — fired when the browser invalidates the existing
// subscription (e.g. after a long offline period). We just notify the page
// next time it opens to re-subscribe.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open('forexsight-state');
      await cache.put(
        new Request('https://fxs.local/sub-needs-refresh'),
        new Response('1', { headers: { 'cache-control': 'max-age=86400' } })
      );
    } catch {}
  })());
});
