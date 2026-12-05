const PREFIX = 'agentability-';
const SHELL = `${PREFIX}shell-v1`;
const PAGES = `${PREFIX}pages-v1`;
const ASSETS = `${PREFIX}assets-v1`;
const REFRESHES = `${PREFIX}refreshes-v1`;
const OFFLINE = '/offline.html';
const PAGE_LIMIT = 40;
const ASSET_LIMIT = 32;
const PAGE_MAX_AGE = 30 * 60 * 1000;
const SAVED_AT = 'X-Agentability-Saved-At';
const privatePath = /^\/(?:api|auth|mcp|__|_app|\.well-known)(?:[\/.]|$)/i;
const updates = new Set();
let pageWrites = Promise.resolve();

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL).then((cache) => cache.add(new Request(OFFLINE, { cache: 'reload' }))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key.startsWith(PREFIX) && ![SHELL, PAGES, ASSETS, REFRESHES].includes(key)).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

function pageURL(value) {
  const url = new URL(value, self.location.origin);
  if (url.origin !== self.location.origin || privatePath.test(decodeURIComponent(url.pathname))) return null;
  url.searchParams.delete('source');
  url.hash = '';
  return url;
}

function cacheablePage(response) {
  return response.status === 200 && !response.redirected && /^text\/html\b/i.test(response.headers.get('Content-Type') || '') &&
    !/\b(?:no-store|private)\b/i.test(response.headers.get('Cache-Control') || '');
}

function savePage(url, response) {
  if (!cacheablePage(response)) return Promise.resolve();
  const copy = response.clone();
  const work = pageWrites.then(async () => {
    const cache = await caches.open(PAGES);
    const headers = new Headers(copy.headers);
    headers.set(SAVED_AT, String(Date.now()));
    await cache.put(url.href, new Response(copy.body, { status: copy.status, headers }));
    const keys = await cache.keys();
    if (keys.length <= PAGE_LIMIT) return;
    const saved = await Promise.all(keys.map(async (key) => ({ key, stamp: Number((await cache.match(key)).headers.get(SAVED_AT)) })));
    saved.sort((a, b) => a.stamp - b.stamp);
    await Promise.all(saved.slice(0, keys.length - PAGE_LIMIT).map(({ key }) => cache.delete(key)));
  });
  pageWrites = work.catch(() => {});
  return pageWrites;
}

async function cachedPage(url, liveError) {
  const page = await caches.match(url.href, { cacheName: PAGES });
  return page || await caches.match(OFFLINE, { cacheName: SHELL }) || liveError || Response.error();
}

async function navigation(event, url) {
  try {
    const response = await fetch(event.request, { cache: 'no-cache' });
    if (response.status >= 500) return cachedPage(url, response);
    event.waitUntil(savePage(url, response));
    return response;
  } catch {
    return cachedPage(url);
  }
}

async function asset(event) {
  const request = event.request;
  const existing = await caches.match(request, { cacheName: ASSETS });
  if (existing) return existing;
  const response = await fetch(request);
  if (response.ok && !response.redirected && !/\bno-store\b/i.test(response.headers.get('Cache-Control') || '')) {
    const copy = response.clone();
    event.waitUntil((async () => {
      const cache = await caches.open(ASSETS);
      await cache.put(request, copy);
      const keys = await cache.keys();
      await Promise.all(keys.slice(0, Math.max(0, keys.length - ASSET_LIMIT)).map((key) => cache.delete(key)));
    })().catch(() => {}));
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  let url;
  try { url = pageURL(request.url); } catch { return; }
  if (!url) return;
  if (request.mode === 'navigate' && url.pathname === OFFLINE) {
    event.respondWith(caches.match(OFFLINE, { cacheName: SHELL }).then((response) => response || fetch(request)));
  } else if (request.mode === 'navigate') {
    event.respondWith(navigation(event, url));
  } else if (/^\/(?:check|webmcp|app)\.js$/.test(url.pathname) && /^[a-f0-9]{10}$/.test(url.searchParams.get('v') || '')) {
    event.respondWith(asset(event));
  }
});

async function keepPage(url) {
  if (updates.has(url.href)) return;
  updates.add(url.href);
  try {
    const saved = await caches.match(url.href, { cacheName: PAGES });
    if (Date.now() - Number(saved?.headers.get(SAVED_AT)) < PAGE_MAX_AGE) return;
    // Persist refresh attempts across worker restarts, including failures.
    const refreshes = await caches.open(REFRESHES);
    const recent = (response) => Date.now() - Number(response?.headers.get(SAVED_AT)) < PAGE_MAX_AGE;
    if (recent(await refreshes.match(url.href))) return;
    const keys = await refreshes.keys();
    await Promise.all(keys.map(async (key) => {
      if (!recent(await refreshes.match(key))) await refreshes.delete(key);
    }));
    await refreshes.put(url.href, new Response(null, { headers: { [SAVED_AT]: String(Date.now()) } }));
    const response = await fetch(url, { headers: { Accept: 'text/html' }, redirect: 'error' });
    await savePage(url, response);
  } catch { /* Navigation still works from the previous cache entry. */ }
  finally { updates.delete(url.href); }
}

self.addEventListener('message', (event) => {
  if (event.data?.type !== 'keep-page' || typeof event.data.url !== 'string' || event.source?.type !== 'window') return;
  let url;
  try {
    url = pageURL(event.data.url);
    // Client.url is the URL at document creation. History API changes update
    // the page's location without changing that value in the service worker.
    if (!url || url.pathname === OFFLINE || !pageURL(event.source.url)) return;
  } catch { return; }
  event.waitUntil(keepPage(url));
});

self.addEventListener('push', (event) => {
  let data;
  try { data = event.data?.json(); } catch { return; }
  if (!data || typeof data.url !== 'string' || typeof data.title !== 'string' || typeof data.body !== 'string') return;
  let url;
  try { url = pageURL(data.url); } catch { return; }
  if (!url) return;
  event.waitUntil(self.registration.showNotification(data.title, {
    body: data.body,
    icon: '/icon-192.png',
    badge: '/icon-monochrome-192.png',
    tag: typeof data.tag === 'string' ? data.tag : '',
    data: { url: url.href },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  let url;
  try { url = pageURL(event.notification.data?.url || '/'); } catch { return; }
  if (!url) return;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const exact = windows.find((client) => client.url === url.href);
    if (exact) return exact.focus();
    for (const client of windows) {
      if (!pageURL(client.url)) continue;
      try {
        const moved = await client.navigate(url.href);
        if (moved) return moved.focus();
      } catch { /* Open the destination if this client has closed. */ }
    }
    return self.clients.openWindow(url.href);
  })());
});
