// The PC is authoritative. Keep nothing in the Cache API or IndexedDB.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))
self.addEventListener('fetch', event => {
  if (event.request.method === 'GET' && new URL(event.request.url).origin === self.location.origin) {
    event.respondWith(fetch(event.request, { cache: 'no-store' }))
  }
})
self.addEventListener('push', event => {
  event.waitUntil(self.registration.showNotification('DayDream', {
    body: 'PC에서 공유한 실행의 상태가 바뀌었습니다.',
    tag: 'daydream-update', icon: '/icon.svg'
  }))
})
self.addEventListener('notificationclick', event => {
  event.notification.close()
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({type:'window'})
    for (const win of windows) {
      if (new URL(win.url).origin === self.location.origin) return win.focus()
    }
    return self.clients.openWindow('/')
  })())
})
