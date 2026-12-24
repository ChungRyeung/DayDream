import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { Engine } from '../daemon/engine.ts'
import type { ProviderRequest } from '../daemon/provider-types.ts'
import { createServer } from '../daemon/server.ts'
import { Store } from '../daemon/store.ts'

// Inject just the model. Exercise the real HTTP contracts, resource files,
// approval records, managed hook process, snapshot and patch collector.
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ac-provider-'))
  const home = join(root, 'store'),
    dir = join(root, 'project'),
    user = join(root, 'user')
  const skill = join(dir, '.agents', 'skills', 'price-rules')
  const reference = join(skill, 'references', 'rules.md')
  const script = join(dir, '.agents', 'hooks', 'guard.mjs')
  const file = join(dir, 'price.js')
  for (const path of [home, user, join(skill, 'references'), join(dir, '.agents', 'hooks')])
    await mkdir(path, { recursive: true })
  await writeFile(file, 'export const price = 1\n')
  await writeFile(
    join(skill, 'SKILL.md'),
    '---\nname: price-rules\ndescription: pricing policy\n---\nRead [the rule](references/rules.md).\n',
  )
  await writeFile(reference, 'Return a whole number in won.')
  await writeFile(
    join(dir, '.agents', 'hooks.json'),
    JSON.stringify({ hooks: [{ name: 'guard-price', event: 'beforeModel', script: 'hooks/guard.mjs' }] }),
  )
  await writeFile(
    script,
    "export default input => input.event === 'beforeModel' && input.provider === 'ollama'",
  )
  // Keep the inventory independent of the developer's installed skills.
  const key = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const previous = process.env[key]
  process.env[key] = user
  const calls: ProviderRequest[] = []
  const store = new Store(home)
  const engine = new Engine(store, home, async (request) => {
    calls.push(request)
    return {
      edits: [{ path: 'price.js', content: 'export const price = 2\n' }],
      summary: 'Updated price',
      actualModel: request.model,
    }
  })
  const app = createServer(engine, 'fixture-token', () => assert.fail())
  t.after(async () => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
    await engine.stop()
    await app.close()
    engine.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const headers = { host: '127.0.0.1:8765', 'x-canvas': 'fixture-token' }
  const post = (path: string, payload: object) =>
    app.inject({
      method: 'POST',
      url: '/api' + path,
      headers: { ...headers, 'idempotency-key': randomUUID() },
      payload,
    })
  async function get(path: string) {
    const res = await app.inject({ method: 'GET', url: '/api' + path, headers })
    assert.equal(res.statusCode, 200, res.body)
    return res.json()
  }
  const selected = { dir, files: ['price.js'], tests: [], base: 'current' }
  const preview = await post('/preview', selected)
  assert.equal(preview.statusCode, 200, preview.body)
  const body = {
    ...selected,
    goal: 'Set the price to 2',
    recipe: 'single',
    scope: 'proposal_only',
    allowSend: true,
    expectedHash: preview.json().baseHash,
    provider: 'ollama',
    model: 'example:3b',
    localOnly: true,
    skills: ['price-rules'],
    hooks: ['guard-price'],
  }
  async function start(overrides: object = {}) {
    const submitted = await post('/runs', { ...body, ...overrides })
    assert.equal(submitted.statusCode, 200, submitted.body)
    return submitted.json().id as string
  }
  async function wait(id: string, phase: string) {
    const until = Date.now() + 15000
    while (Date.now() < until) {
      const r = store.get(id)
      if (r.phase === phase) return r
      if (['failed', 'unknown', 'cancelled', 'proposal_ready'].includes(r.state))
        assert.fail(r.reason ?? r.phase)
      await pause(20)
    }
    assert.fail('Unexpected phase ' + store.get(id).phase)
  }
  async function authorize(id: string, decision: string) {
    const url = '/runs/' + id + '/hooks'
    const r = await wait(id, 'hook_permission')
    const { request, selected } = await get(url)
    assert.equal(selected[0].definition.name, 'guard-price')
    const payload = { stateVersion: r.stateVersion, decision, fingerprint: request.fingerprint }
    assert.equal((await post(url, { ...payload, fingerprint: '0'.repeat(64) })).statusCode, 409)
    const res = await post(url, payload)
    assert.equal(res.statusCode, 200, res.body)
    assert.equal((await post(url, payload)).statusCode, 409)
  }
  return { get, post, body, start, wait, authorize, calls, store, script, reference, file }
}

test('A local-only plan refuses cloud, profile substitution and unselected models before dispatch', async (t) => {
  const { post, body, calls, store } = await fixture(t)
  const base = { ...body, skills: [], hooks: [] }
  for (const provider of ['codex', 'claude', 'gemini', 'manual']) {
    const denied = await post('/runs', { ...base, provider })
    assert.equal(denied.statusCode, 403, denied.body)
    assert.equal(denied.json().error, 'LOCAL_ONLY_REQUIRED')
  }
  const mismatch = await post('/plan', { ...base, profile: 'gemini.login.text.v1' })
  assert.equal(mismatch.json().error, 'PROFILE_MISMATCH')
  const missing = await post('/runs', { ...base, model: undefined })
  assert.equal(missing.json().error, 'MODEL_REQUIRED')
  assert.equal(store.list().length, 0)
  assert.equal(calls.length, 0)
})
test('Plan binds the referenced text and rescans a selected skill while waiting for approval', async (t) => {
  const { post, body, reference, calls, start, wait, authorize } = await fixture(t)
  const plan = await post('/plan', body)
  assert.equal(plan.statusCode, 200, plan.body)
  const { context } = plan.json()
  await writeFile(reference, 'Use only cents.')
  const stale = await post('/runs', { ...body, planHash: context.planHash })
  assert.equal(stale.statusCode, 409, stale.body)
  assert.equal(stale.json().error, 'PLAN_CHANGED')
  const id = await start()
  await wait(id, 'hook_permission')
  await writeFile(reference, 'Changed after submission.')
  await authorize(id, 'allow_once')
  const stopped = await wait(id, 'failed')
  assert.equal(stopped.reason, 'RESOURCE_CHANGED')
  assert.equal(stopped.delivery, 'blocked')
  assert.equal(calls.length, 0)
})
test('A trusted project hook runs before dispatch, can be revoked, and then requires approval again', async (t) => {
  const { get, post, body, calls, start, wait, authorize, file } = await fixture(t)
  const planned = await post('/plan', body)
  assert.equal(planned.statusCode, 200, planned.body)
  const plan = planned.json()
  assert.match(plan.instruction, /Return a whole number in won/)
  assert.equal(calls.length, 0)
  const id = await start({ planHash: plan.context.planHash })
  await wait(id, 'hook_permission')
  assert.equal(calls.length, 0)
  await authorize(id, 'trust')
  const ready = await wait(id, 'complete')
  assert.equal(ready.state, 'proposal_ready')
  assert.equal(calls[0].instruction, plan.instruction)
  assert.deepEqual(calls[0].files, [{ path: 'price.js', content: 'export const price = 1\n' }])
  assert.equal(calls[0].localOnly, true)
  assert.equal(calls[0].model, body.model)
  const context = await get('/runs/' + id + '/context')
  assert.equal(context.context.planHash, plan.context.planHash)
  assert.equal(context.skills[0].name, 'price-rules')
  assert.equal(context.skills[0].delivery, 'completed')
  assert.equal(context.skills[0].invocations, null)
  assert.equal(context.hookEvents[0].status, 'executed')
  assert.equal(context.actualModel, body.model)
  const downgraded = await post('/plan', { ...body, checkpoint: id, localOnly: false, provider: 'claude' })
  assert.equal(downgraded.json().error, 'CONTEXT_SCOPE_CHANGED')
  const hooks = '/runs/' + id + '/hooks'
  const trusted = await get(hooks)
  assert.equal(trusted.trust.trusted, true)
  const reused = await start()
  assert.equal((await wait(reused, 'complete')).hookEvents?.[0].status, 'executed')
  assert.equal(calls.length, 2)
  const revoked = await post(hooks + '/revoke', { stateVersion: ready.stateVersion })
  assert.equal(revoked.statusCode, 200, revoked.body)
  assert.equal(revoked.json().trust.trusted, false)
  assert.equal(revoked.json().trust.epoch, trusted.trust.epoch + 1)
  assert.equal(
    (await post('/runs', { ...body, planHash: plan.context.planHash })).json().error,
    'PLAN_CHANGED',
  )
  const again = await start()
  await authorize(again, 'disable')
  assert.equal((await wait(again, 'complete')).hookEvents?.[0].status, 'disabled')
  assert.equal(calls.length, 3)
  assert.equal(await readFile(file, 'utf8'), 'export const price = 1\n')
})
test('A changed hook requires renewed consent to use the pinned bytes and blocks the next run', async (t) => {
  const { start, wait, script, calls, authorize, get, post } = await fixture(t)
  const first = await start()
  await wait(first, 'hook_permission')
  await writeFile(script, 'export default () => false')
  const info = await get('/runs/' + first + '/hooks')
  assert.equal(info.selected[0].changed, true)
  await authorize(first, 'trust')
  const pending = await wait(first, 'hook_changed')
  const path = '/runs/' + first + '/hooks'
  const change = await get(path)
  assert.equal(change.canTrust, false)
  assert.notEqual(change.drift.before.fingerprint,change.drift.after.fingerprint)
  const consent = {stateVersion:pending.stateVersion,fingerprint:pending.hookRequest!.fingerprint}
  assert.equal((await post(path,{...consent,decision:'trust'})).statusCode,409)
  assert.equal(calls.length,0)
  assert.equal((await post(path,{...consent,decision:'allow_once'})).statusCode,200)
  assert.equal((await wait(first,'complete')).hookEvents?.[0].status,'executed')
  assert.equal(calls.length,1)
  const second = await start()
  await authorize(second, 'allow_once')
  const blocked = await wait(second, 'failed')
  assert.equal(blocked.reason, 'HOOK_BLOCKED')
  assert.equal(blocked.hookEvents?.[0].status, 'blocked')
  assert.equal(calls.length, 1)
})
test('Revocation during an approval wait invalidates the pending grant before the hook can run', async (t) => {
  const { post, get, start, wait, authorize, calls } = await fixture(t)
  const id = await start()
  const pending = await wait(id, 'hook_permission')
  const hooks = '/runs/' + id + '/hooks'
  const revoked = await post(hooks + '/revoke', { stateVersion: pending.stateVersion })
  assert.equal(revoked.statusCode, 200, revoked.body)
  await authorize(id, 'trust')
  const stopped = await wait(id, 'failed')
  assert.equal(stopped.reason, 'HOOK_REVOKED')
  assert.equal(stopped.delivery, 'blocked')
  const status = await get(hooks)
  assert.equal(status.trust.trusted, false)
  assert.deepEqual(status.events, [])
  assert.equal(calls.length, 0)
})
test('A normal grant cannot authorize a local-only hook and allow_once is not persisted', async (t) => {
  const { start, wait, authorize, get, calls } = await fixture(t)
  const normal = await start({ localOnly: false })
  await authorize(normal, 'trust')
  await wait(normal, 'complete')
  const restricted = await start()
  await authorize(restricted, 'allow_once')
  await wait(restricted, 'complete')
  assert.equal((await get('/runs/' + normal + '/hooks')).trust.trusted, true)
  assert.equal((await get('/runs/' + restricted + '/hooks')).trust.trusted, false)
  const cancelled = await start()
  await authorize(cancelled, 'cancel')
  await wait(cancelled, 'cancelled')
  assert.deepEqual(
    calls.map((call) => call.localOnly),
    [false, true],
  )
})
