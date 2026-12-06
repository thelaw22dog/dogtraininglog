const CACHE_NAME = "dog-relationship-tracker-v22";
const APP_SHELL = [
  "./index.html",
  "./training.html",
  "./training.js",
  "./reports.html",
  "./login.html",
  "./create-account.html",
  "./user-agreement.html",
  "./settings.html",
  "./storage.js",
  "./pwa-register.js",
  "./manifest.webmanifest",
  "./icon.svg",
  "./apple-touch-icon.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await Promise.all(APP_SHELL.map(async (asset) => {
        const url = new URL(asset, self.registration.scope);
        url.searchParams.set("cache-bust", CACHE_NAME);
        const response = await fetch(new Request(url, { cache: "reload" }));
        if (!response.ok) {
          throw new Error(`Failed to cache app shell resource ${asset}: ${response.status}`);
        }
        if (new URL(response.url).pathname !== url.pathname) return;
        url.searchParams.delete("cache-bust");
        await cache.put(url, response);
      }));
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key.startsWith("dog-relationship-tracker-") && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin ||
      url.pathname.includes("/api/")) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).then((response) => {
        if (response.ok) {
          if (new URL(response.url).pathname === url.pathname) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
        }
        return response;
      }).catch(async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        const fallback = await caches.match("./index.html");
        if (fallback) return fallback;
        return new Response("The app is not available offline yet.", {
          status: 503,
          headers: { "Content-Type": "text/plain; charset=utf-8" }
        });
      })
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) =>
      cached || fetch(request).then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      })
    )
  );
});
