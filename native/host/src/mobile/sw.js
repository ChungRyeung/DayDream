// The PC is authoritative. Only a generic retry prompt works offline.
// Never persist prompts, responses, review tickets, device IDs or paths.
const version = '@VERSION@'
const attention = 'daydream-attention'
const en = () => !self.navigator.language.startsWith('ko')
const title = () => en() ? 'A shared run needs attention on your PC.' : '공유한 실행을 PC에서 확인하세요.'
const offline = () => new Response(
  '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><title>DayDream</title><main><h1>DayDream</h1><p>' +
  (en() ? 'PC offline. Requests are never automatically retried.' : 'PC에 연결할 수 없습니다. 요청은 자동으로 재전송되지 않습니다.') +
  '</p><a href="/">' + (en() ? 'Reconnect' : '다시 연결') + '</a></main>',
  {headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; base-uri 'none'; frame-ancestors 'none'"}})
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))
self.addEventListener('fetch', event => {
  if (event.request.method === 'GET' && new URL(event.request.url).origin === self.location.origin) {
    const live = fetch(event.request, { cache: 'no-store' })
    const entry = event.request.mode==='navigate' && ['/','/index.html'].includes(new URL(event.request.url).pathname)
    event.respondWith(entry ? live.catch(offline) : live)
  }
})
self.addEventListener('push', event => {
  event.waitUntil(self.registration.showNotification('DayDream', {
    body: title(),
    tag: 'daydream-update', icon: '/icon.svg'
  }))
})
self.addEventListener('periodicsync', event => {
  if (event.tag !== attention) return
  event.waitUntil((async () => {
    const response=await fetch('/api/mobile/attention',{headers:{'X-DayDream-Mobile':version},credentials:'same-origin',redirect:'error',cache:'no-store'})
    if ([403,412].includes(response.status)) return self.registration.periodicSync.unregister(attention)
    if (!response.ok || response.headers.get('X-DayDream-Mobile')!==version) return
    const status=await response.json()
    if (status.waiting) await self.registration.showNotification('DayDream',{body:title(),tag:'daydream-update',icon:'/icon.svg'})
  })())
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
