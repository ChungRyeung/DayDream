import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { Engine } from '../daemon/engine.ts'
import { Store } from '../daemon/store.ts'
import { createServer } from '../daemon/server.ts'
import type { ProviderRequest } from '../daemon/provider-types.ts'
import type { Run } from '../shared/contracts.ts'
async function setup(t: TestContext, mode = 'normal') {
  // Windows TEMP can assign explicit ACLs, which must be rejected before apply.
  const root = await mkdtemp(join(import.meta.dirname, 'ac-sessions-')),
    home = join(root, 'home'),
    dir = join(root, 'project')
  await mkdir(home)
  await mkdir(dir)
  await mkdir(join(root, 'registry'))
  const file = join(dir, 'x.mjs')
  await writeFile(file, 'export const x = 0\n')
  await writeFile(
    join(dir, 'x.test.mjs'),
    "import test from 'node:test'\nimport {x} from './x.mjs'\ntest('positive',()=>{if(x<1)throw Error()})\n",
  )
  const calls: ProviderRequest[] = []
  const store = new Store(home)
  const gate = Promise.withResolvers<void>()
  const engine = new Engine(
    store,
    home,
    async (req) => {
      calls.push(req)
      req.onSession('provider-session-' + calls.length)
      if (calls.length === 1) {
        if (mode === 'ask') return { summary: '', question: 'First value?', edits: [] }
        if (mode === 'uncertain') throw Error('REPLY_LOST')
        if (mode === 'wait') await gate.promise
      }
      return {
        summary: 'summary-' + calls.length,
        actualModel: req.model,
        edits: [{ path: 'x.mjs', content: 'export const x = ' + calls.length + '\n' }],
      }
    },
    join(root, 'registry'),
  )
  const app = createServer(engine, 'test', () => assert.fail())
  t.after(async () => {
    gate.resolve()
    await engine.stop()
    await app.close()
    engine.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const headers = { host: '127.0.0.1:8765', 'x-canvas': 'test' }
  const req = (path: string, payload?: object, key: string = randomUUID()) =>
    app.inject({
      url: '/api' + path,
      method: payload ? 'POST' : 'GET',
      headers: { ...headers, 'idempotency-key': key },
      payload,
    })
  async function call(path: string, body?: object, key?: string) {
    const result = await req(path, body, key)
    assert.equal(result.statusCode, 200, result.body)
    return result.json()
  }
  const applicable = mode === 'apply'
  const selection = { dir, base: 'current', files: ['x.mjs'], tests: applicable ? ['x.test.mjs'] : [] }
  const body = {
    ...selection,
    goal: 'initial goal',
    expectedHash: (await call('/preview', selection)).baseHash,
    recipe: 'single',
    scope: applicable ? 'applicable' : 'proposal_only',
    allowSend: true,
    provider: 'claude',
  }
  async function wait(id: string, ...states: string[]) {
    const until = Date.now() + 18000
    while (Date.now() < until) {
      const run = store.get(id)
      if (states.includes(run.state) || states.includes(run.phase)) return run
      if (['failed', 'unknown', 'cancelled'].includes(run.state)) assert.fail(run.reason)
      await pause(20)
    }
    assert.fail(store.get(id).phase)
  }
  async function start(opts = {}) {
    const r = await call('/runs', { ...body, ...opts })
    return r as Run
  }
  return { call, req, calls, store, gate, wait, start, body, file }
}
const message = (r: Run) => ({
  goal: 'follow up',
  parentId: r.id,
  stateVersion: r.stateVersion,
  allowSend: true,
  questionId: r.questionId,
})
const thread = (r: Run) => '/sessions/' + r.hostSessionId

test('V18/V19: passive context, fixed rules, candidate overlay and clean model fork', async (t) => {
  const { call, calls, req, start, wait, body } = await setup(t)
  const a = await wait((await start()).id, 'proposal_ready'),
    url = thread(a)
  const context = await call('/runs/' + a.id + '/context')
  assert.equal(context.sessionId, a.hostSessionId)
  const session = await call(url)
  const pinned = await call(url + '/context', {
    revision: session.revision,
    action: 'pin',
    text: 'keep this rule',
  })
  const plan = await call(url + '/preview', message(a))
  assert.match(plan.instruction, /keep this rule/)
  assert.match(plan.instruction, /summary-1/)
  assert.equal(calls.length, 1)
  const b = await call(url + '/messages', { ...message(a), planHash: plan.context.planHash })
  const r = await wait(b.id, 'proposal_ready')
  assert.equal(r.parentId, a.id)
  assert.equal(r.turn, 2)
  assert.notEqual(r.sessionId, a.sessionId)
  assert.equal(calls[1].files[0].content, 'export const x = 1\n')
  const fork = await call('/runs', { ...body, provider: 'gemini', goal: 'use the file', checkpoint: r.id })
  const child = await wait(fork.id, 'proposal_ready')
  assert.notEqual(child.hostSessionId, a.hostSessionId)
  assert.equal(calls[2].instruction, 'use the file')
  assert.equal(calls[2].files[0].content, 'export const x = 2\n')
  assert.equal((await req('/runs', { ...body, session: a.hostSessionId, checkpoint: a.id })).statusCode, 400)
  await call(url + '/context', {
    revision: (await call(url)).revision,
    action: 'forget',
    item: pinned.pins[0].id,
  })
  assert.equal((await req('/runs', { ...body, checkpoint: r.id })).statusCode, 409)
  assert.equal((await req(thread(child) + '/messages', message(child))).statusCode, 409)
  assert.equal(calls.length, 3)
  const fresh = await call(url + '/preview', message(r))
  assert.equal(fresh.context.mode, 'sanitized')
  assert.equal(fresh.instruction, 'follow up')
  assert.equal(fresh.files[0].content, 'export const x = 0\n')
  assert.equal((await req(url + '/messages', message(r))).json().error, 'PLAN_REQUIRED')
  const clean = await call(url + '/messages', { ...message(r), planHash: fresh.context.planHash })
  const next = await wait(clean.id, 'proposal_ready')
  const after = await call(url + '/preview', message(next))
  assert.doesNotMatch(after.instruction, /summary-1|summary-2|keep this rule/)
})
test('V73: only one answer wins, lost response safely replays, old questions close', async (t) => {
  const { call, req, calls, start, wait } = await setup(t, 'ask')
  const a = await wait((await start()).id, 'stopped'),
    url = thread(a) + '/messages'
  const key = randomUUID()
  const body = message(a)
  const [one, two] = await Promise.all([req(url, body, key), req(url, { ...body, goal: 'different' })])
  assert.deepEqual([one.statusCode, two.statusCode].sort(), [200, 409])
  const r = await wait((one.statusCode === 200 ? one : two).json().id, 'proposal_ready')
  if (one.statusCode === 200) assert.equal((await call(url, body, key)).id, r.id)
  assert.match(calls[1].instruction, /First value/)
  assert.equal((await req('/questions/' + a.questionId)).statusCode, 409)
  assert.equal(calls.length, 2)
})
test('V72: pause holds new work, a next-turn request has one receipt and one child', async (t) => {
  const { call, req, calls, start, wait, gate, store } = await setup(t, 'wait')
  const a = await wait((await start()).id, 'session_observed'),
    url = thread(a) + '/messages'
  const key = randomUUID()
  const body = { ...message(a), next: true }
  assert.equal((await call(url, body, key)).status, 'queued')
  assert.equal((await req(url, body)).statusCode, 409)
  await call('/runs/' + a.id + '/pause', { stateVersion: a.stateVersion })
  gate.resolve()
  const paused = await wait(a.id, 'paused')
  assert.equal(calls.length, 1)
  await call('/runs/' + a.id + '/resume', { stateVersion: paused.stateVersion })
  for (let i = 0; i < 200 && store.receipt(key)!.runId === a.id; i++) await pause(20)
  const child = await wait(store.receipt(key)!.runId, 'proposal_ready')
  assert.equal(child.parentId, a.id)
  assert.equal((await call(url, body, key)).runId, child.id)
  assert.equal((await call(url + '/' + child.submissionId)).id, child.id)
  assert.equal(calls.length, 2)
})
test('V94/V95: accepted edit invalidates prior approval, stale apply has no file effects', async (t) => {
  const { call, req, wait, start, store, file } = await setup(t, 'apply')
  const a = await start()
  let r = await wait(a.id, 'waiting_tool_approval')
  for (let i = 0; i < 2 && r.tool && r.state === 'waiting_tool_approval'; i++) {
    await call('/tool-requests/' + r.tool.id + '/decision', {
      decision: 'allow_once',
      stateVersion: r.stateVersion,
      fingerprint: r.tool.fingerprint,
    })
    r = await wait(a.id, 'waiting_approval', 'waiting_tool_approval', 'review_blocked')
  }
  assert.equal(r.state, 'waiting_approval', r.reason)
  // The current turn is complete while the queued instruction has not yet
  // been accepted as a child. The parent approval must stay closed.
  store.save('pending-turn', r.id, { key: randomUUID(), status: 'queued' })
  const guarded = await req('/runs/' + r.id + '/apply', {
    stateVersion: r.stateVersion,
    reviewHash: r.review!.reviewHash,
    generation: r.review!.generation,
    postTest: false,
  })
  assert.equal(guarded.statusCode, 409)
  assert.equal(guarded.json().error, 'STALE_APPROVAL')
  assert.equal(store.keys('receipt').length, 0)
  store.save('pending-turn', r.id, { status: 'cancelled' })
  const key = randomUUID(),
    path = thread(r) + '/messages'
  const b = await call(path, message(r), key)
  assert.equal((await call(path, message(r), key)).id, b.id)
  assert.equal(store.get(r.id).state, 'superseded')
  const apply = {
    stateVersion: r.stateVersion,
    reviewHash: r.review!.reviewHash,
    generation: r.review!.generation,
    postTest: false,
  }
  assert.equal((await req('/runs/' + r.id + '/apply', apply)).statusCode, 409)
  assert.equal(store.keys('receipt').length, 0)
  assert.equal(await readFile(file, 'utf8'), 'export const x = 0\n')
  await wait(b.id, 'waiting_tool_approval')
})
test('V96: revoking upstream material closes the manual workspace for a pending fork', async (t) => {
  const { call, req, wait, start, calls } = await setup(t)
  const r = await wait((await start()).id, 'proposal_ready')
  const fork = await wait((await start({ provider: 'manual', checkpoint: r.id })).id, 'waiting_handoff')
  const url = '/runs/' + fork.id
  const { stateVersion } = await call(url + '/open')
  const s = await call(thread(r))
  await call(thread(r) + '/context', { revision: s.revision, action: 'exclude', text: 'x.mjs' })
  assert.equal((await req(url + '/open')).statusCode, 409)
  assert.equal((await req(url + '/handoff', { stateVersion })).statusCode, 409)
  assert.equal((await req(thread(r) + '/messages', message(r))).statusCode, 409)
  assert.equal(calls.length, 1)
})
test('V75: manual handoff freezes reviewed files, later saves cannot mutate a proposal', async (t) => {
  const { call, req, wait, start, calls, file } = await setup(t)
  const a = await wait((await start({ provider: 'manual' })).id, 'waiting_handoff')
  const url = '/runs/' + a.id
  const { folder, stateVersion } = await call(url + '/open')
  const copy = join(folder, 'x.mjs')
  await writeFile(copy, 'export const x = 25\n')
  assert.equal((await req(url + '/handoff', { stateVersion: 1 })).statusCode, 409)
  await call(url + '/handoff', { stateVersion })
  await wait(a.id, 'proposal_ready')
  await writeFile(copy, 'export const x = 30\n')
  assert.match((await call(url + '/diff')).patch, /x = 25/)
  assert.equal(await readFile(file, 'utf8'), 'export const x = 0\n')
  assert.equal(calls.length, 0)
})

test('V72/V94 · unconfirmed delivery never opens another turn even after a failed call', async (t) => {
  const { start, calls, wait, req } = await setup(t, 'uncertain')
  const r = await wait((await start()).id, 'failed')
  assert.equal(r.delivery, 'unknown')
  const res = await req(thread(r) + '/messages', message(r))
  assert.equal(res.statusCode, 409)
  assert.equal(res.json().error, 'DELIVERY_UNCONFIRMED')
  assert.equal(calls.length, 1)
})

test('V75 PC takeover waits for provider completion, blocks queued turns, captures one generation only', async (t) => {
  const { call, req, wait, start, gate, calls, file, store } = await setup(t, 'wait')
  const r = await wait((await start()).id, 'session_observed')
  const base = '/runs/' + r.id
  const token = randomUUID()
  const body = { stateVersion: r.stateVersion }
  const requested = await call(base + '/takeover', body, token)
  assert.equal(requested.editLease.status, 'requested')
  assert.equal((await call(base + '/takeover', body, token)).stateVersion, requested.stateVersion)
  assert.equal((await req(base + '/open')).statusCode, 409)
  assert.equal((await req(thread(r) + '/messages', { ...message(requested), next: true })).statusCode, 409)
  gate.resolve()
  const ready = await wait(r.id, 'waiting_handoff')
  const lease = await call(base + '/open')
  assert.equal(lease.attemptId, r.attemptId)
  assert.equal(lease.epoch, requested.editLease.epoch)
  const work = join(lease.folder, 'x.mjs')
  assert.equal(await readFile(work, 'utf8'), 'export const x = 1\n')
  await writeFile(work, 'export const x = 77\n')
  assert.equal((await req(base + '/handoff', body)).statusCode, 409)
  await call(base + '/handoff', { stateVersion: ready.stateVersion })
  const done = await wait(r.id, 'proposal_ready')
  assert.equal(done.editLease?.status, 'collected')
  assert.notEqual(done.editLease?.initialHash, done.editLease?.collectedHash)
  await writeFile(work, 'export const x = 99\n')
  assert.match(store.patch(r.id), /x = 77/)
  assert.equal(await readFile(file, 'utf8'), 'export const x = 0\n')
  assert.equal((await req(base + '/open')).statusCode, 409)
  assert.equal(calls.length, 1)
})
