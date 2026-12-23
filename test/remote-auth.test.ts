import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { RemoteAuth } from '../daemon/remote-auth.ts'
import { Store } from '../daemon/store.ts'
import { Problem } from '../shared/contracts.ts'

const fastify = createRequire(new URL('../daemon/package.json', import.meta.url))(
  'fastify',
) as () => Parameters<RemoteAuth['register']>[0]
const origin = 'https://pc.example.test'
type Fields = Record<string, string>

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'ac-auth-'))
  const store = new Store(home)
  const revoked: (string | undefined)[] = []
  let site: string | undefined = origin
  const auth = new RemoteAuth(
    store,
    () => site,
    (id) => revoked.push(id),
  )
  const pc = fastify()
  const phone = fastify()
  t.after(async () => {
    await Promise.all([pc.close(), phone.close()])
    store.close()
    await rm(home, { recursive: true, force: true })
  })
  for (const server of [pc, phone])
    server.setErrorHandler((err, _, reply) => {
      if (err instanceof Problem) return reply.code(err.status).send({ error: err.message })
      return reply
        .code(err instanceof Error && err.name === 'ZodError' ? 400 : 500)
        .send({ error: 'unexpected' })
    })
  auth.register(pc, phone)
  phone.post('/api/write', async (req) => ({ id: auth.requireDevice(req) }))
  function request(app: typeof pc) {
    return async (path: string, payload?: object, headers: Fields = {}, expected = 200) => {
      const response = await app.inject({
        method: payload ? 'POST' : 'GET',
        url: '/api/' + path,
        payload,
        headers,
      })
      assert.equal(response.statusCode, expected, path)
      if (expected !== 200) assert.ok(!response.headers['set-cookie'])
      return response
    }
  }
  const owner = request(pc)
  const mobile = request(phone)
  async function claim() {
    const { id, url } = auth.createPair()
    const token = new URL(url).hash.slice('#pair='.length)
    const input = { name: '테스트 폰', token }
    const r = await mobile('pairing/claim', input)
    assert.ok(!r.headers['set-cookie'])
    const { claimToken, code, status } = r.json()
    assert.equal(status, 'awaiting_pc')
    assert.match(code, /^\d{6}$/)
    return {
      input,
      id,
      path: 'pairing/' + id + '/',
      claimToken,
      headers: { 'x-pair-claim': claimToken },
      code,
    }
  }
  async function pair(cookie?: string) {
    const { path, headers, code } = await claim()
    await owner(path + 'approve', { code })
    const complete = await mobile(path + 'complete', {}, cookie ? { ...headers, cookie } : headers)
    const { device, csrfToken } = complete.json()
    return { id: device.id, cookie: String(complete.headers['set-cookie']).split(';')[0], csrfToken }
  }
  return { auth, store, owner, mobile, claim, pair, revoked, changeSite: (next?: string) => (site = next) }
}

test('QR uses an expiring URL fragment only. The PC and status APIs omit secrets.', async (t) => {
  const { auth, owner, changeSite } = await fixture(t)
  changeSite()
  await owner('pairing', {}, {}, 409)
  changeSite('http://plain.example.test')
  await owner('pairing', {}, {}, 409)
  changeSite(origin)
  const { url, expiresAt } = auth.createPair()
  assert.ok(url.startsWith(origin + '/#pair=') && new URL(url).search === '')
  const remaining = Date.parse(expiresAt) - Date.now()
  assert.ok(remaining > 299_000 && remaining <= 300_000)
  const { matrix, ...qr } = (await owner('pairing', {})).json()
  assert.ok(
    matrix.length >= 21 &&
      matrix.every(
        (row: boolean[]) => row.length === matrix.length && row.every((v) => typeof v === 'boolean'),
      ),
  )
  assert.deepEqual(Object.keys(qr).sort(), ['expiresAt', 'id', 'status'])
  assert.deepEqual((await owner('devices')).json(), { devices: [], pairing: qr })
  await owner('pairing/' + qr.id + '/deny', {})
  assert.equal((await owner('devices')).json().pairing.status, 'denied')
})

test('P3-2, V57: one claim, one PC decision and one browser-bound delivery only', async (t) => {
  const { owner, mobile, claim, store } = await fixture(t)
  const { input, id, path, claimToken, headers, code } = await claim()
  await mobile('pairing/claim', input, {}, 410)
  const pending = (await owner('devices')).json()
  assert.deepEqual(pending.devices, [])
  assert.equal(pending.pairing.id, id)
  assert.equal(pending.pairing.code, code)
  await mobile(path + 'status', undefined, {}, 403)
  await mobile(path + 'complete', {}, headers, 409)
  await owner(path + 'approve', { code: code === '000000' ? '111111' : '000000' }, {}, 403)
  await owner(path + 'approve', { code })
  await owner(path + 'approve', { code }, {}, 409)
  await owner(path + 'deny', {}, {}, 409)
  await mobile(path + 'complete', {}, { 'x-pair-claim': input.token }, 403)
  await mobile(path + 'complete', {}, { 'x-pair-claim': code }, 403)
  const status = await mobile(path + 'status', undefined, headers)
  assert.ok(!status.headers['set-cookie'])
  assert.deepEqual(status.json(), { status: 'approved', expiresAt: pending.pairing.expiresAt })
  const r = await mobile(path + 'complete', {}, headers)
  const cookie = String(r.headers['set-cookie'])
  assert.ok(cookie.startsWith('__Host-ac-device='))
  for (const attr of ['Path=/', 'Secure', 'HttpOnly', 'SameSite=Strict', 'Max-Age=2592000'])
    assert.ok(cookie.split('; ').includes(attr))
  const token = cookie.split(';')[0].split('.')[1]
  assert.ok(/^[\w-]{43}$/.test(token) && !r.body.includes(token))
  await mobile(path + 'complete', {}, headers, 403)
  const devices = await owner('devices')
  assert.equal(devices.json().devices.length, 1)
  const records = JSON.stringify(store.db.prepare('SELECT * FROM objects').all())
  for (const value of [input.token, claimToken, token, r.json().csrfToken]) {
    assert.ok(!devices.body.includes(value))
    assert.ok(!records.includes(value))
  }
})

test('Expired, replaced, denied or exhausted pairing cannot issue a session', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { auth, owner, mobile, claim } = await fixture(t)
  const x = await claim()
  await owner(x.path + 'approve', { code: x.code })
  t.mock.timers.tick(300_000)
  assert.equal((await mobile(x.path + 'status', undefined, x.headers)).json().status, 'expired')
  await mobile(x.path + 'complete', {}, x.headers, 410)
  const y = await claim()
  await owner(y.path + 'deny', {})
  assert.equal((await mobile(y.path + 'status', undefined, y.headers)).json().status, 'denied')
  await owner(y.path + 'approve', { code: y.code }, {}, 409)
  await mobile(y.path + 'complete', {}, y.headers, 409)
  const z = await claim()
  await owner(z.path + 'approve', { code: z.code })
  auth.createPair()
  await mobile(z.path + 'complete', {}, z.headers, 410)
  for (let n = 1; n <= 6; n++) await mobile('pairing/claim', y.input, {}, n === 6 ? 429 : 403)
  assert.equal((await owner('devices')).json().pairing.status, 'denied')
})

test('V58: refresh, per-device CSRF, origin binding and session replacement', async (t) => {
  const { auth, changeSite, owner, mobile, pair, revoked } = await fixture(t)
  const a = await pair()
  const b = await pair()
  const { cookie } = a
  await mobile('session', undefined, {}, 401)
  const result = await mobile('session', undefined, { cookie })
  assert.ok(result.json().csrfToken === a.csrfToken)
  await mobile('write', {}, { cookie }, 403)
  await mobile('write', {}, { cookie, 'x-csrf-token': b.csrfToken }, 403)
  await mobile('write', {}, { cookie, 'x-csrf-token': a.csrfToken })
  await mobile('session', undefined, { cookie: cookie + '; ' + b.cookie }, 401)
  changeSite('https://other.example.test')
  await mobile('session', undefined, { cookie }, 401)
  changeSite(origin)
  const c = await pair(cookie)
  assert.deepEqual(revoked, [a.id])
  assert.throws(() => auth.assertActive(a.id), /DEVICE_REQUIRED/)
  await mobile('session', undefined, { cookie }, 401)
  await mobile('write', {}, { cookie: c.cookie, 'x-csrf-token': a.csrfToken }, 403)
  await mobile('logout', {}, { cookie: c.cookie }, 403)
  const logout = await mobile('logout', {}, { cookie: c.cookie, 'x-csrf-token': c.csrfToken })
  assert.ok(String(logout.headers['set-cookie']).includes('Max-Age=0'))
  await mobile('session', undefined, { cookie: c.cookie }, 401)
  assert.deepEqual(revoked, [a.id, c.id])
  assert.equal(
    (await owner('devices')).json().devices.filter((d: { status: string }) => d.status === 'active').length,
    1,
  )
})

test('Revocation cuts one device, rotation cuts all and neither leaves a QR behind', async (t) => {
  const { auth, owner, mobile, claim, pair, revoked } = await fixture(t)
  const a = await pair()
  const b = await pair()
  const x = await claim()
  await owner('devices/' + a.id + '/revoke', {})
  assert.deepEqual(revoked, [a.id])
  assert.throws(() => auth.assertActive(a.id), /DEVICE_REQUIRED/)
  await mobile('write', {}, { cookie: a.cookie, 'x-csrf-token': a.csrfToken }, 401)
  await mobile(x.path + 'status', undefined, x.headers, 410)
  await mobile('session', undefined, { cookie: b.cookie })
  const y = await claim()
  await owner(y.path + 'approve', { code: y.code })
  await owner('tokens/rotate', {})
  assert.deepEqual(revoked, [a.id, undefined])
  assert.throws(() => auth.assertActive(b.id), /DEVICE_REQUIRED/)
  await mobile('session', undefined, { cookie: b.cookie }, 401)
  await mobile(y.path + 'complete', {}, y.headers, 410)
  const { devices, pairing } = (await owner('devices')).json()
  assert.equal(pairing, undefined)
  assert.ok(devices.every((d: { revokedAt: string }) => d.revokedAt))
  auth.assertActive((await pair()).id)
})

test('Active sessions survive daemon reload, have a last-use timestamp and expire even while connected', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { auth, owner, mobile, store, pair } = await fixture(t)
  const a = await pair()
  const restarted = new RemoteAuth(
    store,
    () => origin,
    () => {},
  )
  restarted.assertActive(a.id)
  t.mock.timers.tick(50000)
  await mobile('session', undefined, { cookie: a.cookie })
  const d = (await owner('devices')).json().devices[0]
  assert.equal(Date.parse(d.lastSeen) - Date.parse(d.createdAt), 50000)
  t.mock.timers.tick(30 * 24 * 60 * 60 * 1000 - 50000)
  assert.throws(() => auth.assertActive(a.id), /DEVICE_REQUIRED/)
  await mobile('session', undefined, { cookie: a.cookie }, 401)
  assert.equal((await owner('devices')).json().devices[0].status, 'expired')
})
