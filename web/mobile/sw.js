// No application data, device tokens or pending actions live in the service worker.
const prefix = 'daydream-mobile-'
const legacyPrefix = 'agent-canvas-mobile-'
const mobileVersion = '1.19.0-mobile-9'
const cacheName = prefix + mobileVersion
const shell = [
  '/',
  '/boot.js',
  '/app.js',
  '/state.js',
  '/view.js',
  '/language.js',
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
      for(const page of await self.clients.matchAll({type:'window'})){
        page.postMessage({type:'shell-version',version:mobileVersion})
      }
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

// Optional browser-scheduled reminders. The endpoint returns only generic
// categories and the browser supplies its HttpOnly device cookie.
self.addEventListener('periodicsync',event=>{
  const prefix='daydream-status-'
  if(!event.tag.startsWith(prefix))return
  event.waitUntil((async()=>{
    const reg=self.registration
    const known={
      waiting:'내 응답이 필요합니다.',question:'개인 봇의 질문이 있습니다.',
      failed:'실행 또는 검사 결과를 확인하세요.',recovery:'PC에서 복구가 필요합니다.'
    }
    const remove=async()=>reg.periodicSync.unregister(event.tag)
    if(!(await reg.periodicSync.getTags()).includes(event.tag))return
    const pages=await self.clients.matchAll({type:'window'})
    if(pages.some(c=>c.visibilityState==='visible'))return
    const reply=await fetch('/api/background',{credentials:'same-origin',cache:'no-store',redirect:'error',
      signal:AbortSignal.timeout(15000)})
    if(reply.status===401||reply.status===403){
      for(const n of await reg.getNotifications())if(n.tag.startsWith('canvas-'))n.close()
      return remove()
    }
    if(!reply.ok)return
    const {categories}=await reply.json()
    if(!Array.isArray(categories)||!(await reg.periodicSync.getTags()).includes(event.tag))return
    const topics=event.tag.slice(prefix.length).split('.').filter(k=>Object.hasOwn(known,k))
    const pending=topics.filter(k=>categories.includes(k))
    const shown=await reg.getNotifications()
    for(const n of shown)if(n.tag.startsWith('canvas-')&&topics.includes(n.tag.slice(7))&&
      !pending.includes(n.tag.slice(7)))n.close()
    for(const key of pending)if(!shown.some(n=>n.tag==='canvas-'+key))
      await reg.showNotification('DayDream',{body:known[key],tag:'canvas-'+key,icon:'/icon-192.png'})
  })().catch(()=>{}))
})
// Treat every push as an opaque signal. Never read supplied content, fetch
// a run, or derive a navigation target or command from a notification.
self.addEventListener('push', (event) => {
  event.waitUntil(self.registration.showNotification('DayDream', {
    body: 'PC에 새 알림이 있습니다',
    icon: '/icon-192.png',
    tag: 'daydream-push',
  }))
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
