// No application data, device tokens or pending actions live in the service worker.
const prefix = 'daydream-mobile-'
const legacyPrefix = 'agent-canvas-mobile-'
const cacheName = prefix + '0.10.0-mark2'
const shell = [
  '/',
  '/boot.js',
  '/app.js',
  '/state.js',
  '/view.js',
  '/style.css',
  '/manifest.webmanifest',
  '/icon-192.png',
  '/icon-512.png',
]

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(cacheName)
      await cache.addAll(
        shell.map(
          (path) =>
            new Request(path, {
              credentials: 'omit',
              redirect: 'error',
              cache: 'reload',
            }),
        ),
      )
      await self.skipWaiting()
    })(),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys()
      await Promise.all(
        keys
          .filter((k) => (k.startsWith(prefix) || k.startsWith(legacyPrefix)) && k !== cacheName)
          .map((k) => caches.delete(k)),
      )
      await self.clients.claim()
    })(),
  )
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  const url = new URL(req.url)
  if (
    req.method !== 'GET' ||
    url.origin !== self.location.origin ||
    url.search ||
    !shell.includes(url.pathname)
  )
    return
  event.respondWith(
    (async () => {
      const cache = await caches.open(cacheName)
      return (await cache.match(url.pathname)) || fetch(req)
    })(),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: 'window' })
      const tab = clients.find((c) => new URL(c.url).pathname === '/')
      if (!tab) return self.clients.openWindow('/')
      await tab.focus()
      tab.postMessage('mobile-home')
    })(),
  )
})
