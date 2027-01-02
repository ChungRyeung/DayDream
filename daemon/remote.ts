import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { extname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z, flowInput, flowRun } from '../shared/flow.ts'
import { launchCanvas, planCanvas } from './flow-plan.ts'
import { withLocalInference } from './provider-policy.ts'
import { host, id, Problem } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import type { Engine } from './engine.ts'
import { RemoteAuth } from './remote-auth.ts'
import { RemoteScope, denied } from './remote-scope.ts'
import { snapshot, detail } from './remote-view.ts'
import { startNotifications } from './remote-notify.ts'
import { RemotePush } from './remote-push.ts'
import { notificationView } from '../web/mobile/state.js'
import { noticeCategories } from './rust-domain.ts'
import { RemoteCommands } from './remote-commands.ts'
import type { BotService } from './bots.ts'
import { m6,m8 } from './rust-host.ts'
import { mobile,mobileNow } from './rust-remote.ts'
import { execution } from './rust-host.ts'
import { mobileAssets as assets, mobileVersion } from './rust-mobile-shell.ts'

const toggleRoute = '/api/bot-automations/:id/toggle'
const headers = {
  'x-daydream-mobile':mobileVersion,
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
type Bookmark = { device: string; epoch: string; expires: number; runs: Map<string, number> }
type ResumeMark = {
  cursor: string
  epoch: string
  expires: number
  runs: [string, number][]
}
const markKind = 'mobile-last-displayed'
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
  private bookmarks = new Map<string, Bookmark>()
  private stopNotifications?: () => void
  private readonly push: RemotePush
  private readonly notificationView: () => ReturnType<typeof snapshot>
  private audit: Audit[] = []
  constructor(pc: FastifyInstance, engine: Engine, token: string, bots: BotService) {
    const app = this.app
    const scope = (this.scope = new RemoteScope(engine, () => this.dropBuffered()))
    bots.runVisible = id => {
      try { scope.visible(id); return true } catch { return false }
    }
    this.notificationView = () => snapshot(scope, 'notify', bots.mobileList())
    const auth = (this.auth = new RemoteAuth(
      engine.store,
      () => this.origin,
      (id) => this.disconnect(id),
    ))
    const commands = (this.commands = new RemoteCommands(pc, token, scope, auth, bots))
    const devices = new WeakMap<FastifyRequest, string>()
    const device = (req: FastifyRequest) => devices.get(req) ?? denied()
    this.push = new RemotePush((id) => {
      auth.assertActive(id)
      if (engine.stopped || !this.origin) denied()
      return { view:notificationView(snapshot(scope,id,bots.mobileList())), epoch:scope.access().epoch }
    })
    app.addHook('onRequest', async (req, reply) => {
      reply.headers(headers)
      const h = req.headers,
        origin = this.origin
      if(m8){
        const route=req.routeOptions.url
        if(!origin||engine.stopped||!route)denied()
        const level=await mobile<'asset'|'device'|'bootstrap'>('route',{
          route,method:req.method,action:(req.params as {action?:string})?.action??'',
          active:!engine.stopped,host:h.host===new URL(origin).host,
          static:route==='/'||assets.some(name=>route==='/'+name),
          query:!req.url.includes('?')||/^\/api\/events\?after=[a-f0-9]{64}$/.test(req.url),
          pcToken:h['x-canvas']!==undefined,
          https:h['x-forwarded-proto']===undefined||h['x-forwarded-proto']==='https',
          origin:h.origin===undefined||h.origin===origin,source:h.origin===origin,
          sameSite:h['sec-fetch-site']===undefined||h['sec-fetch-site']==='same-origin',
          json:/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(h['content-type']??'')
        })
        if(this.origin!==origin||engine.stopped)denied()
        if(level==='device')devices.set(req,auth.requireDevice(req))
        else if(level!=='asset'&&level!=='bootstrap')denied()
        return
      }
      if (
        !origin ||
        engine.stopped ||
        h.host !== new URL(origin).host ||
        (req.url.includes('?') && !/^\/api\/events\?after=[a-f0-9]{64}$/.test(req.url)) ||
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
    app.addHook('preValidation', async (req,reply) => {
      if(m8&&req.routeOptions.url?.startsWith('/api/')){
        const client=req.headers['x-daydream-mobile']
        // Fetch metadata is optional, including on older embedded browsers.
        const browserMutation=req.method!=='GET'
        if(client!==undefined||browserMutation){
          const verdict=await execution('access.mobile',{current:mobileVersion,browserMutation,
            client:client===undefined?'':typeof client==='string'&&client.length<=64?client:'invalid'},0)
          if(verdict!=='ok')return reply.code(412).send({error:'MOBILE_UPDATE_REQUIRED',version:mobileVersion})
        }
      }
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
    // Handoff starts on the PC and is bound to a published version before
    // the very first model call. A plain status share never upgrades a run.
    for (const launch of [false,true]) {
      pc.post('/api/remote/handoff/' + (launch?'run':'plan'), {bodyLimit:1024*1024}, async req => {
        const body = (launch ? flowRun.extend({handoffEpoch:z.uuid()}) : flowInput).parse(req.body)
        if (!body.flowId || !body.version || body.rerun || body.reply || body.graph.localOnly ||
          !body.graph.nodes.some(n=>n.kind==='Human'&&n.config.duringRun)) denied()
        const key = launch ? id.parse(req.headers['idempotency-key']) : undefined
        if (key && engine.store.receipt(key)) return launchCanvas(engine,key,body)
        const epoch=scope.access().epoch
        if (!this.origin || (launch && (!('handoffEpoch' in body)||body.handoffEpoch!==epoch))) denied()
        scope.flow(body.flowId,body.version)
        return withLocalInference(async()=>{
          const plan=await planCanvas(engine,body,{mobileHuman:true})
          if (!this.origin || engine.stopped || epoch!==scope.access().epoch) denied()
          const flow=scope.validate(plan)
          if (!key) return {...plan.summary,handoffEpoch:epoch}
          const run=launchCanvas(engine,key,body,plan)
          scope.inherit(run.id,flow)
          return run
        })
      })
    }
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
      const b = share.extend({shareEpoch:id.optional()}).parse(req.body)
      if(b.shareEpoch!==undefined&&(!m8||b.shareEpoch!==scope.access().epoch))
        throw new Problem(409,'STALE_DECISION')
      scope.shareRun(b.id, b.shared)
      this.dropBuffered()
      return this.status()
    })
    // Only a cursor that the phone actually rendered is durable. The client
    // never persists cursor contents or session credentials. Epoch rotation
    // invalidates all earlier marks, including on a later re-share.
    app.post('/api/events/bookmark', async req => {
      const {cursor}=z.strictObject({cursor:z.string().regex(/^[a-f0-9]{64}$/)}).parse(req.body)
      const d=device(req), mark=this.bookmarks.get(cursor)
      if(!mark||mark.runs.size>1000)return {saved:false}
      const last=scope.store.find<ResumeMark>(markKind,d)
      // A delayed acknowledgement from a previous connection cannot rewind a
      // run already seen on a newer stream.
      if(m8){
        const rows=(runs:[string,number][])=>runs.map(([id,version])=>({id,version}))
        if(!mobileNow<boolean>('bookmark',{sameDevice:mark.device===d,
            sameEpoch:mark.epoch===scope.access().epoch,live:mark.expires>=Date.now(),
            current:rows([...mark.runs]),prior:last?.epoch===mark.epoch?rows(last.runs):[]}))
          return {saved:false}
      }else if(mark.device!==d||mark.epoch!==scope.access().epoch||mark.expires<Date.now()||
          (last?.epoch===mark.epoch && last.runs.some(([id,v])=>(mark.runs.get(id)??-1)<v)))return {saved:false}
      scope.store.save(markKind,d,{cursor,epoch:mark.epoch,expires:Date.now()+7*86400000,
        runs:[...mark.runs]} satisfies ResumeMark)
      return {saved:true}
    })
    const restore=(d:string,after?:string):Bookmark|undefined=>{
      try {
        const saved=scope.store.find<ResumeMark>(markKind,d)
        if(saved && (!after||saved.cursor===after)&&saved.expires>Date.now()&&saved.runs.length<=1000)
          return {device:d,epoch:saved.epoch,expires:saved.expires,runs:new Map(saved.runs)}
      }catch{ /* A missing or damaged mark is recoverable from current state. */ }
    }
    const stateFor = (d: string, after?: string, resume=false) => {
      const current = snapshot(scope, d, bots.mobileList())
      const unconfirmed = commands.unconfirmed(d)
      // Receipt delivery changes independently of the run state. Keep the
      // per-run cursor unchanged so reading the inbox never alters consent.
      const state = {...current,pushTopics:this.push.status(d).topics,
        ...(unconfirmed.length ? { unconfirmed, cursor: hashBody([current.cursor, unconfirmed]) } : {})}
      const epoch = scope.access().epoch
      const memory = after ? this.bookmarks.get(after) : undefined
      const prior = memory && memory.expires>Date.now()?memory:resume?restore(d,after):undefined
      if (!this.bookmarks.has(state.cursor) && this.bookmarks.size >= 256)
        this.bookmarks.delete(this.bookmarks.keys().next().value!)
      this.bookmarks.set(state.cursor, {
        device: d,
        epoch,
        expires: Date.now() + 15 * 60_000,
        runs: new Map(state.runs.map((r) => [r.id, r.stateVersion])),
      })
      // Only replay transitions of runs visible at both ends of this grant.
      // A new grant, expiry, gap or overflow gets just the current snapshot.
      if (!prior || prior.device !== d || prior.epoch !== epoch || prior.expires < Date.now()) return state
      const rows = []
      for (const run of state.runs) {
        const start = prior.runs.get(run.id)
        if (start === undefined || start === run.stateVersion) continue
        const length = run.stateVersion - start
        if (length < 0 || length + rows.length > 2000) return state
        for(let position=start;position<run.stateVersion;){
          const events = scope.store.events(run.id, position)
          if (!events.length || events.length>run.stateVersion-position ||
             events.some((row,i)=>row.runId!==run.id||row.seq!==position+i+1))return state
          rows.push(...events)
          position+=events.length
        }
      }
      if (!rows.length) return state
      const replay = rows
        .sort((a, b) => a.globalId - b.globalId)
        .map(({ runId, state, at }) => ({ runId, state, at }))
      return { ...state, replay }
    }
    const botFor = (req: FastifyRequest) => {
      const key = param(req)
      if (!scope.sharedBot(key)) denied()
      return bots.mobileDetail(key)
    }
    app.get('/api/snapshot', async (req) => stateFor(device(req)))
    app.get('/api/push', async (req) => this.push.status(device(req)))
    app.post('/api/push', {bodyLimit:4096}, async (req) => this.push.configure(device(req),req.body))
    // This endpoint exposes only coarse notification categories. It cannot
    // acknowledge, start or control any work, even from a service worker.
    app.get('/api/background', async req=>{
      const state=snapshot(scope,device(req),bots.mobileList())
      const epoch=scope.access().epoch
      const categories=await noticeCategories({runs:[],bots:[]},notificationView(state))
      if(epoch!==scope.access().epoch)denied()
      const sent=this.push.status(device(req)).topics
      return {categories:categories.filter(k=>k!=='complete'&&!sent.includes(k))}
    })
    app.get('/api/bots', async req => snapshot(scope,device(req),bots.mobileList()).bots)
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
    app.post('/api/requests/seen', async req => {
      const { key } = z.strictObject({ key: id }).parse(req.body)
      return commands.acknowledge(device(req), key)
    })
    app.post('/api/flows/run', async (req) => commands.execute(device(req), req))
    app.post('/api/runs/:id/retry/preview',async req=>commands.previewRetry(device(req),param(req),req.body))
    app.post('/api/runs/:id/:action', async (req) =>
      commands.execute(device(req), req, param(req), (req.params as { action: string }).action),
    )
    app.get('/api/events', async (req, reply) => {
      const d = device(req)
      const after = (req.query as { after?: string }).after ?? req.headers['last-event-id']
      let resume = typeof after === 'string' ? after : undefined
      if (req.headers.accept !== 'text/event-stream') return stateFor(d, resume, true)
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
      // Never restore controls from replay. Only the new device view is authoritative.
      const tick = () => {
        try {
          if (stream.destroyed || engine.stopped || stream.writableNeedDrain) return stream.destroy()
          auth.assertActive(d)
          const state = stateFor(d, resume, true)
          resume = state.cursor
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
    return { enabled: !!this.origin, origin: this.origin ?? '', port: this.port, ...this.scope.pcList(),
      ...(m8?{mobileVersion,shareEpoch:this.scope.access().epoch}:{}) }
  }
  // An idle stream gets a replacement snapshot on its very next tick.
  // Drop lagging streams instead of flushing data under the old scope.
  private dropBuffered() {
    for (const s of this.streams.keys()) if (s.writableLength) s.destroy()
  }
  private disconnect(id?: string) {
    this.commands.dropPreviews(id)
    this.push.forget(id)
    if (id) this.scope.store.save(markKind,id,null)
    for (const [cursor, mark] of this.bookmarks) if (!id || mark.device === id) this.bookmarks.delete(cursor)
    for (const [s, d] of this.streams)
      if (!id || id === d) {
        if (s.writableLength) s.destroy()
        else s.end()
      }
  }
  async enable(value: string, port = 8766) {
    if(m6&&!m8)throw new Problem(403,'REMOTE_DISABLED')
    const origin = normalized(value)
    if (this.changing || this.listener || this.scope.engine.stopped)
      throw new Problem(409, 'REMOTE_ALREADY_ENABLED')
    if (!Number.isInteger(port) || (port !== 0 && port < 1024) || port > 65535 || [8765, 8767].includes(port))
      throw new Problem(400, 'REMOTE_PORT_INVALID')
    this.changing = true
    try {
      if(m8)await mobile('listen',{port,https:new URL(origin).protocol==='https:',
        canonical:origin===value||origin+'/'===value})
      await this.app.ready()
      const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, this.app.routing)
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen({ host, port, exclusive: true }, () => resolve())
      })
      this.listener = server
      this.origin = origin
      this.port = (server.address() as { port: number }).port
      this.stopNotifications = startNotifications(origin, this.notificationView)
      this.push.start(this.scope.store,origin)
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
      this.push.close(rotate)
      this.stopNotifications?.()
      this.stopNotifications = undefined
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
