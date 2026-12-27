self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', event => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { title: 'Twiggy Genie', body: event.data?.text() ?? 'Order update available.' };
  }
  const title = payload.title || 'Twiggy Genie';
  const options = {
    body: payload.body || 'Tap to check your live order timeline.',
    icon: payload.icon || '/images/logo.svg',
    badge: payload.badge || '/images/favicon.ico',
    tag: payload.tag || 'twiggy-order',
    renotify: Boolean(payload.renotify),
    vibrate: [120, 60, 120],
    data: payload.data || { url: '/#orders' },
    actions: [{ action: 'track', title: 'Track order' }],
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const data = event.notification.data || {};
  const targetUrl = data.url || '/#orders';
  event.waitUntil((async () => {
    const windowClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windowClients) {
      if (new URL(client.url).origin === self.location.origin) {
        await client.focus();
        client.postMessage({ type: 'OPEN_ORDER', orderId: data.orderId ?? null });
        return;
      }
    }
    await self.clients.openWindow(targetUrl);
  })());
});
