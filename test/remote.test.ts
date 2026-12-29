import {mobileVersion} from '../daemon/rust-mobile-shell.ts'
import { get } from 'node:http'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { mobileFixture, original, fixed } from './fixtures/mobile.ts'
import { makeNode } from '../web/graph.js'
import { active } from '../shared/contracts.ts'
import { notificationBodies, notifyTarget, publicAddress } from '../daemon/remote-notify.ts'
const origin = 'https://my-pc.example'
const host = 'my-pc.example'
const version = (r: { stateVersion: number; cursor: string }) => ({
  stateVersion: r.stateVersion,
  cursor: r.cursor,
})
async function fixture(t: TestContext, multi = false) {
  const f = await mobileFixture(multi)
  t.after(f.close)
  const { pc, api, saved, store } = f
  const { remote } = pc
  assert.equal((await api('remote')).enabled, false)
  await api('remote', { enabled: true, origin: 'http://127.0.0.1', port: 8766 }, 400)
  await api('remote', { enabled: true, origin, port: 8765 }, 400)
  await remote.enable(origin, 0)
  const socket = remote.status().port
  const request = (path: string, headers: Record<string, string>, payload?: object) =>
    remote.app.inject({
      method: payload ? 'POST' : 'GET',
      url: '/api/' + path,
      headers: { host, origin, 'x-forwarded-proto': 'https', 'x-daydream-mobile':mobileVersion, 'sec-fetch-site': 'same-origin', ...headers },
      payload,
    })
  async function pair() {
    const q = remote.auth.createPair()
    const c = await request('pairing/claim', {}, { token: new URL(q.url).hash.slice(6), name: 'mobile' })
    assert.equal(c.statusCode, 200)
    await api('pairing/' + q.id + '/approve', { code: c.json().code })
    const d = await request('pairing/' + q.id + '/complete', { 'x-pair-claim': c.json().claimToken }, {})
    assert.equal(d.statusCode, 200)
    const headers = {
      cookie: String(d.headers['set-cookie']).split(';')[0],
      'x-csrf-token': d.json().csrfToken,
    }
    const mobile = async (path: string, body?: object, status = 200, key: string = randomUUID()) => {
      const res = await request(path, { ...headers, 'idempotency-key': key }, body)
      assert.equal(res.statusCode, status, path + ' ' + res.json().error)
      return res.json()
    }
    return { mobile, headers, device: d.json().device.id }
  }
  const phone = await pair()
  const { mobile } = phone
  const launch = { id: saved.id, version: saved.version, answers: {}, allowSend: true }
  async function ready() {
    await f.publish()
    const k = randomUUID()
    const { runId } = await mobile('flows/run', launch, 200, k)
    assert.deepEqual(await mobile('flows/run', launch, 200, k), { runId })
    assert.equal((await mobile('requests/' + k)).runId, runId)
    const path = 'runs/' + runId
    for (let i = 0; i < 1150; i++) {
      const r = store.get(runId)
      if (r.state === 'waiting_tool_approval') {
        const d = await mobile(path)
        assert.equal(d.tool.sensitive, false)
        await mobile(path + '/decide', {
          ...version(d),
          fingerprint: d.tool.fingerprint,
          decision: 'allow_once',
        })
      }
      if (!active.includes(r.state) && !f.engine.slots.has(r.id)) {
        assert.equal(r.state, 'waiting_approval', r.reason)
        return { path, d: await mobile(path) }
      }
      await pause(25)
    }
    assert.fail(store.get(runId).phase)
  }
  return { ...f, ...phone, launch, request, socket, pair, ready }
}
test('P3-3 remote publication checks every frozen subflow member, inactive branch and legacy grant', async (t) => {
  const { pc, api, mobile, make, store, engine } = await fixture(t)
  let calls = 0
  engine.model = async () => {
    calls++
    throw Error('unexpected dispatch')
  }
  const root = make()
  Object.assign(root.nodes.find((n) => n.id === 'plan')!.config, { provider: 'claude', model: 'sonnet' })
  const inner = await api('subflows', { graph: root, nodes: ['plan'], name: 'inner' })
  const outer = await api('subflows', { graph: inner.graph, nodes: ['plan', 'fix'], name: 'outer' })
  assert.equal(outer.record.depth, 2)
  const branch = make('branch')
  Object.assign(branch.nodes.find((n) => n.id === 'coverage')!.config, { provider: 'codex', model: '' })
  const research = make()
  research.nodes.find((n) => n.id === 'plan')!.config.model = 'qwen2.5:3b'
  for (const graph of [outer.graph, branch, research]) {
    const { id, version } = await api('flows', { graph })
    const share = { id, version, shared: true }
    const reason = graph === research ? 'RESEARCH_MODEL_RESTRICTED' : 'LOCAL_INFERENCE_REQUIRED'
    assert.equal((await api('remote/flow', share, 403)).error, reason)
    assert.ok(!(await api('remote')).flows.some((f: { id: string }) => f.id === id))
    const access = pc.remote.scope.access()
    access.flows[id + '/' + version] = { id, version, pin: 'old', routes: {} }
    pc.remote.scope.save(access)
    assert.deepEqual((await mobile('snapshot')).flows, [])
    assert.equal(
      (
        await mobile(
          'flows/run',
          { id, version, answers: graph === branch ? { choice: '구현' } : {}, allowSend: true },
          403,
        )
      ).error,
      reason,
    )
    await api('remote/flow', { ...share, shared: false })
  }
  assert.equal(store.list().length, 0)
  assert.equal(calls, 0)
})

test('V56 remote approval and Undo remain available after PC review without reactivating a cloud team', async (t) => {
  const { api, mobile, make, store, engine, dir } = await fixture(t)
  const graph = make()
  Object.assign(graph.nodes.find((n) => n.id === 'review')!.config, { provider: 'codex', model: '' })
  const model = engine.model!
  let calls = 0
  engine.model = async (req) => {
    calls++
    return model(req)
  }
  const { planHash } = await api('flows/plan', { graph })
  const { id } = await api('flows/run', { graph, planHash, allowSend: true })
  await api('remote/run', { id, shared: true })
  const path = 'runs/' + id
  let waited = false
  for (let i = 0; i < 900; i++) {
    const r = store.get(id)
    if (r.state === 'waiting_tool_approval') {
      waited = true
      const d = await mobile(path)
      assert.ok(d.allowedActions.includes('cancel'))
      assert.ok(!d.allowedActions.includes('decide'))
      assert.match(d.pcOnly.join(' '), /로컬 모델/)
      const approval = { ...version(d), fingerprint: d.tool.fingerprint, decision: 'allow_once' }
      await mobile(path + '/decide', approval, 403)
      assert.equal(store.get(id).stateVersion, d.stateVersion)
      await api('tool-requests/' + r.tool!.id + '/decision', {
        stateVersion: d.stateVersion,
        fingerprint: d.tool.fingerprint,
        decision: 'allow_once',
      })
    }
    if (!active.includes(r.state) && !engine.slots.has(id)) break
    await pause(25)
  }
  assert.ok(waited)
  const d = await mobile(path)
  assert.equal(d.state, 'waiting_approval', d.reason)
  assert.ok(d.allowedActions.includes('approve'))
  assert.ok(!d.allowedActions.includes('prepare'))
  assert.ok(!d.allowedActions.includes('retry'))
  assert.equal(calls, 3)
  await mobile(path + '/prepare', version(d), 403)
  await mobile(path + '/approve', {
    ...version(d),
    reviewHash: d.review.reviewHash,
    generation: d.generation,
    postTest: true,
  })
  const applied = await mobile(path)
  assert.equal(applied.postTest, 'passed')
  assert.equal(await readFile(join(dir, 'total.mjs'), 'utf8'), fixed)
  await mobile(path + '/undo', {
    ...version(applied),
    version: applied.receipt.version,
    observation: applied.receipt.observation,
  })
  assert.equal(await readFile(join(dir, 'total.mjs'), 'utf8'), original)
  assert.equal(calls, 3)
})
test('P3-1/P3-3 remote never acquires PC privileges; only published versions and exact answer choices launch', async (t) => {
  const { pc, mobile, request, headers, launch, api, publish, make } = await fixture(t)
  assert.equal((await request('snapshot', {})).statusCode, 401)
  for (const change of [
    { 'x-canvas': 'local-test' },
    { host: '127.0.0.1:8765' },
    { origin: 'https://other.example' },
    { 'sec-fetch-site': 'cross-site' },
    { 'x-forwarded-proto': 'http' },
  ] as Record<string, string>[])
    assert.equal((await request('snapshot', { ...headers, ...change })).statusCode, 403)
  assert.equal(
    (
      await pc.inject({
        url: '/api/health',
        headers: { host: '127.0.0.1:8765', 'x-canvas': 'local-test', 'x-forwarded-for': '127.0.0.1' },
      })
    ).statusCode,
    403,
  )
  for (const path of [
    'remote',
    'flows',
    'shutdown',
    'gc',
    'ui',
    'tokens/rotate',
    'runs/' + randomUUID() + '/handoff',
    'runs/' + randomUUID() + '/hooks',
  ])
    await mobile(path, {}, 403)
  await mobile('flows/run', launch, 403)
  await publish()
  await mobile('flows/run', { ...launch, version: 2 }, 403)
  await mobile('flows/run', { ...launch, dir: 'C:\\' }, 403)
  const graph = make('branch')
  const { id, version } = await api('flows', { graph })
  await api('remote/flow', { id, version, shared: true })
  const body = { id, version, allowSend: true }
  await mobile('flows/run', { ...body, answers: { choice: 'unknown' } }, 409)
  const { runId } = await mobile('flows/run', { ...body, answers: { choice: '테스트' } })
  assert.equal((await mobile('runs/' + runId)).recipe, 'canvas')
  await api('remote', { enabled: false })
  assert.equal((await request('snapshot', headers)).statusCode, 403)
})
test('V56/P3-4 two device cursors, stale approval, rejection withdrawal, one actual application and Undo', async (t) => {
  const { ready, pair, dir, mobile, store } = await fixture(t)
  const { path, d } = await ready()
  assert.match(d.patch, /price \* count \+ delivery/)
  assert.equal(d.review.check.status, 'passed')
  assert.ok(!JSON.stringify(d).includes(JSON.stringify(dir).slice(1, -1)))
  const approval = (r: typeof d) => ({
    ...version(r),
    reviewHash: r.review.reviewHash,
    generation: r.generation,
    postTest: true,
  })
  await mobile(path + '/approve', { ...approval(d), acceptExisting: 'a'.repeat(64) }, 403)
  await mobile(path + '/approve', { ...approval(d), generation: 99 }, 409)
  await mobile(path + '/reject', { ...version(d), generation: d.generation })
  const pending = await mobile(path)
  await mobile(path + '/withdraw', { ...version(pending), decisionId: pending.rejection.id })
  await mobile(path + '/approve', approval(d), 409)
  const a = await mobile(path),
    b = await pair(),
    second = await b.mobile(path)
  assert.notEqual(second.cursor, a.cursor)
  await b.mobile(path + '/approve', approval(a), 409)
  const key = randomUUID()
  await mobile(path + '/approve', approval(a), 200, key)
  await mobile(path + '/approve', approval(a), 200, key)
  await b.mobile(path + '/approve', approval(second), 409)
  await b.mobile('requests/' + key, undefined, 404)
  assert.equal(store.keys('receipt').length, 1)
  assert.equal(await readFile(join(dir, 'total.mjs'), 'utf8'), fixed)
  const applied = await mobile(path)
  assert.equal(applied.receipt.actual[0].restorable, true)
  assert.equal(applied.postTest, 'passed')
  assert.equal(applied.receipt.postTest, 'passed')
  assert.equal(applied.receipt.postInput, 'unchanged')
  assert.equal(applied.receipt.postEvidence, undefined)
  const undo = {
    ...version(applied),
    observation: applied.receipt.observation,
    version: applied.receipt.version,
  }
  await mobile(path + '/undo', { ...undo, observation: 'b'.repeat(64) }, 409)
  await mobile(path + '/undo', undo)
  assert.equal(await readFile(join(dir, 'total.mjs'), 'utf8'), original)
  assert.equal((await mobile(path)).state, 'undone')
})
test('P3-5 partial replacement with direct change preserves rss.ts, restores two confirmed files and keeps PC lock', async (t) => {
  const { ready, engine, dir, mobile, files } = await fixture(t, true)
  const { path, d } = await ready()
  let writes = 0
  engine.writer.boundary = (phase) => {
    if (phase === 'after_os_write' && ++writes === 3) {
      writeFileSync(join(dir, 'rss.ts'), '// user edit\n')
      throw new Error('EFFECT_UNKNOWN')
    }
  }
  await mobile(path + '/approve', {
    ...version(d),
    generation: d.generation,
    reviewHash: d.review.reviewHash,
    postTest: false,
  })
  engine.writer.boundary = undefined
  const partial = await mobile(path)
  assert.equal(partial.state, 'recovery_required')
  assert.equal(partial.receipt.actual.filter((r: { restorable: boolean }) => r.restorable).length, 2)
  const recovery = {
    ...version(partial),
    version: partial.receipt.version,
    observation: partial.receipt.observation,
  }
  await mobile(path + '/confirm-kept', recovery, 403)
  await mobile(path + '/recover', recovery)
  for (const file of files)
    assert.equal(await readFile(join(dir, file), 'utf8'), file === 'rss.ts' ? '// user edit\n' : original)
  const held = await mobile(path)
  assert.equal(held.receipt.locked, true)
  assert.throws(() => engine.writer.registry.check(dir))
})
test('V102 session-backed memory follows the pinned run, never a new session head or free-text source',async t=>{
  const {store,api,mobile,make,dir,files,pc}=await fixture(t)
  const session=randomUUID()
  const makeSource=(localOnly:boolean)=>store.create(randomUUID(),{
    dir,recipe:'single',scope:'proposal_only',base:'current',tests:[],files,
    goal:'Source session',localOnly,expectedHash:'x',allowSend:true,
    provider:'ollama',model:'gemma4:12b',
  },{hostSessionId:session})
  const setHead=(head:string,epoch=0)=>store.save('session',session,{id:session,head,epoch,excluded:[]})
  const create=async (head:string)=>{
    setHead(head)
    const pin=await api('flows/memory/pin',{
      dir,text:'Use the pinned unit.',source:'현지 규칙',roles:['plan'],
      expiresAt:new Date(Date.now()+3600000).toISOString(),link:{session,path:files[0],from:1,to:1},
    })
    assert.equal(pin.evidence.sourceRun,head)
    const graph=make()
    graph.nodes.push(makeNode('Settings','rules',0,0,{memoryIds:[pin.id]}))
    graph.edges.push({from:'rules.settings',to:'plan.settings'})
    const {id,version}=await api('flows',{graph})
    return {id,version,shared:true}
  }
  const privateRun=makeSource(true),grantable=makeSource(false),later=makeSource(false)
  const privateFlow=await create(privateRun.id)
  const flow=await create(grantable.id)
  setHead(later.id)
  await api('remote/run',{id:later.id,shared:true})
  for(const item of [privateFlow,flow])assert.equal((await api('remote/flow',item,403)).error,'REMOTE_DENIED')
  const grant=(shared:boolean)=>api('remote/run',{id:grantable.id,shared})
  await grant(true)
  await api('remote/flow',flow)
  assert.equal((await mobile('snapshot')).flows.length,1)
  const {runId}=await mobile('flows/run',{id:flow.id,version:flow.version,answers:{},allowSend:true})
  assert.equal(pc.remote.scope.visible(runId).team!.roles.plan.memories?.[0].evidence?.sourceRun,grantable.id)
  await grant(false)
  await mobile('runs/'+runId,undefined,403)
  await grant(true)
  assert.deepEqual((await mobile('snapshot')).flows,[])
  await mobile('runs/'+runId,undefined,403)
  await api('remote/flow',flow)
  await api('remote/run',{id:runId,shared:true})
  setHead(later.id,1)
  assert.deepEqual((await mobile('snapshot')).flows,[])
  await mobile('runs/'+runId,undefined,403)
  await api('remote/run',{id:runId,shared:true},403)
})
test('V102 private runs, hidden ancestors, unknown IDs and unpublished results do not affect device snapshots', async (t) => {
  const { store, api, mobile, make, launch, publish } = await fixture(t)
  await publish()
  const before = await mobile('snapshot')
  const g = make()
  g.localOnly = true
  const f = await api('flows', { graph: g })
  await api('remote/flow', { id: f.id, version: f.version, shared: true }, 403)
  const secret = 'private-only-42'
  const hidden = store.create(randomUUID(), {
    dir: 'private',
    recipe: 'single',
    scope: 'proposal_only',
    files: [],
    base: 'current',
    tests: [],
    goal: secret,
    localOnly: true,
    expectedHash: 'x',
    allowSend: true,
  })
  const child = store.create(randomUUID(), { ...hidden.input, localOnly: false }, { parentId: hidden.id })
  for (const id of [hidden.id, child.id]) {
    await api('remote/run', { id, shared: true }, 403)
    await mobile('runs/' + id, undefined, 403)
    await mobile('runs/' + id + '/cancel', { stateVersion: 1, cursor: 'a'.repeat(64) }, 403)
  }
  assert.deepEqual(await mobile('events'), before)
  const key = randomUUID()
  const r = await mobile('flows/run', launch, 200, key)
  const live = await mobile('snapshot')
  assert.equal(live.runs.length, 1)
  assert.ok(!JSON.stringify(live).includes(secret))
  await publish(false)
  assert.deepEqual((await mobile('snapshot')).runs, [])
  await mobile('requests/' + key, undefined, 404)
  await mobile('runs/' + r.runId, undefined, 403)
})

test('canvas questions bind a targeted retry to the approved role and saved version; no graph mutation', async (t) => {
  const { engine, store, publish, launch, mobile, api } = await fixture(t)
  const model = engine.model!
  const token = 'retry-answer-42'
  let asked = false
  const received: string[] = []
  engine.model = async (req) => {
    if (!req.task && !asked) {
      asked = true
      return { summary: '', question: 'How many shipments?', edits: [] }
    }
    if (req.instruction.includes(token)) received.push(req.task ?? 'code')
    return model(req)
  }
  await publish()
  const { runId } = await mobile('flows/run', launch)
  assert.equal(store.get(runId).input.localInference, true)
  async function settle(id: string) {
    for (let i = 0; i < 900; i++) {
      const r = store.get(id)
      if (!active.includes(r.state) && !engine.slots.has(id)) return r
      if (r.state === 'waiting_tool_approval') {
        const detail = await mobile('runs/' + id)
        await mobile('runs/' + id + '/decide', {
          ...version(detail),
          fingerprint: detail.tool.fingerprint,
          decision: 'allow_once',
        })
      }
      await pause(25)
    }
    assert.fail(store.get(id).phase)
  }
  assert.equal((await settle(runId)).state, 'stopped')
  const path = 'runs/' + runId,
    d = await mobile(path)
  const q = d.roles.find((r: { questionId?: string }) => r.questionId)
  const draft = {
    ...version(d),
    role: q.id,
    profile: d.profiles[0].id,
    answerId: q.questionId,
    memo: token,
  }
  const preview = path + '/retry/preview'
  await mobile(path + '/retry', { ...draft, allowSend: true }, 403)
  const plan = await mobile(preview, draft)
  assert.equal(plan.role, q.id)
  const b = { ...draft, ticket: plan.ticket, allowSend: true }
  for (const change of [{ answerId: randomUUID() }, { profile: 'd'.repeat(64) }]) {
    await mobile(preview, { ...draft, ...change }, 403)
    await mobile(path + '/retry', { ...b, ...change }, 403)
  }
  assert.equal((await mobile(path + '/retry', { ...b, memo: 'Changed answer' }, 409)).error, 'PLAN_CHANGED')
  assert.deepEqual(received, [])
  assert.equal(store.get(runId).stateVersion, d.stateVersion)
  const child = await mobile(path + '/retry', b)
  await mobile(path + '/retry', b, 409)
  const result = await settle(child.runId)
  assert.equal(result.input.localInference, true)
  assert.equal(result.state, 'waiting_approval', result.reason)
  assert.equal(result.parentId, runId)
  assert.deepEqual(received, ['code'])
  assert.equal(store.get(runId).state, 'superseded')
  assert.equal(store.get(runId).stateVersion, d.stateVersion + 1, 'one close across the shared claim')
  await api('remote/run', { id: runId, shared: false })
  await mobile('runs/' + child.runId, undefined, 403)
})

test('DEV-29 · device cursors replay ordered public transitions only inside the same grant', async (t) => {
  const { mobile, pair, store, api, request, headers } = await fixture(t)
  const run = store.create(randomUUID(), {
    dir: 'demo',
    recipe: 'single',
    scope: 'applicable',
    files: [],
    tests: [],
    base: 'current',
    goal: 'internal task',
    localOnly: false,
    expectedHash: 'x',
    allowSend: true,
  })
  await api('remote/run', { id: run.id, shared: true })
  const start = await mobile('snapshot')
  const path = 'events?after=' + start.cursor
  store.revise(run.id, { state: 'running', phase: 'secret-phase' })
  const hidden = store.create(randomUUID(), { ...run.input, localOnly: true })
  store.revise(run.id, { state: 'failed', phase: 'done' })
  const delta = await mobile(path)
  assert.deepEqual(
    delta.replay.map((e: { state: string }) => e.state),
    ['running', 'failed'],
  )
  assert.doesNotMatch(JSON.stringify(delta.replay), /secret-phase|globalId|seq|attemptId|internal task/)
  assert.ok(!JSON.stringify(delta).includes(hidden.id))
  assert.equal((await mobile('events?after=' + delta.cursor)).replay, undefined)
  assert.equal((await (await pair()).mobile(path)).replay, undefined)
  assert.equal((await request('events?after=123', headers)).statusCode, 403)
  assert.equal((await api('runs/snapshot')).cursor, store.eventHighWater())
  await api('remote/run', { id: run.id, shared: false })
  await api('remote/run', { id: run.id, shared: true })
  assert.equal((await mobile(path)).replay, undefined)
  const messages = notificationBodies(start, delta, origin)
  assert.deepEqual(
    messages.map((m) => JSON.parse(m).status),
    ['failed'],
  )
  assert.deepEqual(Object.keys(JSON.parse(messages[0])).sort(), ['link', 'status', 'title'])
  assert.ok(!messages[0].includes(run.id))
  assert.deepEqual(notificationBodies(delta, delta, origin), [])
})
test('DEV-30 · outbound notifications accept only configured HTTPS hosts and public A records', () => {
  for (const url of [
    undefined,
    'http://example.org/x',
    'https://user@example.org/x',
    'https://127.0.0.1/',
    'https://[::1]/',
    'https://box.local/',
    'https://example.org:8443/x',
  ])
    assert.equal(notifyTarget(url), undefined)
  assert.equal(notifyTarget('https://hooks.example.org/x')?.hostname, 'hooks.example.org')
  for (const ip of [
    '127.0.0.1',
    '169.254.169.254',
    '10.0.1.3',
    '192.168.0.1',
    '::1',
    '100.64.4.1',
    '224.2.0.1',
  ])
    assert.equal(publicAddress(ip), false)
  assert.equal(publicAddress('1.1.1.1'), true)
})

test('V102 active subscriber gets scope replacement without hidden rows or replay and closes on revocation', async (t) => {
  const { socket, headers, publish, store, api, device, mobile } = await fixture(t)
  const stream = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const req = get(
      {
        hostname: '127.0.0.1',
        port: socket,
        path: '/api/events',
        headers: {
          host,
          origin,
          ...headers,
          'x-forwarded-proto': 'https', 'x-daydream-mobile':mobileVersion,
          accept: 'text/event-stream',
          'last-event-id': 'old-untrusted',
        },
      },
      resolve,
    )
    req.on('error', reject)
    req.setTimeout(6000, () => req.destroy(new Error('STREAM_TIMEOUT')))
  })
  t.after(() => {
    stream.destroy()
  })
  assert.equal(stream.statusCode, 200)
  stream.setEncoding('utf8')
  const iterator = stream[Symbol.asyncIterator]()
  async function next() {
    let text = ''
    while (!text.includes('\n\n')) {
      const chunk = await iterator.next()
      assert.ok(!chunk.done)
      text += chunk.value
    }
    const [id, data] = text.split('\n')
    const s = JSON.parse(data.slice(6))
    assert.equal(id, 'id: ' + s.cursor)
    return s
  }
  const first = await next()
  assert.deepEqual(first, await mobile('snapshot'))
  const hidden = store.create(randomUUID(), {
    dir: 'private',
    recipe: 'single',
    scope: 'proposal_only',
    files: [],
    base: 'current',
    tests: [],
    goal: 'not-on-phone',
    localOnly: true,
    expectedHash: 'x',
    allowSend: true,
  })
  await pause(690)
  await publish()
  const second = await next()
  assert.equal(second.flows.length, 1)
  assert.equal(second.runs.length, 0)
  assert.ok(!JSON.stringify(second).includes(hidden.id))
  await publish(false)
  const last = await next()
  assert.equal(last.flows.length, 0)
  assert.notEqual(last.cursor, first.cursor)
  await api('devices/' + device + '/revoke', {})
  assert.equal((await iterator.next()).done, true)
  await mobile('snapshot', undefined, 401)
})
test('pending rejection from a revoked device cannot finalize at the deadline', async (t) => {
  const { ready, mobile, api, store, device } = await fixture(t)
  const { path, d } = await ready()
  await mobile(path + '/reject', { ...version(d), generation: d.generation })
  const pending = store.get(d.id)
  assert.equal(pending.state, 'reject_pending')
  await api('devices/' + device + '/revoke', {})
  t.mock.method(Date, 'now', () => Date.parse(pending.rejection!.deadline) + 50)
  await api('runs/' + d.id)
  assert.equal(store.get(d.id).state, 'review_blocked')
  assert.equal(store.get(d.id).rejection?.status, 'withdrawn')
  assert.equal(store.get(d.id).review, undefined)
})
