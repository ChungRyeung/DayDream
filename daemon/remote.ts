import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { extname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from '../shared/flow.ts'
import { host, id, Problem } from '../shared/contracts.ts'
import type { Engine } from './engine.ts'
import { RemoteAuth } from './remote-auth.ts'
import { RemoteScope, denied } from './remote-scope.ts'
import { snapshot, detail } from './remote-view.ts'
import { RemoteCommands } from './remote-commands.ts'
import type { BotService } from './bots.ts'

const toggleRoute = '/api/bot-automations/:id/toggle'
const headers = {
  'cache-control': 'no-store',
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; manifest-src 'self'; worker-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(),microphone=(),geolocation=()',
}
const mime: Record<string, string> = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
}
const assets = [
  'index.html',
  'boot.js',
  'app.js',
  'view.js',
  'state.js',
  'style.css',
  'sw.js',
  'manifest.webmanifest',
  'icon-192.png',
  'icon-512.png',
]
function web(app: FastifyInstance) {
  const root = fileURLToPath(new URL('../web/mobile/', import.meta.url))
  for (const name of assets) {
    const path = join(root, name)
    const meta = lstatSync(path, { throwIfNoEntry: false })
    if (
      !meta?.isFile() ||
      meta.nlink !== 1 ||
      meta.size > 2048 * 1024 ||
      relative(path, realpathSync.native(path))
    )
      continue
    const bytes = readFileSync(path)
    for (const url of name === 'index.html' ? ['/', '/index.html'] : ['/' + name]) {
      app.get(url, async (_, res) => res.type(mime[extname(name)]).send(bytes))
    }
  }
}
const share = z.strictObject({ id, shared: z.boolean() })
const config = z.discriminatedUnion('enabled', [
  z.strictObject({ enabled: z.literal(false) }),
  z.strictObject({ enabled: z.literal(true), origin: z.string().max(512), port: z.number().default(8766) }),
])
function normalized(value: string) {
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && url.hostname && [url.origin, url.origin + '/'].includes(value))
      return url.origin
  } catch {}
  throw new Problem(400, 'REMOTE_ORIGIN_INVALID')
}
const param = (req: FastifyRequest) => id.parse((req.params as { id: string }).id)
type Audit = { at: string; device?: string; route: string; method: string; status: number }
export class Remote {
  app = Fastify({ logger: false, bodyLimit: 48 * 1024, exposeHeadRoutes: false, trustProxy: false })
  scope: RemoteScope
  auth: RemoteAuth
  commands: RemoteCommands
  private listener?: Server
  private changing = false
  private origin?: string
  private port = 8766
  private streams = new Map<ServerResponse, string>()
  private audit: Audit[] = []
  constructor(pc: FastifyInstance, engine: Engine, token: string, bots: BotService) {
    const app = this.app
    const scope = (this.scope = new RemoteScope(engine, () => this.dropBuffered()))
    const auth = (this.auth = new RemoteAuth(
      engine.store,
      () => this.origin,
      (id) => this.disconnect(id),
    ))
    const commands = (this.commands = new RemoteCommands(pc, token, scope, auth, bots))
    const devices = new WeakMap<FastifyRequest, string>()
    const device = (req: FastifyRequest) => devices.get(req) ?? denied()
    app.addHook('onRequest', async (req, reply) => {
      reply.headers(headers)
      const h = req.headers,
        origin = this.origin
      if (
        !origin ||
        engine.stopped ||
        h.host !== new URL(origin).host ||
        req.url.includes('?') ||
        h['x-canvas'] !== undefined ||
        (h['x-forwarded-proto'] !== undefined && h['x-forwarded-proto'] !== 'https') ||
        (h.origin !== undefined && h.origin !== origin)
      )
        denied()
      const route = req.routeOptions.url
      if (!route) denied()
      if (!route.startsWith('/api/')) return
      if (h['sec-fetch-site'] !== undefined && h['sec-fetch-site'] !== 'same-origin') denied()
      if (
        req.method !== 'GET' &&
        ((req.method !== 'POST' && !(req.method === 'PATCH' && route === toggleRoute)) ||
          h.origin !== origin ||
          !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(h['content-type'] ?? ''))
      )
        denied()
      if (!route.startsWith('/api/pairing/') && route !== '/api/session')
        devices.set(req, auth.requireDevice(req))
    })
    app.addHook('preValidation', async (req) => {
      if (req.method !== 'GET' && (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)))
        denied()
      if (devices.has(req)) auth.assertActive(device(req))
    })
    app.addHook('onResponse', async (req, reply) => {
      if (req.method !== 'GET' || reply.statusCode >= 400) {
        this.audit.unshift({
          at: new Date().toISOString(),
          device: devices.get(req),
          route: req.routeOptions.url ?? 'denied',
          method: req.method,
          status: reply.statusCode,
        })
        if (this.audit.length > 100) this.audit.pop()
      }
    })
    app.setErrorHandler((e, _, reply) => {
      const error = e instanceof Problem && /^[A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'REMOTE_DENIED'
      const status = e instanceof Problem ? e.status : 403
      return reply.code(status).send({ error })
    })
    app.setNotFoundHandler(async () => denied())
    web(app)
    auth.register(pc, app)
    pc.get('/api/remote', async () => this.status())
    pc.get('/api/remote/audit', async () => this.audit)
    pc.post('/api/remote', async (req) => {
      const c = config.parse(req.body)
      if (c.enabled) {
        if (c.port === 0) throw new Problem(400, 'REMOTE_PORT_INVALID')
        await this.enable(c.origin, c.port)
      } else await this.disable(true)
      return this.status()
    })
    pc.post('/api/remote/flow', async (req) => {
      const b = share.extend({ version: z.number().int().positive() }).parse(req.body)
      await scope.shareFlow(b.id, b.version, b.shared)
      this.dropBuffered()
      return this.status()
    })
    pc.post('/api/remote/run', async (req) => {
      const b = share.parse(req.body)
      scope.shareRun(b.id, b.shared)
      this.dropBuffered()
      return this.status()
    })
    const stateFor = (d: string) => snapshot(scope, d, bots.mobileList())
    const botFor = (req: FastifyRequest) => {
      const key = param(req)
      if (!scope.sharedBot(key)) denied()
      return bots.mobileDetail(key)
    }
    app.get('/api/snapshot', async (req) => stateFor(device(req)))
    app.get('/api/bots', async () => bots.mobileList())
    app.get('/api/bots/:id', async (req) => botFor(req))
    app.get('/api/bots/:id/items', async (req) => ({ items: botFor(req).items }))
    app.get('/api/bots/:id/automations', async (req) => ({ rules: botFor(req).rules }))
    for (const action of ['reply', 'retract'] as const) {
      app.post('/api/bots/:id/' + action, async (req) =>
        commands.executeBot(device(req), req, param(req), action),
      )
    }
    app.route({
      method: ['POST', 'PATCH'],
      url: toggleRoute,
      handler: async (req) => commands.executeBot(device(req), req, param(req), 'toggle'),
    })
    app.get('/api/runs/:id', async (req) => {
      const d = device(req),
        r = scope.visible(param(req)),
        epoch = scope.access().epoch
      const body = await detail(scope, d, r)
      auth.assertActive(d)
      if (scope.access().epoch !== epoch || scope.visible(r.id).latestCursor !== r.latestCursor)
        throw new Problem(409, 'STALE_RUN')
      return body
    })
    app.get('/api/requests/:id', async (req) => commands.lookup(device(req), param(req)))
    app.post('/api/flows/run', async (req) => commands.execute(device(req), req))
    app.post('/api/runs/:id/:action', async (req) =>
      commands.execute(device(req), req, param(req), (req.params as { action: string }).action),
    )
    app.get('/api/events', async (req, reply) => {
      const d = device(req)
      if (req.headers.accept !== 'text/event-stream') return stateFor(d)
      if ([...this.streams.values()].filter((v) => v === d).length >= 6)
        throw new Problem(429, 'STREAM_LIMIT')
      const stream = reply.raw
      reply.hijack()
      stream.writeHead(200, {
        ...headers,
        'content-type': 'text/event-stream; charset=utf-8',
        'x-accel-buffering': 'no',
      })
      this.streams.set(stream, d)
      let cursor = '',
        heartbeat = Date.now()
      // A reconnect always replaces the device view. Do not replay a global queue or trust Last-Event-ID.
      const tick = () => {
        try {
          if (stream.destroyed || engine.stopped || stream.writableNeedDrain) return stream.destroy()
          auth.assertActive(d)
          const state = stateFor(d)
          if (state.cursor !== cursor) {
            cursor = state.cursor
            stream.write('id: ' + cursor + '\ndata: ' + JSON.stringify(state) + '\n\n')
          } else if (Date.now() - heartbeat >= 6000) {
            stream.write('event: ping\ndata: {}\n\n')
            heartbeat = Date.now()
          }
        } catch {
          stream.destroy()
        }
      }
      const timer = setInterval(tick, 600)
      stream.once('close', () => {
        clearInterval(timer)
        this.streams.delete(stream)
      })
      tick()
    })
    pc.addHook('onClose', async () => {
      await this.disable(false)
      await app.close()
    })
  }
  status() {
    return { enabled: !!this.origin, origin: this.origin ?? '', port: this.port, ...this.scope.pcList() }
  }
  // An idle stream gets a replacement snapshot on its very next tick.
  // Drop lagging streams instead of flushing data under the old scope.
  private dropBuffered() {
    for (const s of this.streams.keys()) if (s.writableLength) s.destroy()
  }
  private disconnect(id?: string) {
    for (const [s, d] of this.streams)
      if (!id || id === d) {
        if (s.writableLength) s.destroy()
        else s.end()
      }
  }
  async enable(value: string, port = 8766) {
    const origin = normalized(value)
    if (this.changing || this.listener || this.scope.engine.stopped)
      throw new Problem(409, 'REMOTE_ALREADY_ENABLED')
    if (!Number.isInteger(port) || (port !== 0 && port < 1024) || port > 65535 || [8765, 8767].includes(port))
      throw new Problem(400, 'REMOTE_PORT_INVALID')
    this.changing = true
    try {
      await this.app.ready()
      const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, this.app.routing)
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen({ host, port, exclusive: true }, () => resolve())
      })
      this.listener = server
      this.origin = origin
      this.port = (server.address() as { port: number }).port
    } catch {
      throw new Problem(409, 'REMOTE_LISTEN_FAILED')
    } finally {
      this.changing = false
    }
  }
  async disable(rotate: boolean) {
    if (this.changing) throw new Problem(409, 'REMOTE_BUSY')
    this.changing = true
    try {
      this.origin = undefined
      if (rotate) this.auth.rotate()
      this.auth.invalidatePair()
      this.disconnect()
      const s = this.listener
      this.listener = undefined
      if (s)
        await new Promise<void>((resolve) => {
          s.close(() => resolve())
          s.closeAllConnections()
        })
    } finally {
      this.changing = false
    }
  }
}
