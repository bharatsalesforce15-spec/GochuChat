const CACHE_NAME = "gochuchat-shell-v9";
const SHELL_ASSETS = [
  "/",
  "/styles.css?v=8",
  "/app.js?v=8",
  "/manifest.webmanifest",
  "/icon-192.png?v=9",
  "/icon-512.png?v=9",
  "/apple-touch-icon.png?v=9",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (
    event.request.method !== "GET" ||
    url.pathname.startsWith("/api/") ||
    url.pathname === "/healthz"
  ) {
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response && response.status === 200 && url.origin === self.location.origin) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});

self.addEventListener("push", (event) => {
  let payload = {
    title: "Gochuchat",
    body: "You have a new message",
    url: "/",
    room_code: "",
  };
  if (event.data) {
    try {
      payload = Object.assign(payload, event.data.json());
    } catch (_) {
      payload.body = event.data.text() || payload.body;
    }
  }

  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((windowClients) => {
        const hasVisibleFocus = windowClients.some(
          (client) => client.visibilityState === "visible" && client.focused
        );
        if (hasVisibleFocus) {
          return;
        }
        return self.registration.showNotification(payload.title || "Gochuchat", {
          body: payload.body || "New message",
          icon: "/icon-192.png?v=9",
          badge: "/icon-192.png?v=9",
          tag: payload.room_code ? `gochuchat-${payload.room_code}` : "gochuchat",
          renotify: true,
          data: { url: payload.url || "/" },
        });
      })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || "/";

  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((windowClients) => {
        for (const client of windowClients) {
          if (client.url.startsWith(self.location.origin) && "focus" in client) {
            if ("navigate" in client) {
              client.navigate(targetUrl).catch(() => {});
            }
            return client.focus();
          }
        }
        if (self.clients.openWindow) {
          return self.clients.openWindow(targetUrl);
        }
      })
  );
});
