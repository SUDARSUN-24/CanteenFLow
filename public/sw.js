// Service worker used only to show the "Your order is ready" notification
// (Android Chrome needs one for page notifications). No caching, no push.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

// Tapping the notification brings the order page back (or opens it).
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/orders';
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
    const same = wins.find((w) => w.url === url) || wins.find((w) => new URL(w.url).origin === self.location.origin);
    return same ? same.focus() : self.clients.openWindow(url);
  }));
});
