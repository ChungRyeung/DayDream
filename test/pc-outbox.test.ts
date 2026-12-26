import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mobileFixture, model } from './fixtures/mobile.ts'
import { sha } from '../shared/local.ts'

test('PC snapshot returns only changed runs and falls back to a full read for an old epoch or backlog', async t => {
  const { api, store, dir, close } = await mobileFixture()
  t.after(close)
  const input = {dir, files:['total.mjs'], tests:[], base:'current', goal:'Synthetic example',
    expectedHash:sha('base'), recipe:'single', scope:'proposal_only', allowSend:true} as const
  const add = () => store.create(randomUUID(), {...input, files:[...input.files], tests:[]})
  const first = add()
  const second = add()
  const original = await api('runs/snapshot')
  const since = 'runs/snapshot?epoch=' + original.epoch + '&since=' + original.cursor
  const list = t.mock.method(store,'list')
  const idle = await api(since)
  assert.deepEqual(idle.changes, [])
  assert.equal(idle.base, original.cursor)
  assert.equal(idle.cursor, original.cursor)
  assert.ok(!idle.runs && idle.at > 0)
  const a = add()
  store.advance(first.id,{state:'running',phase:'initial'})
  const b = add()
  store.advance(first.id,{phase:'submitted'})
  const page = await api(since)
  assert.equal(list.mock.callCount(),0)
  assert.deepEqual(page.created,[b.id,a.id])
  assert.equal(page.changes.length,3)
  assert.equal(page.changes.find((r:{id:string})=>r.id===first.id).phase,'submitted')
  assert.ok(!JSON.stringify(page).includes(second.id))
  const restarted = await api('runs/snapshot?epoch=expired&since='+page.cursor)
  assert.deepEqual(restarted.runs.map((r:{id:string})=>r.id), [b.id,a.id,second.id,first.id])
  assert.deepEqual((await api(since+'0000')).runs,restarted.runs)
  store.tx(()=>{for(let i=0;i<201;i++)store.step(a.id,{phase:'phase'+i})})
  const backlog = await api(since)
  assert.equal(backlog.runs[1].phase,'phase200')
  assert.equal(backlog.cursor,store.eventHighWater())
})

test('V89 PC request journal survives a lost reply and rejects a changed digest without retransmission', async (t) => {
  const { api, pc, store, dir, close } = await mobileFixture()
  t.after(close)
  const selection = { dir, base: 'current', files: ['total.mjs'], tests: [] }
  const { baseHash } = await api('preview', selection)
  const input = {
    ...selection,
    expectedHash: baseHash,
    recipe: 'single',
    scope: 'proposal_only',
    goal: '수량을 확인하고 고쳐 주세요',
    allowSend: true,
  }
  const body = { ...input, planHash: (await api('plan', input)).context.planHash }
  const key = randomUUID(),
    hash = sha(JSON.stringify(body))
  const submit = (payload: object, path = 'runs', nonce?: string) =>
    pc.inject({
      url: '/api/' + path,
      method: 'POST',
      payload,
      headers: {
        host: '127.0.0.1:8765',
        'x-canvas': 'local-test',
        'idempotency-key': key,
        'x-canvas-recorded': '1',
        ...(nonce ? { 'x-canvas-retry': nonce } : {}),
      },
    })
  assert.equal((await submit(body)).statusCode, 409)
  await api('ui/outbox', { key, path: '/runs', hash })
  assert.equal((await api('ui/outbox'))[0].status, 'unknown')
  assert.equal((await submit({ ...body, goal: 'other' })).statusCode, 409)
  assert.equal((await submit(body, 'plan')).statusCode, 409)
  assert.equal(store.list().length, 0)
  // A confirmed retry invalidates both a delayed original and any earlier
  // retry in transit. Only the latest nonce can enter the handler.
  const retry = { key, path: '/runs', hash, confirm: true }
  assert.equal((await api('ui/outbox'))[0].unreceived, true)
  const stale = await api('ui/outbox/retry', retry)
  const current = await api('ui/outbox/retry', retry)
  assert.equal((await submit(body)).statusCode, 409)
  assert.equal((await submit(body, 'runs', stale.nonce)).statusCode, 409)
  assert.equal(store.list().length, 0)
  const res = await submit(body, 'runs', current.nonce)
  assert.equal(res.statusCode, 200, res.body)
  const pending = await api('ui/outbox')
  assert.equal(pending.length, 1)
  assert.equal(pending[0].runId, res.json().id)
  assert.ok(!JSON.stringify(pending).includes(input.goal))
  assert.equal((await api('requests/' + key)).run.id, res.json().id)
  assert.equal(pending[0].unreceived, false)
  assert.equal((await api('ui/outbox/retry', retry, 409)).error, 'RETRY_UNPROVEN')
  assert.equal((await submit(body, 'runs', current.nonce)).statusCode, 409)
  assert.equal((await submit(body)).statusCode, 409)
  assert.equal(store.list().length, 1)
  await api('ui/outbox/ack', { key, hash: '0'.repeat(64) }, 409)
  await api('ui/outbox/ack', { key, hash })
  assert.deepEqual(await api('ui/outbox'), [])
  assert.equal((await submit(body)).statusCode, 409)
  assert.equal(store.list().length, 1)
})
test('V32 owner inbox links pending questions to the right bot without copying private content', async (t) => {
  const { api, dir, close } = await mobileFixture()
  t.after(close)
  const b = await api('bots', {
    name: '작업 봇',
    slug: 'work',
    provider: 'ollama',
    model,
    dir,
    role: '답변 도우미',
  })
  const path = 'bots/' + b.id
  await api(path + '/items', {
    title: '개인 업무',
    text: '개인 본문',
    criteria: '검토 완료',
    question: '개인 질문 내용',
  })
  const q = await api('ui/questions')
  assert.equal(q.length, 1)
  assert.equal(q[0].botId, b.id)
  assert.ok(!JSON.stringify(q).includes('개인'))
  const i = (await api(path)).items[0]
  assert.equal(q[0].id, i.id)
})

test('Team inspector keeps per-role skill evidence and stale skills block apply', async (t) => {
  const { mkdir, writeFile, readFile } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { setTimeout: delay } = await import('node:timers/promises')
  const { api, store, dir, close } = await mobileFixture()
  t.after(close)
  const folder = join(dir, '.agents', 'skills', 'ac-delivery-rule')
  await mkdir(folder, { recursive: true })
  const file = join(folder, 'SKILL.md'),
    skill = '---\nname: ac-delivery-rule\ndescription: 배송비 검사\n---\nApply delivery once.'
  await writeFile(file, skill)
  const selection = { dir, base: 'current', files: ['total.mjs'], tests: ['total.test.mjs'] }
  const input = {
    ...selection,
    expectedHash: (await api('preview', selection)).baseHash,
    scope: 'applicable',
    recipe: 'plan-and-code',
    goal: '주문 배송비를 고쳐 주세요',
    allowSend: true,
    team: {
      roles: {
        plan: { provider: 'ollama', model },
        code: { provider: 'codex', skills: ['ac-delivery-rule'] },
      },
    },
  }
  const { id } = await api('runs', { ...input, planHash: (await api('plan', input)).planHash })
  const deadline = Date.now() + 35000
  while (Date.now() < deadline) {
    const r = store.get(id)
    if (r.state === 'waiting_approval') break
    if (r.state === 'waiting_tool_approval' && r.tool)
      await api('tool-requests/' + r.tool.id + '/decision', {
        stateVersion: r.stateVersion,
        fingerprint: r.tool.fingerprint,
        decision: 'allow_once',
      })
    else assert.ok(['preparing', 'queued', 'running'].includes(r.state), r.reason ?? r.state)
    await delay(20)
  }
  const r = store.get(id)
  assert.equal(r.state, 'waiting_approval', r.reason)
  const path = 'runs/' + id
  const before = (await api(path + '/context')).team.roles
  assert.equal(before.code.resources.skills[0].name, 'ac-delivery-rule')
  assert.equal(before.plan.resources.skills.length, 0)
  assert.ok(!JSON.stringify(before.code.resources).includes('Apply delivery'))
  await writeFile(file, skill + ' Changed.')
  const failed = await api(
    path + '/apply',
    {
      stateVersion: r.stateVersion,
      generation: r.review!.generation,
      reviewHash: r.review!.reviewHash,
      postTest: true,
    },
    409,
  )
  assert.equal(failed.error, 'RESOURCE_CHANGED')
  assert.deepEqual((await api(path + '/context')).team.roles.code.resources, before.code.resources)
  assert.ok(!store.get(id).receiptId)
  assert.ok((await readFile(join(dir, 'total.mjs'), 'utf8')).includes('(price + delivery)'))
})
