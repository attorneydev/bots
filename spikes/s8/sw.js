self.addEventListener('push', (e) => {
  let d = { title: 'S8 push', body: 'received' };
  try { if (e.data) d = e.data.json(); } catch {}
  e.waitUntil(self.registration.showNotification(d.title, { body: d.body }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(clients.openWindow('/?speak=1'));
});
