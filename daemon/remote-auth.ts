import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { createRequire } from 'node:module'
import { id, looksSecret, Problem } from '../shared/contracts.ts'
import { z } from '../shared/flow.ts'
import { sha } from '../shared/local.ts'
import type { Store } from './store.ts'
import {m8} from './rust-host.ts'
import {mobileRule} from './rust-remote.ts'

const deviceKind = 'remote-device'
export const pendingMobileKind = 'remote-device-unconfirmed'
const cookie = '__Host-ac-device'
const lifetime = 30 * 24 * 60 * 60
const pairLifetime = 5 * 60 * 1000
const secret = () => randomBytes(32).toString('base64url')
const validSecret = /^[A-Za-z0-9_-]{43}$/
const empty = z.strictObject({})
const claim = z.strictObject({
  token: z.string().regex(validSecret),
  name: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .regex(/^[^\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]+$/u)
    .refine((s) => !looksSecret(s)),
})
const approval = z.strictObject({ code: z.string().regex(/^\d{6}$/) })
const param = (req: FastifyRequest) => id.parse((req.params as { id: string }).id)
const iso = (time = Date.now()) => new Date(time).toISOString()

type Device = {
  id: string
  name: string
  origin: string
  tokenHash: string
  generation: number
  createdAt: string
  lastSeen: string
  expiresAt: string
  revokedAt?: string
}

type Pair = {
  id: string
  origin: string
  status: 'pending' | 'awaiting_pc' | 'approved' | 'denied' | 'complete' | 'expired'
  expiresAt: string
  failed: number
  tokenHash?: string
  claimHash?: string
  name?: string
  code?: string
}

function equal(a: string, b: string) {
  return Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b))
}
function matches(token: unknown, hash?: string) {
  return !!hash && typeof token === 'string' && validSecret.test(token) && equal(sha(token), hash)
}

function deviceStatus(d: Device,generation=d.generation) {
  if(m8)return mobileRule<'active'|'revoked'|'expired'>('device',{
    revoked:!!d.revokedAt,live:Date.parse(d.expiresAt)>Date.now(),generation:d.generation===generation
  })
  if (d.revokedAt) return 'revoked'
  return Date.parse(d.expiresAt) > Date.now() ? 'active' : 'expired'
}

// Pending decisions may outlive a listener. Recheck the persisted device at
// the actual deadline, including when the PC reconciles after a restart.
export function registered(store: Store, id: string) {
  const d = store.find<Device>(deviceKind, id)
  if(m8)return d&&deviceStatus(d,store.find<number>('remote-auth','generation')??0)==='active'?d:undefined
  if (
    d &&
    deviceStatus(d) === 'active' &&
    d.generation === (store.find<number>('remote-auth', 'generation') ?? 0)
  )
    return d
}
function csrf(d: Device, token: string) {
  return createHmac('sha256', token)
    .update('ac-csrf-v1\n' + d.origin + '\n' + d.id)
    .digest('base64url')
}
function cookieValue(value: string, maxAge: number) {
  return cookie + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + maxAge
}
function session(d: Device, token: string) {
  return {
    device: { id: d.id, name: d.name, lastSeen: d.lastSeen, expiresAt: d.expiresAt },
    csrfToken: csrf(d, token),
  }
}

// No pending grant survives a daemon restart. Each transition is synchronous so two
// owner windows or two receivers cannot win the same decision or delivery.
export class RemoteAuth {
  private store: Store
  private origin: () => string | undefined
  private onRevoke: (id?: string) => void
  private pair?: Pair

  constructor(store: Store, origin: () => string | undefined, onRevoke: (id?: string) => void) {
    this.store = store
    this.origin = origin
    this.onRevoke = onRevoke
  }

  private generation() {
    return this.store.find<number>('remote-auth', 'generation') ?? 0
  }

  // All pairing transitions are synchronous. Delivering credentials still
  // waits for the device row to commit, so an interrupted save cannot claim
  // the one-time receiver's code without actually issuing the session.
  private transition(p:Pair,action:'read'|'approve'|'deny'|'claim'|'complete',matched=true){
    const result=mobileRule<{state:Pair['status'];failed:number;error:string}>('pair',{
      phase:p.status,failed:p.failed,expired:!(Date.parse(p.expiresAt)>Date.now()),action,matched,
    })
    if(action!=='complete')p.status=result.state
    p.failed=result.failed
    if(['denied','expired'].includes(result.state)){
      delete p.tokenHash
      delete p.code
    }
    if(result.error)throw new Problem(result.error==='PAIR_LIMIT'?429:403,result.error)
    return result.state
  }

  private device(id: string) {
    const d = registered(this.store, id)
    if (d && d.origin === this.origin()) return d
  }

  assertActive(id: string) {
    if (!this.device(id)) throw new Problem(401, 'DEVICE_REQUIRED')
  }

  private identify(req: FastifyRequest) {
    const fields = (req.headers.cookie ?? '')
      .split(';')
      .map((s) => s.trim())
      .filter((s) => s.startsWith(cookie + '='))
    if (fields.length !== 1) return
    const parts = fields[0].slice(cookie.length + 1).split('.')
    if (parts.length !== 2 || !id.safeParse(parts[0]).success) return
    const d = this.device(parts[0])
    if (d && matches(parts[1], d.tokenHash)) return { d, token: parts[1] }
  }

  private authenticate(req: FastifyRequest) {
    const credentials = this.identify(req)
    if (!credentials) throw new Problem(401, 'DEVICE_REQUIRED')
    const { d, token } = credentials
    if (req.method !== 'GET') {
      const header = req.headers['x-csrf-token']
      if (typeof header !== 'string' || !equal(header, csrf(d, token)))
        throw new Problem(403, 'CSRF_REQUIRED')
    }
    // Coalesce heartbeats, but record every new session load.
    if (Date.now() - Date.parse(d.lastSeen) >= 30_000 || req.routeOptions.url === '/api/session') {
      d.lastSeen = iso()
      this.store.save(deviceKind, d.id, d)
    }
    return credentials
  }

  requireDevice(req: FastifyRequest) {
    return this.authenticate(req).d.id
  }

  invalidatePair() {
    this.pair = undefined
  }

  private retire(d: Device, at = iso()) {
    this.store.save(deviceKind, d.id, { ...d, revokedAt: at, tokenHash: '' })
    // Drop only the phone's temporary delivery index. PC command history
    // remains available to the owner for recovery and idempotency.
    this.store.save(pendingMobileKind, d.id, null)
  }

  private revoke(deviceId: string) {
    const d = this.store.find<Device>(deviceKind, deviceId)
    if (!d) throw new Problem(404, 'DEVICE_NOT_FOUND')
    if (d.revokedAt) return
    this.store.tx(() => this.retire(d))
    this.invalidatePair()
    this.onRevoke(d.id)
  }

  rotate() {
    this.store.tx(() => {
      this.store.save('remote-auth', 'generation', this.generation() + 1)
      for (const key of this.store.keys(deviceKind)) {
        const d = this.store.read<Device>(deviceKind, key)
        if (!d.revokedAt) this.retire(d)
      }
    })
    this.invalidatePair()
    this.onRevoke()
  }

  createPair() {
    const origin = this.origin()
    if (!origin || !origin.startsWith('https://') || new URL(origin).origin !== origin)
      throw new Problem(409, 'REMOTE_DISABLED')
    const token = secret()
    const url = origin + '/#pair=' + token
    const QRCode: typeof import('qrcode') = createRequire(import.meta.url)('qrcode')
    const { modules } = QRCode.create(url, { errorCorrectionLevel: 'M' })
    const matrix = Array.from({ length: modules.size }, (_, y) =>
      Array.from({ length: modules.size }, (_, x) => Boolean(modules.get(y, x))),
    )
    const p: Pair = {
      id: randomUUID(),
      status: 'pending',
      origin,
      tokenHash: sha(token),
      expiresAt: iso(Date.now() + pairLifetime),
      failed: 0,
    }
    this.pair = p
    return { id: p.id, status: p.status, expiresAt: p.expiresAt, matrix, url }
  }

  private current() {
    const p = this.pair
    if (!p || p.origin !== this.origin()) {
      this.invalidatePair()
      return
    }
    if(m8)this.transition(p,'read')
    else if (Date.now() >= Date.parse(p.expiresAt) && !['denied', 'complete'].includes(p.status)) {
      p.status = 'expired'
      delete p.tokenHash
      delete p.code
    }
    return p
  }

  private pending(pairId: string) {
    const p = this.current()
    if (!p || pairId !== p.id || p.status === 'expired') throw new Problem(410, 'PAIR_EXPIRED')
    if (!['pending', 'awaiting_pc'].includes(p.status)) throw new Problem(409, 'PAIR_DECIDED')
    return p
  }

  private failed(p: Pair) {
    if (++p.failed >= 6) {
      p.status = 'denied'
      delete p.tokenHash
      delete p.code
      throw new Problem(429, 'PAIR_LIMIT')
    }
    throw new Problem(403, 'PAIR_MISMATCH')
  }

  private receive(req: FastifyRequest) {
    const p = this.current()
    if (!p || p.id !== param(req)) throw new Problem(410, 'PAIR_EXPIRED')
    if (!matches(req.headers['x-pair-claim'], p.claimHash)) throw new Problem(403, 'CLAIM_REQUIRED')
    return p
  }

  private devices() {
    const p = this.current()
    return {
      devices: this.store.keys(deviceKind).map((key) => {
        const d = this.store.read<Device>(deviceKind, key)
        return {
          id: d.id,
          name: d.name,
          createdAt: d.createdAt,
          expiresAt: d.expiresAt,
          lastSeen: d.lastSeen,
          revokedAt: d.revokedAt,
          status: deviceStatus(d,m8?this.generation():d.generation),
        }
      }),
      pairing: p && { id: p.id, name: p.name, code: p.code, expiresAt: p.expiresAt, status: p.status },
    }
  }

  register(pc: FastifyInstance, remote: FastifyInstance) {
    pc.get('/api/devices', async () => this.devices())
    pc.post('/api/pairing', async (req) => {
      empty.parse(req.body)
      const { id, status, expiresAt, matrix } = this.createPair()
      return { id, status, expiresAt, matrix }
    })
    pc.post('/api/pairing/:id/approve', async (req) => {
      const p = this.pending(param(req))
      if (p.status !== 'awaiting_pc' || !p.code) throw new Problem(409, 'PAIR_NOT_CLAIMED')
      const { code } = approval.parse(req.body)
      if(m8)this.transition(p,'approve',equal(p.code,code))
      else{
        if (!equal(p.code, code)) this.failed(p)
        p.status = 'approved'
      }
      delete p.code
      return { ok: true }
    })
    pc.post('/api/pairing/:id/deny', async (req) => {
      empty.parse(req.body)
      const p = this.pending(param(req))
      if(m8)this.transition(p,'deny')
      else{
        p.status = 'denied'
        delete p.tokenHash
        delete p.code
      }
      return { ok: true }
    })
    pc.post('/api/devices/:id/revoke', async (req) => {
      empty.parse(req.body)
      this.revoke(param(req))
      return { ok: true }
    })
    pc.post('/api/tokens/rotate', async (req) => {
      empty.parse(req.body)
      this.rotate()
      return { ok: true }
    })

    remote.post('/api/pairing/claim', async (req) => {
      const p = this.current()
      if (!p || p.status !== 'pending') throw new Problem(410, 'PAIR_EXPIRED')
      const { token, name } = claim.parse(req.body)
      if(m8)this.transition(p,'claim',matches(token,p.tokenHash))
      else if (!matches(token, p.tokenHash)) this.failed(p)
      const claimToken = secret()
      delete p.tokenHash
      p.claimHash = sha(claimToken)
      p.code = String(randomInt(1_000_000)).padStart(6, '0')
      p.name = name
      if(!m8)p.status = 'awaiting_pc'
      p.failed = 0
      return { id: p.id, status: p.status, name, code: p.code, expiresAt: p.expiresAt, claimToken }
    })
    remote.get('/api/pairing/:id/status', async (req) => {
      const p = this.receive(req)
      return { status: p.status, expiresAt: p.expiresAt }
    })
    remote.post('/api/pairing/:id/complete', async (req, reply) => {
      empty.parse(req.body)
      const p = this.receive(req)
      const status=m8?this.transition(p,'complete'):'complete'
      if (p.status === 'expired') throw new Problem(410, 'PAIR_EXPIRED')
      if (p.status !== 'approved' || !p.name) throw new Problem(409, 'PAIR_NOT_APPROVED')
      const old = this.identify(req)?.d
      const token = secret()
      const now = Date.now()
      const d: Device = {
        id: randomUUID(),
        name: p.name,
        origin: p.origin,
        tokenHash: sha(token),
        generation: this.generation(),
        createdAt: iso(now),
        lastSeen: iso(now),
        expiresAt: iso(now + lifetime * 1000),
      }
      this.store.tx(() => {
        if (old) this.retire(old, iso(now))
        this.store.save(deviceKind, d.id, d)
      })
      p.status = status
      delete p.claimHash
      if (old) this.onRevoke(old.id)
      reply.header('set-cookie', cookieValue(d.id + '.' + token, lifetime))
      return session(d, token)
    })
    remote.get('/api/session', async (req) => {
      const { d, token } = this.authenticate(req)
      return session(d, token)
    })
    remote.post('/api/logout', async (req, reply) => {
      empty.parse(req.body)
      this.revoke(this.requireDevice(req))
      reply.header('set-cookie', cookieValue('', 0))
      return { ok: true }
    })
  }
}
