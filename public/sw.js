self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim())); // nothing is cached, so taking over is safe
self.addEventListener('fetch', () => {});

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data.json(); } catch { /* no payload */ }
  e.waitUntil(self.registration.showNotification(d.title || 'Bots', { body: d.body || '', tag: d.url || '/', data: { url: d.url || '/' } }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = e.notification.data?.url || '/';
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then((ws) => {
    const w = ws[0];
    if (!w) return clients.openWindow(url);
    return w.focus().then(() => w.navigate(url)).catch(() => clients.openWindow(url));
  }));
});
