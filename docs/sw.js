/* Greens Journal service worker.
   Makes the site installable and lets it open even with a weak connection.
   Network first: you always get the newest version when online.
   Your journal data (Supabase) is never cached here; it always comes live from your database. */
const CACHE = "greens-journal-shell-v2";
const SHELL = ["/greens-journal/", "/greens-journal/manifest.webmanifest", "/greens-journal/icons/icon-192.png?v=2"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("greens-journal-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin || !url.pathname.startsWith("/greens-journal/")) return;
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && res.type === "basic") {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(async () => (await caches.match(req)) || (req.mode === "navigate" ? caches.match("/greens-journal/") : Response.error()))
  );
});
