/* Service Worker:
 * 1. Precaches app shell & official speed camera bundle (/data/cameras.min.json)
 * 2. Applies lightweight LRU Runtime Cache ONLY to map tiles the user has viewed
 *    (bounded to MAX_TILE_ENTRIES to prevent bloating storage and reduce flicker in tunnels).
 */

const SHELL_CACHE = "tw-convoy-shell-v2";
const DATA_CACHE = "tw-convoy-data-v1";
const TILE_CACHE = "tw-convoy-tiles-lru-v1";
const MAX_TILE_ENTRIES = 180;

const SHELL_URLS = ["./", "./index.html", "./manifest.webmanifest", "./icon.svg"];
const DATA_URLS = ["./data/cameras.min.json", "./data/stats.json"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    Promise.all([
      caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL_URLS).catch(() => undefined)),
      caches.open(DATA_CACHE).then((c) => c.addAll(DATA_URLS).catch(() => undefined)),
    ]).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  const keep = new Set([SHELL_CACHE, DATA_CACHE, TILE_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => !keep.has(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function isMapTileRequest(url) {
  return (
    /\/\d+\/\d+\/\d+(\.(png|jpg|jpeg|webp|pbf|mvt))?(\?.*)?$/i.test(url.pathname) ||
    url.hostname.includes("tile.openstreetmap.org") ||
    url.hostname.includes("maptiler.com") ||
    url.hostname.includes("stadiamaps.com")
  );
}

async function putWithLru(cacheName, request, response, maxEntries) {
  const cache = await caches.open(cacheName);
  // Re-inserting refreshes recency in Cache key order
  await cache.delete(request);
  await cache.put(request, response);
  const keys = await cache.keys();
  if (keys.length > maxEntries) {
    const excess = keys.length - maxEntries;
    for (let i = 0; i < excess; i++) {
      await cache.delete(keys[i]);
    }
  }
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // 1. Speed camera dataset: Network-first with immediate local cache fallback
  if (url.pathname.includes("/data/")) {
    event.respondWith(
      fetch(req)
        .then((resp) => {
          if (resp.ok) {
            const clone = resp.clone();
            caches.open(DATA_CACHE).then((c) => c.put(req, clone));
          }
          return resp;
        })
        .catch(() => caches.match(req))
    );
    return;
  }

  // 2. Viewed map tiles: LRU runtime cache (stale-while-revalidate / cache fallback)
  if (isMapTileRequest(url)) {
    event.respondWith(
      caches.open(TILE_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        const networkPromise = fetch(req)
          .then((resp) => {
            if (resp && (resp.ok || resp.type === "opaque")) {
              putWithLru(TILE_CACHE, req, resp.clone(), MAX_TILE_ENTRIES);
            }
            return resp;
          })
          .catch(() => null);

        if (cached) {
          // Refresh LRU order in background
          putWithLru(TILE_CACHE, req, cached.clone(), MAX_TILE_ENTRIES);
          return cached;
        }
        const net = await networkPromise;
        if (net) return net;
        return new Response("", { status: 503, statusText: "Tile Offline" });
      })
    );
    return;
  }

  // 3. Same-origin app shell: network-first with cache fallback
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(req)
        .then((resp) => {
          if (resp.ok) {
            const clone = resp.clone();
            caches.open(SHELL_CACHE).then((c) => c.put(req, clone));
          }
          return resp;
        })
        .catch(() => caches.match(req))
    );
  }
});
