/* Vael Service Worker — App Shell Cache + Web Push + Deep-Link Routing */

const CACHE_NAME = "vael-shell-v10";
const SHELL_URLS = [
  "/",
  "/manifest.webmanifest",
  "/icons/icon.svg",
  "/icons/icon-192-v4.png",
  "/icons/icon-192-v5.png",
  "/icons/icon-512-v5.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_URLS).catch(() => undefined))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Never cache or intercept API, WebSocket, or health endpoints
  if (
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/ws/") ||
    url.pathname === "/health" ||
    url.pathname === "/sw.js"
  ) {
    return;
  }

  // Navigation requests: network-first, fall back to cached app shell when offline
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            void caches.open(CACHE_NAME).then((cache) => cache.put("/", copy));
          }
          return res;
        })
        .catch(() => caches.match("/") || Response.error()),
    );
    return;
  }

  // Hashed static assets: cache-first with background network fallback
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches.match(req).then(
        (cached) =>
          cached ||
          fetch(req).then((res) => {
            if (res.ok) {
              const copy = res.clone();
              void caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
            }
            return res;
          }),
      ),
    );
    return;
  }

  // Icons: network-first so updated app icons propagate immediately (especially on iOS Safari)
  if (url.pathname.startsWith("/icons/") || url.pathname === "/apple-touch-icon.png") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            void caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req) || Response.error()),
    );
  }
});

self.addEventListener("push", (event) => {
  const swLang =
    (self.navigator && (self.navigator.languages?.[0] || self.navigator.language)) || "en";
  const defaultBody = /^zh\b/i.test(swLang)
    ? "Vael 中有新的动态等待查看。"
    : "You have an update waiting in Vael.";
  let payload = {
    title: "Vael",
    body: defaultBody,
    taskId: null,
    tag: "vael-general",
    badgeCount: undefined,
    url: "/",
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === "object") {
        payload = { ...payload, ...parsed };
      }
    } catch {
      const text = event.data.text();
      if (text) payload.body = text;
    }
  }

  const targetUrl =
    typeof payload.url === "string" && payload.url.length > 0
      ? payload.url
      : payload.taskId
        ? `/?task=${encodeURIComponent(payload.taskId)}`
        : "/";

  event.waitUntil(
    (async () => {
      if (
        typeof payload.badgeCount === "number" &&
        self.navigator &&
        "setAppBadge" in self.navigator
      ) {
        try {
          if (payload.badgeCount > 0) {
            await self.navigator.setAppBadge(payload.badgeCount);
          } else {
            await self.navigator.clearAppBadge();
          }
        } catch {
          // Ignore badge API errors on unsupported platforms
        }
      }

      await self.registration.showNotification(payload.title || "Vael", {
        body: payload.body || "",
        icon: "/icons/icon-192-v5.png",
        badge: "/icons/icon-192-v5.png",
        tag: payload.tag || "vael-general",
        renotify: true,
        data: {
          taskId: payload.taskId ?? null,
          url: targetUrl,
        },
      });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const taskId = typeof data.taskId === "string" && data.taskId.length > 0 ? data.taskId : null;
  const targetUrl =
    typeof data.url === "string" && data.url.length > 0
      ? data.url
      : taskId
        ? `/?task=${encodeURIComponent(taskId)}`
        : "/";

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ("focus" in client) {
          if (taskId) {
            client.postMessage({ type: "vael:open-task", taskId });
          }
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});
