import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { logo } from '../ui.js'

const file = (name) => readFileSync(new URL('../' + name, import.meta.url))
const read = (name) => file(name).toString('utf8')
const pkg = JSON.parse(read('../package.json'))

test('DayDream identity and versions agree across the desktop and mobile entry points', () => {
  for (const dir of ['..', '../cli', '../shared', '../daemon', '.']) {
    const p = JSON.parse(read(dir + '/package.json'))
    assert.equal(p.version, pkg.version)
    assert.equal(p.private, true)
    assert.match(p.name, /^(?:daydream|@daydream\/(?:web|daemon|shared|cli))$/)
  }
  assert.ok(read('../shared/contracts.ts').includes("'" + pkg.version + "'"))
  assert.match(logo, /class="daydream-mark"/)
  assert.ok(read('styles.css').includes("url('/daydream.svg')"))
  assert.match(read('daydream.svg'), /aria-label="DayDream"/)
  for (const name of ['index.html', 'mobile/index.html']) assert.match(read(name), /<title>DayDream<\/title>/)
  const m = JSON.parse(read('mobile/manifest.webmanifest'))
  assert.equal(m.name, 'DayDream')
  assert.equal(m.short_name, m.name)
  assert.equal(m.id, '/')
  for (const i of m.icons) {
    const png = file('mobile' + i.src)
    assert.equal(png.toString('ascii', 1, 4), 'PNG')
    assert.equal(i.sizes, png.readUInt32BE(16) + 'x' + png.readUInt32BE(20))
  }
  const ico = file('daydream.ico')
  assert.equal(ico.readUInt16LE(2), 1)
  const sizes = []
  for (let i = 0; i < ico.readUInt16LE(4); i++) {
    const pos = 6 + 16 * i
    const start = ico.readUInt32LE(pos + 12)
    const png = ico.subarray(start, start + ico.readUInt32LE(pos + 8))
    const size = ico[pos] || 256
    sizes.push(size)
    assert.equal(png.readUInt32BE(16), size)
    assert.equal(png.readUInt32BE(20), size)
  }
  assert.deepEqual(sizes, [16, 24, 32, 48, 64, 128, 256])
})

test('PWA activation retires earlier DayDream and legacy shell caches only', async () => {
  const handlers = {},
    removed = []
  const previous = 'daydream-mobile-' + pkg.version
  const legacy = previous + '-mark2'
  let current, announced
  runInNewContext(read('mobile/sw.js'), {
    self: {
      clients: {
        claim: async () => {},
        matchAll: async ({ type }) => {
          assert.equal(type, 'window')
          return [{ postMessage: ({ type, version }) => { announced = { type, version } } }]
        },
      },
      addEventListener: (kind, fn) => (handlers[kind] = fn),
      skipWaiting: async () => {},
    },
    Request: class {},
    caches: {
      open: async (key) => {
        current = key
        return { addAll: async () => {} }
      },
      keys: async () => [current, 'other-site', 'agent-canvas-mobile-0.9.6', previous, legacy],
      delete: async (k) => removed.push(k),
    },
  })
  let ready
  handlers.install({ waitUntil: (p) => { ready = p } })
  await ready
  assert.ok(current.startsWith(previous + '-'))
  assert.notEqual(current, legacy)
  handlers.activate({
    waitUntil: (p) => {
      ready = p
    },
  })
  await ready
  assert.deepEqual(removed, ['agent-canvas-mobile-0.9.6', previous, legacy])
  assert.deepEqual(announced, {
    type: 'shell-version', version: JSON.parse(read('../shared/mobile-assets.json')).version,
  })
})
