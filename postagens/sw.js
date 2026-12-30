self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let n = {};
  try { n = e.data.json(); } catch { /* aviso sem conteúdo */ }
  e.waitUntil(self.registration.showNotification(n.title || 'Bella Maria Posts', {
    body: n.body || '', icon: '/postagens/icon.png', data: { hash: n.group === 'fotos' ? '#/fotos' : n.group ? `#/post/${n.group}` : '#/' },
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const { hash } = e.notification.data;
  e.waitUntil((async () => {
    const [open] = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (!open) return self.clients.openWindow('/postagens/' + hash);
    open.postMessage({ hash });
    return open.focus();
  })());
});
