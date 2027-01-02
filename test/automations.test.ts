import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { Engine } from '../daemon/engine.ts'
import { createServer } from '../daemon/server.ts'
import { Store } from '../daemon/store.ts'
import { AutomationQueue, assertAutomationActive, nextCron, roleAuthority } from '../daemon/automations.ts'
import { template, makeNode } from '../web/graph.js'
import { active } from '../shared/contracts.ts'

const interval = { kind: 'interval', minutes: 15, precheck: 'always' }
const file = { kind: 'file', precheck: 'changed' }
async function fixture(t: TestContext, scenario = 'local-to-review') {
  const root = await mkdtemp(join(import.meta.dirname, 'ac-timer-'))
  const [home, dir, registry] = ['state', 'project', 'registry'].map((n) => join(root, n))
  for (const path of [home, dir, registry]) await mkdir(path)
  const change = (value: string) => writeFile(join(dir, 'x.mjs'), value)
  await change('export const x=1\n')
  await writeFile(
    join(dir, 'x.test.mjs'),
    "import test from 'node:test'\nimport {x} from './x.mjs'\ntest('sum',()=>{if(x!==2)throw Error()})\n",
  )
  const graph = template(scenario, {
    dir,
    files: ['x.mjs'],
    tests: ['x.test.mjs'],
    goal: 'Check whether x is 2.',
  })
  for (const n of graph.nodes)
    if (n.kind === 'Agent') Object.assign(n.config, { provider: 'ollama', model: 'gemma4:12b' })
  const calls: string[] = []
  let wait: Promise<void> | undefined
  function boot() {
    const store = new Store(home)
    const engine = new Engine(
      store,
      home,
      async (req) => {
        calls.push(req.instruction)
        if (wait) await wait
        if (req.task === 'plan') return { summary: 'Check whether x is 2 and report.', edits: [] }
        if (req.task === 'review')
          return {
            summary: 'The inspected files match the expected behavior.',
            edits: [],
            verdict: 'approved',
            findings: [],
            targetHash: req.targetHash,
            reviewedPaths: req.files.map((f) => f.path),
          }
        return { summary: 'Set x to 2.', edits: [{ path: 'x.mjs', content: 'export const x=2\n' }] }
      },
      registry,
    )
    const app = createServer(engine, 'test', () => assert.fail())
    const queue = new AutomationQueue(engine)
    queue.recover()
    return {
      store,
      engine,
      app,
      queue,
      async close() {
        await engine.stop()
        await app.close()
        engine.close()
        store.close()
      },
    }
  }
  let server = boot()
  t.after(async () => {
    await server.close()
    await rm(root, { recursive: true, force: true })
  })
  async function api(path: string, payload?: object, expected = 200, key = randomUUID()) {
    const res = await server.app.inject({
      method: payload ? 'POST' : 'GET',
      url: '/api' + path,
      payload,
      headers: { host: '127.0.0.1:8765', 'x-canvas': 'test', 'idempotency-key': key },
    })
    assert.equal(res.statusCode, expected, path + ' ' + res.body.slice(0, 300))
    return res.json()
  }
  const flow = await api('/flows', { graph })
  const config = (extra: object) => ({ flowId: flow.id, version: 1, dailyLimit: 4, ...extra })
  const prepare = (extra: object) => api('/automations/preview', config(extra))
  async function enable(extra: object) {
    const p = await prepare(extra)
    assert.equal(p.nextSlots.length, 3)
    assert.equal(p.config.timeZone, 'Asia/Seoul')
    const body = { config: p.config, consentHash: p.consentHash, allowFutureSend: true }
    const key = randomUUID()
    const saved = await api('/automations', body, 200, key)
    assert.equal((await api('/automations', body, 200, key)).id, saved.id)
    return saved
  }
  async function done(id: string) {
    for (let i = 0; i < 400; i++) {
      const r = server.store.get(id)
      if (!active.includes(r.state) && !server.engine.slots.has(id)) return r
      await pause(15)
    }
    throw Error('RUN_STILL_ACTIVE')
  }
  return {
    calls,
    change,
    graph,
    flow,
    config,
    api,
    prepare,
    enable,
    done,
    hold() {
      const gate = Promise.withResolvers<void>()
      wait = gate.promise
      return gate.resolve
    },
    now: (r: { id: string; revision: number }, key = randomUUID()) =>
      api('/automations/' + r.id + '/now', { revision: r.revision }, 200, key),
    stop: (r: { id: string; revision: number }) =>
      api('/automations/' + r.id + '/pause', { revision: r.revision }),
    tick: (at: number) => server.queue.tick(at),
    listen: () => server.queue.listen(()=>server.queue.tick()),
    latest: async () => (await api('/automations')).automations[0],
    store: () => server.store,
    restart: async () => {
      await server.close()
      server = boot()
    },
  }
}
test('cron accepts numeric lists, ranges and steps in a selected time zone, skipping DST gaps', () => {
  const run = (c: string, from: string, z = 'Asia/Seoul') =>
    new Date(nextCron(c, z, Date.parse(from))).toISOString()
  assert.equal(run('0 9 * * 1-5', '2026-01-02T00:00:00Z'), '2026-01-05T00:00:00.000Z')
  assert.equal(run('0 9 */1 * 1-5', '2026-01-02T00:00:00Z'), '2026-01-05T00:00:00.000Z')
  assert.equal(run('*/15 9,17 * * *', '2026-01-02T00:00:00Z'), '2026-01-02T00:15:00.000Z')
  assert.equal(run('30 2 * * *', '2026-03-08T06:30:00Z', 'America/New_York'), '2026-03-09T06:30:00.000Z')
  assert.equal(run('30 1 * * *', '2026-11-01T05:30:00Z', 'America/New_York'), '2026-11-01T06:30:00.000Z')
  assert.throws(() => nextCron('0 3 31 2 *', 'UTC', 0), /INVALID_CRON_DATE/)
  assert.throws(() => nextCron('0 0 * * * ; cmd', 'UTC', 0), /INVALID_CRON/)
  assert.throws(() => nextCron('*/0 0 * * *', 'UTC', 0), /INVALID_CRON/)
  assert.throws(() => nextCron('* * * * *', 'no such timezone', 0), /INVALID_TIME_ZONE/)
})
test('V27 · cloud and research models cannot be scheduled, including previously enabled rules', async (t) => {
  const f = await fixture(t)
  const r = await f.enable(interval)
  const copy = structuredClone(f.graph)
  copy.localOnly = false
  const review = copy.nodes.find((n) => n.kind === 'Agent' && n.config.role === 'review')!
  Object.assign(review.config, { provider: 'claude', model: 'sonnet', required: false })
  const cloud = await f.api('/flows', { graph: copy })
  for (const c of [
    interval,
    file,
    { kind: 'checkup', minutes: 10, precheck: 'changed' },
    { kind: 'cron', cron: '0 9 * * *', precheck: 'always' },
  ]) {
    const config = f.config({ ...c, flowId: cloud.id })
    const reason = await f.api('/automations/preview', config, 403)
    assert.equal(reason.error, 'LOCAL_INFERENCE_REQUIRED')
    await f.api('/automations', { config, consentHash: 'a'.repeat(64), allowFutureSend: true }, 403)
  }
  Object.assign(review.config, { provider: 'ollama', model: 'qwen2.5:3b' })
  const restricted = await f.api('/flows', { graph: copy })
  const response = await f.api('/automations/preview', f.config({ ...interval, flowId: restricted.id }), 403)
  assert.equal(response.error, 'RESEARCH_MODEL_RESTRICTED')
  const old = f.store().read<{ config: { flowId: string } }>('automation-v1', r.id)
  old.config.flowId = cloud.id
  f.store().save('automation-v1', r.id, old)
  assert.throws(() => assertAutomationActive(f.store(), r.id, r.revision), /LOCAL_INFERENCE_REQUIRED/)
  await f.restart()
  const paused = await f.latest()
  assert.equal(paused.enabled, false)
  assert.equal(paused.reason, 'LOCAL_INFERENCE_REQUIRED')
  await f.tick(Date.parse(r.nextAt))
  assert.equal(f.store().list().length, 0)
  assert.equal(f.calls.length, 0)
})
test('equivalent cron forms share the daily limit and a manual replay returns the original run', async (t) => {
  const f = await fixture(t)
  const c = { kind: 'cron', cron: '0 9 * * 0', precheck: 'always', dailyLimit: 1 }
  const r = await f.enable(c)
  const alt = { ...c, cron: '00  09 * * 7' }
  const p = await f.prepare(alt)
  const result = await f.api(
    '/automations',
    { config: p.config, consentHash: p.consentHash, allowFutureSend: true },
    409,
  )
  assert.equal(result.error, 'AUTOMATION_DUPLICATE')
  const key = randomUUID()
  const launched = await f.now(r, key)
  await f.done(launched.logs[0].runId)
  const second = await f.now(r)
  assert.equal(second.logs[0].reason, 'AUTOMATION_DAILY_LIMIT')
  await f.restart()
  const replay = await f.now(r, key)
  assert.equal(replay.logs[0].runId, launched.logs[0].runId)
  await f.stop(r)
  const resumed = await f.enable(alt)
  assert.equal(resumed.id, r.id)
  assert.equal(resumed.today, 1)
  assert.equal(f.store().list().length, 1)
})
test('an enabled timer stays on the reviewed graph version, coalesces sleep and persists its claim', async (t) => {
  const f = await fixture(t)
  const rule = await f.enable(interval)
  assert.equal(f.calls.length, 0)
  f.graph.nodes.find((n) => n.kind === 'Input')!.config.goal = 'Use this newer private instruction.'
  await f.api('/flows', { graph: f.graph, id: f.flow.id, expectedVersion: 1 })
  const due = Date.parse(rule.nextAt)
  await f.tick(due - 1)
  assert.equal(f.store().list().length, 0)
  const wake = due + 7 * 60 * 60 * 1000
  await Promise.all([f.tick(wake), f.tick(wake)])
  const last = await f.latest()
  assert.ok(Date.parse(last.nextAt) > wake)
  assert.equal(last.logs.length, 1)
  assert.equal(last.logs[0].scheduledAt, rule.nextAt)
  const r = await f.done(last.logs[0].runId)
  assert.equal(r.input.flowVersion, 1)
  assert.equal(r.input.automation?.eventId, last.logs[0].eventId)
  assert.equal(r.input.automation?.source, 'interval')
  assert.equal(r.state, 'report_ready', r.reason)
  assert.equal(f.calls.length, 3)
  assert.ok(!f.calls.some((c) => c.includes('newer private instruction')))
  await f.restart()
  await f.tick(wake)
  assert.equal(f.store().list().length, 1)
})
test('scheduled bot and automation pins retain local route limits and paths across source length changes',async t=>{
  const f=await fixture(t)
  const preview=await f.prepare(file)
  const role=preview.plan.roles[0]
  const base={model:role.model,mode:'initial',context:8192,outputLimit:4096}
  const shape=(bytes:number,lines:number,overrides={},path='x.mjs')=>roleAuthority({...role,
    localBounds:{...base,...overrides,files:[{path,bytes,lines,ranges:[{from:1,to:lines}]}]}})
  const approved=shape(17,1)
  assert.deepEqual(approved,shape(100,5))
  for(const change of [{context:4096},{outputLimit:2048},{model:'changed'}])
    assert.notDeepEqual(approved,shape(17,1,change))
  assert.notDeepEqual(approved,shape(17,1,{},'different.mjs'))
})
test('M8 · selected file bursts wake one reviewed canvas before the reconciliation timer', {
  skip:process.env.DAYDREAM_M8!=='1'
}, async t=>{
  const f=await fixture(t)
  const rule=await f.enable(file)
  assert.equal(rule.tzdb,process.versions.tz)
  const stop=f.listen()
  try{
    await pause(180)
    for(const x of [2,3,4])await f.change('export const x='+x+'\n')
    await t.waitFor(()=>assert.ok(f.calls.length),{timeout:7000})
    const current=await f.latest()
    assert.ok(Date.parse(current.logs[0].scheduledAt)<Date.parse(rule.nextAt))
    const run=await f.done(current.logs[0].runId)
    assert.equal(run.state,'report_ready')
    assert.equal(run.input.automation?.id,rule.id)
    assert.equal(f.calls.length,3)
    await f.stop(rule)
  }finally{stop()}
})
test('file trigger checks selected bytes only, avoids replay and pauses on secret material', async (t) => {
  const f = await fixture(t)
  const rule = await f.enable(file)
  const due = Date.parse(rule.nextAt)
  await f.change('export const x=1\n')
  await f.tick(due)
  assert.equal((await f.latest()).logs[0].reason, 'AUTOMATION_UNCHANGED')
  assert.equal(f.calls.length, 0)
  await f.change('export const x=300\n// changed size and line count\n')
  await f.tick(due + 10_000)
  const r = await f.done((await f.latest()).logs[0].runId)
  assert.equal(r.state, 'report_ready')
  await f.tick(due + 20_000)
  assert.equal(f.calls.length, 3)
  await f.change("const password = 'sample-value'\n")
  await f.tick(due + 30_000)
  const failed = await f.latest()
  assert.equal(failed.enabled, false)
  assert.equal(failed.logs[0].reason, 'SECRET_DETECTED')
  assert.equal(f.calls.length, 3)
  assert.doesNotMatch(JSON.stringify(failed), /sample-value/)
})
test('now obeys precheck, idempotency, daily cap, pause and explicit reactivation', async (t) => {
  const f = await fixture(t)
  const c = { kind: 'checkup', minutes: 240, precheck: 'changed', dailyLimit: 1 }
  const rule = await f.enable(c)
  const skipped = await f.now(rule)
  assert.equal(skipped.logs[0].reason, 'AUTOMATION_UNCHANGED')
  await f.change('export const x=2\n')
  const key = randomUUID()
  const r = await f.now(rule, key)
  const again = await f.now(rule, key)
  assert.equal(again.logs[0].runId, r.logs[0].runId)
  await f.done(r.logs[0].runId)
  await f.change('export const x=3\n')
  const over = await f.now(rule)
  assert.equal(over.logs[0].reason, 'AUTOMATION_DAILY_LIMIT')
  const stopped = await f.stop(rule)
  assert.equal(stopped.enabled, false)
  assert.throws(() => assertAutomationActive(f.store(), rule.id, rule.revision), /AUTOMATION_PAUSED/)
  await f.api('/automations/' + rule.id + '/now', { revision: rule.revision }, 409)
  const revived = await f.enable({ ...c, minutes: 120 })
  assert.equal(revived.id, rule.id)
  assert.equal(revived.today, 1)
  assert.ok(revived.revision > rule.revision)
  assert.equal((await f.now(revived)).logs[0].reason, 'AUTOMATION_DAILY_LIMIT')
  assert.equal(f.store().list().length, 1)
})
test('parallel triggers do not overlap a waiting run and pause wins over async preflight', async (t) => {
  const f = await fixture(t)
  const r = await f.enable(interval)
  const release = f.hold()
  const launched = await f.now(r)
  try {
    const next = await f.now(r)
    assert.equal(next.logs[0].reason, 'AUTOMATION_OVERLAP')
    assert.equal(f.store().list().length, 1)
  } finally {
    release()
  }
  await f.done(launched.logs[0].runId)
  const observed = f.tick(Date.parse(r.nextAt))
  await f.stop(r)
  await observed
  assert.equal(f.store().list().length, 1)
})
test('pause blocks later calls while preserving the reply already in flight', async (t) => {
  const f = await fixture(t)
  const r = await f.enable(interval)
  const release = f.hold()
  const launched = await f.now(r)
  try {
    for (let i = 0; i < 300 && !f.calls.length; i++) await pause(10)
    assert.equal(f.calls.length, 1)
    await f.stop(r)
  } finally {
    release()
  }
  const run = await f.done(launched.logs[0].runId)
  assert.equal(run.team!.roles.plan.state, 'completed')
  assert.equal(run.team!.roles.plan.summary, 'Check whether x is 2 and report.')
  assert.equal(f.calls.length, 1)
  assert.equal(run.receiptId, undefined)
})
test('future consent is bound to config and exact preview, and edits cannot use checkup', async (t) => {
  const f = await fixture(t, 'plan-and-code')
  const review = await f.prepare(interval)
  const body = { config: review.config, consentHash: review.consentHash, allowFutureSend: true }
  await f.api('/automations', { ...body, allowFutureSend: false }, 400)
  await f.api('/automations', { ...body, config: { ...body.config, dailyLimit: 23 } }, 409)
  await f.change('export const x=42\n')
  await f.api('/automations', body, 409)
  await f.api('/automations/preview', f.config({ kind: 'checkup', minutes: 1, precheck: 'changed' }), 409)
  await f.api('/automations/preview', f.config({ ...file, command: 'untrusted' }), 400)
  f.graph.nodes.push(makeNode('Human', 'ask', 0, 0, { question: 'Allow?', choices: ['Yes', 'No'] }))
  const other = await f.api('/flows', { graph: f.graph })
  const denied = await f.api('/automations/preview', { ...f.config(interval), flowId: other.id }, 409)
  assert.equal(denied.error, 'AUTOMATION_INPUT_REQUIRED')
  assert.equal(f.calls.length, 0)
})
test('a changed hook fingerprint pauses a saved trigger before dispatch', async (t) => {
  const f = await fixture(t)
  const dir = f.graph.nodes.find((n) => n.kind === 'Workspace')!.config.dir!
  await mkdir(join(dir, '.agents', 'hooks'), { recursive: true })
  await writeFile(
    join(dir, '.agents', 'hooks.json'),
    JSON.stringify({ hooks: [{ name: 'pinned', event: 'beforeModel', script: 'hooks/limit.mjs' }] }),
  )
  const script = join(dir, '.agents', 'hooks', 'limit.mjs')
  await writeFile(script, "export default ({provider}) => provider === 'ollama'")
  f.graph.nodes.find((n) => n.id === 'plan')!.config.hooks = ['pinned']
  const updated = await f.api('/flows', { graph: f.graph })
  const r = await f.enable({ ...interval, flowId: updated.id })
  await writeFile(script, "export default ({provider}) => provider === 'codex'")
  const after = await f.now(r)
  assert.equal(after.enabled, false)
  assert.equal(after.reason, 'AUTOMATION_PLAN_CHANGED')
  assert.equal(f.store().list().length, 0)
  assert.equal(f.calls.length, 0)
})
test('a scheduled coding run still needs the usual tool decision and cannot self-approve', async (t) => {
  const f = await fixture(t, 'plan-and-code')
  const r = await f.enable(interval)
  const result = await f.now(r)
  const runId = result.logs[0].runId
  for (let i = 0; i < 200 && f.store().get(runId).state !== 'waiting_tool_approval'; i++) await pause(15)
  const current = f.store().get(runId)
  assert.equal(current.state, 'waiting_tool_approval', current.reason)
  assert.equal(current.receiptId, undefined)
  const skip = await f.now(r)
  assert.equal(skip.logs[0].reason, 'AUTOMATION_OVERLAP')
})
test('restart with uncertain dispatch never sends it again', async (t) => {
  const f = await fixture(t)
  const rule = await f.enable(interval)
  const store = f.store()
  const stored = store.read<{ logs: unknown[] }>('automation-v1', rule.id)
  stored.logs.unshift({
    eventId: randomUUID(),
    revision: 1,
    status: 'pending',
    source: 'interval',
    launchKey: randomUUID(),
    at: rule.nextAt,
    scheduledAt: rule.nextAt,
  })
  store.save('automation-v1', rule.id, stored)
  await f.restart()
  await f.tick(Date.parse(rule.nextAt) + 100_000)
  const latest = await f.latest()
  assert.equal(latest.enabled, false)
  assert.equal(latest.logs[0].status, 'unknown')
  assert.equal(f.store().list().length, 0)
})
