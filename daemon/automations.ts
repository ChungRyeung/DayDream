import { guardTrigger } from './bot-state.ts'
import {automationEnabled,m9} from './native-cutover.ts'
import { advance, cronShape, cronSlot, decide, m8, notify, tzdb, wakeAt } from './rust-automation.ts'
import { FileWake } from './rust-automation-files.ts'
import { requireLocalGraph, withLocalInference } from './provider-policy.ts'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from '../shared/flow.ts'
import { active, id, Problem, type Run } from '../shared/contracts.ts'
import { hashBody } from '../shared/local.ts'
import type { Engine } from './engine.ts'
import type { Store } from './store.ts'
import { ensure, errorCode } from './team-plan.ts'
import { getFlow } from './flow-library.ts'
import { launchCanvas, planCanvas, type CanvasPlan } from './flow-plan.ts'
import { policy } from './review.ts'
import { preview } from './workspace.ts'

const kind = 'automation-v1'
// Invalidate previews even when the scheduled rule has not been created yet.
const fence = (store: Store) => store.find<string>('automation-control', 'canvas-stop') ?? ''
const filePeriod = 10_000
const limit = z.number().int().min(1).max(24)
const identity = z.strictObject({
  flowId: id,
  version: z.number().int().positive(),
  dailyLimit: limit,
  timeZone: z.string().trim().min(1).max(64).default('Asia/Seoul'),
})
const precheck = z.enum(['changed', 'always'])
const minutes = z.number().int().min(1).max(10080)
const trigger = z.discriminatedUnion('kind', [
  identity.extend({ kind: z.literal('cron'), cron: z.string().trim().min(1).max(128), precheck }),
  identity.extend({ kind: z.literal('interval'), minutes, precheck }),
  identity.extend({ kind: z.literal('file'), precheck: z.literal('changed') }),
  identity.extend({ kind: z.literal('checkup'), minutes, precheck: z.literal('changed') }),
])
const activate = z.strictObject({
  config: trigger,
  consentHash: z.string().regex(/^[a-f0-9]{64}$/),
  allowFutureSend: z.literal(true),
  acknowledgeUnknown: z.literal(true).optional(),
})
const action = z.strictObject({ revision: z.number().int().positive() })
type Trigger = z.infer<typeof trigger>
type Occasion = {
  eventId: string
  revision: number
  source: Trigger['kind'] | 'now'
  scheduledAt: string
  at: string
  status: 'pending' | 'launched' | 'skipped' | 'failed' | 'unknown'
  reason?: string
  runId?: string
  launchKey?: string
  repeated?: number
}
type Rule = {
  tzdb?:string
  id: string
  config: Trigger
  revision: number
  enabled: boolean
  name: string
  scope: string
  pin: string
  digest: string
  nextAt: number
  lastRun?: string
  day: string
  count: number
  logs: Occasion[]
  reason?: string
}
const iso = (at: number) => new Date(at).toISOString()
const minute = 60_000
const dayMs = 1440 * minute

// Interpret the five numeric cron fields as sets. There are no shell fragments,
// macros or command tails, and all iteration is bounded by the calendar.
function field(text: string, min: number, max: number) {
  const entries = new Set<number>()
  for (const term of text.split(',')) {
    const match = /^(\*|\d{1,2})(?:-(\d{1,2}))?(?:\/(\d{1,2}))?$/.exec(term)
    ensure(match, 'INVALID_CRON', 400)
    const [, base, tail, stride] = match
    const start = base === '*' ? min : Number(base)
    const end = tail ? Number(tail) : base === '*' || stride ? max : start
    const step = Number(stride ?? 1)
    ensure(
      !(tail && base === '*') && start >= min && start <= end && end <= max && step >= 1,
      'INVALID_CRON',
      400,
    )
    for (let n = start; n <= end; n += step) entries.add(n)
  }
  return [...entries].sort((a, b) => a - b)
}
function calendar(timeZone: string) {
  try {
    const fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
    return (at: number) => {
      const p = Object.fromEntries(fmt.formatToParts(at).map(({ type, value }) => [type, Number(value)]))
      return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute)
    }
  } catch {
    throw new Problem(400, 'INVALID_TIME_ZONE')
  }
}
const localDay = (at: number, zone: string) => iso(calendar(zone)(at)).slice(0, 10)
function cronFields(expression: string) {
  if(m8)return cronShape(expression)
  const parts = expression.trim().split(/\s+/)
  ensure(parts.length === 5, 'INVALID_CRON', 400)
  const [m, h, d, mo, w] = parts
  const mins = field(m, 0, 59),
    hours = field(h, 0, 23),
    dates = field(d, 1, 31),
    months = field(mo, 1, 12),
    days = [...new Set(field(w, 0, 7).map((n) => n % 7))].sort((a, b) => a - b)
  return { mins, hours, dates, months, days, requireBoth: d.startsWith('*') || w.startsWith('*') }
}
// Compare scheduled instants, not raw cron spelling. The same rule must
// retain its occurrence history across pause and reactivation.
function schedule(c: Trigger) {
  // Only one interval, checkup or file watcher is allowed per flow version.
  // Changing its delay or quota must not reset the launches already counted.
  if (c.kind !== 'cron') return hashBody([c.flowId, c.version, c.kind])
  const zone = new Intl.DateTimeFormat('en-GB', { timeZone: c.timeZone }).resolvedOptions().timeZone
  return hashBody([c.flowId, c.version, zone, cronFields(c.cron)])
}
export function nextCron(expression: string, zone: string, after: number) {
  if(m8)return cronSlot(expression,zone,after,calendar(zone))
  const { mins, hours, dates, months, days, requireBoth } = cronFields(expression)
  const local = calendar(zone)
  const first = Math.floor(local(after) / dayMs) * dayMs
  for (let t = first; t < first + 9 * 366 * dayMs; t += dayMs) {
    const date = new Date(t)
    const dom = dates.includes(date.getUTCDate()),
      dow = days.includes(date.getUTCDay())
    if (!months.includes(date.getUTCMonth() + 1) || !(requireBoth ? dom && dow : dom || dow)) continue
    // Check both offsets at daylight transitions. Gap times do not exist.
    const offsets = new Set([t - dayMs, t, t + dayMs].map((stamp) => local(stamp) - stamp))
    let next = Infinity
    for (const offset of offsets) {
      outer: for (const hour of hours)
        for (const min of mins) {
          const wanted = t + (hour * 60 + min) * minute,
            at = wanted - offset
          if (at > after && at < next && local(at) === wanted) {
            next = at
            break outer
          }
        }
    }
    if (Number.isFinite(next)) return next
  }
  throw new Problem(400, 'INVALID_CRON_DATE')
}
function next(config: Trigger, now: number, prior = now) {
  if (config.kind === 'cron') return nextCron(config.cron, config.timeZone, now)
  const period = config.kind === 'file' ? filePeriod : config.minutes * minute
  if(m8)return advance(now,prior,period)[0]
  // One wake-up after sleep, then return to the original cadence.
  return prior + (Math.floor(Math.max(0, now - prior) / period) + 1) * period
}
function slots(config: Trigger, start: number) {
  if(m8&&config.kind!=='cron')
    return advance(start,start,config.kind==='file'?filePeriod:config.minutes*minute,3).map(iso)
  const values: number[] = []
  for (let i = 0; i < 3; i++) values.push((start = next(config, start)))
  return values.map(iso)
}
function read(store: Store, key: string) {
  const rule = store.read<Rule>(kind, key)
  ensure(rule.id === key, 'DAMAGED_RECORD')
  return rule
}
export function assertAutomationActive(
  store: Store,
  id: string,
  revision: number,
  trigger?: Run['input']['automation'],
) {
  if (trigger?.botId) return guardTrigger(store, trigger)
  const rule = read(store, id)
  ensure(rule.enabled && rule.revision === revision, 'AUTOMATION_PAUSED')
  requireLocalGraph(getFlow(store, rule.config.flowId, rule.config.version).graph)
}
function getGraph(store: Store, c: Trigger) {
  const { graph, name } = getFlow(store, c.flowId, c.version)
  ensure(!graph.nodes.some((n) => n.kind === 'Human'), 'AUTOMATION_INPUT_REQUIRED')
  ensure(c.kind !== 'checkup' || graph.scope === 'read_only', 'CHECKUP_READ_ONLY')
  requireLocalGraph(graph)
  const ws = graph.nodes.find((n) => n.kind === 'Workspace')?.config
  ensure(ws?.base && ws.dir && ws.files?.length, 'WORKSPACE_REQUIRED')
  ensure(c.kind !== 'file' || ws.base !== 'commit', 'WATCH_CURRENT_ONLY')
  const source = { dir: ws.dir, files: [...ws.files, ...(ws.tests ?? [])], base: ws.base }
  return { name, source, body: { graph, flowId: c.flowId, version: c.version } }
}
// Per-launch input spans change when the watched source changes. Preserve
// the role's model, limits and paths in the grant, not preview measurements.
export function roleAuthority(role: CanvasPlan['summary']['roles'][number]) {
  if (!('localBounds' in role) || !role.localBounds) return role
  const {localBounds,...rest}=role
  return {...rest,localBounds:{...localBounds,files:localBounds.files.map(({path})=>({path}))}}
}
// Permission covers the exact allowlisted paths and their future contents.
// Re-validate bytes separately at every dispatch, including secret detection.
function authority(config: Trigger, plan: CanvasPlan) {
  const { input, summary: s } = plan
  return hashBody({
    config,
    graphHash: s.graphHash,
    root: input.dir,
    base: input.base,
    files: input.files,
    tests: input.tests,
    goal: input.goal,
    scope: input.scope,
    localOnly: input.localOnly,
    repository: plan.repository,
    roles: s.roles.map(roleAuthority),
    limits: [s.maxCalls, s.maxParallel, s.timeoutSec],
    policy: policy(),
    platform: process.platform,
    arch: process.arch,
  })
}
function rules(store: Store) {
  return store.keys(kind).map((id) => read(store, id))
}
function fmt(rule: Rule, store: Store, now: number) {
  const { id, name, scope, config, revision, enabled, nextAt, reason } = rule
  const logs = rule.logs.map(({ launchKey, ...event }) => {
    if (!event.runId) return event
    const r = store.get(event.runId)
    return { ...event, state: r.state, reason: r.reason }
  })
  return {
    id,
    name,
    scope,
    config,
    revision,
    enabled,
    reason,
    nextAt: enabled ? iso(nextAt) : null,
    ...(m8?{tzdb:rule.tzdb??tzdb}:{}),
    today: rule.day >= localDay(now, config.timeZone) ? rule.count : 0,
    logs,
  }
}
function unresolved(store: Store, rule?: Rule) {
  if (!rule) return
  const runId = rule.lastRun && store.get(rule.lastRun).state === 'unknown' ? rule.lastRun : undefined
  const prior = rule.logs[0]
  if (!runId && prior?.status !== 'unknown') return
  const event = runId ? rule.logs.find(row => row.runId === runId) : prior
  return { runId, eventId: event?.eventId, at: event?.at }
}
async function inspect(engine: Engine, config: Trigger, at: number) {
  ensure(!engine.stopped, 'STOPPING')
  const epoch = fence(engine.store)
  const day = localDay(at, config.timeZone)
  const nextSlots = slots(config, at)
  const { source, body, name } = getGraph(engine.store, config)
  const plan = await withLocalInference(() => planCanvas(engine, body, { inspectAll: true }))
  const check = await preview(source)
  ensure(check.baseHash === plan.input.expectedHash, 'BASE_CHANGED')
  const pin = authority(config, plan)
  const prior = rules(engine.store).find((r) => schedule(r.config) === schedule(config))
  ensure(epoch === fence(engine.store), 'AUTOMATION_STOP_CHANGED')
  const unknown = unresolved(engine.store, prior)
  const consentHash = hashBody([pin, plan.summary.planHash, prior?.id, prior?.revision, epoch, unknown])
  return {
    day,
    pin,
    digest: hashBody(check.files),
    prior,
    summary: { name, config, consentHash, nextSlots, plan: plan.summary, unknown, ...(m8?{tzdb}:{}) },
  }
}
function busy(run: Run) {
  return (
    active.includes(run.state) ||
    ['applying', 'waiting_selection', 'waiting_approval', 'reject_pending', 'recovery_required'].includes(
      run.state,
    )
  )
}
function save(store: Store, rule: Rule) {
  store.save(kind, rule.id, rule)
  if(m8)notify(store,'canvas')
}
function paused(rule: Rule, reason: string) {
  rule.enabled = false
  rule.revision++
  rule.reason = reason
}
function finish(store: Store, r: Rule, event: Occasion, status: Occasion['status'], reason?: string) {
  event.status = status
  event.reason = reason
  // Compact repeated idle polls so useful runs remain visible.
  const last = r.logs[1]
  if (
    status === 'skipped' &&
    event.source !== 'now' &&
    last?.status === 'skipped' &&
    last.reason === reason &&
    last.revision === event.revision &&
    last.source === event.source
  ) {
    event.repeated = (last.repeated ?? 1) + 1
    r.logs.splice(1, 1)
  }
  // Resolve a retried manual request to its own event, not a later poll.
  if (event.source === 'now') {
    const { launchKey, ...entry } = event
    store.tx(() => {
      store.save('automation-result', event.eventId, entry)
      save(store, r)
    })
  } else save(store, r)
}
function resolveInterrupted(store: Store, r: Rule, e: Occasion) {
  const receipt = e.launchKey && store.receipt(e.launchKey)
  if (receipt && receipt.runId && (m8?
    decide('recover',{linked:true,action:receipt.action})==='launched':receipt.action === 'flow-run')) {
    r.lastRun = e.runId = receipt.runId
    finish(store, r, e, 'launched')
  } else {
    paused(r, 'AUTOMATION_INTERRUPTED')
    finish(store, r, e, 'unknown', 'AUTOMATION_INTERRUPTED')
  }
}

function enable(
  engine: Engine,
  key: string,
  body: z.infer<typeof activate>,
  info?: Awaited<ReturnType<typeof inspect>>,
) {
  const { store } = engine,
    c = body.config
  const { receipt } = store.claim(key, 'automation-enable', c.flowId, body, () => {
    ensure(!engine.stopped, 'STOPPING')
    ensure(info && body.consentHash === info.summary.consentHash, 'AUTOMATION_PLAN_CHANGED')
    const list = rules(store)
    const prior = list.find((r) => schedule(r.config) === schedule(c))
    ensure(!prior?.enabled, 'AUTOMATION_DUPLICATE')
    const unknown = unresolved(store, prior)
    ensure(info.summary.consentHash === hashBody([
      info.pin, info.summary.plan.planHash, prior?.id, prior?.revision, fence(store), unknown,
    ]), 'AUTOMATION_PLAN_CHANGED')
    ensure(!unknown || body.acknowledgeUnknown === true, 'AUTOMATION_ACK_REQUIRED')
    ensure(
      prior?.id === info.prior?.id && prior?.revision === info.prior?.revision,
      'AUTOMATION_PLAN_CHANGED',
    )
    ensure(
      !list.some(
        (r) =>
          r.enabled &&
          r.config.flowId === c.flowId &&
          r.config.version === c.version &&
          r.config.kind === c.kind &&
          (c.kind !== 'cron' || (r.config.kind === 'cron' && schedule(r.config) === schedule(c))),
      ),
      'AUTOMATION_DUPLICATE',
    )
    ensure(list.filter((r) => r.enabled).length < 32, 'AUTOMATION_LIMIT')
    const rule: Rule = {
      id: prior?.id ?? randomUUID(),
      config: c,
      name: info.summary.name,
      scope: info.summary.plan.scope,
      day: prior && prior.day > info.day ? prior.day : info.day,
      count: prior && prior.day >= info.day ? prior.count : 0,
      revision: (prior?.revision ?? 0) + 1,
      pin: info.pin,
      digest: info.digest,
      enabled: true,
      nextAt: next(c, Date.now()),
      ...(m8?{tzdb}:{}),
      lastRun: prior?.lastRun,
      logs: prior?.logs ?? [],
    }
    if (rule.logs[0]?.status === 'pending') throw new Problem(409, 'AUTOMATION_BUSY')
    if (rule.lastRun && store.get(rule.lastRun).state === 'unknown') delete rule.lastRun
    save(store, rule)
    return { id: '', actionResult: { id: rule.id } }
  })
  const ref = receipt.result as { id: string }
  return fmt(read(store, ref.id), store, Date.now())
}

// Only one daemon owns this database. Ledger + cursor are claimed in the same
// transaction, before any provider probe. A crash never replays an uncertain send.
export class AutomationQueue {
  private watched?:FileWake
  engine: Engine
  closed = false
  constructor(engine: Engine) {
    this.engine = engine
  }
  listen(run:()=>Promise<void>){
    const {store}=this.engine
    this.watched=new FileWake(()=>notify(store,'canvas'))
    const stop=wakeAt(store,'canvas',run,()=>{
      const list=rules(store).filter(r=>r.enabled)
      const watched=list.filter(r=>r.config.kind==='file')
      this.watched?.reset(watched.map(r=>r.id+':'+r.revision))
      for(const r of watched)this.watched?.subscribe(r.id+':'+r.revision,()=>getGraph(store,r.config).source)
      if(!list.length)return
      return Math.min(...list.map(r=>r.logs[0]?.status==='pending'?Date.now()+60000:r.nextAt))
    },e=>console.warn('automation',errorCode(e)))
    return ()=>{stop();this.watched?.close()}
  }
  recover() {
    const { store } = this.engine
    for (const r of rules(store)) {
      const e = r.logs[0]
      if (e?.status === 'pending') resolveInterrupted(store, r, e)
      if (r.enabled && r.lastRun && store.get(r.lastRun).state === 'unknown') {
        paused(r, 'AUTOMATION_INTERRUPTED')
        save(store, r)
      }
      if (r.enabled) {
        try {
          getGraph(store, r.config)
          if(m8){
            if(r.config.kind==='cron'&&r.tzdb!==tzdb&&r.nextAt>Date.now())r.nextAt=next(r.config,Date.now())
            if(r.config.kind==='file')r.nextAt=Math.min(r.nextAt,Date.now())
            if(r.config.kind==='file'||r.tzdb!==tzdb){r.tzdb=tzdb;save(store,r)}
          }
        } catch (err) {
          paused(r, errorCode(err))
          save(store, r)
        }
      }
    }
  }
  async tick(at = Date.now()) {
    const { store } = this.engine
    for (const id of store.keys(kind)) {
      if (this.engine.stopped || this.closed) break
      try {
        const r = read(store, id)
        if(this.watched?.take(id+':'+r.revision)&&r.enabled&&r.config.kind==='file'&&r.logs[0]?.status!=='pending'){
          r.nextAt=Math.min(r.nextAt,at)
          save(store,r)
        }
        if (!r.enabled || r.nextAt > at || r.logs[0]?.status === 'pending') continue
        await this.fire(id, r.revision, at, r.nextAt)
      } catch (err) {
        // A broken rule must not block unrelated schedules.
        this.engine.stopped || this.closed || console.warn('automation', id, errorCode(err))
      }
    }
  }
  async fire(ruleId: string, revision: number, at: number, due?: number, key?: string) {
    const { engine } = this,
      { store } = engine
    const claim = () => {
      ensure(!this.closed && !engine.stopped, 'STOPPING')
      const r = read(store, ruleId)
      if(m8)decide('claim',{enabled:r.enabled,revision:r.revision,requested:revision,
        pending:r.logs[0]?.status==='pending',cursor:r.nextAt,due,now:at})
      else{
        ensure(revision === r.revision && r.enabled, 'AUTOMATION_PAUSED')
        ensure(r.logs[0]?.status !== 'pending', 'AUTOMATION_BUSY')
      }
      if (due !== undefined) {
        if(!m8)ensure(due === r.nextAt && due <= at, 'STALE_OCCURRENCE')
        r.nextAt = next(r.config, at, due)
      }
      const e: Occasion = {
        eventId: randomUUID(),
        revision,
        source: due === undefined ? 'now' : r.config.kind,
        scheduledAt: iso(due ?? at),
        at: iso(at),
        status: 'pending',
      }
      r.logs.unshift(e)
      r.logs.length = Math.min(r.logs.length, 25)
      save(store, r)
      return { id: '', actionResult: { eventId: e.eventId } }
    }
    const outcome = key
      ? store.claim(key, 'automation-now', ruleId, { revision }, claim)
      : { fresh: true, receipt: store.tx(claim) }
    const ref = (
      'actionResult' in outcome.receipt ? outcome.receipt.actionResult : outcome.receipt.result
    ) as { eventId: string }
    if (outcome.fresh) await this.dispatch(ruleId, ref.eventId, at)
    const rule = read(store, ruleId)
    if (!outcome.fresh && rule.logs[0]?.eventId !== ref.eventId) {
      const entry =
        store.find<Occasion>('automation-result', ref.eventId) ??
        rule.logs.find((e) => e.eventId === ref.eventId)
      ensure(entry?.eventId === ref.eventId, 'AUTOMATION_RESULT_UNAVAILABLE')
      return fmt({ ...rule, logs: [entry] }, store, at)
    }
    return fmt(rule, store, at)
  }
  private async dispatch(ruleId: string, eventId: string, at: number) {
    const { engine } = this,
      { store } = engine
    function current() {
      const r = read(store, ruleId)
      const e = r.logs[0]
      ensure(e?.eventId === eventId && e.status === 'pending', 'STALE_OCCURRENCE')
      return { r, e }
    }
    const valid = () => {
      ensure(!this.closed && !engine.stopped, 'STOPPING')
      const { r, e } = current()
      ensure(r.enabled && r.revision === e.revision, 'AUTOMATION_PAUSED')
      return { r, e }
    }
    function blocked(r: Rule) {
      if(m8){
        const recent=r.lastRun?store.get(r.lastRun):undefined
        const peer=rules(store).some(other=>other.id!==r.id&&other.config.flowId===r.config.flowId&&
          other.config.version===r.config.version&&other.lastRun&&busy(store.get(other.lastRun)))
        return decide<string>('gate',{state:recent?.state??'idle',busy:!!recent&&busy(recent),peer,
          day:r.day,today:localDay(at,r.config.timeZone),count:r.count,limit:r.config.dailyLimit,slots:engine.slots.size})
      }
      if (r.lastRun) {
        const recent = store.get(r.lastRun)
        ensure(recent.state !== 'unknown', 'AUTOMATION_INTERRUPTED')
        if (busy(recent)) return 'AUTOMATION_OVERLAP'
      }
      // A file watcher and a timer may share one saved version. Check both
      // before planning and in the synchronous commit path after all awaits.
      if (rules(store).some(other => other.id !== r.id && other.config.flowId === r.config.flowId &&
        other.config.version === r.config.version && other.lastRun && busy(store.get(other.lastRun))))
        return 'AUTOMATION_VERSION_BUSY'
      const day = localDay(at, r.config.timeZone)
      if (r.day > day) return 'CLOCK_MOVED_BACK'
      if (r.day === day && r.count >= r.config.dailyLimit) return 'AUTOMATION_DAILY_LIMIT'
      if (engine.slots.size >= 4) return 'ENGINE_BUSY'
    }
    try {
      const start = valid()
      const c = start.r.config,
        reason = blocked(start.r)
      if (reason) return finish(store, start.r, start.e, 'skipped', reason)
      const { source, body } = getGraph(store, c)
      const check = await preview(source)
      const digest = hashBody(check.files)
      const before = valid()
      if (c.precheck === 'changed' && before.r.digest === digest)
        return finish(store, before.r, before.e, 'skipped', 'AUTOMATION_UNCHANGED')
      const plan = await withLocalInference(() => planCanvas(engine, body, { inspectAll: true }))
      const { r, e } = valid()
      const stop = blocked(r)
      if (stop) return finish(store, r, e, 'skipped', stop)
      ensure(r.pin === authority(c, plan), 'AUTOMATION_PLAN_CHANGED')
      ensure(plan.input.expectedHash === check.baseHash, 'BASE_CHANGED')
      const day = localDay(at, c.timeZone)
      r.count = r.day === day ? r.count + 1 : 1
      r.day = day
      r.digest = digest
      const launchKey = randomUUID()
      e.launchKey = launchKey
      save(store, r)
      // No await between the last pause/consent checks and a single dispatch.
      plan.automation = {
        id: ruleId,
        revision: e.revision,
        eventId: e.eventId,
        source: e.source,
        scheduledAt: e.scheduledAt,
      }
      const run = withLocalInference(() =>
        launchCanvas(engine, launchKey, { ...body, planHash: plan.summary.planHash, allowSend: true }, plan),
      )
      r.lastRun = e.runId = run.id
      finish(store, r, e, 'launched')
    } catch (err) {
      const code = errorCode(err)
      const { r, e } = current()
      if (e.launchKey && store.receipt(e.launchKey)) return resolveInterrupted(store, r, e)
      if (['AUTOMATION_PAUSED', 'BASE_CHANGED', 'ENGINE_BUSY'].includes(code))
        return finish(store, r, e, 'skipped', code)
      if (r.enabled) paused(r, code)
      finish(store, r, e, 'failed', code)
    }
  }
}
export function registerAutomations(
  app: FastifyInstance,
  engine: Engine,
  key: (r: FastifyRequest) => string,
) {
  const { store } = engine
  const queue = new AutomationQueue(engine)
  let cancel:(()=>void)|undefined
  let timer: ReturnType<typeof setInterval> | undefined, work: Promise<void> | undefined
  app.addHook('onListen', async () => {
    queue.recover()
    if(!automationEnabled)return
    if(m8){
      cancel=queue.listen(()=>work=queue.tick())
      return
    }
    timer = setInterval(() => {
      if (engine.stopped || queue.closed || work) return
      work = queue
        .tick()
        .catch((e) => {
          console.warn('automation', errorCode(e))
        })
        .finally(() => {
          work = undefined
        })
    }, 2000)
    timer.unref()
  })
  app.addHook('onClose', async () => {
    queue.closed = true
    cancel?.()
    clearInterval(timer)
    await work
  })
  app.get('/api/automations', async () => ({
    ...(m9?{schedulerActive:automationEnabled}:{}),
    automations: rules(store)
      .map((r) => fmt(r, store, Date.now()))
      .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name)),
  }))
  app.post(
    '/api/automations/preview',
    async (req) => (await inspect(engine, trigger.parse(req.body), Date.now())).summary,
  )
  app.post('/api/automations', async (req) => {
    const k = key(req),
      body = activate.parse(req.body)
    const info = store.receipt(k) ? undefined : await inspect(engine, body.config, Date.now())
    return enable(engine, k, body, info)
  })
  app.post('/api/automations/pause-all', async (req) => {
    const body = z.strictObject({ scope: z.literal('canvas') }).parse(req.body)
    const { receipt } = store.claim(key(req), 'automation-pause-all', 'canvas', body, () => {
      let pausedCount = 0
      for (const rule of rules(store)) {
        if (!rule.enabled) continue
        paused(rule, 'AUTOMATION_PAUSED')
        save(store, rule)
        pausedCount++
      }
      // Keep the original event ledger and counters. A delayed enable must
      // present a new preview and an old stop retry must not stop new rules.
      store.save('automation-control', 'canvas-stop', randomUUID())
      return { id: '', actionResult: { scope: 'canvas', pausedCount } }
    })
    return receipt.result
  })
  const param = (r: FastifyRequest) => id.parse((r.params as { id: string }).id)
  app.post('/api/automations/:id/pause', async (req) => {
    const ruleId = param(req),
      body = action.parse(req.body)
    store.claim(key(req), 'automation-pause', ruleId, body, () => {
      const r = read(store, ruleId)
      ensure(r.enabled && r.revision === body.revision, 'AUTOMATION_PAUSED')
      paused(r, 'AUTOMATION_PAUSED')
      save(store, r)
      return { id: '', actionResult: { id: ruleId } }
    })
    return fmt(read(store, ruleId), store, Date.now())
  })
  app.post('/api/automations/:id/now', async (req) =>
    queue.fire(param(req), action.parse(req.body).revision, Date.now(), undefined, key(req)),
  )
}
