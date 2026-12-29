import {registerOrigins} from './origin.ts'
import { attemptRoot } from './attempt-space.ts'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { randomBytes, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, readdirSync } from 'node:fs'
import { extname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cancel, host, id, port, Problem, rejectInput, view, type Run } from '../shared/contracts.ts'
import { hashBody, sha } from '../shared/local.ts'
import type { Engine } from './engine.ts'
import type { Store } from './store.ts'
import { features } from './edition.ts'
import { registerProjectIndex } from './project-index.ts'
import { editMonitor } from './edit-notices.ts'
import { bindProjects, assertProjectAttempt, projectFor } from './project-policy.ts'
import { registerBackups } from './backup-policy.ts'
import { registered } from './remote-auth.ts'
import {z} from 'zod'
import {getOperator} from './workflow-tty.ts'
import { registerIsolatedRole } from './isolated-role.ts'
import { registerAdvice } from './owner-advice.ts'
import {registerWarmPool} from './warm-pool.ts'
import {memoryStatus} from './local-memory.ts'
import {requiresLocalInference} from './provider-policy.ts'
import {launchOnDesktop,validateLease} from '../cli/manual.ts'
import { checkDisk, policy, readPrepared } from './review.ts'

type Reader = (req: FastifyRequest) => string
const base = 'http://' + host + ':' + port
const web = fileURLToPath(new URL('../web/', import.meta.url))
const assetName = /^\/(?:index\.html|[a-z0-9][a-z0-9_.-]*\.(?:js|css|svg|woff2|ico))?$/i
const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
}
const webHeaders = {
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; font-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
  'cross-origin-opener-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'cache-control': 'no-store',
}

// The top-level navigation has Sec-Fetch-Site: none. It never receives
// credentials. The one-time exchange must come from that exact origin.
export function publicPcRequest(req: FastifyRequest) {
  const h = req.headers,
    site = h['sec-fetch-site'],
    route = req.routeOptions.url
  const exchange = req.method === 'POST' && route === '/ui/exchange'
  if (!exchange && !(req.method === 'GET' && route && assetName.test(route))) return false
  if (![host + ':' + port, 'localhost:' + port].includes(h.host ?? ''))
    throw new Problem(403, 'BOUNDARY_DENIED')
  const sameOrigin = h.origin === 'http://' + h.host
  if (exchange) {
    if (
      !sameOrigin ||
      site !== 'same-origin' ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(h['content-type'] ?? '')
    )
      throw new Problem(403, 'BOUNDARY_DENIED')
  } else if (
    (h.origin !== undefined && !sameOrigin) ||
    (site !== undefined &&
      site !== 'same-origin' &&
      !(site === 'none' && h['sec-fetch-mode'] === 'navigate' && !h.origin))
  )
    throw new Problem(403, 'BOUNDARY_DENIED')
  return true
}

// The router never maps a request path to disk. Only immutable, in-memory
// public assets at daemon startup can be downloaded through this surface.
function registerWeb(app: FastifyInstance, engine: Engine, token: string) {
  registerProjectIndex(app,engine.home,engine.store)
  if (!relative(web, realpathSync.native(web)) && lstatSync(web).isDirectory()) {
    for (const name of readdirSync(web)) {
      if (!assetName.test('/' + name)) continue
      const file = join(web, name)
      const meta = lstatSync(file)
      if (
        !meta.isFile() ||
        meta.nlink !== 1 ||
        meta.size > 8 * 1024 * 1024 ||
        relative(file, realpathSync.native(file))
      )
        continue
      const bytes = readFileSync(file)
      for (const route of name === 'index.html' ? ['/', '/index.html'] : ['/' + name]) {
        if (name === 'index.html') {
          app.get(route, async (_, reply) => {
            const nonce = randomBytes(18).toString('base64')
            const csp =
              webHeaders['content-security-policy'] + "; style-src-elem 'self' 'nonce-" + nonce + "'"
            return reply
              .headers({ ...webHeaders, 'content-security-policy': csp })
              .type(mime['.html'])
              .send(
                bytes
                  .toString('utf8')
                  .replace('<script type="module"', '<script nonce="' + nonce + '" type="module"'),
              )
          })
          continue
        }
        app.get(route, async (_, reply) =>
          reply.headers(webHeaders).type(mime[extname(name).toLowerCase()]).send(bytes),
        )
      }
    }
  }
  const tickets = new Map<string, number>()
  app.post('/api/ui', async (req) => {
    if (Object.keys(req.body as object).length) throw new Problem(400, 'INVALID_INPUT')
    if (engine.stopped) throw new Problem(409, 'STOPPING')
    const now = Date.now()
    for (const [key, until] of tickets) if (until <= now) tickets.delete(key)
    if (tickets.size >= 16) throw new Problem(429, 'TOO_MANY_TICKETS')
    const ticket = randomBytes(32).toString('hex')
    tickets.set(sha(ticket), now + 60_000)
    return { url: base + '/#' + ticket }
  })
  app.post('/ui/exchange', async (req, reply) => {
    if (engine.stopped) throw new Problem(409, 'STOPPING')
    const body = req.body as Record<string, unknown>
    const ticket = body.ticket
    if (Object.keys(body).length !== 1 || typeof ticket !== 'string' || !/^[a-f0-9]{64}$/.test(ticket))
      throw new Problem(401, 'INVALID_TICKET')
    const digest = sha(ticket)
    const expires = tickets.get(digest)
    tickets.delete(digest)
    if (!expires || Date.now() >= expires) throw new Problem(401, 'INVALID_TICKET')
    return reply.headers(webHeaders).send({ token })
  })
  app.addHook('onClose', async () => tickets.clear())
}

type Rejection = NonNullable<Run['rejection']>
type RecordOfDecision = Rejection & {
  runId: string
  attemptId: string
  requestedVersion: number
  requestedAt: string
  resolvedAt?: string
  reviewHash?: string
  patchHash?: string
}

const withdrawInput = cancel.extend({ decisionId: id })
const rejectHash = (runId: string, generation: number) => hashBody([runId, 'reject', generation])
const iso = (time: number) => new Date(time).toISOString()
function stale(): never {
  throw new Problem(409, 'STALE_DECISION')
}

function pending(store: Store, run: Run) {
  const d = run.rejection
  if (run.state !== 'reject_pending' || d?.status !== 'pending') stale()
  const rec = store.read<RecordOfDecision>('rejection', d.id)
  if (
    rec.status !== 'pending' ||
    rec.id !== d.id ||
    rec.runId !== run.id ||
    rec.attemptId !== run.attemptId ||
    rec.prior !== d.prior ||
    rec.generation !== d.generation ||
    (run.generation ?? 0) !== d.generation ||
    rec.reviewHash !== run.review?.reviewHash ||
    rec.patchHash !== run.patchHash ||
    rec.deadline !== d.deadline ||
    Date.parse(d.deadline) !== Date.parse(rec.requestedAt) + 10_000 ||
    run.decisionHash !== rejectHash(run.id, d.generation) ||
    rec.requestedVersion + 1 !== run.stateVersion
  )
    throw new Problem(503, 'REJECTION_RECORD_MISMATCH')
  return rec
}

async function reviewStillValid(store: Store, r: Run) {
  if (r.rejection?.prior !== 'waiting_approval') return true
  try {
    const p = readPrepared(store, { ...r, state: r.rejection.prior })
    if (p.review.policyHash !== policy() || p.review.generation !== r.generation) return false
    await checkDisk(p.root, p.ours, p.repository)
    return Date.now() < Date.parse(p.review.expiresAt)
  } catch {
    return false
  }
}

type RejectionActions = {
  reject: (key: string, runId: string, body: ReturnType<typeof rejectInput.parse>) => Run
  withdraw: (key: string, runId: string, body: ReturnType<typeof withdrawInput.parse>) => Promise<Run>
}
// A PC window uses the same durable decision and reconciliation timer as
// the authenticated server. Never create a second timer per window.
const rejectionServices = new WeakMap<Engine, RejectionActions>()
export function rejectionActions(engine: Engine) {
  const actions = rejectionServices.get(engine)
  if (!actions || engine.stopped) throw new Problem(409, 'STOPPING')
  return actions
}

// Each decision has a durable, absolute deadline and a versioned audit row.
// Timers only wake up the DB predicate and never authorize a model or write.
function registerRejections(app: FastifyInstance, engine: Engine, key: Reader, param: Reader) {
  const { store } = engine
  const timers = new Map<string, { timer: NodeJS.Timeout; deadline: number }>()
  function disarm(runId: string) {
    const old = timers.get(runId)
    if (old) clearTimeout(old.timer)
    timers.delete(runId)
  }
  function reconcile(runId: string) {
    disarm(runId)
    const run = store.get(runId)
    if (run.state !== 'reject_pending') return
    const decision = pending(store, run)
    const deadline = Date.parse(decision.deadline)
    const left = deadline - Date.now()
    if (left > 0) {
      const timer = setTimeout(
        () => {
          if (engine.stopped) return
          try {
            reconcile(runId)
          } catch {
            // Leave the pending decision closed to conflicting actions. Reopening
            // the daemon must reconcile the original durable record.
            engine.stopped = true
            console.error('REJECTION_RECONCILIATION_FAILED')
          }
        },
        Math.min(left, 10_000),
      ).unref()
      timers.set(runId, { timer, deadline })
      return
    }
    store.tx(() => {
      const current = store.get(runId)
      if (current.state !== 'reject_pending' || current.rejection?.id !== decision.id) return
      const d = pending(store, current)
      const owner = store.find<{ device: string; grant: string }>('remote-rejection', d.id)
      if (
        owner &&
        (!registered(store, owner.device) ||
          owner.grant !==
            store.read<{ runs: Record<string, { grant: string }> }>('remote', 'access').runs[runId]?.grant)
      ) {
        store.save('rejection', d.id, { ...d, status: 'withdrawn', resolvedAt: iso(Date.now()) })
        store.revise(runId, {
          state: 'review_blocked',
          phase: 'rejection_withdrawn',
          reason: 'RECHECK_REQUIRED',
          decisionHash: undefined,
          review: undefined,
          rejection: { ...current.rejection, status: 'withdrawn' },
        })
        return
      }
      store.save('rejection', d.id, { ...d, status: 'confirmed', resolvedAt: iso(Date.now()) })
      store.revise(runId, {
        state: 'rejected',
        phase: 'rejected',
        rejection: { ...current.rejection, status: 'confirmed' },
      })
    })
  }
  for (const run of store.list()) if (run.state === 'reject_pending') reconcile(run.id)
  app.addHook('onClose', async () => {
    if (rejectionServices.get(engine)?.reject === reject) rejectionServices.delete(engine)
    for (const id of timers.keys()) disarm(id)
  })
  app.addHook('preHandler', async () => {
    const now = Date.now()
    for (const [runId, t] of timers) if (t.deadline <= now) reconcile(runId)
  })
  function reject(requestKey: string, runId: string, body: ReturnType<typeof rejectInput.parse>) {
    store.claim(requestKey, 'reject', runId, body, () => {
      const r = store.get(runId)
      if (r.input.scope !== 'applicable') throw new Problem(403, 'PROPOSAL_ONLY')
      const decisionHash = rejectHash(runId, body.generation)
      if ((r.state === 'rejected' || r.state === 'reject_pending') && r.decisionHash === decisionHash)
        return r
      if (
        engine.stopped ||
        r.stateVersion !== body.stateVersion ||
        (r.generation ?? 0) !== body.generation ||
        (r.state !== 'waiting_approval' && r.state !== 'review_blocked')
      )
        stale()
      const now = Date.now()
      const rejection: Rejection = {
        id: randomUUID(),
        deadline: iso(now + 10_000),
        generation: body.generation,
        prior: r.state,
        status: 'pending',
      }
      store.save('rejection', rejection.id, {
        ...rejection,
        runId,
        attemptId: r.attemptId,
        requestedVersion: r.stateVersion,
        requestedAt: iso(now),
        reviewHash: r.review?.reviewHash,
        patchHash: r.patchHash,
      } satisfies RecordOfDecision)
      return store.revise(runId, {
        state: 'reject_pending',
        phase: 'reject_pending',
        decisionHash,
        rejection,
      })
    })
    reconcile(runId)
    return view(store.get(runId))
  }
  async function withdraw(requestKey: string, runId: string, body: ReturnType<typeof withdrawInput.parse>) {
    const r = store.get(runId)
    const valid =
      !!store.receipt(requestKey) ||
      r.rejection?.status !== 'pending' ||
      r.rejection.id !== body.decisionId ||
      (await reviewStillValid(store, r))
    store.claim(requestKey, 'withdraw', runId, body, () => {
      const current = store.get(runId)
      if (current.rejection?.id === body.decisionId && current.rejection.status === 'withdrawn')
        return current
      if (
        engine.stopped ||
        body.stateVersion !== current.stateVersion ||
        current.rejection?.id !== body.decisionId
      )
        stale()
      const decision = pending(store, current)
      const now = Date.now()
      if (now >= Date.parse(decision.deadline)) stale()
      store.save('rejection', decision.id, { ...decision, status: 'withdrawn', resolvedAt: iso(now) })
      return store.revise(runId, {
        state: valid ? decision.prior : 'review_blocked',
        phase: 'rejection_withdrawn',
        decisionHash: undefined,
        rejection: { ...current.rejection, status: 'withdrawn' },
        ...(!valid ? { reason: 'RECHECK_REQUIRED', review: undefined } : {}),
      })
    })
    reconcile(runId)
    return view(store.get(runId))
  }
  rejectionServices.set(engine, { reject, withdraw })
  app.post('/api/runs/:id/reject', async req => reject(key(req), param(req), rejectInput.parse(req.body)))
  app.post('/api/runs/:id/withdraw', async req => withdraw(key(req), param(req), withdrawInput.parse(req.body)))
  app.post('/api/decisions/:id/retract', async (req) => {
    const decisionId = param(req)
    const { runId } = store.read<RecordOfDecision>('rejection', decisionId)
    return withdraw(key(req), runId, { ...cancel.parse(req.body), decisionId })
  })
}

export function registerPc(app: FastifyInstance, engine: Engine, token: string, key: Reader, param: Reader) {
  registerOrigins(app,engine.store,key,param)
  const releaseProjects=bindProjects(engine.store)
  app.addHook('onClose',async()=>releaseProjects())
  if (features.pc) {
    registerIsolatedRole(app,engine,param)
    registerAdvice(app,engine,key,param)
    registerWarmPool(app,engine.store,key,param)
    app.get('/api/ui/local-memory',async()=>memoryStatus())
    const notices=editMonitor(engine.store)
    app.get('/api/ui/edit-notices',async req=>notices((req.query as {selected?:string}).selected))
    app.get('/api/runs/:id/isolated-edit',async req=>{
      if(req.headers.origin||req.headers['sec-fetch-site']||requiresLocalInference())
        throw new Problem(403,'STUDIO_PC_ONLY')
      const runId=param(req)
      const {role}=z.strictObject({role:z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/)}).parse(req.query)
      const r=engine.store.get(runId)
      if(!r.team||r.input.automation||r.input.localInference||r.input.scope==='read_only'||r.collected)
        throw new Problem(403,'STUDIO_PC_ONLY')
      assertProjectAttempt(engine.store,r)
      const project=projectFor(r.input.dir,engine.store)
      const edit=getOperator(engine,runId).tty.isolatedEdit(role)
      const root=attemptRoot(engine.store,id.parse(r.attemptId))
      if(!/^s\d+-[a-f0-9]{7}[/\\]operator-[a-f0-9-]+$/i.test(relative(root,edit.folder)))
        throw new Problem(409,'STALE_HANDOFF')
      const allowed=project?.enabled?project.writePaths:undefined
      return {...edit,writable:edit.writable.filter(p=>!allowed||allowed.includes(p)),projectRevision:project?.revision}
    })
    app.post('/api/runs/:id/desktop',async req=>{
      if(requiresLocalInference()||req.headers.origin!==base||req.headers['sec-fetch-site']!=='same-origin')
        throw new Problem(403,'STUDIO_PC_ONLY')
      const runId=param(req), {store}=engine
      const b=z.strictObject({kind:z.enum(['shell','code']),attempt:id,role:z.string().max(64).optional(),call:id.optional()}).parse(req.body)
      let folder=''
      const {fresh}=store.claim(key(req),'desktop-open',runId,b,()=>{
        const r=store.get(runId)
        if(r.input.automation||r.input.localOnly||r.input.localInference||r.collected)
          throw new Problem(403,'STUDIO_PC_ONLY')
        const root=attemptRoot(engine.store,id.parse(r.attemptId))
        if(r.team){
          const tty=getOperator(engine,runId).tty
          const t=tty.snapshot(true).turns.find(t=>t.role===b.role&&t.attempt===b.attempt&&t.call===b.call)
          if(!t?.editing||!t.editPath||t.changing||!/^s\d+-[a-f0-9]{7}[/\\]operator-[a-f0-9-]+$/i.test(relative(root,t.editPath)))
            throw new Problem(409,'STALE_HANDOFF')
          folder=t.editPath
        } else {
          if(b.role||b.call||r.attemptId!==b.attempt)throw new Problem(409,'STALE_HANDOFF')
          try {validateLease(r)}catch{throw new Problem(409,'NOT_IN_HANDOFF')}
          folder=join(root,'handoff')
        }
        return {id:runId}
      })
      if(fresh)try{await launchOnDesktop(b.kind,folder)}
      catch(e){throw new Problem(409,e instanceof Error && ['SHELL_UNAVAILABLE','EDITOR_UNAVAILABLE'].includes(e.message)?e.message:'EDITOR_OPEN_FAILED')}
      return {requested:fresh}
    })
    registerWeb(app,engine,token)
    registerBackups(app,engine,key)
  }
  registerRejections(app, engine, key, param)
}
