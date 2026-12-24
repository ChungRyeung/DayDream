import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, writeFile, rm, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Engine } from '../daemon/engine.ts'
import { Store } from '../daemon/store.ts'
import { createServer } from '../daemon/server.ts'
import { withLocalInference } from '../daemon/provider-policy.ts'
import { template } from '../web/graph.js'
import { active, type Run } from '../shared/contracts.ts'
import type { ProviderRequest, Proposal } from '../daemon/provider-types.ts'
import { LiveControl } from '../daemon/live-control.ts'

const source = 'export const double = x => x\n// RAW_FILE_SENTINEL\n'
const fixed = source.replace('=> x', '=> 2 * x')
const tests = [
  "import {double} from './double.mjs'",
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "test('positive',()=>assert.equal(double(3),6))",
  '',
].join('\n')
const plan = 'Double each argument using multiplication.'
const note = 'OPERATOR_NOTE_SENTINEL check negative cases.'
type View = ReturnType<LiveControl['view']>

async function until(predicate: () => unknown, detail: () => string) {
  const end = Date.now() + 15000
  while (!predicate()) {
    if (Date.now() > end) assert.fail(detail())
    await delay(10)
  }
}

async function fixture(t: TestContext, mode: 'read' | 'team' | 'code') {
  const root = await mkdtemp(join(import.meta.dirname, 'live-'))
  const [home, dir, registry] = ['home', 'dir', 'registry'].map((p) => join(root, p))
  for (const folder of [home, dir, registry]) await mkdir(folder)
  const file = join(dir, 'double.mjs')
  await writeFile(file, source)
  await writeFile(join(dir, 'double.test.mjs'), tests)
  const store = new Store(home)
  const calls: ProviderRequest[] = []
  const hold = Promise.withResolvers<void>()
  async function model(req: ProviderRequest): Promise<Proposal> {
    calls.push(req)
    req.onSession('SESSION_SENTINEL')
    if (req.task === 'plan') {
      await hold.promise
      return { edits: [], summary: plan }
    }
    if (req.task === 'review')
      return {
        edits: [],
        summary:
          mode === 'read' ? '<think>HIDDEN_SENTINEL</think>' : 'Both inputs and test assertions checked.',
        targetHash: req.targetHash,
        reviewedPaths: req.files.map((f) => f.path),
        verdict: 'approved',
        findings: [],
      }
    return { edits: [{ path: 'double.mjs', content: fixed }], summary: 'Doubled the argument.' }
  }
  const engine = new Engine(store, home, model, registry)
  const app = createServer(engine, 'test', () => assert.fail())
  t.after(async () => {
    hold.resolve()
    await engine.stop()
    await app.close()
    engine.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  async function api(path: string, body?: object, status = 200, key = randomUUID(), token = 'test') {
    const res = await app.inject({
      url: '/api' + path,
      method: body ? 'POST' : 'GET',
      payload: body,
      headers: { host: '127.0.0.1:8765', 'x-canvas': token, 'idempotency-key': key },
    })
    assert.equal(res.statusCode, status, path + ' ' + res.body.slice(0, 400))
    return res.json()
  }
  const selection = { dir, files: ['double.mjs'], tests: ['double.test.mjs'] }
  const goal = 'Double each input.'
  let run: Run
  if (mode === 'team') {
    const selected = { ...selection, base: 'current' }
    const input = {
      ...selected,
      goal,
      allowSend: true,
      recipe: 'plan-and-code',
      scope: 'applicable',
      expectedHash: (await api('/preview', selected)).baseHash,
      team: {
        roles: {
          plan: { provider: 'ollama', model: 'planner' },
          code: { provider: 'codex', model: 'writer' },
        },
      },
    }
    const { planHash } = await api('/plan', input)
    run = await api('/runs', { ...input, planHash })
  } else {
    const graph = template(mode === 'read' ? 'local-to-review' : 'plan-and-code', { ...selection, goal })
    const { planHash } = await api('/flows/plan', { graph })
    run = await api('/flows/run', { graph, planHash, allowSend: true })
  }
  const path = '/runs/' + run.id
  const current = () => store.get(run.id)
  const detail = () => JSON.stringify([current().phase, current().reason, current().team?.roles])
  await until(() => calls.length === 1, detail)
  const live = engine.slots.get(run.id)!.team!.live
  const read = (): Promise<View> => api(path + '/live')
  const post = (body: object, status = 200, key = randomUUID()) => api(path + '/live', body, status, key)
  return { store, engine, file, current, read, live, path, post, api, calls, hold, detail }
}

test('PC canvas pauses at the next model, dispatches a note once, and retains only safe evidence', async (t) => {
  const { store, engine, current, read, live, path, post, api, calls, hold, detail } = await fixture(
    t,
    'read',
  )
  await api(path + '/live', undefined, 401, randomUUID(), 'wrong')
  const initial = await read()
  assert.ok(initial.controllable)
  assert.deepEqual(initial.editable.sort(), ['coverage', 'review'])
  assert.deepEqual(
    initial.events.map((e) => [e.kind, e.role]),
    [['send', 'plan']],
  )
  assert.equal(
    live.view({ ...current(), input: { ...current().input, localInference: true } }).controllable,
    false,
  )
  assert.equal(
    withLocalInference(() => live.view(current()).controllable),
    false,
  )
  const mobile = withLocalInference(() => new LiveControl(current(), store))
  const automated = current()
  automated.input.automation = {
    id: randomUUID(),
    revision: 1,
    eventId: randomUUID(),
    source: 'timer',
    scheduledAt: new Date().toISOString(),
  }
  for (const controller of [mobile, new LiveControl(automated, store)]) {
    assert.equal(controller.view(current()).controllable, false)
    assert.throws(
      () => controller.change({ action: 'pause', revision: initial.revision }, current()),
      /LIVE_CONTROL_DENIED/,
    )
  }
  await post({ action: 'instruct', revision: initial.revision, role: 'plan', text: 'too late' }, 409)
  await post(
    { action: 'instruct', revision: initial.revision, role: 'coverage', text: 'api_key=not-a-secret' },
    400,
  )
  await post({ action: 'pause', revision: initial.revision, allowSend: true }, 400)
  const key = randomUUID()
  const pause = { action: 'pause', revision: initial.revision }
  const held = await post(pause, 200, key)
  assert.equal(held.pausing,true)
  assert.equal(held.paused,false)
  assert.deepEqual(await post(pause, 200, key), held)
  assert.equal(
    (await post({ action: 'resume', revision: initial.revision }, 409)).error,
    'STALE_LIVE_CONTROL',
  )
  const queued = await post({
    action: 'instruct',
    role: 'coverage',
    text: 'DROP_ME',
    revision: held.revision,
  })
  assert.deepEqual(queued.pending, { coverage: 'DROP_ME' })
  const cleared = await post({ action: 'clear', role: 'coverage', revision: queued.revision })
  assert.deepEqual(cleared.pending, {})
  await post({ action: 'instruct', role: 'review', text: note, revision: cleared.revision })
  hold.resolve()
  await until(() => live.view(current()).waiting.length > 0, detail)
  assert.equal(calls.length, 1)
  assert.equal(current().team!.calls, 1)
  assert.equal(engine.localSlots.size, 0)
  const waiting = await read()
  assert.ok(waiting.paused)
  assert.deepEqual(waiting.pending, { review: note })
  assert.doesNotMatch(JSON.stringify(waiting.events), /SENTINEL|DROP_ME/)
  await post({ action: 'resume', revision: waiting.revision })
  await until(() => !engine.slots.has(current().id), detail)
  assert.equal(current().state, 'report_ready', detail())
  assert.equal(calls.filter((req) => req.instruction.includes(note)).length, 1)
  assert.equal(calls.filter((req) => req.instruction.includes('DROP_ME')).length, 0)
  const ended = await read()
  assert.equal(ended.active, false)
  assert.deepEqual(ended.pending, {})
  const sent = ended.events.find((e) => e.kind === 'send' && e.role === 'review')!
  assert.ok(sent.from.includes('plan'))
  assert.ok(sent.text.includes(plan))
  assert.ok(sent.text.includes('추가 지시 포함'))
  assert.ok(sent.files.includes('plan.plan.txt'))
  assert.ok(sent.bytes! > 0)
  assert.equal(ended.events.filter((e) => e.kind === 'reply' && e.text === '[비공개]').length, 2)
  assert.doesNotMatch(JSON.stringify(ended), /SENTINEL|DROP_ME/)
  assert.doesNotMatch(JSON.stringify(store.get(current().id)), /OPERATOR_NOTE_SENTINEL|DROP_ME/)
  assert.equal((await post({ action: 'pause', revision: ended.revision }, 409)).error, 'LIVE_CONTROL_CLOSED')
})

test('cancelling a paused team releases the operator gate without dispatching a queued note', async (t) => {
  const { engine, current, read, live, path, post, api, calls, hold, detail } = await fixture(t, 'team')
  const held = await post({ action: 'pause', revision: (await read()).revision })
  await post({ action: 'instruct', role: 'code', text: note, revision: held.revision })
  hold.resolve()
  await until(() => live.view(current()).waiting.includes('code'), detail)
  await api(path + '/cancel', { stateVersion: current().stateVersion })
  await until(() => !engine.slots.has(current().id), detail)
  assert.equal(calls.length, 1)
  assert.deepEqual((await read()).pending, {})
  assert.equal((await read()).paused, false)
  assert.ok(
    (await read()).events.some((e) => e.kind === 'clear' && e.role === 'code' && e.from.includes('host')),
  )
  assert.equal(engine.localSlots.size, 0)
})

test('a directed canvas edit still requires host checks and explicit application approval', async (t) => {
  const { file, current, read, post, api, calls, hold, detail } = await fixture(t, 'code')
  await post({ action: 'instruct', role: 'fix', text: note, revision: (await read()).revision })
  hold.resolve()
  let approvals = 0
  const limit = Date.now() + 30000
  while (active.includes(current().state)) {
    const r = current()
    if (Date.now() > limit) assert.fail(detail())
    if (r.state === 'waiting_tool_approval' && r.tool) {
      const tool = r.tool
      await api('/tool-requests/' + tool.id + '/decision', {
        stateVersion: r.stateVersion,
        decision: 'allow_once',
        fingerprint: tool.fingerprint,
        acceptedChanges: tool.binding,
      })
      approvals++
    }
    await delay(15)
  }
  assert.ok(approvals > 0)
  assert.equal(current().state, 'waiting_approval', detail())
  assert.equal(await readFile(file, 'utf8'), source)
  assert.ok(calls.find((c) => !c.task)!.instruction.includes(note))
  assert.ok(!calls.find((c) => c.task === 'review')!.instruction.includes(note))
  const events = (await read()).events
  assert.ok(events.some((e) => e.kind === 'check' && e.from.includes('fix') && e.text.includes('passed')))
  assert.ok(events.some((e) => e.kind === 'send' && e.role === 'review' && e.from.includes('check')))
  assert.doesNotMatch(JSON.stringify(events), /SENTINEL/)
})
