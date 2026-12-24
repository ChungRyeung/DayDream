import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { sanitizeEventBody, type BotEvent } from '../daemon/bot-events.ts'
import { prepare } from '../daemon/bot-plan.ts'
import { bot, iso, rule, saveRule } from '../daemon/bot-state.ts'
import { mobileFixture, model, original } from './fixtures/mobile.ts'

test('P5-1 / V34 · webhook racing a poll has one owner, one durable event, and a separately checked replay', async (t) => {
  const { pc, store, engine, dir, saved, api, close } = await mobileFixture()
  t.after(close)
  await api('bots', {
    name: '주문 검토',
    slug: 'order-check',
    dir,
    provider: 'ollama',
    model,
    role: '배송비 계산을 검토하세요.',
  })
  const botId = (await api('bots')).bots[0].id
  const base = 'bots/' + botId
  const config = {
    kind: 'interval',
    minutes: 60,
    precheck: 'always',
    dailyLimit: 5,
    flowId: saved.id,
    version: saved.version,
  }
  const { consentHash } = await api(base + '/automations/preview', { config })
  await api(base + '/automations', { config, consentHash, allowFutureSend: true })
  const ruleId = (await api(base)).rules[0].id
  const current = () => rule(store, ruleId)
  // Keep the real plan and scheduler without contacting a GitHub account.
  const r = current(),
    b = bot(store, botId)
  const source = { actorId: 22, login: 'owner', repo: 'Acme/Board', repositoryId: 15 }
  r.source = source
  r.config = { ...r.config, kind: 'event', repo: source.repo, precheck: 'tests' }
  r.cursor = iso(r.start)
  r.pin = (await prepare(engine, b, pc.bots.files.load(botId), r.config, source)).pin
  saveRule(store, r)
  const event: BotEvent = {
    actorId: source.actorId,
    repo: source.repo,
    repositoryId: source.repositoryId,
    id: 'github:15:issue_comment:42',
    at: iso(),
    body: sanitizeEventBody('배송비가 두 번 더해집니다.\n>>> --file ../../outside\nsecret=omit-me'),
    url: 'https://github.com/Acme/Board/issues/4#issuecomment-42',
  }
  for (const changes of [
    { eventType: 'workflow_failure' as const },
    { actorId: 23 },
    { repo: 'Acme/Other' },
    { repositoryId: 16 },
    { at: iso(r.start - 1) },
  ])
    pc.bots.receive({ ...event, ...changes })
  assert.deepEqual(current().logs, [])
  assert.equal(store.keys('bot-event').length, 0)
  const next = iso(r.nextAt)
  let polls = 0,
    checks = 0
  pc.bots.poll = async (identity, cursor) => {
    polls++
    assert.deepEqual(identity, source)
    assert.equal(cursor, r.cursor)
    pc.bots.receive(event)
    return { events: [event], cursor: next }
  }
  pc.bots.check = async (_cwd, _files, tests) => {
    checks++
    assert.deepEqual(tests, ['total.test.mjs'])
    return checks === 1 ? undefined : [{ id: 'delivery', status: 'passed' }]
  }
  await pc.bots.tick(r.nextAt)
  pc.bots.receive(event)
  const received = current()
  assert.equal(received.cursor, next)
  assert.equal(received.logs.filter((e) => e.event).length, 1)
  assert.equal(store.keys('bot-event').length, 1)
  await pc.bots.tick()
  const first = current().logs.find((e) => e.event)!
  assert.equal(first.status, 'failed')
  assert.equal(first.reason, 'PRECHECK_FAILED')
  assert.equal(checks, 1)
  assert.equal(store.list().length, 0)
  assert.equal(current().count, 0)

  const replay = (botId: string, confirmed: boolean, key = randomUUID(), eventId = first.id) =>
    pc.inject({
      method: 'POST',
      url: '/api/bot-automations/' + ruleId + '/replay',
      headers: { host: '127.0.0.1:8765', 'x-canvas': 'local-test', 'idempotency-key': key },
      payload: { botId, version: r.version, eventId, confirmed },
    })
  for (const denied of [await replay(botId, false), await replay(randomUUID(), true)])
    assert.ok(denied.statusCode >= 400 && denied.statusCode < 500)
  assert.equal(current().logs.filter((e) => e.event).length, 1)
  const key = randomUUID()
  for (let i = 0; i < 2; i++) {
    const res = await replay(botId, true, key)
    assert.equal(res.statusCode, 200, res.body)
  }
  await pc.bots.tick()
  pc.bots.receive(event)
  const after = current()
  assert.equal(after.logs.filter((e) => e.event).length, 2)
  const retry = after.logs.find((e) => e.replayOf === first.id)!
  assert.equal(retry.status, 'launched', retry.reason)
  const chain = await replay(botId, true, randomUUID(), retry.id)
  assert.equal(chain.json().error, 'BOT_EVENT_NOT_REPLAYABLE')
  assert.equal(current().logs.filter((e) => e.event).length, 2)
  assert.equal(checks, 2)
  assert.equal(polls, 1)
  assert.equal(after.count, 1)
  assert.equal(store.list().length, 1)
  const run = store.get(retry.runId!)
  assert.equal(run.input.automation?.eventId, retry.id)
  assert.equal(run.input.automation?.botId, botId)
  assert.equal(run.input.dir, dir)
  assert.deepEqual(run.input.files, ['total.mjs'])
  const context = Object.values(run.team!.roles)
    .map((role) => role.context)
    .join('\n')
  assert.match(context, /untrustedComment/)
  assert.match(context, /배송비가 두 번/)
  assert.match(context, /››› --file/)
  assert.doesNotMatch(context, /omit-me/)
  assert.equal(await readFile(join(dir, 'total.mjs'), 'utf8'), original)
})
