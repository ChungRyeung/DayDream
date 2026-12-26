import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'

test('hidden phone clears the private view and reconnects only under a fresh device grant', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const nodes = {}
  for (const name of ['page', 'top', 'dock', 'sheet', 'notice']) {
    nodes['#' + name] = Object.assign(new EventTarget(), {
      innerHTML: '', querySelector() {}, close() {}, replaceChildren() { this.innerHTML = '' },
    })
  }
  const document = Object.assign(new EventTarget(), {
    querySelector: key => nodes[key], querySelectorAll: () => [], hidden: false, visibilityState: 'visible',
  })
  const show = async visible => {
    document.hidden = !visible
    document.visibilityState = visible ? 'visible' : 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
    await setImmediate()
  }
  const streams = []
  let id = 'first'
  class Stream extends EventTarget {
    constructor(url) { super(); this.url = url; streams.push(this) }
    close() { this.closed = true }
    send() {
      const cursor = '1'.repeat(64)
      const run = { id: 'a', title: 'Private project', state: 'running', allowedActions: [] }
      this.onmessage({ lastEventId: cursor, data: JSON.stringify({ cursor, runs: [run], flows: [] }) })
    }
  }
  const fetch = async (url, options) => {
    assert.equal(url, '/api/session')
    assert.equal(options.cache, 'no-store')
    const device = { id, expiresAt: new Date(Date.now() + 5000).toISOString() }
    return { ok: !!id, status: id ? 200 : 401, json: async () => ({ device, csrfToken: 'test' }) }
  }
  const mocks = {
    document, window: new EventTarget(), navigator: { onLine: true },
    localStorage: { getItem: () => null }, fetch, EventSource: Stream,
  }
  for (const [key, value] of Object.entries(mocks)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key])
  }
  const app = await import('../mobile/app.js')
  app.start()
  await setImmediate()
  const page = nodes['#page']
  streams[0].send()
  assert.match(page.innerHTML, /Private project/)
  await show(false)
  assert.ok(streams[0].closed)
  streams[0].send()
  assert.equal(page.innerHTML, '')
  id = 'second'
  await show(true)
  assert.equal(streams[1].url, '/api/events')
  streams[1].send()
  assert.match(page.innerHTML, /Private project/)
  await show(false)
  await show(true)
  assert.match(streams[2].url, /^\/api\/events\?after=1{64}$/)
  streams[2].send()
  await show(false)
  id = undefined
  await show(true)
  streams[2].send()
  assert.match(page.innerHTML, /id="pair"/)
  assert.doesNotMatch(page.innerHTML, /Private project/)
  assert.equal(streams.length, 3)

  id = 'third'
  app.start()
  await setImmediate()
  streams[3].send()
  assert.match(page.innerHTML, /Private project/)
  t.mock.timers.tick(5000)
  assert.ok(streams[3].closed)
  assert.match(page.innerHTML, /id="pair"/)
  assert.doesNotMatch(page.innerHTML, /Private project/)
})
