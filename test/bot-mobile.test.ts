import {mobileVersion} from '../daemon/rust-mobile-shell.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { mobileFixture, model } from './fixtures/mobile.ts'
import { rule, saveRule } from '../daemon/bot-state.ts'

async function fixture(t: TestContext) {
  const f = await mobileFixture()
  t.after(f.close)
  const { pc, api, dir } = f
  const { remote } = pc
  const origin = 'https://bots.example'
  await remote.enable(origin, 0)
  const request = (path: string, headers: Record<string, string>, payload?: object, patch = false) =>
    remote.app.inject({
      url: '/api/' + path,
      method: patch ? 'PATCH' : payload ? 'POST' : 'GET',
      headers: {
        host: 'bots.example',
        origin,
        'sec-fetch-site': 'same-origin',
        'x-forwarded-proto': 'https', 'x-daydream-mobile':mobileVersion,
        ...headers,
      },
      payload,
    })
  async function pair() {
    const q = remote.auth.createPair()
    const proof = await request(
      'pairing/claim',
      {},
      { token: new URL(q.url).hash.slice(6), name: 'personal' },
    )
    assert.equal(proof.statusCode, 200)
    await api('pairing/' + q.id + '/approve', { code: proof.json().code })
    const session = await request(
      'pairing/' + q.id + '/complete',
      { 'x-pair-claim': proof.json().claimToken },
      {},
    )
    assert.equal(session.statusCode, 200)
    const cookie = String(session.headers['set-cookie']).split(';')[0]
    const mobile = async (
      path: string,
      body?: object,
      status = 200,
      key: string = randomUUID(),
      patch = false,
    ) => {
      const result = await request(
        path,
        { cookie, 'x-csrf-token': session.json().csrfToken, 'idempotency-key': key },
        body,
        patch,
      )
      assert.equal(result.statusCode, status, path + ' ' + result.json().error)
      return result.json()
    }
    return { mobile, cookie, device: session.json().device.id }
  }
  const creation = {
    name: '검토 담당',
    slug: 'reviewer',
    dir,
    provider: 'ollama',
    model,
    role: 'PC role only',
    memory: 'PC memory only',
    shared: true,
  }
  return { ...f, request, pair, creation, ...(await pair()) }
}

test('paired devices see only shared bot summaries; PC retains settings, file and replay authority', async (t) => {
  const { request, mobile, api, creation } = await fixture(t)
  assert.equal((await request('bots', {})).statusCode, 401)
  const start = await mobile('snapshot')
  assert.deepEqual(start.bots, [])
  const hidden = await api('bots', { ...creation, slug: 'hidden', shared: false, name: '비공개' })
  await mobile('bots/' + hidden.id, undefined, 403)
  await mobile('bots/' + hidden.id + '/items', undefined, 403)
  await mobile('bots/' + hidden.id + '/automations', undefined, 403)
  await mobile('bots/' + randomUUID(), undefined, 403)
  assert.deepEqual(await mobile('events'), start)
  const b = await api('bots', creation)
  const path = 'bots/' + b.id
  const shared = await mobile('events')
  assert.notEqual(shared.cursor, start.cursor)
  assert.deepEqual(shared.bots, await mobile('bots'))
  assert.deepEqual(
    shared.bots.map((r: { id: string }) => r.id),
    [b.id],
  )
  const visible = await mobile(path)
  assert.equal(visible.cursor, shared.bots[0].cursor)
  assert.equal(visible.paused, false)
  assert.doesNotMatch(JSON.stringify(visible), /PC role only|PC memory only|MEMORY\.md|SOUL\.md|[A-Z]:\\\\/)
  for (const route of [
    'bots',
    path + '/pause',
    path + '/update',
    path + '/items',
    path + '/automations',
    path + '/memory',
    'bot-automations/' + randomUUID() + '/replay',
  ])
    await mobile(route, {}, 403)
  await mobile(path + '/reply', {}, 403, randomUUID(), true)
  await api(path + '/update', {
    ...creation,
    version: b.version,
    filesVersion: (await api(path)).files.version,
    shared: false,
  })
  assert.deepEqual((await mobile('snapshot')).bots, [])
  await mobile(path, undefined, 403)
})

test('one mobile reply per question; duplicate receipts, competing phones, withdrawal and deadline', async (t) => {
  const { mobile, pair, api, pc, creation, store } = await fixture(t)
  const other = await pair()
  const b = await api('bots', creation)
  const path = 'bots/' + b.id
  await api(path + '/items', {
    title: '검토',
    text: '테스트를 확인해 주세요.',
    question: '배포할까요?',
    choices: ['진행', '보류'],
  })
  const first = await mobile(path)
  assert.deepEqual(await mobile(path + '/items'), { items: first.items })
  const [item] = first.items
  const reply = { itemId: item.id, version: item.version, answer: '보류' }
  const key = randomUUID()
  assert.deepEqual(await mobile(path + '/reply', reply, 200, key), { ok: true })
  assert.deepEqual(await mobile(path + '/reply', reply, 200, key), { ok: true })
  assert.deepEqual(await mobile('requests/' + key), { ok: true })
  await mobile('flows/run', {}, 409, key)
  await mobile(path + '/reply', { ...reply, answer: '진행' }, 409, key)
  await other.mobile('requests/' + key, undefined, 404)
  await other.mobile(path + '/reply', { ...reply, answer: '진행' }, 409)
  const pending = await mobile(path)
  assert.notEqual(pending.cursor, first.cursor)
  assert.equal(pending.cursor, (await mobile('events')).bots[0].cursor)
  const [held] = pending.items
  assert.ok(held.question.decisionId)
  await mobile(path + '/retract', {
    itemId: item.id,
    version: held.version,
    decisionId: held.question.decisionId,
  })
  await pc.bots.tick(Date.now() + 11000)
  const [restored] = (await mobile(path)).items
  assert.equal(restored.status, 'needs_response')
  assert.equal(restored.question.deadline, undefined)
  assert.deepEqual(store.list(), [])
  await mobile(path + '/reply', { ...reply, version: restored.version })
  await pc.bots.tick(Date.now() + 11000)
  const detail = await api(path)
  assert.equal(detail.items[0].status, 'done')
  assert.equal(detail.items[0].answer, '보류')
  await api(path + '/update', {
    ...creation,
    version: detail.version,
    filesVersion: detail.files.version,
    shared: false,
  })
  await mobile('requests/' + key, undefined, 404)
})

test('mobile may toggle approved rules, with CSRF and version checks; paused bots cannot be resumed remotely', async (t) => {
  const { api, mobile, cookie, creation, request, store } = await fixture(t)
  const b = await api('bots', creation)
  const path = 'bots/' + b.id
  const config = { kind: 'memory', precheck: 'always', dailyLimit: 1 }
  const { consentHash } = await api(path + '/automations/preview', { config })
  await api(path + '/automations', { config, consentHash, allowFutureSend: true })
  const rule = async () => (await mobile(path)).rules[0]
  const initial = await rule()
  assert.deepEqual(await mobile(path + '/automations'), { rules: [initial] })
  assert.equal(initial.enabled, true)
  const prefix = 'bot-automations/' + initial.id
  const toggle = prefix + '/toggle'
  const off = { enabled: false, version: initial.version }
  assert.equal(
    (await request(toggle, { cookie, 'idempotency-key': randomUUID() }, off, true)).statusCode,
    403,
  )
  await mobile(toggle, off, 200, randomUUID(), true)
  assert.equal((await rule()).enabled, false)
  await mobile(toggle, off, 409)
  await mobile(toggle, { enabled: true, version: (await rule()).version })
  assert.equal((await rule()).enabled, true)
  await api(path + '/pause', { version: (await api(path)).version, cancelRuns: false })
  assert.equal((await mobile(path)).paused, true)
  await mobile(toggle, { enabled: false, version: (await rule()).version })
  await mobile(toggle, { enabled: true, version: (await rule()).version }, 409)
  for (const action of ['run', 'replay', 'update']) await mobile(prefix + '/' + action, {}, 403)
  assert.equal((await rule()).enabled, false)
  assert.deepEqual(store.list(), [])
})

test('a revoked device cannot finalize a pending answer', async (t) => {
  const { mobile, device, api, pc, creation, store } = await fixture(t)
  const b = await api('bots', creation)
  const path = 'bots/' + b.id
  await api(path + '/items', {
    title: '검토',
    text: '출시 일정을 검토해 주세요.',
    question: '다음 주에 진행할까요?',
  })
  const [item] = (await mobile(path)).items
  await mobile(path + '/reply', { itemId: item.id, version: item.version, answer: '진행' })
  await api('devices/' + device + '/revoke', {})
  await mobile(path, undefined, 401)
  await pc.bots.tick(Date.now() + 11000)
  const [current] = (await api(path)).items
  assert.equal(current.status, 'needs_response')
  assert.equal(current.answer, undefined)
  assert.equal(current.question.decisionId, undefined)
  assert.deepEqual(store.list(), [])
})

test('V102 · private rules, arbitrary item IDs and revoked receipts do not expose bot data', async (t) => {
  const { mobile, api, creation, store } = await fixture(t)
  const b = await api('bots', creation)
  const p = 'bots/' + b.id
  const config = { kind: 'memory', dailyLimit: 1, precheck: 'always' }
  const { consentHash } = await api(p + '/automations/preview', { config })
  await api(p + '/automations', { config, consentHash, allowFutureSend: true })
  const initial = (await mobile(p)).rules[0]
  const key = randomUUID()
  const toggle = 'bot-automations/' + initial.id + '/toggle'
  await mobile(toggle, { version: initial.version, enabled: false }, 200, key)
  assert.equal((await mobile('requests/' + key)).ok, true)
  const r = rule(store, initial.id)
  r.localOnly = true
  saveRule(store, r)
  await mobile('requests/' + key, undefined, 404)
  const unresolved = { itemId: randomUUID(), version: 1, answer: 'test' }
  const denied = await mobile('bots/' + randomUUID() + '/reply', unresolved, 403)
  assert.deepEqual(await mobile(p + '/reply', unresolved, 403), denied)
  const off = { enabled: false, version: r.version }
  assert.deepEqual(
    await mobile(toggle, off, 403),
    await mobile('bot-automations/' + randomUUID() + '/toggle', off, 403),
  )
  assert.deepEqual((await mobile(p)).rules, [])
  for (const action of ['logs/preview', 'logs/restore']) await mobile(p + '/' + action, {}, 403)
})

test('V31 · only actionable shared questions get a distinct opaque notice revision', async (t) => {
  const { mobile, api, creation } = await fixture(t)
  const b = await api('bots', creation),
    path = 'bots/' + b.id
  const questions = async () => (await mobile('snapshot')).bots[0].questions
  assert.deepEqual(await questions(), [])
  await api(path + '/items', { title: 'Self', text: 'task', question: 'Should we continue?' })
  const first = await questions()
  assert.equal(first.length, 1)
  assert.match(first[0], /^[a-f0-9]{64}$/)
  const i = (await mobile(path)).items[0]
  await mobile(path + '/reply', { itemId: i.id, version: i.version, answer: 'yes' })
  assert.deepEqual(await questions(), [])
  const held = (await mobile(path)).items[0]
  await mobile(path + '/retract', {
    itemId: i.id,
    version: held.version,
    decisionId: held.question.decisionId,
  })
  const next = await questions()
  assert.equal(next.length, 1)
  assert.notDeepEqual(first, next)
})

test('a bot run needs an explicit grant; hiding the bot removes it permanently', async (t) => {
  const { mobile, api, creation, pc, saved, store, publish } = await fixture(t)
  const b = await api('bots', creation)
  const path = 'bots/' + b.id
  const config = {
    kind: 'interval',
    minutes: 60,
    flowId: saved.id,
    version: saved.version,
    dailyLimit: 1,
    precheck: 'always',
  }
  const { consentHash } = await api(path + '/automations/preview', { config })
  await api(path + '/automations', { config, consentHash, allowFutureSend: true })
  const [rule] = (await api(path)).rules
  await api('bot-automations/' + rule.id + '/run', { botId: b.id, version: rule.version })
  await pc.bots.tick()
  const [run] = store.list()
  assert.ok(run, (await api(path)).rules[0].logs[0].reason)
  assert.equal(run.input.automation?.botId, b.id)
  assert.equal((await mobile(path)).items[0].runId, undefined)
  const privateView = await mobile(path)
  assert.equal(privateView.items[0].status, 'waiting')
  assert.equal(privateView.pending, 0)
  assert.equal(privateView.active, 0)
  await mobile('runs/' + run.id, undefined, 403)
  await api('remote/run', { id: run.id, shared: true })
  await publish()
  const deadline=Date.now()+20000
  while(Date.now()<deadline&&!store.get(run.id).state.startsWith('waiting_')) await pause(20)
  const snapshot=await mobile('snapshot')
  assert.equal(snapshot.runs[0].needsResponse,true)
  assert.equal(snapshot.bots[0].pending,1)
  assert.equal(snapshot.bots[0].inboxPending,0)
  assert.equal((await mobile(path)).pending,1)
  assert.deepEqual(await mobile('bots'),snapshot.bots)
  assert.ok(!('linkedAttention' in snapshot.bots[0]))
  assert.equal((await mobile(path)).items[0].runId, run.id)
  assert.equal((await mobile('events')).runs[0].id, run.id)
  assert.equal((await mobile('runs/' + run.id)).allowedActions.includes('retry'), false)
  const setShare = async (shared: boolean) => {
    const current = await api(path)
    await api(path + '/update', {
      ...creation,
      version: current.version,
      filesVersion: current.files.version,
      shared,
    })
  }
  await setShare(false)
  assert.equal(pc.remote.scope.access().runs[run.id], undefined)
  assert.deepEqual((await mobile('events')).runs, [])
  await mobile('runs/' + run.id, undefined, 403)
  await api('remote/run', { id: run.id, shared: true }, 403)
  await setShare(true)
  assert.equal((await mobile(path)).items[0].runId, undefined)
  await mobile('runs/' + run.id, undefined, 403)
})
