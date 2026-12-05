// Service worker for --web-push: shows the notifications the hub sends and, when one is tapped,
// opens that agent. It caches nothing and doesn't handle any requests.
self.addEventListener('push', (ev) => {
  let d = {};
  try { d = ev.data.json(); } catch { /* not ours */ }
  ev.waitUntil(self.registration.showNotification(String(d.title || 'Agent Hub').slice(0, 120), {
    body: String(d.body || '').slice(0, 600),
    tag: typeof d.key === 'string' ? d.key : undefined,
    renotify: typeof d.key === 'string',
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    data: { key: typeof d.key === 'string' ? d.key : null },
  }));
});

self.addEventListener('notificationclick', (ev) => {
  ev.notification.close();
  const key = ev.notification.data?.key;
  const hash = key ? `#/live/${encodeURIComponent(key)}` : '#/';
  ev.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    const tab = list.find((c) => new URL(c.url).origin === self.location.origin);
    if (!tab) return self.clients.openWindow(new URL(hash, self.registration.scope).href);
    tab.postMessage({ open: hash });
    return tab.focus();
  }));
});
