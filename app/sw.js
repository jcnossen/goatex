// sw.js -- the editor without a server: everything it loads is kept here (served at /sw.js).
//
// With TeX in the browser (localtex.js) the editor needs the server only to save. This service
// worker makes the rest work without it, including a reload: the app (page, scripts, the wasm
// engine) and what the editor fetches are kept in Cache Storage. Content that never changes for
// its URL (display lists by hash, the TeX tree's files, font outlines, metrics) is served from the
// cache first; the rest from the network first, the cache when the network fails. The POSTs that
// open a repository or document are answered the same way (kept under a key made of the body).
// Edits and saves are never answered from the cache (localtex.js retries saves itself).
const CACHE = 'gtx-app-v1';
const APP = '/__app';          // the page itself, whatever its query (navigations)
const SHELL = ['/static/texlayout.js', '/static/preview.js', '/static/localtex.js', '/static/conflicts.js', '/static/comments.js', '/static/agentview.js', '/static/merge.js', '/static/localproj.js', '/static/templates.js', '/static/references.js', '/static/figures.js', '/static/cm.js',
               '/static/texworker.js', '/static/goat.svg', '/static/goat-180.png', '/static/site.webmanifest'];
const IMMUTABLE = /^\/api\/(doc\/(dl|font|tfm|vf)|tex\/file)$/;
const NETWORK_ONLY = /^\/(auth\/|oauth\/|mcp|\.well-known\/|api\/agent|api\/file\/version|api\/doc\/(views|edit|cursor|locate)|api\/git\/(commit|push|pull))/;   // (saves are POSTs: never cached)
const CDN_PATH = /^\/(e\/[0-9a-f]+\/[\w.-]+|[tp]\/[0-9a-f]+)$/;
const POST_CACHED = /^\/api\/(open|doc\/open)$/;

// installed: keep the app at once (not only what later loads happen to fetch)
self.addEventListener('install', (e) => e.waitUntil((async () => {
  const cache = await caches.open(CACHE);
  try { const r = await fetch('/', {credentials: 'same-origin'}); if (r.ok) await cache.put(APP, r); } catch (err) { /* offline */ }
  await Promise.all(SHELL.concat(['/api/me']).map(async (u) => { try { const r = await fetch(u); if (r.ok) await cache.put(u, r); } catch (err) { /* */ } }));
  await self.skipWaiting();
})()));
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

async function networkFirst(e, req, key) {
  const cache = await caches.open(CACHE);
  try {
    const r = await fetch(req);
    if (r.ok) { const copy = r.clone(); e.waitUntil(cache.put(key || req, copy).catch(() => {})); }
    return r;
  } catch (err) {
    const hit = await cache.match(key || req, {ignoreVary: true});
    if (hit) return hit;
    throw err;
  }
}

async function cacheFirst(e, req) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req, {ignoreVary: true});
  if (hit) return hit;
  const r = await fetch(req);
  if (r.ok) { const copy = r.clone(); e.waitUntil(cache.put(req, copy).catch(() => {})); }
  return r;
}

async function postKey(req) {
  const body = await req.clone().text();
  const d = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(body));
  const hex = [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
  return new Request(new URL(req.url).pathname + '?__post=' + hex);
}

self.addEventListener('fetch', (e) => {
  const req = e.request, url = new URL(req.url);
  // (the copy of the engine and TeX's files on Cloudflare R2, r2mirror.py: named by content, kept
  // here too, for offline)
  if (url.origin !== location.origin) {
    if (req.method === 'GET' && CDN_PATH.test(url.pathname)) e.respondWith(cacheFirst(e, req));
    return;
  }
  if (NETWORK_ONLY.test(url.pathname)) return;
  // (a preamble's files: texworker.js keeps them one by one, by hash; the answers themselves not, here
  // either -- without the server the project's list has what they gave)
  if (url.pathname === '/api/tex/deps') return;
  if (req.method === 'POST') {
    if (POST_CACHED.test(url.pathname)) e.respondWith(postKey(req).then((key) => networkFirst(e, req, key)));
    return;
  }
  if (req.method !== 'GET') return;
  if (req.mode === 'navigate') {   // the page: one copy, served for any query or hash
    if (url.pathname !== '/') return;   // (another page, e.g. /privacy: not the app's copy)
    e.respondWith(networkFirst(e, req, APP));
    return;
  }
  if (url.pathname === '/api/tex/manifest' || url.pathname === '/api/doc/raw') {
    e.respondWith(networkFirst(e, req));
  } else if (IMMUTABLE.test(url.pathname) || ((url.pathname.startsWith('/wasm/') || url.pathname === '/api/tex/pack') && url.searchParams.has('v'))) {
    e.respondWith(cacheFirst(e, req));
  } else {
    e.respondWith(networkFirst(e, req));
  }
});
