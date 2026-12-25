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

async function fixture(
  t: TestContext,
  mode: 'read' | 'team' | 'code' | 'batch',
  adviser?: (req: ProviderRequest) => Proposal | Promise<Proposal>,
) {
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
    if (adviser && req.files[0]?.path === 'work-brief.txt') return adviser(req)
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
    const graph = template(
      mode === 'read' ? 'local-to-review' : mode === 'batch' ? 'three-providers' : 'plan-and-code',
      { ...selection, goal },
    )
    if (mode === 'batch')
      Object.assign(graph.nodes.find((n) => n.id === 'spec')!.config, { provider: 'lmstudio', model: 'tester' })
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

async function pausedBatch(t: TestContext, adviser: NonNullable<Parameters<typeof fixture>[2]>, readOnly = false) {
  const f = await fixture(t, readOnly ? 'read' : 'batch', adviser)
  const { post, read, live, current, hold, detail } = f
  await post({ action: 'pause', revision: (await read()).revision })
  hold.resolve()
  await until(() => live.view(current()).participants.includes('plan'), detail)
  const member = (role: string, required = true) => ({
    role,
    attempt: current().team!.roles[role].attemptId,
    required,
    text: 'BRIEF_SENTINEL_' + role,
  })
  const finished = async () => {
    await until(() => !live.view(current()).consulting, detail)
    return read()
  }
  return { ...f, member, finished }
}

test('local batch validates everyone before dispatch and preserves only linked evidence for each attempt', async (t) => {
  const { member, finished, post, read, calls, current, file, engine } = await pausedBatch(t, (req) => ({
    edits: [],
    summary: req.model === 'tester' ? 'Include the zero case.' : 'Use multiplication.',
    question: '',
  }))
  const { revision } = await read()
  const group = revision + 1
  const command = { action: 'batch', revision, timeout: 30 }
  const plan = member('plan'), spec = member('spec', false)
  for (const [other, status, message] of [
    [member('fix'), 403, 'LOCAL_ONLY_REQUIRED'],
    [member('review'), 409, 'STALE_LIVE_CONTROL'],
    [plan, 409, 'DUPLICATE_ROLE'],
    [{ ...spec, attempt: randomUUID() }, 409, 'STALE_LIVE_CONTROL'],
    [{ ...spec, text: 'api_key=not-a-secret' }, 400, 'SECRET_DETECTED'],
  ] as const) {
    assert.equal((await post({ ...command, members: [plan, other] }, status)).error, message)
  }
  const batch = { ...command, members: [plan, spec] }
  await post({ ...batch, timeout: 9 }, 400)
  assert.equal((await read()).revision, revision)
  assert.equal(calls.length, 1)
  const key = randomUUID()
  await post(batch, 200, key)
  const done = await finished()
  await post(batch, 200, key)
  assert.equal(calls.length, 3)
  assert.equal(done.paused, true)
  assert.equal(done.blockedBatch, undefined)
  assert.equal(done.budget.consultations, 2)
  assert.equal(done.budget.used, 3)
  assert.equal(engine.localSlots.size, 0)
  assert.deepEqual(done.pending, {})
  const events = done.events.filter((event) => event.group === group)
  assert.deepEqual(events.map((e) => e.kind), ['batch', 'consult', 'advice', 'consult', 'advice', 'batch'])
  assert.equal(events[0].seq, group)
  assert.deepEqual(events[0].members, batch.members.map(({ role, attempt, required }) => ({ role, attempt, required })))
  assert.equal(events.at(-1)?.result, 'complete')
  assert.equal(events.at(-1)?.parent, group)
  for (const [i, { role, attempt, text }] of batch.members.entries()) {
    const call = calls[i + 1]
    assert.equal(call.task, 'plan')
    assert.equal(call.localOnly, true)
    assert.deepEqual(call.files, [
      { path: 'work-brief.txt', content: JSON.stringify({ question: text, mode: 'read-only independent advisory' }) },
    ])
    const [sent, answer] = events.filter((e) => e.role === role)
    assert.equal(sent.provider, i === 0 ? 'ollama' : 'lmstudio')
    assert.equal(sent.attempt, attempt)
    assert.equal(sent.parent, group)
    assert.equal(answer.parent, sent.seq)
    assert.equal(answer.attempt, attempt)
    assert.equal(answer.text, i === 0 ? 'Use multiplication.' : 'Include the zero case.')
  }
  assert.doesNotMatch(JSON.stringify(done.events), /BRIEF_SENTINEL|SESSION_SENTINEL/)
  assert.doesNotMatch(JSON.stringify(current()), /BRIEF_SENTINEL/)
  assert.equal(await readFile(file, 'utf8'), source)
})

test('a request for clarification is an intermediate report, never a completed result', async t => {
  const { member, finished, read, post } = await pausedBatch(t, () => ({
    edits: [], question:'Which folder?', summary:'Not yet checked.',
  }),true)
  const {revision}=await read()
  await post({action:'batch',revision,timeout:30,members:[member('plan',true)]})
  const done=await finished()
  assert.equal(done.events.at(-1)?.result,'incomplete')
  assert.equal(done.events.find(x=>x.kind==='clarification')?.text,'Which folder?')
  assert.equal(done.events.some(x=>x.kind==='advice'),false)
  assert.equal(done.blockedBatch,revision+1)
  assert.equal((await post({action:'resume',revision:done.revision},409)).error,'BATCH_REVIEW_REQUIRED')
})

test('missing required advice blocks resume until the correct batch is acknowledged separately', async (t) => {
  const { member, finished, read, post, current, calls, file, engine, detail } = await pausedBatch(t, () => ({
    edits: [{ path: 'double.mjs', content: fixed }],
    summary: 'INVALID_EDIT_SENTINEL',
  }), true)
  const batch = (revision: number, required: boolean) => ({
    action: 'batch', revision, timeout: 30, members: [member('plan', required)],
  })
  await post(batch((await read()).revision, false))
  const optional = await finished()
  assert.equal(optional.events.at(-1)?.result, 'incomplete')
  assert.equal(optional.blockedBatch, undefined)
  assert.equal(optional.paused, true)
  await post(batch(optional.revision, true))
  const failed = await finished()
  const group = optional.revision + 1
  assert.equal(failed.blockedBatch, group)
  assert.equal(failed.events.at(-1)?.result, 'incomplete')
  assert.equal(failed.events.filter((e) => e.kind === 'error' && e.group === group).length, 1)
  assert.equal(failed.events.some((e) => e.kind === 'advice'), false)
  const { revision } = failed
  assert.equal((await post({ action: 'resume', revision }, 409)).error, 'BATCH_REVIEW_REQUIRED')
  assert.equal((await post(batch(revision, true), 409)).error, 'CONSULT_BUSY')
  assert.equal((await post({ action: 'ackBatch', revision, group: group - 1 }, 409)).error, 'STALE_LIVE_CONTROL')
  const ack = await post({ action: 'ackBatch', revision, group })
  assert.equal(ack.blockedBatch, undefined)
  assert.equal(ack.paused, true)
  assert.equal(ack.events.at(-1).kind, 'ackBatch')
  assert.equal(ack.events.at(-1).group, group)
  assert.equal(calls.length, 3)
  await post({ action: 'resume', revision: ack.revision })
  await until(() => !engine.slots.has(current().id), detail)
  assert.equal(current().state, 'report_ready', detail())
  assert.doesNotMatch(JSON.stringify((await read()).events), /INVALID_EDIT_SENTINEL|BRIEF_SENTINEL/)
  assert.equal(await readFile(file, 'utf8'), source)
})

test('cancelling an in-flight local batch ignores late advice and leaves later members undispatched', async (t) => {
  const { member, finished, read, post, calls, detail } = await pausedBatch(t, async ({ signal }) => {
    if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    return { edits: [], summary: 'LATE_SENTINEL' }
  })
  const { revision } = await read()
  await post({ action: 'batch', revision, timeout: 30, members: [member('plan'), member('spec')] })
  await until(() => calls.length === 2, detail)
  const active = await read()
  assert.equal(active.consulting, true)
  assert.equal((await post({ action: 'resume', revision: active.revision }, 409)).error, 'CONSULT_BUSY')
  await post({ action: 'cancelExchange', revision: active.revision })
  const stopped = await finished()
  assert.equal(stopped.events.at(-1)?.result, 'cancelled')
  assert.equal(stopped.blockedBatch, revision + 1)
  assert.equal(stopped.paused, true)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].signal.aborted, true)
  assert.doesNotMatch(JSON.stringify(stopped.events), /LATE_SENTINEL|BRIEF_SENTINEL/)
})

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
